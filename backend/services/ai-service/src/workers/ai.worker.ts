// Worker xử lý job "ai-tasks" sinh workout plan (processAiTaskJob): kiểm dữ liệu job, lấy danh mục bài tập hợp lệ từ fitness-service (bằng INTERNAL_SERVICE_SECRET + x-user-id,
// không dùng token người dùng vì worker không có), lấy ngữ cảnh người dùng, dựng catalog theo ngày, gọi LLM, rồi kiểm tra/sửa (id bài tập, nhóm cơ, thiết bị) trước khi lưu plan.
// Plan chỉ được lưu sau khi qua các bước kiểm; không qua được thì job báo lỗi chứ không lưu nội dung không hợp lệ.
import { withGenerationOperation } from "../services/generation-operations";
import { leaseStorage } from "../services/generation-lease-context";
import {
  planFullRegenerationChunks, planRevisionWork, runDeltaRevision, tokenBudgetConfig,
  type CandidateExercise, type PlanDay,
} from "../services/revision/workout-revision-planner";
import { guardPlanVietnameseText, promptSafeDayLabel } from "../services/revision/vietnamese-text-guard";
import { Job } from "bullmq";
import { z } from "zod";
import { logger } from "@gym-coach/shared";
import { requestService } from "../clients/service-lambda.client";
import { LLM_MODEL, llmService } from "../services/llm.service";
import {
  conversationRepository,
  PlanStatus,
} from "../repositories/conversation.repository";
import {
  parsePlanContent,
  type AllowedExerciseItem,
  type DayExerciseCatalog,
} from "../schemas/plan.schemas";
import { LlmError } from "../errors/api-error";
import { safeParseJsonCandidate } from "../utils/json";
import {
  analyzeBodyComposition,
  formatBodyCompAnalysis,
} from "../llm/body_composition_rules";
import { retriever } from "../llm/retriever";
import {
  attachEvidenceToPlanContent,
  buildPlanEvidenceBundle,
  formatEvidenceForPlanPrompt,
  type PlanEvidenceBundle,
} from "../llm/plan_evidence";
import {
  buildCoachContext,
  sanitizeCoachContextForPrompt,
} from "../coach/coach_context_builder";
import {
  buildLegacyDeterministicPlanContent,
  validateLegacyPlanContent,
} from "../coach/plan_schema";
import type { CoachContext } from "../coach/coach_context.types";
import type { UserProfile } from "../llm/types";
import type { WorkerUserContext } from "./worker-user-context";
import {
  parseWorkoutAdjustment,
  exerciseViolates,
  exerciseUnsafeForTrainee,
  fetchLocationFor,
  adjustmentPromptLines,
  FOCUS_GROUP,
  GLUTE_HAM_PRIORITY,
} from "../services/revision/workout-adjustment-constraints";
import {
  validateWorkoutPlanInvariants,
  type WorkoutPlanInvariantViolation,
} from "../services/workout-plan-invariant.service";

type AllowedExercise = AllowedExerciseItem;

// Tăng giới hạn để có đủ bài tập dựng catalog theo từng ngày
const PLAN_EXERCISE_FETCH_LIMIT = 120;
const PLAN_EXERCISE_PROMPT_LIMIT = 32; // fallback flat-list limit
const PLAN_EXERCISES_PER_DAY_CATALOG_LIMIT = 8;

function readPositiveIntEnv(name: string): number | undefined {
  const value = Number.parseInt(process.env[name] || "", 10);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)));
}

function buildEvidenceProfile(
  ctx: WorkerUserContext | null,
  fallbackGoal: string,
): UserProfile {
  const profile = ctx?.profile ?? {};
  const latestInBody = ctx?.latestInBody ?? null;

  return {
    userId: undefined,
    age: typeof profile.age === "number" ? profile.age : undefined,
    gender:
      profile.gender === "FEMALE" || profile.gender === "OTHER"
        ? profile.gender
        : "MALE",
    heightCm:
      typeof profile.heightCm === "number" ? profile.heightCm : undefined,
    currentWeightKg: latestInBody?.weightKg ?? profile.currentWeight,
    targetWeightKg: profile.targetWeight,
    goal: (profile.goal ?? fallbackGoal) as any,
    activityLevel: profile.activityLevel as any,
    experienceLevel: (profile.experienceLevel ?? "BEGINNER") as any,
    training: {
      availableEquipment: [],
      injuries: Array.isArray(profile.injuries) ? profile.injuries : [],
      preferredTrainingDays: [],
      trainingDaysPerWeek: undefined,
    },
    inBody: latestInBody
      ? {
          weightKg: latestInBody.weightKg,
          bodyFatPct: latestInBody.bodyFatPct,
          bodyFatKg: latestInBody.bodyFatKg,
          skeletalMuscleKg: latestInBody.muscleMassKg,
          bmi: latestInBody.bmi,
          bmr: latestInBody.bmr,
          measuredAt: latestInBody.measuredAt,
          segmentalMuscle: latestInBody.segmentalMuscle,
        }
      : undefined,
  };
}

// So khớp nhóm cơ

/** Trả true nếu bài tập thuộc nhóm trọng tâm đã cho */
function exerciseMatchesMuscleGroup(
  ex: AllowedExercise,
  group: string,
): boolean {
  const muscles = (ex.muscleGroupsActivated || []).map((m) => m.toLowerCase());
  const bp = (ex.bodyPart || "").toUpperCase();
  const name = (ex.exerciseName || "").toLowerCase();

  switch (group) {
    case "CHEST":
      return (
        muscles.some((m) => /chest|pectoral/.test(m)) ||
        (bp === "UPPER_BODY" && /bench|fly|flye|push.up|chest/.test(name))
      );
    case "BACK":
      return (
        (bp === "UPPER_BODY" ||
          muscles.some((m) => /back|lat|trap|rhomboid|erector/.test(m))) &&
        muscles.some((m) => /back|lat|trap|rhomboid|erector/.test(m))
      );
    case "SHOULDERS":
      return (
        muscles.some((m) => /shoulder|deltoid|delt/.test(m)) ||
        /overhead|press.*shoulder|shoulder.*press|lateral raise|front raise/.test(
          name,
        )
      );
    case "TRICEPS":
      return (
        muscles.some((m) => /tricep/.test(m)) ||
        /tricep|skull.*crusher|dip|extension/.test(name)
      );
    case "BICEPS":
      return muscles.some((m) => /bicep/.test(m)) || /bicep|curl/.test(name);
    case "LEGS":
      return (
        bp === "LOWER_BODY" &&
        (muscles.some((m) => /quad|hamstring|calf|glute|leg/.test(m)) ||
          /squat|deadlift|lunge|leg|calf|step.up/.test(name))
      );
    case "GLUTES":
      return (
        bp === "LOWER_BODY" &&
        (muscles.some((m) => /glute|hip/.test(m)) ||
          /squat|lunge|deadlift|hip.thrust|glute|step.up/.test(name))
      );
    case "CORE":
      return (
        bp === "CORE" ||
        muscles.some((m) => /abdomin|oblique|core|rectus/.test(m)) ||
        /crunch|plank|ab |sit.up/.test(name)
      );
    case "LOWER_BODY":
      return bp === "LOWER_BODY";
    case "UPPER_BODY":
      return bp === "UPPER_BODY";
    case "FULL_BODY":
      return true;
    default:
      return false;
  }
}

/** Phân tích chuỗi mục tiêu của một ngày thành danh sách khoá nhóm cơ trọng tâm */
export function parseDayFocusMuscleGroups(dayGoal: string): string[] {
  // Không phân biệt dấu: mọi pattern bên dưới là ASCII thuần ("nguc", "lung", "chan", "mong", "tay truoc"), nhưng mục tiêu ngày được model viết bằng tiếng Việt có dấu ("Ngực + Vai", "Lưng + Tay trước")
  // (schema đòi vậy) và bởi splitGoalForDay. Chỉ hạ chữ thường thì không bao giờ khớp, nên nhóm cơ của một ngày có dấu lặng lẽ co lại thành cái tình cờ là ASCII ("vai").
  const s = dayGoal
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d");

  // Các dạng full body / conditioning xét trước
  if (/full.body|toan.*than|conditioning.*all|general.*strength/.test(s)) {
    return ["FULL_BODY"];
  }
  // Ngày Push
  if (/^push/.test(s)) return ["CHEST", "SHOULDERS", "TRICEPS"];
  // Ngày Pull
  if (/^pull/.test(s)) return ["BACK", "BICEPS"];
  // Thân dưới thuần
  if (/lower.*body$|than.*duoi$|leg.*only/.test(s)) return ["LEGS", "GLUTES"];
  // Thân trên thuần (không nêu nhóm cơ cụ thể)
  if (/upper.*body$|than.*tren$/.test(s) && !/(nguc|lung|vai|tay)/.test(s)) {
    return ["CHEST", "BACK", "SHOULDERS", "BICEPS", "TRICEPS"];
  }

  const groups: string[] = [];
  if (/nguc|chest|pec|bench/.test(s)) groups.push("CHEST");
  if (/vai|shoulder|delt|overhead/.test(s)) groups.push("SHOULDERS");
  if (/tay sau|tricep/.test(s)) groups.push("TRICEPS");
  // LƯNG có thể đi cùng NGỰC (ví dụ ngày thân trên full-body "Nguc + Lung")
  if (/lung|back|lat|row|pull/.test(s) && !/pull.up|pullover/.test(s))
    groups.push("BACK");
  if (/tay truoc|truoc|bicep|curl/.test(s)) groups.push("BICEPS");
  if (/chan|leg|quad|hamstring|squat|deadlift|lunge|bap chan/.test(s))
    groups.push("LEGS");
  if (/mong|glute|hip/.test(s)) groups.push("GLUTES");
  if (/core|bung|ab|plank/.test(s)) groups.push("CORE");

  // Ngày chỉ conditioning -> mặc định thân dưới
  if (groups.length === 0 && /condition|dieu.*hoa/.test(s))
    return ["LEGS", "CORE"];

  return groups.length > 0 ? groups : ["FULL_BODY"];
}

const HOME_EQUIPMENT = new Set([
  "BODYWEIGHT",
  "DUMBBELLS",
  "RESISTANCE_BAND",
  "KETTLEBELL",
  "MEDICINE_BALL",
  "FOAM_ROLLER",
]);
const MACHINE_ONLY_EQUIPMENT = new Set(["MACHINE", "CABLE"]);
const MIXED_GYM_EQUIPMENT = new Set([
  "MACHINE",
  "CABLE",
  "BARBELL",
  "DUMBBELLS",
  "BODYWEIGHT",
  "KETTLEBELL",
]);

/** Lọc và xếp hạng bài tập cho trọng tâm cơ của một ngày */
function filterExercisesForDay(
  allExercises: AllowedExercise[],
  focusMuscleGroups: string[],
  goal: string,
  trainingLocation: string,
  limit = 18,
  equipmentPreference = "MIXED_GYM",
): AllowedExercise[] {
  const isMuscleGain = /muscle|tang.*co|hypertrophy|gain/i.test(goal);
  const isHome = trainingLocation === "HOME";
  const isMachineOnly = equipmentPreference === "MACHINE_ONLY";
  const isFullBody =
    focusMuscleGroups.includes("FULL_BODY") || focusMuscleGroups.length === 0;

  const candidates = allExercises.filter((ex) => {
    const equip = ex.typeOfEquipment || "";
    // Lọc theo thiết bị dựa trên sở thích/địa điểm tập
    if (isHome && !HOME_EQUIPMENT.has(equip)) return false;
    if (isMachineOnly && !MACHINE_ONLY_EQUIPMENT.has(equip)) return false;
    if (!isHome && !isMachineOnly && !MIXED_GYM_EQUIPMENT.has(equip))
      return false;
    // Với mục tiêu tăng cơ, bỏ cardio thuần khỏi bài chính
    if (isMuscleGain && ex.typeOfActivity === "CARDIO") return false;
    // Khớp nhóm cơ
    if (isFullBody) return true;
    return focusMuscleGroups.some((g) => exerciseMatchesMuscleGroup(ex, g));
  });

  // Chấm điểm: ưu tiên bài khớp nhiều nhóm trọng tâm và hợp mục tiêu
  const scored = candidates
    .map((ex) => {
      let score = 0;
      for (const g of focusMuscleGroups) {
        if (exerciseMatchesMuscleGroup(ex, g)) score += 3;
      }
      if (isMuscleGain && ex.typeOfActivity === "STRENGTH") score += 2;
      if (isMachineOnly && MACHINE_ONLY_EQUIPMENT.has(ex.typeOfEquipment || ""))
        score += 2;
      if (!isMachineOnly && ex.typeOfEquipment === "BARBELL" && isMuscleGain)
        score += 1;
      return { ex, score };
    })
    .sort((a, b) => b.score - a.score);

  const seen = new Set<string>();
  const result: AllowedExercise[] = [];
  for (const { ex } of scored) {
    if (!seen.has(ex.id)) {
      seen.add(ex.id);
      result.push(ex);
      if (result.length >= limit) break;
    }
  }
  return result;
}

/** Dựng catalog bài tập theo từng ngày từ danh sách allowedExercises phẳng */
function buildPerDayCatalogs(
  goal: string,
  daysPerWeek: number,
  allExercises: AllowedExercise[],
  trainingLocation: string,
  equipmentPreference = "MIXED_GYM",
  exercisesPerDay = 4,
): DayExerciseCatalog[] {
  const catalogs: DayExerciseCatalog[] = [];
  const perDayLimit = Math.min(
    PLAN_EXERCISES_PER_DAY_CATALOG_LIMIT,
    Math.max(exercisesPerDay + 2, exercisesPerDay),
  );

  for (let dayIndex = 0; dayIndex < daysPerWeek; dayIndex++) {
    const dayGoal = splitGoalForDay(goal, dayIndex, daysPerWeek);
    const focusMuscleGroups = parseDayFocusMuscleGroups(dayGoal);
    const exercises = filterExercisesForDay(
      allExercises,
      focusMuscleGroups,
      goal,
      trainingLocation,
      perDayLimit,
      equipmentPreference,
    );

    catalogs.push({ dayIndex, dayGoal, focusMuscleGroups, exercises });
  }

  return catalogs;
}

/**
 * Kiểm tra bài tập trong plan có khớp nhóm cơ trọng tâm của ngày không. Trả chuỗi lỗi nếu lệch, null nếu ổn.
 */
function validateExerciseMuscleMatch(
  ex: AllowedExercise,
  focusMuscleGroups: string[],
): string | null {
  if (focusMuscleGroups.includes("FULL_BODY")) return null;
  const matches = focusMuscleGroups.some((g) =>
    exerciseMatchesMuscleGroup(ex, g),
  );
  if (!matches) {
    return `Exercise "${ex.exerciseName}" (${ex.bodyPart ?? "UNKNOWN"}) does not match focus [${focusMuscleGroups.join(", ")}]`;
  }
  return null;
}

export function splitGoalForDay(
  planGoal: string,
  dayIndex: number,
  daysPerWeek: number,
): string {
  const normalizedGoal = String(planGoal || "").toLowerCase();
  const muscleGain = /tang co|muscle|hypertrophy|mass/.test(normalizedGoal);

  const hypertrophySplits =
    daysPerWeek >= 6
      ? [
          "Ngực + Tay sau",
          "Lưng + Tay trước",
          "Chân + Mông",
          "Ngực + Vai",
          "Lưng + Tay trước B",
          "Chân + Mông + Core",
        ]
      : daysPerWeek >= 5
        ? [
            "Ngực + Vai + Tay sau",
            "Lưng + Tay trước",
            "Chân + Mông",
            "Vai + Tay trước + Tay sau",
            "Chân + Mông + Core",
          ]
        : daysPerWeek >= 4
          ? [
              "Ngực + Vai + Tay sau",
              "Lưng + Tay trước",
              "Chân + Mông",
              "Vai + Tay trước + Tay sau",
            ]
          : ["Ngực + Lưng", "Chân + Mông", "Vai + Tay trước + Tay sau"];

  const generalSplits =
    daysPerWeek >= 5
      ? [
          "Ngực + Lưng + Core",
          "Chân + Mông",
          "Vai + Tay trước + Tay sau",
          "Chân + Mông + Cardio",
          "Ngực + Lưng nhẹ",
        ]
      : daysPerWeek >= 4
        ? [
            "Ngực + Lưng + Core",
            "Chân + Mông",
            "Vai + Tay trước + Tay sau",
            "Chân + Mông + Core nhẹ",
          ]
        : ["Ngực + Lưng + Core", "Chân + Mông", "Vai + Tay trước + Tay sau"];

  const splits = muscleGain ? hypertrophySplits : generalSplits;
  return splits[dayIndex % splits.length];
}

function isGenericDayGoal(value: unknown): boolean {
  if (typeof value !== "string") return true;
  return /^(training focus|workout day|general training|general fitness)$/i.test(
    value.trim(),
  );
}

function buildExercisePrescription(
  selected: AllowedExercise,
  order: number,
  note: string,
): Record<string, unknown> {
  return {
    exerciseId: selected.id,
    order,
    name: selected.exerciseName,
    sets: order === 1 ? 4 : 3,
    reps: order === 1 ? "6-10" : "8-12",
    restSeconds: order === 1 ? 120 : 75,
    note,
  };
}

/**
 * Sửa tại chỗ các vi phạm `exercise_outside_day_candidates` / `duplicate_exercise` bằng cách đổi từng slot vi phạm sang bài CHƯA DÙNG kế tiếp trong chính entry perDayCatalogs của ngày đó:
 * cùng pool ứng viên mà prompt đã đưa cho model và validateWorkoutPlanInvariants kiểm tra, không bao giờ pool khác/rộng hơn. Tương ứng kỷ luật "chỉ lấy từ catalog" của
 * buildDeterministicPlanFromCatalogs, áp dụng chính xác vào các slot vi phạm thay vì dựng lại cả plan.
 *
 * Nguyên nhân gốc: bản thân catalog ứng viên theo ngày dựng đúng (đã xác nhận: 8 bài đúng nhóm cơ mỗi ngày), nhưng Nova Pro không tuân thủ ổn định chỉ dẫn "Với Day N, chỉ dùng id dưới
 * Day N" của prompt cho dạng catalog gọn này: lỗi tuân thủ của model, không phải lỗi catalog. Sửa sau khi có kết quả từ catalog theo ngày đã đúng giúp đầu ra đúng mà không phụ thuộc
 * vào việc cải thiện khả năng làm theo chỉ dẫn của model.
 *
 * Trả danh sách các sửa đã thực hiện. Ngày mà catalog không đủ bài dự phòng để sửa hết vi phạm sẽ được sửa một phần (các slot không đụng vẫn mang exerciseId gốc không hợp lệ): người gọi
 * kiểm lại sau đó, nên plan thật sự không sửa được vẫn fail closed như trước, không bao giờ bị chấp nhận lặng lẽ.
 */
export function repairDayCandidateExercises(
  content: any,
  violations: WorkoutPlanInvariantViolation[],
  perDayCatalogs: DayExerciseCatalog[],
): Array<{ dayIndex: number; exerciseIndex: number; from: string; to: string }> {
  const repaired: Array<{ dayIndex: number; exerciseIndex: number; from: string; to: string }> = [];
  if (!Array.isArray(content?.weeklySchedule)) return repaired;

  const pathRe = /^weeklySchedule\.(\d+)\.exercises\.(\d+)\.exerciseId$/;
  const byDay = new Map<number, number[]>();
  for (const violation of violations) {
    if (violation.code !== "exercise_outside_day_candidates" && violation.code !== "duplicate_exercise") continue;
    const match = pathRe.exec(violation.path);
    if (!match) continue;
    const dayIndex = Number(match[1]);
    const exerciseIndex = Number(match[2]);
    if (!byDay.has(dayIndex)) byDay.set(dayIndex, []);
    byDay.get(dayIndex)!.push(exerciseIndex);
  }

  for (const [dayIndex, exerciseIndexes] of byDay) {
    const day = content.weeklySchedule[dayIndex];
    const catalog = perDayCatalogs.find((c) => c.dayIndex === dayIndex);
    if (!day || !Array.isArray(day.exercises) || !catalog) continue;

    const flaggedSet = new Set(exerciseIndexes);
    const usedIds = new Set<string>(
      day.exercises
        .filter((_: any, i: number) => !flaggedSet.has(i))
        .map((ex: any) => String(ex?.exerciseId ?? "")),
    );
    const spares = catalog.exercises.filter((ex) => !usedIds.has(ex.id));
    let spareIndex = 0;

    for (const exerciseIndex of exerciseIndexes) {
      const slot = day.exercises[exerciseIndex];
      if (!slot) continue;
      const replacement = spares[spareIndex];
      if (!replacement) break; // not enough spares on this day — leave as-is, re-validation still catches it
      spareIndex += 1;
      const fromId = String(slot.exerciseId ?? "");
      const order = slot.order ?? exerciseIndex + 1;
      day.exercises[exerciseIndex] = buildExercisePrescription(
        replacement,
        order,
        "Đã tự động thay bằng bài phù hợp nhóm cơ của buổi này.",
      );
      usedIds.add(replacement.id);
      repaired.push({ dayIndex, exerciseIndex, from: fromId, to: replacement.id });
    }
  }

  return repaired;
}

// (safeParseJsonCandidate được import từ utils)

function tokenize(value: unknown): string[] {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

function joinNames(values: unknown[]): string {
  return values
    .map((value) => String(value))
    .filter(Boolean)
    .join(" ");
}

function getEmptyDayIndexes(content: any): number[] {
  if (!content || !Array.isArray(content.weeklySchedule)) return [];
  const indexes: number[] = [];
  content.weeklySchedule.forEach((day: any, index: number) => {
    if (!Array.isArray(day?.exercises) || day.exercises.length === 0) {
      indexes.push(index);
    }
  });
  return indexes;
}

function repairScheduleLengthAndEmptyDays(
  content: any,
  goal: string,
  daysPerWeek: number,
  exercisesPerDay: number,
  allowedExercises: AllowedExercise[],
  perDayCatalogs: DayExerciseCatalog[],
  planId: string,
  jobId: string | undefined,
): {
  repaired: boolean;
  content: any;
  warnings: Array<Record<string, unknown>>;
} {
  if (
    !content ||
    typeof content !== "object" ||
    !Array.isArray(content.weeklySchedule)
  ) {
    return { repaired: false, content, warnings: [] };
  }

  const warnings: Array<Record<string, unknown>> = [];
  const schedule = content.weeklySchedule;
  const allowedIdSet = new Set(allowedExercises.map((exercise) => exercise.id));

  if (schedule.length > daysPerWeek) {
    content.weeklySchedule = schedule.slice(0, daysPerWeek);
    warnings.push({
      type: "deterministic_repair",
      planId,
      jobId,
      reason: "trimmed_extra_days",
    });
  }

  while (content.weeklySchedule.length < daysPerWeek) {
    const dayIndex = content.weeklySchedule.length;
    const dayCandidates =
      perDayCatalogs.find((catalog) => catalog.dayIndex === dayIndex)?.exercises ?? [];
    const selected = dayCandidates[0];
    if (!selected) break;

    content.weeklySchedule.push({
      day: `Day ${dayIndex + 1}`,
      goal: splitGoalForDay(goal, dayIndex, daysPerWeek),
      exercises: Array.from({ length: exercisesPerDay }, (_, exerciseIndex) => {
        const next =
          dayCandidates[exerciseIndex % dayCandidates.length] ?? selected;
        return buildExercisePrescription(
          next,
          exerciseIndex + 1,
          "Đã tự động chọn từ danh mục bài tập hợp lệ.",
        );
      }),
    });
    warnings.push({
      type: "deterministic_repair",
      planId,
      jobId,
      dayIndex,
      reason: "filled_missing_day",
      selectedExerciseId: selected.id,
      selectedExerciseName: selected.exerciseName,
    });
  }

  for (
    let dayIndex = 0;
    dayIndex < content.weeklySchedule.length;
    dayIndex += 1
  ) {
    const day = content.weeklySchedule[dayIndex];
    if (Array.isArray(day?.exercises) && day.exercises.length > 0) continue;

    const dayCandidates =
      perDayCatalogs.find((catalog) => catalog.dayIndex === dayIndex)?.exercises ?? [];
    const selected = chooseRepairExercise(day, goal, dayCandidates);
    if (!selected) continue;

    day.exercises = [
      {
        exerciseId: selected.id,
        order: 1,
        name: selected.exerciseName,
        sets: 3,
        reps: "8-12",
        restSeconds: 90,
        note: "Đã tự động chọn từ danh mục bài tập hợp lệ.",
      },
    ];
    warnings.push({
      type: "deterministic_repair",
      planId,
      jobId,
      dayIndex,
      reason: "filled_empty_day",
      selectedExerciseId: selected.id,
      selectedExerciseName: selected.exerciseName,
    });
  }

  for (
    let dayIndex = 0;
    dayIndex < content.weeklySchedule.length;
    dayIndex += 1
  ) {
    const day = content.weeklySchedule[dayIndex];
    if (!day || typeof day !== "object") continue;

    if (!Array.isArray(day.exercises)) {
      day.exercises = [];
    }

    if (day.exercises.length > exercisesPerDay) {
      day.exercises = day.exercises.slice(0, exercisesPerDay);
      warnings.push({
        type: "deterministic_repair",
        planId,
        jobId,
        dayIndex,
        reason: "trimmed_extra_exercises",
      });
    }

    const usedIds = new Set<string>();
    for (
      let exerciseIndex = 0;
      exerciseIndex < exercisesPerDay;
      exerciseIndex += 1
    ) {
      const current = day.exercises[exerciseIndex];
      const currentId = String(current?.exerciseId || "").trim();
      if (currentId && allowedIdSet.has(currentId) && !usedIds.has(currentId)) {
        usedIds.add(currentId);
        continue;
      }

      const dayCandidates =
        perDayCatalogs.find((catalog) => catalog.dayIndex === dayIndex)?.exercises ?? [];
      const preferred = chooseRepairExercise(day, goal, dayCandidates);
      const fallback = dayCandidates.find((exercise) => !usedIds.has(exercise.id));
      const selected =
        preferred && !usedIds.has(preferred.id) ? preferred : fallback;
      if (!selected) continue;

      usedIds.add(selected.id);
      day.exercises[exerciseIndex] = buildExercisePrescription(
        selected,
        exerciseIndex + 1,
        "Đã tự động chọn từ danh mục bài tập hợp lệ.",
      );
      warnings.push({
        type: "deterministic_repair",
        planId,
        jobId,
        dayIndex,
        exerciseIndex,
        reason: currentId
          ? "replaced_invalid_or_duplicate_exercise"
          : "filled_missing_exercise",
        selectedExerciseId: selected.id,
        selectedExerciseName: selected.exerciseName,
      });
    }
  }

  return { repaired: warnings.length > 0, content, warnings };
}

function repairExerciseCountAndDayGoals(
  content: any,
  goal: string,
  daysPerWeek: number,
  exercisesPerDay: number,
  perDayCatalogs: DayExerciseCatalog[],
  planId: string,
  jobId: string | undefined,
): {
  repaired: boolean;
  content: any;
  warnings: Array<Record<string, unknown>>;
} {
  if (
    !content ||
    typeof content !== "object" ||
    !Array.isArray(content.weeklySchedule)
  ) {
    return { repaired: false, content, warnings: [] };
  }

  const warnings: Array<Record<string, unknown>> = [];

  content.exercisesPerDay = exercisesPerDay;

  for (
    let dayIndex = 0;
    dayIndex < content.weeklySchedule.length;
    dayIndex += 1
  ) {
    const day = content.weeklySchedule[dayIndex];
    if (!day || typeof day !== "object") continue;

    if (isGenericDayGoal(day.goal ?? day.focus)) {
      day.goal = splitGoalForDay(goal, dayIndex, daysPerWeek);
      warnings.push({
        type: "deterministic_repair",
        planId,
        jobId,
        dayIndex,
        reason: "renamed_generic_day_goal",
        dayGoal: day.goal,
      });
    }

    if (!Array.isArray(day.exercises)) {
      day.exercises = [];
    }

    if (day.exercises.length > exercisesPerDay) {
      day.exercises = day.exercises.slice(0, exercisesPerDay);
      warnings.push({
        type: "deterministic_repair",
        planId,
        jobId,
        dayIndex,
        reason: "trimmed_extra_exercises",
        exercisesPerDay,
      });
    }

    const usedIds = new Set(
      day.exercises
        .map((exercise: any) => String(exercise?.exerciseId || "").trim())
        .filter(Boolean),
    );

    while (day.exercises.length < exercisesPerDay) {
      const dayCandidates =
        perDayCatalogs.find((catalog) => catalog.dayIndex === dayIndex)?.exercises ?? [];
      const preferred = chooseRepairExercise(day, goal, dayCandidates);
      const selected =
        (preferred && !usedIds.has(preferred.id) ? preferred : null) ??
        dayCandidates.find((exercise) => !usedIds.has(exercise.id));

      if (!selected) break;

      usedIds.add(selected.id);
      day.exercises.push(
        buildExercisePrescription(
          selected,
          day.exercises.length + 1,
          "Đã tự động bổ sung từ danh mục để đủ số bài mỗi buổi.",
        ),
      );
      warnings.push({
        type: "deterministic_repair",
        planId,
        jobId,
        dayIndex,
        reason: "filled_missing_exercise",
        selectedExerciseId: selected.id,
        selectedExerciseName: selected.exerciseName,
      });
    }
  }

  return { repaired: warnings.length > 0, content, warnings };
}

function scoreAllowedExerciseForDay(
  day: any,
  planGoal: string,
  exercise: AllowedExercise,
): number {
  const dayText = tokenize(
    [planGoal, day?.goal, day?.focus, day?.notes, day?.cardio]
      .filter(Boolean)
      .join(" "),
  );
  const exerciseText = tokenize([
    exercise.exerciseName,
    exercise.bodyPart,
    exercise.typeOfActivity,
    exercise.typeOfEquipment,
    joinNames(exercise.muscleGroupsActivated ?? []),
  ]);

  let score = 0;
  const cardioSignals = [
    "cardio",
    "fat",
    "loss",
    "weight",
    "endurance",
    "metcon",
  ];
  const strengthSignals = [
    "strength",
    "muscle",
    "gain",
    "mass",
    "hypertrophy",
    "push",
    "pull",
    "leg",
  ];

  for (const token of dayText) {
    if (exerciseText.includes(token)) score += 2;
  }

  if (
    exercise.typeOfActivity === "CARDIO" &&
    dayText.some((token) => cardioSignals.includes(token))
  )
    score += 4;
  if (
    exercise.typeOfActivity === "STRENGTH" &&
    dayText.some((token) => strengthSignals.includes(token))
  )
    score += 2;
  if (exercise.bodyPart === "FULL_BODY") score += 1;

  if (Array.isArray(exercise.muscleGroupsActivated)) {
    const muscleTokens = exercise.muscleGroupsActivated.flatMap((group) =>
      tokenize(group),
    );
    for (const token of dayText) {
      if (muscleTokens.includes(token)) score += 3;
    }
  }

  if (day?.cardio && exercise.typeOfActivity === "CARDIO") score += 4;

  return score;
}

function chooseRepairExercise(
  day: any,
  planGoal: string,
  allowedExercises: AllowedExercise[],
): AllowedExercise | null {
  let best: AllowedExercise | null = null;
  let bestScore = 0;

  for (const exercise of allowedExercises) {
    const score = scoreAllowedExerciseForDay(day, planGoal, exercise);
    if (score > bestScore) {
      best = exercise;
      bestScore = score;
    }
  }

  return bestScore > 0 ? best : null;
}

function appendPlanWarnings(
  content: any,
  warnings: Array<Record<string, unknown>>,
) {
  content._metadata = content._metadata || {};
  content._metadata.aiWarnings = Array.isArray(content._metadata.aiWarnings)
    ? content._metadata.aiWarnings.concat(warnings)
    : warnings;
}

function estimatePlanNumPredict(
  daysPerWeek: number,
  exercisesPerDay: number,
): number {
  const override = readPositiveIntEnv("AI_PLAN_NUM_PREDICT");
  if (override) return clampInt(override, 400, 4500);

  const exerciseObjects = daysPerWeek * exercisesPerDay;
  // Mỗi bài tập là một object đầy đủ (exerciseId, order, name, sets, reps, restSeconds, note): thực tế quan sát ~75-85 token mỗi bài trên qwen3, không phải ~30 như ước lượng trước.
  // Ước lượng thiếu đó từng âm thầm cắt cụt mọi plan trên ~7 object bài tập, buộc phải sửa catalog dự phòng và bỏ lựa chọn bài tập thật của LLM. num_ctx=8192 còn đủ dư (prompt thường
  // ~3500 token) cho ngân sách cao hơn.
  // Model hosted (Bedrock Nova / Claude) dài dòng hơn trên mỗi object bài tập: Nova Pro dùng 1969 token cho 3x5 = 15 bài, nên plan 4x5 cần > 2048 và bị cắt giữa chừng JSON ở cả hai lần thử
  // ("did not return any JSON", eval adj W07 2026-11-11). Đầu ra tính phí theo token thực sự sinh ra, nên trần rộng không tốn thêm với plan ngắn.
  if (process.env.LLM_PROVIDER === "bedrock" || process.env.LLM_PROVIDER === "anthropic") {
    return clampInt(600 + exerciseObjects * 140, 2048, 5000);
  }
  return clampInt(430 + exerciseObjects * 80, 650, 4500);
}

function estimatePlanRetryNumPredict(planNumPredict: number): number {
  const override = readPositiveIntEnv("AI_PLAN_RETRY_NUM_PREDICT");
  if (override) return clampInt(override, 300, 4000);

  // Lần retry dùng prompt ngắn hơn nhưng cùng schema bài tập giàu thông tin, nên cần ngân sách completion gần bằng lần chính.
  return Math.min(planNumPredict, 3500);
}

function estimatePlanTimeoutMs(
  daysPerWeek: number,
  exercisesPerDay: number,
): number {
  const override = readPositiveIntEnv("AI_PLAN_TIMEOUT_MS");
  if (override) return clampInt(override, 30000, 300000);

  const exerciseObjects = daysPerWeek * exercisesPerDay;
  return clampInt(45000 + exerciseObjects * 1500, 65000, 120000);
}

function estimatePlanRetryTimeoutMs(planTimeoutMs: number): number {
  const override = readPositiveIntEnv("AI_PLAN_RETRY_TIMEOUT_MS");
  if (override) return clampInt(override, 20000, 300000);

  return Math.min(planTimeoutMs, 60000);
}

function buildFastPlanPrompt(args: {
  goal: string;
  durationWeeks: number;
  daysPerWeek: number;
  exercisesPerDay: number;
  adjustmentContext?: string;
  trainingLocation: string;
  equipmentPreference: string;
  exercisesByDay: DayExerciseCatalog[];
  bodyCompText?: string;
  evidenceText?: string;
  /** Job chỉnh plan đưa ra nhiều lựa chọn hơn cho mỗi ngày. */
  catalogLimit?: number;
  /** Các luật cứng suy ra từ chữ chỉnh sửa của người dùng (workout-adjustment-constraints.ts). */
  adjustmentRules?: string[];
  /** Plan đang được chỉnh. */
  previousPlan?: Array<{ goal?: string; cardio?: string; exercises: Array<{ exerciseId?: string; name?: string; sets?: number; reps?: string }> }>;
}): string {
  const compactExerciseLine = (exercise: AllowedExerciseItem): string => {
    const equipment = (exercise.equipmentRequirements ?? [])
      .map((item) => {
        const key = item.slug || item.name || item.equipmentId;
        return key ? `${key}:${item.requirementType}` : "";
      })
      .filter(Boolean)
      .join(",");
    const muscles = (exercise.muscles ?? [])
      .filter((muscle) => muscle.role === "PRIMARY")
      .map((muscle) => muscle.code || muscle.nameEn || muscle.nameVi)
      .filter(Boolean)
      .slice(0, 3)
      .join(",");
    const contraindications = (exercise.contraindications ?? [])
      .filter(Boolean)
      .slice(0, 3)
      .join(",");

    return [
      `${exercise.id}|${exercise.exerciseName}`,
      `mv=${exercise.movementPattern ?? exercise.typeOfActivity ?? "GENERAL"}`,
      `mech=${exercise.mechanics ?? "UNK"}`,
      `eq=${equipment || exercise.typeOfEquipment || "ANY"}`,
      `mus=${muscles || (exercise.muscleGroupsActivated ?? []).slice(0, 3).join(",") || "general"}`,
      `log=${exercise.loggingMode ?? "UNK"}`,
      contraindications ? `contra=${contraindications}` : "",
    ]
      .filter(Boolean)
      .join("|");
  };

  const catalog = args.exercisesByDay
    .map((day) => {
      const ids = day.exercises
        .slice(0, args.catalogLimit ?? PLAN_EXERCISES_PER_DAY_CATALOG_LIMIT)
        .map((exercise) => compactExerciseLine(exercise))
        .join("\n");
      return `[Day ${day.dayIndex + 1}] ${day.dayGoal}\n${ids}`;
    })
    .join("\n\n");

  const sampleExercise = args.exercisesByDay[0]?.exercises?.[0];
  const sampleId = sampleExercise?.id ?? "allowed-exercise-id";
  const sampleName = sampleExercise?.exerciseName ?? "Exercise name";

  return [
    "You are a personal trainer. Return ONLY valid compact JSON.",
    `Goal: ${args.goal}`,
    `DurationWeeks: ${args.durationWeeks}`,
    `DaysPerWeek: ${args.daysPerWeek}`,
    `ExercisesPerDay: ${args.exercisesPerDay}`,
    `Location: ${args.trainingLocation}`,
    `Equipment: ${args.equipmentPreference}`,
    args.adjustmentContext
      ? `User context/request:\n${args.adjustmentContext}`
      : "",
    args.previousPlan?.length
      ? [
          "CURRENT PLAN being ADJUSTED. Apply ONLY the changes the user asked for; keep every other exercise, its day and its sets/reps when it is still listed in that day's catalog:",
          ...args.previousPlan.map((day, i) => `Day ${i + 1} (${day.goal ?? ""}): ${day.exercises.map((e) => `${e.exerciseId}|${e.name} ${e.sets ?? "?"}x${e.reps ?? "?"}`).join("; ")}${day.cardio ? ` | cardio: ${day.cardio}` : ""}`),
        ].join("\n")
      : "",
    args.adjustmentRules?.length ? `ADJUSTMENT RULES (mandatory):\n${args.adjustmentRules.join("\n")}` : "",
    args.bodyCompText
      ? `Body composition rule analysis:\n${args.bodyCompText}`
      : "",
    args.evidenceText ? `Allowed evidence only:\n${args.evidenceText}` : "",
    "Exercise catalog. For Day N, use ONLY ids under Day N. Never invent exerciseId.",
    catalog,
    "Rules:",
    "- Keep the JSON compact. No markdown, no commentary, no duplicate exercise details.",
    "- exercise source policy: use ONLY the fitness-service DB catalog below; do NOT use Qdrant/RAG exercise documents.",
    `- weeklySchedule length exactly ${args.daysPerWeek}.`,
    `- each day exactly ${args.exercisesPerDay} exercises.`,
    "- each exercise object must contain only: exerciseId, order, name, sets, reps, restSeconds, note.",
    "- The catalog is listed alphabetically — that is NOT a training order. Choose and order (field `order`) exercises by actual training sequence: compound/multi-joint lifts first (e.g. squat, deadlift, bench/overhead press, row, pull-up), isolation/accessory exercises last (e.g. curl, extension, raise, fly). Within similar exercises, put the higher-skill/heavier-load one earlier while the trainee is fresh.",
    "- notes must be short, max 12 Vietnamese words.",
    "- day goal, notes, cardio, progressionNotes, recoveryNotes, nutritionSummary must be Vietnamese.",
    "- do not diagnose disease; do not invent citations/source_url; server attaches evidence metadata.",
    "- keep exercise names exactly from catalog.",
    `Schema example: {"goal":"${args.goal}","durationWeeks":${args.durationWeeks},"daysPerWeek":${args.daysPerWeek},"exercisesPerDay":${args.exercisesPerDay},"weeklySchedule":[{"day":"Day 1","goal":"Ten nhom co","exercises":[{"exerciseId":"${sampleId}","order":1,"name":"${sampleName}","sets":3,"reps":"8-12","restSeconds":75,"note":"Ghi chu ngan"}],"cardio":"Khoi dong nhe neu can"}],"progressionNotes":["Ghi chu ngan"],"recoveryNotes":["Ghi chu ngan"],"nutritionSummary":"Tom tat ngan"}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

// Schema dữ liệu job
/** Hiện khi model không tạo được plan đã chỉnh; phiên bản plan trước không bị đụng tới (chỉnh sửa tạo phiên bản mới). */
export const ADJUSTMENT_FAILED_MESSAGE_VI =
  "AI chưa điều chỉnh được kế hoạch lần này. Kế hoạch cũ vẫn giữ nguyên — bạn bấm “Điều chỉnh” lại sau vài giây nhé.";

function buildDeterministicPlanFromCatalogs(args: {
  goal: string;
  durationWeeks: number;
  daysPerWeek: number;
  exercisesPerDay: number;
  exercisesByDay: DayExerciseCatalog[];
  planId: string;
  jobId: string | undefined;
  reason: string;
}): Record<string, unknown> {
  const weeklySchedule = Array.from(
    { length: args.daysPerWeek },
    (_, dayIndex) => {
      const catalog =
        args.exercisesByDay[dayIndex % Math.max(1, args.exercisesByDay.length)];
      const usedIds = new Set<string>();
      const selectedExercises: AllowedExercise[] = [];

      for (const exercise of catalog?.exercises ?? []) {
        if (!exercise?.id || usedIds.has(exercise.id)) continue;
        usedIds.add(exercise.id);
        selectedExercises.push(exercise);
        if (selectedExercises.length >= args.exercisesPerDay) break;
      }

      return {
        day: `Day ${dayIndex + 1}`,
        goal:
          catalog?.dayGoal ||
          splitGoalForDay(args.goal, dayIndex, args.daysPerWeek),
        exercises: selectedExercises.map((exercise, exerciseIndex) =>
          buildExercisePrescription(
            exercise,
            exerciseIndex + 1,
            "Đã tự động chọn từ danh mục bài tập hợp lệ.",
          ),
        ),
        cardio: "Khoi dong nhe 5-10 phut truoc buoi tap.",
      };
    },
  );

  const content: Record<string, unknown> = {
    goal: args.goal,
    durationWeeks: args.durationWeeks,
    daysPerWeek: args.daysPerWeek,
    exercisesPerDay: args.exercisesPerDay,
    weeklySchedule,
    progressionNotes: [
      "Tang dan muc ta hoac so lan lap khi hoan thanh du hiep voi ky thuat tot.",
      "Giu form chuan truoc khi tang cuong do.",
    ],
    recoveryNotes: [
      "Ngu 7-9 gio moi ngay va duy tri it nhat mot ngay phuc hoi moi tuan.",
      "Neu dau nhuc keo dai, hay giam khoi luong tap hoac nghi them.",
    ],
    nutritionSummary:
      "Uu tien du protein, kiem soat tong calo theo muc tieu va uong du nuoc.",
  };

  appendPlanWarnings(content, [
    {
      type: "deterministic_repair",
      planId: args.planId,
      jobId: args.jobId,
      reason: args.reason,
      source: "per_day_exercise_catalog",
    },
  ]);

  return content;
}

function isRecoverablePlanLlmTimeout(err: unknown): boolean {
  return err instanceof LlmError && /timed out|timeout/i.test(err.message);
}

const PlanJobDataSchema = z.object({
  planId: z.string().uuid(),
  userId: z.string().min(1),
  goal: z.string().min(1).max(200),
  durationWeeks: z.number().int().min(1).max(52),
  daysPerWeek: z.number().int().min(1).max(7),
  exercisesPerDay: z.number().int().min(1).max(10).default(4),
  /** Chỉnh sửa tại chỗ: phiên bản WorkoutPlan mà job này được xếp hàng theo (khoá lạc quan khi commit). */
  baseVersion: z.number().int().min(1).optional(),
  trainingLocation: z.enum(["HOME", "GYM"]).default("GYM").optional(),
  equipmentPreference: z
    .enum(["MACHINE_ONLY", "MIXED_GYM"])
    .default("MIXED_GYM")
    .optional(),
  /** Có khi job được xếp hàng qua endpoint adjust. */
  adjustmentContext: z.string().max(1000).optional(),
  /** Plan đang chỉnh (dạng gọn), để model sửa nó thay vì sinh plan mới không liên quan. */
  previousPlan: z.array(z.object({
    goal: z.string().max(80).optional(),
    cardio: z.string().max(120).optional(),
    exercises: z.array(z.object({ exerciseId: z.string().max(80).optional(), name: z.string().max(100).optional(), sets: z.number().optional(), reps: z.string().max(20).optional() })).max(10),
  })).max(7).optional(),
  /** A named swap resolved by plan.controller ("đổi X thành Y"): X = exact names in the previous plan, Y = a real catalog row. */
  swap: z.object({
    fromNames: z.array(z.string().max(120)).min(1).max(5),
    toExerciseId: z.string().max(80).optional(),
    toName: z.string().max(120).optional(),
  }).optional(),
});
type PlanJobData = z.infer<typeof PlanJobDataSchema>;

/**
 * Bộ xử lý job "ai-tasks" thật sự, tách thành hàm độc lập được export (thay vì mũi tên inline đưa vào `new Worker(...)`) để gọi được theo hai cách mà hành vi không khác:
 *   1. Worker BullMQ trong `./ai.worker.runtime.ts` (nền Redis, dùng cho deployment container/local và EC2 đơn của docker-compose.prod.yml). Cố ý KHÔNG nằm trong file này: xem comment đầu
 *      file đó (lỗi AWS DEV 2026-09-30: import module nào, tĩnh hay động, cũng chạy code top-level của nó, nên một `new Worker(...)` ở đây sẽ mở kết nối Redis từ Lambda AI ngay lần đầu
 *      worker-lambda.ts import động module này, dù QUEUE_PROVIDER=sqs không bao giờ dùng BullMQ).
 *   2. Handler Lambda do SQS kích hoạt của worker-lambda.ts (triển khai AWS, xem audit triển khai AWS mục 7). Hàm này chỉ đọc `.name`, `.data`, `.id`, `.attemptsMade` của `job` (đã kiểm
 *      bằng grep trước khi tách), nên object thường có dạng Job BullMQ do worker-lambda.ts dựng cho mỗi record SQS là thay thế an toàn; không có gì ở đây gọi method riêng của Job BullMQ
 *      (updateProgress/log/moveToFailed/...).
 */
/** Điểm vào: nhận (claim) operation sinh bền vững (chống giao trùng / lần thử cũ) trước khi chạy model. */
export async function processAiTaskJob(job: Job): Promise<void> {
  return withGenerationOperation(job, () => processAiTaskJobInner(job));
}

async function processAiTaskJobInner(job: Job): Promise<void> {
    if (job.name === "generate-nutrition-plan") {
      const { processNutritionPlanJob } =
        await import("../services/nutrition.processor");
      return processNutritionPlanJob(job);
    }

    // 1. Kiểm dữ liệu job
    const dataResult = PlanJobDataSchema.safeParse(job.data);
    if (!dataResult.success) {
      const reason = `Invalid job data: ${dataResult.error.errors.map((e) => e.message).join("; ")}`;
      logger.error({ jobId: job.id, data: job.data }, reason);
      // KHÔNG cập nhật DB: không có planId để cập nhật.
      throw new Error(reason);
    }
    const {
      planId,
      userId,
      goal,
      durationWeeks,
      daysPerWeek,
      exercisesPerDay,
      adjustmentContext,
      previousPlan,
      swap,
      trainingLocation: requestedTrainingLocation = "GYM",
      equipmentPreference = "MIXED_GYM",
      baseVersion,
    } = dataResult.data as PlanJobData;
    const planJobStartedAt = Date.now();
    // Chỉnh sửa là REVISION TẠI CHỖ của plan hiện có (kind PLAN_ADJUSTMENT): dòng plan không bao giờ bị đánh dấu QUEUED/PROCESSING/FAILED và chỉ được ghi đúng một lần, ở cuối, bởi commitPlanRevision
    // (nguyên tử, có kiểm version, idempotent). Mọi job khác giữ nguyên vòng đời dòng plan cũ.
    const isRevision = (job.data as any)?.kind === "PLAN_ADJUSTMENT" && baseVersion !== undefined;
    const revisionOperationId: string | null = isRevision ? String((job.data as any)?.operationId ?? "") || null : null;
    const lease = leaseStorage.getStore();
    const REVISION_MOVED_MESSAGE = "Kế hoạch đã được cập nhật trong lúc AI đang điều chỉnh nên bản điều chỉnh này không được áp dụng. Kế hoạch hiện tại vẫn giữ nguyên — hãy thử lại trên bản mới nhất.";
    const sink = {
      status: (id: string, st: PlanStatus) => (isRevision ? Promise.resolve() : conversationRepository.updatePlanStatus(id, st)),
      fail: async (id: string, reason: string): Promise<unknown> => {
        if (!isRevision) return conversationRepository.updatePlanFailed(id, reason);
        if (lease) lease.failReason = reason; // recorded on the OPERATION (the revision job); the plan row is untouched
        return undefined;
      },
      complete: async (id: string, content: any): Promise<unknown> => {
        if (!isRevision) return conversationRepository.updatePlanCompletion(id, content);
        const outcome = await conversationRepository.commitPlanRevision({
          planId: id, userId, operationId: revisionOperationId, expectedVersion: baseVersion!, content,
          daysPerWeek: Array.isArray(content?.weeklySchedule) ? content.weeklySchedule.length : daysPerWeek, adjustments: adjustmentContext ?? null,
        });
        if (outcome.kind === "applied" || outcome.kind === "already_applied") return outcome;
        if (lease) lease.failReason = outcome.kind === "version_conflict" ? REVISION_MOVED_MESSAGE
          : outcome.kind === "plan_published" ? "Kế hoạch này vừa được đăng lên chợ nên không thể điều chỉnh tại chỗ. Không có gì được thay đổi."
          : "Kế hoạch không còn khả dụng để điều chỉnh (đã bị ẩn hoặc xoá). Không có gì được thay đổi.";
        return false;
      },
    };
    // Ràng buộc chỉnh sửa phân tích từ chữ của người dùng: chúng quyết định model được chọn bài nào trong catalog.
    const adjust = adjustmentContext?.trim() ? parseWorkoutAdjustment(adjustmentContext) : null;
    if (adjust && swap) {
      // Một yêu cầu đổi có đích danh loại bỏ ĐÚNG X. Loại theo từ khoá từ cùng câu ("bench press", "squat") sẽ loại luôn đích Y ("Dumbbell Bench Press", "Goblet Squat") và mọi bài tương tự mà người dùng muốn giữ.
      const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      adjust.excludeNamePatterns = swap.fromNames.map((name) => new RegExp(`^${escape(name)}$`, "i"));
      adjust.excludeLabels = [...swap.fromNames];
    }
    const trainingLocation = adjust ? fetchLocationFor(adjust, requestedTrainingLocation) : requestedTrainingLocation;
    // "Điều chỉnh" (POST /plans/adjust) is the only producer of adjustmentContext. For such a job the catalog fallback below would
    // complete a plan that ignores the user's request and present it as the adjusted plan, so an adjustment must be made by the
    // model or fail honestly (retry / "thử lại") — audit 2026-11-11.
    const isAdjustmentJob = Boolean(adjustmentContext?.trim());

    logger.info(
      { jobId: job.id, planId, userId },
      "Plan generation job started",
    );

    // 2. Đánh dấu plan là PROCESSING
    await sink.status(
      planId,
      PlanStatus.PROCESSING,
    );

    // Chỉ với revision: nạp plan đang sửa và từ chối TRƯỚC khi tốn một lần gọi model nếu nó đã đổi sang phiên bản khác.
    const baseRow: any = isRevision ? await conversationRepository.findPlanById(planId) : null;
    if (isRevision && (!baseRow || baseRow.userId !== userId || baseRow.archivedAt || baseRow.status !== PlanStatus.COMPLETED || baseRow.version !== baseVersion)) {
      await sink.fail(planId, baseRow && baseRow.version !== baseVersion ? REVISION_MOVED_MESSAGE : "Kế hoạch không còn khả dụng để điều chỉnh. Không có gì được thay đổi.");
      return;
    }

    // 3. Lấy danh sách bài tập hợp lệ từ fitness-service (API nội bộ: Lambda invoke trực tiếp khi có FITNESS_LAMBDA_NAME, không thì HTTP). Xác thực bằng INTERNAL_SERVICE_SECRET
    // (header x-internal-token) kèm x-user-id của chủ job; timeout 10 s; lỗi thì plan được đánh dấu thất bại.
    const internalSecret = process.env.INTERNAL_SERVICE_SECRET;

    let allowedExercises: AllowedExercise[] = [];
    try {
      const resp = await requestService({
        service: "fitness",
        method: "GET",
        path: "/internal/exercises/for-ai-plans",
        params: {
          goal,
          trainingLocation,
          equipmentPreference,
          limit: adjust ? PLAN_EXERCISE_FETCH_LIMIT * 2 : PLAN_EXERCISE_FETCH_LIMIT,
        },
        timeoutMs: 10000,
        headers: {
          "x-internal-token": internalSecret ?? "",
          "x-user-id": userId,
        },
      });
      if (resp?.data?.success && Array.isArray(resp.data.data?.exercises)) {
        allowedExercises = resp.data.data.exercises.map((e: any) => ({
          id: e.id,
          exerciseName: e.exerciseName,
          bodyPart: e.bodyPart,
          typeOfActivity: e.typeOfActivity,
          typeOfEquipment: e.typeOfEquipment,
          muscleGroupsActivated: e.muscleGroupsActivated,
          movementPattern: e.movementPattern,
          mechanics: e.mechanics,
          difficultyLevel: e.difficultyLevel,
          loggingMode: e.loggingMode,
          contraindications: e.contraindications,
          equipmentRequirements: e.equipmentRequirements,
          muscles: e.muscles,
        }));
      }
    } catch (err) {
      logger.error(
        { err, planId, userId },
        "Failed to fetch allowed exercises from fitness-service",
      );
      await sink.fail(
        planId,
        "Failed to load exercise catalog from fitness-service",
      );
      return;
    }

    if (adjust) {
      // Mẫu catalog có giới hạn và được bốc lại mỗi lần gọi, nên bài của plan trước (và đích của yêu cầu đổi) thường vắng trong đó: khi đó model không thể giữ cái người dùng không yêu cầu đổi
      // (eval swap 2026-11-11: giữ được 0-4 trên 14). Thêm chúng lại từ catalog có thẩm quyền theo id.
      const wanted = [...new Set([...(previousPlan ?? []).flatMap((day) => day.exercises.map((e) => e.exerciseId ?? "")), swap?.toExerciseId ?? ""])]
        .filter((id) => id && !allowedExercises.some((exercise) => exercise.id === id));
      if (wanted.length) {
        try {
          const resp = await requestService({
            service: "fitness", method: "POST", path: "/internal/exercises/muscle-profiles",
            body: { exerciseIds: wanted.slice(0, 200) }, timeoutMs: 8000,
            headers: { "x-internal-token": internalSecret ?? "", "x-user-id": userId },
          });
          const rows: any[] = resp?.data?.data?.exercises ?? [];
          for (const row of rows) {
            allowedExercises.push({ id: row.id, exerciseName: row.name, bodyPart: row.bodyPart, muscleGroupsActivated: row.muscleGroups ?? [] } as AllowedExercise);
          }
          logger.info({ planId, requested: wanted.length, added: rows.length }, "Previous-plan / swap-target exercises added to the adjustment pool");
        } catch (err) {
          logger.warn({ err, planId }, "Could not load previous-plan exercises; adjustment continues with the sampled pool");
        }
      }
      const before = allowedExercises.length;
      allowedExercises = allowedExercises.filter((exercise) => !exerciseViolates(exercise, adjust));
      logger.info({ planId, before, after: allowedExercises.length, excluded: adjust.excludeLabels, equipmentOnly: adjust.equipmentOnly ?? null }, "Adjustment constraints applied to the exercise pool");
      if (allowedExercises.length < Math.max(3, exercisesPerDay)) {
        await sink.fail(planId, "Thư viện bài tập không còn đủ bài phù hợp với yêu cầu điều chỉnh này. Kế hoạch cũ vẫn giữ nguyên — bạn thử nới bớt yêu cầu nhé.");
        return;
      }
    }

    if (!allowedExercises || allowedExercises.length === 0) {
      const reason =
        "No allowed exercises available for the requested goal/filters";
      logger.error({ planId, userId, goal }, reason);
      await sink.fail(planId, reason);
      return;
    }

    // Khai báo sớm thế này (không phải ngay trước khối retry kiểm id phía sau) vì completePlan/enforceFinalPlanEquipmentInvariant đóng (closure) trên nó và có thể được gọi từ đường khôi phục timeout LLM,
    // chạy trước khối phía sau: một `const` khai báo sau lần gọi đầu sẽ ném lỗi (temporal dead zone) ở đường đó.
    const allowedIds = new Set(allowedExercises.map((e) => e.id));

    // 3b. Lấy ngữ cảnh cá nhân (InBody, lịch sử tập, dinh dưỡng). Không quan trọng: lỗi bị nuốt, plan vẫn được sinh.
    let userContextText = "";
    let coachContextText = "";
    let workerContext: WorkerUserContext | null = null;
    let coachContext: CoachContext | null = null;
    try {
      const { fetchWorkerUserContext, formatWorkerContextForPrompt } =
        await import("./worker-user-context");
      const ctx = await fetchWorkerUserContext(userId);
      workerContext = ctx;
      userContextText = formatWorkerContextForPrompt(ctx);
      coachContext = buildCoachContext({
        userId,
        profile: ctx.profile as any,
        latestInBody: ctx.latestInBody as any,
        inBodyHistory: ctx.inBodyHistory as any,
        workoutHistory: ctx.recentWorkouts as any,
        nutritionHistory: ctx.recentNutritionDays as any,
        requestedDaysPerWeek: daysPerWeek,
        timeframeWeeks: durationWeeks,
        goal,
      });
      coachContextText = JSON.stringify(
        sanitizeCoachContextForPrompt(coachContext),
      );
      if (userContextText) {
        logger.info(
          {
            planId,
            hasInBody: !!ctx.latestInBody,
            workoutDays: ctx.recentWorkouts.length,
          },
          "Fetched personal user context for plan generation",
        );
      }
    } catch (err) {
      logger.warn(
        { err, planId },
        "Could not fetch personal user context - plan will use goal/params only",
      );
    }

    // 3c. An toàn theo trình độ: không bao giờ đưa các bài nâng nguy cơ cao, và không đưa biến thể kỹ thuật/bùng nổ/powerlifting cho người mới hoặc từ 50 tuổi.
    {
      const trainee = (workerContext?.profile ?? null) as { experienceLevel?: string; age?: number } | null;
      const unsafe = allowedExercises.filter((exercise) => exerciseUnsafeForTrainee(exercise, trainee));
      const remaining = allowedExercises.length - unsafe.length;
      if (unsafe.length && remaining >= Math.max(daysPerWeek * exercisesPerDay, 12)) {
        allowedExercises = allowedExercises.filter((exercise) => !exerciseUnsafeForTrainee(exercise, trainee));
        for (const exercise of unsafe) allowedIds.delete(exercise.id);
        logger.info({ planId, removed: unsafe.length, experienceLevel: trainee?.experienceLevel ?? null, age: trainee?.age ?? null }, "Level-unsafe exercises removed from the candidate pool");
      } else if (unsafe.length) {
        logger.warn({ planId, unsafe: unsafe.length, remaining }, "Level-unsafe filter skipped: pool would be too small");
      }
    }

    // 4. Dựng catalog bài tập theo từng ngày và prompt
    const perDayCatalogs = buildPerDayCatalogs(
      goal,
      daysPerWeek,
      allowedExercises,
      trainingLocation,
      equipmentPreference,
      exercisesPerDay,
    );
    if (adjust) {
      // Chỉnh sửa cần lựa chọn thật: đưa ra các bài còn được phép của ngày trước (để phần không đổi được giữ) và ứng viên cho mọi trọng tâm được yêu cầu, thêm vào danh sách xếp hạng thường.
      const byId = new Map(allowedExercises.map((exercise) => [exercise.id, exercise]));
      for (const day of perDayCatalogs) {
        const extra: AllowedExercise[] = [];
        const swapTarget = swap?.toExerciseId ? byId.get(swap.toExerciseId) : undefined;
        if (swapTarget && (previousPlan?.[day.dayIndex]?.exercises ?? []).some((e) => swap!.fromNames.includes(e.name ?? ""))) extra.push(swapTarget);
        for (const prev of previousPlan?.[day.dayIndex]?.exercises ?? []) {
          const kept = prev.exerciseId ? byId.get(prev.exerciseId) : undefined;
          if (kept) extra.push(kept);
        }
        for (const focus of adjust.addFocus) {
          const group = FOCUS_GROUP[focus];
          const hits = allowedExercises.filter((exercise) =>
            exerciseMatchesMuscleGroup(exercise, group) ||
            (focus === "GLUTES_HAMSTRINGS" && GLUTE_HAM_PRIORITY.test(exercise.exerciseName ?? "")));
          if (focus === "GLUTES_HAMSTRINGS") hits.sort((a, b) => Number(GLUTE_HAM_PRIORITY.test(b.exerciseName ?? "")) - Number(GLUTE_HAM_PRIORITY.test(a.exerciseName ?? "")));
          extra.push(...hits.slice(0, 4));
        }
        if (adjust.fullBodyDays.includes(day.dayIndex)) {
          for (const group of ["LEGS", "GLUTES", "CHEST", "BACK"]) {
            extra.push(...allowedExercises.filter((exercise) => exerciseMatchesMuscleGroup(exercise, group)).slice(0, 2));
          }
        }
        const seen = new Set<string>();
        day.exercises = [...extra, ...day.exercises].filter((exercise) => (seen.has(exercise.id) ? false : (seen.add(exercise.id), true)));
        // Pool hẹp (ví dụ chỉ có tạ đơn) có thể khiến một ngày không còn ứng viên dự phòng, nên bài trùng do model viết không sửa được và cả lần chỉnh sửa thất bại (eval W03). Bù cho ngày từ pool đã lọc sẵn.
        for (const exercise of allowedExercises) {
          if (day.exercises.length >= exercisesPerDay + 4) break;
          if (!seen.has(exercise.id)) { seen.add(exercise.id); day.exercises.push(exercise); }
        }
      }
    }
    logger.info(
      {
        planId,
        daysPerWeek,
        catalogs: perDayCatalogs.map((c) => ({
          day: c.dayGoal,
          groups: c.focusMuscleGroups,
          count: c.exercises.length,
        })),
      },
      "Per-day exercise catalogs built",
    );

    // Danh sách phẳng dùng cho các helper sửa/kiểm tra
    const promptExercises = allowedExercises.slice(
      0,
      PLAN_EXERCISE_PROMPT_LIMIT,
    );
    const planNumPredict = estimatePlanNumPredict(daysPerWeek, exercisesPerDay);
    const planRetryNumPredict = estimatePlanRetryNumPredict(planNumPredict);
    const planTimeoutMs = estimatePlanTimeoutMs(daysPerWeek, exercisesPerDay);
    const planRetryTimeoutMs = estimatePlanRetryTimeoutMs(planTimeoutMs);
    // Thêm ngữ cảnh cá nhân vào adjustmentContext để prompt builder đưa vào
    const enrichedAdjustmentContext =
      [
        adjustmentContext,
        userContextText ? `[Thong tin ca nhan hoa]\n${userContextText}` : "",
        coachContextText
          ? `[CoachContext JSON - sanitized]\n${coachContextText}`
          : "",
      ]
        .filter(Boolean)
        .join("\n\n") || undefined;
    const evidenceProfile = buildEvidenceProfile(workerContext, goal);
    const bodyCompAnalysis = analyzeBodyComposition(evidenceProfile);
    const bodyCompText = formatBodyCompAnalysis(bodyCompAnalysis);
    const evidenceDocs =
      process.env.DISABLE_AI_PLAN_EVIDENCE === "true"
        ? []
        : await retriever
            .retrieveEvidence(bodyCompAnalysis.evidenceQueries)
            .catch((err) => {
              logger.warn(
                { err, planId },
                "Plan evidence retrieval failed; continuing without evidence docs",
              );
              return [];
            });
    const evidenceBundle: PlanEvidenceBundle = buildPlanEvidenceBundle(
      bodyCompAnalysis,
      evidenceDocs,
    );
    const evidenceText = formatEvidenceForPlanPrompt(evidenceDocs);

    if (process.env.DEBUG_AI_PLAN === "true") {
      logger.info(
        {
          planId,
          goal,
          daysPerWeek,
          exercisesPerDay,
          planNumPredict,
          planRetryNumPredict,
          planTimeoutMs,
          planRetryTimeoutMs,
          hasUserContext: Boolean(userContextText),
          exerciseCatalogSource: "fitness-service-db",
          qdrantExerciseRetrieval: false,
          bodyCompAdjustments: evidenceBundle.adjustment_reason.map(
            (item) => item.metric,
          ),
          evidenceUsed: evidenceBundle.evidence_used.map((item) => ({
            title: item.title,
            source_type: item.source_type,
            source_url: item.source_url,
          })),
          safetyNotesCount: evidenceBundle.safety_notes.length,
        },
        "AI plan prompt context summary",
      );
    }

    const promptArgs: Parameters<typeof buildFastPlanPrompt>[0] = {
      goal,
      durationWeeks,
      daysPerWeek,
      exercisesPerDay,
      adjustmentContext: enrichedAdjustmentContext,
      trainingLocation,
      equipmentPreference,
      exercisesByDay: perDayCatalogs,
      bodyCompText: bodyCompText || undefined,
      evidenceText,
      catalogLimit: adjust ? PLAN_EXERCISES_PER_DAY_CATALOG_LIMIT + 6 : undefined,
      adjustmentRules: adjust
        ? [
            ...(swap
              ? [`- EXACT SWAP: replace ${swap.fromNames.join(" / ")} ${swap.toName ? `with ${swap.toName} (exerciseId ${swap.toExerciseId}) on the SAME day and position` : "with ONE suitable exercise for the same muscle group from that day's catalog"}. Every other exercise, its day, sets and reps must stay EXACTLY as in CURRENT PLAN.`]
              : []),
            ...adjustmentPromptLines(adjust).filter((line) => !swap || !line.startsWith("- The user asked to REMOVE")),
          ]
        : undefined,
      previousPlan: adjust ? previousPlan : undefined,
    };
    const prompt = buildFastPlanPrompt(promptArgs);
    const generationRepairReasons: string[] = [];
    const appendTrackedPlanWarnings = (
      content: any,
      warnings: Array<Record<string, unknown>>,
    ) => {
      generationRepairReasons.push(
        ...warnings.map((warning) => String(warning.reason ?? warning.type ?? "repair")),
      );
      appendPlanWarnings(content, warnings);
    };

    logger.info(
      {
        jobId: job.id,
        planId,
        promptChars: prompt.length,
        allowedExerciseCount: allowedExercises.length,
        daysPerWeek,
        exercisesPerDay,
        planNumPredict,
        planTimeoutMs,
      },
      "Plan generation prompt prepared",
    );

    const completePlan = async (
      content: any,
      logMessage: string,
      extraLog: Record<string, unknown> = {},
    ): Promise<boolean> => {
      if (Array.isArray(content?._metadata?.aiWarnings)) {
        for (const warning of content._metadata.aiWarnings) {
          const reason = String(warning?.reason ?? warning?.type ?? "repair");
          if (!generationRepairReasons.includes(reason)) generationRepairReasons.push(reason);
        }
      }
      // "Day N" chỉ là vị trí trong weeklySchedule; model gán nhãn ngày sai thứ tự ("Day 3" đầu tiên) không được làm hỏng một plan vốn hợp lệ (eval adjust W19, 2026-11-11). Gán nhãn lại theo vị trí trước khi kiểm bất biến.
      if (Array.isArray(content?.weeklySchedule)) {
        content.weeklySchedule.forEach((day: any, index: number) => {
          if (day && typeof day === "object") day.day = `Day ${index + 1}`;
        });
        // Descriptive Vietnamese is not trusted from the model (real Nova Pro returned "Tế cố ngữể, vai, tay sau" for "Tập cơ ngực, vai, tay sau", and the
        // stored labels were fed back into the next prompt): closed-vocabulary day labels, previous notes kept, neutral note for new exercises.
        const textGuard = guardPlanVietnameseText({
          content,
          previous: isRevision && baseRow ? baseRow.plan : null,
          cardioRequested: Boolean(adjust?.cardioEachDay),
          fallbackDayLabels: Array.from({ length: content.weeklySchedule.length }, (_, i) => perDayCatalogs.find((c) => c.dayIndex === i)?.dayGoal ?? "Toàn thân"),
        });
        if (textGuard.daysRelabelled || textGuard.notesReplaced || textGuard.boilerplateFixed || textGuard.invalidReplaced) logger.info({ jobId: job.id, planId, ...textGuard }, "Vietnamese text guard adjusted model text");
      }
      let semanticResult = validateWorkoutPlanInvariants({
        content,
        daysPerWeek,
        exercisesPerDay,
        allowedExercises,
        perDayCatalogs,
      });
      if (!semanticResult.ok) {
        const onlyDayCandidateIssues = semanticResult.violations.every(
          (violation) =>
            violation.code === "exercise_outside_day_candidates" ||
            violation.code === "duplicate_exercise",
        );
        if (onlyDayCandidateIssues) {
          const repairs = repairDayCandidateExercises(content, semanticResult.violations, perDayCatalogs);
          if (repairs.length > 0) {
            appendTrackedPlanWarnings(content, [
              { type: "day_candidate_repair", reason: "day_candidate_repair", repairs },
            ]);
            semanticResult = validateWorkoutPlanInvariants({
              content,
              daysPerWeek,
              exercisesPerDay,
              allowedExercises,
              perDayCatalogs,
            });
          }
        }
      }
      const equipmentViolations = await enforceFinalPlanEquipmentInvariant(content);
      const failedConstraints = [
        ...(semanticResult.ok
          ? []
          : semanticResult.violations.map((violation) => violation.code)),
        ...equipmentViolations,
      ];

      content._metadata = content._metadata || {};
      content._metadata.generationTelemetry = {
        // Id model thật sự được gửi (BEDROCK_CHAT_MODEL trên Bedrock), không phải thẻ Ollama cứng vốn sai cho mọi provider khác.
        modelVersion: LLM_MODEL,
        promptVersion: "workout-plan-v2-deterministic-candidates",
        generationAttempt: Number(job.attemptsMade ?? 0) + 1,
        repairCount: generationRepairReasons.length,
        repairReasons: generationRepairReasons,
        schemaPass: parsePlanContent(JSON.stringify(content)).ok,
        semanticPass: semanticResult.ok,
        constraintPass: failedConstraints.length === 0,
        failedConstraintNames: [...new Set(failedConstraints)],
        candidateCount: allowedExercises.length,
        ...(process.env.DEBUG_AI_PLAN === "true"
          ? {
              candidateExerciseIds: Array.from(allowedIds),
              promptCandidateExerciseIds: Array.from(
                new Set(
                  perDayCatalogs.flatMap((catalog) =>
                    catalog.exercises.map((exercise) => exercise.id),
                  ),
                ),
              ),
            }
          : {}),
        fallbackUsed: Boolean((extraLog as any).recoveredFrom),
        generationDurationMs: Date.now() - planJobStartedAt,
      };

      if (!semanticResult.ok || equipmentViolations.length > 0) {
        const reason = `Final workout plan invariant failed: ${[
          ...new Set(failedConstraints),
        ].join(", ")}`;
        await sink.fail(planId, reason);
        logger.error(
          {
            jobId: job.id,
            planId,
            userId,
            semanticViolations: semanticResult.ok ? [] : semanticResult.violations,
            equipmentViolations,
          },
          "Plan generation failed closed before persistence",
        );
        return false;
      }

      attachEvidenceToPlanContent(content, evidenceBundle);
      const committed = await sink.complete(planId, content);
      if (committed === false) return false; // revision not applied (plan moved/removed): reason recorded, nothing written
      logger.info(
        {
          jobId: job.id,
          planId,
          userId,
          totalDurationMs: Date.now() - planJobStartedAt,
          ...extraLog,
        },
        logMessage,
      );
      return true;
    };

    // Hardening §7/§8: lưới an toàn thiết bị CUỐI CÙNG và có thẩm quyền. Mọi thứ phía trước (pool ứng viên đã lọc thiết bị, mọi đường sửa) vốn đã phải đảm bảo điều này, nhưng pool đó tự nó là mẫu
    // có giới hạn (tối đa PLAN_EXERCISE_FETCH_LIMIT bài mỗi job): đây là kiểm tra duy nhất làm trên tập exerciseId thật nhỏ, chính xác của plan mà không lấy mẫu, gọi ở bước cuối cùng trước khi LƯU BẤT KỲ nội dung
    // plan nào. Không bao giờ bịa thiết bị hay chấp nhận vi phạm lặng lẽ: một lần sửa lấy chỉ từ `allowedExercises` (vốn an toàn thiết bị theo cách dựng), rồi ghi log lớn nếu vẫn còn slot không giải quyết được.
    async function enforceFinalPlanEquipmentInvariant(content: any): Promise<string[]> {
      if (!Array.isArray(content?.weeklySchedule)) {
        return ["equipment_validator_missing_schedule"];
      }
      try {
        const resp = await requestService({
          service: "fitness",
          method: "POST",
          path: "/internal/exercises/validate-plan-equipment",
          body: { weeklySchedule: content.weeklySchedule },
          timeoutMs: 8000,
          headers: { "x-internal-token": internalSecret ?? "", "x-user-id": userId },
        });
        const result = resp?.data?.data as
          | { valid: boolean; violations: Array<{ exerciseId: string; dayIndex: number; exerciseName: string; required: string[] }>; skippedNoUserEquipment: boolean }
          | undefined;
        if (!result) return ["equipment_validator_invalid_response"];
        if (result.valid || result.violations.length === 0) return [];

        logger.warn(
          { jobId: job.id, planId, userId, violations: result.violations },
          "Final-plan equipment invariant violated — repairing before persistence",
        );

        for (const v of result.violations) {
          const day = content.weeklySchedule[v.dayIndex];
          if (!day || !Array.isArray(day.exercises)) continue;
          const usedIds = new Set(
            day.exercises.map((e: any) => String(e?.exerciseId || "")).filter((id: string) => allowedIds.has(id)),
          );
          const dayCandidates = perDayCatalogs.find(
            (catalog) => catalog.dayIndex === v.dayIndex,
          )?.exercises ?? [];
          const replacement = dayCandidates.find(
            (candidate) => !usedIds.has(candidate.id),
          );
          if (!replacement) continue; // no safe candidate exists at all — leave as-is, logged below
          const idx = day.exercises.findIndex((e: any) => e?.exerciseId === v.exerciseId);
          if (idx === -1) continue;
          day.exercises[idx] = buildExercisePrescription(
            replacement,
            idx + 1,
            "Đã tự động thay bài vì thiết bị của bạn không phù hợp.",
          );
          generationRepairReasons.push("replaced_equipment_incompatible_exercise");
        }

        const reValidateResp = await requestService({
          service: "fitness",
          method: "POST",
          path: "/internal/exercises/validate-plan-equipment",
          body: { weeklySchedule: content.weeklySchedule },
          timeoutMs: 8000,
          headers: { "x-internal-token": internalSecret ?? "", "x-user-id": userId },
        });
        const reValidated = reValidateResp?.data?.data as { valid: boolean; violations: unknown[] } | undefined;
        if (!reValidated) return ["equipment_validator_invalid_response"];
        if (!reValidated.valid) {
          // Sửa không giải quyết hết (ví dụ chính allowedExercises quá thưa cho thiết bị của người dùng). Không bao giờ bịa thiết bị hay lặng lẽ giao một bài không thể thực hiện: ghi log lớn cho người vận hành;
          // plan vẫn được lưu với kết quả sửa đạt được (tốt hơn việc làm hỏng cả plan vì một slot), nhưng nay có thể chẩn đoán qua log.
          logger.error(
            { jobId: job.id, planId, userId, remainingViolations: reValidated.violations },
            "Final-plan equipment invariant still violated after constrained repair",
          );
          return ["equipment_constraint_violation"];
        } else {
          logger.info({ jobId: job.id, planId, userId }, "Final-plan equipment invariant repair succeeded");
          return [];
        }
      } catch (err) {
        logger.error(
          { err: (err as Error).message, jobId: job.id, planId },
          "Final-plan equipment invariant check failed to run",
        );
        return ["equipment_validator_unavailable"];
      }
    }

    // Revision tại chỗ: đường DELTA. Thay đổi chỉ về số lượng (tăng/giảm số bài mỗi buổi) giữ nguyên mọi bài hiện có và chỉ nhờ model sinh phần BÀI MỚI, chia theo ngày theo giới hạn đầu ra thật của provider.
    // Việc gộp và số lượng cuối cùng là xác định; không lưu gì trừ khi mọi chunk và lượt kiểm cuối đều qua, và mục tiêu không bao giờ bị hạ để vừa giới hạn.
    if (isRevision && adjust && baseRow) {
      const baseContent: any = baseRow.plan ?? {};
      // Nhãn ngày đã lưu bị hỏng không được vào prompt của model (nó sẽ sao chép và làm tệ thêm): nhãn được làm an toàn cho prompt trước.
      const prevDays: PlanDay[] = (Array.isArray(baseContent.weeklySchedule) ? baseContent.weeklySchedule : []).map((d: PlanDay, i: number) => ({ ...d, goal: promptSafeDayLabel(d.goal, perDayCatalogs.find((c) => c.dayIndex === i)?.dayGoal ?? "") }));
      const countOnly = !swap && adjust.excludeNamePatterns.length === 0 && !adjust.equipmentOnly && adjust.fullBodyDays.length === 0
        && !adjust.lighterVolume && !adjust.strengthFocus && !adjust.cardioEachDay && prevDays.length === daysPerWeek && prevDays.length > 0;
      if (countOnly) {
        const cfg = tokenBudgetConfig();
        const work = planRevisionWork(prevDays, exercisesPerDay, cfg);
        if (work.conflict) {
          await sink.fail(planId, work.conflict.message);
          return;
        }
        if (work.mode === "NOOP") {
          await sink.fail(planId, `Kế hoạch đã có đúng ${exercisesPerDay} bài mỗi buổi nên không có gì để thay đổi.`);
          return;
        }
        // Bài hiện có vẫn hợp lệ dù mẫu catalog hôm nay không còn liệt kê chúng: chúng đã thuộc một plan đã lưu.
        for (const day of prevDays) for (const e of day.exercises) allowedIds.add(e.exerciseId);
        const candidatesByDay = new Map<number, CandidateExercise[]>(
          perDayCatalogs.map((c) => [c.dayIndex, c.exercises.map((x) => ({ id: x.id, exerciseName: x.exerciseName }))] as [number, CandidateExercise[]]),
        );
        const outcome = await runDeltaRevision({
          prev: prevDays, target: exercisesPerDay, work, candidatesByDay, validIds: allowedIds,
          goal, trainingLocation, equipmentPreference, adjustmentContext,
          callLLM: async (promptText, o) => (await llmService.callLLM(promptText, { responseFormat: "json", timeoutMs: planTimeoutMs, numPredict: o.numPredict, temperature: 0.1 })).answer,
        });
        logger.info({ jobId: job.id, planId, mode: work.mode, chunks: work.chunks.length, budgets: outcome.ok ? outcome.budgets : undefined, calls: outcome.ok ? outcome.calls : undefined }, "Plan revision delta finished");
        if (!outcome.ok) {
          logger.error({ jobId: job.id, planId, reason: outcome.reason }, "Plan revision delta failed; the plan is unchanged");
          await sink.fail(planId, outcome.userMessage);
          return;
        }
        const revised: any = { ...baseContent, exercisesPerDay, weeklySchedule: outcome.days };
        if (outcome.warnings.length) appendPlanWarnings(revised, outcome.warnings as Array<Record<string, unknown>>);
        await completePlan(revised, "Plan revision completed (delta)", { revisionMode: work.mode });
        return;
      }
    }
    // Revision qua đường sinh lại đầy đủ. Plan có toàn bộ đầu ra vừa một lần gọi thì sinh trong MỘT lần (không đổi); plan lớn hơn sinh theo nhóm NGÀY, mỗi nhóm vừa giới hạn đầu ra của provider rồi gộp lại: không bao giờ
    // bị từ chối vì kích cỡ và số lượng bài không bao giờ bị hạ. Không lưu gì tới khi mọi nhóm parse xong và plan đã gộp qua CÙNG bước kiểm + commit có rào bên dưới.
    let fullChunks: number[][] = [Array.from({ length: daysPerWeek }, (_, i) => i)];
    if (isRevision) {
      const chunkPlan = planFullRegenerationChunks(Array(daysPerWeek).fill(exercisesPerDay), tokenBudgetConfig());
      if (chunkPlan.conflict) {
        await sink.fail(planId, chunkPlan.conflict.message);
        return;
      }
      fullChunks = chunkPlan.chunks;
    }
    let chunkedRaw: string | null = null;
    if (isRevision && fullChunks.length > 1) {
      try {
        const merged: any[] = new Array(daysPerWeek);
        let sharedNotes: Record<string, unknown> = {};
        for (const [chunkIndex, group] of fullChunks.entries()) {
          const subPrompt = buildFastPlanPrompt({
            ...promptArgs,
            daysPerWeek: group.length,
            exercisesByDay: perDayCatalogs.filter((c) => group.includes(c.dayIndex)),
            previousPlan: promptArgs.previousPlan ? group.map((i) => promptArgs.previousPlan![i]).filter(Boolean) : undefined,
          });
          const numPredict = estimatePlanNumPredict(group.length, exercisesPerDay);
          let parsedChunk: any = null;
          for (let attempt = 0; attempt < 2 && !parsedChunk; attempt++) {
            const started = Date.now();
            const r = await llmService.callLLM(subPrompt, { responseFormat: "json", timeoutMs: planTimeoutMs, numPredict, temperature: 0.1 });
            logger.info({ jobId: job.id, planId, chunk: chunkIndex + 1, of: fullChunks.length, days: group.length, attempt: attempt + 1, durationMs: Date.now() - started, promptTokens: r.promptTokens, completionTokens: r.completionTokens, numPredict }, "Plan revision chunk (whole-plan path) finished");
            const candidate = safeParseJsonCandidate(r.answer) as any;
            if (candidate && Array.isArray(candidate.weeklySchedule) && candidate.weeklySchedule.length === group.length) parsedChunk = candidate;
          }
          if (!parsedChunk) {
            logger.error({ jobId: job.id, planId, chunk: chunkIndex + 1, of: fullChunks.length }, "Plan revision chunk unusable after a retry; the plan is unchanged");
            await sink.fail(planId, ADJUSTMENT_FAILED_MESSAGE_VI);
            return;
          }
          group.forEach((dayIndex, k) => { merged[dayIndex] = { ...parsedChunk.weeklySchedule[k], day: `Day ${dayIndex + 1}` }; });
          if (chunkIndex === 0) sharedNotes = { progressionNotes: parsedChunk.progressionNotes, recoveryNotes: parsedChunk.recoveryNotes, nutritionSummary: parsedChunk.nutritionSummary };
        }
        chunkedRaw = JSON.stringify({ goal, durationWeeks, daysPerWeek, exercisesPerDay, weeklySchedule: merged, ...sharedNotes });
      } catch (err) {
        logger.error({ err, jobId: job.id, planId }, "Plan revision chunk LLM call failed");
        await sink.fail(planId, ADJUSTMENT_FAILED_MESSAGE_VI);
        throw err; // BullMQ retry policy, same as the single-call path
      }
    }

    let rawAnswer: string;
    try {
      if (chunkedRaw !== null) {
        rawAnswer = chunkedRaw;
      } else {
      const llmStartedAt = Date.now();
      const llmResponse = await llmService.callLLM(prompt, {
        responseFormat: "json",
        timeoutMs: planTimeoutMs,
        numPredict: planNumPredict,
        temperature: 0.1,
      });
      logger.info(
        {
          jobId: job.id,
          planId,
          durationMs: Date.now() - llmStartedAt,
          promptTokens: llmResponse.promptTokens,
          completionTokens: llmResponse.completionTokens,
          numPredict: planNumPredict,
        },
        "Plan generation LLM call finished",
      );
      rawAnswer = llmResponse.answer;
      }
    } catch (err) {
      if (isRecoverablePlanLlmTimeout(err) && !isAdjustmentJob) {
        const fallbackContent = buildDeterministicPlanFromCatalogs({
          goal,
          durationWeeks,
          daysPerWeek,
          exercisesPerDay,
          exercisesByDay: perDayCatalogs,
          planId,
          jobId: job.id,
          reason: "llm_timeout_recovered_with_catalog",
        });
        const fallbackParse = parsePlanContent(JSON.stringify(fallbackContent));
        if (fallbackParse.ok) {
          logger.warn(
            {
              jobId: job.id,
              planId,
              timeoutMs: planTimeoutMs,
              promptChars: prompt.length,
            },
            "Plan generation recovered from LLM timeout using per-day catalog repair",
          );
          await completePlan(
            fallbackParse.content,
            "Plan generation completed after LLM timeout recovery",
            {
              recoveredFrom: "llm_timeout",
            },
          );
          return;
        }

        logger.error(
          { jobId: job.id, planId, fallbackReason: fallbackParse.reason },
          "Plan generation timeout recovery failed validation",
        );
      }

      const reason = isAdjustmentJob
        ? ADJUSTMENT_FAILED_MESSAGE_VI
        : err instanceof LlmError
          ? `LLM unavailable: ${err.message}`
          : `Unexpected LLM error: ${String(err)}`;
      logger.error(
        { err, jobId: job.id, planId },
        "Plan generation: LLM call failed",
      );
      await sink.fail(planId, reason);
      throw err; // Let BullMQ mark the job as failed and apply retry policy.
    }

    // 4. Parse và kiểm tra đầu ra của LLM
    let parseResult = parsePlanContent(rawAnswer);
    let looseCandidate = safeParseJsonCandidate(rawAnswer);

    // Hoàn toàn không có JSON thì yêu cầu LLM thử lại nhanh một lần chỉ về định dạng.
    if (!parseResult.ok && !looseCandidate) {
      try {
        const repairSampleExercise = perDayCatalogs[0]?.exercises?.[0];
        const repairSampleId = repairSampleExercise?.id ?? "use-an-allowed-exercise-id";
        const repairSampleName = repairSampleExercise?.exerciseName ?? "Bench Press";
        const minimalRepairPrompt = [
          "Your previous response was invalid because it was not a JSON object.",
          `Return ONLY one valid JSON object that matches the schema below. Do NOT add any explanation, markdown, or code fences.`,
          `Goal: ${goal}`,
          `DurationWeeks: ${durationWeeks}`,
          `DaysPerWeek: ${daysPerWeek}`,
          "Allowed exercises (id -> name):",
          ...perDayCatalogs.flatMap((day) => [
            `[Day ${day.dayIndex + 1}] ${day.dayGoal}`,
            ...day.exercises
              .slice(0, PLAN_EXERCISES_PER_DAY_CATALOG_LIMIT)
              .map((e) => `${e.id} -> ${e.exerciseName}`),
          ]),
          `Required JSON shape (use this exact key structure, "weeklySchedule" with exactly ${daysPerWeek} day objects, each exercise as its own object — not a bare id):`,
          `{"goal":"${goal}","durationWeeks":${durationWeeks},"daysPerWeek":${daysPerWeek},"weeklySchedule":[{"day":"Day 1","goal":"Ten nhom co","exercises":[{"exerciseId":"${repairSampleId}","order":1,"name":"${repairSampleName}","sets":3,"reps":"8-12","restSeconds":75,"note":"Ghi chu ngan"}],"cardio":"Khoi dong nhe neu can"}],"progressionNotes":["Ghi chu ngan"],"recoveryNotes":["Ghi chu ngan"],"nutritionSummary":"Tom tat ngan"}`,
          "The allowed-exercises list above is alphabetical — that is NOT a training order. Order exercises (field `order`) by training sequence: compound/multi-joint lifts first, isolation/accessory exercises last.",
        ].join("\n");

        const retryStartedAt = Date.now();
        const retryResp = await llmService.callLLM(minimalRepairPrompt, {
          responseFormat: "json",
          timeoutMs: planRetryTimeoutMs,
          numPredict: planRetryNumPredict,
          temperature: 0.1,
        });
        logger.info(
          {
            jobId: job.id,
            planId,
            durationMs: Date.now() - retryStartedAt,
            promptTokens: retryResp.promptTokens,
            completionTokens: retryResp.completionTokens,
            numPredict: planRetryNumPredict,
          },
          "Plan generation format-only retry finished",
        );
        const retryRaw = retryResp.answer;
        rawAnswer = retryRaw;
        looseCandidate = safeParseJsonCandidate(retryRaw);
        parseResult = parsePlanContent(retryRaw);
      } catch (err) {
        logger.warn(
          { err, jobId: job.id, planId },
          "Plan generation: format-only retry failed",
        );
      }
    }

    // Kiểm exerciseId nằm trong allowedExercises; thử lại một lần nếu không. (allowedIds nay được khai báo sớm hơn, xem comment ở đó.)

    async function idsValid(
      content: any,
    ): Promise<{ ok: boolean; missing: string[] }> {
      const missing: string[] = [];
      if (!content || !Array.isArray(content.weeklySchedule))
        return { ok: false, missing: ["invalid_structure"] };
      for (const day of content.weeklySchedule) {
        if (!Array.isArray(day.exercises))
          return { ok: false, missing: ["invalid_structure"] };
        for (const ex of day.exercises) {
          if (
            !ex.exerciseId ||
            typeof ex.exerciseId !== "string" ||
            !allowedIds.has(ex.exerciseId)
          ) {
            missing.push(String(ex.exerciseId || ex.name || "unknown"));
          }
        }
      }
      return { ok: missing.length === 0, missing };
    }

    if (!parseResult.ok) {
      const emptyDayIndexes = getEmptyDayIndexes(looseCandidate);
      if (emptyDayIndexes.length > 0) {
        logger.warn(
          { jobId: job.id, planId, emptyDayIndexes },
          "Plan generation: skipping LLM empty-day retry; using deterministic catalog repair",
        );
      }
    }

    if (!parseResult.ok && looseCandidate) {
      const repaired = repairScheduleLengthAndEmptyDays(
        looseCandidate,
        goal,
        daysPerWeek,
        exercisesPerDay,
        promptExercises,
        perDayCatalogs,
        planId,
        job.id,
      );

      if (repaired.repaired) {
        appendTrackedPlanWarnings(repaired.content, repaired.warnings);
        parseResult = parsePlanContent(JSON.stringify(repaired.content));
        if (parseResult.ok) {
          logger.warn(
            { jobId: job.id, planId, repairs: repaired.warnings },
            "Plan generation repaired short/empty schedule output",
          );
        }
      }
    }

    if (!parseResult.ok && !isAdjustmentJob) {
      const fallbackContent = buildDeterministicPlanFromCatalogs({
        goal,
        durationWeeks,
        daysPerWeek,
        exercisesPerDay,
        exercisesByDay: perDayCatalogs,
        planId,
        jobId: job.id,
        reason: parseResult.reason || "unparseable_or_incomplete_llm_output",
      });
      const fallbackParse = parsePlanContent(JSON.stringify(fallbackContent));
      if (fallbackParse.ok) {
        logger.warn(
          {
            jobId: job.id,
            planId,
            technicalReason: parseResult.reason,
            rawSnippet: String(rawAnswer).slice(0, 500),
          },
          "Plan generation recovered from invalid LLM output using per-day catalog repair",
        );
        parseResult = fallbackParse;
      }
    }

    if (!parseResult.ok) {
      // Nếu lỗi là không trả được JSON ngay cả sau retry, hiện thông báo thân thiện nhưng giữ lý do kỹ thuật trong log.
      const tech = parseResult.reason || "";
      if (tech.includes("LLM did not return any JSON")) {
        const reason = isAdjustmentJob
          ? ADJUSTMENT_FAILED_MESSAGE_VI
          : "AI khong tao du bai tap cho mot so ngay. Vui long thu lai hoac giam so buoi/tuan.";
        logger.error(
          {
            jobId: job.id,
            planId,
            technicalReason: "LLM did not return any JSON object after retry",
            rawSnippet: String(rawAnswer).slice(0, 500),
          },
          "Plan generation: structured output validation failed",
        );
        await sink.fail(planId, reason);
        return;
      }

      const reason = isAdjustmentJob
        ? ADJUSTMENT_FAILED_MESSAGE_VI
        : "AI khong tao du bai tap cho mot so ngay. Vui long thu lai hoac giam so buoi/tuan.";
      logger.error(
        {
          jobId: job.id,
          planId,
          technicalReason: parseResult.reason,
          rawSnippet: String(rawAnswer).slice(0, 500),
        },
        "Plan generation: structured output validation failed",
      );
      await sink.fail(planId, reason);
      return;
    }

    // "Thêm bài bụng/tay sau/… vào mỗi buổi": an explicit request is guaranteed. A day the model left without the requested
    // focus gets its last exercise swapped for that day's first matching catalog candidate (labelled repair, eval W04).
    if (adjust?.addFocus.length) {
      const focusRepairs: Array<Record<string, unknown>> = [];
      ((parseResult.content as any).weeklySchedule ?? []).forEach((day: any, dayIndex: number) => {
        const catalog = perDayCatalogs[dayIndex]?.exercises ?? [];
        const byId = new Map(allowedExercises.map((exercise) => [exercise.id, exercise]));
        for (const focus of adjust.addFocus) {
          const group = FOCUS_GROUP[focus];
          const matches = (exercise?: AllowedExercise) => !!exercise && (exerciseMatchesMuscleGroup(exercise, group) || (focus === "GLUTES_HAMSTRINGS" && GLUTE_HAM_PRIORITY.test(exercise.exerciseName ?? "")));
          const exercises: any[] = Array.isArray(day?.exercises) ? day.exercises : [];
          if (!exercises.length || exercises.some((e) => matches(byId.get(e.exerciseId)))) continue;
          const used = new Set(exercises.map((e) => e.exerciseId));
          const candidate = catalog.find((exercise) => matches(exercise) && !used.has(exercise.id));
          if (!candidate) continue;
          const at = exercises.length - 1;
          const from = exercises[at]?.name;
          exercises[at] = buildExercisePrescription(candidate, at + 1, "Thêm theo yêu cầu điều chỉnh");
          focusRepairs.push({ type: "adjustment_focus_guarantee", reason: `adjustment_focus_${focus.toLowerCase()}`, day: dayIndex + 1, from, to: candidate.exerciseName });
        }
      });
      if (focusRepairs.length) appendTrackedPlanWarnings(parseResult.content, focusRepairs);
    }

    // "Đổi X thành Y": the explicit swap is guaranteed. Wherever X was in the previous plan, that day must hold Y (replacing X if
    // the model kept it, otherwise the exercise the model put in X's slot). Labelled repair.
    if (swap?.toExerciseId) {
      const target = allowedExercises.find((exercise) => exercise.id === swap.toExerciseId);
      const schedule: any[] = (parseResult.content as any).weeklySchedule ?? [];
      const swapRepairs: Array<Record<string, unknown>> = [];
      if (target) {
        (previousPlan ?? []).forEach((prevDay, dayIndex) => {
          const slot = prevDay.exercises.findIndex((e) => swap.fromNames.includes(e.name ?? ""));
          const day = schedule[dayIndex];
          if (slot < 0 || !Array.isArray(day?.exercises) || !day.exercises.length) return;
          if (day.exercises.some((e: any) => e.exerciseId === target.id)) return;
          const xAt = day.exercises.findIndex((e: any) => swap.fromNames.includes(String(e.name ?? "")));
          const at = xAt >= 0 ? xAt : Math.min(slot, day.exercises.length - 1);
          const from = day.exercises[at]?.name;
          const prev = prevDay.exercises[slot];
          const replacement = buildExercisePrescription(target, at + 1, "Đổi theo yêu cầu");
          if (prev?.sets) (replacement as any).sets = prev.sets;
          if (prev?.reps) (replacement as any).reps = prev.reps;
          day.exercises[at] = replacement;
          swapRepairs.push({ type: "adjustment_swap_guarantee", reason: "adjustment_swap", day: dayIndex + 1, from, to: target.exerciseName });
        });
      }
      if (swapRepairs.length) appendTrackedPlanWarnings(parseResult.content, swapRepairs);
    }

    // "Tập nhẹ hơn / ít hiệp hơn": the explicit request is guaranteed (max 2 sets) even if the model kept the old volume.
    if (adjust?.lighterVolume) {
      for (const day of (parseResult.content as any).weeklySchedule ?? []) {
        for (const exercise of day.exercises ?? []) {
          if (typeof exercise.sets === "number" && exercise.sets > 2) exercise.sets = 2;
        }
      }
    }

    const countRepair = repairExerciseCountAndDayGoals(
      parseResult.content,
      goal,
      daysPerWeek,
      exercisesPerDay,
      perDayCatalogs,
      planId,
      job.id,
    );
    if (countRepair.repaired) {
      appendTrackedPlanWarnings(countRepair.content, countRepair.warnings);
      const repairedValidation = parsePlanContent(
        JSON.stringify(countRepair.content),
      );
      if (repairedValidation.ok) {
        parseResult = repairedValidation;
        logger.warn(
          { jobId: job.id, planId, repairs: countRepair.warnings },
          "Plan generation repaired day goals/exercise counts",
        );
      }
    }

    // 4b. Sửa lệch nhóm cơ (bài ở sai ngày)
    const mismatchWarnings: Array<Record<string, unknown>> = [];
    const catalogById = new Map(perDayCatalogs.map((c) => [c.dayIndex, c]));
    const planContentForRepair = parseResult.content as any;

    if (Array.isArray(planContentForRepair?.weeklySchedule)) {
      for (
        let dayIndex = 0;
        dayIndex < planContentForRepair.weeklySchedule.length;
        dayIndex++
      ) {
        const day = planContentForRepair.weeklySchedule[dayIndex];
        const catalog = catalogById.get(dayIndex);
        if (!catalog || catalog.focusMuscleGroups.includes("FULL_BODY"))
          continue;

        const allowedById = new Map(allowedExercises.map((ex) => [ex.id, ex]));

        if (!Array.isArray(day?.exercises)) continue;

        for (let exIdx = 0; exIdx < day.exercises.length; exIdx++) {
          const ex = day.exercises[exIdx];
          if (!ex?.exerciseId) continue;

          const exInfo = allowedById.get(String(ex.exerciseId));
          if (!exInfo) continue; // Will be caught by idsValid

          const mismatch = validateExerciseMuscleMatch(
            exInfo,
            catalog.focusMuscleGroups,
          );
          if (!mismatch) continue;

          // Tìm bài thay thế hợp lệ từ catalog của ngày này
          const usedIds = new Set(
            day.exercises.map((e: any) => String(e?.exerciseId || "")),
          );
          const replacement =
            catalog.exercises.find(
              (cEx) => !usedIds.has(cEx.id) || cEx.id === ex.exerciseId,
            ) ?? catalog.exercises[exIdx % catalog.exercises.length];

          if (!replacement) continue;

          mismatchWarnings.push({
            type: "muscle_mismatch_repair",
            planId,
            jobId: job.id,
            dayIndex,
            dayGoal: catalog.dayGoal,
            focusMuscleGroups: catalog.focusMuscleGroups,
            replaced: `${exInfo.exerciseName} (${exInfo.bodyPart})`,
            with: `${replacement.exerciseName} (${replacement.bodyPart})`,
            reason: mismatch,
          });

          day.exercises[exIdx] = buildExercisePrescription(
            replacement,
            exIdx + 1,
            "Đã tự động thay bằng bài phù hợp nhóm cơ của buổi này.",
          );
        }
      }
    }

    if (mismatchWarnings.length > 0) {
      appendTrackedPlanWarnings(planContentForRepair, mismatchWarnings);
      const repairedAfterMuscle = parsePlanContent(
        JSON.stringify(planContentForRepair),
      );
      if (repairedAfterMuscle.ok) {
        parseResult = repairedAfterMuscle;
        logger.warn(
          { planId, jobId: job.id, repairs: mismatchWarnings },
          "Plan repaired: muscle-group mismatches corrected",
        );
      }
    }

    // Kiểm id
    let idCheck = await idsValid(parseResult.content as any);
    if (!idCheck.ok) {
      try {
        const mapped = await tryMapNamesToIds(parseResult.content);
        if (mapped) return;
      } catch (e) {
        logger.warn(
          { err: e, planId },
          "Name->ID mapping helper failed before LLM correction retry",
        );
      }

      idCheck = await idsValid(parseResult.content as any);
    }

    if (!idCheck.ok) {
      const invalidContent = parseResult.content as any;
      const replacementWarnings: Array<Record<string, unknown>> = [];
      if (Array.isArray(invalidContent.weeklySchedule)) {
        for (
          let dayIndex = 0;
          dayIndex < invalidContent.weeklySchedule.length;
          dayIndex += 1
        ) {
          const day = invalidContent.weeklySchedule[dayIndex];
          if (!Array.isArray(day?.exercises)) continue;

          const usedIds = new Set(
            day.exercises
              .map((exercise: any) => String(exercise?.exerciseId || "").trim())
              .filter((id: string) => allowedIds.has(id)),
          );

          for (
            let exerciseIndex = 0;
            exerciseIndex < day.exercises.length;
            exerciseIndex += 1
          ) {
            const exercise = day.exercises[exerciseIndex];
            if (
              exercise?.exerciseId &&
              allowedIds.has(String(exercise.exerciseId))
            )
              continue;

            const dayCandidates = catalogById.get(dayIndex)?.exercises ?? [];
            const preferred = chooseRepairExercise(day, goal, dayCandidates);
            const fallback = dayCandidates.find(
              (candidate) => !usedIds.has(candidate.id),
            );
            const selected =
              preferred && !usedIds.has(preferred.id) ? preferred : fallback;
            if (!selected) continue;

            usedIds.add(selected.id);
            day.exercises[exerciseIndex] = buildExercisePrescription(
              selected,
              exerciseIndex + 1,
              "Đã tự động chọn từ danh mục bài tập hợp lệ.",
            );
            replacementWarnings.push({
              type: "deterministic_repair",
              planId,
              jobId: job.id,
              dayIndex,
              exerciseIndex,
              reason: "replaced_invalid_exercise_id",
              selectedExerciseId: selected.id,
              selectedExerciseName: selected.exerciseName,
            });
          }
        }
      }

      if (replacementWarnings.length > 0) {
        appendTrackedPlanWarnings(invalidContent, replacementWarnings);
        const repairedValidation = parsePlanContent(
          JSON.stringify(invalidContent),
        );
        const repairedIdCheck = await idsValid(invalidContent);
        if (repairedValidation.ok && repairedIdCheck.ok) {
          parseResult = repairedValidation;
          idCheck = repairedIdCheck;
          logger.warn(
            { jobId: job.id, planId, repairs: replacementWarnings },
            "Plan generation repaired invalid exercise ids",
          );
        }
      }
    }

    if (!idCheck.ok) {
      // Thử lại một lần với prompt sửa lỗi, yêu cầu chỉ dùng exerciseId được phép
      const correctionPrompt = `The previous output used exerciseIds not present in the allowed list. Allowed exercises (id -> name):\n${promptExercises
        .map((e) => `${e.id} -> ${e.exerciseName}`)
        .join(
          "\n",
        )}\n\nPlease re-output the plan JSON only using exerciseId fields that are exactly one of the allowed ids. Keep the same JSON structure as previously requested and make sure each exercise object includes ${"exerciseId, name, sets, reps, restSeconds"}. Return ONLY the JSON.`;

      try {
        const retryStartedAt = Date.now();
        const retryResp = await llmService.callLLM(
          correctionPrompt + "\n" + rawAnswer,
          {
            responseFormat: "json",
            timeoutMs: planRetryTimeoutMs,
            numPredict: planRetryNumPredict,
            temperature: 0.1,
          },
        );
        logger.info(
          {
            jobId: job.id,
            planId,
            durationMs: Date.now() - retryStartedAt,
            promptTokens: retryResp.promptTokens,
            completionTokens: retryResp.completionTokens,
            numPredict: planRetryNumPredict,
          },
          "Plan generation invalid-id retry finished",
        );
        const retryRaw = retryResp.answer;
        parseResult = parsePlanContent(retryRaw);
        if (!parseResult.ok) {
          const reason = `Plan content invalid after retry: ${parseResult.reason}`;
          logger.error(
            { jobId: job.id, planId, reason },
            "Plan generation: retry parse failed",
          );
          await sink.fail(planId, reason);
          return;
        }
        const retryCountRepair = repairExerciseCountAndDayGoals(
          parseResult.content,
          goal,
          daysPerWeek,
          exercisesPerDay,
          perDayCatalogs,
          planId,
          job.id,
        );
        if (retryCountRepair.repaired) {
          appendTrackedPlanWarnings(
            retryCountRepair.content,
            retryCountRepair.warnings,
          );
          const retryRepairValidation = parsePlanContent(
            JSON.stringify(retryCountRepair.content),
          );
          if (retryRepairValidation.ok) {
            parseResult = retryRepairValidation;
          }
        }
        idCheck = await idsValid(parseResult.content as any);
        if (!idCheck.ok) {
          try {
            const mapped = await tryMapNamesToIds(parseResult.content);
            if (mapped) return;
          } catch (e) {
            logger.warn({ err: e, planId }, "Name->ID mapping helper failed");
          }

          const incomplete = parseResult.content as any;
          const repairedDays: Array<{
            dayIndex: number;
            selectedExerciseId: string;
            selectedExerciseName: string;
          }> = [];

          if (Array.isArray(incomplete.weeklySchedule)) {
            for (
              let dayIndex = 0;
              dayIndex < incomplete.weeklySchedule.length;
              dayIndex += 1
            ) {
              const day = incomplete.weeklySchedule[dayIndex];
              if (Array.isArray(day.exercises) && day.exercises.length > 0)
                continue;

              const selected = chooseRepairExercise(
                day,
                goal,
                catalogById.get(dayIndex)?.exercises ?? [],
              );
              if (!selected) {
                continue;
              }

              day.exercises = [
                {
                  exerciseId: selected.id,
                  order: 1,
                  name: selected.exerciseName,
                  sets: 3,
                  reps: "8-12",
                  restSeconds: 60,
                  note: "Đã tự động chọn từ danh mục bài tập hợp lệ.",
                },
              ];
              repairedDays.push({
                dayIndex,
                selectedExerciseId: selected.id,
                selectedExerciseName: selected.exerciseName,
              });
            }
          }

          const repairedValidation = parsePlanContent(
            JSON.stringify(incomplete),
          );
          const repairedIdCheck = await idsValid(incomplete);
          if (
            repairedDays.length > 0 &&
            repairedValidation.ok &&
            repairedIdCheck.ok
          ) {
            appendTrackedPlanWarnings(
              incomplete,
              repairedDays.map((item) => ({
                type: "deterministic_repair",
                planId,
                jobId: job.id,
                dayIndex: item.dayIndex,
                reason: "deterministic_empty_day_repair",
                selectedExerciseId: item.selectedExerciseId,
                selectedExerciseName: item.selectedExerciseName,
              })),
            );
            await completePlan(
              incomplete,
              "Plan generation completed after deterministic empty-day repair",
              { repairedDays },
            );
            return;
          }

          await sink.fail(
            planId,
            "AI khong tao du bai tap cho mot so ngay. Vui long thu lai hoac giam so buoi/tuan.",
          );
          logger.warn(
            { jobId: job.id, planId, missing: idCheck.missing, repairedDays },
            "Plan generation failed after repair attempts",
          );
          return;
        }
      } catch (err) {
        const reason = `LLM retry failed: ${String(err)}`;
        logger.error(
          { err, jobId: job.id, planId },
          "Plan generation: LLM retry failed",
        );
        await sink.fail(planId, reason);
        return;
      }
    }

    // Dự phòng: nếu thiếu id nhưng LLM trả tên bài, trước hết thử ánh xạ tên -> id trong danh sách `allowedExercises` đã lấy ở trên (khớp tốt nhất). Không được thì không còn dự phòng nào khác (xem ghi chú bên dưới).
    async function tryMapNamesToIds(content: any): Promise<boolean> {
      const nameToFind: string[] = [];
      for (const day of content.weeklySchedule) {
        for (const ex of day.exercises) {
          if (
            (!ex.exerciseId || !allowedIds.has(String(ex.exerciseId))) &&
            ex.name
          ) {
            nameToFind.push(String(ex.name));
          }
        }
      }

      if (nameToFind.length === 0) return false;

      // hàm chuẩn hoá phụ
      const normalize = (s: string) =>
        String(s || "")
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "");

      // Gom cảnh báo sinh ra trong các lần thử ánh xạ.
      const mappingWarnings: Array<any> = [];

      // 1) thử khớp với allowedExercises đã lấy trước đó
      for (const nm of nameToFind) {
        const qn = normalize(nm);
        let best: any = null;
        for (const cand of allowedExercises) {
          const cn = normalize(cand.exerciseName || "");
          // Chỉ nhận khớp chuỗi con chắc chắn. KHÔNG chọn ứng viên tuỳ ý khi không có khớp rõ ràng.
          if (cn.includes(qn) || qn.includes(cn)) {
            best = cand;
            break;
          }
        }
        if (best) {
          mappingWarnings.push({
            type: "name_mapping",
            planId,
            jobId: job.id,
            exerciseName: nm,
            mappedTo: best.id,
            mappedName: best.exerciseName,
            source: "allowedList",
          });
          for (const day of content.weeklySchedule) {
            for (const ex of day.exercises) {
              if (
                (!ex.exerciseId ||
                  ex.exerciseId === "" ||
                  !allowedIds.has(String(ex.exerciseId))) &&
                ex.name &&
                normalize(String(ex.name)).includes(qn)
              ) {
                ex.exerciseId = best.id;
                ex.name = best.exerciseName || ex.name;
              }
            }
          }
        } else {
          // Ghi log là không ánh xạ được tên này một cách chắc chắn với danh sách được phép.
          logger.warn(
            { planId, jobId: job.id, exerciseName: nm },
            "Name not confidently matched in allowedExercises (skipping allowed-list mapping)",
          );
        }
      }

      // Chạy lại kiểm id: nếu thành công thì lưu và kết thúc.
      let newCheck = await idsValid(content);
      if (newCheck.ok) {
        await completePlan(
          content,
          "Plan generation completed after allowedExercises name->id mapping",
        );
        return true;
      }

      // Chạy lại kiểm id: nếu thành công thì lưu và kết thúc.
      // Ghi chú: từng có bước "2) dự phòng sang tìm kiếm công khai /exercises của fitness-service" ở đây. Đã gỡ: review bảo mật dự án gym-onboarding (§20/§26): endpoint đó KHÔNG lọc theo thiết bị, nên một tên quá mơ hồ
      // để khớp chắc chắn với `allowedExercises` (vốn an toàn thiết bị, đã thử ở trên) có thể resolve ra bất kỳ bài nào trong cả catalog bất kể thiết bị thật của người dùng, vi phạm nguyên tắc "LLM/cơ chế sửa
      // chỉ được chọn từ pool ứng viên đã chứng minh tương thích thiết bị". Tên nào vẫn chưa ánh xạ sau lượt thử allowedList ở trên nay rơi xuống khối sửa xác định theo ngày bên dưới (cũng chỉ lấy từ
      // `allowedExercises`), vốn đã là đường dự phòng an toàn của pipeline cho đúng trường hợp này.

      // Chạy lại kiểm id: nếu thành công thì lưu và kết thúc.
      const finalCheck = await idsValid(content);
      if (finalCheck.ok) {
        // Lưu cảnh báo ánh xạ vào JSON plan để các bên dùng sau và người vận hành gỡ lỗi được tên nào đã tự ánh xạ.
        content._metadata = content._metadata || {};
        content._metadata.aiWarnings = (
          content._metadata.aiWarnings || []
        ).concat(mappingWarnings);
        if (mappingWarnings.length > 0)
          logger.warn(
            { planId, jobId: job.id, mappings: mappingWarnings },
            "Persisting plan with mapping warnings",
          );
        await completePlan(
          content,
          "Plan generation completed after name->id mapping fallback",
        );
        return true;
      }
      return false;
    }

    // Nếu lần kiểm id đầu thất bại, thử ánh xạ dự phòng trước khi bỏ cuộc.
    if (!idCheck.ok) {
      try {
        const mapped = await tryMapNamesToIds(parseResult.content);
        if (mapped) return; // done
      } catch (e) {
        logger.warn(
          { err: e, planId },
          "Name->ID mapping fallback encountered an error",
        );
      }
    }

    // Chuẩn hoá tên bài theo tên chuẩn của fitness-service
    const canonicalById = new Map(
      allowedExercises.map((e) => [e.id, e.exerciseName]),
    );
    let content = parseResult.content as any;
    for (const day of content.weeklySchedule) {
      for (const ex of day.exercises) {
        const canonical = canonicalById.get(ex.exerciseId);
        if (canonical) ex.name = canonical;
      }
    }

    if (coachContext) {
      const professionalValidation = validateLegacyPlanContent(
        content,
        coachContext,
        evidenceBundle.evidence_used,
      );
      if (
        professionalValidation.errors.length > 0 ||
        professionalValidation.warnings.length > 0
      ) {
        appendTrackedPlanWarnings(content, [
          {
            type: "coach_plan_validation",
            errors: professionalValidation.errors,
            warnings: professionalValidation.warnings,
          },
        ]);
        logger.warn(
          {
            planId,
            jobId: job.id,
            errorCodes: professionalValidation.errors.map((item) => item.code),
            warningCodes: professionalValidation.warnings.map(
              (item) => item.code,
            ),
          },
          "Coach plan validator reported issues",
        );
      }

      const hardFallbackCodes = new Set([
        "available_days_exceeded",
        "beginner_volume_too_high",
      ]);
      if (
        professionalValidation.errors.some((item) =>
          hardFallbackCodes.has(item.code),
        )
      ) {
        content = buildLegacyDeterministicPlanContent(coachContext, {
          goal,
          durationWeeks,
          daysPerWeek,
          exercisesPerDay,
          allowedExercises,
        }) as any;
        appendTrackedPlanWarnings(content, [
          {
            type: "coach_plan_validation_fallback",
            reason: "structured_plan_failed_backend_validation",
            errorCodes: professionalValidation.errors.map((item) => item.code),
          },
        ]);
      }
    }

    // Nhúng trainingLocation và equipmentPreference vào metadata của plan để frontend hiển thị
    content._metadata = content._metadata || {};
    content._metadata.trainingLocation = trainingLocation;
    content._metadata.equipmentPreference = equipmentPreference;

    // 5. Lưu plan có cấu trúc
    await completePlan(content, "Plan generation completed successfully");
}
