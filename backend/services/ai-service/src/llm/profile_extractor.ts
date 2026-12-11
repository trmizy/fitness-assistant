// Gom ngữ cảnh cá nhân hoá cho một lượt chat từ các service khác (profile, InBody, lịch sử dinh dưỡng, chương trình tập/ăn, NutritionGoal): tám lời gọi HTTP song song,
// mỗi lời gọi tối đa vài giây và lỗi một lời gọi không làm hỏng cả ngữ cảnh. Kết quả có cache ngắn (15 giây) và gộp các lời gọi chồng lấn cho cùng một user.
import { requestService } from "../clients/service-lambda.client";
import { logger } from "@gym-coach/shared";
import type { InBodyMetrics, TrainingConstraints, UserProfile } from "./types";
import { checkMacroCalorieConsistency } from "./nutrition_engine";

type ProfileResponse = {
  profile?: {
    age?: number;
    gender?: "MALE" | "FEMALE" | "OTHER";
    heightCm?: number;
    goal?:
      | "WEIGHT_LOSS"
      | "MUSCLE_GAIN"
      | "MAINTENANCE"
      | "ATHLETIC_PERFORMANCE"
      | "RECOMPOSITION";
    activityLevel?:
      | "SEDENTARY"
      | "LIGHTLY_ACTIVE"
      | "MODERATELY_ACTIVE"
      | "VERY_ACTIVE"
      | "EXTREMELY_ACTIVE";
    experienceLevel?: "BEGINNER" | "INTERMEDIATE" | "ADVANCED";
    preferredTrainingDays?: number[];
    availableEquipment?: string[];
    injuries?: string[];
    currentWeight?: number;
    targetWeight?: number;
    // Cân nặng "điểm xuất phát hành trình" bất biến (xem UserProfile.startingWeight,
    // user-service) - khác currentWeight vốn đổi sau mỗi lần đồng bộ
    // InBody. Có thể vắng ở các tài khoản có từ trước trường này.
    startingWeight?: number;
    // Thiết kế lại Onboarding/Safety - docs/ONBOARDING_PT_INTAKE_SAFETY_REDESIGN.md §3.6.
    safetyScreeningStatus?: "UNKNOWN" | "CLEARED" | "FOLLOW_UP_SUGGESTED";
    safetyScreeningFlags?: string[];
    region?: string;
  } | null;
};

type InBodyEntry = {
  weight?: number;
  bodyFat?: number; // fat mass kg
  bodyFatPct?: number; // body fat %
  muscleMass?: number; // skeletal muscle mass kg
  bmr?: number;
  bmi?: number;
  date?: string; // ISO date string
  dateOnly?: string;
  // Phân tích theo từng phần cơ thể: khối cơ nạc (kg)
  rightArmMuscle?: number;
  leftArmMuscle?: number;
  trunkMuscle?: number;
  rightLegMuscle?: number;
  leftLegMuscle?: number;
  // Phân tích theo từng phần cơ thể: khối mỡ (kg)
  rightArmFat?: number;
  leftArmFat?: number;
  trunkFat?: number;
  rightLegFat?: number;
  leftLegFat?: number;
};

type WorkoutExercise = {
  id?: string;
  exerciseId?: string;
  exercise?: {
    exerciseName?: string;
    bodyPart?: string;
    typeOfActivity?: string;
    muscleGroupsActivated?: string[];
  };
  sets?: number;
  reps?: number;
  weight?: number;
  notes?: string;
};

type WorkoutEntry = {
  id?: string;
  duration?: number | null;
  date?: string;
  name?: string;
  notes?: string;
  exercises?: WorkoutExercise[];
};

type NutritionEntry = {
  id?: string;
  date?: string;
  mealType?: string; // breakfast | lunch | dinner | snack
  foodName?: string;
  calories?: number;
  protein?: number;
  carbs?: number;
  fats?: number;
  quantity?: number;
  unit?: string;
};

type NutritionGoalTarget = NonNullable<UserProfile["nutritionGoal"]>;

function readPositiveNumber(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function toNutritionGoalTarget(raw: {
  calories?: unknown;
  protein?: unknown;
  carbs?: unknown;
  fat?: unknown;
}): NutritionGoalTarget | undefined {
  const calories = readPositiveNumber(raw.calories);
  const protein = readPositiveNumber(raw.protein);
  const carbs = readPositiveNumber(raw.carbs);
  const fat = readPositiveNumber(raw.fat);
  return calories && protein && carbs && fat
    ? { calories, protein, carbs, fat }
    : undefined;
}

function targetIsMacroConsistent(target: NutritionGoalTarget): boolean {
  return checkMacroCalorieConsistency(
    target.calories,
    target.protein,
    target.carbs,
    target.fat,
  ).consistent;
}

export function resolveEffectiveNutritionGoalForAiCoach(
  rawGoal: any,
  rawNutritionProgram: any,
): NutritionGoalTarget | undefined {
  const storedGoal =
    rawGoal &&
    typeof rawGoal.id === "string" &&
    (rawGoal.status === undefined || rawGoal.status === "ACTIVE")
      ? toNutritionGoalTarget(rawGoal)
      : undefined;
  if (storedGoal && targetIsMacroConsistent(storedGoal)) return storedGoal;

  const programTarget = toNutritionGoalTarget({
    calories: rawNutritionProgram?.dailyCaloriesTarget,
    protein: rawNutritionProgram?.proteinTargetGrams,
    carbs: rawNutritionProgram?.carbTargetGrams,
    fat: rawNutritionProgram?.fatTargetGrams,
  });
  if (programTarget && targetIsMacroConsistent(programTarget)) {
    if (storedGoal) {
      logger.warn(
        {
          storedGoalCalories: storedGoal.calories,
          programCalories: programTarget.calories,
        },
        "Ignoring inconsistent active NutritionGoal for AI coach; using active NutritionProgram target",
      );
    }
    return programTarget;
  }

  if (storedGoal) {
    logger.warn(
      { storedGoalCalories: storedGoal.calories },
      "Ignoring inconsistent active NutritionGoal for AI coach; no consistent active program target found",
    );
  }
  return undefined;
}

/** Phản chiếu dạng phản hồi GET /nutrition/daily-history của fitness-service
 * (getDailyConsumptionHistory trong nutrition.service.ts). */
type DailyConsumptionEntry = {
  date: string;
  hasProgram: boolean;
  targetCalories: number | null;
  targetProtein: number | null;
  consumedCalories: number | null;
  consumedProtein: number | null;
  consumedCarbs: number | null;
  consumedFat: number | null;
};

export interface PersonalizationContext {
  profile: UserProfile;
  latestInBody?: InBodyMetrics;
  /** Toàn bộ bản ghi InBody sắp theo mới nhất trước (để phân tích xu hướng) */
  inBodyHistory: InBodyEntry[];
  workoutHistory: WorkoutEntry[];
  nutritionHistory: NutritionEntry[];
  /** AI Nutrition Cycle Engine (Gymini) - Phase 2: tổng lượng ăn chuẩn
   * theo ngày, từ GET /nutrition/daily-history của fitness-service
   * (dùng lại đúng phép tính dailySummary mà chính dashboard Nutrition
   * dùng - tôn trọng trạng thái bữa SKIPPED/PARTIAL/COMPLETED,
   * không đếm trùng). `nutritionHistory` ở trên chỉ phản ánh các dòng NutritionLog
   * văn bản tự do thô, âm thầm bỏ sót mọi thứ ghi qua luồng bữa ăn có cấu trúc;
   * prompt_builder ưu tiên các tổng này khi có, để câu trả lời của AI về "bạn đã
   * ăn gì" không bao giờ mâu thuẫn với dashboard. Tuỳ chọn/làm hết sức -
   * vắng mặt (không phải mảng rỗng) nếu lời gọi lỗi, để caller phân biệt
   * "không có dữ liệu" với "lấy dữ liệu lỗi" và rơi về chỉ dùng nutritionHistory. */
  dailyConsumptionHistory?: DailyConsumptionEntry[];
  /** Chương trình tập ĐANG HOẠT ĐỘNG (tên, mục tiêu, daysPerWeek, days[]) */
  currentWorkoutProgram?: Record<string, unknown> | null;
  /** Chương trình dinh dưỡng ĐANG HOẠT ĐỘNG (tên, mục tiêu, dailyCaloriesTarget, mục tiêu macro) */
  currentNutritionProgram?: Record<string, unknown> | null;
  /** Phase 3 Batch 1 (docs/ai-product/phase3-batch1-context-foundation.md) - `profile.nutritionGoal`
   * là undefined tự nó mơ hồ: nghĩa là HOẶC "lấy được, không có mục tiêu ACTIVE"
   * HOẶC "chính lời gọi /nutrition/goals bị lỗi." Trường này phân biệt trường hợp thứ hai
   * để enterprise-data/nutrition.reader.ts báo lỗi tường minh thay vì một "không có" sai. */
  nutritionGoalFetchFailed?: boolean;
  /**
   * Dữ kiện bền vững lưu qua các phiên bằng tool `remember_user_fact`
   * (bộ nhớ Phase 3). Không do `profileExtractor.extract()` tự lấy -
   * orchestrator lấy riêng (DB của chính ai-service, không phải
   * user-service/fitness-service) và gắn vào đây để prompt_builder
   * đọc được từ cùng đối tượng ngữ cảnh.
   */
  memories?: Array<{ content: string; category?: string | null }>;
}

function mapTraining(
  profile?: ProfileResponse["profile"] | null,
): TrainingConstraints {
  return {
    trainingDaysPerWeek: profile?.preferredTrainingDays?.length,
    availableEquipment: profile?.availableEquipment || [],
    injuries: profile?.injuries || [],
    preferredTrainingDays: profile?.preferredTrainingDays || [],
  };
}

function mapInBody(entry?: InBodyEntry): InBodyMetrics | undefined {
  if (!entry) return undefined;
  return {
    weightKg: entry.weight,
    bodyFatKg: entry.bodyFat,
    bodyFatPct: entry.bodyFatPct,
    skeletalMuscleKg: entry.muscleMass,
    bmr: entry.bmr,
    bmi: entry.bmi,
    measuredAt: entry.date ?? entry.dateOnly,
    // Phân tích theo từng phần cơ thể
    segmentalMuscle:
      entry.rightArmMuscle ||
      entry.leftArmMuscle ||
      entry.trunkMuscle ||
      entry.rightLegMuscle ||
      entry.leftLegMuscle
        ? {
            rightArm: entry.rightArmMuscle,
            leftArm: entry.leftArmMuscle,
            trunk: entry.trunkMuscle,
            rightLeg: entry.rightLegMuscle,
            leftLeg: entry.leftLegMuscle,
          }
        : undefined,
    segmentalFat:
      entry.rightArmFat ||
      entry.leftArmFat ||
      entry.trunkFat ||
      entry.rightLegFat ||
      entry.leftLegFat
        ? {
            rightArm: entry.rightArmFat,
            leftArm: entry.leftArmFat,
            trunk: entry.trunkFat,
            rightLeg: entry.rightLegFat,
            leftLeg: entry.leftLegFat,
          }
        : undefined,
  };
}

function authHeaders(
  authorizationHeader?: string,
): Record<string, string> | undefined {
  if (!authorizationHeader) return undefined;
  return { Authorization: authorizationHeader };
}

interface CacheEntry {
  data: PersonalizationContext;
  expiresAt: number;
}
const profileCache = new Map<string, CacheEntry>();
// Hiện chưa có gì gọi invalidateCache() xuyên service khi dữ liệu InBody/profile
// thay đổi (ai-service không có webhook đầu vào từ user-service cho việc này),
// nên chỉ TTL giới hạn độ cũ của dữ liệu. Giữ ngắn để "vừa cập nhật InBody,
// hỏi AI ngay" không bao giờ thấy dữ liệu trước cập nhật trong thực tế.
const PROFILE_CACHE_TTL_MS = 15000;
// Phase 3 Batch 1 (docs/ai-product/phase3-batch1-context-foundation.md) - khử trùng
// theo phạm vi request. Cache TTL ở trên chỉ gộp một lời gọi tới SAU khi lời gọi trước
// đã xong; hai reader của Enterprise Data Layer được gọi cách nhau vài khoảnh khắc trong cùng một lượt chat có thể
// mỗi bên tự khởi chạy lô 8 lời gọi HTTP trước khi bên nào xong. Cơ chế này gộp thêm
// các lời gọi thực sự chồng lấn khi một lời gọi còn đang bay - không bao giờ dùng chung giữa các user (khoá theo
// userId) và được xoá ngay khi lời gọi kết thúc dù thành công hay lỗi, nên một lỗi không bao giờ bị "cache"
// ở đây (chỉ cache TTL mới làm vậy, giữ nguyên hành vi sẵn có cho kết quả đã hoàn thành).
const inFlight = new Map<string, Promise<PersonalizationContext>>();

export const profileExtractor = {
  /** Gọi khi người dùng cập nhật InBody / profile để cache bị vô hiệu ngay */
  invalidateCache(userId: string) {
    profileCache.delete(userId);
  },

  async extract(
    userId?: string,
    authorizationHeader?: string,
  ): Promise<PersonalizationContext> {
    if (!userId || !authorizationHeader) {
      return {
        profile: {
          userId,
          training: {
            trainingDaysPerWeek: undefined,
            availableEquipment: [],
            injuries: [],
            preferredTrainingDays: [],
          },
        },
        inBodyHistory: [],
        workoutHistory: [],
        nutritionHistory: [],
      };
    }

    const cached = profileCache.get(userId);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.data;
    }
    const pending = inFlight.get(userId);
    if (pending) return pending;

    const fetchPromise = fetchAndCache(userId, authorizationHeader).finally(() => {
      inFlight.delete(userId);
    });
    inFlight.set(userId, fetchPromise);
    return fetchPromise;
  },
};

async function fetchAndCache(
  userId: string,
  authorizationHeader: string,
): Promise<PersonalizationContext> {
    // 3 giây mỗi lời gọi giữ tổng độ trễ có giới hạn; allSettled nghĩa là lỗi nào cũng rơi về mặc định một cách êm.
    const [
      profileRes,
      inBodyRes,
      workoutsRes,
      nutritionRes,
      dailyConsumptionRes,
      workoutProgramRes,
      nutritionProgramRes,
      nutritionGoalRes,
    ] = await Promise.allSettled([
      requestService<ProfileResponse>({
        service: "user", method: "GET", path: "/profile/me",
        headers: authHeaders(authorizationHeader),
        timeoutMs: 3000,
      }),
      // Lấy TẤT CẢ bản ghi InBody (sắp theo ngày giảm dần) để cũng hiện được lịch sử
      requestService<InBodyEntry[]>({
        service: "user", method: "GET", path: "/inbody",
        headers: authHeaders(authorizationHeader),
        timeoutMs: 3000,
      }),
      requestService<WorkoutEntry[]>({
        service: "fitness", method: "GET", path: "/workouts", params: { limit: 20 },
        headers: authHeaders(authorizationHeader),
        timeoutMs: 3000,
      }),
      requestService<NutritionEntry[]>({
        service: "fitness", method: "GET", path: "/nutrition",
        headers: authHeaders(authorizationHeader),
        timeoutMs: 3000,
      }),
      // AI Nutrition Cycle Engine (Gymini) - Phase 2: tổng lượng ăn chuẩn theo từng ngày
      // (xem doc comment của PersonalizationContext.dailyConsumptionHistory về lý do
      // nó tồn tại bên cạnh lời gọi log thô ở trên).
      requestService<{ data: DailyConsumptionEntry[] }>({
        service: "fitness", method: "GET", path: "/nutrition/daily-history",
        params: { days: 7 }, headers: authHeaders(authorizationHeader), timeoutMs: 3000,
      }),
      // Chương trình tập đang hoạt động (tên, ngày, mục tiêu, lịch)
      requestService({
        service: "fitness", method: "GET", path: "/workouts/programs/current",
        headers: authHeaders(authorizationHeader),
        timeoutMs: 3000,
      }),
      // Chương trình dinh dưỡng đang hoạt động (mục tiêu calo/macro)
      requestService({
        service: "fitness", method: "GET", path: "/nutrition/plans/current",
        headers: authHeaders(authorizationHeader),
        timeoutMs: 3000,
      }),
      // NutritionGoal ĐANG HOẠT ĐỘNG: calo/macro hằng ngày có thẩm quyền (NutritionGoal sở hữu chúng; không gì khác được tự suy ra lại).
      requestService({
        service: "fitness", method: "GET", path: "/nutrition/goals",
        headers: authHeaders(authorizationHeader),
        timeoutMs: 3000,
      }),
    ]);
    const rawGoal =
      nutritionGoalRes.status === "fulfilled"
        ? ((nutritionGoalRes.value.data as any)?.data ?? (nutritionGoalRes.value.data as any))
        : null;
    const profileData =
      profileRes.status === "fulfilled" ? profileRes.value.data.profile : null;
    const inBodyData =
      inBodyRes.status === "fulfilled" ? inBodyRes.value.data : [];
    const workoutsData =
      workoutsRes.status === "fulfilled" ? workoutsRes.value.data : [];
    const nutritionData =
      nutritionRes.status === "fulfilled" ? nutritionRes.value.data : [];
    // Vắng mặt (undefined), không phải [], khi lỗi - xem
    // doc comment của PersonalizationContext.dailyConsumptionHistory về lý do
    // sự khác biệt đó quan trọng với caller.
    const dailyConsumptionData =
      dailyConsumptionRes.status === "fulfilled"
        ? ((dailyConsumptionRes.value.data as any)?.data ?? undefined)
        : undefined;
    // Chương trình tập có thể được bọc trong { success, data: program } hoặc trả thẳng
    const rawWorkoutProgram =
      workoutProgramRes.status === "fulfilled"
        ? ((workoutProgramRes.value.data as any)?.data?.program ??
          (workoutProgramRes.value.data as any)?.data ??
          (workoutProgramRes.value.data as any))
        : null;
    // Chương trình dinh dưỡng: { success, data: program }
    const rawNutritionProgram =
      nutritionProgramRes.status === "fulfilled"
        ? ((nutritionProgramRes.value.data as any)?.data ??
          (nutritionProgramRes.value.data as any))
        : null;
    const effectiveNutritionGoal = resolveEffectiveNutritionGoalForAiCoach(
      rawGoal,
      rawNutritionProgram,
    );

    const failedCount = [
      profileRes,
      inBodyRes,
      workoutsRes,
      nutritionRes,
    ].filter((r) => r.status === "rejected").length;
    if (failedCount >= 3) {
      logger.warn(
        { failedCount, userId },
        "Most profile services unavailable — AI response will use anonymous mode",
      );
    }

    if (profileRes.status === "rejected") {
      logger.warn(
        { error: profileRes.reason },
        "Failed to load profile for personalization",
      );
    }
    if (inBodyRes.status === "rejected") {
      logger.warn(
        { error: inBodyRes.reason },
        "Failed to load InBody data for personalization",
      );
    }
    if (workoutsRes.status === "rejected") {
      logger.warn(
        { error: workoutsRes.reason },
        "Failed to load workout history for personalization",
      );
    }
    if (nutritionRes.status === "rejected") {
      logger.warn(
        { error: nutritionRes.reason },
        "Failed to load nutrition history for personalization",
      );
    }
    // Lỗi lấy chương trình không nghiêm trọng - chỉ log ở mức debug
    if (workoutProgramRes.status === "rejected") {
      logger.debug(
        { error: (workoutProgramRes as any).reason },
        "Could not load current workout program",
      );
    }
    if (nutritionProgramRes.status === "rejected") {
      logger.debug(
        { error: (nutritionProgramRes as any).reason },
        "Could not load current nutrition program",
      );
    }

    const latestInBody = mapInBody(inBodyData[0]);

    const profile: UserProfile = {
      userId,
      nutritionGoal: effectiveNutritionGoal,
      age: profileData?.age,
      gender: profileData?.gender,
      heightCm: profileData?.heightCm,
      goal: profileData?.goal,
      activityLevel: profileData?.activityLevel,
      experienceLevel: profileData?.experienceLevel,
      // ── InBody là phép đo thể chất chính xác nhất; ưu tiên nó hơn cân nặng
      //    nhập tay trong profile. Cân nặng profile chỉ là phương án dự phòng khi không có InBody.
      currentWeightKg: latestInBody?.weightKg ?? profileData?.currentWeight,
      targetWeightKg: profileData?.targetWeight,
      startingWeightKg: profileData?.startingWeight,
      region: profileData?.region,
      training: mapTraining(profileData),
      inBody: latestInBody,
      safetyScreeningStatus: profileData?.safetyScreeningStatus,
      safetyScreeningFlags: profileData?.safetyScreeningFlags,
    };

    // Rút gọn chương trình tập hiện tại làm ngữ cảnh (tránh gửi nguyên mảng days[] thô)
    const currentWorkoutProgram =
      rawWorkoutProgram && typeof rawWorkoutProgram === "object"
        ? {
            name: rawWorkoutProgram.name,
            goal: rawWorkoutProgram.goal,
            daysPerWeek: rawWorkoutProgram.daysPerWeek,
            durationWeeks: rawWorkoutProgram.durationWeeks,
            sourceType: rawWorkoutProgram.sourceType,
            status: rawWorkoutProgram.status,
            dayCount: Array.isArray(rawWorkoutProgram.days)
              ? rawWorkoutProgram.days.length
              : undefined,
            daySummaries: Array.isArray(rawWorkoutProgram.days)
              ? rawWorkoutProgram.days.map((d: any) => ({
                  dayNumber: d.dayNumber,
                  title: d.title,
                  exerciseCount: Array.isArray(d.exercises)
                    ? d.exercises.length
                    : 0,
                }))
              : [],
          }
        : null;

    // Rút gọn chương trình dinh dưỡng hiện tại
    const currentNutritionProgram =
      rawNutritionProgram && typeof rawNutritionProgram === "object"
        ? {
            name: rawNutritionProgram.name,
            goal: rawNutritionProgram.goal,
            dailyCaloriesTarget: rawNutritionProgram.dailyCaloriesTarget,
            proteinTargetGrams: rawNutritionProgram.proteinTargetGrams,
            carbTargetGrams: rawNutritionProgram.carbTargetGrams,
            fatTargetGrams: rawNutritionProgram.fatTargetGrams,
            mealsPerDay: rawNutritionProgram.mealsPerDay,
            startDate: rawNutritionProgram.startDate,
            endDate: rawNutritionProgram.endDate,
            repeatEnabled: rawNutritionProgram.repeatEnabled,
            status: rawNutritionProgram.status,
            daySummaries: Array.isArray(rawNutritionProgram.days)
              ? rawNutritionProgram.days.slice(0, 3).map((d: any) => ({
                  dayNumber: d.dayNumber,
                  meals: Array.isArray(d.meals)
                    ? d.meals.map((m: any) => ({
                        mealType: m.mealType,
                        itemNames: Array.isArray(m.items)
                          ? m.items
                              .map((it: any) => it.customFoodName || it.food?.name)
                              .filter((name: unknown): name is string => typeof name === "string" && name.trim().length > 0)
                              .slice(0, 6)
                          : [],
                      }))
                    : [],
                }))
              : [],
          }
        : null;

    const finalContext: PersonalizationContext = {
      profile,
      latestInBody,
      // Giữ TẤT CẢ bản ghi InBody để phân tích xu hướng (mới nhất trước, API đã sắp sẵn)
      inBodyHistory: inBodyData,
      workoutHistory: workoutsData,
      nutritionHistory: nutritionData,
      dailyConsumptionHistory: dailyConsumptionData,
      currentWorkoutProgram,
      currentNutritionProgram,
      nutritionGoalFetchFailed: nutritionGoalRes.status === "rejected",
    };

    profileCache.set(userId, {
      data: finalContext,
      expiresAt: Date.now() + PROFILE_CACHE_TTL_MS,
    });

    return finalContext;
}
