/**
 * Xuất dữ liệu JSON gộp fitness-service + user-service (hồ sơ, InBody).
 * Chạy: npx tsx --test src/app/utils/__tests__/exportBundle.test.ts (từ frontend/web)
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildExportBundle } from "../exportBundle";

describe("buildExportBundle", () => {
  const fitness = { exportedAt: "2026-12-22T10:00:00.000Z", workouts: [{ id: "w1" }], bodyMetrics: [{ id: "m1" }] };

  it("merges workouts/bodyMetrics with profile and InBody", () => {
    const b = buildExportBundle({
      fitness,
      profile: { id: "p", userId: "u", referralCode: "X", firstName: "Nguyễn", lastName: "Văn A", heightCm: 175, goal: "MUSCLE_GAIN" },
      inbodyHistory: [{ id: "i1", userId: "u", dateOnly: "2026-12-01", weight: 70, bodyFat: 12 }],
    });
    assert.equal(b.exportedAt, fitness.exportedAt);
    assert.deepEqual(b.profile, { firstName: "Nguyễn", lastName: "Văn A", heightCm: 175, goal: "MUSCLE_GAIN" });
    assert.deepEqual(b.inbody, [{ id: "i1", weight: 70, bodyFat: 12 }]);
    assert.equal(b.workouts.length, 1);
    assert.equal(b.bodyMetrics.length, 1);
  });

  it("never leaks internal ids or the referral code from the profile", () => {
    const b = buildExportBundle({ fitness, profile: { userId: "u", referralCode: "X", ptLockSeq: 3, email: "a@b.c" }, inbodyHistory: [] });
    assert.deepEqual(b.profile, { email: "a@b.c" });
  });

  it("tolerates an empty or missing source", () => {
    const b = buildExportBundle({ fitness: null, profile: null, inbodyHistory: undefined, now: new Date("2026-12-22T00:00:00Z") });
    assert.deepEqual(b, { exportedAt: "2026-12-22T00:00:00.000Z", profile: null, inbody: [], workouts: [], bodyMetrics: [] });
  });
});
