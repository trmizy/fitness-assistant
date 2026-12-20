/**
 * Ảnh phiếu InBody gửi cho nhà cung cấp AI phải là ảnh ĐÃ CHE, trên mọi đường (Claude, Gemini, hai chiều dự phòng), và khi che không được thì KHÔNG nhà cung cấp nào bị gọi.
 * BACKEND INTEGRATION (nhà cung cấp là TEST FIXTURE chụp lại payload): các assert đọc BYTE thật mà `anthropicCreate` và `fetchImpl` nhận được, không phải giá trị trả về của hàm che.
 * Không có cuộc gọi AI thật nào. Phiếu là phiếu tổng hợp với dữ liệu bịa.
 */
import test, { before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import sharp from "sharp";
import { extractInBodyVision, type VisionDeps } from "../services/inbody-vision.service";
import { InBodyPiiMaskError } from "../services/inbody-pii-mask.service";
import { assertSheetMasked, isOriginalPiiVisible, renderSyntheticSheet, type SyntheticSheet } from "./inbody-synthetic-sheet.test-helper";

const GOOD = {
  measurement_date: "2026-01-02",
  weight: 70,
  height: 175,
  skeletal_muscle_mass: 32,
  body_fat_mass: 12,
  segmental_lean_analysis: { right_arm: 3, left_arm: 3, trunk: 25, right_leg: 9, left_leg: 9 },
  segmental_fat_analysis: { right_arm: 1, left_arm: 1, trunk: 6, right_leg: 2, left_leg: 2 },
};

let sheet: SyntheticSheet;
let nameSheet: SyntheticSheet;
let imgPath: string;
const saved: Record<string, string | undefined> = {};
const KEYS = ["GEMINI_API_KEY", "GEMINI_VISION_MODELS", "INBODY_VISION_PROVIDER", "ANTHROPIC_API_KEY"];

before(async () => {
  sheet = await renderSyntheticSheet();
  nameSheet = await renderSyntheticSheet({ withName: true });
});
beforeEach(() => {
  for (const k of KEYS) saved[k] = process.env[k];
  imgPath = path.join(os.tmpdir(), `inbody-mask-${process.pid}`);
  process.env.GEMINI_API_KEY = "test-key-not-real";
  process.env.GEMINI_VISION_MODELS = "m1";
  delete process.env.INBODY_VISION_PROVIDER;
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  fs.rmSync(imgPath, { force: true });
});

// Capture: ghi lại payload gửi ra. Anthropic: params.messages[0].content[0].source; Gemini: body JSON .contents[0].parts[0].inline_data.
interface Sent {
  anthropic: Array<{ data: string; mediaType: string }>;
  gemini: Array<{ data: string; mime: string }>;
}
function providers(opts: { anthropic?: "ok" | { status: number }; gemini?: "ok" | { status: number } } = {}) {
  const sent: Sent = { anthropic: [], gemini: [] };
  const anthropicCreate: VisionDeps["anthropicCreate"] = async (params) => {
    const block = (params.messages[0].content as any[]).find((b) => b.type === "image");
    sent.anthropic.push({ data: block.source.data, mediaType: block.source.media_type });
    const a = opts.anthropic ?? "ok";
    if (a !== "ok") throw Object.assign(new Error("anthropic down"), { status: a.status });
    return { content: [{ type: "tool_use", input: GOOD }] } as never;
  };
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const part = JSON.parse(String(init.body)).contents[0].parts[0].inline_data;
    sent.gemini.push({ data: part.data, mime: part.mime_type });
    const g = opts.gemini ?? "ok";
    if (g !== "ok") return new Response("err", { status: g.status });
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(GOOD) }] } }] }), { status: 200 });
  }) as unknown as typeof fetch;
  return { sent, deps: { anthropicCreate, fetchImpl } as VisionDeps };
}

const write = (png: Buffer) => {
  fs.writeFileSync(imgPath, png); // giống multer: tên file tạm KHÔNG có đuôi
  return imgPath;
};

test("Claude: ảnh trong payload gửi tới Anthropic là ảnh đã che, media_type khớp byte thật", async () => {
  const { sent, deps } = providers();
  const r = await extractInBodyVision(write(sheet.png), "image/png", deps);
  assert.equal(r.weight, 70);
  assert.equal(sent.anthropic.length, 1);
  assert.equal(sent.gemini.length, 0);
  const bytes = Buffer.from(sent.anthropic[0].data, "base64");
  assert.equal(sent.anthropic[0].mediaType, "image/jpeg");
  assert.notDeepEqual(bytes, sheet.png, "không được gửi ảnh gốc");
  assert.ok(await isOriginalPiiVisible(sheet.png, sheet), "đối chứng: ảnh gốc thì ID còn thấy rõ");
  await assertSheetMasked(bytes, sheet);
  assert.equal((await sharp(bytes).metadata()).exif, undefined);
});

test("Gemini (chọn làm nhà cung cấp chính): body gửi tới Gemini là ảnh đã che", async () => {
  process.env.INBODY_VISION_PROVIDER = "gemini";
  const { sent, deps } = providers();
  await extractInBodyVision(write(sheet.png), "image/png", deps);
  assert.equal(sent.gemini.length, 1);
  assert.equal(sent.anthropic.length, 0);
  assert.equal(sent.gemini[0].mime, "image/jpeg");
  await assertSheetMasked(Buffer.from(sent.gemini[0].data, "base64"), sheet);
});

test("dự phòng Anthropic -> Gemini: CẢ HAI payload đều là ảnh đã che", async () => {
  const { sent, deps } = providers({ anthropic: { status: 529 } });
  await extractInBodyVision(write(sheet.png), "image/png", deps);
  assert.equal(sent.anthropic.length, 1);
  assert.equal(sent.gemini.length, 1);
  await assertSheetMasked(Buffer.from(sent.anthropic[0].data, "base64"), sheet);
  await assertSheetMasked(Buffer.from(sent.gemini[0].data, "base64"), sheet);
  assert.equal(sent.anthropic[0].data, sent.gemini[0].data, "hai nhà cung cấp nhận CÙNG một ảnh đã che (che đúng một lần)");
});

test("dự phòng Gemini -> Anthropic: CẢ HAI payload đều là ảnh đã che", async () => {
  process.env.INBODY_VISION_PROVIDER = "gemini";
  const { sent, deps } = providers({ gemini: { status: 500 } });
  await extractInBodyVision(write(sheet.png), "image/png", deps);
  assert.equal(sent.gemini.length, 1);
  assert.equal(sent.anthropic.length, 1);
  await assertSheetMasked(Buffer.from(sent.gemini[0].data, "base64"), sheet);
  await assertSheetMasked(Buffer.from(sent.anthropic[0].data, "base64"), sheet);
});

test("phiếu có Name: payload gửi đi đã che cả Name", async () => {
  const { sent, deps } = providers();
  await extractInBodyVision(write(nameSheet.png), "image/png", deps);
  assert.ok(nameSheet.pii.some((p) => p.name === "name"));
  await assertSheetMasked(Buffer.from(sent.anthropic[0].data, "base64"), nameSheet);
});

test("che thất bại (ảnh không phải phiếu) -> lỗi 422 có kiểu và KHÔNG gọi nhà cung cấp nào", async () => {
  const blank = await sharp({ create: { width: 1200, height: 1600, channels: 3, background: "#ffffff" } }).png().toBuffer();
  const { sent, deps } = providers();
  await assert.rejects(extractInBodyVision(write(blank), "image/png", deps), (e: unknown) => e instanceof InBodyPiiMaskError && e.status === 422);
  assert.equal(sent.anthropic.length, 0);
  assert.equal(sent.gemini.length, 0);
});

test("OCR hết giờ -> không gọi nhà cung cấp nào, kể cả khi có sẵn khoá Gemini để dự phòng", async () => {
  const { sent, deps } = providers();
  await assert.rejects(
    extractInBodyVision(write(sheet.png), "image/png", { ...deps, maskOptions: { timeoutMs: 1 } }),
    (e: unknown) => e instanceof InBodyPiiMaskError && e.reason === "ocr_timeout",
  );
  assert.equal(sent.anthropic.length, 0);
  assert.equal(sent.gemini.length, 0);
});

test("ảnh không giải mã được -> không gọi nhà cung cấp nào", async () => {
  const { sent, deps } = providers();
  await assert.rejects(extractInBodyVision(write(Buffer.from("fake-image")), "image/png", deps), (e: unknown) => e instanceof InBodyPiiMaskError && e.reason === "image_unreadable");
  assert.equal(sent.anthropic.length + sent.gemini.length, 0);
});

test("controller: che thất bại -> HTTP 422 JSON {error tiếng Việt, code} và file tạm vẫn bị xoá", async () => {
  const { inbodyController } = await import("../controllers/inbody.controller");
  const blank = await sharp({ create: { width: 1200, height: 1600, channels: 3, background: "#ffffff" } }).jpeg().toBuffer();
  const tmp = write(blank);
  let status = 0;
  let body: any;
  const res = {
    status(s: number) {
      status = s;
      return this;
    },
    json(b: unknown) {
      body = b;
      return this;
    },
  };
  await inbodyController.upload({ user: { id: "u-test" }, file: { path: tmp, mimetype: "image/jpeg" } } as never, res as never);
  assert.equal(status, 422);
  assert.equal(body.code, "INBODY_PII_MASK_FAILED");
  assert.match(body.error, /chụp lại|nhập số liệu thủ công/);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(fs.existsSync(tmp), false, "file tạm phải bị xoá");
});
