/* Lucian UX/UI Prompt #262 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#262 */
/**
 * Branch locator helpers (badge mở/đóng từng chi nhánh, khoảng cách, link chỉ đường). CODE/UNIT only.
 * Run: npx tsx --test src/app/components/gym/__tests__/branchLocator.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { branchBadge, directionsUrl, formatDistanceKm, haversineKm } from "../branchLocator";

const day = (d: string, type: string, o: number | null = null, c: number | null = null) => ({ day: d, type, openMinute: o, closeMinute: c });
const DAYS = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY", "SUNDAY"];
// Mon-Fri 05:00-21:00, Sat 24h, Sun closed
const WEEK = [...DAYS.slice(0, 5).map((d) => day(d, "OPEN", 300, 1260)), day("SATURDAY", "ALL_DAY"), day("SUNDAY", "CLOSED")];
// 2026-11-16 is a Monday. Vietnam = UTC+7.
const vn = (iso: string) => new Date(`${iso}+07:00`);

describe("branchBadge", () => {
  it("temporarily closed wins over any hours", () => {
    assert.deepEqual(branchBadge({ hours: WEEK, isTemporarilyClosed: true, now: vn("2026-11-16T10:00:00") }), { state: "closed", label: "Tạm đóng cửa" });
    assert.equal(branchBadge({ hours: WEEK, isOpen: false, now: vn("2026-11-16T10:00:00") })?.label, "Tạm đóng cửa");
  });
  it("no data -> null (badge hidden, never guessed); old API without fields -> null", () => {
    assert.equal(branchBadge({}), null);
    assert.equal(branchBadge({ hours: [] }), null);
    assert.equal(branchBadge({ hours: undefined, isTemporarilyClosed: false, isOpen: true }), null);
  });
  it("open now: until closing time (Vietnam clock)", () => {
    assert.deepEqual(branchBadge({ hours: WEEK, now: vn("2026-11-16T10:00:00") }), { state: "open", label: "Đang mở · đến 21:00" });
    // 03:00Z Monday = 10:00 VN regardless of machine zone
    assert.equal(branchBadge({ hours: WEEK, now: new Date("2026-11-16T03:00:00Z") })?.state, "open");
  });
  it("closed before opening today / after closing tonight / over a closed day", () => {
    assert.equal(branchBadge({ hours: WEEK, now: vn("2026-11-16T04:00:00") })?.label, "Đã đóng · mở lại 05:00");
    assert.equal(branchBadge({ hours: WEEK, now: vn("2026-11-16T22:00:00") })?.label, "Đã đóng · mở lại 05:00 ngày mai");
    // Friday 22:00 -> Saturday is 24h -> opens again 00:00 tomorrow
    assert.equal(branchBadge({ hours: WEEK, now: vn("2026-11-20T22:00:00") })?.label, "Đã đóng · mở lại 00:00 ngày mai");
    // Sunday (closed) -> Monday 05:00 is tomorrow
    assert.equal(branchBadge({ hours: WEEK, now: vn("2026-11-22T10:00:00") })?.label, "Đã đóng · mở lại 05:00 ngày mai");
  });
  it("24h day and closed day types", () => {
    assert.deepEqual(branchBadge({ hours: WEEK, now: vn("2026-11-21T03:00:00") }), { state: "open", label: "Đang mở · 24 giờ" });
    assert.equal(branchBadge({ hours: WEEK, now: vn("2026-11-22T12:00:00") })?.state, "closed");
  });
  it("closed several days ahead names the weekday", () => {
    const hours = [day("MONDAY", "CLOSED"), day("TUESDAY", "CLOSED"), day("WEDNESDAY", "OPEN", 480, 1200), day("THURSDAY", "CLOSED"), day("FRIDAY", "CLOSED"), day("SATURDAY", "CLOSED"), day("SUNDAY", "CLOSED")];
    assert.equal(branchBadge({ hours, now: vn("2026-11-16T10:00:00") })?.label, "Đã đóng · mở lại 08:00 Thứ 4");
  });
  it("overnight close (18:00 -> 02:00)", () => {
    const hours = DAYS.map((d) => day(d, "OPEN", 1080, 120));
    assert.deepEqual(branchBadge({ hours, now: vn("2026-11-16T23:00:00") }), { state: "open", label: "Đang mở · đến 02:00" });
    // 01:00 Tuesday: still inside Monday's shift
    assert.deepEqual(branchBadge({ hours, now: vn("2026-11-17T01:00:00") }), { state: "open", label: "Đang mở · đến 02:00" });
    assert.equal(branchBadge({ hours, now: vn("2026-11-17T03:00:00") })?.label, "Đã đóng · mở lại 18:00");
  });
  it("overnight shift does not leak into a day after a closed/non-overnight day", () => {
    const hours = [day("MONDAY", "CLOSED"), ...DAYS.slice(1).map((d) => day(d, "OPEN", 300, 1260))];
    // Monday 01:00 follows SUNDAY (normal 05-21) -> closed
    assert.equal(branchBadge({ hours, now: vn("2026-11-16T01:00:00") })?.state, "closed");
  });
  it("malformed OPEN row (no minutes) is treated as closed, not as a crash", () => {
    const hours = DAYS.map((d) => ({ day: d, type: "OPEN", openMinute: null, closeMinute: null }));
    assert.equal(branchBadge({ hours, now: vn("2026-11-16T10:00:00") })?.state, "closed");
  });
});

describe("distance", () => {
  it("haversine: same point 0, Ben Thanh -> Landmark 81 about 4.4 km", () => {
    assert.equal(haversineKm({ lat: 10.7721, lng: 106.698 }, { lat: 10.7721, lng: 106.698 }), 0);
    const km = haversineKm({ lat: 10.7721, lng: 106.698 }, { lat: 10.7951, lng: 106.7219 });
    assert.ok(km > 3.5 && km < 4.5, String(km));
  });
  it("Vietnamese format with decimal comma", () => {
    assert.equal(formatDistanceKm(1.2), "1,2 km");
    assert.equal(formatDistanceKm(12), "12,0 km");
    assert.equal(formatDistanceKm(0.04), "<0,1 km");
    assert.equal(formatDistanceKm(0), "<0,1 km");
    assert.equal(formatDistanceKm(135.4), "135 km");
    assert.equal(formatDistanceKm(Number.NaN), "");
  });
  it("directions link uses the same pattern as the header link", () => {
    assert.equal(directionsUrl(10.77, 106.69), "https://www.google.com/maps/dir/?api=1&destination=10.77,106.69");
  });
});
