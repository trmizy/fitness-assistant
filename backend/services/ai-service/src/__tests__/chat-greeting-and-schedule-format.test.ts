/**
 * DEV 2026-12-12 transcript (REAL HTTP/API, CloudWatch ai-stream): "heloo" went to Nova Pro and came back in English with an
 * unrequested plan; the schedule table printed "?" for a missing rest time; "Chủ Nhật 2026-12-13 của bạn là Thứ 7: …".
 */
import test from "node:test";
import assert from "node:assert/strict";
import { detectMetaQuestion, metaAnswer, isBareGreeting } from "../llm/meta_question";
import { languageGuard } from "../llm/language_guard";
import { formatWorkoutScheduleAnswer, stripWeekdayPrefix, type WorkoutScheduleContext } from "../llm/workout_schedule_context";

test("a bare greeting is answered deterministically, in Vietnamese", () => {
  for (const q of ["heloo", "Hello", "hi", "Hi!", "hey", "alo", "Xin chào", "chào bạn", "Chào coach 👋", "hello there", "xin chao"]) {
    assert.equal(detectMetaQuestion(q), "greeting", q);
    assert.equal(languageGuard.resolve(q).responseLanguage, "vi", q);
  }
  assert.match(metaAnswer("greeting", "vi"), /^Chào bạn! Mình là AI Coach của Gymini/);
});

test("a greeting followed by a real question, or a yes/no answer, is not a greeting", () => {
  for (const q of ["chào bạn, tôi nên ăn gì tối nay?", "hello, how much protein do I need?", "hi can you find me a PT", "ok", "được", "highlight bài tập", "hiit 20 phút"]) {
    assert.equal(isBareGreeting(q), false, q);
    assert.notEqual(detectMetaQuestion(q), "greeting", q);
  }
  assert.equal(languageGuard.resolve("hello, how much protein do I need?").responseLanguage, "en");
});

const base: WorkoutScheduleContext = {
  activePlanName: "Giảm mỡ 4 buổi",
  targetDate: "2026-12-13",
  targetDayOfWeek: "Chủ Nhật",
  scheduledWorkoutFound: true,
  workoutName: "Thứ 7: Thân dưới",
  muscleGroups: [],
  exercises: [
    { order: 1, name: "Goblet Squat", sets: 3, reps: "10-12", restSeconds: null },
    { order: 2, name: "Plank", sets: null, reps: null, restSeconds: 60 },
  ],
  source: "active_workout_program",
} as WorkoutScheduleContext;

test("missing sets/reps/rest are shown as —, never ?", () => {
  const answer = formatWorkoutScheduleAnswer(base, "vi");
  assert.match(answer, /\| 1 \| Goblet Squat \| 3 \| 10-12 \| — \|/);
  assert.match(answer, /\| 2 \| Plank \| — \| — \| 60s \|/);
  assert.doesNotMatch(answer, /\| \? \|/);
});

test("a weekday prefix in the program day title is dropped when a real date is shown", () => {
  const answer = formatWorkoutScheduleAnswer(base, "vi");
  assert.match(answer, /Chủ Nhật 2026-12-13 của bạn là \*\*Thân dưới\*\*/);
  assert.doesNotMatch(answer, /\*\*Thứ 7:/);
  assert.equal(stripWeekdayPrefix("Thứ 7: Thân dưới", true), "Thân dưới");
  assert.equal(stripWeekdayPrefix("Chủ nhật - Cardio nhẹ", true), "Cardio nhẹ");
  assert.equal(stripWeekdayPrefix("T3: Push", true), "Push");
  assert.equal(stripWeekdayPrefix("Thứ 7", true), "Thứ 7");
  assert.equal(stripWeekdayPrefix("Thứ 7: Thân dưới", false), "Thứ 7: Thân dưới");
  assert.equal(stripWeekdayPrefix("Thân trên A", true), "Thân trên A");
  assert.equal(stripWeekdayPrefix("Tempo run", true), "Tempo run");
  assert.equal(stripWeekdayPrefix("Sunrise - Yoga", true), "Sunrise - Yoga");
  assert.equal(stripWeekdayPrefix("Saturday: Legs", true), "Legs");
});
