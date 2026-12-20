import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import app from "../app";
import { prisma } from "../repositories/conversation.repository";

/**
 * POST /ai/feedback chỉ được cập nhật hội thoại CỦA người đã xác thực. TEST FIXTURE: không có DB thật; `conversation.updateMany`
 * của Prisma được thay bằng một kho in-memory mô phỏng đúng ngữ nghĩa `where { id, userId }` (khớp chính xác, kể cả userId NULL).
 */
const CONV_A = "11111111-1111-4111-8111-111111111111"; // của user-a
const CONV_B = "22222222-2222-4222-8222-222222222222"; // của user-b
const CONV_NULL = "33333333-3333-4333-8333-333333333333"; // hội thoại cũ, không có chủ
const MISSING = "44444444-4444-4444-8444-444444444444";

type Conv = { id: string; userId: string | null; feedback: number | null };
let store: Conv[] = [];
let calls: any[] = [];
const model = (prisma as any).conversation;
const original = { updateMany: model.updateMany, update: model.update };

test.beforeEach(() => {
  process.env.INTERNAL_SERVICE_SECRET = "test-internal-secret";
  store = [
    { id: CONV_A, userId: "user-a", feedback: null },
    { id: CONV_B, userId: "user-b", feedback: null },
    { id: CONV_NULL, userId: null, feedback: null },
  ];
  calls = [];
  model.updateMany = async (arg: any) => {
    calls.push({ op: "updateMany", arg });
    const w = arg.where;
    const hit = store.filter((c) => (w.id === undefined || c.id === w.id) && (!("userId" in w) || c.userId === w.userId));
    for (const c of hit) c.feedback = arg.data.feedback;
    return { count: hit.length };
  };
  // Đường cũ (update theo id không lọc chủ): nếu code còn gọi nó, test phải thấy.
  model.update = async (arg: any) => {
    calls.push({ op: "update", arg });
    const c = store.find((x) => x.id === arg.where.id);
    if (!c) throw new Error("not found");
    c.feedback = arg.data.feedback;
    return c;
  };
});

test.afterEach(() => {
  model.updateMany = original.updateMany;
  model.update = original.update;
});

const asUser = (userId: string) => ({ Authorization: "Bearer test-token", "x-user-id": userId, "x-internal-token": "test-internal-secret" });
const fb = (id: string) => store.find((c) => c.id === id)!.feedback;

test("owner can rate their own conversation", async () => {
  const res = await request(app).post("/ai/feedback").set(asUser("user-a")).send({ conversationId: CONV_A, feedback: 1 });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(fb(CONV_A), 1);
  assert.deepEqual(calls[0].arg.where, { id: CONV_A, userId: "user-a" }, "update must be scoped atomically by id AND userId");
});

test("another user's conversation gives 404 and is not modified", async () => {
  const res = await request(app).post("/ai/feedback").set(asUser("user-a")).send({ conversationId: CONV_B, feedback: -1 });
  assert.equal(res.status, 404);
  assert.equal(fb(CONV_B), null);
});

test("non-existing conversation gives the same 404 as someone else's (existence not leaked)", async () => {
  const other = await request(app).post("/ai/feedback").set(asUser("user-a")).send({ conversationId: CONV_B, feedback: 1 });
  const missing = await request(app).post("/ai/feedback").set(asUser("user-a")).send({ conversationId: MISSING, feedback: 1 });
  assert.equal(missing.status, 404);
  assert.deepEqual(missing.body, other.body);
  assert.match(missing.body.error.message, /Không tìm thấy/);
});

test("conversation with NULL userId cannot be updated by anyone", async () => {
  const res = await request(app).post("/ai/feedback").set(asUser("user-a")).send({ conversationId: CONV_NULL, feedback: 1 });
  assert.equal(res.status, 404);
  assert.equal(fb(CONV_NULL), null);
});

test("no identity gives 401 and never reaches the database", async () => {
  const res = await request(app).post("/ai/feedback").send({ conversationId: CONV_A, feedback: 1 });
  assert.equal(res.status, 401);
  assert.equal(calls.length, 0);
  assert.equal(fb(CONV_A), null);
});

test("a userId in the body is ignored: identity comes from the authenticated request", async () => {
  const res = await request(app)
    .post("/ai/feedback")
    .set(asUser("user-a"))
    .send({ conversationId: CONV_B, feedback: 1, userId: "user-b" });
  assert.equal(res.status, 404);
  assert.equal(fb(CONV_B), null);
  assert.equal(calls.every((c) => c.arg.where.userId === "user-a"), true);
});

test("repository refuses an empty userId instead of dropping the filter", async () => {
  const { conversationRepository } = await import("../repositories/conversation.repository");
  assert.deepEqual(await conversationRepository.updateFeedback(CONV_A, "", 1), { count: 0 });
  assert.deepEqual(await conversationRepository.updateFeedback(CONV_A, undefined as any, 1), { count: 0 });
  assert.equal(calls.length, 0);
});
