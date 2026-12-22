import assert from "node:assert/strict";
import test from "node:test";
import {
  buildSequentialScheduleEntries,
  buildWeekdayScheduleEntries,
} from "../utils/ai-plan-schedule.util";

const utc = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const keys = (entries: { date: Date }[]) => entries.map((e) => e.date.toISOString().slice(0, 10));

test("QA 2026-12-22: Mon/Wed/Fri from Wed 23/12 x 4 weeks -> exactly 12 sessions, none before the start date", () => {
  const entries = buildWeekdayScheduleEntries({
    startDate: utc("2026-12-23"), // Wednesday
    selectedWeekdays: [1, 3, 5],
    dayCount: 3,
    repeatWeeks: 4,
  });
  assert.equal(entries.length, 12);
  for (const entry of entries) assert.ok(entry.date.getTime() >= utc("2026-12-23").getTime());
  assert.equal(keys(entries)[0], "2026-12-23");
  assert.equal(new Set(keys(entries)).size, 12, "no two sessions share a date");
  // Chronological output.
  assert.deepEqual(keys(entries), [...keys(entries)].sort());
  // Day i stays tied to selectedWeekdays[i]: Day 1 is always a Monday, Day 2 Wednesday, Day 3 Friday.
  for (const entry of entries) assert.equal(entry.date.getUTCDay(), [1, 3, 5][entry.dayIndex]);
});

test("a date already occupied is shifted by a week, so the promised count is still created", () => {
  const entries = buildWeekdayScheduleEntries({
    startDate: utc("2026-12-23"),
    selectedWeekdays: [1, 3, 5],
    dayCount: 3,
    repeatWeeks: 4,
    occupiedDates: ["2026-12-25", "2027-01-13"],
  });
  assert.equal(entries.length, 12);
  const got = keys(entries);
  assert.ok(!got.includes("2026-12-25"));
  assert.ok(!got.includes("2027-01-13"));
  assert.equal(new Set(got).size, 12);
  for (const entry of entries) assert.ok(entry.date.getTime() >= utc("2026-12-23").getTime());
});

test("start on the selected weekday itself places Day on the start date (not a week later)", () => {
  const entries = buildWeekdayScheduleEntries({ startDate: utc("2026-12-21"), selectedWeekdays: [1], dayCount: 1, repeatWeeks: 2 });
  assert.deepEqual(keys(entries), ["2026-12-21", "2026-12-28"]);
});

test("fewer program days than selected weekdays still creates the promised number of sessions (days cycle)", () => {
  const entries = buildWeekdayScheduleEntries({ startDate: utc("2026-12-22"), selectedWeekdays: [1, 3, 5], dayCount: 2, repeatWeeks: 2 });
  assert.equal(entries.length, 6);
  assert.deepEqual(entries.map((e) => e.dayIndex).sort(), [0, 0, 0, 0, 1, 1]);
});

test("sequential schedule: consecutive days from the start date, shifted past occupied dates, never before start", () => {
  const entries = buildSequentialScheduleEntries({
    startDate: utc("2026-12-23"),
    dayCount: 3,
    repeatWeeks: 2,
    occupiedDates: ["2026-12-24"],
  });
  assert.equal(entries.length, 6);
  const got = keys(entries);
  assert.ok(!got.includes("2026-12-24"));
  assert.equal(got[0], "2026-12-23");
  assert.equal(new Set(got).size, 6);
  assert.deepEqual(entries.map((e) => e.dayIndex).slice(0, 3), [0, 1, 2], "Day order is preserved after a shift");
});

test("empty inputs produce no sessions", () => {
  assert.deepEqual(buildWeekdayScheduleEntries({ startDate: utc("2026-12-23"), selectedWeekdays: [], dayCount: 3, repeatWeeks: 4 }), []);
  assert.deepEqual(buildSequentialScheduleEntries({ startDate: utc("2026-12-23"), dayCount: 0, repeatWeeks: 4 }), []);
});
