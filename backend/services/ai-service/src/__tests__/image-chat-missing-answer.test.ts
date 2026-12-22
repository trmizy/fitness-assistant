/**
 * Lỗi thật (QA 2026-12-22): lần gửi ảnh đầu tiên cho AI Coach trả 400 "answer: Required" (mô hình thị giác bỏ sót `answer`),
 * lần gửi thứ hai mới ra kết quả. Nay thiếu `answer` thì suy ra từ field đã đọc được; không có gì dùng được thì thử lại
 * một lần; vẫn hỏng thì trả lỗi 422 tiếng Việt thay vì JSON ZodError thô.
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";

process.env.LLM_PROVIDER = "anthropic";
process.env.INTERNAL_SERVICE_SECRET = "image-chat-test-secret";
delete process.env.USER_LAMBDA_NAME;

const JPEG = Buffer.concat([Buffer.from([255, 216, 255, 224]), Buffer.alloc(64, 7)]);
const image = { mediaType: "image/jpeg" as const, base64: JPEG.toString("base64") };

// user-service stub: không phải phiếu InBody -> ảnh được đi tiếp tới bước analyze
const userService = http.createServer((req, res) => {
  req.resume();
  req.on("end", () => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ isInBodySheet: false })); });
});
const ready = new Promise<void>((r) => userService.listen(0, "127.0.0.1", () => {
  process.env.USER_SERVICE_URL = `http://127.0.0.1:${(userService.address() as AddressInfo).port}`;
  r();
}));
after(() => { userService.close(); });

async function load() {
  await ready;
  return import("../services/fitness-vision-chat.service");
}

test("EQUIPMENT thiếu answer -> dựng từ tên máy + cách dùng, không ném lỗi", async () => {
  const { analyzeImageChat, fitnessVisionChatDeps } = await load();
  fitnessVisionChatDeps.analyze = async () => ({ type: "EQUIPMENT", equipmentName: "Leg press", howToUse: "Ngồi tựa lưng, đẩy bệ bằng gót chân.", targetMuscles: ["LEGS"], days: [] });
  const r = await analyzeImageChat(image, undefined);
  assert.equal(r.type, "EQUIPMENT");
  assert.match(r.answer, /Leg press/);
  assert.match(r.answer, /Ngồi tựa lưng/);
});

test("GENERAL thiếu answer -> thử lại một lần, lần hai có answer thì trả kết quả", async () => {
  const { analyzeImageChat, fitnessVisionChatDeps } = await load();
  let calls = 0;
  fitnessVisionChatDeps.analyze = async () => (++calls === 1 ? { type: "GENERAL", targetMuscles: [], days: [] } : { type: "GENERAL", answer: "Xin chào", targetMuscles: [], days: [] });
  const r = await analyzeImageChat(image, "hi");
  assert.equal(calls, 2);
  assert.deepEqual(r, { type: "GENERAL", answer: "Xin chào" });
});

test("thiếu answer hai lần -> lỗi 422 tiếng Việt, không phải ZodError", async () => {
  const { analyzeImageChat, fitnessVisionChatDeps } = await load();
  let calls = 0;
  fitnessVisionChatDeps.analyze = async () => { calls++; return { type: "GENERAL", targetMuscles: [], days: [] }; };
  await assert.rejects(analyzeImageChat(image, "hi"), (e: any) => e.status === 422 && /chụp ảnh rõ hơn/.test(e.message) && e.name !== "ZodError");
  assert.equal(calls, 2);
});

test("lỗi không phải ZodError (provider hỏng) không bị thử lại", async () => {
  const { analyzeImageChat, fitnessVisionChatDeps } = await load();
  let calls = 0;
  fitnessVisionChatDeps.analyze = async () => { calls++; throw Object.assign(new Error("down"), { status: 503 }); };
  await assert.rejects(analyzeImageChat(image, "hi"), (e: any) => e.status === 503);
  assert.equal(calls, 1);
});
