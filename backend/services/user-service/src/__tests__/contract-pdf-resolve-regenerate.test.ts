import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { contractService } from "../services/contract.service";
import { contractController } from "../controllers/contract.controller";
import { contractRepository } from "../repositories/contract.repository";
import { authServiceClient } from "../clients/auth-service.client";
import { S3Client, HeadObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";

/**
 * AWS Lambda có /tmp tạm thời nên PDF hợp đồng đã ghi "uploads/contracts/<id>.pdf" (đường dẫn local) hoặc ref S3 mà object đã mất
 * từng trả 404. resolveContractPdf nay sinh lại PDF từ dữ liệu hợp đồng, ghi S3 (khi có bucket) và cập nhật contractPdfPath.
 * Không có AWS thật: cổng S3 (privateObjectExists/putPrivateObject) và auth-service được thay bằng fake; bộ sinh PDF là bản thật.
 */

function patch<T extends object, K extends keyof T>(obj: T, key: K, impl: unknown): () => void {
  const original = obj[key];
  (obj as any)[key] = impl;
  return () => {
    (obj as any)[key] = original;
  };
}

const baseContract = {
  id: "c-1",
  clientUserId: "client-1",
  ptUserId: "pt-1",
  packageName: "Gói 12 buổi",
  totalSessions: 12,
  price: 3_000_000,
  pricePerSession: 250_000,
  startDate: null,
  endDate: null,
  terms: "Điều khoản",
  notes: null,
  createdAt: new Date("2026-10-01T00:00:00Z"),
};

function setup(opts: { bucket?: boolean } = {}) {
  const restores: Array<() => void> = [];
  const state = { puts: [] as Array<{ key: string; body: Buffer }>, updates: [] as any[], heads: [] as string[], exists: new Set<string>() };
  const prevBucket = process.env.USER_UPLOAD_BUCKET;
  if (opts.bucket) process.env.USER_UPLOAD_BUCKET = "fake-bucket";
  else delete process.env.USER_UPLOAD_BUCKET;
  restores.push(() => {
    if (prevBucket === undefined) delete process.env.USER_UPLOAD_BUCKET;
    else process.env.USER_UPLOAD_BUCKET = prevBucket;
  });
  // Cổng S3 giả ở tầng S3Client.send (HEAD/PUT) nên chạy đúng mã thật của s3-upload.service; không có mạng/AWS thật.
  process.env.AWS_REGION = process.env.AWS_REGION || "ap-southeast-1";
  process.env.AWS_ACCESS_KEY_ID = process.env.AWS_ACCESS_KEY_ID || "AKIAFAKEFAKEFAKEFAKE";
  process.env.AWS_SECRET_ACCESS_KEY = process.env.AWS_SECRET_ACCESS_KEY || "fakefakefakefakefakefakefakefakefakefake";
  restores.push(patch(S3Client.prototype as any, "send", async (cmd: any) => {
    if (cmd instanceof HeadObjectCommand) {
      state.heads.push(cmd.input.Key as string);
      if (state.exists.has(cmd.input.Key as string)) return {};
      throw Object.assign(new Error("NotFound"), { name: "NotFound", $metadata: { httpStatusCode: 404 } });
    }
    if (cmd instanceof PutObjectCommand) {
      state.puts.push({ key: cmd.input.Key as string, body: cmd.input.Body as Buffer });
      return {};
    }
    throw new Error("unexpected S3 command " + cmd?.constructor?.name);
  }));
  restores.push(patch(authServiceClient, "internalGet", async (url: string) => ({
    data: { user: { email: url.endsWith("pt-1") ? "pt@x.vn" : "client@x.vn", firstName: "A", lastName: "B", isActive: true } },
  })));
  restores.push(patch(contractRepository, "update", async (id: string, data: any) => { state.updates.push({ id, data }); return {}; }));
  return { state, restore: () => restores.reverse().forEach((r) => r()) };
}

test("S3 ref + object present: serves it as-is, no regeneration, no DB write", async () => {
  const { state, restore } = setup({ bucket: true });
  try {
    state.exists.add("contracts/c-1/contract.pdf");
    const t = await contractService.resolveContractPdf({ ...baseContract, contractPdfPath: "s3://contracts/c-1/contract.pdf" });
    assert.deepEqual(t, { kind: "s3", key: "contracts/c-1/contract.pdf" });
    assert.equal(state.puts.length, 0);
    assert.equal(state.updates.length, 0);
  } finally { restore(); }
});

test("local path in DB but file missing on Lambda (bucket set): regenerates PDF into S3 and stores the S3 ref", async () => {
  const { state, restore } = setup({ bucket: true });
  try {
    const t = await contractService.resolveContractPdf({ ...baseContract, contractPdfPath: "uploads/contracts/c-1.pdf" });
    assert.deepEqual(t, { kind: "s3", key: "contracts/c-1/contract.pdf" });
    assert.equal(state.puts.length, 1);
    assert.equal(state.puts[0].key, "contracts/c-1/contract.pdf");
    assert.equal(state.puts[0].body.subarray(0, 4).toString(), "%PDF", "body must be a real PDF produced by the real generator");
    assert.deepEqual(state.updates, [{ id: "c-1", data: { contractPdfPath: "s3://contracts/c-1/contract.pdf" } }]);
  } finally { restore(); }
});

test("S3 ref whose object is gone (orphan/deleted): regenerates to the same key, DB path unchanged (no needless write)", async () => {
  const { state, restore } = setup({ bucket: true });
  try {
    const t = await contractService.resolveContractPdf({ ...baseContract, contractPdfPath: "s3://contracts/c-1/contract.pdf" });
    assert.deepEqual(t, { kind: "s3", key: "contracts/c-1/contract.pdf" });
    assert.equal(state.heads.length, 1);
    assert.equal(state.puts.length, 1);
    assert.equal(state.updates.length, 0);
  } finally { restore(); }
});

test("S3 HEAD answers 403 (role has no s3:ListBucket, key absent): treated as missing -> regenerated", async () => {
  const { state, restore } = setup({ bucket: true });
  const undo = patch(S3Client.prototype as any, "send", async (cmd: any) => {
    if (cmd instanceof HeadObjectCommand) throw Object.assign(new Error("Forbidden"), { name: "Forbidden", $metadata: { httpStatusCode: 403 } });
    if (cmd instanceof PutObjectCommand) { state.puts.push({ key: cmd.input.Key as string, body: cmd.input.Body as Buffer }); return {}; }
    throw new Error("unexpected");
  });
  try {
    const t = await contractService.resolveContractPdf({ ...baseContract, contractPdfPath: "s3://contracts/c-1/contract.pdf" });
    assert.deepEqual(t, { kind: "s3", key: "contracts/c-1/contract.pdf" });
    assert.equal(state.puts.length, 1);
  } finally { undo(); restore(); }
});

test("local dev (no bucket): existing file is served from disk, no S3 call, no regeneration", async () => {
  const { state, restore } = setup({ bucket: false });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-"));
  const file = path.join(dir, "c-1.pdf");
  fs.writeFileSync(file, "%PDF-fake");
  try {
    const t = await contractService.resolveContractPdf({ ...baseContract, contractPdfPath: file });
    assert.deepEqual(t, { kind: "file", absPath: file });
    assert.equal(state.heads.length, 0);
    assert.equal(state.puts.length, 0);
  } finally { restore(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("local dev (no bucket): missing file is regenerated onto local disk and the path stays", async () => {
  const { state, restore } = setup({ bucket: false });
  const cwd = process.cwd();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pdfcwd-"));
  process.chdir(dir);
  try {
    const t = await contractService.resolveContractPdf({ ...baseContract, contractPdfPath: "uploads/contracts/c-1.pdf" });
    assert.equal(t.kind, "file");
    assert.ok(fs.existsSync((t as any).absPath));
    assert.equal(fs.readFileSync((t as any).absPath).subarray(0, 4).toString(), "%PDF");
    assert.equal(state.puts.length, 0);
    assert.equal(state.updates.length, 0, "same relative path: no DB write");
  } finally { process.chdir(cwd); restore(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("no stored path at all: 404, nothing generated (PDF only exists after the PT accepts)", async () => {
  const { state, restore } = setup({ bucket: true });
  try {
    await assert.rejects(contractService.resolveContractPdf({ ...baseContract, contractPdfPath: null }), (e: any) => e.status === 404);
    assert.equal(state.puts.length, 0);
  } finally { restore(); }
});

test("auth-service down while regenerating: 503, nothing written", async () => {
  const { state, restore } = setup({ bucket: true });
  const undo = patch(authServiceClient, "internalGet", async () => { throw Object.assign(new Error("down"), { code: "ECONNREFUSED" }); });
  try {
    await assert.rejects(contractService.resolveContractPdf({ ...baseContract, contractPdfPath: "uploads/contracts/c-1.pdf" }), (e: any) => e.status === 503);
    assert.equal(state.puts.length, 0);
  } finally { undo(); restore(); }
});

function fakeRes() {
  const res: any = {
    statusCode: 200, body: undefined, redirected: undefined, sent: undefined,
    status(c: number) { this.statusCode = c; return this; },
    json(b: unknown) { this.body = b; return this; },
    redirect(c: number, u: string) { this.statusCode = c; this.redirected = u; return this; },
    sendFile(p: string) { this.sent = p; return this; },
  };
  return res;
}

test("GET /contracts/:id/pdf: auth check unchanged (stranger 403), party gets a 302 to a presigned URL after regeneration", async () => {
  const { restore, state } = setup({ bucket: true });
  const undo = patch(contractRepository, "findById", async () => ({ ...baseContract, contractPdfPath: "uploads/contracts/c-1.pdf" }));
  try {
    const stranger = fakeRes();
    await contractController.getContractPdf({ params: { id: "c-1" }, headers: { "x-user-id": "x", "x-user-role": "CLIENT" } }, stranger);
    assert.equal(stranger.statusCode, 403);
    assert.equal(state.puts.length, 0, "unauthorized caller must not trigger regeneration");

    const res = fakeRes();
    await contractController.getContractPdf({ params: { id: "c-1" }, headers: { "x-user-id": "client-1", "x-user-role": "CLIENT" } }, res);
    assert.equal(res.statusCode, 302);
    assert.match(res.redirected, /^https:\/\/fake-bucket\.s3\..*X-Amz-Signature=/);
    assert.match(res.redirected, /contracts\/c-1\/contract\.pdf/);
  } finally { undo(); restore(); }
});
