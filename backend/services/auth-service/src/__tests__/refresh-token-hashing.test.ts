import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { authService, issueSessionFor } from "../services/auth.service";
import { authRepository, hashRefreshToken, prisma } from "../repositories/auth.repository";

/**
 * Refresh token chỉ được lưu dạng SHA-256 trong DB. Không có DB thật: prisma.refreshToken được thay bằng một kho
 * in-memory (TEST FIXTURE) để kiểm tra giá trị thực sự đi xuống Prisma và luồng refresh/logout vẫn chạy.
 */
const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const USER = { id: "u1", email: "u1@example.com", firstName: "U", lastName: "One", role: "CUSTOMER", isActive: true };

type Row = Record<string, any>;

function installFakeRefreshTable() {
  const rows: Row[] = [];
  const calls: Array<{ op: string; arg: any }> = [];
  const model = (prisma as any).refreshToken;
  const original = { create: model.create, findUnique: model.findUnique, deleteMany: model.deleteMany };
  let seq = 0;
  model.create = async (arg: any) => {
    calls.push({ op: "create", arg });
    const row = { id: `r${++seq}`, platform: "web", sessionId: null, revokedAt: null, createdAt: new Date(), ...arg.data };
    rows.push(row);
    return row;
  };
  model.findUnique = async (arg: any) => {
    calls.push({ op: "findUnique", arg });
    const row = rows.find((r) => r.token === arg.where.token);
    return row ? { ...row, user: USER } : null;
  };
  model.deleteMany = async (arg: any) => {
    calls.push({ op: "deleteMany", arg });
    const w = arg.where;
    const hit = rows.filter((r) => (w.id === undefined || r.id === w.id) && (w.token === undefined || r.token === w.token) && (w.revokedAt !== null || r.revokedAt === null));
    for (const r of hit) rows.splice(rows.indexOf(r), 1);
    return { count: hit.length };
  };
  return {
    rows,
    calls,
    restore: () => Object.assign(model, original),
  };
}

test("hashRefreshToken is lowercase hex SHA-256 of the UTF-8 token", () => {
  const raw = "eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOiJ1MSJ9.sig";
  assert.equal(hashRefreshToken(raw), sha256(raw));
  assert.match(hashRefreshToken(raw), /^[0-9a-f]{64}$/);
  assert.notEqual(hashRefreshToken(raw), raw);
});

test("createRefreshToken passes only the hash to prisma, never the raw token", async () => {
  const fake = installFakeRefreshTable();
  try {
    const raw = "raw.refresh.token";
    await authRepository.createRefreshToken({ token: raw, userId: "u1", expiresAt: new Date(Date.now() + 1000), platform: "mobile", sessionId: "s1" });
    const create = fake.calls.find((c) => c.op === "create")!;
    assert.equal(create.arg.data.token, sha256(raw));
    assert.equal(create.arg.data.platform, "mobile", "other fields must pass through unchanged");
    assert.equal(create.arg.data.sessionId, "s1");
    assert.ok(!JSON.stringify(fake.calls).includes(raw), "the raw token must not appear anywhere in the prisma calls");
  } finally {
    fake.restore();
  }
});

test("findRefreshToken and deleteRefreshTokenByValue look up by hash, not by the raw token", async () => {
  const fake = installFakeRefreshTable();
  try {
    const raw = "raw.refresh.token.2";
    await authRepository.createRefreshToken({ token: raw, userId: "u1", expiresAt: new Date(Date.now() + 1000) });
    const found = await authRepository.findRefreshToken(raw);
    assert.ok(found, "a row created from the raw token is found with the raw token");
    assert.equal(fake.calls.find((c) => c.op === "findUnique")!.arg.where.token, sha256(raw));
    assert.equal(await authRepository.findRefreshToken(sha256(raw)), null, "the stored hash itself must not be usable as a token");

    const del = await authRepository.deleteRefreshTokenByValue(raw);
    assert.equal(del.count, 1);
    assert.equal(fake.calls.filter((c) => c.op === "deleteMany").at(-1)!.arg.where.token, sha256(raw));
    assert.ok(!JSON.stringify(fake.calls).includes(raw));
  } finally {
    fake.restore();
  }
});

test("flow: issueSessionFor -> refresh (rotation) -> logout works and the table only ever holds hashes", async () => {
  const fake = installFakeRefreshTable();
  try {
    const session = await issueSessionFor(USER);
    assert.equal(fake.rows.length, 1);
    assert.equal(fake.rows[0].token, sha256(session.refreshToken));
    assert.notEqual(fake.rows[0].token, session.refreshToken, "client gets the raw token, DB gets the hash");

    const rotated = await authService.refresh(session.refreshToken);
    assert.notEqual(rotated.refreshToken, session.refreshToken);
    assert.equal(fake.rows.length, 1, "old row deleted, new row created");
    assert.equal(fake.rows[0].token, sha256(rotated.refreshToken));

    // token cũ đã bị xoay vòng -> không dùng lại được
    await assert.rejects(() => authService.refresh(session.refreshToken), (e: any) => e.status === 401);

    assert.equal(await authService.logout(rotated.refreshToken), USER.id);
    assert.equal(fake.rows.length, 0);
    assert.equal(await authService.logout(rotated.refreshToken), undefined, "second logout is a no-op");
    for (const r of fake.rows) assert.match(r.token, /^[0-9a-f]{64}$/);
  } finally {
    fake.restore();
  }
});

test("a superseded (revoked) session still answers SESSION_REPLACED when refreshing with the raw token", async () => {
  const fake = installFakeRefreshTable();
  try {
    const session = await issueSessionFor(USER);
    fake.rows[0].revokedAt = new Date();
    await assert.rejects(
      () => authService.refresh(session.refreshToken),
      (e: any) => e.status === 401 && e.code === "SESSION_REPLACED",
    );
  } finally {
    fake.restore();
  }
});
