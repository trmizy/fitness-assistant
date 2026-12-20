import test from "node:test";
import assert from "node:assert/strict";
import axios from "axios";
import { __setLambdaInvokeForTests } from "../clients/lambda-http.client";
import { profileService } from "../services/profile.service";
import { profileRepository } from "../repositories/profile.repository";
import { logger } from "@gym-coach/shared";

/**
 * deleteProfile -> xoá hội thoại AI (UC-CLI-05). BACKEND UNIT (không DB, không mạng):
 * repository, lambda invoke và axios HTTP đều được thay bằng stub.
 */
type Call = { functionName: string; method: string; path: string; headers: Record<string, string> };
let calls: Call[] = [];
const origDelete = (profileRepository as any).deleteProfileAndInBodyByUserId;
const origAxiosDelete = axios.delete;
const origWarn = logger.warn;
const origEnv = process.env.AI_LAMBDA_NAME;
let warns: unknown[][] = [];

test.beforeEach(() => {
  calls = [];
  warns = [];
  (profileRepository as any).deleteProfileAndInBodyByUserId = async () => undefined;
  (logger as any).warn = (...a: unknown[]) => { warns.push(a); };
});
test.afterEach(() => {
  (profileRepository as any).deleteProfileAndInBodyByUserId = origDelete;
  axios.delete = origAxiosDelete;
  (logger as any).warn = origWarn;
  if (origEnv === undefined) delete process.env.AI_LAMBDA_NAME; else process.env.AI_LAMBDA_NAME = origEnv;
  __setLambdaInvokeForTests(null);
});
const tick = () => new Promise((r) => setTimeout(r, 20));

test("AI_LAMBDA_NAME set: invokes the AI Lambda with DELETE /internal/users/:id + x-service-secret", async () => {
  process.env.AI_LAMBDA_NAME = "fitness-assistant-dev-ai";
  __setLambdaInvokeForTests(async (c) => { calls.push(c); return { statusCode: 200, body: { deleted: true } }; });
  const r = await profileService.deleteProfile("u-1");
  assert.equal(r.message, "Profile deleted successfully");
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].functionName, "fitness-assistant-dev-ai");
  assert.equal(calls[0].method, "DELETE");
  assert.equal(calls[0].path, "/internal/users/u-1");
  assert.ok(calls[0].headers["x-service-secret"]);
  assert.equal(warns.length, 0);
});

test("AI Lambda failure: deleteProfile still succeeds and the failure is logged with userId", async () => {
  process.env.AI_LAMBDA_NAME = "fitness-assistant-dev-ai";
  __setLambdaInvokeForTests(async () => ({ statusCode: 500, body: {} }));
  const r = await profileService.deleteProfile("u-2");
  assert.equal(r.message, "Profile deleted successfully");
  await tick();
  assert.equal(warns.length, 1);
  const meta = warns[0][1] as Record<string, unknown>;
  assert.equal(meta.userId, "u-2");
  assert.ok(!JSON.stringify(warns[0]).includes(process.env.INTERNAL_SERVICE_SECRET ?? "\u0000none"));
});

test("no AI_LAMBDA_NAME: HTTP fallback defaults to ai-service port 3003", async () => {
  delete process.env.AI_LAMBDA_NAME;
  const delEnv = process.env.AI_SERVICE_URL; delete process.env.AI_SERVICE_URL;
  let url = "";
  (axios as any).delete = async (u: string) => { url = u; return {}; };
  try {
    await profileService.deleteProfile("u-3");
    await tick();
    assert.equal(url, "http://localhost:3003/internal/users/u-3");
  } finally { if (delEnv !== undefined) process.env.AI_SERVICE_URL = delEnv; }
});
