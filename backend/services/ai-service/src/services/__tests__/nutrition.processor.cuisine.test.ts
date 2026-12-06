/**
 * REAL user test 2026-12-06: a plan for "Việt Nam, miền Bắc" and one for "Nhật Bản" came out as the same menu, and not a
 * Vietnamese one — the builder's protein/carb/fat/vegetable pools were ordered by macro density only, so the chosen cuisine
 * and region changed nothing after day 1. The pools are now ordered by cuisinePreferenceScorer (membership unchanged).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { buildNutritionPlanFromTemplate, cuisinePreferenceScorer } from "../nutrition.processor";

const f = (id: string, name: string, protein: number, carbs: number, fat: number, calories: number) =>
  ({ id, name, protein, carbs, fat, fats: fat, calories, curated: true });
const foods = [
  f("turkey", "Turkey, retail parts, breast, meat only, cooked, roasted", 29.5, 0, 2, 136),
  f("tuna", "Fish, tuna, light, canned in water, without salt, drained solids", 25.5, 0, 0.8, 116),
  f("shrimp", "Crustaceans, shrimp, cooked", 24, 0.2, 0.3, 99),
  f("tilapia", "Fish, tilapia, cooked, dry heat", 26.1, 0, 2.6, 128),
  f("carp", "Fish, carp, cooked, dry heat", 22.9, 0, 7.2, 162),
  f("catfish", "Fish, catfish, channel, farmed, cooked, dry heat", 18.4, 0, 7.2, 144),
  f("salmon", "Fish, salmon, Atlantic, farmed, cooked, dry heat", 22.1, 0, 12.3, 206),
  f("mackerel", "Fish, mackerel, Atlantic, cooked, dry heat", 23.9, 0, 17.8, 262),
  f("pork", "Pork, fresh, loin, tenderloin, separable lean only, cooked, roasted", 26.2, 0, 3.5, 143),
  f("chicken", "Chicken, broilers or fryers, breast, meat only, cooked, stewed", 29, 0, 3, 151),
  f("rice", "Rice, white, long-grain, regular, enriched, cooked", 2.7, 28.2, 0.3, 130),
  f("noodles", "Rice noodles, cooked", 1.8, 24, 0.2, 108),
  f("potato", "Potatoes, boiled, cooked without skin, flesh, without salt", 1.7, 20, 0.1, 86),
  f("avocado", "Avocados, raw, all commercial varieties", 2, 8.5, 14.7, 160),
  f("soy-oil", "Oil, soybean, salad or cooking", 0, 0, 100, 884),
  f("olive-oil", "Oil, olive, salad or cooking", 0, 0, 100, 884),
  f("eggplant", "Eggplant, cooked, no added fat", 1.1, 6.3, 0.2, 27),
  f("greens", "Mustard greens, cooked, boiled, drained, without salt", 2.6, 4.5, 0.5, 26),
];

const plan = (cuisineCountry?: string, vietnameseRegion?: string) => buildNutritionPlanFromTemplate({
  goal: "weight_loss", mealsPerDay: 3, dailyCaloriesTarget: 1900, template: { meals: [] } as any, allowedFoods: foods as any,
  cuisineCountry, vietnameseRegion, proteinTargetG: 140, carbTargetG: 190, fatTargetG: 60,
});
const proteins = (content: any) => content.weeklySchedule.flatMap((d: any) => d.meals.map((m: any) => m.items[0].foodId));
const count = (ids: string[], set: string[]) => ids.filter((id) => set.includes(id)).length;

test("Vietnamese (north) and Japanese plans are different menus, each led by its own cuisine's proteins", () => {
  const north = proteins(plan("VN", "BAC"));
  const japan = proteins(plan("JP"));
  assert.notDeepEqual(north, japan);
  assert.ok(count(north, ["carp", "tilapia", "pork"]) >= 10, `north: ${north.join(",")}`);
  assert.equal(count(north, ["salmon", "tuna", "turkey"]), 0, `north: ${north.join(",")}`);
  assert.ok(count(japan, ["salmon", "tuna", "mackerel"]) >= 10, `japan: ${japan.join(",")}`);
});

test("the three Vietnamese regions lead with their own proteins", () => {
  assert.ok(proteins(plan("VN", "BAC")).includes("carp"));
  assert.ok(proteins(plan("VN", "NAM")).includes("catfish"));
  assert.ok(proteins(plan("VN", "TRUNG")).includes("mackerel"));
  const north = proteins(plan("VN", "BAC")), south = proteins(plan("VN", "NAM"));
  assert.ok(count(north, ["carp"]) > count(north, ["catfish"]), `north: ${north.join(",")}`);
  assert.ok(count(south, ["catfish"]) > count(south, ["carp"]), `south: ${south.join(",")}`);
});

test("no cuisine chosen = Vietnamese staples first, never turkey/canned tuna ahead of them", () => {
  const none = proteins(plan());
  assert.equal(count(none, ["turkey", "tuna"]), 0, none.join(","));
});

test("keywords match whole words (egg is not eggplant) and plurals (apple matches Apples)", () => {
  const jp = cuisinePreferenceScorer("JP")!;
  assert.ok(jp({ name: "Egg, whole, cooked, hard-boiled" }) > 0);
  assert.equal(jp({ name: "Licorice candy" }), 0, "rice is not licorice");
  const us = cuisinePreferenceScorer("US")!;
  assert.ok(us({ name: "Apples, raw, with skin" }) > 0);
  assert.equal(cuisinePreferenceScorer("Pháp"), null, "an unknown free-text cuisine does not reorder anything");
});
