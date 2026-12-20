/**
 * Endpoint nội bộ POST /internal/inbody/detect-sheet và hàm detectInBodySheet (OCR cục bộ, không AI ngoài).
 * TEST FIXTURE: phiếu tổng hợp (dữ liệu bịa) và các ảnh đối chứng tự vẽ; REAL HTTP tới một server express loopback gắn đúng router /internal (cùng express.json() toàn app).
 */
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import sharp from "sharp";
import { detectInBodySheet, inBodyTermScore, InBodyOcrUnavailableError, __testing as T } from "../services/inbody-pii-mask.service";
import { renderSyntheticSheet, type SyntheticSheet } from "./inbody-synthetic-sheet.test-helper";

const SECRET = "test-internal-secret-0123456789abcdef0123456789";
process.env.INTERNAL_SERVICE_SECRET = SECRET;

let sheet: SyntheticSheet;
let server: http.Server;
let base: string;

before(async () => {
  sheet = await renderSyntheticSheet();
  const internalRoutes = (await import("../routes/internal.routes")).default;
  const app = express();
  app.use(express.json()); // giống app.ts: parser toàn app không được làm hỏng body ảnh thô
  app.use("/internal", internalRoutes);
  await new Promise<void>((r) => (server = app.listen(0, "127.0.0.1", r)));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

const post = (body: Buffer | string | undefined, headers: Record<string, string> = {}) =>
  fetch(`${base}/internal/inbody/detect-sheet`, { method: "POST", headers, body: body as never });

// Ảnh đối chứng KHÔNG phải phiếu InBody.
async function equipmentImage(): Promise<Buffer> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="900"><rect width="1200" height="900" fill="#d9d9d9"/>
  <rect x="150" y="480" width="900" height="40" fill="#333"/><rect x="100" y="400" width="60" height="200" rx="10" fill="#111"/><rect x="1040" y="400" width="60" height="200" rx="10" fill="#111"/>
  <rect x="200" y="620" width="800" height="60" fill="#8b0000"/><rect x="260" y="680" width="30" height="180" fill="#444"/><rect x="900" y="680" width="30" height="180" fill="#444"/>
  <circle cx="300" cy="250" r="90" fill="#222"/><circle cx="300" cy="250" r="40" fill="#999"/><text x="800" y="150" font-family="Arial, 'DejaVu Sans', sans-serif" font-size="40" fill="#222">POWER RACK 200kg</text></svg>`;
  return sharp(Buffer.from(svg)).jpeg().toBuffer();
}
async function scheduleImage(): Promise<Buffer> {
  const lines = ["Weekly workout plan", "Monday: Squat 5x5, Bench press 4x8, Rows 4x10", "Tuesday: Rest day, walk 30 minutes", "Wednesday: Deadlift 3x5, Pull ups 4x8", "Thursday: Cardio 40 minutes", "Friday: Shoulder press 4x10, Curls 3x12", "Goal: weight 75 kg, protein 150 g per day"];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1400" height="700"><rect width="1400" height="700" fill="#fff"/>${lines
    .map((l, i) => `<text x="60" y="${90 + i * 80}" font-family="Arial, 'DejaVu Sans', sans-serif" font-size="38" fill="#111">${l}</text>`)
    .join("")}</svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}
const blankImage = () => sharp({ create: { width: 1000, height: 1000, channels: 3, background: "#ffffff" } }).jpeg().toBuffer();

test("điểm từ khoá: một từ lạc đơn lẻ không đủ, hai cụm đặc trưng thì đủ", () => {
  assert.ok(inBodyTermScore([{ text: "Body" }, { text: "Fat" }, { text: "Mass" }]) < 2, "một cụm ngắn đơn lẻ không kích hoạt");
  assert.equal(inBodyTermScore([{ text: "weight" }, { text: "protein" }, { text: "workout" }]), 0);
  assert.ok(inBodyTermScore([{ text: "Basal" }, { text: "Metabolic" }, { text: "Rate" }]) >= 2, "một cụm dài đặc trưng (nghiêng về có)");
  assert.ok(inBodyTermScore([{ text: "Segmenal" }, { text: "Lean" }, { text: "Analysis" }]) >= 2, "OCR sai 1 ký tự vẫn khớp");
  assert.ok(inBodyTermScore([{ text: "InBody" }, { text: "Impedance" }]) >= 2);
});

const lat: Record<string, number> = {};
async function timed(name: string, buf: Buffer) {
  const t = Date.now();
  const r = await detectInBodySheet(buf);
  lat[name] = Date.now() - t;
  return r.isInBodySheet;
}

test("phiếu tổng hợp: thẳng, nghiêng, xoay 90, thu nhỏ, bị cắt -> true", async () => {
  assert.equal(await timed("upright (cold)", sheet.png), true);
  assert.equal(await timed("upright (warm)", sheet.png), true);
  assert.equal(await timed("tilted 6deg", await sharp(sheet.png).rotate(6, { background: "#222" }).jpeg().toBuffer()), true);
  assert.equal(await timed("rotated 90", await sharp(sheet.png).rotate(90).jpeg().toBuffer()), true);
  assert.equal(await timed("rotated 180", await sharp(sheet.png).rotate(180).jpeg().toBuffer()), true);
  assert.equal(await timed("downscaled 500px", await sharp(sheet.png).resize({ width: 500 }).jpeg({ quality: 70 }).toBuffer()), true);
  assert.equal(await timed("cropped (top half)", await sharp(sheet.png).extract({ left: 0, top: 0, width: sheet.width, height: 1100 }).jpeg().toBuffer()), true);
  console.log("DETECT_LATENCY_MS", JSON.stringify(lat));
});

test("ảnh không phải phiếu: thiết bị tập, lịch tập chữ, ảnh trắng -> false", async () => {
  assert.equal(await timed("negative equipment", await equipmentImage()), false);
  assert.equal(await timed("negative schedule", await scheduleImage()), false);
  assert.equal(await timed("negative blank", await blankImage()), false);
  console.log("DETECT_LATENCY_NEG_MS", JSON.stringify({ equipment: lat["negative equipment"], schedule: lat["negative schedule"], blank: lat["negative blank"] }));
});

test("EXIF orientation được áp khi phát hiện", async () => {
  const tagged = await sharp(sheet.png).rotate(270).withMetadata({ orientation: 6 }).jpeg().toBuffer();
  assert.equal(await detectInBodySheet(tagged).then((r) => r.isInBodySheet), true);
});

// ───────────── HTTP ─────────────

test("HTTP: không có/ sai x-service-secret -> 401", async () => {
  const jpeg = await blankImage();
  assert.equal((await post(jpeg, { "Content-Type": "image/jpeg" })).status, 401);
  assert.equal((await post(jpeg, { "Content-Type": "image/jpeg", "x-service-secret": "wrong" })).status, 401);
});

test("HTTP: phiếu -> 200 {isInBodySheet:true}; ảnh trắng -> 200 {isInBodySheet:false}", async () => {
  const h = { "Content-Type": "image/png", "x-service-secret": SECRET };
  let t = Date.now();
  const yes = await post(sheet.png, h);
  lat["http sheet"] = Date.now() - t;
  assert.equal(yes.status, 200);
  assert.deepEqual(await yes.json(), { isInBodySheet: true });
  t = Date.now();
  const no = await post(await blankImage(), { "Content-Type": "image/jpeg", "x-service-secret": SECRET });
  lat["http blank"] = Date.now() - t;
  assert.equal(no.status, 200);
  assert.deepEqual(await no.json(), { isInBodySheet: false });
  console.log("DETECT_HTTP_LATENCY_MS", JSON.stringify({ sheet: lat["http sheet"], blank: lat["http blank"] }));
});

test("HTTP: thiếu body / sai Content-Type / byte không phải JPEG-PNG -> 415", async () => {
  const sec = { "x-service-secret": SECRET };
  assert.equal((await post(undefined, { ...sec, "Content-Type": "image/jpeg" })).status, 415);
  assert.equal((await post("hello", { ...sec, "Content-Type": "text/plain" })).status, 415);
  assert.equal((await post(JSON.stringify({ a: 1 }), { ...sec, "Content-Type": "application/json" })).status, 415);
  assert.equal((await post(Buffer.from("GIF89a-not-jpeg"), { ...sec, "Content-Type": "image/jpeg" })).status, 415);
});

test("HTTP: ảnh quá 5 MB -> 413; ảnh hỏng nhưng đúng chữ ký -> 422", async () => {
  const sec = { "x-service-secret": SECRET, "Content-Type": "image/jpeg" };
  const big = Buffer.alloc(5 * 1024 * 1024 + 1024, 0xab);
  big[0] = 0xff;
  big[1] = 0xd8;
  big[2] = 0xff;
  assert.equal((await post(big, sec)).status, 413);
  const broken = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("garbage-not-a-real-jpeg-stream".repeat(5))]);
  assert.equal((await post(broken, sec)).status, 422);
});

test("HTTP: OCR lỗi -> 5xx (KHÔNG trả false khi chưa chạy xong phát hiện)", async () => {
  const saved = T.getLangPath();
  T.setLangPath("D:/this/path/does/not/exist");
  try {
    const res = await post(sheet.png, { "Content-Type": "image/png", "x-service-secret": SECRET });
    assert.equal(res.status, 503);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.isInBodySheet, undefined, "không được có trường isInBodySheet khi chưa phát hiện được");
    await assert.rejects(detectInBodySheet(sheet.png), (e: unknown) => e instanceof InBodyOcrUnavailableError);
  } finally {
    T.setLangPath(saved);
  }
});

test("OCR hết giờ khi phát hiện -> InBodyOcrUnavailableError (5xx), không phải false", async () => {
  await assert.rejects(detectInBodySheet(sheet.png, { timeoutMs: 1 }), (e: unknown) => e instanceof InBodyOcrUnavailableError && e.reason === "ocr_timeout");
});
