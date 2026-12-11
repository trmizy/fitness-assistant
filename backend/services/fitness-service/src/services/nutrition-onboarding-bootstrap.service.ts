import { logger } from "@gym-coach/shared";
import { prisma } from "../repositories/prisma";
import { nutritionRepository } from "../repositories/nutrition.repository";
import { trainingCycleService } from "./training-cycle.service";
import { cycleThresholds } from "../config/cycle-thresholds.config";
import {
  computeInitialNutritionPrescription,
  findMissingBootstrapFields,
  type NutritionBootstrapInput,
} from "./nutrition-bootstrap.engine";
import { fetchUserProfile, fetchLatestInBodyOnOrBefore } from "../clients/user.client";
import { queueInitialNutritionPlanSafe } from "../clients/ai.client";
import { createPersistentNotification } from "../clients/notification.client";
import { nutritionBootstrapScreening } from "./nutrition-bootstrap-screening";
import { resolveEffectiveGoal } from "./effective-goal.service";

/** Điểm chèn cho test — cùng mẫu với coachDeps của coach.service.ts: binding
 * import có tên của ESM không gán lại được từ test (thuộc tính namespace chỉ có
 * getter), nên mọi lời gọi cross-service trong file này đi qua object có thể sửa này,
 * để nutrition-onboarding-bootstrap.integration.test.ts stub phản hồi profile/InBody/
 * hàng đợi AI giả mà không cần user-service hay ai-service thật đang chạy. */
export const nutritionBootstrapDeps = {
  fetchUserProfile,
  fetchLatestInBodyOnOrBefore,
  queueInitialNutritionPlanSafe,
  createPersistentNotification,
};

/**
 * AI Nutrition Cycle Engine (Gymini) — spec §IV/§V/§VI/§XXXIII/§XLI.
 *
 * Chạy một lần, ngay sau khi người dùng hoàn thành onboarding (xem
 * profileService.upsertProfile của user-service, gọi
 * POST /internal/onboarding/bootstrap-nutrition ở bước chuyển ONBOARDING
 * false→true). Biến "profile + InBody tùy chọn" thành ngay:
 *   1. Một TrainingCycle ACTIVE (tạo ở đây nếu người dùng chưa có, để Dinh dưỡng
 *      luôn có một cycle để gắn vào — spec §VI: dinh dưỡng không bao giờ là khái
 *      niệm đứng riêng, không gắn với training cycle).
 *   2. Một NutritionGoal ACTIVE (mục tiêu calo/protein/carb/chất béo/nước tất định
 *      từ nutrition-bootstrap.engine.ts), gắn với cycle đó. NutritionGoal là nguồn chuẩn
 *      của calo/macro; thực đơn về sau suy ra từ nó.
 *   3. Một dòng RecommendationAudit giải thích VÌ SAO (spec §XXVII/§XXVIII), dùng
 *      đúng bảng audit mà engine dinh dưỡng thích ứng đã ghi vào
 *      (engineVersion="nutrition-bootstrap-v1").
 *   4. Một thực đơn AI 7 ngày best-effort, fire-and-forget (bộ sinh sẵn có của
 *      ai-service), tự lưu thành NutritionProgram thật khi xong — không bao giờ chặn
 *      hàm này, không bao giờ làm onboarding lỗi nếu nó lỗi (quy tắc fallback spec §LI:
 *      chỉ NutritionGoal ở bước 2 đã đủ làm Dinh dưỡng dùng được hoàn toàn).
 *
 * Idempotency (spec §XLIII/§XLIV): check "chưa có goal active" bên dưới là đường
 * nhanh, không phải bảo đảm duy nhất — an toàn thật đến từ hai unique index một phần
 * ở tầng DB có sẵn mà hàm này dựa vào thay vì tự cài lại:
 * training_cycles_one_active_per_user (race chỉ tạo được tối đa một cycle ACTIVE; bên
 * thua nhận 409 và dùng lại cycle của bên thắng) và nutrition_goals_user_id_active_unique
 * (race chỉ để lại tối đa một goal ACTIVE; INSERT của bên thua vẫn rơi vào thành một dòng
 * lịch sử SUPERSEDED thừa, không bao giờ là ACTIVE thứ hai). Refresh trang gọi hai lần
 * vì vậy không bao giờ tạo hai plan hiển thị/active.
 */

export type NutritionBootstrapOutcome =
  | { status: "already_initialized"; goalId: string }
  | { status: "insufficient_data"; missingFields: string[] }
  | {
      status: "created";
      goalId: string;
      cycleId: string;
      cycleCreated: boolean;
      calories: number;
      protein: number;
      carbs: number;
      fat: number;
      mealPlanQueued: boolean;
      professionalReviewRequired: boolean;
      safetyScreeningStatus: string;
    };

const CYCLE_NAME_BY_GOAL: Record<string, string> = {
  WEIGHT_LOSS: "Giai đoạn nền tảng - Giảm mỡ",
  MUSCLE_GAIN: "Giai đoạn nền tảng - Tăng cơ",
  MAINTENANCE: "Giai đoạn duy trì",
  ATHLETIC_PERFORMANCE: "Giai đoạn nền tảng - Hiệu suất",
  RECOMPOSITION: "Giai đoạn nền tảng - Giảm mỡ + tăng cơ",
};

function reasonCodesToVietnamese(codes: string[], goal: string): string {
  const goalLabel =
    goal === "WEIGHT_LOSS"
      ? "giảm mỡ"
      : goal === "MUSCLE_GAIN"
        ? "tăng cơ"
        : goal === "ATHLETIC_PERFORMANCE"
          ? "tăng hiệu suất"
          : goal === "RECOMPOSITION"
            ? "giảm mỡ + tăng cơ"
            : "duy trì vóc dáng";
  const lines: string[] = [
    `Gymini đã tính toán mục tiêu dinh dưỡng ban đầu dựa trên hồ sơ của bạn (mục tiêu: ${goalLabel}).`,
  ];
  if (codes.includes("BMR_FROM_INBODY_MEASUREMENT")) {
    lines.push("Năng lượng nền (BMR) lấy trực tiếp từ lần đo InBody gần nhất — chính xác hơn công thức ước tính.");
  } else {
    lines.push("Chưa có dữ liệu InBody nên năng lượng nền (BMR) được ước tính bằng công thức Mifflin-St Jeor.");
  }
  if (codes.includes("MINOR_AGE_PAEDIATRIC_REVIEW")) {
    lines.push("Vì bạn dưới 18 tuổi và cơ thể còn đang phát triển, Gymini đặt mục tiêu ở mức duy trì (không cắt giảm calo) — hãy cùng phụ huynh trao đổi với bác sĩ nhi khoa hoặc chuyên gia dinh dưỡng trước khi thay đổi chế độ ăn.");
  } else if (codes.includes("GOAL_TARGET_WEIGHT_CONFLICT")) {
    lines.push("Mục tiêu trong hồ sơ và cân nặng mong muốn đang ngược chiều nhau (ví dụ chọn \"tăng cơ\" nhưng cân nặng mong muốn thấp hơn hiện tại), nên Gymini tạm đặt calo ở mức duy trì — hãy chọn lại mục tiêu trong Hồ sơ (giảm mỡ, tăng cơ hoặc giảm mỡ + tăng cơ) để có mục tiêu calo phù hợp.");
  } else if (codes.includes("MAINTENANCE_ONLY_PENDING_SAFETY_SCREENING_REVIEW")) {
    lines.push("Vì bạn đã báo cáo yếu tố sức khỏe cần lưu ý, Gymini tạm thời đặt mục tiêu ở mức duy trì (không giảm/tăng calo) cho đến khi bạn hoặc chuyên gia xem xét lại.");
  } else if (codes.includes("INITIAL_DEFICIT_FOR_WEIGHT_LOSS_GOAL")) {
    lines.push("Calo mục tiêu thấp hơn mức duy trì một mức vừa phải, an toàn cho chu kỳ đầu tiên — không phải mức cắt giảm cực đoan.");
  } else if (codes.includes("INITIAL_SMALL_DEFICIT_FOR_RECOMPOSITION_GOAL")) {
    lines.push("Calo mục tiêu thấp hơn mức duy trì một chút (khoảng 10%) và đạm cao, để vừa giảm mỡ vừa giữ và tăng cơ. Hướng này cho kết quả chậm hơn, nên xem số đo cơ và mỡ thay vì chỉ nhìn cân nặng.");
  } else if (codes.includes("INITIAL_SURPLUS_FOR_MUSCLE_GAIN_GOAL")) {
    lines.push("Calo mục tiêu cao hơn mức duy trì một mức vừa phải để hỗ trợ tăng cơ mà không tăng mỡ quá nhanh.");
  } else {
    lines.push("Calo mục tiêu được đặt bằng mức duy trì.");
  }
  lines.push("Protein được ưu tiên đủ cao để bảo vệ khối cơ trong suốt chu kỳ.");
  lines.push("Đây là mục tiêu cho Chu kỳ 1 (nền tảng) — không phải mục tiêu dài hạn cuối cùng; Gymini sẽ đánh giá lại sau mỗi chu kỳ.");
  return lines.join(" ");
}

async function ensureActiveCycle(
  userId: string,
  goal: string | null,
): Promise<{ cycleId: string; created: boolean }> {
  try {
    const active = await trainingCycleService.getActiveCycle(userId);
    return { cycleId: active.cycle.id, created: false };
  } catch (err: any) {
    if (err?.status !== 404) throw err;
  }
  try {
    const cycle = await trainingCycleService.startCycleInActivePhase(
      userId,
      null,
      undefined,
      cycleThresholds.nutritionBootstrap.defaultCycleDurationDays,
      { name: CYCLE_NAME_BY_GOAL[goal ?? ""] ?? "Giai đoạn nền tảng" },
    );
    return { cycleId: cycle.id, created: true };
  } catch (err: any) {
    if (err?.status === 409) {
      // Một lần bootstrap đồng thời khác đã thắng race — dùng lại cycle của nó
      // thay vì báo lỗi (yêu cầu đồng thời spec §XLIV).
      const active = await trainingCycleService.getActiveCycle(userId);
      return { cycleId: active.cycle.id, created: false };
    }
    throw err;
  }
}

type AssembledBootstrapInput =
  | { ok: false; missingFields: string[] }
  | {
      ok: true;
      profile: Awaited<ReturnType<typeof fetchUserProfile>>;
      screening: ReturnType<typeof nutritionBootstrapScreening>;
      input: NutritionBootstrapInput;
      latestInBody: Awaited<ReturnType<typeof fetchLatestInBodyOnOrBefore>>;
    };

/** Dùng chung bởi bootstrapNutritionForUser (có lưu) và
 * resolveNutritionTargetForUser (chỉ đọc) để cả hai suy ra CÙNG
 * NutritionBootstrapInput từ CÙNG nguồn profile/InBody — một plan sinh qua chat
 * không bao giờ được lệch với những gì onboarding sẽ tính cho cùng người dùng. */
async function assembleBootstrapInput(userId: string): Promise<AssembledBootstrapInput> {
  const profile = await nutritionBootstrapDeps.fetchUserProfile(userId);
  const screening = nutritionBootstrapScreening(profile);
  // Phase ACTIVE của roadmap quyết định hướng năng lượng; mục tiêu profile chỉ áp dụng khi không có phase đó.
  const effectiveGoal = await resolveEffectiveGoal(userId, profile?.goal ?? null);
  const candidateInput: Partial<Record<keyof NutritionBootstrapInput, unknown>> = {
    weightKg: profile?.currentWeight ?? profile?.startingWeight ?? null,
    heightCm: profile?.heightCm ?? null,
    age: profile?.age ?? null,
    gender: profile?.gender ?? null,
    goal: effectiveGoal.goal,
    activityLevel: profile?.activityLevel ?? null,
  };
  const missingFields = findMissingBootstrapFields(candidateInput);
  if (missingFields.length > 0) return { ok: false, missingFields };

  const latestInBody = await nutritionBootstrapDeps.fetchLatestInBodyOnOrBefore(userId, new Date());
  const input: NutritionBootstrapInput = {
    weightKg: candidateInput.weightKg as number,
    heightCm: candidateInput.heightCm as number,
    age: candidateInput.age as number,
    gender: candidateInput.gender as NutritionBootstrapInput["gender"],
    goal: candidateInput.goal as NutritionBootstrapInput["goal"],
    activityLevel: candidateInput.activityLevel as NutritionBootstrapInput["activityLevel"],
    experienceLevel: (profile?.experienceLevel as NutritionBootstrapInput["experienceLevel"]) ?? null,
    measuredBmr: latestInBody?.bmr ?? null,
    // Safety hardening (Phase 2, §I.4): người dùng bị gắn cờ nhận mục tiêu mức
    // duy trì, không bao giờ là toàn bộ thâm hụt/thặng dư, cho tới khi có người xem xét
    // — xem doc của useMaintenanceOnly trong nutrition-bootstrap.engine.ts về lý do đây
    // là một thay đổi số thật, không chỉ một chuỗi cảnh báo gắn vào cùng con số mạnh.
    // Một mục tiêu mâu thuẫn với cân nặng mục tiêu (nutrition-bootstrap-screening.ts) cũng
    // bắt đầu ở mức duy trì cho tới khi người dùng chọn mục tiêu họ muốn — không bao giờ
    // là thặng dư cho người muốn giảm 9 kg.
    useMaintenanceOnly: screening.professionalReviewRequired || !!screening.goalTargetConflict,
  };
  return { ok: true, profile, screening, input, latestInBody };
}

/** Cách đạt được mục tiêu ĐÃ TÍNH — chính các con số của engine (ƯỚC LƯỢNG, không bao giờ là đo), để modal mục tiêu hiện được
 * "BMR × hệ số hoạt động = duy trì ± điều chỉnh". Thêm 2026-11-08: một người dùng thấy 3543 kcal mà không biết nó đến từ
 * EXTREMELY_ACTIVE ×1.9, hệ số dành cho lao động chân tay nặng / tập hai buổi mỗi ngày, không phải cho người làm văn phòng + đi gym. */
export interface NutritionTargetEstimate {
  bmr: number;
  bmrFormula: "inbody_measured" | "mifflin_st_jeor";
  activityLevel: string;
  activityFactor: number;
  maintenanceCalories: number;
  adjustmentKcal: number;
}

export type NutritionTargetResolution =
  | { status: "ACTIVE_GOAL"; goalId: string; calories: number; protein: number; carbs: number; fat: number }
  | { status: "COMPUTED"; calories: number; protein: number; carbs: number; fat: number; professionalReviewRequired: boolean; waterMl?: number; goalTargetConflict?: { goal: string; currentWeight: number; targetWeight: number }; estimate?: NutritionTargetEstimate }
  | { status: "insufficient_data"; missingFields: string[] };

export async function computeRecommendedNutritionTargetForUser(
  userId: string,
): Promise<NutritionTargetResolution> {
  const assembled = await assembleBootstrapInput(userId);
  if (!assembled.ok) return { status: "insufficient_data", missingFields: assembled.missingFields };
  const prescription = computeInitialNutritionPrescription(assembled.input);
  return {
    status: "COMPUTED",
    calories: prescription.targetCalories,
    protein: prescription.proteinGrams,
    carbs: prescription.carbGrams,
    fat: prescription.fatGrams,
    waterMl: prescription.waterMl,
    professionalReviewRequired: assembled.screening.professionalReviewRequired,
    ...(assembled.screening.goalTargetConflict ? { goalTargetConflict: assembled.screening.goalTargetConflict } : {}),
    estimate: {
      bmr: prescription.bmr,
      bmrFormula: prescription.bmrFormula,
      activityLevel: assembled.input.activityLevel,
      activityFactor: cycleThresholds.nutritionBootstrap.activityMultiplier[assembled.input.activityLevel],
      maintenanceCalories: prescription.maintenanceCalories,
      adjustmentKcal: prescription.deficitOrSurplusKcal,
    },
  };
}

/** Mục tiêu dinh dưỡng có thẩm quyền, CHỈ ĐỌC — không bao giờ ghi. NutritionGoal
 * ACTIVE đang có luôn thắng (nó đã chứa mọi điều chỉnh từ cycle-assessment kể từ
 * onboarding); chỉ khi không có mới tính đơn tất định ban đầu, qua đúng cách lắp đầu
 * vào + computeInitialNutritionPrescription mà bootstrap dùng. */
export async function resolveNutritionTargetForUser(userId: string): Promise<NutritionTargetResolution> {
  const existingGoal = await nutritionRepository.findGoalByUserId(userId);
  if (existingGoal) {
    return {
      status: "ACTIVE_GOAL", goalId: existingGoal.id,
      calories: existingGoal.calories, protein: existingGoal.protein, carbs: existingGoal.carbs, fat: existingGoal.fat,
    };
  }
  return computeRecommendedNutritionTargetForUser(userId);
}

export async function bootstrapNutritionForUser(
  userId: string,
): Promise<NutritionBootstrapOutcome> {
  const existingGoal = await nutritionRepository.findGoalByUserId(userId);
  if (existingGoal) {
    return { status: "already_initialized", goalId: existingGoal.id };
  }

  const assembled = await assembleBootstrapInput(userId);
  if (!assembled.ok) {
    logger.info(
      { userId, missingFields: assembled.missingFields },
      "[nutrition-bootstrap] insufficient profile data — skipping initial plan generation",
    );
    return { status: "insufficient_data", missingFields: assembled.missingFields };
  }
  const { profile, screening, input, latestInBody } = assembled;

  const prescription = computeInitialNutritionPrescription(input);

  const { cycleId, created: cycleCreated } = await ensureActiveCycle(userId, input.goal);

  // Get-or-create nguyên tử theo từng người dùng: các caller lần đầu đồng thời được
  // tuần tự hóa trên một khóa advisory theo user bên trong repository; đúng một bên
  // insert, các bên còn lại thấy goal ACTIVE của bên thắng và hội tụ về nó (không có
  // 23505/P2010). Chỉ bên tạo mới chạy các tác dụng phụ không idempotent bên dưới (dòng
  // audit, job hàng đợi thực đơn, thông báo).
  const { goal, created: goalCreated } = await nutritionRepository.createFirstActiveGoalIfAbsent(
    userId,
    {
      calories: prescription.targetCalories,
      protein: prescription.proteinGrams,
      carbs: prescription.carbGrams,
      fat: prescription.fatGrams,
      waterMl: prescription.waterMl,
    },
    {
      // Câu tư vấn đã được reasonCodesToVietnamese tạo ra từ mã
      // MAINTENANCE_ONLY_PENDING_SAFETY_SCREENING_REVIEW của prescription.reasonCodes
      // (đặt ở trên, input.useMaintenanceOnly) — không cần hậu tố riêng ở đây, vì sẽ
      // nói hai lần.
      reason: reasonCodesToVietnamese(
        [...prescription.reasonCodes, ...(screening.minorAge ? ["MINOR_AGE_PAEDIATRIC_REVIEW"] : []), ...(screening.goalTargetConflict && !screening.professionalReviewRequired ? ["GOAL_TARGET_WEIGHT_CONFLICT"] : [])],
        input.goal,
      ),
      trainingCycleId: cycleId,
    },
  );
  if (!goalCreated) {
    return { status: "already_initialized", goalId: goal.id };
  }

  try {
    await prisma.recommendationAudit.create({
      data: {
        userId,
        cycleId,
        engineVersion: "nutrition-bootstrap-v1",
        decision: "INITIAL_PLAN_CREATED",
        reasonCodes: [
          ...prescription.reasonCodes,
          ...(screening.professionalReviewRequired ? ["SAFETY_SCREENING_PROFESSIONAL_REVIEW_REQUIRED"] : []),
          ...(screening.minorAge ? ["MINOR_AGE_PAEDIATRIC_REVIEW"] : []),
          ...(screening.goalTargetConflict ? ["GOAL_TARGET_WEIGHT_CONFLICT"] : []),
        ],
        metricsSnapshot: {
          input,
          ...screening,
          bmr: prescription.bmr,
          bmrFormula: prescription.bmrFormula,
          maintenanceCalories: prescription.maintenanceCalories,
          deficitOrSurplusKcal: prescription.deficitOrSurplusKcal,
          evidenceIds: prescription.evidenceIds,
        } as any,
        aiSummary: goal.reason ?? null,
      },
    });
  } catch (err) {
    // Ghi audit lỗi không bao giờ được chặn goal (đã lưu) khỏi dùng được — cùng
    // mức chịu lỗi như mọi lần ghi RecommendationAudit khác trong codebase này (xem
    // coach.service.ts, training-cycle.service.ts).
    logger.warn({ err: (err as Error).message, userId }, "[nutrition-bootstrap] audit write failed");
  }

  // Thực đơn AI 7 ngày best-effort, bất đồng bộ — không bao giờ chặn/làm lỗi phản hồi
  // ở trên; NutritionGoal tất định đã làm Dinh dưỡng dùng được.
  let mealPlanQueued = false;
  try {
    const queued = await nutritionBootstrapDeps.queueInitialNutritionPlanSafe(userId, {
      goal: input.goal,
      durationWeeks: 1,
      mealsPerDay: 3,
      dailyCaloriesTarget: prescription.targetCalories,
      proteinTargetG: prescription.proteinGrams,
      carbTargetG: prescription.carbGrams,
      fatTargetG: prescription.fatGrams,
      budgetLevel: profile?.nutritionBudgetLevel ?? undefined,
      weightKg: input.weightKg,
      heightCm: input.heightCm,
      age: input.age,
      gender: input.gender,
      activityLevel: input.activityLevel,
      experienceLevel: input.experienceLevel ?? undefined,
      bodyFatPct: latestInBody?.bodyFatPct ?? undefined,
    });
    mealPlanQueued = queued != null;
  } catch (err) {
    logger.warn({ err: (err as Error).message, userId }, "[nutrition-bootstrap] meal plan queue failed");
  }

  await nutritionBootstrapDeps.createPersistentNotification({
    userId,
    text: "Gymini đã chuẩn bị mục tiêu dinh dưỡng đầu tiên cho bạn. Xem ngay trong mục Dinh dưỡng.",
    eventType: "NUTRITION_PLAN_READY",
    entityId: goal.id,
    link: "/client/nutrition",
  });

  return {
    status: "created",
    ...screening,
    goalId: goal.id,
    cycleId,
    cycleCreated,
    calories: prescription.targetCalories,
    protein: prescription.proteinGrams,
    carbs: prescription.carbGrams,
    fat: prescription.fatGrams,
    mealPlanQueued,
  };
}
