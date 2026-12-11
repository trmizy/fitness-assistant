import { test } from "node:test";
import assert from "node:assert/strict";
import { isPlausibleTargetWeight, targetWeightRange } from "@gym-coach/shared";
import { computeInitialNutritionPrescription } from "../services/nutrition-bootstrap.engine";
import { detectGoalTargetWeightConflict } from "../services/nutrition-bootstrap-screening";
import { recommendGoalFromBody, type GoalRecommendationInput } from "../services/goal-recommendation.engine";

const body = { weightKg: 80.2, heightCm: 173, age: 22, gender: "MALE" as const };

test("giảm mỡ + tăng cơ: thâm hụt 10% so với mức duy trì, đạm 2 g/kg", () => {
  const rx = computeInitialNutritionPrescription({ ...body, goal: "RECOMPOSITION", activityLevel: "LIGHTLY_ACTIVE", experienceLevel: "INTERMEDIATE" });
  assert.equal(rx.targetCalories, rx.maintenanceCalories - Math.round(rx.maintenanceCalories * 0.1));
  assert.equal(rx.proteinGrams, Math.round(80.2 * 2));
  assert.ok(rx.reasonCodes.includes("INITIAL_SMALL_DEFICIT_FOR_RECOMPOSITION_GOAL"));
});

test("giảm mỡ + tăng cơ: muốn nhẹ hơn không bị coi là ngược mục tiêu; tăng cơ thì vẫn bị", () => {
  assert.equal(detectGoalTargetWeightConflict({ goal: "RECOMPOSITION", currentWeight: 80, targetWeight: 75 }), null);
  assert.notEqual(detectGoalTargetWeightConflict({ goal: "MUSCLE_GAIN", currentWeight: 80, targetWeight: 75 }), null);
});

const input = (over: Partial<GoalRecommendationInput> = {}): GoalRecommendationInput => ({
  ...body, bodyFatPct: 23.8, bodyFatSource: "MEASURED", bodyFatMeasuredAt: new Date("2026-11-30"),
  experienceLevel: "INTERMEDIATE", professionalReviewRequired: false, now: new Date("2026-12-11"), ...over,
});

test("1m73, 80 kg, 23,8% mỡ: gợi ý giảm mỡ, có thêm lựa chọn giảm mỡ + tăng cơ", () => {
  const r = recommendGoalFromBody(input());
  assert.equal(r.recommended, "WEIGHT_LOSS");
  assert.deepEqual(r.options, ["WEIGHT_LOSS", "RECOMPOSITION"]);
  assert.ok(r.allowedGoals.includes("RECOMPOSITION"));
});

test("allowedGoals: không bao giờ cho thâm hụt khi thiếu cân, dưới 18 tuổi thì chỉ duy trì", () => {
  const thin = recommendGoalFromBody(input({ weightKg: 50, bodyFatPct: null, bodyFatSource: null }));
  assert.ok(!thin.allowedGoals.includes("WEIGHT_LOSS") && !thin.allowedGoals.includes("RECOMPOSITION"));
  assert.deepEqual(recommendGoalFromBody(input({ age: 16 })).allowedGoals, ["MAINTENANCE"]);
  assert.deepEqual(recommendGoalFromBody(input({ weightKg: null })).allowedGoals, []);
});

test("cân nặng mong muốn: 20 kg cho người 1m73 bị chặn, số bình thường thì qua", () => {
  assert.deepEqual(targetWeightRange(173, 22), { minKg: 48, maxKg: 134 });
  assert.equal(isPlausibleTargetWeight(20, { heightCm: 173, currentWeightKg: 80, age: 22 }), false);
  assert.equal(isPlausibleTargetWeight(75, { heightCm: 173, currentWeightKg: 80, age: 22 }), true);
  assert.equal(isPlausibleTargetWeight(300, { heightCm: 173, currentWeightKg: 80, age: 22 }), false);
  // người đang rất nhẹ đặt mục tiêu TĂNG vẫn được, dù số đó còn dưới khoảng
  assert.equal(isPlausibleTargetWeight(45, { heightCm: 173, currentWeightKg: 42, age: 22 }), true);
  assert.equal(isPlausibleTargetWeight(20, { heightCm: null }), true);
});
