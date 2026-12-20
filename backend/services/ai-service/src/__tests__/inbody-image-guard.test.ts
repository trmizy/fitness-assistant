/**
 * Phiếu InBody không được tới bất kỳ AI nào qua hai đường ảnh của AI Coach (image-chat, goal-image).
 *
 * Không gọi mạng thật: user-service là HTTP stub cục bộ (USER_SERVICE_URL), Anthropic là HTTP stub (ANTHROPIC_BASE_URL),
 * Gemini là fetch giả, Lambda invoke là LambdaClient.send bị thay. Provider được đếm lời gọi: phiếu InBody / chưa kiểm tra được
 * thì số lời gọi phải bằng 0, kể cả khi Anthropic lỗi và Gemini sẵn sàng làm fallback.
 */
import test, { beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { LambdaClient } from "@aws-sdk/client-lambda";
import type { GuardedImage } from "../services/inbody-sheet-guard";

process.env.LLM_PROVIDER = "anthropic";
process.env.ANTHROPIC_API_KEY = "test-key-not-real";
process.env.INTERNAL_SERVICE_SECRET = "guard-test-secret";
process.env.GEMINI_VISION_MODELS = "m1";
process.env.INBODY_DETECT_TIMEOUT_MS = "400";
delete process.env.GOAL_VISION_MODEL;
delete process.env.USER_LAMBDA_NAME;

const JPEG = Buffer.concat([Buffer.from([255, 216, 255, 224]), Buffer.alloc(64, 7)]);
const PNG = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(64, 9)]);
const jpegImage = { mediaType: "image/jpeg" as const, base64: JPEG.toString("base64") };
const pngImage = { mediaType: "image/png" as const, base64: PNG.toString("base64") };

// ---- user-service stub (POST /internal/inbody/detect-sheet) ----
type Mode = { kind: "reply"; status: number; body: string } | { kind: "hang" };
let mode: Mode = { kind: "reply", status: 200, body: JSON.stringify({ isInBodySheet: false }) };
let seen: { url?: string; method?: string; headers: http.IncomingHttpHeaders; bytes: Buffer }[] = [];
const hung: http.ServerResponse[] = [];
const userService = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    seen.push({ url: req.url, method: req.method, headers: req.headers, bytes: Buffer.concat(chunks) });
    if (mode.kind === "hang") { hung.push(res); return; }
    res.writeHead(mode.status, { "Content-Type": "application/json" });
    res.end(mode.body);
  });
});
const userReady = new Promise<void>((r) => userService.listen(0, "127.0.0.1", () => {
  process.env.USER_SERVICE_URL = `http://127.0.0.1:${(userService.address() as AddressInfo).port}`;
  r();
}));

// ---- Anthropic stub + Gemini fetch giả (để chứng minh fallback không lách được bộ chặn) ----
let anthropicCalls = 0;
let anthropicStatus = 200;
const anthropic = http.createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    anthropicCalls++;
    res.writeHead(anthropicStatus, { "Content-Type": "application/json" });
    res.end(JSON.stringify(anthropicStatus === 200
      ? { id: "m", type: "message", role: "assistant", model: "x", stop_reason: "tool_use", usage: { input_tokens: 1, output_tokens: 1 },
          content: [{ type: "tool_use", id: "t", name: "t", input: { type: "GENERAL", answer: "ok", targetMuscles: [], days: [] } }] }
      : { type: "error", error: { type: "api_error", message: "down" } }));
  });
});
const anthropicReady = new Promise<void>((r) => anthropic.listen(0, "127.0.0.1", () => {
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(anthropic.address() as AddressInfo).port}`;
  r();
}));
const realFetch = globalThis.fetch;
let geminiCalls = 0;
const GEMINI_GOOD = { muscularity: "HIGH", relativeLeanness: "MODERATE", focusMuscles: ["CHEST"], confidence: 0.8, usable: true };
beforeEach(() => {
  seen = [];
  mode = { kind: "reply", status: 200, body: JSON.stringify({ isInBodySheet: false }) };
  anthropicCalls = 0;
  anthropicStatus = 200;
  geminiCalls = 0;
  process.env.GEMINI_API_KEY = "gem-test-key";
  delete process.env.USER_LAMBDA_NAME;
  globalThis.fetch = (async (url: any, init: any) => {
    if (!String(url).includes("generativelanguage")) return realFetch(url, init);
    geminiCalls++;
    return new Response(JSON.stringify({
      candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify({ type: "GENERAL", answer: "gemini", targetMuscles: [], days: [], ...GEMINI_GOOD }) }] } }],
    }), { status: 200 });
  }) as typeof fetch;
});
after(async () => {
  globalThis.fetch = realFetch;
  for (const r of hung) r.destroy();
  userService.close();
  anthropic.close();
});

// Mỗi đường ảnh: gọi service thật + provider thay bằng bộ đếm.
const paths = {
  chat: async (image: GuardedImage) => {
    const { analyzeImageChat, fitnessVisionChatDeps } = await import("../services/fitness-vision-chat.service");
    let calls = 0;
    const original = fitnessVisionChatDeps.analyze;
    fitnessVisionChatDeps.analyze = async () => { calls++; return { type: "GENERAL", answer: "provider answer" }; };
    try {
      const out = await analyzeImageChat(image, "đây là gì?").then((v) => ({ ok: true as const, v }), (e) => ({ ok: false as const, e }));
      return { out, providerCalls: () => calls };
    } finally { fitnessVisionChatDeps.analyze = original; }
  },
  goal: async (image: GuardedImage) => {
    const { analyzeGoalImage, fitnessGoalVisionDeps } = await import("../services/fitness-goal-vision.service");
    let calls = 0;
    const original = fitnessGoalVisionDeps.analyze;
    fitnessGoalVisionDeps.analyze = async () => { calls++; return GEMINI_GOOD; };
    try {
      const out = await analyzeGoalImage(image).then((v) => ({ ok: true as const, v }), (e) => ({ ok: false as const, e }));
      return { out, providerCalls: () => calls };
    } finally { fitnessGoalVisionDeps.analyze = original; }
  },
};

// Câu trả lời bị chặn của mỗi đường: image-chat trả GENERAL; goal-image ném ImageWithheldError (route đổi thành câu trả lời thường).
async function assertWithheld(name: "chat" | "goal", out: any, message: string, reason: string) {
  const { ImageWithheldError } = await import("../services/inbody-sheet-guard");
  if (name === "chat") {
    assert.equal(out.ok, true);
    assert.deepEqual(out.v, { type: "GENERAL", answer: message });
  } else {
    assert.equal(out.ok, false);
    assert.ok(out.e instanceof ImageWithheldError);
    assert.equal(out.e.reason, reason);
    assert.equal(out.e.message, message);
  }
}

for (const name of ["chat", "goal"] as const) {
  test(`${name}: phiếu InBody -> 0 lời gọi provider, trả lời hướng dẫn sang màn quét InBody (bằng tiếng Việt)`, async () => {
    await userReady;
    mode = { kind: "reply", status: 200, body: JSON.stringify({ isInBodySheet: true }) };
    const { INBODY_SHEET_REDIRECT_MESSAGE } = await import("../services/inbody-sheet-guard");
    const { out, providerCalls } = await paths[name](jpegImage);
    assert.equal(providerCalls(), 0);
    await assertWithheld(name, out, INBODY_SHEET_REDIRECT_MESSAGE, "INBODY_SHEET");
    assert.match(INBODY_SHEET_REDIRECT_MESSAGE, /màn quét InBody/);
  });

  test(`${name}: ảnh thường -> provider được gọi đúng 1 lần như trước`, async () => {
    await userReady;
    mode = { kind: "reply", status: 200, body: JSON.stringify({ isInBodySheet: false }) };
    const { out, providerCalls } = await paths[name](pngImage);
    assert.equal(providerCalls(), 1);
    assert.equal(out.ok, true);
  });

  const failures: [string, Mode][] = [
    ["HTTP 500", { kind: "reply", status: 500, body: "{}" }],
    ["HTTP 404", { kind: "reply", status: 404, body: "{}" }],
    ["HTTP 204 không có thân", { kind: "reply", status: 204, body: "" }],
    ["200 nhưng JSON thiếu trường", { kind: "reply", status: 200, body: "{}" }],
    ["200 nhưng isInBodySheet không phải boolean", { kind: "reply", status: 200, body: JSON.stringify({ isInBodySheet: "true" }) }],
    ["200 nhưng thân không phải JSON", { kind: "reply", status: 200, body: "<html>" }],
    ["quá hạn (user-service treo)", { kind: "hang" }],
  ];
  for (const [label, m] of failures) {
    test(`${name}: ${label} -> không gửi ảnh, báo "thử lại"`, async () => {
      await userReady;
      mode = m;
      const { INBODY_UNVERIFIED_MESSAGE } = await import("../services/inbody-sheet-guard");
      const { out, providerCalls } = await paths[name](jpegImage);
      assert.equal(providerCalls(), 0);
      await assertWithheld(name, out, INBODY_UNVERIFIED_MESSAGE, "UNVERIFIED");
      assert.match(INBODY_UNVERIFIED_MESSAGE, /thử lại/);
    });
  }

  test(`${name}: user-service không kết nối được (ECONNREFUSED) -> không gửi ảnh`, async () => {
    await userReady;
    const saved = process.env.USER_SERVICE_URL;
    process.env.USER_SERVICE_URL = "http://127.0.0.1:1";
    try {
      const { INBODY_UNVERIFIED_MESSAGE } = await import("../services/inbody-sheet-guard");
      const { out, providerCalls } = await paths[name](jpegImage);
      assert.equal(providerCalls(), 0);
      await assertWithheld(name, out, INBODY_UNVERIFIED_MESSAGE, "UNVERIFIED");
    } finally { process.env.USER_SERVICE_URL = saved; }
  });
}

test("hợp đồng gọi: POST /internal/inbody/detect-sheet, x-service-secret, Content-Type = mediaType, thân = byte ảnh thô", async () => {
  await userReady;
  await paths.chat(jpegImage);
  await paths.goal(pngImage);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].method, "POST");
  assert.equal(seen[0].url, "/internal/inbody/detect-sheet");
  assert.equal(seen[0].headers["x-service-secret"], "guard-test-secret");
  assert.equal(seen[0].headers["content-type"], "image/jpeg");
  assert.ok(seen[0].bytes.equals(JPEG), "thân phải đúng là byte JPEG thô, không phải base64/JSON");
  assert.equal(seen[1].headers["content-type"], "image/png");
  assert.ok(seen[1].bytes.equals(PNG));
});

test("đường Lambda invoke: event base64, content-type của ảnh, đúng path; 200 {isInBodySheet:true} -> bị chặn", async () => {
  const sent: any[] = [];
  const realSend = LambdaClient.prototype.send;
  (LambdaClient.prototype as any).send = async function (cmd: any) {
    sent.push(JSON.parse(Buffer.from(cmd.input.Payload).toString("utf-8")));
    return { StatusCode: 200, Payload: Buffer.from(JSON.stringify({ statusCode: 200, body: JSON.stringify({ isInBodySheet: true }) })) };
  };
  process.env.USER_LAMBDA_NAME = "user-fn";
  try {
    const { INBODY_SHEET_REDIRECT_MESSAGE } = await import("../services/inbody-sheet-guard");
    const { out, providerCalls } = await paths.chat(pngImage);
    assert.equal(providerCalls(), 0);
    assert.deepEqual((out as any).v, { type: "GENERAL", answer: INBODY_SHEET_REDIRECT_MESSAGE });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].rawPath, "/internal/inbody/detect-sheet");
    assert.equal(sent[0].isBase64Encoded, true);
    assert.ok(Buffer.from(sent[0].body, "base64").equals(PNG));
    assert.equal(sent[0].headers["content-type"], "image/png");
    assert.equal(sent[0].headers["x-service-secret"], "guard-test-secret");
  } finally {
    (LambdaClient.prototype as any).send = realSend;
    delete process.env.USER_LAMBDA_NAME;
  }
});

test("đường Lambda invoke: user-service Lambda trả 500 -> không gửi ảnh", async () => {
  const realSend = LambdaClient.prototype.send;
  (LambdaClient.prototype as any).send = async () => ({ StatusCode: 200, Payload: Buffer.from(JSON.stringify({ statusCode: 500, body: "{}" })) });
  process.env.USER_LAMBDA_NAME = "user-fn";
  try {
    const { out, providerCalls } = await paths.goal(jpegImage);
    assert.equal(providerCalls(), 0);
    assert.equal((out as any).ok, false);
  } finally {
    (LambdaClient.prototype as any).send = realSend;
    delete process.env.USER_LAMBDA_NAME;
  }
});

// ---- provider thật (Anthropic stub + Gemini giả): fallback không được lách bộ chặn ----
test("fallback không lách được: phiếu InBody + Anthropic đang lỗi + Gemini sẵn sàng -> Anthropic 0, Gemini 0 (image-chat và goal-image)", async () => {
  await Promise.all([userReady, anthropicReady]);
  mode = { kind: "reply", status: 200, body: JSON.stringify({ isInBodySheet: true }) };
  anthropicStatus = 500;
  const { analyzeImageChat } = await import("../services/fitness-vision-chat.service");
  const { analyzeGoalImage } = await import("../services/fitness-goal-vision.service");
  const chat = await analyzeImageChat(jpegImage, "đây là gì?");
  assert.equal(chat.type, "GENERAL");
  await assert.rejects(analyzeGoalImage(jpegImage), { name: "ImageWithheldError" });
  assert.equal(anthropicCalls, 0);
  assert.equal(geminiCalls, 0);
});

test("đối chứng: ảnh thường + Anthropic lỗi -> Gemini fallback VẪN chạy (chứng minh test trên có ý nghĩa)", async () => {
  await Promise.all([userReady, anthropicReady]);
  anthropicStatus = 500;
  const { analyzeImageChat } = await import("../services/fitness-vision-chat.service");
  await analyzeImageChat(jpegImage, "đây là gì?");
  assert.ok(anthropicCalls >= 1);
  assert.equal(geminiCalls, 1);
});

test("chưa kiểm tra được + Anthropic lỗi + Gemini sẵn sàng -> Anthropic 0, Gemini 0", async () => {
  await Promise.all([userReady, anthropicReady]);
  mode = { kind: "reply", status: 500, body: "{}" };
  anthropicStatus = 500;
  const { analyzeImageChat } = await import("../services/fitness-vision-chat.service");
  const { analyzeGoalImage } = await import("../services/fitness-goal-vision.service");
  await analyzeImageChat(pngImage, "đây là gì?");
  await assert.rejects(analyzeGoalImage(pngImage), { name: "ImageWithheldError" });
  assert.equal(anthropicCalls, 0);
  assert.equal(geminiCalls, 0);
});

test("ảnh sai định dạng vẫn bị từ chối 400 trước khi hỏi user-service (không gửi byte rác đi đâu)", async () => {
  await userReady;
  const { analyzeImageChat } = await import("../services/fitness-vision-chat.service");
  await assert.rejects(analyzeImageChat({ mediaType: "image/png", base64: JPEG.toString("base64") }, "x"), /JPEG or PNG/);
  assert.equal(seen.length, 0);
});
