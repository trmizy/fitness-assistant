/**
 * B6 + B7 (partner audit 2026-12-06), không cần DB.
 *  B7: DELETE memory trả CÙNG một phản hồi (404 MEMORY_NOT_FOUND) cho id không tồn tại và id của người khác, nên không dò được id.
 *  B6: filterVersionHistory chỉ cho người ngoài thấy các version APPROVED (đọc được cả hàng snake_case của truy vấn đệ quy).
 * TEST FIXTURE: repository được thay bằng bản giả trong tiến trình.
 */
import test from "node:test";
import assert from "node:assert/strict";
import type { Request, Response } from "express";
import { memoryController } from "../controllers/memory.controller";
import { conversationRepository } from "../repositories/conversation.repository";
import { filterVersionHistory } from "../services/marketplace.service";

function run(userId: string, memoryId: string) {
  const out: { status: number; body: unknown } = { status: 200, body: undefined };
  const res = {
    status(code: number) { out.status = code; return res; },
    json(b: unknown) { out.body = b; return res; },
  } as unknown as Response;
  const req = { context: { userId }, params: { memoryId } } as unknown as Request;
  return memoryController.remove(req, res, (e?: unknown) => { throw e; }).then(() => out);
}

test("B7: DELETE memory - unknown id and someone else's id give the identical 404 response", async (t) => {
  const repo = conversationRepository as any;
  const deleted: string[] = [];
  t.mock.method(repo, "findMemoryById", async (id: string) => (id === "mine" ? { id, userId: "u1" } : id === "theirs" ? { id, userId: "u2" } : null));
  t.mock.method(repo, "deleteUserMemory", async (id: string) => { deleted.push(id); });

  const unknown = await run("u1", "nope");
  const foreign = await run("u1", "theirs");
  assert.equal(unknown.status, 404);
  assert.equal(foreign.status, 404);
  assert.deepEqual((foreign.body as any).error?.code ?? (foreign.body as any).code, (unknown.body as any).error?.code ?? (unknown.body as any).code);
  assert.deepEqual(deleted, [], "nothing was deleted for either");

  const mine = await run("u1", "mine");
  assert.equal(mine.status, 200);
  assert.deepEqual(deleted, ["mine"]);
});

test("B6: filterVersionHistory hides non-APPROVED versions from a stranger, not from owner/admin", () => {
  const rows = [
    { id: "a", version: 1, moderation_status: "APPROVED" },
    { id: "b", version: 2, moderation_status: "REJECTED" },
    { id: "c", version: 3, moderationStatus: "SUBMITTED" },
    { id: "d", version: 4, moderationStatus: "APPROVED" },
  ];
  assert.deepEqual(filterVersionHistory(rows, false).map((r) => r.id), ["a", "d"]);
  assert.equal(filterVersionHistory(rows, true).length, 4);
});
