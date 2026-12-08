/**
 * Logic thuần của công tắc "Nhận khách mới" (PT). TEST FIXTURE, không chạm mạng.
 * Chạy: npx tsx --test src/features/__tests__/acceptingClients.test.ts (từ frontend/mobile)
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { ACCEPTING_REASON_MAX, applyAcceptingToProfileCache, readAcceptingState, reasonForRequest } from "../pt/acceptingClients";

describe("readAcceptingState", () => {
  it("defaults to accepting when the field is missing", () => {
    assert.deepEqual(readAcceptingState({ profile: {} }), { accepting: true, reason: "" });
    assert.deepEqual(readAcceptingState(undefined), { accepting: true, reason: "" });
  });
  it("reads the server values", () => {
    assert.deepEqual(readAcceptingState({ profile: { isAcceptingClients: false, notAcceptingReason: "Kín lịch" } }), {
      accepting: false,
      reason: "Kín lịch",
    });
  });
});

describe("reasonForRequest", () => {
  it("sends nothing when turning ON", () => assert.equal(reasonForRequest(true, "abc"), undefined));
  it("turns blank into null so an old reason is cleared", () => assert.equal(reasonForRequest(false, "   "), null));
  it("trims and caps at 500 chars", () => {
    assert.equal(reasonForRequest(false, "  hi  "), "hi");
    assert.equal(reasonForRequest(false, "x".repeat(900))?.length, ACCEPTING_REASON_MAX);
  });
});

describe("applyAcceptingToProfileCache", () => {
  it("patches only the two fields and clears the reason when turned on", () => {
    const old = { profile: { userId: "u1", isAcceptingClients: false, notAcceptingReason: "x", firstName: "A" } };
    assert.deepEqual(applyAcceptingToProfileCache(old, true, undefined), {
      profile: { userId: "u1", isAcceptingClients: true, notAcceptingReason: null, firstName: "A" },
    });
  });
  it("keeps the reason when turned off", () => {
    assert.equal(applyAcceptingToProfileCache({ profile: {} }, false, "Kín lịch").profile.notAcceptingReason, "Kín lịch");
  });
  it("is a no-op without cache", () => assert.equal(applyAcceptingToProfileCache(undefined, false, "a"), undefined));
});
