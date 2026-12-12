/**
 * AI Coach floating panel polish: Lucian #450 (FAB <-> panel morph, jump-to-latest), #048 (chip rail fade), #440 (empty state).
 * Pure helpers are TEST FIXTURE-level unit tests; the "source" tests read source text and are CODE AUDIT only.
 * Run: npx tsx --test src/app/components/lucian/__tests__/coachPolish450.test.ts (from frontend/web)
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { isAwayFromLatest, railEdges, readingProgress } from "../coachScrollMath";

const read = (rel: string) => readFileSync(new URL(`../../../${rel}`, import.meta.url), "utf8");
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
const css = (name: string) => read(`components/lucian/${name}`);

describe("jump-to-latest maths (TEST FIXTURE)", () => {
  it("reading progress is scrollTop / (scrollHeight - clientHeight), clamped; a short list counts as fully read", () => {
    assert.equal(readingProgress(0, 1000, 400), 0);
    assert.equal(readingProgress(300, 1000, 400), 0.5);
    assert.equal(readingProgress(600, 1000, 400), 1);
    assert.equal(readingProgress(900, 1000, 400), 1);
    assert.equal(readingProgress(0, 300, 400), 1);
  });
  it("away only when further than 160px from the end", () => {
    assert.equal(isAwayFromLatest(600, 1000, 400), false);
    assert.equal(isAwayFromLatest(441, 1000, 400), false);
    assert.equal(isAwayFromLatest(439, 1000, 400), true);
    assert.equal(isAwayFromLatest(0, 1000, 400), true);
    assert.equal(isAwayFromLatest(0, 300, 400), false);
  });
});

describe("chip rail edges (TEST FIXTURE)", () => {
  it("fades only the side that still has content", () => {
    assert.deepEqual(railEdges(0, 800, 360), { left: false, right: true });
    assert.deepEqual(railEdges(200, 800, 360), { left: true, right: true });
    assert.deepEqual(railEdges(440, 800, 360), { left: true, right: false });
    assert.deepEqual(railEdges(0, 300, 360), { left: false, right: false });
  });
});

describe("Lucian ports keep their licence line and stay scoped (CODE AUDIT)", () => {
  const files: Array<[string, string]> = [
    ["CoachFabMorph450.tsx", "#450"], ["CoachFabMorph450.css", "#450"], ["JumpToLatest450.tsx", "#450"], ["JumpToLatest450.css", "#450"],
    ["ScrollFadeRail048.tsx", "#048"], ["ScrollFadeRail048.css", "#048"], ["CoachSessionsEmpty440.tsx", "#440"], ["CoachSessions440.css", "#440"],
  ];
  for (const [f, id] of files) {
    it(`${f} starts with the ${id} licence comment`, () => {
      assert.ok(css(f).startsWith(`/* Lucian UX/UI Prompt ${id} · MIT License (c) 2026 Seokwoooo`), f);
    });
  }
  it("css has no light-dark(), no unscoped selectors, no hard-coded hex colours", () => {
    for (const f of ["CoachFabMorph450.css", "JumpToLatest450.css", "ScrollFadeRail048.css", "CoachSessions440.css", "CoachTokens.css"]) {
      const body = css(f).replace(/\/\*[\s\S]*?\*\//g, "");
      assert.doesNotMatch(body, /light-dark\(/, f);
      assert.doesNotMatch(body.replace(/#000\b/g, ""), /#[0-9a-fA-F]{3,8}\b/, `${f}: hex colour`);
      const selectors = body.match(/(^|\})\s*[^{}@]+\{/g) ?? [];
      for (const raw of selectors) {
        const sel = raw.replace(/^\}/, "").trim();
        if (/^(\d+%|from|to|\d+%,)/.test(sel)) continue;
        assert.match(sel, /\.lx-|\.light/, `${f}: unscoped selector ${sel}`);
      }
    }
  });
  it("every animation has a reduced-motion branch", () => {
    for (const f of ["CoachFabMorph450.css", "JumpToLatest450.css", "ScrollFadeRail048.css", "CoachSessions440.css"]) {
      assert.match(css(f), /@media \(prefers-reduced-motion:reduce\)/, f);
    }
  });
  it("#450 morph values are the source's", () => {
    const c = css("CoachFabMorph450.css");
    assert.match(c, /width \.6s var\(--ux-spring\),height \.6s var\(--ux-spring\),border-radius \.45s var\(--ux-ease\)/);
    assert.match(c, /opacity \.15s,transform \.3s var\(--ux-ease\),visibility 0s \.3s/);
    assert.match(c, /transform:scale\(\.4\) rotate\(-30deg\)/);
    assert.match(c, /calc\(\.16s \+ var\(--i,0\) \* 50ms\)/);
    assert.match(css("JumpToLatest450.css"), /stroke-dasharray:122\.5/);
  });
});

describe("panel wiring (CODE AUDIT)", () => {
  const button = strip(read("components/layout/AICoachFloatingButton.tsx"));
  const panel = strip(read("components/layout/AICoachFloatingPanel.tsx"));
  const page = strip(read("pages/client/AICoachPage.tsx"));
  it("the FAB keeps its name, test ids, expanded state and the hidden-routes rule", () => {
    assert.match(button, /openLabel="Mở AI Coach"/);
    assert.match(button, /buttonTestId="ai-coach-fab"/);
    assert.match(button, /data-testid="ai-coach-fab-intro"/);
    assert.match(button, /isAiCoachFabHiddenOn\(pathname\) && !drawn/);
    assert.match(read("components/lucian/CoachFabMorph450.tsx"), /aria-expanded=\{open\}/);
    assert.match(read("components/lucian/CoachFabMorph450.tsx"), /role="dialog" aria-label=\{panelLabel\}/);
    assert.match(button, /panelLabel="AI Coach"/);
  });
  it("the panel portals the identity-keyed, lazy page into the morphing card and keeps close-on-route-change", () => {
    assert.match(panel, /createPortal\(/);
    assert.match(panel, /<AICoachPage key=\{user\?\.id \?\? "guest"\} onClose=\{closeAiCoach\} compact \/>/);
    assert.match(panel, /lazy\(\(\) => import\("\.\.\/\.\.\/pages\/client\/AICoachPage"\)/);
    assert.match(panel, /matchMedia\("\(max-width: 1023px\)"\)\.matches\) closeAiCoach\(\)/);
  });
  it("the page mounts the jump button in the message area and the chip rail, and the empty state uses the normal send path", () => {
    assert.match(page, /<JumpToLatest450 scroller=\{messagesEl\} onJump=\{scrollToLatestMessage\}/);
    assert.match(page, /<ScrollFadeRail048 className="flex gap-2 pb-1">/);
    assert.doesNotMatch(page, /g-scroll-x/);
    assert.match(page, /<CoachSessionsEmpty440[\s\S]*onAsk=\{askFromList\}/);
    assert.match(page, /setPendingAsk\(null\);\s*send\(text\);/);
  });
});
