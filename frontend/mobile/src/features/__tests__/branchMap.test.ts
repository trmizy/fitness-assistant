/**
 * Full-screen branch map (Lucian #262 store locator synced with a list): open-now badge, distance,
 * list rows, WebView messages, theme tokens and the WebView HTML (escaping, embedded data).
 * Run: npx tsx --test src/features/__tests__/branchMap.test.ts
 * Evidence: TEST FIXTURE (pure functions + generated HTML string) — not a device run.
 * Anchor: 2026-11-16 is a Monday. Vietnam time = UTC+7.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { buildBranchMapHtml, safeJson } from "../services/branchMapHtml";
import {
  branchOpenBadge,
  buildBranchRows,
  formatDistanceKm,
  haversineKm,
  meCommand,
  parseMapMessage,
  pinsFromRows,
  selectCommand,
} from "../services/branchMapModel";
import { APP_SCHEME, mapTokens, tokensCss, withAlpha } from "../services/branchMapTheme";
import type { BranchPin } from "../services/gymDirectory";
import { normalizeGym } from "../services/gymDirectory";
import type { HoursDay, WeekDay } from "../services/gymHours";

const WEEK: WeekDay[] = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY", "SUNDAY"];
const week = (over: Partial<Record<WeekDay, Partial<HoursDay>>> = {}, base: Partial<HoursDay> = { type: "OPEN", openMinute: 360, closeMinute: 1320 }): HoursDay[] =>
  WEEK.map((day) => ({ day, type: "OPEN", openMinute: null, closeMinute: null, ...base, ...(over[day] ?? {}) }) as HoursDay);

/** Monday 2026-11-16 at HH:mm Vietnam time. */
const vn = (hh: number, mm = 0, dayOffset = 0) => new Date(Date.UTC(2026, 10, 16 + dayOffset, hh - 7, mm));

const branch = (over: Partial<BranchPin> = {}): BranchPin => ({
  id: "b1",
  name: "Gymini Quận 1",
  address: "1 Lê Lợi",
  latitude: 10.77,
  longitude: 106.7,
  ...over,
});

describe("branchOpenBadge", () => {
  it("temporarily closed wins over any hours", () => {
    const b = branchOpenBadge({ isTemporarilyClosed: true, operatingHours: week() }, vn(10));
    assert.deepEqual(b, { state: "temp", text: "Tạm đóng cửa" });
  });

  it("no operating hours (absent or empty) → no badge", () => {
    assert.equal(branchOpenBadge({}, vn(10)), null);
    assert.equal(branchOpenBadge({ operatingHours: [] }, vn(10)), null);
  });

  it("open now → 'Đang mở · đến HH:mm' (Vietnam time, not device time)", () => {
    assert.deepEqual(branchOpenBadge({ operatingHours: week() }, vn(10)), { state: "open", text: "Đang mở · đến 22:00" });
    // 2026-11-16 20:00 UTC = 03:00 Tuesday in Vietnam → closed there even though it is 20:00 in UTC.
    const b = branchOpenBadge({ operatingHours: week() }, new Date(Date.UTC(2026, 10, 16, 20, 0)));
    assert.equal(b?.state, "closed");
  });

  it("closed before opening → 'Đã đóng · mở lại HH:mm' (today omits the day)", () => {
    assert.deepEqual(branchOpenBadge({ operatingHours: week() }, vn(5)), { state: "closed", text: "Đã đóng · mở lại 06:00" });
  });

  it("closed after closing → reopens tomorrow, the day is spelled out", () => {
    assert.deepEqual(branchOpenBadge({ operatingHours: week() }, vn(23)), { state: "closed", text: "Đã đóng · mở lại 06:00 ngày mai" });
  });

  it("a closed day skips to the next opening day", () => {
    const hours = week({ TUESDAY: { type: "CLOSED", openMinute: null, closeMinute: null } });
    assert.equal(branchOpenBadge({ operatingHours: hours }, vn(23))?.text, "Đã đóng · mở lại 06:00 Thứ 4");
  });

  it("ALL_DAY → open, no closing time", () => {
    const hours = week({}, { type: "ALL_DAY", openMinute: null, closeMinute: null });
    assert.deepEqual(branchOpenBadge({ operatingHours: hours }, vn(3)), { state: "open", text: "Đang mở · 24 giờ" });
  });

  it("every day CLOSED → plain 'Đã đóng'", () => {
    const hours = week({}, { type: "CLOSED", openMinute: null, closeMinute: null });
    assert.deepEqual(branchOpenBadge({ operatingHours: hours }, vn(10)), { state: "closed", text: "Đã đóng" });
  });

  it("overnight shift 18:00-02:00: open at 23:00 and at 01:00 next day, closed at 03:00", () => {
    const hours = week({}, { type: "OPEN", openMinute: 18 * 60, closeMinute: 2 * 60 });
    assert.deepEqual(branchOpenBadge({ operatingHours: hours }, vn(23)), { state: "open", text: "Đang mở · đến 02:00" });
    assert.deepEqual(branchOpenBadge({ operatingHours: hours }, vn(1, 0, 1)), { state: "open", text: "Đang mở · đến 02:00" });
    assert.deepEqual(branchOpenBadge({ operatingHours: hours }, vn(3, 0, 1)), { state: "closed", text: "Đã đóng · mở lại 18:00" });
  });
});

describe("distance", () => {
  it("haversine: Bến Thành → Landmark 81 is about 4.5 km; same point is 0", () => {
    const d = haversineKm({ lat: 10.7725, lng: 106.698 }, { lat: 10.7951, lng: 106.7218 });
    assert.ok(d > 3.5 && d < 4.5, `got ${d}`);
    assert.equal(haversineKm({ lat: 10, lng: 106 }, { lat: 10, lng: 106 }), 0);
  });

  it("formats with a Vietnamese decimal comma", () => {
    assert.equal(formatDistanceKm(1.23), "1,2 km");
    assert.equal(formatDistanceKm(0.5), "0,5 km");
    assert.equal(formatDistanceKm(0.04), "< 0,1 km");
    assert.equal(formatDistanceKm(12.34), "12,3 km");
    assert.equal(formatDistanceKm(142.6), "143 km");
    assert.equal(formatDistanceKm(NaN), "");
  });
});

describe("buildBranchRows / pinsFromRows", () => {
  const branches: BranchPin[] = [
    branch({ id: "a", name: "A", operatingHours: week() }),
    branch({ id: "b", name: "B", latitude: null, longitude: null }),
    branch({ id: "c", name: "C", latitude: 21.03, longitude: 105.85, isTemporarilyClosed: true }),
    branch({ id: "d", name: "D", latitude: 40.7, longitude: -74 }), // New York: never a pin
  ];

  it("keeps every branch in the list, numbers them, marks the current one; only valid coordinates get a pin", () => {
    const rows = buildBranchRows(branches, { currentId: "a", now: vn(10) });
    assert.deepEqual(rows.map((r) => [r.number, r.id, r.hasPin, r.isCurrent]), [
      [1, "a", true, true],
      [2, "b", false, false],
      [3, "c", true, false],
      [4, "d", false, false],
    ]);
    assert.deepEqual(pinsFromRows(rows).map((p) => p.id), ["a", "c"]);
  });

  it("pin 'off' = known not open now (temporarily closed / closed); unknown hours are not off", () => {
    const pins = pinsFromRows(buildBranchRows(branches, { currentId: "a", now: vn(10) }));
    assert.equal(pins.find((p) => p.id === "a")?.off, false);
    assert.equal(pins.find((p) => p.id === "c")?.off, true);
    const noHours = pinsFromRows(buildBranchRows([branch({ id: "z" })], { currentId: "z", now: vn(10) }));
    assert.equal(noHours[0].off, false);
    assert.equal(noHours[0].badge, null);
    const closed = pinsFromRows(buildBranchRows([branch({ operatingHours: week() })], { currentId: "b1", now: vn(23) }));
    assert.equal(closed[0].off, true);
  });

  it("distance only when a position is given, and only for pinned branches", () => {
    const without = buildBranchRows(branches, { currentId: "a", now: vn(10) });
    assert.ok(without.every((r) => r.distanceKm === null && r.distanceLabel === null));
    const me = { lat: 10.7725, lng: 106.698 };
    const withMe = buildBranchRows(branches, { currentId: "a", now: vn(10), me });
    assert.match(withMe[0].distanceLabel ?? "", /^\d+,\d km$/);
    assert.equal(withMe[1].distanceLabel, null);
    assert.equal(withMe[3].distanceLabel, null);
    assert.match(withMe[2].distanceLabel ?? "", /^\d+(,\d)? km$/);
  });
});

describe("normalizeGym keeps the extended brandBranches contract optional", () => {
  it("old payload (no new fields) still maps; new fields pass through typed", () => {
    const g = normalizeGym({
      id: "g",
      brandBranches: [
        { id: "1", name: "Old", address: "x", latitude: 10, longitude: 106 },
        { id: "2", name: "New", address: "y", latitude: 10, longitude: 106, isOpen: true, isTemporarilyClosed: false, operatingHours: week() },
        { id: "3", name: "Junk", address: "z", latitude: 10, longitude: 106, isOpen: "yes", operatingHours: "nope" },
      ],
    });
    const [a, b, c] = g.brandBranches;
    assert.equal("isOpen" in a || "operatingHours" in a || "isTemporarilyClosed" in a, false);
    assert.equal(b.isOpen, true);
    assert.equal(b.isTemporarilyClosed, false);
    assert.equal(b.operatingHours?.length, 7);
    assert.equal("isOpen" in c || "operatingHours" in c, false);
  });
});

describe("WebView ⇄ native messages", () => {
  it("parses JSON messages and the legacy 'ready' string; rejects everything else", () => {
    assert.deepEqual(parseMapMessage("ready"), { type: "ready" });
    assert.deepEqual(parseMapMessage('{"type":"ready"}'), { type: "ready" });
    assert.deepEqual(parseMapMessage('{"type":"error"}'), { type: "error" });
    assert.deepEqual(parseMapMessage('{"type":"pick","id":"b1"}'), { type: "pick", id: "b1" });
    assert.deepEqual(parseMapMessage('{"type":"directions","id":"b1"}'), { type: "directions", id: "b1" });
    assert.equal(parseMapMessage('{"type":"pick"}'), null);
    assert.equal(parseMapMessage('{"type":"pick","id":""}'), null);
    assert.equal(parseMapMessage('{"type":"other","id":"x"}'), null);
    assert.equal(parseMapMessage("not json"), null);
    assert.equal(parseMapMessage(undefined), null);
  });

  it("builds injectJavaScript commands with the id safely quoted", () => {
    assert.equal(selectCommand("b1"), 'window.__sel&&window.__sel("b1",{"fly":true,"silent":false});true;');
    assert.equal(selectCommand("b1", { fly: true, silent: true }), 'window.__sel&&window.__sel("b1",{"fly":true,"silent":true});true;');
    const evil = selectCommand('x");alert(1);("');
    assert.ok(evil.includes('"x\\");alert(1);(\\""'));
    assert.equal(meCommand(10.5, 106.25), "window.__me&&window.__me(10.5,106.25);true;");
  });
});

describe("theme tokens", () => {
  const accent = { primary: "#22c55e", onPrimary: "#052e16" };
  it("the app ships one dark theme, so the WebView is dark", () => {
    assert.equal(APP_SCHEME, "dark");
  });
  it("maps --ux-* onto the Gymini palette (dark) and the light palette", () => {
    const d = mapTokens("dark", accent);
    assert.equal(d.surface, "#111111");
    assert.equal(d.surface2, "#1f1f1f");
    assert.equal(d.ink, "#f4f4f5");
    assert.equal(d.ink2, "#a1a1aa");
    assert.equal(d.ink3, "#71717a");
    assert.equal(d.line, "#27272a");
    assert.equal(d.accent, "#22c55e");
    assert.equal(d.accentInk, "#052e16");
    const l = mapTokens("light", accent);
    assert.equal(l.surface, "#ffffff");
    assert.equal(l.ink, "#111827");
    assert.equal(l.open, "#059669");
  });
  it("emits every token the HTML reads", () => {
    const css = tokensCss(mapTokens("dark", accent));
    for (const name of ["surface", "surface-2", "ink", "ink-2", "ink-3", "line", "accent", "accent-ink", "shadow-strong", "open", "me", "me-ring"]) {
      assert.ok(css.includes(`--ux-${name}:`), name);
    }
  });
  it("withAlpha", () => {
    assert.equal(withAlpha("#22c55e", 0.16), "rgba(34,197,94,0.16)");
    assert.equal(withAlpha("red", 0.5), "red");
  });
});

describe("buildBranchMapHtml", () => {
  const tokens = mapTokens("dark", { primary: "#22c55e", onPrimary: "#052e16" });
  const evilName = `</script><script>alert(1)</script><!-- "q" 'a' & \u2028`;
  const pins = pinsFromRows(
    buildBranchRows([branch({ id: "x1", name: evilName, operatingHours: week() })], { currentId: "x1", now: vn(10) }),
  );
  const html = buildBranchMapHtml({ pins, currentId: "x1", interactive: true, tokens, reduceMotion: false });

  it("a branch name cannot close or inject a script tag", () => {
    assert.equal((html.match(/<script/g) ?? []).length, 2, "only the Leaflet <script src> and ours");
    assert.equal((html.match(/<\/script>/g) ?? []).length, 2);
    assert.ok(!html.includes("alert(1)</script>"));
    assert.ok(html.includes("\\u003c/script>\\u003cscript>alert(1)"));
    assert.ok(!html.includes("\u2028"), "no raw U+2028");
  });

  it("embeds the data as parseable JSON and the inline script compiles", () => {
    const script = html.slice(html.lastIndexOf("<script>") + 8, html.lastIndexOf("</script>"));
    new Function(script); // throws on a syntax error
    const m = /var d = (\{.*?\});\n/s.exec(script);
    assert.ok(m);
    const d = JSON.parse(m[1]);
    assert.equal(d.pins[0].name, evilName);
    assert.equal(d.currentId, "x1");
    assert.equal(d.full, true);
    assert.equal(d.rm, false);
    assert.deepEqual(d.pins[0].badge, { state: "open", text: "Đang mở · đến 22:00" });
  });

  it("escapes text with esc() where it builds markup (aria-label, bubble)", () => {
    assert.ok(html.includes("function esc(s)"));
    assert.ok(html.includes("'\"':\"&quot;\""));
    assert.ok(html.includes("aria-label=\"'+esc(b.name)+'\""));
    assert.ok(html.includes("<b>'+esc(e.b.name)+'</b>"));
    assert.ok(html.includes("esc(e.b.badge.text)"));
  });

  it("ports the Lucian pin: states, keyframes, curves and the bubble delay", () => {
    for (const s of [".u262-pn.is-off", ".u262-pn.is-hl", ".u262-pn.is-on", ".u262-pn.is-bop", "@keyframes u262-bop", ".u262-bb.is-on", ".u262-me"]) {
      assert.ok(html.includes(s), s);
    }
    assert.ok(html.includes("cubic-bezier(.3,1.7,.5,1)"));
    assert.ok(html.includes("M15 37C15 37 3 23 3 14a12 12 0 0 1 24 0c0 9-12 23-12 23z"));
    assert.ok(html.includes("380"));
    assert.ok(html.includes("duration:.7"));
    assert.ok(html.includes("iconAnchor:[15,38]"));
  });

  it("posts JSON messages and exposes the native → web commands", () => {
    assert.ok(html.includes('post({type:"ready"})'));
    assert.ok(html.includes('post({type:"pick",id:b.id})'));
    assert.ok(html.includes('post({type:"directions",id:cur})'));
    assert.ok(html.includes("window.__sel="));
    assert.ok(html.includes("window.__me="));
    assert.ok(!html.includes("pointerenter"), "no hover on phones");
  });

  it("sets the map view BEFORE creating markers (Leaflet builds a marker's element only on a loaded map)", () => {
    const script = html.slice(html.lastIndexOf("<script>"));
    assert.ok(script.indexOf("map.fitBounds") > 0 || script.indexOf("map.setView") > 0);
    const viewAt = Math.min(...["map.fitBounds", "map.setView"].map((k) => script.indexOf(k)).filter((i) => i >= 0));
    assert.ok(viewAt < script.indexOf("L.marker(p"), "view set before the first marker");
  });

  it("resolves colours through the tokens (no light-dark() / hard-coded #fff pin dot)", () => {
    assert.ok(html.includes("--ux-accent:#22c55e"));
    assert.ok(html.includes("var(--ux-accent)"));
    assert.ok(!html.includes("light-dark("));
  });

  it("reduce motion: class on <body>, flag in the data; preview: no bubble code path data, not interactive", () => {
    const rm = buildBranchMapHtml({ pins, currentId: "x1", interactive: true, tokens, reduceMotion: true });
    assert.ok(rm.includes('class="ux u262 rm"'));
    assert.ok(rm.includes('"rm":true'));
    assert.ok(!html.includes('u262 rm"'));
    const preview = buildBranchMapHtml({ pins, currentId: "x1", interactive: false, tokens, reduceMotion: false });
    assert.ok(preview.includes('"full":false'));
  });

  it("safeJson escapes '<' and line separators", () => {
    assert.equal(safeJson({ a: "<b>" }), '{"a":"\\u003cb>"}');
    assert.ok(!safeJson("\u2028\u2029").includes("\u2028"));
  });
});
