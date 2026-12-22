/**
 * Partner QA 2026-12-22: the AI meal-plan form defaulted to "Tăng cơ" regardless of the profile goal.
 * Evidence label: TEST FIXTURE (pure mapping) + CODE AUDIT (source guards on the form wiring / no-goal copy).
 * Run: npx tsx --test src/app/utils/__tests__/nutritionPlanGoal.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { planGoalFromUserGoal, NEUTRAL_PLAN_GOAL } from "../nutritionPlanGoal";

describe("planGoalFromUserGoal", () => {
  it("maps each profile goal to the form's own option value", () => {
    assert.equal(planGoalFromUserGoal("WEIGHT_LOSS"), "Giảm mỡ");
    assert.equal(planGoalFromUserGoal("MUSCLE_GAIN"), "Tăng cơ");
    assert.equal(planGoalFromUserGoal("RECOMPOSITION"), "Recomposition");
    assert.equal(planGoalFromUserGoal("MAINTENANCE"), "Duy trì vóc dáng");
    assert.equal(planGoalFromUserGoal("ATHLETIC_PERFORMANCE"), "Cải thiện sức khỏe");
  });
  it("a missing or unknown goal is neutral, never 'Tăng cơ'", () => {
    for (const g of [null, undefined, "", "SOMETHING_ELSE"]) assert.equal(planGoalFromUserGoal(g), NEUTRAL_PLAN_GOAL);
    assert.notEqual(NEUTRAL_PLAN_GOAL, "Tăng cơ");
  });
});

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

describe("wiring (CODE AUDIT)", () => {
  const plan = read("../../pages/client/CurrentNutritionProgram.tsx");
  it("every mapped value is an <option> of the plan form's goal select", () => {
    for (const label of ["Giảm mỡ", "Tăng cơ", "Recomposition", "Duy trì vóc dáng", "Cải thiện sức khỏe"]) {
      assert.ok(plan.includes(`<option value="${label}"`), `missing option ${label}`);
    }
  });
  it("openGenerateModal seeds the goal from the user's goal instead of the fixed default", () => {
    assert.match(plan, /goal: planGoalFromUserGoal\(userGoalForPlan\)/);
  });
  it("the dead 'Xem mục tiêu dinh dưỡng đề xuất' button now targets the page's ?goal=recommended handler, and Nutrition reads it", () => {
    assert.match(read("../../components/GoalCoherenceBanner.tsx"), /navigate\("\/client\/nutrition\?goal=recommended"\)/);
    const page = read("../../pages/client/NutritionPage.tsx");
    assert.match(page, /searchParams\.get\("goal"\) !== "recommended"/);
    assert.match(read("../../pages/client/RoadmapJourneyPage.tsx"), /navigate\("\/client\/nutrition\?goal=recommended"\)/);
  });
  it("without a saved goal the page offers an ESTIMATED suggestion with an explicit apply, and does not label 2000 as recommended", () => {
    const page = read("../../pages/client/NutritionPage.tsx");
    assert.match(page, /data-testid="nutrition-apply-suggestion"/);
    assert.match(page, /chưa được lưu cho đến khi bạn bấm áp dụng/);
    assert.match(page, /if \(goal\?\.id\) \{\s*setGoalForm/);
  });
});
