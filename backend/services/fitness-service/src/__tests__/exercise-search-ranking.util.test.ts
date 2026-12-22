import assert from "node:assert/strict";
import test from "node:test";
import { dedupeByNormalizedName, nameMatchTier, rankExerciseSearch } from "../utils/exercise-search-ranking.util";

const row = (id: string, exerciseName: string, extra: Record<string, unknown> = {}) => ({ id, exerciseName, ...extra });

test("nameMatchTier: exact > prefix > word-prefix > contains", () => {
  assert.equal(nameMatchTier("Squat", "squat"), 0);
  assert.equal(nameMatchTier("Squat Jump", "squat"), 1);
  assert.equal(nameMatchTier("Barbell Squat", "squat"), 2);
  assert.equal(nameMatchTier("Bodysquat Hold", "squat"), 3);
  assert.equal(nameMatchTier("Ankle Circles", "squat"), null);
  assert.equal(nameMatchTier("Dumbbell Bench Press", "bench press"), 2);
  assert.equal(nameMatchTier("Incline Dumbbell Bench Press", "bench dumbbell"), 3, "every token present");
});

test("QA: 'squat' does not return Ankle Circles when real squats exist; name hits rank first", () => {
  const rows = [
    row("1", "Ankle Circles"),
    row("2", "Barbell Squat"),
    row("3", "Squat"),
    row("4", "Goblet Squat"),
    row("5", "Squat Jump"),
    row("6", "Curl"),
  ];
  const ranked = rankExerciseSearch({ rows, query: "squat", isStructuredMatch: () => false });
  assert.deepEqual(ranked.map((r) => r.exerciseName), ["Squat", "Squat Jump", "Barbell Squat", "Goblet Squat"]);
});

test("QA: 'bench' does not return Curl (instructions-only match) when bench exercises exist", () => {
  const rows = [row("1", "Curl"), row("2", "Bench Press"), row("3", "Dumbbell Bench Press")];
  const ranked = rankExerciseSearch({ rows, query: "bench", isStructuredMatch: () => false });
  assert.deepEqual(ranked.map((r) => r.exerciseName), ["Bench Press", "Dumbbell Bench Press"]);
});

test("structured (muscle/equipment) matches stay below name hits but above nothing; instructions-only kept only when nothing else matches", () => {
  const rows = [row("1", "Bench Press"), row("2", "Push-up"), row("3", "Plank")];
  const withStructured = rankExerciseSearch({ rows, query: "chest", isStructuredMatch: (r) => r.exerciseName !== "Plank" });
  assert.deepEqual(withStructured.map((r) => r.exerciseName), ["Bench Press", "Push-up"]);
  const onlyInstructions = rankExerciseSearch({ rows: [row("1", "Curl"), row("2", "Ankle Circles")], query: "bench", isStructuredMatch: () => false });
  assert.equal(onlyInstructions.length, 2, "no better hit exists, so instruction matches are still returned");
});

test("same name + different equipment (Goblet Squat kettlebell vs dumbbell) stays as 2 rows; same name + same equipment collapses", () => {
  const rows = [
    row("1", "Goblet Squat", { typeOfEquipment: "KETTLEBELL" }),
    row("2", "Goblet Squat", { typeOfEquipment: "DUMBBELLS" }),
    row("3", "goblet  squat", { typeOfEquipment: "DUMBBELLS", videoUrl: "https://x/v.mp4" }),
  ];
  const out = dedupeByNormalizedName(rows);
  assert.equal(out.length, 2);
  assert.deepEqual(out.map((r: any) => r.typeOfEquipment).sort(), ["DUMBBELLS", "KETTLEBELL"]);
  assert.equal(out.find((r: any) => r.typeOfEquipment === "DUMBBELLS")!.id, "3", "richer row kept");
});

test("QA: duplicate rows with the same name appear once (richer row kept); different names are never merged", () => {
  const rows = [
    row("b", "Ab Crunch"),
    row("a", "Ab Crunch", { videoUrl: "https://x/v.mp4" }),
    row("c", "Ab Crunch Machine"),
    row("d", "ab  crunch"),
  ];
  const out = dedupeByNormalizedName(rows);
  assert.equal(out.length, 2);
  assert.equal(out.find((r) => r.exerciseName.toLowerCase().startsWith("ab crunch") && r.exerciseName !== "Ab Crunch Machine")!.id, "a");
  assert.ok(out.some((r) => r.exerciseName === "Ab Crunch Machine"));
});
