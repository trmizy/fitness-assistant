import assert from "node:assert/strict";
import test from "node:test";
import { workoutPlanDescription, workoutPlanName } from "../services/workout-plan-name";
import { buildLegacyDeterministicPlanContent } from "../coach/plan_schema";

// QA 2026-12-22: tên/mô tả plan tập AI hiện "Giảm mỡ Plan" / "8-week Giảm mỡ program, 3 days/week" (tiếng Anh lẫn nhãn mục tiêu).
test("workout plan name/description are Vietnamese for label and enum goals", () => {
  assert.equal(workoutPlanName("Giảm mỡ"), "Kế hoạch tập luyện - giảm mỡ");
  assert.equal(workoutPlanName("MUSCLE_GAIN"), "Kế hoạch tập luyện - tăng cơ");
  assert.equal(workoutPlanName(undefined), "Kế hoạch tập luyện");
  const description = workoutPlanDescription("Giảm mỡ", 8, 3);
  assert.equal(description, "Chương trình giảm mỡ 8 tuần, 3 buổi/tuần");
  for (const text of [workoutPlanName("Giảm mỡ"), description]) assert.doesNotMatch(text, /\b(Plan|week|program|days)\b/i);
});

test("legacy deterministic fallback plan carries no English goal/notes", () => {
  const ctx: any = { profile: { experience_level: "beginner" }, constraints: { available_days: ["mon", "wed", "fri"], injuries: [] } };
  const content: any = buildLegacyDeterministicPlanContent(ctx, {
    goal: "Giảm mỡ", durationWeeks: 4, daysPerWeek: 3, exercisesPerDay: 2,
    allowedExercises: [{ id: "a", exerciseName: "Barbell Squat" }, { id: "b", exerciseName: "Bench Press" }] as any,
  });
  const strings: string[] = [];
  for (const day of content.weeklySchedule) {
    strings.push(day.goal, day.cardio, ...day.exercises.map((e: any) => e.note));
  }
  strings.push(...content.progressionNotes, ...content.recoveryNotes, content.nutritionSummary);
  for (const text of strings) assert.doesNotMatch(text, /\b(the|and|when|with|use|optional|sleep|reps|load|strength|fallback|easy)\b/i, text);
  assert.equal(content.weeklySchedule[0].exercises[0].name, "Barbell Squat", "exercise names stay canonical");
});
