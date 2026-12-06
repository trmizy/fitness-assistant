import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { GenerateNutritionPlanRequestSchema } from "../schemas/nutrition-plan.schemas";

describe("GenerateNutritionPlanRequestSchema", () => {
  it("coerces number input strings from HTML forms", () => {
    const result = GenerateNutritionPlanRequestSchema.parse({
      goal: "Tang co",
      durationWeeks: "1",
      mealsPerDay: "3",
      dailyCaloriesTarget: "2600",
      weightKg: "76",
      heightCm: "175",
      age: "28",
      gender: "MALE",
      bodyFatPct: "17",
      trainingDaysPerWeek: "5",
      trainingDurationMin: "75",
      proteinTargetG: "150",
      carbTargetG: "260",
      fatTargetG: "75",
      cuisineCountry: "VN",
      vietnameseRegion: "NAM",
    });

    assert.equal(result.dailyCaloriesTarget, 2600);
    assert.equal(result.bodyFatPct, 17);
    assert.equal(result.trainingDaysPerWeek, 5);
    assert.equal(result.cuisineCountry, "VN");
    assert.equal(result.vietnameseRegion, "NAM");
    assert.equal(typeof result.bodyFatPct, "number");
  });

  it("rejects out-of-range coerced bodyFatPct", () => {
    const result = GenerateNutritionPlanRequestSchema.safeParse({
      goal: "Tang co",
      durationWeeks: "1",
      mealsPerDay: "3",
      bodyFatPct: "90",
    });

    assert.equal(result.success, false);
  });

  it("enforces the 1200 kcal floor of NutritionGoal on dailyCaloriesTarget", () => {
    const base = { goal: "Giam can", durationWeeks: "1", mealsPerDay: "3" };
    for (const kcal of ["500", "1000", "1199", 1199]) {
      const r = GenerateNutritionPlanRequestSchema.safeParse({ ...base, dailyCaloriesTarget: kcal });
      assert.equal(r.success, false, `${kcal} kcal must be rejected`);
    }
    const low = GenerateNutritionPlanRequestSchema.safeParse({ ...base, dailyCaloriesTarget: "1000" });
    assert.ok(!low.success && low.error.issues.some((i) => i.message.includes("1200")), "message names the floor");
    for (const kcal of ["1200", 1800, "10000"]) {
      const r = GenerateNutritionPlanRequestSchema.safeParse({ ...base, dailyCaloriesTarget: kcal });
      assert.equal(r.success, true, `${kcal} kcal must be accepted`);
    }
    // An omitted target is still allowed (AI derives it from the NutritionGoal)
    assert.equal(GenerateNutritionPlanRequestSchema.safeParse(base).success, true);
  });

  it("treats empty optional number fields as omitted", () => {
    const result = GenerateNutritionPlanRequestSchema.parse({
      goal: "Tang co",
      durationWeeks: "1",
      mealsPerDay: "3",
      dailyCaloriesTarget: "",
      bodyFatPct: "",
    });

    assert.equal(result.dailyCaloriesTarget, undefined);
    assert.equal(result.bodyFatPct, undefined);
  });
});
