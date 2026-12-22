/**
 * Partner QA 2026-12-22: Vietnamese food queries were translated to English BEFORE the library search ("cơm" -> "white rice
 * cooked" -> no result; "trứng" -> "egg" -> baby food) although the library itself matches Vietnamese names/aliases.
 * Evidence label: TEST FIXTURE (pure helper with a fake search function) + CODE AUDIT (source guard on the page wiring).
 * Run: npx tsx --test src/app/utils/__tests__/foodSearchLibraryFirst.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { searchFoodLibraryFirst } from "../foodSearchSynonyms";

type Food = { id: string; name: string };
const makeSearch = (library: Record<string, Food[]>) => {
  const calls: string[] = [];
  const search = async (q: string): Promise<Food[]> => {
    calls.push(q);
    return library[q] ?? [];
  };
  return { search, calls };
};

describe("searchFoodLibraryFirst", () => {
  it("searches the user's own Vietnamese words first and never calls the translation when the library has a hit", async () => {
    const { search, calls } = makeSearch({ "cơm": [{ id: "1", name: "Cơm trắng" }], "white rice cooked": [] });
    const out = await searchFoodLibraryFirst("cơm", search);
    assert.deepEqual(calls, ["cơm"]);
    assert.equal(out.foods[0].name, "Cơm trắng");
    assert.equal(out.usedTranslation, false);
    assert.equal(out.usedQuery, "cơm");
  });

  it("a translation is never allowed to replace a library hit (trứng must not become baby food from 'egg')", async () => {
    const { search, calls } = makeSearch({ "trứng": [{ id: "e1", name: "Trứng gà luộc" }], egg: [{ id: "b1", name: "Baby food, egg yolks" }] });
    const out = await searchFoodLibraryFirst("trứng", search);
    assert.deepEqual(calls, ["trứng"]);
    assert.deepEqual(out.foods.map((f) => f.id), ["e1"]);
  });

  it("falls back to the English synonym only when the library has no hit for the Vietnamese words", async () => {
    const { search, calls } = makeSearch({ "chicken breast": [{ id: "c1", name: "Chicken breast" }] });
    const out = await searchFoodLibraryFirst("ức gà", search);
    assert.deepEqual(calls, ["ức gà", "chicken breast"]);
    assert.equal(out.usedTranslation, true);
    assert.equal(out.usedQuery, "chicken breast");
    assert.equal(out.foods[0].id, "c1");
  });

  it("no hit and no synonym -> empty result, one call, no translation flag", async () => {
    const { search, calls } = makeSearch({});
    const out = await searchFoodLibraryFirst("xyzzy món lạ", search);
    assert.deepEqual(calls, ["xyzzy món lạ"]);
    assert.equal(out.foods.length, 0);
    assert.equal(out.usedTranslation, false);
  });

  it("an English query the user typed is searched as typed (no synonym rewrite)", async () => {
    const { search, calls } = makeSearch({ "white rice": [{ id: "w", name: "White rice" }] });
    const out = await searchFoodLibraryFirst("  white rice ", search);
    assert.deepEqual(calls, ["white rice"]);
    assert.equal(out.foods.length, 1);
  });
});

describe("NutritionPage food search wiring (CODE AUDIT)", () => {
  const src = readFileSync(new URL("../../pages/client/NutritionPage.tsx", import.meta.url), "utf8");
  it("uses searchFoodLibraryFirst and no longer feeds the translated query to the library", () => {
    assert.match(src, /searchFoodLibraryFirst\(/);
    assert.doesNotMatch(src, /foodService\.search\(translation\.searchQuery\)/);
  });
  it("7-day chart labels are Vietnamese and the goal copy has no unaccented 'tu tinh'", () => {
    assert.match(src, /const WEEK_DAYS = \["CN", "T2", "T3", "T4", "T5", "T6", "T7"\]/);
    const plan = readFileSync(new URL("../../pages/client/CurrentNutritionProgram.tsx", import.meta.url), "utf8");
    assert.doesNotMatch(plan, /AI tu tinh/);
    assert.match(plan, /AI tự tính/);
  });
});
