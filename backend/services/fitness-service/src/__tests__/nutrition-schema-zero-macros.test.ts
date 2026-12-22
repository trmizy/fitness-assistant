import test from "node:test";
import assert from "node:assert/strict";
import { createNutritionSchema, upsertNutritionGoalSchema } from "../models/fitness.models";

// QA 2026-12-22: POST /nutrition trả 400 khi một món có 0 g carb (trứng, thịt, whey…).
test("createNutritionSchema chấp nhận 0 g carb/fat/protein và 0 kcal", () => {
  const ok = createNutritionSchema.parse({ mealType: "breakfast", foodName: "Trứng luộc", calories: 78, protein: 6, carbs: 0, fats: 5 });
  assert.equal(ok.carbs, 0);
  assert.equal(createNutritionSchema.parse({ mealType: "snack", foodName: "Cà phê đen", calories: 0, protein: 0, carbs: 0, fats: 0 }).calories, 0);
});

test("createNutritionSchema vẫn từ chối số âm", () => {
  assert.throws(() => createNutritionSchema.parse({ mealType: "lunch", foodName: "x", calories: 100, carbs: -1 }));
  assert.throws(() => createNutritionSchema.parse({ mealType: "lunch", foodName: "x", calories: -5 }));
});

test("upsertNutritionGoalSchema cho carb = 0 (keto) nhưng vẫn giữ sàn calo", () => {
  assert.equal(upsertNutritionGoalSchema.parse({ calories: 1800, protein: 130, carbs: 0, fat: 140 }).carbs, 0);
  assert.throws(() => upsertNutritionGoalSchema.parse({ calories: 300, protein: 130, carbs: 0, fat: 140 }));
  assert.throws(() => upsertNutritionGoalSchema.parse({ calories: 1800, protein: 130, carbs: -1, fat: 60 }));
});
