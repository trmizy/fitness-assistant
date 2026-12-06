/**
 * Menu repetition found 2026-12-06 (REAL HTTP/API, Nova Pro, isolated stack): a saved 7-day / 3-meal plan had the same
 * lunch (tilapia + white rice + olive oil) on 7/7 days, the same breakfast 7/7 and the same dinner 7/7. Causes: the role
 * index was (day*mealsPerDay+meal) % n, which for n=3 and 3 meals always equals the meal index; and the food the model's
 * one-day template named for a meal was used on every day of the week.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { buildNutritionPlanFromTemplate } from "../nutrition.processor";

const foods = [
  { id: "chicken", name: "Chicken, broilers or fryers, breast, meat only, cooked, roasted", calories: 165, protein: 31, carbs: 0, fat: 3.6 },
  { id: "tilapia", name: "Fish, tilapia, cooked, dry heat", calories: 128, protein: 26, carbs: 0, fat: 2.7 },
  { id: "pork", name: "Pork, fresh, loin, tenderloin, separable lean only, cooked, roasted", calories: 143, protein: 26, carbs: 0, fat: 3.5 },
  { id: "egg", name: "Egg, whole, cooked, hard-boiled", calories: 155, protein: 13, carbs: 1.1, fat: 10.6 },
  { id: "tofu", name: "Tofu, firm, prepared with calcium sulfate", calories: 144, protein: 17, carbs: 2.8, fat: 8.7 },
  { id: "shrimp", name: "Crustaceans, shrimp, cooked", calories: 99, protein: 24, carbs: 0.2, fat: 0.3 },
  { id: "rice", name: "Rice, white, long-grain, regular, cooked", calories: 130, protein: 2.7, carbs: 28, fat: 0.3 },
  { id: "brown-rice", name: "Rice, brown, long-grain, cooked", calories: 123, protein: 2.7, carbs: 26, fat: 1 },
  { id: "noodles", name: "Rice noodles, cooked", calories: 108, protein: 1.8, carbs: 24, fat: 0.2 },
  { id: "sweet-potato", name: "Sweet potato, cooked, baked in skin", calories: 90, protein: 2, carbs: 21, fat: 0.2 },
  { id: "olive-oil", name: "Oil, olive, salad or cooking", calories: 884, protein: 0, carbs: 0, fat: 100 },
  { id: "avocado", name: "Avocados, raw, all commercial varieties", calories: 160, protein: 2, carbs: 8.5, fat: 14.7 },
  { id: "peanuts", name: "Peanuts, all types, dry-roasted, without salt", calories: 585, protein: 24, carbs: 21, fat: 50 },
];

const build = (template: any = { meals: [] }) =>
  buildNutritionPlanFromTemplate({
    goal: "weight_loss",
    mealsPerDay: 3,
    dailyCaloriesTarget: 1900,
    template,
    allowedFoods: foods,
    proteinTargetG: 140,
    carbTargetG: 190,
    fatTargetG: 60,
  });

const mealKey = (meal: any) => meal.items.map((i: any) => i.foodId).join("+");

test("the same meal slot is not the identical meal on every day of the week", () => {
  const content = build();
  for (let slot = 0; slot < 3; slot += 1) {
    const keys = new Set(content.weeklySchedule.map((day: any) => mealKey(day.meals[slot])));
    assert.ok(keys.size >= 3, `meal slot ${slot} has only ${keys.size} distinct meal(s) over 7 days: ${[...keys].join(" | ")}`);
  }
});

test("one day never serves the same main protein at two meals", () => {
  const content = build();
  for (const day of content.weeklySchedule) {
    const primaries = day.meals.map((m: any) => m.items[0]?.foodId);
    assert.equal(new Set(primaries).size, primaries.length, `day ${day.dayNumber}: ${primaries.join(", ")}`);
  }
});

test("no single protein dominates the week", () => {
  const content = build();
  const counts = new Map<string, number>();
  for (const day of content.weeklySchedule) for (const meal of day.meals) {
    const id = meal.items[0]?.foodId ?? "(none)";
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const max = Math.max(...counts.values());
  assert.ok(max <= 7, `one protein fills ${max} of 21 meals: ${JSON.stringify([...counts])}`);
});

test("the model's template food is honored on day 1 but not copied onto every day", () => {
  const template = {
    meals: [
      { mealType: "BREAKFAST", title: "Sáng", items: [{ foodId: "egg" }] },
      { mealType: "LUNCH", title: "Trưa", items: [{ foodId: "tilapia" }] },
      { mealType: "DINNER", title: "Tối", items: [{ foodId: "chicken" }] },
    ],
  };
  const content = build(template);
  assert.equal(content.weeklySchedule[0].meals[1].items[0].foodId, "tilapia");
  const lunchPrimaries = content.weeklySchedule.map((d: any) => d.meals[1].items[0].foodId);
  assert.ok(lunchPrimaries.filter((id: string) => id === "tilapia").length < 7, `tilapia at every lunch: ${lunchPrimaries.join(", ")}`);
});

test("with exactly three usable proteins and three meals, a meal slot still changes across days (the old % n == meal index case)", () => {
  const three = foods.filter((f) => !["pork", "tofu", "shrimp"].includes(f.id));
  const content = buildNutritionPlanFromTemplate({
    goal: "weight_loss", mealsPerDay: 3, dailyCaloriesTarget: 1900, template: { meals: [] }, allowedFoods: three,
    proteinTargetG: 140, carbTargetG: 190, fatTargetG: 60,
  });
  for (let slot = 0; slot < 3; slot += 1) {
    const primaries = new Set(content.weeklySchedule.map((day: any) => day.meals[slot].items[0]?.foodId));
    assert.ok(primaries.size >= 2, `meal slot ${slot} always serves ${[...primaries].join(", ")}`);
  }
});

test("a carb is not always paired with the same fat across the week", () => {
  // Three usable fat sources, like the real run's three (dầu ô liu, quả bơ, dầu đậu nành).
  const content = buildNutritionPlanFromTemplate({
    goal: "weight_loss", mealsPerDay: 3, dailyCaloriesTarget: 1900, template: { meals: [] } as any,
    // Exactly three carbs and three fats (the real run's pool sizes): with the same stride for both roles each carb
    // always landed with the same fat.
    allowedFoods: [
      ...foods.filter((f) => !["sweet-potato", "peanuts", "olive-oil"].includes(f.id)),
      { id: "olives", name: "Olives, ripe, canned (small-extra large)", calories: 115, protein: 0.8, carbs: 6, fat: 10.7 },
      { id: "avocado-fl", name: "Avocados, raw, Florida", calories: 120, protein: 2.2, carbs: 7.8, fat: 10.1 },
    ] as any,
    proteinTargetG: 140, carbTargetG: 190, fatTargetG: 60,
  });
  const pairs = new Map<string, Set<string>>();
  for (const day of content.weeklySchedule) for (const meal of day.meals) {
    const [, carb, fat] = meal.items.map((i: any) => i.foodId);
    if (!carb || !fat) continue;
    if (!pairs.has(carb)) pairs.set(carb, new Set());
    pairs.get(carb)!.add(fat);
  }
  assert.ok([...pairs.values()].some((fats) => fats.size >= 2), `every carb always comes with one fat: ${JSON.stringify([...pairs].map(([c, f]) => [c, [...f]]))}`);
});
