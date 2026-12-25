/**
 * TEST FIXTURE — the shared constant-time secret check (secretMatches) and the gateway fast path
 * that now uses it (readGatewayVerifiedUser). Same answers as the old ===/includes checks; only
 * the timing behaviour changed, which a unit test cannot measure, so this pins the semantics.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { secretMatches, readGatewayVerifiedUser } from "@gym-coach/shared";

test("secretMatches: exact match only; empty, missing, near-miss and longer values never match", () => {
  const real = "a-real-internal-secret-value";
  assert.equal(secretMatches(real, [real]), true);
  assert.equal(secretMatches(real, [undefined, "", "other", real]), true, "any accepted value");
  assert.equal(secretMatches(real.slice(0, -1), [real]), false, "one char short");
  assert.equal(secretMatches(real + "x", [real]), false, "one char longer");
  assert.equal(secretMatches(real.toUpperCase(), [real]), false, "case-sensitive");
  assert.equal(secretMatches("", [real]), false);
  assert.equal(secretMatches(undefined, [real]), false);
  assert.equal(secretMatches(null, [real]), false);
  assert.equal(secretMatches("", [""]), false, "empty never matches empty");
  assert.equal(secretMatches(real, []), false, "nothing configured");
  assert.equal(secretMatches(real, [undefined, null, ""]), false, "only blanks configured");
});

test("readGatewayVerifiedUser: identity only with a matching x-gateway-secret and an x-user-id", () => {
  const saved = { s: process.env.INTERNAL_SERVICE_SECRET, a: process.env.INTERNAL_API_SECRET };
  try {
    process.env.INTERNAL_SERVICE_SECRET = "svc-secret-1";
    process.env.INTERNAL_API_SECRET = "api-secret-2";
    const base = { "x-user-id": "u1", "x-user-email": "u1@example.test", "x-user-role": "PT" };

    assert.deepEqual(readGatewayVerifiedUser({ ...base, "x-gateway-secret": "svc-secret-1" }), {
      id: "u1",
      email: "u1@example.test",
      role: "PT",
    });
    assert.equal(readGatewayVerifiedUser({ ...base, "x-gateway-secret": "api-secret-2" })?.id, "u1", "legacy name accepted");
    assert.equal(readGatewayVerifiedUser({ ...base, "x-gateway-secret": ["svc-secret-1", "junk"] })?.id, "u1", "first header value");
    assert.equal(readGatewayVerifiedUser({ ...base, "x-gateway-secret": "svc-secret-" }), null, "near miss");
    assert.equal(readGatewayVerifiedUser({ ...base, "x-gateway-secret": "" }), null);
    assert.equal(readGatewayVerifiedUser({ ...base }), null, "no secret header");
    assert.equal(readGatewayVerifiedUser({ "x-gateway-secret": "svc-secret-1" }), null, "no user id");

    delete process.env.INTERNAL_SERVICE_SECRET;
    delete process.env.INTERNAL_API_SECRET;
    assert.equal(readGatewayVerifiedUser({ ...base, "x-gateway-secret": "svc-secret-1" }), null, "nothing configured");
  } finally {
    if (saved.s === undefined) delete process.env.INTERNAL_SERVICE_SECRET;
    else process.env.INTERNAL_SERVICE_SECRET = saved.s;
    if (saved.a === undefined) delete process.env.INTERNAL_API_SECRET;
    else process.env.INTERNAL_API_SECRET = saved.a;
  }
});
