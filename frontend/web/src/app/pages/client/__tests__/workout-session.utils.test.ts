/**
 * Partner QA 2026-12-22 (màn kết thúc buổi tập). Evidence label: TEST FIXTURE (pure helpers).
 * Run: npx tsx --test src/app/pages/client/__tests__/workout-session.utils.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  elapsedSessionSeconds,
  formatSessionDuration,
  isScheduleCompleted,
  repsMustBeEntered,
  selectUpcomingSchedules,
  sessionDurationMinutes,
} from "../workout-session.utils";

const isPast = (d: string) => d < "2026-12-22";
const label = (d: string) => d.slice(0, 10);

describe("selectUpcomingSchedules", () => {
  it("không còn liệt kê buổi đã hoàn thành của hôm nay (QA 2026-12-22)", () => {
    const rows = [
      { id: "a", date: "2026-12-22T00:00:00.000Z", status: "COMPLETED" },
      { id: "b", date: "2026-12-23T00:00:00.000Z", status: "NOT_STARTED" },
    ];
    assert.deepEqual(selectUpcomingSchedules(rows, isPast, label).map((r) => r.id), ["b"]);
  });

  it("giữ buổi đang dở và buổi chưa bắt đầu của hôm nay", () => {
    const rows = [
      { id: "a", date: "2026-12-22T00:00:00.000Z", status: "IN_PROGRESS" },
      { id: "b", date: "2026-12-24T00:00:00.000Z", status: "PARTIALLY_COMPLETED" },
    ];
    assert.deepEqual(selectUpcomingSchedules(rows, isPast, label).map((r) => r.id), ["a", "b"]);
  });

  it("loại ngày đã qua và gộp hai dòng cùng ngày", () => {
    const rows = [
      { id: "old", date: "2026-12-20T00:00:00.000Z", status: "NOT_STARTED" },
      { id: "x", date: "2026-12-25T00:00:00.000Z", status: "NOT_STARTED" },
      { id: "y", date: "2026-12-25T00:00:00.000Z", status: "NOT_STARTED" },
    ];
    assert.deepEqual(selectUpcomingSchedules(rows, isPast, label).map((r) => r.id), ["x"]);
  });

  it("không lỗi khi danh sách rỗng hoặc null", () => {
    assert.deepEqual(selectUpcomingSchedules(null, isPast, label), []);
    assert.deepEqual(selectUpcomingSchedules([], isPast, label), []);
  });
});

describe("isScheduleCompleted", () => {
  it("chỉ COMPLETED mới là đã xong", () => {
    assert.equal(isScheduleCompleted({ status: "COMPLETED" }), true);
    assert.equal(isScheduleCompleted({ status: "PARTIALLY_COMPLETED" }), false);
    assert.equal(isScheduleCompleted(undefined), false);
  });
});

describe("thời gian của buổi", () => {
  it("elapsedSessionSeconds trả null khi chưa có mốc bắt đầu", () => {
    assert.equal(elapsedSessionSeconds(null, 10_000), null);
    assert.equal(elapsedSessionSeconds(1_000, 62_400), 61);
    assert.equal(elapsedSessionSeconds(5_000, 1_000), 0);
  });

  it("formatSessionDuration hiện mm:ss, và h:mm:ss từ một giờ", () => {
    assert.equal(formatSessionDuration(0), "00:00");
    assert.equal(formatSessionDuration(754), "12:34");
    assert.equal(formatSessionDuration(3725), "1:02:05");
  });

  it("sessionDurationMinutes làm tròn lên, tối thiểu 1 phút", () => {
    assert.equal(sessionDurationMinutes(null), undefined);
    assert.equal(sessionDurationMinutes(5), 1);
    assert.equal(sessionDurationMinutes(61), 2);
  });

  it("sessionDurationMinutes không vượt 600 phút (giới hạn của API)", () => {
    assert.equal(sessionDurationMinutes(20 * 3600), 600);
  });
});

describe("repsMustBeEntered", () => {
  it("bài có tạ mà kế hoạch không có reps thì phải bắt nhập reps thật (nếu không volume kg×reps = 0)", () => {
    assert.equal(repsMustBeEntered("REPS_LOAD", null), true);
    assert.equal(repsMustBeEntered("REPS_LOAD", undefined), true);
    assert.equal(repsMustBeEntered("REPS_LOAD", 0), true);
    assert.equal(repsMustBeEntered("REPS_LOAD", ""), true);
  });

  it("không bắt nhập khi kế hoạch đã có reps hoặc chế độ khác", () => {
    assert.equal(repsMustBeEntered("REPS_LOAD", 8), false);
    assert.equal(repsMustBeEntered("REPS_LOAD", "10"), false);
    assert.equal(repsMustBeEntered("TIME", null), false);
    assert.equal(repsMustBeEntered("BODYWEIGHT_REPS", null), false);
  });
});
