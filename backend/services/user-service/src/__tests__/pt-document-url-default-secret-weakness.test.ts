import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { resolvePtDocumentSigningKey } from "../utils/ptDocumentUrl.util";

/**
 * SECURITY HARDENING (D75 item 4) - đã sửa. ptDocumentUrl.util.ts ký link ngắn hạn tới giấy tờ định danh của hồ sơ PT (CCCD, chân dung, chứng chỉ).
 * Trước đây khi không cấu hình secret, kể cả với NODE_ENV=production, nó rơi về một chuỗi cố định nằm trong repo nên ai đọc repo cũng ký được link hợp lệ.
 * Quy tắc hiện tại: chuỗi dự phòng chỉ dùng khi NODE_ENV chính xác là "development" hoặc "test"; mọi trường hợp khác cần secret cấu hình dài >= 32 ký tự,
 * nếu không thì KHÔNG có khoá hiệu lực: verify luôn false, link ký ra không kèm exp/sig.
 *
 * Module đọc env lúc nạp, nên các tình huống end-to-end chạy trong tiến trình con (BACKEND INTEGRATION, không DB, không mạng ngoài; DB là địa chỉ chết).
 * Chuỗi dự phòng được lấy từ chính module (không regex mã nguồn): tiến trình con ở chế độ dev in ra chữ ký mà nó tự dùng làm "chuỗi dự phòng công khai",
 * rồi tiến trình production được thử bằng đúng khoá đó.
 */
const SERVICE_DIR = path.resolve(__dirname, "..", "..");
const TSX_CJS = require.resolve("tsx/cjs");
const LONG = "SYN_PT_DOC_SECRET_0123456789abcdef0123456789"; // >= 32
const SHORT = "short-secret-123"; // < 32

const CHILD = `
const crypto = require("crypto");
const http = require("http");
const U = require("./src/utils/ptDocumentUrl.util.ts");
const FILE = "/uploads/pt-applications/doc-1.png";
const S3 = "s3://pt-applications/user-1/front.png";
const hm = (k, s) => crypto.createHmac("sha256", k).update(s).digest("hex");
const q = (url) => { const u = new URL(url, "http://x"); return { exp: u.searchParams.get("exp"), sig: u.searchParams.get("sig") }; };
(async () => {
  const out = {};
  const file = U.toSignedPtDocumentUrl(FILE);
  const s3 = U.toSignedPtDocumentUrl(S3);
  out.file = file; out.s3 = s3;
  out.fileSigned = !!q(file).sig; out.s3Signed = !!q(s3).sig;
  out.fileVerifies = U.verifyDocumentUrl("doc-1.png", q(file).exp, q(file).sig);
  out.s3Verifies = U.verifyDocumentS3Key("pt-applications/user-1/front.png", q(s3).exp, q(s3).sig);
  out.roundFile = U.canonicalizePtDocumentUrl(file) === FILE;
  out.roundS3 = U.canonicalizePtDocumentUrl(s3) === S3;
  // Ký giả bằng các khoá kẻ tấn công có thể có.
  const exp = String(Date.now() + 60000);
  const forged = {};
  for (const [name, key] of Object.entries({ literal: process.env.ATTACK_LITERAL || "", empty: "", short: process.env.ATTACK_SHORT || "" })) {
    forged[name] = {
      file: U.verifyDocumentUrl("doc-1.png", exp, hm(key, "doc-1.png:" + exp)),
      s3: U.verifyDocumentS3Key("pt-applications/user-1/front.png", exp, hm(key, "s3:pt-applications/user-1/front.png:" + exp)),
    };
  }
  out.forged = forged;
  out.attackLiteralSig = U.verifyDocumentUrl("doc-1.png", exp, hm("dev-only-insecure-pt-doc-secret-change-me", "doc-1.png:" + exp)); // chỉ để dev/test thấy hành vi dự phòng
  if (process.env.WITH_HTTP === "1") {
    const app = require("./src/app.ts").default;
    const s = http.createServer(app);
    await new Promise((r) => s.listen(0, "127.0.0.1", r));
    const base = "http://127.0.0.1:" + s.address().port;
    out.httpFile = (await fetch(base + file)).status;
    out.httpS3 = (await fetch(base + s3, { redirect: "manual" })).status;
    out.httpForgedFile = (await fetch(base + "/pt-applications/documents/doc-1.png?exp=" + exp + "&sig=" + hm(process.env.ATTACK_LITERAL || "", "doc-1.png:" + exp))).status;
    await new Promise((r) => s.close(r));
  }
  await new Promise((r) => setTimeout(r, 200));
  console.log("RESULT " + JSON.stringify(out));
})().catch((e) => { console.log("CHILD_ERROR " + e.stack); process.exitCode = 1; });
`;

type Env = Record<string, string | undefined>;
function run(env: Env, withHttp = false) {
  const base: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    SystemRoot: process.env.SystemRoot ?? "",
    JWT_SECRET: "SYN_JWT",
    DATABASE_URL: "postgresql://synthetic:synthetic@127.0.0.1:1/none?connect_timeout=1",
    AWS_LAMBDA_FUNCTION_NAME: "SYN_LOCAL_NO_AWS",
    AWS_EC2_METADATA_DISABLED: "true",
    LOG_LEVEL: "info",
    WITH_HTTP: withHttp ? "1" : "0",
  };
  for (const [k, v] of Object.entries(env)) if (v !== undefined) base[k] = v;
  const res = spawnSync(process.execPath, ["-r", TSX_CJS, "-e", CHILD], { cwd: SERVICE_DIR, encoding: "utf8", timeout: 90_000, env: base });
  const lines = (res.stdout ?? "").split("\n").filter(Boolean);
  const line = lines.find((l) => l.startsWith("RESULT "));
  assert.ok(line, `child failed (status ${res.status}): ${res.stderr}\n${(res.stdout ?? "").slice(-1500)}`);
  const disabledLogs = lines.filter((l) => l.includes("PT document links are disabled"));
  const all = (res.stdout ?? "") + (res.stderr ?? "");
  return { r: JSON.parse(line!.slice("RESULT ".length)), disabledLogs, all };
}

// Khoá dự phòng "công khai" mà kẻ tấn công đọc được trong repo: lấy bằng cách hỏi chính module ở chế độ dev (không regex mã nguồn).
const LITERAL = (() => {
  const k = resolvePtDocumentSigningKey({ NODE_ENV: "development" } as NodeJS.ProcessEnv);
  assert.equal(k.key !== null && k.source, "dev-test-fallback");
  return k.key as string;
})();

function assertDisabled(out: ReturnType<typeof run>, secretToHide?: string) {
  const { r } = out;
  assert.equal(r.fileSigned, false, "link local không được kèm sig khi không có khoá hiệu lực");
  assert.equal(r.s3Signed, false);
  assert.equal(r.file, "/pt-applications/documents/doc-1.png");
  assert.equal(r.s3, "/pt-applications/documents/s3?key=pt-applications%2Fuser-1%2Ffront.png");
  assert.equal(r.fileVerifies, false);
  assert.equal(r.s3Verifies, false);
  // vòng tròn: client gửi lại link không ký khi lưu nháp thì đường dẫn lưu không bị mất (không null)
  assert.equal(r.roundFile, true);
  assert.equal(r.roundS3, true);
  for (const k of ["literal", "empty", "short"]) {
    assert.equal(r.forged[k].file, false, `chữ ký giả bằng khoá ${k} (local) phải bị từ chối`);
    assert.equal(r.forged[k].s3, false, `chữ ký giả bằng khoá ${k} (s3) phải bị từ chối`);
  }
  assert.equal(r.attackLiteralSig, false);
  assert.equal(out.disabledLogs.length, 1, "đúng một dòng lỗi, không phải một dòng mỗi link");
  if (secretToHide) assert.ok(!out.all.includes(secretToHide), "giá trị secret không được xuất hiện trong log");
}

test("resolver (hàm thuần): bảng NODE_ENV x secret", () => {
  const k = (env: Record<string, string>) => resolvePtDocumentSigningKey(env as NodeJS.ProcessEnv);
  for (const nodeEnv of ["production", "staging", "", "Production", "dev"]) {
    const env: Record<string, string> = nodeEnv ? { NODE_ENV: nodeEnv } : {};
    assert.deepEqual(k(env), { key: null, reason: "missing" }, `NODE_ENV=${nodeEnv || "(chưa đặt)"} không secret`);
    assert.deepEqual(k({ ...env, INTERNAL_SERVICE_SECRET: SHORT }), { key: null, reason: "too-short" });
    assert.deepEqual(k({ ...env, PT_DOCUMENT_URL_SECRET: SHORT, INTERNAL_SERVICE_SECRET: LONG }), { key: null, reason: "too-short" }, "PT_DOCUMENT_URL_SECRET ưu tiên hơn INTERNAL_SERVICE_SECRET");
    assert.deepEqual(k({ ...env, INTERNAL_SERVICE_SECRET: LONG }), { key: LONG, source: "configured" });
    assert.deepEqual(k({ ...env, PT_DOCUMENT_URL_SECRET: LONG }), { key: LONG, source: "configured" });
  }
  for (const nodeEnv of ["development", "test"]) {
    assert.deepEqual(k({ NODE_ENV: nodeEnv }), { key: LITERAL, source: "dev-test-fallback" });
    assert.deepEqual(k({ NODE_ENV: nodeEnv, INTERNAL_SERVICE_SECRET: SHORT }), { key: SHORT, source: "configured" }, "dev/test với secret ngắn giữ hành vi cũ");
  }
});

test("production không secret: không có khoá, link không kèm sig, mọi chữ ký giả (chuỗi cũ trong repo, khoá rỗng) bị từ chối", () => {
  assertDisabled(run({ NODE_ENV: "production", ATTACK_LITERAL: LITERAL }));
});

test("production secret ngắn (< 32): không có khoá, chữ ký giả bằng chính secret ngắn đó cũng bị từ chối", () => {
  assertDisabled(run({ NODE_ENV: "production", PT_DOCUMENT_URL_SECRET: SHORT, ATTACK_LITERAL: LITERAL, ATTACK_SHORT: SHORT }), SHORT);
});

test("NODE_ENV chưa đặt hoặc 'staging', không secret: cũng không có khoá", () => {
  assertDisabled(run({ ATTACK_LITERAL: LITERAL }));
  assertDisabled(run({ NODE_ENV: "staging", ATTACK_LITERAL: LITERAL }));
});

test("production secret hợp lệ (>= 32): ký và verify được, local và S3, vòng tròn canonicalize đúng, chữ ký bằng chuỗi cũ/khoá rỗng bị từ chối", () => {
  const out = run({ NODE_ENV: "production", PT_DOCUMENT_URL_SECRET: LONG, ATTACK_LITERAL: LITERAL });
  const { r } = out;
  assert.equal(r.fileSigned, true);
  assert.equal(r.s3Signed, true);
  assert.equal(r.fileVerifies, true);
  assert.equal(r.s3Verifies, true);
  assert.equal(r.roundFile, true);
  assert.equal(r.roundS3, true);
  for (const k of ["literal", "empty", "short"]) assert.deepEqual(r.forged[k], { file: false, s3: false }, k);
  assert.equal(out.disabledLogs.length, 0);
  assert.ok(!out.all.includes(LONG));
  // NODE_ENV chưa đặt nhưng có secret hợp lệ (INTERNAL_SERVICE_SECRET) cũng dùng được
  const unset = run({ INTERNAL_SERVICE_SECRET: LONG, ATTACK_LITERAL: LITERAL }).r;
  assert.equal(unset.fileVerifies, true);
  assert.equal(unset.s3Verifies, true);
});

test("development/test không secret: dùng chuỗi dự phòng như cũ; secret ngắn vẫn dùng được; chuỗi dự phòng KHÔNG bị chấp nhận khi đã cấu hình secret khác", () => {
  for (const nodeEnv of ["development", "test"]) {
    const { r, disabledLogs } = run({ NODE_ENV: nodeEnv });
    assert.equal(r.fileVerifies, true, nodeEnv);
    assert.equal(r.s3Verifies, true, nodeEnv);
    assert.equal(r.roundFile && r.roundS3, true);
    assert.equal(r.attackLiteralSig, true, "ở dev/test chuỗi dự phòng là khoá thật (đúng thiết kế)");
    assert.equal(disabledLogs.length, 0);
  }
  const shortDev = run({ NODE_ENV: "development", PT_DOCUMENT_URL_SECRET: SHORT, ATTACK_SHORT: SHORT }).r;
  assert.equal(shortDev.fileVerifies, true);
  assert.equal(shortDev.forged.short.file, true, "dev với secret ngắn: khoá chính là secret đó (hành vi cũ)");
  assert.equal(shortDev.attackLiteralSig, false);
});

test("qua route thật (express app): không có khoá thì link ký ra và link giả bằng chuỗi cũ đều bị từ chối bằng 403, không phải 500", () => {
  // PT_DOCUMENT_URL_SECRET ngắn ưu tiên hơn INTERNAL_SERVICE_SECRET nên không có khoá, trong khi app production vẫn khởi động được (cần INTERNAL_SERVICE_SECRET >= 32).
  const out = run({ NODE_ENV: "production", PT_DOCUMENT_URL_SECRET: SHORT, INTERNAL_SERVICE_SECRET: LONG, ATTACK_LITERAL: LITERAL }, true);
  assert.equal(out.r.httpFile, 403);
  assert.equal(out.r.httpS3, 403);
  assert.equal(out.r.httpForgedFile, 403);
  assert.equal(out.disabledLogs.length, 1);
});
