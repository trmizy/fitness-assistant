/**
 * Số buổi / khoảng ngày của hợp đồng dịch vụ 1-1 và hợp đồng chờ thanh toán.
 * Chạy: npx tsx --test src/app/utils/__tests__/contractSessions.test.ts (từ frontend/web)
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { contractDateRange, isSessionless, sessionsLabel, sessionsPercent } from "../contractSessions";

const fmt = (d: string) => `<${d}>`;

describe("sessions", () => {
  it("a 1-1 service contract (0 total) never shows 0/0 or divides by zero", () => {
    const c = { usedSessions: 0, compensatedSessions: 0, totalSessions: 0 };
    assert.equal(isSessionless(c), true);
    assert.equal(sessionsLabel(c), "Không tính theo buổi");
    assert.equal(sessionsPercent(c), 0);
  });
  it("a package contract shows used+compensated over total", () => {
    const c = { usedSessions: 3, compensatedSessions: 1, totalSessions: 10 };
    assert.equal(sessionsLabel(c), "4/10");
    assert.equal(sessionsPercent(c), 40);
    assert.equal(sessionsPercent({ usedSessions: 12, totalSessions: 10 }), 100);
  });
});

describe("contractDateRange", () => {
  it("says so when the contract has not started (pending payment)", () => {
    assert.equal(contractDateRange(null, null, fmt), "Bắt đầu sau khi thanh toán");
  });
  it("handles start-only (open-ended) and both", () => {
    assert.equal(contractDateRange("2026-12-22", null, fmt), "Từ <2026-12-22>");
    assert.equal(contractDateRange("2026-12-22", "2027-03-22", fmt), "<2026-12-22> – <2027-03-22>");
  });
});
