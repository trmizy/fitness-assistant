/**
 * Quy tắc brand-level của UI đánh giá / báo cáo vấn đề (phản chiếu gym-service). TEST FIXTURE: dòng membership giả, thuần hàm.
 * Run: npx tsx --test src/app/utils/__tests__/membershipScope.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { canReportAtGym, canReviewAtGym } from "../membershipScope";

const now = new Date("2026-12-08T00:00:00Z");
const row = (o: Partial<{ gymId: string; brandId: string | null; status: string; endDate: string | null }> = {}) => ({ gymId: "A", brandId: "B1", status: "ACTIVE", endDate: null, ...o });

describe("review eligibility", () => {
  it("mua ở chi nhánh A, đánh giá chi nhánh B cùng brand: được", () => {
    assert.equal(canReviewAtGym([row()], "B", "B1"), true);
  });
  it("brand khác / không biết brand của chi nhánh: không", () => {
    assert.equal(canReviewAtGym([row({ brandId: "B2" })], "B", "B1"), false);
    assert.equal(canReviewAtGym([row()], "B", null), false);
    assert.equal(canReviewAtGym([row()], "B", undefined), false);
  });
  it("chi nhánh không brand: chỉ gói mua ngay tại đó", () => {
    assert.equal(canReviewAtGym([row({ brandId: null })], "A", null), true);
    assert.equal(canReviewAtGym([row()], "Z", null), false);
  });
  it("CANCELLED / PENDING_PAYMENT không; EXPIRED có", () => {
    assert.equal(canReviewAtGym([row({ status: "CANCELLED" })], "B", "B1"), false);
    assert.equal(canReviewAtGym([row({ status: "PENDING_PAYMENT" })], "B", "B1"), false);
    assert.equal(canReviewAtGym([row({ status: "EXPIRED" })], "B", "B1"), true);
  });
});

describe("report eligibility", () => {
  it("cùng brand khác chi nhánh: ACTIVE được", () => {
    assert.equal(canReportAtGym([row()], "B", "B1", now), true);
  });
  it("EXPIRED trong 30 ngày được, quá 30 ngày không", () => {
    assert.equal(canReportAtGym([row({ status: "EXPIRED", endDate: "2026-11-20T00:00:00Z" })], "B", "B1", now), true);
    assert.equal(canReportAtGym([row({ status: "EXPIRED", endDate: "2026-10-01T00:00:00Z" })], "B", "B1", now), false);
    assert.equal(canReportAtGym([row({ status: "EXPIRED", endDate: null })], "B", "B1", now), false);
  });
  it("brand khác không", () => {
    assert.equal(canReportAtGym([row({ brandId: "B2" })], "B", "B1", now), false);
  });
});
