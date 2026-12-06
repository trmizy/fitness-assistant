/**
 * B8 (partner audit 2026-12-06): the AI Coach "Nhóm cơ" line printed the raw BodyPart enum ("LOWER_BODY").
 * TEST FIXTURE: pure function, no DB.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { muscleGroupsFromExercises } from "../llm/workout_schedule_context";

test("B8: bodyPart enum is shown as a Vietnamese label, never as the raw code", () => {
  const raw = [
    { exercise: { exerciseName: "Barbell Squat", bodyPart: "LOWER_BODY", muscleGroupsActivated: ["quadriceps"] } },
    { exercise: { exerciseName: "Bench", bodyPart: "UPPER_BODY" } },
    { exercise: { exerciseName: "Plank", bodyPart: "CORE" } },
    { exercise: { exerciseName: "Burpee", bodyPart: "FULL_BODY" } },
  ];
  const groups = muscleGroupsFromExercises([], raw);
  assert.deepEqual(groups, ["quadriceps", "Thân dưới", "Thân trên", "Bụng/Core", "Toàn thân"]);
  assert.ok(!groups.some((g) => /_BODY$/.test(g)), "no raw enum code leaks");
});

test("B8: an unknown bodyPart value is kept as-is (no silent drop)", () => {
  assert.deepEqual(muscleGroupsFromExercises([], [{ exercise: { exerciseName: "x", bodyPart: "NECK" } }]), ["NECK"]);
});
