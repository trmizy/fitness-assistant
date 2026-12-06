/**
 * Vietnamese display names for the food catalog (2026-12-06): data file, idempotent seed, and the response-edge swap
 * that shows `nameVi` while keeping the USDA English `name` for keyword logic.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { foodsNameViCatalog, seedFoodsNameVi } from "../services/foods-name-vi-seed.service";
import { everydayFoodsCatalog } from "../services/everyday-foods-seed.service";
import { foodDisplayName, localizeFood, localizeProgramFoods, planItemDisplayName } from "../utils/localizeFood";

test("data file: unique fdcIds, every name non-empty Vietnamese text, curated names win", () => {
  const entries = foodsNameViCatalog();
  assert.ok(entries.length > 0);
  assert.equal(new Set(entries.map((e) => e.fdcId)).size, entries.length);
  for (const e of entries) {
    assert.ok(e.vi.length > 0 && e.vi.length <= 200, JSON.stringify(e));
    assert.doesNotMatch(e.vi, /[\r\n\t]/, JSON.stringify(e));
  }
  const byId = new Map(entries.map((e) => [e.fdcId, e.vi]));
  for (const c of everydayFoodsCatalog()) {
    if (byId.has(c.fdcId)) assert.equal(byId.get(c.fdcId), c.vi.normalize("NFC"), `curated name must win for ${c.fdcId}`);
  }
});

test("seedFoodsNameVi updates by fdcId only, reports missing ids, and never creates rows", async () => {
  const sql: Array<{ q: string; args: any[] }> = [];
  const fake: any = {
    food: { findMany: async () => [{ fdcId: 1 }], create: async () => { throw new Error("must not create"); } },
    $executeRawUnsafe: async (q: string, ...args: any[]) => { sql.push({ q, args }); return 1; },
  };
  const r = await seedFoodsNameVi(fake, {}, [{ fdcId: 1, vi: "Cơm trắng" }, { fdcId: 2, vi: "Không có" }]);
  assert.deepEqual(r.missingFdcIds, [2]);
  assert.equal(r.found, 1);
  assert.equal(sql.length, 1, "user data is not touched without rewriteUserData");
  assert.match(sql[0].q, /UPDATE foods/);
  assert.match(sql[0].q, /IS DISTINCT FROM/, "idempotent: unchanged rows are not rewritten");
  assert.deepEqual(sql[0].args, [[1], ["Cơm trắng"], ["com trang"]]);
});

test("seedFoodsNameVi with rewriteUserData renames English-era nutrition log food names", async () => {
  const sql: string[] = [];
  const fake: any = {
    food: { findMany: async () => [] },
    $executeRawUnsafe: async (q: string, ...args: any[]) => { sql.push(`${q} ${JSON.stringify(args)}`); return 0; },
  };
  await seedFoodsNameVi(fake, { rewriteUserData: true }, []);
  assert.ok(sql.some((q) => /UPDATE nutrition_logs/.test(q)));
  assert.equal(sql.length, 1);
});

test("localizeFood shows the Vietnamese name and keeps the English one as nameEn", () => {
  const f = localizeFood({ id: "x", name: "Fish, tilapia, cooked, dry heat", nameVi: "Cá rô phi chín" });
  assert.equal(f.name, "Cá rô phi chín");
  assert.equal((f as any).nameEn, "Fish, tilapia, cooked, dry heat");
  const untouched = { id: "y", name: "Rice", nameVi: null };
  assert.equal(localizeFood(untouched), untouched);
  assert.equal(foodDisplayName({ name: "Rice", nameVi: null }), "Rice");
});

test("a plan item that copied the English catalog name shows the Vietnamese one; a user-typed name is kept", () => {
  const food = { name: "Fish, tilapia, cooked, dry heat", nameVi: "Cá rô phi chín" };
  assert.equal(planItemDisplayName({ customFoodName: "Fish, tilapia, cooked, dry heat", food }), "Cá rô phi chín");
  assert.equal(planItemDisplayName({ customFoodName: null, food }), "Cá rô phi chín");
  assert.equal(planItemDisplayName({ customFoodName: "Cá rô phi kho tộ", food }), "Cá rô phi kho tộ");
  assert.equal(planItemDisplayName({ customFoodName: "Bánh mì nhà làm", food: null }), "Bánh mì nhà làm");
});

test("localizeProgramFoods walks days -> meals -> items and leaves the rest alone", () => {
  const program = {
    id: "p", name: "Kế hoạch dinh dưỡng - giảm cân",
    days: [{ dayNumber: 1, meals: [{ mealType: "LUNCH", items: [{ customFoodName: "Rice, white, cooked", food: { name: "Rice, white, cooked", nameVi: "Cơm trắng" } }] }] }],
  };
  const out = localizeProgramFoods(program);
  assert.equal(out.days[0].meals[0].items[0].customFoodName, "Cơm trắng");
  assert.equal(out.days[0].meals[0].items[0].food.name, "Cơm trắng");
  assert.equal(program.days[0].meals[0].items[0].customFoodName, "Rice, white, cooked", "input is not mutated");
  assert.equal(localizeProgramFoods(null), null);
});
