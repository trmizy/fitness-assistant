/**
 * Pure half of the PT -> brand picker combobox (utils/brandCombobox.ts) + source guards for the wiring in
 * CollaborationPanel.tsx / BrandCombobox.tsx (CODE AUDIT of source; the real behaviour is checked in a browser).
 *
 * Chạy: npx tsx --test src/app/utils/__tests__/brandCombobox.test.ts (từ frontend/web)
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { brandOptionDomId, clampActive, comboBodyState, firstEnabled, moveActive, shouldLoadMore } from "../brandCombobox";

describe("comboBodyState", () => {
  it("shows results whenever there are any, even while another page loads", () => {
    assert.equal(comboBodyState({ loading: true, error: false, count: 3 }), "list");
    assert.equal(comboBodyState({ loading: false, error: true, count: 3 }), "list");
  });
  it("loading / error / empty when there is nothing to list", () => {
    assert.equal(comboBodyState({ loading: true, error: false, count: 0 }), "loading");
    assert.equal(comboBodyState({ loading: false, error: true, count: 0 }), "error");
    assert.equal(comboBodyState({ loading: false, error: false, count: 0 }), "empty");
  });
});

describe("keyboard navigation", () => {
  const flags = [false, true, false, false]; // option 1 is already proposed -> disabled
  it("firstEnabled skips blocked rows", () => {
    assert.equal(firstEnabled(flags), 0);
    assert.equal(firstEnabled([true, true]), -1);
    assert.equal(firstEnabled([]), -1);
  });
  it("ArrowDown goes to the next selectable row, skipping blocked and wrapping", () => {
    assert.equal(moveActive(-1, 1, flags), 0);
    assert.equal(moveActive(0, 1, flags), 2);
    assert.equal(moveActive(3, 1, flags), 0);
  });
  it("ArrowUp goes backwards, skipping blocked and wrapping; from nothing it lands on the last row", () => {
    assert.equal(moveActive(2, -1, flags), 0);
    assert.equal(moveActive(0, -1, flags), 3);
    assert.equal(moveActive(-1, -1, flags), 3);
  });
  it("returns -1 when nothing is selectable", () => {
    assert.equal(moveActive(-1, 1, [true, true]), -1);
    assert.equal(moveActive(0, 1, []), -1);
  });
  it("clampActive keeps a valid highlight, otherwise falls back to the first selectable row", () => {
    assert.equal(clampActive(2, flags), 2);
    assert.equal(clampActive(1, flags), 0); // became blocked
    assert.equal(clampActive(9, flags), 0); // list shrank
    assert.equal(clampActive(-1, flags), 0);
    assert.equal(clampActive(0, []), -1);
  });
});

describe("shouldLoadMore (infinite scroll inside the list)", () => {
  const m = (scrollTop: number) => ({ scrollTop, clientHeight: 240, scrollHeight: 1000 });
  it("only near the bottom", () => {
    assert.equal(shouldLoadMore(m(0), true, false), false);
    assert.equal(shouldLoadMore(m(700), true, false), false); // 1000 - 940 = 60 > 48
    assert.equal(shouldLoadMore(m(712), true, false), true); // 1000 - 952 = 48
  });
  it("never without a next page or while a page is already loading", () => {
    assert.equal(shouldLoadMore(m(760), false, false), false);
    assert.equal(shouldLoadMore(m(760), true, true), false);
    assert.equal(shouldLoadMore(m(760), true, false), true);
  });
});

describe("brandOptionDomId", () => {
  it("is stable per list and index (aria-activedescendant target)", () => {
    assert.equal(brandOptionDomId("l", 2), "l-opt-2");
  });
});

describe("wiring guards", () => {
  const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), "src/app", rel), "utf8");
  const panel = read("components/gym/CollaborationPanel.tsx");
  const combo = read("components/gym/BrandCombobox.tsx");
  it("PT brand picker is the combobox on the same infinite query (no native select for PT)", () => {
    assert.match(panel, /<BrandCombobox/);
    assert.match(panel, /useInfiniteQuery\(\{\s*queryKey: cKeys\.brandOptions\(debouncedBrandSearch\)/);
    assert.doesNotMatch(panel, /id="collab-brand"\s/);
  });
  it("Esc closes the list first, the dialog second", () => {
    assert.match(panel, /closeOnEscape=\{!brandListOpen\}/);
    assert.match(combo, /e\.key === "Escape"/);
  });
  it("ARIA combobox contract", () => {
    for (const re of [/role="combobox"/, /aria-expanded=/, /aria-controls=/, /aria-activedescendant=/, /role="listbox"/, /role="option"/]) {
      assert.match(combo, re);
    }
  });
  it("keeps the test ids and the Vietnamese states", () => {
    for (const t of ["collab-brand-search", "collab-brand-option", "collab-brand-load-more", "collab-brand-fixed"]) {
      assert.ok(panel.includes(t) || combo.includes(t), t);
    }
    assert.match(combo, /Đang tìm…/);
    assert.match(combo, /Không tìm thấy thương hiệu phù hợp/);
    assert.match(combo, / — đã có đề xuất\/thỏa thuận/);
  });
});
