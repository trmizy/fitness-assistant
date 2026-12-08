/**
 * Ảnh khiếu nại / giấy tờ chi nhánh được tải thẳng lên S3 (presign -> confirm) nhưng route `serve` cũ chỉ đọc đĩa local nên trả 404 trên
 * Lambda. `serve` nay 302 tới presigned GET khi tệp nằm trên S3 (như gym-media), rơi về đĩa khi không có trên S3, và GIỮ NGUYÊN luật quyền
 * (chính chủ, hoặc ADMIN + token đã đính kèm). Unit test: partnerS3 và repository được thay bằng fake, không DB, không mạng.
 */
import test from "node:test";
import assert from "node:assert/strict";

process.env.INTERNAL_SERVICE_SECRET = "unit-test-secret-not-real";

import { partnerS3 } from "../services/partner-s3.service";
import { complaintRepository } from "../repositories/complaint.repository";
import { gymBranchDocumentRepository } from "../repositories/gym-branch-document.repository";
import { complaintPhotoController } from "../controllers/complaint-photo.controller";
import { branchDocumentPhotoController } from "../controllers/branch-document-photo.controller";

const stub = { configured: true, exists: true, presignThrows: false, headForbidden: false, heads: [] as string[], gets: [] as any[] };
const originals = { ...partnerS3 };
const origComplaint = complaintRepository.existsWithPhotoToken;
const origDoc = gymBranchDocumentRepository.existsWithFileToken;
let attached = false;

test.beforeEach(() => {
  stub.configured = true;
  stub.exists = true;
  stub.presignThrows = false;
  stub.headForbidden = false;
  stub.heads = [];
  stub.gets = [];
  attached = false;
  (partnerS3 as any).isConfigured = () => stub.configured;
  (partnerS3 as any).headObject = async (key: string) => { stub.heads.push(key); if (stub.headForbidden) throw Object.assign(new Error('Forbidden'), { name: 'Forbidden', $metadata: { httpStatusCode: 403 } }); return stub.exists ? { contentLength: 10 } : null; };
  (partnerS3 as any).presignGet = async (p: any) => {
    if (stub.presignThrows) throw new Error("boom");
    stub.gets.push(p);
    return "https://bucket.example/get?sig=x";
  };
  (complaintRepository as any).existsWithPhotoToken = async () => attached;
  (gymBranchDocumentRepository as any).existsWithFileToken = async () => attached;
});
test.after(() => {
  Object.assign(partnerS3, originals);
  (complaintRepository as any).existsWithPhotoToken = origComplaint;
  (gymBranchDocumentRepository as any).existsWithFileToken = origDoc;
});

function fakeRes() {
  const res: any = {
    statusCode: 200, body: undefined, redirected: undefined, sent: undefined, headers: {} as Record<string, string>,
    status(c: number) { this.statusCode = c; return this; },
    json(b: unknown) { this.body = b; return this; },
    set(k: string, v: string) { this.headers[k] = v; return this; },
    redirect(c: number, u: string) { this.statusCode = c; this.redirected = u; return this; },
    sendFile(p: string) { this.sent = p; return this; },
  };
  return res;
}
const reqOf = (token: string, userId: string, role = "CLIENT") => ({ params: { token }, user: { userId, role } }) as any;

const cases = [
  { name: "complaint photo", ctl: complaintPhotoController, prefix: "complaint-photos/" },
  { name: "branch document", ctl: branchDocumentPhotoController, prefix: "branch-documents/" },
] as const;

for (const c of cases) {
  test(`${c.name}: own upload on S3 -> 302 to presigned GET, no-store, key under ${c.prefix}`, async () => {
    const res = fakeRes();
    await c.ctl.serve(reqOf("u1-1700-abc.jpg", "u1"), res);
    assert.equal(res.statusCode, 302);
    assert.equal(res.redirected, "https://bucket.example/get?sig=x");
    assert.equal(res.headers["Cache-Control"], "private, no-store");
    assert.deepEqual(stub.heads, [`${c.prefix}u1-1700-abc.jpg`]);
    assert.equal(res.sent, undefined);
  });

  test(`${c.name}: someone else's token -> 403 and S3 is never touched`, async () => {
    const res = fakeRes();
    await c.ctl.serve(reqOf("u1-1700-abc.jpg", "u2"), res);
    assert.equal(res.statusCode, 403);
    assert.equal(stub.heads.length, 0);
    assert.equal(res.redirected, undefined);
  });

  test(`${c.name}: ADMIN needs the token attached; attached -> 302, unattached -> 403`, async () => {
    const denied = fakeRes();
    await c.ctl.serve(reqOf("u1-1700-abc.jpg", "admin", "ADMIN"), denied);
    assert.equal(denied.statusCode, 403);
    assert.equal(stub.heads.length, 0);

    attached = true;
    const ok = fakeRes();
    await c.ctl.serve(reqOf("u1-1700-abc.jpg", "admin", "ADMIN"), ok);
    assert.equal(ok.statusCode, 302);
  });

  test(`${c.name}: bad token characters -> 400`, async () => {
    const res = fakeRes();
    await c.ctl.serve(reqOf("../etc/passwd", "u1"), res);
    assert.equal(res.statusCode, 400);
  });

  test(`${c.name}: bucket configured but object absent -> falls back to disk (404 when no local file), no redirect`, async () => {
    stub.exists = false;
    const res = fakeRes();
    await c.ctl.serve(reqOf("u1-1700-nope.jpg", "u1"), res);
    assert.equal(res.statusCode, 404);
    assert.equal(res.redirected, undefined);
  });

  test(`${c.name}: S3 HEAD 403 (no s3:ListBucket, absent key) -> treated as not on S3, falls back to disk 404 (not 503)`, async () => {
    stub.headForbidden = true;
    const res = fakeRes();
    await c.ctl.serve(reqOf("u1-1700-nope.jpg", "u1"), res);
    assert.equal(res.statusCode, 404);
  });

  test(`${c.name}: no bucket configured (local dev) -> S3 untouched, disk path as before`, async () => {
    stub.configured = false;
    const res = fakeRes();
    await c.ctl.serve(reqOf("u1-1700-nope.jpg", "u1"), res);
    assert.equal(res.statusCode, 404);
    assert.equal(stub.heads.length, 0);
  });

  test(`${c.name}: presign failure -> 503 MEDIA_UNAVAILABLE`, async () => {
    stub.presignThrows = true;
    const res = fakeRes();
    await c.ctl.serve(reqOf("u1-1700-abc.jpg", "u1"), res);
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.error.code, "MEDIA_UNAVAILABLE");
  });
}
