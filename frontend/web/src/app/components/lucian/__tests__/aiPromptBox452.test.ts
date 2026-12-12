/**
 * Lucian #452 AI prompt box on the AI Coach composer (CODE AUDIT by source inspection — behaviour in a browser is
 * checked separately). Run: npx tsx --test src/app/components/lucian/__tests__/aiPromptBox452.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (rel: string) => readFileSync(new URL(`../../../${rel}`, import.meta.url), "utf8");
const box = read("components/lucian/AiPromptBox452.tsx");
const css = read("components/lucian/AiPromptBox452.css");
const page = read("pages/client/AICoachPage.tsx");

describe("AiPromptBox452", () => {
  it("keeps the license line and drops the model pill", () => {
    assert.ok(box.startsWith("/* Lucian UX/UI Prompt #452 · MIT License"));
    assert.ok(css.startsWith("/* Lucian UX/UI Prompt #452 · MIT License"));
    assert.doesNotMatch(box + css, /lx-prompt-md|lx-prompt-mv|Nova/);
  });
  it("Enter sends, Shift+Enter is a newline, IME composition is safe, Esc does nothing", () => {
    assert.match(box, /e\.key === "Enter" && !e\.shiftKey && !e\.nativeEvent\.isComposing && e\.keyCode !== 229/);
    assert.doesNotMatch(box, /Escape/);
  });
  it("the button is inert while busy (no real stop) and says so", () => {
    assert.match(box, /if \(busy \|\| !canSend\) return;/);
    assert.match(box, /aria-disabled=\{busy \|\| !canSend \? "true" : "false"\}/);
  });
  it("cleans up animations on unmount and respects reduced motion", () => {
    assert.match(box, /anims\.forEach\(\(a\) => a\.cancel\(\)\)/);
    assert.match(box, /ro\.disconnect\(\)/);
    assert.match(box, /prefers-reduced-motion: reduce/);
    assert.match(css, /@media \(prefers-reduced-motion:reduce\)/);
  });
  it("css is fully scoped and has no light-dark()", () => {
    assert.doesNotMatch(css.replace(/\/\*[\s\S]*?\*\//g, ""), /light-dark\(/);
    const selectors = css.replace(/\/\*[\s\S]*?\*\//g, "").match(/(^|\})\s*[^{}@]+\{/g) ?? [];
    for (const raw of selectors) {
      const sel = raw.replace(/^\}/, "").trim();
      if (/^(\d+%|from|to)/.test(sel)) continue;
      assert.match(sel, /\.lx-(prompt|chat)|\.light/, `unscoped selector: ${sel}`);
    }
  });
});

describe("AICoachPage composer wiring", () => {
  it("routes send / image-chat and keeps the existing disabled rules", () => {
    assert.match(page, /onSubmit=\{\(\) => \(stagedImageFile \? void sendImageChat\(\) : send\(input\)\)\}/);
    assert.match(page, /canSend=\{Boolean\(input\.trim\(\)\) \|\| Boolean\(stagedImageFile\)\}/);
    assert.match(page, /busy=\{aiLoading \|\| imageChatBusy\}/);
    assert.match(page, /readOnly=\{aiLoading\}/);
    assert.match(page, /attachDisabled=\{aiLoading\}/);
    assert.match(page, /onFocus=\{\(\) => scrollToLatestMessage\("smooth"\)\}/);
    assert.match(page, /placeholder=\{stagedImageFile \? "Hỏi gì về ảnh này\?" : inputPlaceholder\}/);
  });
  it("keeps both attach-menu items and both hidden file inputs", () => {
    for (const t of ["Gửi ảnh &amp; hỏi AI", "Ảnh hình thể tham khảo", 'aria-label="Ảnh mục tiêu hình thể"', 'aria-label="Ảnh để hỏi AI"', 'aria-label="Bỏ ảnh đính kèm"']) {
      assert.ok(page.includes(t), t);
    }
  });
  it("only live-appended messages animate, scoped under .lx-chat", () => {
    assert.match(page, /useFreshMessageIds\(sessionKey/);
    assert.match(page, /className=\{`lx-chat \$\{mobileView/);
    assert.match(css, /\.lx-chat \.lx-msg-in\{animation:/);
  });
});
