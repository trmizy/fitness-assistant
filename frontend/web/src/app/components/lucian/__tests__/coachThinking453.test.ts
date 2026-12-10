/**
 * AI Coach "thinking" bubble (Lucian #453 header + #454 steps): status -> label mapping, the step state machine
 * (status / first token / done / error / late status), the "N seconds" rule, and render-gating.
 * Pure-logic tests are TEST FIXTURE level; the "source" tests read source text and are CODE AUDIT only.
 * Run: npx tsx --test src/app/components/lucian/__tests__/coachThinking453.test.ts (from frontend/web)
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  COACH_SLOW_NOTICE,
  applyFailure,
  applyFirstToken,
  applyStatus,
  headerText,
  isSlowNotice,
  labelForStatus,
  railFillIndex,
  shouldRenderThinking,
  startThinking,
  stepStates,
  thinkingPhase,
  thoughtSeconds,
  trimStatus,
  type CoachThinking,
} from "../coachThinkingLogic";

const read = (rel: string) => readFileSync(new URL(`../../../${rel}`, import.meta.url), "utf8");

const S1 = "AI đang phân tích dữ liệu...";
const S2 = "AI đang đối chiếu ngữ cảnh và bằng chứng...";
const S3 = "AI đang tạo câu trả lời cá nhân hóa...";
const SAFE = "Đang dùng kế hoạch an toàn đã kiểm chứng.";

describe("status -> label mapping (TEST FIXTURE)", () => {
  it("maps the four ai-service messages to short labels", () => {
    assert.equal(labelForStatus(S1), "Phân tích dữ liệu");
    assert.equal(labelForStatus(S2), "Đối chiếu ngữ cảnh & bằng chứng");
    assert.equal(labelForStatus(S3), "Soạn câu trả lời cá nhân hoá");
    assert.equal(labelForStatus(SAFE), "Dùng kế hoạch an toàn đã kiểm chứng");
  });
  it("tolerates the hoá/hóa spelling, case, trailing dots/ellipsis and spaces", () => {
    assert.equal(labelForStatus("AI đang tạo câu trả lời cá nhân hoá…"), "Soạn câu trả lời cá nhân hoá");
    assert.equal(labelForStatus("  ai ĐANG phân tích dữ liệu  "), "Phân tích dữ liệu");
  });
  it("shows unknown text as-is with trailing dots trimmed", () => {
    assert.equal(labelForStatus("Đang tra cứu thực đơn..."), "Đang tra cứu thực đơn");
    assert.equal(labelForStatus("Something new…"), "Something new");
    assert.equal(trimStatus("abc . . ."), "abc");
  });
  it("caps very long unknown text", () => {
    const out = labelForStatus("x".repeat(200));
    assert.ok(out.length <= 80);
    assert.ok(out.endsWith("…"));
  });
  it("recognises the client 10s notice (and only it) as the slow notice", () => {
    assert.equal(isSlowNotice(COACH_SLOW_NOTICE), true);
    assert.equal(isSlowNotice("AI Coach đang chuẩn bị câu trả lời, vui lòng chờ thêm một chút"), true);
    assert.equal(isSlowNotice(S1), false);
  });
});

describe("step state machine (TEST FIXTURE)", () => {
  const t0 = 1_000_000;

  it("starts empty and running", () => {
    const t = startThinking(t0);
    assert.deepEqual(t, { steps: [], startedAt: t0 });
    assert.equal(thinkingPhase(t), "running");
  });

  it("appends steps in order; earlier = done, last = run", () => {
    let t = startThinking(t0);
    t = applyStatus(t, S1);
    t = applyStatus(t, S2);
    t = applyStatus(t, S3);
    assert.deepEqual(t.steps, ["Phân tích dữ liệu", "Đối chiếu ngữ cảnh & bằng chứng", "Soạn câu trả lời cá nhân hoá"]);
    assert.deepEqual(stepStates(t), ["done", "done", "run"]);
    assert.equal(railFillIndex(t), 2);
  });

  it("ignores a repeated status (deduped by label)", () => {
    let t = applyStatus(startThinking(t0), S1);
    const same = applyStatus(t, S1);
    assert.equal(same, t);
    t = applyStatus(t, "AI đang phân tích dữ liệu…");
    assert.equal(t.steps.length, 1);
  });

  it("the slow notice sets a flag and is NOT a step; a later real step clears it", () => {
    let t = applyStatus(startThinking(t0), S1);
    t = applyStatus(t, COACH_SLOW_NOTICE);
    assert.equal(t.slowNotice, true);
    assert.deepEqual(t.steps, ["Phân tích dữ liệu"]);
    t = applyStatus(t, S2);
    assert.equal(t.slowNotice, undefined);
    assert.equal(t.steps.length, 2);
  });

  it("first token: all steps become done, phase done, slow notice cleared", () => {
    let t = applyStatus(startThinking(t0), S1);
    t = applyStatus(t, S2);
    t = applyStatus(t, COACH_SLOW_NOTICE);
    t = applyFirstToken(t, t0 + 4200);
    assert.equal(thinkingPhase(t), "done");
    assert.deepEqual(stepStates(t), ["done", "done"]);
    assert.equal(t.slowNotice, undefined);
    assert.equal(railFillIndex(t), 1);
  });

  it("first token is idempotent (the first call wins; done after tokens keeps the time)", () => {
    const a = applyFirstToken(startThinking(t0), t0 + 3000);
    const b = applyFirstToken(a, t0 + 9000);
    assert.equal(b, a);
    assert.equal(b.firstTokenAt, t0 + 3000);
  });

  it("late status after the first token changes nothing (reference-equal)", () => {
    let t = applyStatus(startThinking(t0), S1);
    t = applyFirstToken(t, t0 + 2000);
    assert.equal(applyStatus(t, S2), t);
    assert.equal(applyStatus(t, COACH_SLOW_NOTICE), t);
  });

  it("status after a failure changes nothing", () => {
    const t = applyFailure(applyStatus(startThinking(t0), S1));
    assert.equal(applyStatus(t, S2), t);
  });

  it("error before any token: failed phase, the running step becomes a neutral/danger dot (no check), rail stops one before", () => {
    let t = applyStatus(startThinking(t0), S1);
    t = applyStatus(t, S2);
    t = applyFailure(t);
    assert.equal(thinkingPhase(t), "failed");
    assert.deepEqual(stepStates(t), ["done", "fail"]);
    assert.equal(railFillIndex(t), 0);
    assert.equal(headerText(t), "Không hoàn tất");
  });

  it("error with a single step: that step is the failed one, rail fill 0", () => {
    const t = applyFailure(applyStatus(startThinking(t0), S1));
    assert.deepEqual(stepStates(t), ["fail"]);
    assert.equal(railFillIndex(t), 0);
  });

  it("error AFTER the answer started (partial answer replaced by the error text) is still 'Không hoàn tất' but every step stays a check", () => {
    let t = applyStatus(startThinking(t0), S1);
    t = applyFirstToken(t, t0 + 2000);
    t = applyFailure(t);
    assert.equal(thinkingPhase(t), "failed");
    assert.deepEqual(stepStates(t), ["done"]);
    assert.equal(railFillIndex(t), 0);
  });

  it("does not mutate its input", () => {
    const t = Object.freeze({ ...startThinking(t0), steps: Object.freeze([]) as unknown as string[] }) as CoachThinking;
    assert.doesNotThrow(() => applyStatus(t, S1));
    assert.doesNotThrow(() => applyFirstToken(t, t0 + 1));
    assert.doesNotThrow(() => applyFailure(t));
  });

  it("keeps at most 8 steps (the stored message stays small)", () => {
    let t = startThinking(t0);
    for (let i = 0; i < 12; i++) t = applyStatus(t, `Bước ${i}...`);
    assert.equal(t.steps.length, 8);
    assert.equal(t.steps[7], "Bước 11");
  });

  it("survives a JSON round trip (it is persisted with the user's coach cache)", () => {
    let t = applyStatus(startThinking(t0), S1);
    t = applyFirstToken(t, t0 + 5000);
    assert.deepEqual(JSON.parse(JSON.stringify(t)), t);
  });
});

describe("N-seconds rule (TEST FIXTURE)", () => {
  const t0 = 5_000;
  const withStep = (d: number) => applyFirstToken(applyStatus(startThinking(t0), S1), t0 + d);
  const noStep = (d: number) => applyFirstToken(startThinking(t0), t0 + d);

  it("rounds send -> first token to whole seconds", () => {
    assert.equal(thoughtSeconds(withStep(4400)), 4);
    assert.equal(thoughtSeconds(withStep(4500)), 5);
    assert.equal(headerText(withStep(12_000)), "Đã suy nghĩ trong 12 giây");
  });
  it("is at least 1 when real steps were shown", () => {
    assert.equal(thoughtSeconds(withStep(120)), 1);
    assert.equal(headerText(withStep(0)), "Đã suy nghĩ trong 1 giây");
  });
  it("with no steps it is shown only when it rounds to >= 1", () => {
    assert.equal(thoughtSeconds(noStep(300)), null);
    assert.equal(headerText(noStep(300)), null);
    assert.equal(thoughtSeconds(noStep(1400)), 1);
    assert.equal(headerText(noStep(2600)), "Đã suy nghĩ trong 3 giây");
  });
  it("is null while the answer has not started", () => {
    assert.equal(thoughtSeconds(startThinking(t0)), null);
    assert.equal(headerText(startThinking(t0)), "Đang suy nghĩ…");
  });
});

describe("render gating (TEST FIXTURE)", () => {
  const t0 = 10;
  it("nothing without thinking (a thread loaded from the server)", () => {
    assert.equal(shouldRenderThinking(undefined, true), false);
    assert.equal(shouldRenderThinking(undefined, false), false);
  });
  it("running renders only for the live reply; a stale stored one renders nothing", () => {
    const t = startThinking(t0);
    assert.equal(shouldRenderThinking(t, true), true);
    assert.equal(shouldRenderThinking(t, false), false);
  });
  it("done renders (re-openable) when the header has text; a sub-second no-step answer renders nothing", () => {
    assert.equal(shouldRenderThinking(applyFirstToken(applyStatus(startThinking(t0), S1), t0 + 100), false), true);
    assert.equal(shouldRenderThinking(applyFirstToken(startThinking(t0), t0 + 100), false), false);
    assert.equal(shouldRenderThinking(applyFirstToken(startThinking(t0), t0 + 3000), false), true);
  });
  it("failed renders even when not live", () => {
    assert.equal(shouldRenderThinking(applyFailure(startThinking(t0)), false), true);
  });
});

describe("wiring (CODE AUDIT)", () => {
  const store = read("stores/pendingAiTasks.ts");
  it("onStatus no longer overwrites the placeholder text; it feeds thinking", () => {
    const onStatus = store.slice(store.indexOf("onStatus:"), store.indexOf("onToken:"));
    assert.match(onStatus, /applyStatus\(message\.thinking, status\)/);
    assert.doesNotMatch(onStatus, /text:\s*status/);
    assert.match(onStatus, /if \(!isFirstToken\) return;/);
  });
  it("first token / done / error go through the state machine", () => {
    assert.match(store, /text: token,\s*\n\s*\.\.\.\(message\.thinking \? \{ thinking: applyFirstToken\(message\.thinking, Date\.now\(\)\) \} : \{\}\)/);
    assert.match(store, /applyFailure\(item\.thinking\)/);
    assert.match(store, /startThinking\(Date\.now\(\)\)/);
  });
  it("an interrupted (reloaded) in-flight reply is marked failed, never left 'thinking' forever", () => {
    const rec = store.slice(store.indexOf("function recoverInterruptedChats"), store.indexOf("export function useAiCoachSession"));
    assert.match(rec, /applyFailure\(m\.thinking\)/);
  });
  it("the component is a button with aria-expanded/aria-controls, a status region and an ordered list with aria-current=step", () => {
    const tsx = read("components/lucian/CoachThinking453.tsx");
    assert.match(tsx, /aria-expanded=\{expandable \? open : undefined\}/);
    assert.match(tsx, /aria-controls=\{expandable \? panelId : undefined\}/);
    assert.match(tsx, /role="status"/);
    assert.match(tsx, /<ol className="lx-think-l"/);
    assert.match(tsx, /aria-current=\{states\[i\] === "run" \? "step" : undefined\}/);
    assert.match(tsx, /^\/\/ Lucian UX\/UI Prompt #453 /);
    assert.match(tsx, /\n\/\/ Lucian UX\/UI Prompt #454 /);
  });
  it("CSS keeps the sources' license lines, scopes under .lx-chat and clamps reduced motion", () => {
    const css = read("components/lucian/CoachThinking453.css");
    assert.match(css, /Lucian UX\/UI Prompt #453/);
    assert.match(css, /Lucian UX\/UI Prompt #454/);
    assert.match(css, /prefers-reduced-motion:reduce/);
    const rules = css.replace(/\/\*[\s\S]*?\*\//g, "").split("}").map((r) => r.split("{")[0].trim()).filter((s) => s && !s.startsWith("@") && !/^(to|from|\d+%)$/.test(s));
    for (const sel of rules) for (const part of sel.split(",")) assert.match(part.trim(), /^(:root\[data-theme="light"\] |\.light )?\.lx-chat\b/, `unscoped selector: ${part}`);
    assert.match(css, /transition:height \.6s cubic-bezier\(\.5,0,\.2,1\)/);
  });
  it("Escape closes the panel from CoachFabMorph450 only when nothing consumed the key", () => {
    const fab = read("components/lucian/CoachFabMorph450.tsx");
    assert.match(fab, /e\.defaultPrevented/);
    assert.match(fab, /panel\.contains\(target\)/);
    const btn = read("components/layout/AICoachFloatingButton.tsx");
    assert.match(btn, /onClose=\{onClose\}/);
  });
});
