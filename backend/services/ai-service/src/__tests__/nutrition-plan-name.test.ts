/** 2026-12-06 (REAL HTTP/API): plans saved from chat were named "Ke hoach dinh duong - WEIGHT_LOSS" (no accents, raw enum). */
import test from "node:test";
import assert from "node:assert/strict";
import { nutritionPlanName } from "../services/nutrition-plan-name";

test("a known goal gets an accented Vietnamese name, no enum", () => {
  assert.equal(nutritionPlanName("WEIGHT_LOSS"), "Kế hoạch dinh dưỡng - giảm cân");
  assert.equal(nutritionPlanName("MUSCLE_GAIN"), "Kế hoạch dinh dưỡng - tăng cơ");
  assert.doesNotMatch(nutritionPlanName("MAINTENANCE"), /[A-Z]{3,}|_/);
});

test("no goal gives the plain name", () => {
  assert.equal(nutritionPlanName(null), "Kế hoạch dinh dưỡng");
  assert.equal(nutritionPlanName(undefined), "Kế hoạch dinh dưỡng");
});
