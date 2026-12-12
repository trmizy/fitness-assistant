/**
 * AI Coach composer (Lucian #452 port): the pure logic — line clamp, send-button state machine,
 * bump rules, running-light geometry, fresh-message tracking.
 * Evidence label: TEST FIXTURE (pure functions; no device, no rendering).
 *
 * Runs with: npx tsx --test src/features/__tests__/coachComposerLogic.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  BUSY_LABEL,
  BUMP,
  SEND_LABEL,
  bumpFor,
  composerHeight,
  lightAt,
  mixHex,
  newFreshTracker,
  roundedRectPerimeter,
  sendState,
  shouldAnnounceDone,
  tailSegments,
  trackFreshMessages,
} from "../coach/composerLogic";

describe("composerHeight (24px lines, max 4, then scroll)", () => {
  it("never goes below one line", () => {
    assert.deepEqual(composerHeight(0), { height: 24, scrolls: false });
    assert.deepEqual(composerHeight(NaN), { height: 24, scrolls: false });
  });
  it("grows by whole lines", () => {
    assert.equal(composerHeight(24).height, 24);
    assert.equal(composerHeight(25).height, 48);
    assert.equal(composerHeight(48).height, 48);
    assert.equal(composerHeight(72).height, 72);
    assert.equal(composerHeight(96).height, 96);
  });
  it("ignores sub-pixel noise", () => {
    assert.equal(composerHeight(24.4).height, 24);
    assert.equal(composerHeight(48.5).height, 48);
  });
  it("clamps at four lines and scrolls beyond", () => {
    assert.deepEqual(composerHeight(96), { height: 96, scrolls: false });
    assert.deepEqual(composerHeight(97), { height: 96, scrolls: true });
    assert.deepEqual(composerHeight(600), { height: 96, scrolls: true });
  });
});

describe("sendState", () => {
  it("idle, nothing to send: disabled + dimmed, label Gửi", () => {
    assert.deepEqual(sendState(false, false), { generating: false, disabled: true, dimmed: true, label: SEND_LABEL });
  });
  it("idle, can submit: enabled", () => {
    assert.deepEqual(sendState(false, true), { generating: false, disabled: false, dimmed: false, label: SEND_LABEL });
  });
  it("busy: generating, disabled (no stop), not dimmed, label Đang trả lời…", () => {
    const s = sendState(true, false);
    assert.deepEqual(s, { generating: true, disabled: true, dimmed: false, label: BUSY_LABEL });
    assert.equal(BUSY_LABEL, "Đang trả lời…");
  });
  it("busy wins even if canSubmit were true", () => {
    assert.equal(sendState(true, true).disabled, true);
  });
});

describe("bumpFor / shouldAnnounceDone (busy -> idle morph)", () => {
  const idle = { busy: false, canSubmit: false };
  const ready = { busy: false, canSubmit: true };
  const busy = { busy: true, canSubmit: false };
  it("wakes when text appears", () => assert.equal(bumpFor(idle, ready), BUMP.wake));
  it("bumps when generation starts", () => assert.equal(bumpFor(ready, busy), BUMP.start));
  it("bumps when generation ends", () => assert.equal(bumpFor(busy, idle), BUMP.done));
  it("no bump for unrelated changes", () => {
    assert.equal(bumpFor(ready, ready), null);
    assert.equal(bumpFor(ready, idle), null);
    assert.equal(bumpFor(busy, busy), null);
  });
  it("does not wake while busy", () => assert.equal(bumpFor(idle, { busy: true, canSubmit: true }), BUMP.start));
  it("announces only on the busy -> idle edge", () => {
    assert.equal(shouldAnnounceDone(true, false), true);
    assert.equal(shouldAnnounceDone(false, true), false);
    assert.equal(shouldAnnounceDone(false, false), false);
    assert.equal(shouldAnnounceDone(true, true), false);
  });
});

describe("running light geometry", () => {
  it("perimeter of a rounded rect", () => {
    assert.ok(Math.abs(roundedRectPerimeter(100, 50, 0) - 300) < 1e-9);
    assert.ok(Math.abs(roundedRectPerimeter(100, 100, 50) - 2 * Math.PI * 50) < 1e-9);
    // radius is clamped to half the short side
    assert.ok(Math.abs(roundedRectPerimeter(100, 40, 999) - (2 * 60 + 2 * Math.PI * 20)) < 1e-9);
  });
  it("follows the conic stops: transparent <58%, accent-2 at 76%, accent at 88%, transparent at 100%", () => {
    assert.deepEqual(lightAt(0.3), { mix: 0, alpha: 0 });
    assert.deepEqual(lightAt(0.58), { mix: 0, alpha: 0 });
    assert.ok(Math.abs(lightAt(0.67).alpha - 0.5) < 1e-9);
    assert.deepEqual(lightAt(0.76), { mix: 0, alpha: 1 });
    assert.ok(Math.abs(lightAt(0.82).mix - 0.5) < 1e-9);
    assert.deepEqual(lightAt(0.88), { mix: 1, alpha: 1 });
    assert.ok(Math.abs(lightAt(0.94).alpha - 0.5) < 1e-9);
    assert.deepEqual(lightAt(1), { mix: 0, alpha: 0 });
  });
  it("tail segments are contiguous and span 58%..100%", () => {
    const segs = tailSegments(12);
    assert.equal(segs.length, 12);
    assert.ok(Math.abs(segs[0].fromT - 0.58) < 1e-9);
    assert.ok(Math.abs(segs[11].toT - 1) < 1e-9);
    for (let i = 1; i < segs.length; i++) assert.ok(Math.abs(segs[i].fromT - segs[i - 1].toT) < 1e-9);
    assert.ok(Math.max(...segs.map((s) => s.alpha)) > 0.9);
  });
  it("mixHex", () => {
    assert.equal(mixHex("#000000", "#ffffff", 0.5), "rgb(128,128,128)");
    assert.equal(mixHex("#112233", "#112233", 1), "rgb(17,34,51)");
    assert.equal(mixHex("red", "#ffffff", 1), "red");
  });
});

describe("trackFreshMessages (entrance only for newly appended bubbles)", () => {
  it("a loaded thread's history is never fresh", () => {
    const t = newFreshTracker();
    assert.equal(trackFreshMessages(t, "s1", []).size, 0);
    assert.equal(trackFreshMessages(t, "s1", ["a", "b", "c"]).size, 0);
  });
  it("later appended ids are fresh, and stay fresh across re-renders", () => {
    const t = newFreshTracker();
    trackFreshMessages(t, "s1", ["a", "b"]);
    const f = trackFreshMessages(t, "s1", ["a", "b", "u1", "ai1"]);
    assert.deepEqual([...f].sort(), ["ai1", "u1"]);
    assert.deepEqual([...trackFreshMessages(t, "s1", ["a", "b", "u1", "ai1"])].sort(), ["ai1", "u1"]);
  });
  it("the greeting alone is history; the first question after it is fresh", () => {
    const t = newFreshTracker();
    trackFreshMessages(t, "draft", ["greeting"]);
    assert.deepEqual([...trackFreshMessages(t, "draft", ["greeting", "u", "ai"])], ["u", "ai"]);
  });
  it("switching thread key resets: the new thread's history is not fresh", () => {
    const t = newFreshTracker();
    trackFreshMessages(t, "s1", ["a"]);
    trackFreshMessages(t, "s1", ["a", "b"]);
    assert.equal(trackFreshMessages(t, "s2", ["x", "y", "z"]).size, 0);
  });
  it("a thread that hydrates after being empty counts as history", () => {
    const t = newFreshTracker();
    trackFreshMessages(t, "s9", []);
    assert.equal(trackFreshMessages(t, "s9", ["q1", "a1", "q2", "a2"]).size, 0);
  });
});
