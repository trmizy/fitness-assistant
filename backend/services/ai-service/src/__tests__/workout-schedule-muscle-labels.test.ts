import test from "node:test";
import assert from "node:assert/strict";
import { formatWorkoutScheduleAnswer, type WorkoutScheduleContext } from "../llm/workout_schedule_context";
import { muscleGroupLabel, muscleGroupLabels } from "../llm/muscle_labels";

// Partner report 2026-12-02: "hôm nay tôi tập gì?" answered "Nhóm cơ: LOWER_BODY, hamstrings, glutes, ..." —
// Exercise.bodyPart (enum) and muscleGroupsActivated (English free text) were printed raw.
const RAW = /\b(LOWER_BODY|UPPER_BODY|FULL_BODY|hamstrings|glutes|quadriceps|calves|Legs|Chest)\b/;

const context: WorkoutScheduleContext = {
  activePlanName: "Lower A",
  targetDate: "2026-12-02",
  targetDayOfWeek: "Thứ Tư",
  scheduledWorkoutFound: true,
  workoutName: "Chân - mông",
  // What muscleGroupsFromExercises produces for a leg day: bodyPart enum, catalog muscles, name heuristics.
  muscleGroups: ["LOWER_BODY", "hamstrings", "glutes", "quadriceps", "Legs", "calves"],
  exercises: [{ order: 1, name: "Romanian Deadlift", sets: 3, reps: "8-10", restSeconds: 90 }],
  source: "active_workout_program",
};

function muscleLine(answer: string): string {
  return answer.split("\n").find((l) => l.startsWith("**Nhóm cơ:**") || l.startsWith("**Muscle groups:**")) ?? "";
}

test("Vietnamese schedule answer shows Vietnamese muscle names, no enum or English", () => {
  const line = muscleLine(formatWorkoutScheduleAnswer(context, "vi"));
  assert.equal(line, "**Nhóm cơ:** Thân dưới, Đùi sau, Mông, Đùi trước, Chân, Bắp chân");
  assert.doesNotMatch(line, RAW);
});

test("English schedule answer has an English heading and no raw enum", () => {
  const line = muscleLine(formatWorkoutScheduleAnswer(context, "en"));
  assert.match(line, /^\*\*Muscle groups:\*\* Lower body, Hamstrings, Glutes/);
  assert.doesNotMatch(line, /LOWER_BODY|Nhóm cơ/);
});

test("labels are de-duplicated after translation and unknown codes are humanised", () => {
  assert.deepEqual(muscleGroupLabels(["Legs", "legs", "LEGS", "Quads", "quadriceps"], "vi"), ["Chân", "Đùi trước"]);
  assert.equal(muscleGroupLabel("serratus_anterior", "vi"), "serratus anterior");
  assert.equal(muscleGroupLabel("Lower Back", "vi"), "Lưng dưới");
  assert.equal(muscleGroupLabel("hip-flexors", "vi"), "Cơ gập hông");
  assert.equal(muscleGroupLabel("", "vi"), undefined);
});

test("no muscle line when there are no muscle groups", () => {
  const answer = formatWorkoutScheduleAnswer({ ...context, muscleGroups: [] }, "vi");
  assert.equal(muscleLine(answer), "");
});
