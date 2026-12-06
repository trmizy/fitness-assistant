// Bộ xử lý job sinh nutrition plan (processNutritionPlanJob): kiểm dữ liệu job, lấy danh sách thực phẩm hợp lệ từ fitness-service (xác thực bằng INTERNAL_SERVICE_SECRET + x-user-id, không dùng token người dùng vì worker không có), lấy ngữ cảnh (InBody, lịch sử dinh dưỡng), nhờ LLM soạn một mẫu 1 ngày gọn,
// rồi mở rộng thành kế hoạch từ thực phẩm trong DB bằng phép tính xác định (kích cỡ khẩu phần theo mục tiêu macro). Plan chỉ được lưu sau khi qua kiểm bất biến (macro, loại trừ thực phẩm); không qua thì job báo lỗi (fail closed).
import { assertGenerationLeaseHeld, StaleLeaseError } from "./generation-lease-context";
import { withGenerationOperation, acknowledgeAutoSave } from "./generation-operations";
import { Job } from "bullmq";
import { z } from "zod";
import { logger } from "@gym-coach/shared";
import { requestService } from "../clients/service-lambda.client";
import { llmService } from "./llm.service";
import {
  conversationRepository,
  PlanStatus,
} from "../repositories/conversation.repository";
import type { NutritionPlanContent } from "../schemas/nutrition-plan.schemas";
import { safeParseJsonCandidate } from "../utils/json";
import { validateNutritionPlanInvariants } from "./nutrition-plan-invariant.service";
import { repairNutritionPlanQuantities } from "./nutrition-plan-repair";
import { filterFoodsByExclusions, findExclusionViolations, isKnownExclusionKey } from "./nutrition-food-constraints";
import { catalogTiers, withVietnameseDisplayNames } from "./nutrition-everyday-foods";
import { nutritionPlanName } from "./nutrition-plan-name";

type AiFood = {
  id: string;
  name: string;
  calories: number;
  protein: number;
  carbs: number;
  fat?: number;
  fats?: number;
  // Part 6: metadata thật theo từng thực phẩm từ bảng Food của fitness-service (migration 20260819000000_add_food_serving_metadata), khi có. realisticServingCapG() bên dưới ưu tiên nó hơn việc tự đoán theo từ khoá trong tên.
  foodForm?: string | null;
  realisticServingMaxG?: number | null;
  // thực phẩm hằng ngày đã tuyển chọn (fitness-service prisma/seed_everyday_foods.ts) và tên hiển thị tiếng Việt của nó
  curated?: boolean;
  viName?: string | null;
};

type NutritionTemplate = {
  meals: Array<{
    mealType: "BREAKFAST" | "LUNCH" | "DINNER" | "SNACK";
    title: string;
    items: Array<{ foodId?: string; quantity?: number; note?: string }>;
  }>;
  nutritionNotes?: string[];
};

type VietnameseRegion = "BAC" | "TRUNG" | "NAM";

const CUISINE_LABELS: Record<string, string> = {
  VN: "Việt Nam",
  VIETNAM: "Việt Nam",
  JP: "Nhật Bản",
  JAPAN: "Nhật Bản",
  KR: "Hàn Quốc",
  KOREA: "Hàn Quốc",
  TH: "Thái Lan",
  THAILAND: "Thái Lan",
  CN: "Trung Quốc",
  CHINA: "Trung Quốc",
  US: "Mỹ",
  USA: "Mỹ",
  MEDITERRANEAN: "Địa Trung Hải",
  IT: "Ý",
  ITALY: "Ý",
};

// Matched against the USDA English name as whole words (see foodMatchesKeyword), earlier keywords weigh more. The
// Vietnamese lists name the everyday Vietnamese staples of the curated catalog (pork, river fish, clams, mung beans, pak-choi,
// rice paper, soybean oil, peanuts...) so turkey/canned tuna/Greek yogurt/olive oil drop behind them.
const VN_KEYWORDS = ["rice", "rice noodles", "rice paper", "pork", "shrimp", "tilapia", "catfish", "carp", "mackerel", "clam", "tofu",
  "chicken", "egg", "duck", "mung beans", "mustard greens", "pak-choi", "cabbage", "bitter gourd", "spinach", "cucumber", "soybean",
  "peanuts", "sesame", "sweet potato", "corn", "banana", "papayas", "pummelo", "pineapple"];
const JP_KEYWORDS = ["rice", "salmon", "tuna", "mackerel", "tofu", "egg", "shrimp", "clam", "soy", "soymilk", "miso", "seaweed",
  "spinach", "mushrooms", "cabbage", "sesame", "sweet potato", "rice noodles", "eggplant", "cucumber"];
const CUISINE_KEYWORDS: Record<string, string[]> = {
  VN: VN_KEYWORDS,
  VIETNAM: VN_KEYWORDS,
  JP: JP_KEYWORDS,
  JAPAN: JP_KEYWORDS,
  KR: ["rice", "beef", "pork", "chicken", "tofu", "cabbage", "spinach", "egg", "soy"],
  KOREA: ["rice", "beef", "pork", "chicken", "tofu", "cabbage", "spinach", "egg", "soy"],
  TH: ["rice", "rice noodles", "shrimp", "fish", "chicken", "lime", "coconut", "peanut"],
  THAILAND: ["rice", "rice noodles", "shrimp", "fish", "chicken", "lime", "coconut", "peanut"],
  CN: ["rice", "noodles", "pork", "chicken", "beef", "tofu", "soy", "bok choy", "egg"],
  CHINA: ["rice", "noodles", "pork", "chicken", "beef", "tofu", "soy", "bok choy", "egg"],
  US: ["chicken", "beef", "turkey", "potato", "bread", "oat", "milk", "yogurt", "cheese", "apple"],
  USA: ["chicken", "beef", "turkey", "potato", "bread", "oat", "milk", "yogurt", "cheese", "apple"],
  MEDITERRANEAN: ["fish", "salmon", "tuna", "yogurt", "cheese", "beans", "chickpea", "lentils", "tomato", "cucumber", "pasta"],
  IT: ["pasta", "tomato", "cheese", "chicken", "fish", "beans", "bread"],
  ITALY: ["pasta", "tomato", "cheese", "chicken", "fish", "beans", "bread"],
};

function normalizeCuisine(value?: string | null): string | null {
  const raw = value?.trim();
  if (!raw) return null;
  const normalized = raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toUpperCase();
  if (/\b(VN|VIET|VIETNAM|VIET NAM)\b/.test(normalized)) return "VN";
  if (/\b(JP|JAPAN|NHAT|NHAT BAN)\b/.test(normalized)) return "JP";
  if (/\b(KR|KOREA|HAN|HAN QUOC)\b/.test(normalized)) return "KR";
  if (/\b(TH|THAI|THAI LAN|THAILAND)\b/.test(normalized)) return "TH";
  if (/\b(CN|CHINA|TRUNG QUOC|TRUNG)\b/.test(normalized)) return "CN";
  if (/\b(US|USA|AMERICAN|MY)\b/.test(normalized)) return "US";
  if (/\b(MEDITERRANEAN|DIA TRUNG HAI)\b/.test(normalized)) return "MEDITERRANEAN";
  if (/\b(IT|ITALY|Y|ITALIAN)\b/.test(normalized)) return "IT";
  return raw.slice(0, 80);
}

function cuisineLabel(value?: string | null): string | null {
  const key = normalizeCuisine(value);
  if (!key) return null;
  return CUISINE_LABELS[key] ?? key;
}

const VIETNAMESE_REGION_LABELS: Record<VietnameseRegion, string> = {
  BAC: "Miền Bắc",
  TRUNG: "Miền Trung",
  NAM: "Miền Nam",
};

const VIETNAMESE_REGION_PREP_STYLE: Record<VietnameseRegion, string> = {
  BAC: "ưu tiên vị thanh, ít ngọt, món luộc/hấp/canh, nước mắm dùng vừa phải",
  TRUNG: "ưu tiên vị đậm hơn, có thể cay nhẹ, món kho/canh/chế biến gọn",
  NAM: "ưu tiên vị mềm, dễ ăn, có thể hơi ngọt nhẹ, nhiều rau thơm/canh/chua ngọt vừa phải",
};

const VIETNAMESE_REGION_KEYWORDS: Record<VietnameseRegion, string[]> = {
  BAC: ["carp", "tilapia", "pork", "tofu", "chicken", "egg", "rice", "rice noodles", "mustard greens", "cabbage", "spinach", "mung beans"],
  TRUNG: ["mackerel", "clam", "shrimp", "rice noodles", "pork", "chicken", "egg", "tofu", "rice", "bitter gourd", "pumpkin"],
  NAM: ["catfish", "shrimp", "pork", "tofu", "chicken", "rice paper", "rice", "mung beans", "pineapple", "cucumber", "papayas", "banana"],
};

function foodMatchesKeyword(name: string, keyword: string): boolean {
  const n = name.toLowerCase();
  let at = n.indexOf(keyword);
  while (at >= 0) {
    const before = at === 0 ? "" : n[at - 1];
    // whole words, plural allowed: "egg" must not match "Eggplant" nor "rice" "Licorice"; "apple" matches "Apples"
    const rest = n.slice(at + keyword.length).replace(/^(es|s)(?![a-z])/, "");
    if (!/[a-z]/.test(before) && !/^[a-z]/.test(rest)) return true;
    at = n.indexOf(keyword, at + 1);
  }
  return false;
}

function keywordScore(name: string, keywords: string[] | undefined): number {
  if (!keywords?.length) return 0;
  return keywords.reduce((total, keyword, index) => total + (foodMatchesKeyword(name, keyword) ? keywords.length - index : 0), 0);
}

/**
 * How well a food fits the chosen cuisine and Vietnamese region (0 = no fit). No cuisine chosen = Vietnamese, the app's
 * audience; an unrecognised free-text cuisine scores nothing. Used to ORDER the builder's protein/carb/fat/vegetable pools:
 * which foods are in a pool (the macro and serving-size screens) does not change.
 * REAL user test 2026-12-06: "Việt Nam, miền Bắc" and "Nhật Bản" produced the same menu, and not a Vietnamese one, because
 * the pools were ordered by macro density only.
 */
export function cuisinePreferenceScorer(cuisineCountry?: string | null, vietnameseRegion?: string | null): ((food: { name: string }) => number) | null {
  const cuisine = normalizeCuisine(cuisineCountry) ?? "VN";
  const cuisineKeywords = CUISINE_KEYWORDS[cuisine];
  const region = shouldApplyVietnameseRegion(cuisineCountry) ? normalizeVietnameseRegion(vietnameseRegion) : null;
  const regionKeywords = region ? VIETNAMESE_REGION_KEYWORDS[region] : undefined;
  if (!cuisineKeywords && !regionKeywords) return null;
  // the region is the more specific choice, so it weighs double
  return (food) => keywordScore(food.name, cuisineKeywords) + 2 * keywordScore(food.name, regionKeywords);
}

/** Stable: foods with the same score keep their previous (macro-density) order. */
function orderByPreference<T extends { name: string }>(foods: T[], score: ((food: { name: string }) => number) | null): T[] {
  if (!score) return foods;
  const s = new Map(foods.map((f) => [f, score(f)]));
  return [...foods].sort((a, b) => (s.get(b) ?? 0) - (s.get(a) ?? 0));
}

function normalizeVietnameseRegion(value?: string | null): VietnameseRegion | null {
  const raw = value?.trim();
  if (!raw) return null;
  const normalized = raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toUpperCase();
  if (/\b(BAC|MIEN BAC|NORTH|NORTHERN)\b/.test(normalized)) return "BAC";
  if (/\b(TRUNG|MIEN TRUNG|CENTRAL)\b/.test(normalized)) return "TRUNG";
  if (/\b(NAM|MIEN NAM|SOUTH|SOUTHERN)\b/.test(normalized)) return "NAM";
  return null;
}

function shouldApplyVietnameseRegion(cuisineCountry?: string | null): boolean {
  const cuisine = normalizeCuisine(cuisineCountry);
  return !cuisine || cuisine === "VN";
}

function vietnameseRegionPromptLine(region?: string | null, cuisineCountry?: string | null): string {
  const key = shouldApplyVietnameseRegion(cuisineCountry)
    ? normalizeVietnameseRegion(region)
    : null;
  if (!key) return "";
  return `Vùng miền món Việt ưu tiên: ${VIETNAMESE_REGION_LABELS[key]}; gợi ý chế biến: ${VIETNAMESE_REGION_PREP_STYLE[key]}. Đây là định hướng khẩu vị, không được làm lệch calorie/macro và vẫn chỉ dùng foodId thật trong danh sách.`;
}

/** The order of the food list the LLM drafts its one-day template from: preferred cuisine/region first. */
function prioritizeFoodsForPreference(foods: AiFood[], cuisineCountry?: string | null, region?: string | null): AiFood[] {
  return orderByPreference(foods, cuisinePreferenceScorer(cuisineCountry, region));
}

export function describeVietnameseRegionPreference(
  region?: string | null,
  cuisineCountry?: string | null,
): string | null {
  const key = shouldApplyVietnameseRegion(cuisineCountry)
    ? normalizeVietnameseRegion(region)
    : null;
  return key ? VIETNAMESE_REGION_LABELS[key] : null;
}

const NutritionPlanJobDataSchema = z.object({
  planId: z.string().uuid(),
  userId: z.string().min(1),
  goal: z.string().min(1).max(200),
  durationWeeks: z.number().int().min(1).max(1),
  mealsPerDay: z.number().int().min(1).max(6),
  dailyCaloriesTarget: z.number().int().optional(),
  dietPreference: z.string().optional(),
  budgetLevel: z.string().optional(),
  cuisineCountry: z.string().optional(),
  vietnameseRegion: z.enum(["BAC", "TRUNG", "NAM"]).optional(),
  restrictions: z.array(z.string()).optional(),
  // Loại trừ thực phẩm chuẩn, ĐƯỢC ÉP (nutrition-food-constraints.ts): khác `restrictions` (chữ tự do, chỉ là gợi ý prompt), các giá trị này lọc chính pool thực phẩm và được kiểm lại với plan cuối.
  excludedFoodKeys: z.array(z.string()).max(20).optional(),
  // The user's own free-text request, set by "Điều chỉnh" (POST /plans/nutrition/:id/adjust). It used to be dropped here because the
  // schema did not list it, so the model never saw what the user asked for (audit 2026-11-11).
  notes: z.string().max(1000).optional(),
  // Các trường mở rộng
  weightKg: z.number().optional(),
  heightCm: z.number().optional(),
  age: z.number().int().optional(),
  gender: z.string().optional(),
  bodyFatPct: z.number().optional(),
  activityLevel: z.string().optional(),
  trainingDaysPerWeek: z.number().int().optional(),
  trainingDurationMin: z.number().int().optional(),
  trainingType: z.string().optional(),
  trainingPhase: z.string().optional(),
  experienceLevel: z.string().optional(),
  primaryPriority: z.string().optional(),
  weightChangeRateKgPerWeek: z.number().optional(),
  proteinTargetG: z.number().optional(),
  carbTargetG: z.number().optional(),
  fatTargetG: z.number().optional(),
  carbsAroundWorkout: z.boolean().optional(),
  preworkoutMeal: z.boolean().optional(),
  postworkoutMeal: z.boolean().optional(),
  // AI Nutrition Cycle Engine (Gymini): chỉ do nutrition-onboarding-bootstrap.service.ts (fitness-service) đặt, không bao giờ do form "Generate Plan" thủ công của frontend. Khi true, plan hoàn tất được đẩy thẳng vào một NutritionProgram thật ngay khi job xong (xem lời gọi autoSaveCompletedNutritionPlan bên dưới),
  // thay vì chờ người dùng xem và bấm "Save": xem spec §IV/§XXXIII: người mới không bao giờ được rơi vào trang Nutrition trống sau onboarding.
  autoSaveOnComplete: z.boolean().optional(),
});

/** Điểm vào: claim operation sinh bền vững (chống giao trùng / lần thử cũ) trước khi chạy model. */
export async function processNutritionPlanJob(job: Job): Promise<void> {
  return withGenerationOperation(job, () => processNutritionPlanJobInner(job));
}

async function processNutritionPlanJobInner(job: Job): Promise<void> {
  // 1. Kiểm dữ liệu job
  const dataResult = NutritionPlanJobDataSchema.safeParse(job.data);
  if (!dataResult.success) {
    const reason = `Invalid job data: ${dataResult.error.errors.map((e) => e.message).join("; ")}`;
    logger.error({ jobId: job.id, data: job.data }, reason);
    throw new Error(reason);
  }
  const {
    planId,
    userId,
    goal,
    mealsPerDay,
    dailyCaloriesTarget,
    dietPreference,
    budgetLevel,
    cuisineCountry,
    vietnameseRegion,
    restrictions,
    excludedFoodKeys = [],
    notes,
    proteinTargetG,
    carbTargetG,
    fatTargetG,
    autoSaveOnComplete,
  } = dataResult.data;

  logger.info(
    { jobId: job.id, planId, userId },
    "Nutrition plan generation job started",
  );

  try {
    // 2. Đánh dấu plan là PROCESSING
    await conversationRepository.updateNutritionPlanStatus(
      planId,
      PlanStatus.PROCESSING,
    );

    // 3. Lấy danh sách thực phẩm hợp lệ từ fitness-service
    // Cùng transport như mọi lời gọi ai-service -> fitness-service khác: Lambda invoke trực tiếp khi có FITNESS_LAMBDA_NAME (triển khai AWS không có FITNESS_SERVICE_URL, nên lời gọi HTTP trần từng rơi về localhost:3002 và mọi nutrition plan lỗi "no food data"), HTTP thường tới FITNESS_SERVICE_URL nếu không (dev local / docker, không đổi).
    const internalSecret = process.env.INTERNAL_SERVICE_SECRET;

    let allowedFoods: any[] = [];
    try {
      const resp = await requestService<any>({
        service: "fitness",
        method: "GET",
        path: "/internal/foods/for-ai-nutrition",
        timeoutMs: 10000,
        headers: serviceHeaders(userId, internalSecret),
      });
      if (resp?.data?.success && Array.isArray(resp.data.data?.foods)) {
        allowedFoods = resp.data.data.foods;
      }
    } catch (err: any) {
      logger.warn(
        { err: err.message, jobId: job.id },
        "Could not fetch foods for AI nutrition plan",
      );
      await conversationRepository.updateNutritionPlanFailed(
        planId,
        "Chưa có dữ liệu thực phẩm để tạo kế hoạch dinh dưỡng.",
      );
      return;
    }

    const unknownExclusions = excludedFoodKeys.filter((k) => !isKnownExclusionKey(k));
    if (unknownExclusions.length > 0) {
      await conversationRepository.updateNutritionPlanFailed(
        planId,
        `Không thể đảm bảo loại trừ thực phẩm: ${unknownExclusions.join(", ")}.`,
      );
      return;
    }
    // Ép loại trừ tại NGUỒN: mọi nơi dùng phía sau (danh sách cho prompt LLM, pool protein/carb/fat xác định, tra tên, allowedFoodIds của bất biến) chỉ thấy thực phẩm được phép, nên không gì thêm lại được một thứ đã loại.
    allowedFoods = filterFoodsByExclusions(allowedFoods, excludedFoodKeys);
    // Các tầng catalog (nutrition-everyday-foods.ts): thực phẩm hằng ngày Việt Nam đã tuyển chọn -> lọc hằng ngày -> danh sách đầy đủ, để danh sách cho LLM và các pool theo vai trò thấy thực phẩm bữa ăn thật trước thay vì "dehydrated apples / Wagyu seam fat / pudding dry mix". LLM soạn từ danh sách của tầng đầu tiên;
    // tầng thật sự dùng được chọn bằng một lần chạy thử ngay trước khi dựng, và danh sách đầy đủ đã lọc loại trừ vẫn là phương án cuối, nên catalog mỏng không bao giờ tệ hơn trước.
    const exclusionFilteredFoods = allowedFoods;
    const catalogTierList = catalogTiers(allowedFoods);
    allowedFoods = catalogTierList[0].foods;

    if (allowedFoods.length === 0) {
      await conversationRepository.updateNutritionPlanFailed(
        planId,
        "Chưa có dữ liệu thực phẩm để tạo kế hoạch dinh dưỡng.",
      );
      return;
    }

    // 3b. Lấy ngữ cảnh cá nhân (InBody, lịch sử dinh dưỡng): không quan trọng
    let resolvedWeightKg: number | undefined;
    let resolvedBodyFatPct: number | undefined;
    let resolvedBmr: number | undefined;
    let profileVietnameseRegion: string | undefined;
    let userContextNote = "";
    try {
      const { fetchWorkerUserContext, formatWorkerContextForPrompt } =
        await import("../workers/worker-user-context");
      const ctx = await fetchWorkerUserContext(userId);
      if (ctx.latestInBody) {
        resolvedWeightKg = ctx.latestInBody.weightKg;
        resolvedBodyFatPct = ctx.latestInBody.bodyFatPct;
        resolvedBmr = ctx.latestInBody.bmr;
      }
      profileVietnameseRegion = ctx.profile?.region;
      userContextNote = formatWorkerContextForPrompt(ctx);
      logger.info(
        {
          planId,
          hasInBody: !!ctx.latestInBody,
          nutritionDays: ctx.recentNutritionDays.length,
        },
        "Fetched user context for nutrition plan generation",
      );
    } catch (err) {
      logger.warn(
        { err, planId },
        "Could not fetch user context for nutrition plan — using provided params only",
      );
    }

    // Gộp tham số job với dữ liệu InBody (InBody ưu tiên cho chỉ số cơ thể)
    const effectiveWeightKg = resolvedWeightKg ?? dataResult.data.weightKg;
    const effectiveBodyFatPct =
      resolvedBodyFatPct ?? dataResult.data.bodyFatPct;
    const effectiveVietnameseRegion = vietnameseRegion ?? profileVietnameseRegion;

    allowedFoods = prioritizeFoodsForPreference(allowedFoods, cuisineCountry, effectiveVietnameseRegion);

    // 4. Nhờ LLM soạn mẫu bữa ăn 1 ngày gọn, rồi mở rộng bằng thực phẩm trong DB. Model local nhỏ không đáng tin khi bị yêu cầu xuất 7 ngày JSON lồng đầy đủ.
    const prompt = buildCompactNutritionTemplatePrompt({
      goal,
      mealsPerDay,
      dailyCaloriesTarget,
      dietPreference,
      budgetLevel,
      cuisineCountry,
      vietnameseRegion: effectiveVietnameseRegion,
      restrictions: [
        ...(restrictions ?? []),
        // Chèn ghi chú suy ra từ InBody như một ràng buộc mềm
        ...(userContextNote
          ? [
              `[Dữ liệu cá nhân]\n${userContextNote}${resolvedBmr ? `\nBMR tham khảo: ${resolvedBmr} kcal/ngày` : ""}`,
            ]
          : []),
      ],
      allowedFoods,
      userRequest: notes,
      // Truyền các chỉ số cơ thể đã resolve để prompt tính macro chính xác
      weightKg: effectiveWeightKg,
      bodyFatPct: effectiveBodyFatPct,
    });

    // 5. Gọi LLM có logic thử lại
    let llmResponse = await llmService.callLLM(prompt, {
      responseFormat: "json",
      numPredict: 1200,
      temperature: 0.1,
      timeoutMs: 180000,
    });
    let templateResult = parseNutritionTemplate(llmResponse.answer);

    if (!templateResult.ok) {
      logger.warn(
        {
          jobId: job.id,
          planId,
          reason: templateResult.reason,
          rawLLMResponse: llmResponse.answer,
        },
        "First LLM nutrition template attempt failed to parse, retrying...",
      );
      const retryPrompt = `${prompt}\n\n[LỖI TRƯỚC ĐÓ]: Câu trả lời trước của bạn bị lỗi định dạng: ${templateResult.reason}.
Hãy sửa lỗi và CHỈ TRẢ VỀ DUY NHẤT 1 OBJECT JSON HỢP LỆ, không giải thích gì thêm, đóng mở ngoặc đầy đủ.`;

      llmResponse = await llmService.callLLM(retryPrompt, {
        responseFormat: "json",
        numPredict: 1200,
        temperature: 0.1,
        timeoutMs: 180000,
      });
      templateResult = parseNutritionTemplate(llmResponse.answer);
    }

    if (!templateResult.ok) {
      logger.error(
        {
          jobId: job.id,
          planId,
          reason: templateResult.reason,
          rawLLMResponse: llmResponse.answer,
        },
        "Failed to parse LLM nutrition template response after retry",
      );
      await conversationRepository.updateNutritionPlanFailed(
        planId,
        "AI chưa trả về đúng định dạng kế hoạch dinh dưỡng. Vui lòng thử lại.",
      );
      return;
    }

    const buildParams = {
      goal,
      mealsPerDay,
      dailyCaloriesTarget,
      template: templateResult.template,
      cuisineCountry,
      vietnameseRegion: effectiveVietnameseRegion,
      proteinTargetG,
      carbTargetG,
      fatTargetG,
    };
    // Tầng đầu tiên có lần chạy thử (dựng + sửa số lượng) qua được các bất biến; danh sách đầy đủ không bao giờ chạy thử (là hành vi trước đó và giữ các kiểm tra fail-closed riêng bên dưới). Ví dụ catalog thuần chay có thể cần tầng sau.
    const dryRuns: Array<{ tier: string; ok: boolean; codes: string[] }> = [];
    let catalogTier = catalogTierList[catalogTierList.length - 1];
    for (const tier of catalogTierList) {
      if (tier.label === "full") break;
      const r = catalogMeetsTargets({ ...buildParams, allowedFoods: tier.foods }, mealsPerDay);
      dryRuns.push({ tier: tier.label, ok: r.ok, codes: r.codes });
      if (r.ok) { catalogTier = tier; break; }
    }
    allowedFoods = catalogTier.foods;
    logger.info({ jobId: job.id, planId, catalogTier: catalogTier.label, foods: allowedFoods.length, of: exclusionFilteredFoods.length, dryRuns }, "[nutrition-foods] catalog tier chosen");
    const content = buildNutritionPlanFromTemplate({
      goal,
      mealsPerDay,
      dailyCaloriesTarget,
      template: templateResult.template,
      allowedFoods,
      cuisineCountry,
      vietnameseRegion: effectiveVietnameseRegion,
      proteinTargetG,
      carbTargetG,
      fatTargetG,
    });
    if (content.durationWeeks !== 1 || content.weeklySchedule.length !== 7) {
      logger.error(
        { jobId: job.id, planId, days: content.weeklySchedule.length },
        "Nutrition plan failed duration/day validation",
      );
      await conversationRepository.updateNutritionPlanFailed(
        planId,
        "AI chưa trả về đúng định dạng kế hoạch dinh dưỡng. Vui lòng thử lại.",
      );
      return;
    }

    const allowedFoodIds = new Set(allowedFoods.map((f) => String(f.id)));
    const foodByName = new Map(
      allowedFoods.map((f) => [normalizeFoodName(f.name), f]),
    );
    for (const day of content.weeklySchedule) {
      if (day.meals.length !== mealsPerDay) {
        logger.error(
          {
            jobId: job.id,
            planId,
            dayNumber: day.dayNumber,
            meals: day.meals.length,
          },
          "Nutrition plan failed mealsPerDay validation",
        );
        await conversationRepository.updateNutritionPlanFailed(
          planId,
          "AI chưa trả về đúng định dạng kế hoạch dinh dưỡng. Vui lòng thử lại.",
        );
        return;
      }
      for (const meal of day.meals) {
        for (const item of meal.items) {
          if (item.foodId && allowedFoodIds.has(String(item.foodId))) {
            continue;
          }

          const matchedFood = foodByName.get(normalizeFoodName(item.name));
          if (matchedFood) {
            item.foodId = matchedFood.id;
            item.name = matchedFood.name;
            continue;
          }

          logger.warn(
            { jobId: job.id, planId, foodId: item.foodId, foodName: item.name },
            "LLM generated invalid nutrition food item",
          );
          await conversationRepository.updateNutritionPlanFailed(
            planId,
            "AI đã chọn thực phẩm không có trong dữ liệu hệ thống. Vui lòng thử lại.",
          );
          return;
        }
      }
    }
    const exclusionViolations = findExclusionViolations(content, excludedFoodKeys);
    if (exclusionViolations.length > 0) {
      logger.error({ jobId: job.id, planId, exclusionViolations }, "Nutrition plan violates declared food exclusions");
      await conversationRepository.updateNutritionPlanFailed(
        planId,
        `Kế hoạch vi phạm thực phẩm đã loại trừ: ${exclusionViolations.slice(0, 3).join(", ")}. Vui lòng thử lại.`,
      );
      return;
    }
    let finalContent = content;
    let nutritionInvariant = validateNutritionPlanInvariants({
      content,
      mealsPerDay,
      allowedFoodIds,
    });
    if (!nutritionInvariant.ok) {
      // Sửa số xác định (không LLM): chỉ co giãn lại số gram của các thực phẩm mà plan đã có để đạt mục tiêu kcal/macro có thẩm quyền. Bất biến, dung sai và loại trừ không đổi: plan đã sửa phải qua CÙNG các kiểm tra bên dưới, nếu không plan vẫn fail closed.
      const foodById = new Map(allowedFoods.map((f) => [String(f.id), f]));
      const repair = repairNutritionPlanQuantities(content, {
        foodById,
        capG: (f) => realisticServingCapG(f.name, f.realisticServingMaxG),
      });
      const repairedInvariant = repair.report.changed
        ? validateNutritionPlanInvariants({ content: repair.content, mealsPerDay, allowedFoodIds })
        : nutritionInvariant;
      const repairedExclusions = repair.report.changed ? findExclusionViolations(repair.content, excludedFoodKeys) : [];
      const repairOk = repairedInvariant.ok && repairedExclusions.length === 0;
      logger.info(
        {
          jobId: job.id,
          planId,
          repairInvoked: true,
          repairSucceeded: repairOk,
          repairedDays: repair.report.repairedDays.length,
          failedDays: repair.report.failedDays.length,
          violationsBefore: [...new Set(nutritionInvariant.violations.map((v) => v.code))],
          before: repair.report.before,
          after: repair.report.after,
          repairMs: repair.report.ms,
        },
        "[nutrition-repair] deterministic quantity repair after invariant failure",
      );
      if (repairOk) {
        finalContent = repair.content;
        nutritionInvariant = repairedInvariant;
      }
    }
    if (!nutritionInvariant.ok) {
      logger.error(
        { jobId: job.id, planId, violations: nutritionInvariant.violations },
        "Nutrition plan failed final deterministic invariants",
      );
      await conversationRepository.updateNutritionPlanFailed(
        planId,
        `Nutrition plan constraint failure: ${[...new Set(nutritionInvariant.violations.map((item) => item.code))].join(", ")}`,
      );
      return;
    }
    // 7. Hoàn tất plan: tên hiển thị tiếng Việt chỉ cho thực phẩm đã tuyển chọn, áp sau mọi kiểm tra theo tên ở trên.
    finalContent = withVietnameseDisplayNames(finalContent, exclusionFilteredFoods);
    // the exclusions this plan was built under travel with it (an "Điều chỉnh" of this plan must keep them)
    if (excludedFoodKeys.length) finalContent = { ...finalContent, excludedFoodKeys: [...new Set(excludedFoodKeys)] };
    await conversationRepository.updateNutritionPlanCompletion(planId, finalContent);
    logger.info(
      { jobId: job.id, planId, userId },
      "Nutrition plan generation completed successfully",
    );

    // 8. Auto-save best-effort (chỉ onboarding bootstrap: xem comment schema ở trên). Không bao giờ ném: plan lúc này đã COMPLETED thành công bất kể bước thêm này có thành công không, và NutritionGoal xác định của người dùng đã làm Nutrition dùng được dù bước này lỗi (quy tắc dự phòng spec §LI).
    if (autoSaveOnComplete) {
      // Tác dụng phụ liên service: không tham gia được transaction DB, nên đây là một lần dò quyền sở hữu best-effort (không phải rào nguyên tử). Lần thử cũ bị dừng ở đây thay vì đẩy nội dung cũ sang fitness-service.
      await assertGenerationLeaseHeld();
      const saved = await autoSaveCompletedNutritionPlan(planId, userId, goal, finalContent, internalSecret);
      // Ý định bền vững (R222-04): dòng operation ghi nhận việc lưu đã được xác nhận. Nếu lần thử này chết hoặc lời gọi lỗi, operation vẫn COMPLETED-chưa-xác-nhận và khôi phục phát lại việc lưu theo kiểu idempotent (fitness-service trả alreadyExists với (user, sourcePlanId) mà nó đã giữ).
      if (saved) await acknowledgeAutoSave();
    }
  } catch (err: any) {
    // Lease hết hạn/bị tiếp quản (do dò lease trước auto-save, hoặc do một lần ghi có rào ném) nghĩa là một lần thử MỚI hơn sở hữu lần thực thi này: lần thử này không được đụng gì tới plan, đặc biệt không bao giờ đổi một plan đã COMPLETED thành FAILED.
    if (err instanceof StaleLeaseError) throw err;
    logger.error(
      { err, jobId: job.id, planId },
      "Nutrition plan generation failed unexpectedly",
    );
    await conversationRepository.updateNutritionPlanFailed(
      planId,
      err.message || "Unknown error",
    );
    throw err;
  }
}

/** Header danh tính cho lời gọi nội bộ. Không cấu hình secret thì header token bị BỎ (không gửi rỗng), như lời gọi axios cũ. */
function serviceHeaders(userId: string, internalSecret: string | undefined): Record<string, string> {
  return { ...(internalSecret ? { "x-internal-token": internalSecret } : {}), "x-user-id": userId };
}

function toDateOnlyString(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * AI Nutrition Cycle Engine (Gymini): đường auto-save chỉ cho onboarding bootstrap (xem comment autoSaveOnComplete của NutritionPlanJobDataSchema). Cố ý cài lại (không import) đúng POST fitness-service mà saveNutritionPlan của plan.controller.ts làm: hàm đó gắn với req/res của Express và luồng validate giữa request
 * không hợp gọn với job nền, và nhân đôi ~20 dòng POST này ít rủi ro hơn refactor một endpoint đã phát hành, người dùng đang dùng để chia sẻ code với worker. Mặc định repeatEnabled=true (khác luồng lưu thủ công, mặc định false): plan đầu được sinh tự động nên tiếp tục cấp bữa ăn quá ngày 7 mà không ai phải để ý và lưu lại.
 *
 * KHÔNG BAO GIỜ ĐƯỢC NÉM: nutrition plan ở trên đã COMPLETED thành công lúc này; để lỗi thoát ra đây sẽ bị catch ngoài của processNutritionPlanJob bắt và đổi sai một plan tốt thành FAILED.
 */
async function autoSaveCompletedNutritionPlan(
  planId: string,
  userId: string,
  goal: string,
  content: NutritionPlanContent,
  internalSecret: string | undefined,
  baseDate: Date = new Date(),
): Promise<boolean> {
  try {
    const startDate = toDateOnlyString(baseDate);
    const endDateObj = new Date(baseDate);
    endDateObj.setDate(endDateObj.getDate() + 6);
    const endDate = toDateOnlyString(endDateObj);

    await requestService({
      service: "fitness",
      method: "POST",
      path: "/nutrition/from-ai-plan",
      timeoutMs: 20000,
      headers: serviceHeaders(userId, internalSecret),
      body: {
        sourcePlanId: planId,
        sourcePlanName: nutritionPlanName(goal),
        goal: content.goal,
        durationWeeks: content.durationWeeks,
        mealsPerDay: content.mealsPerDay,
        startDate,
        endDate,
        repeatEnabled: true,
        forceArchive: false,
        weeklySchedule: content.weeklySchedule,
        dailyCaloriesTarget: content.dailyCaloriesTarget,
        proteinTargetGrams: content.proteinTargetGrams,
        carbTargetGrams: content.carbTargetGrams,
        fatTargetGrams: content.fatTargetGrams,
      },
    });
    logger.info({ planId, userId }, "[nutrition-bootstrap] auto-saved AI plan to NutritionProgram");
    return true;
  } catch (err) {
    logger.warn(
      { err: (err as Error).message, planId, userId },
      "[nutrition-bootstrap] auto-save of completed nutrition plan failed (non-blocking)",
    );
    return false;
  }
}

/**
 * Phát lại khôi phục một auto-save bị lỡ/lỗi cho operation đã COMPLETED (R222-04, ý định bền vững). Chỉ plan đích của epoch của chính operation được phát lại, và chỉ khi plan đó COMPLETED và thuộc actor đã xác minh của operation, nên một lần thực thi cũ không bao giờ đẩy được gì ngoài nội dung đã commit của chính nó.
 * Việc lưu idempotent ở phía sau: UNIQUE (user_id, source_plan_id) + alreadyExists. Trả true khi việc lưu đã được xác nhận.
 */
export async function replayCompletedNutritionAutoSave(op: {
  actorUserId: string;
  targetId: string | null;
}): Promise<boolean> {
  if (!op.targetId) return false;
  const plan: any = await conversationRepository.findNutritionPlanById(op.targetId);
  if (!plan || plan.status !== "COMPLETED" || plan.userId !== op.actorUserId) return false;
  const content = plan.plan as NutritionPlanContent;
  if (!content || !Array.isArray((content as any).weeklySchedule) || (content as any).weeklySchedule.length === 0) return false;
  return autoSaveCompletedNutritionPlan(
    plan.id,
    plan.userId,
    plan.goal,
    content,
    process.env.INTERNAL_SERVICE_SECRET,
  );
}

/** Chạy thử bản dựng xác định (+ sửa số lượng) trên một catalog ứng viên: true khi plan sẽ qua các bất biến. */
function catalogMeetsTargets(params: Parameters<typeof buildNutritionPlanFromTemplate>[0], mealsPerDay: number): { ok: boolean; codes: string[] } {
  const content = buildNutritionPlanFromTemplate({ ...params, template: structuredClone(params.template) });
  const allowedFoodIds = new Set(params.allowedFoods.map((f) => String(f.id)));
  // Cùng cách resolve tên -> id mà đường thật áp trước khi kiểm bất biến (các mục mà bộ dựng chỉ phát ra theo tên).
  const foodByName = new Map(params.allowedFoods.map((f) => [normalizeFoodName(f.name), f]));
  for (const day of content.weeklySchedule) for (const meal of day.meals) for (const item of meal.items) {
    if (item.foodId && allowedFoodIds.has(String(item.foodId))) continue;
    const matched = foodByName.get(normalizeFoodName(item.name));
    if (matched) { item.foodId = matched.id; item.name = matched.name; }
  }
  const first = validateNutritionPlanInvariants({ content, mealsPerDay, allowedFoodIds });
  if (first.ok) return { ok: true, codes: [] };
  const repair = repairNutritionPlanQuantities(content, {
    foodById: new Map(params.allowedFoods.map((f) => [String(f.id), f])),
    capG: (f) => realisticServingCapG(f.name, f.realisticServingMaxG),
  });
  const after = repair.report.changed ? validateNutritionPlanInvariants({ content: repair.content, mealsPerDay, allowedFoodIds }) : first;
  return { ok: after.ok, codes: [...new Set(after.violations.map((v) => v.code))] };
}

function normalizeFoodName(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function buildCompactNutritionTemplatePrompt(params: {
  goal: string;
  mealsPerDay: number;
  dailyCaloriesTarget?: number;
  dietPreference?: string;
  budgetLevel?: string;
  cuisineCountry?: string;
  vietnameseRegion?: string;
  restrictions?: string[];
  allowedFoods: AiFood[];
  userRequest?: string;
  weightKg?: number;
  bodyFatPct?: number;
}): string {
  const userRequestLine = params.userRequest?.trim()
    ? `Yêu cầu riêng của người dùng (PHẢI tuân theo khi chọn món và chia bữa, nhưng KHÔNG được làm sai mục tiêu calo/ngày ở trên): ${params.userRequest.trim().slice(0, 500)}`
    : "";
  const {
    goal,
    mealsPerDay,
    dailyCaloriesTarget,
    dietPreference,
    budgetLevel,
    cuisineCountry,
    vietnameseRegion,
    restrictions,
    allowedFoods,
    weightKg,
    bodyFatPct,
  } = params;
  const foodsForPrompt = allowedFoods
    .slice(0, 35)
    .map(
      (food) =>
        `${food.id} | ${food.name} | ${food.calories}kcal | P${food.protein} | C${food.carbs} | F${food.fat ?? food.fats ?? 0}`,
    )
    .join("\n");

  const physicalContext =
    weightKg || bodyFatPct
      ? `Thông tin cơ thể thực tế: cân nặng ${weightKg ?? "?"}kg${bodyFatPct != null ? `, mỡ ${bodyFatPct}%` : ""}.`
      : "";

  // Tách ghi chú ngữ cảnh người dùng khỏi các restriction khác
  const userContextNotes = (restrictions ?? []).filter((r) =>
    r.startsWith("[Dữ liệu cá nhân]"),
  );
  const realRestrictions = (restrictions ?? []).filter(
    (r) => !r.startsWith("[Dữ liệu cá nhân]"),
  );
  const userCtxBlock =
    userContextNotes.length > 0 ? userContextNotes.join("\n") : "";
  const cuisine = cuisineLabel(cuisineCountry);
  const regionLine = vietnameseRegionPromptLine(vietnameseRegion, cuisineCountry);

  return `Bạn là chuyên gia dinh dưỡng. Hãy tạo MẪU 1 NGÀY ăn uống cho mục tiêu "${goal}".

${physicalContext}
${userCtxBlock}

Mục tiêu calo/ngày: ${dailyCaloriesTarget ?? 2200}.
Số bữa trong ngày: ${mealsPerDay}.
Sở thích/chế độ: ${dietPreference || "không có"}.
Quốc gia/phong cách ẩm thực ưu tiên: ${cuisine || "không có"}. Nếu có, ưu tiên tên bữa và phối món theo phong cách này nhưng chỉ dùng foodId thật trong danh sách.
${regionLine}
Ngân sách: ${budgetLevel || "bình thường"}.
Hạn chế: ${realRestrictions.join("; ") || "không có"}.
${userRequestLine}

CHỈ được dùng foodId trong DB dưới đây:
${foodsForPrompt}

Yêu cầu:
- Trả về đúng ${mealsPerDay} meals.
- Mỗi meal có 1 item chính, foodId phải là id thật trong danh sách.
- Không tạo đủ 7 ngày. Chỉ tạo template 1 ngày thật ngắn.
- Chỉ trả về JSON object, không markdown.

JSON:
{
  "meals": [
    {
      "mealType": "BREAKFAST",
      "title": "Bữa sáng giàu protein",
      "items": [
        { "foodId": "${allowedFoods[0]?.id ?? ""}", "quantity": 150, "note": "Dễ chuẩn bị" }
      ]
    }
  ],
  "nutritionNotes": ["Ưu tiên đủ protein và chia đều năng lượng trong ngày."]
}`;
}

export function parseNutritionTemplate(
  raw: string,
): { ok: true; template: NutritionTemplate } | { ok: false; reason: string } {
  const parsed = safeParseJsonCandidate(raw);
  if (!parsed || typeof parsed !== "object") {
    return { ok: false, reason: "Invalid JSON template" };
  }

  const source = parsed as Record<string, any>;
  const meals = Array.isArray(source.meals) ? source.meals : [];
  if (meals.length === 0) {
    return {
      ok: false,
      reason: "Nutrition template contains no meals",
    };
  }

  return {
    ok: true,
    template: {
      meals: meals.map((meal: any, index: number) => ({
        mealType: normalizeMealType(meal?.mealType, index),
        title:
          typeof meal?.title === "string" && meal.title.trim()
            ? meal.title.trim()
            : defaultMealTitle(index),
        items: Array.isArray(meal?.items)
          ? meal.items.map((item: any) => ({
              foodId:
                typeof item?.foodId === "string"
                  ? item.foodId.trim()
                  : undefined,
              quantity: Number.isFinite(Number(item?.quantity))
                ? Number(item.quantity)
                : undefined,
              note: typeof item?.note === "string" ? item.note : undefined,
            }))
          : [],
      })),
      nutritionNotes: Array.isArray(source.nutritionNotes)
        ? source.nutritionNotes.filter((note: any) => typeof note === "string")
        : undefined,
    },
  };
}

// Part 6 hardening
// Nguyên nhân gốc của lỗi "150g soy isolate / 180g egg white powder / 162g Parmesan / 120g dried salmon mỗi ngày": proteinFoods bên dưới được sắp THUẦN theo mật độ protein trên calo, thứ về cấu trúc luôn xếp món cô đặc/chế biến (isolate, phô mai cứng, cá khô, bột) trên thực phẩm nguyên (gà, đậu hũ, cá), và clampQuantity() cũ áp một trần phẳng 50-260g cho mọi thực phẩm bất kể loại,
// nên một món đặc xếp cao có thể hợp lệ được cho ăn với khẩu phần thực tế của ức gà. Đây là bản sửa phòng thủ nhiều lớp bên trên danh sách loại trừ theo từ khoá của chính fitness-service (đã cố lọc "protein powder"/"dried"/"isolate" theo tên nhưng không bắt hết biến thể tên USDA kỹ thuật, và không áp trần nào cho thực phẩm nguyên nhưng đặc như phô mai cứng hay hạt).
const SERVING_CAP_RULES: Array<{ pattern: RegExp; capG: number }> = [
  // Phô mai cứng/ủ lâu: khẩu phần thực tế là lượng để trang trí, không phải món chính.
  { pattern: /parmesan|hard cheese|cheese, ?(parmesan|romano|grana)/i, capG: 40 },
  { pattern: /\bcheese\b/i, capG: 60 },
  // Hạt/quả hạch: nhiều calo và chất béo; khẩu phần thực tế là một nắm.
  { pattern: /\b(nuts?|seeds?|almond|peanut|cashew|walnut|pistachio|soy nuts?)\b/i, capG: 35 },
  // Thịt/cá khô/jerky lọt qua bộ lọc loại trừ theo tên.
  { pattern: /\bdried\b|jerky|smoked (fish|meat|salmon|beef)/i, capG: 40 },
  // Mọi bột/isolate/concentrate lọt qua bộ lọc loại trừ.
  { pattern: /powder|isolate|concentrate/i, capG: 40 },
  // Dầu/mỡ: nguyên liệu nấu, không phải một "khẩu phần" thực phẩm.
  { pattern: /\boil\b|butter(?!milk)|ghee|lard/i, capG: 20 },
  // Lòng trắng trứng (lỏng/tươi): giới hạn trên thực tế (~5-6 quả trứng lớn).
  { pattern: /egg white/i, capG: 200 },
];
const DEFAULT_SERVING_CAP_G = 250;

export function realisticServingCapG(
  foodName: string,
  dbCapG?: number | null,
): number {
  // Ưu tiên giá trị thật theo từng thực phẩm từ bảng Food của fitness-service (migration 20260819000000_add_food_serving_metadata) khi có: đó là dữ liệu backfill thật, không phải regex đoán chỉ theo tên. Các luật từ khoá theo tên bên dưới vẫn là dự phòng cho thực phẩm mà migration không phân loại (food_form/realistic_serving_max_g đều null)
  // hoặc cho nơi gọi (test, đường code khác) chỉ có tên.
  if (dbCapG != null && Number.isFinite(dbCapG) && dbCapG > 0) return dbCapG;
  for (const rule of SERVING_CAP_RULES) {
    if (rule.pattern.test(foodName)) return rule.capG;
  }
  return DEFAULT_SERVING_CAP_G;
}

export function buildNutritionPlanFromTemplate(params: {
  goal: string;
  mealsPerDay: number;
  dailyCaloriesTarget?: number;
  template: NutritionTemplate;
  allowedFoods: AiFood[];
  cuisineCountry?: string;
  vietnameseRegion?: string;
  proteinTargetG?: number;
  carbTargetG?: number;
  fatTargetG?: number;
}): NutritionPlanContent {
  const {
    goal,
    mealsPerDay,
    dailyCaloriesTarget,
    template,
    allowedFoods,
    cuisineCountry,
    vietnameseRegion,
    proteinTargetG,
    carbTargetG,
    fatTargetG,
  } = params;
  const cuisine = cuisineLabel(cuisineCountry);
  const regionLabel = describeVietnameseRegionPreference(vietnameseRegion, cuisineCountry);
  const regionNote = regionLabel
    ? `Ưu tiên khẩu vị món Việt theo vùng miền: ${regionLabel}.`
    : null;
  const targetCalories = dailyCaloriesTarget ?? 2200;
  const allowedById = new Map(allowedFoods.map((food) => [food.id, food]));
  // Các helper chọn có nhận biết realisticServingCapG(), định nghĩa sớm để MỌI pool ứng viên theo vai trò (protein/carb/fat, và cả gợi ý wantedFood của chính LLM bên dưới) được sàng bằng chúng: thực phẩm bị chặn ở khẩu phần thực tế rất nhỏ (khô/hun khói/bột/phô mai/dầu) không thể đóng góp macro cỡ bữa ăn dù tính kích cỡ thế nào,
  // nên việc ưu tiên thực phẩm nguyên thân thiện với trần phải xảy ra lúc CHỌN cho mọi vai trò, không chỉ một số.
  const CAP_FRIENDLY_THRESHOLD_G = 100;
  function isCapFriendly(food: AiFood): boolean {
    return (
      realisticServingCapG(food.name, food.realisticServingMaxG) >=
      CAP_FRIENDLY_THRESHOLD_G
    );
  }
  /**
   * Chọn tầng đầu tiên (theo thứ tự ưu tiên) có BẤT KỲ ứng viên nào. Độ chính xác macro là bất biến cứng (validateNutritionPlanInvariants từ chối cả plan khi lệch); đa dạng trong tuần là phần thêm xếp lên qua chỉ số luân phiên bên dưới, dùng số lượng mà tầng được chọn có, nên tính đúng không bao giờ chờ một pool ứng viên lớn mới được áp.
   * Chỉ khi một tầng hoàn toàn RỖNG mới rơi sang tầng lỏng hơn kế tiếp, và cuối cùng tới tập chưa lọc đầy đủ để catalog hạn chế không bao giờ rỗng.
   */
  function preferredPool(all: AiFood[], tiers: Array<(f: AiFood) => boolean>): AiFood[] {
    for (const predicate of tiers) {
      const pool = all.filter(predicate);
      if (pool.length > 0) return pool;
    }
    return all;
  }
  // Sửa nguyên nhân gốc, tìm thấy qua catalog USDA 13k dòng THẬT (danh sách ví dụ tuyển chọn không bao giờ lộ ra): sắp thuần theo mật độ protein trên calo về cấu trúc xếp món cô đặc/chế biến (khô, hun khói, bột) lên đầu: đúng lỗi "isolate/Parmesan/dried salmon" mà các trần khẩu phần của cả plan sinh ra để chặn,
  // nên ngay cả pool của chính vai trò PROTEIN cũng phải ưu tiên ứng viên thân thiện với trần trước; nếu không, một món bị chặn trần thành nút cổ chai protein dù phần còn lại của phép tính kích cỡ có tính đúng đến đâu.
  const proteinFoodsAll = allowedFoods
    .filter((food) => food.protein >= 15)
    .sort(
      (a, b) =>
        b.protein / Math.max(1, b.calories) -
        a.protein / Math.max(1, a.calories),
    );
  // Mọi pool vai trò bên dưới được lọc theo macro/khẩu phần trước, rồi SẮP THEO ẩm thực/vùng miền đã chọn, để các ứng viên
  // đầu tiên của vòng xoay là món của ẩm thực đó (xem cuisinePreferenceScorer).
  const preference = cuisinePreferenceScorer(cuisineCountry, vietnameseRegion);
  const proteinFoods = orderByPreference(preferredPool(proteinFoodsAll, [isCapFriendly]), preference);
  // Sắp các ứng viên vai trò carb/fat THUẦN theo mật độ carb/fat (không quan tâm chúng cũng mang bao nhiêu protein) thường chọn trúng thực phẩm vốn là nguồn protein đáng kể (ví dụ cá béo cho "vai trò fat"), cộng dồn với thực phẩm vai trò protein và vượt mục tiêu protein thật trong ngày dù đã có bản sửa trừ protein ngẫu nhiên bên dưới.
  // Ưu tiên ứng viên ÍT protein cho hai vai trò này khi có đủ; không thì rơi về tập sắp theo mật độ đầy đủ để catalog hạn chế (ví dụ không sữa) không bao giờ rỗng.
  const LOW_PROTEIN_THRESHOLD_G_PER_100G = 10;
  // calories >= 30 (không phải >= 100, ngưỡng cũ): sàn >=100kcal/100g loại lặng lẽ các nguồn carb thực phẩm nguyên phổ biến có mật độ calo tự nhiên thấp hơn ngũ cốc: chuối (~89), khoai lang (~90), hầu hết trái cây và rau củ nhiều tinh bột: chỉ để lại món đặc/chế biến (cũng xếp cao hơn về mật độ carb nên vướng bộ lọc thân thiện với trần bên dưới) làm ứng viên thật.
  // Các thứ không phải thực phẩm thật (gia vị) vẫn bị lọc bởi sàn carbs >= 20 và DEFAULT_SERVING_CAP_G giới hạn mọi trường hợp cực đoan còn sót.
  const carbFoodsAll = allowedFoods
    .filter((food) => food.carbs >= 20 && food.calories >= 30)
    .sort(
      (a, b) =>
        b.carbs / Math.max(1, b.calories) -
        a.carbs / Math.max(1, a.calories),
    );
  // Món chính đã tuyển chọn thật sự cung cấp được lượng carb của bữa này trong khẩu phần thực tế đứng đầu (cơm 350 g ≈ 99 g carb; chuối bị chặn 200 g thì không): nếu không, một ngày 2370 kcal / 3 bữa chọn chuối + khoai theo mật độ, vẫn thiếu ~11% carb và rơi về catalog không tuyển chọn (test/ai-quality-eval, 2026-11-08).
  // Chỉ áp khi có thực phẩm tuyển chọn, nên catalog khác giữ thứ tự cũ.
  const carbNeedPerMeal = carbTargetG && mealsPerDay > 0 ? carbTargetG / mealsPerDay : undefined;
  const carbFoods = orderByPreference(preferredPool(carbFoodsAll, [
    (f) => !!f.curated && carbNeedPerMeal !== undefined && f.protein < LOW_PROTEIN_THRESHOLD_G_PER_100G
      && (f.carbs * realisticServingCapG(f.name, f.realisticServingMaxG)) / 100 >= 0.85 * carbNeedPerMeal,
    (f) => f.protein < LOW_PROTEIN_THRESHOLD_G_PER_100G && isCapFriendly(f),
    (f) => f.protein < LOW_PROTEIN_THRESHOLD_G_PER_100G,
    isCapFriendly,
  ]), preference);
  const fatFoodsAll = allowedFoods
    .filter((food) => (food.fat ?? food.fats ?? 0) >= 8)
    .sort(
      (a, b) =>
        (b.fat ?? b.fats ?? 0) / Math.max(1, b.calories) -
        (a.fat ?? a.fats ?? 0) / Math.max(1, a.calories),
    );
  const fatFoods = orderByPreference(preferredPool(fatFoodsAll, [
    (f) => f.protein < LOW_PROTEIN_THRESHOLD_G_PER_100G && isCapFriendly(f),
    (f) => f.protein < LOW_PROTEIN_THRESHOLD_G_PER_100G,
    isCapFriendly,
  ]), preference);
  const fallbackFoods = allowedFoods.length > 0 ? allowedFoods : proteinFoods;
  // Rau tuyển chọn (ít năng lượng, ít béo; trái cây loại theo tên) cho món ăn kèm bữa trưa/tối bên dưới.
  const VEGETABLE_SIDE_G = 150, VEG_ROTATION = 8;
  const vegetableFoods = orderByPreference(allowedFoods.filter((f) => f.curated && f.calories <= 45 && (f.fat ?? f.fats ?? 0) < 1 && f.protein < 4.5 && f.carbs <= 9
    && !/\b(watermelon|pummelo|papaya|orange|apple|mango|grape|pineapple|banana|guava|melon|berr)/i.test(f.name)), preference);

  // Sửa nguyên nhân gốc: số lượng từng được tính từ phần trăm calo theo vai trò CỐ ĐỊNH (chính=5%, phụ=70%, thứ ba=25% calo bữa) bất kể mục tiêu gram protein/carb/fat thật được yêu cầu. Với mục tiêu protein cao (ví dụ 200g protein / 3200 kcal = 25% calo từ protein) điều này để plan vượt mục tiêu protein thật ~45%+: bị dung sai 35% của
  // validateNutritionPlanInvariants bắt và từ chối đúng (status=FAILED), nhưng nghĩa là pipeline có thể liên tục không tạo được plan dùng được cho mọi yêu cầu protein cao thật sự, đúng kịch bản tăng cơ mà tính năng này sinh ra để phục vụ. Nay số lượng được tính trực tiếp từ mục tiêu GRAM MACRO thật của từng bữa (protein/carb/fat), không phải phần trăm calo: đúng thứ plan phải đạt.
  const finalProteinTargetGrams =
    proteinTargetG ?? Math.round((targetCalories * 0.3) / 4);
  const finalCarbTargetGrams =
    carbTargetG ?? Math.round((targetCalories * 0.45) / 4);
  const finalFatTargetGrams = fatTargetG ?? Math.round((targetCalories * 0.25) / 9);
  const proteinPerMeal = finalProteinTargetGrams / mealsPerDay;
  const carbPerMeal = finalCarbTargetGrams / mealsPerDay;
  const fatPerMeal = finalFatTargetGrams / mealsPerDay;

  /**
   * Số gram `food` cần để cung cấp `targetGrams` của macro đã cho, ví dụ macroTargetQuantity(chicken, 30, "protein") -> bao nhiêu gram gà cho ~30g protein. Rơi về 100g trung tính khi thực phẩm không có macro đó (tránh chia cho 0 / lượng khổng lồ vô nghĩa khi cố đạt mục tiêu từ thực phẩm không cung cấp được:
   * phần chọn ứng viên dự phòng theo loại ở trên đã cố tránh trường hợp này, đây chỉ là sàn an toàn).
   */
  function macroTargetQuantity(
    food: AiFood,
    targetGrams: number,
    macroField: "protein" | "carbs" | "fat",
  ): number {
    const amountPer100g =
      macroField === "fat" ? (food.fat ?? food.fats ?? 0) : food[macroField];
    const perGram = amountPer100g / 100;
    if (!Number.isFinite(perGram) || perGram <= 0) return 100;
    return targetGrams / perGram;
  }

  /** pool[start % n] within the first 6 candidates, skipping foods already used as a main today. */
  function pickRotating(pool: AiFood[], start: number, used: Set<string>): AiFood | undefined {
    const n = Math.max(1, Math.min(6, pool.length)); // 6 = DIVERSITY_POOL_SIZE (declared per meal below)
    for (let k = 0; k < n; k += 1) {
      const food = pool[(start + k) % n];
      if (food && !used.has(food.id)) return food;
    }
    return pool[start % n];
  }

  const weeklySchedule = Array.from({ length: 7 }, (_, dayIndex) => {
    const usedPrimaryToday = new Set<string>();
    const meals = Array.from({ length: mealsPerDay }, (_, mealIndex) => {
      const templateMeal = template.meals[mealIndex] ?? template.meals[0];
      const wantedFoodId = templateMeal?.items?.[0]?.foodId;
      const wantedFood = wantedFoodId ? allowedById.get(wantedFoodId) : undefined;
      // Part 6 hardening: xoay vòng qua pool rộng hơn (top 6, không phải top 3) ứng viên cho mỗi loại macro để cùng 2-3 thực phẩm giàu protein không lặp lại ở mọi bữa trong cả 7 ngày: plan lỗi 448g-protein/ngày ban đầu được dựng từ đúng 3 món lặp lại.
      const DIVERSITY_POOL_SIZE = 6;
      // Thực phẩm LLM gợi ý chỉ được dùng làm món chính khi nó thật sự đóng góp được protein cỡ bữa ăn: cùng bộ sàng thân thiện với trần như pool proteinFoods xác định ở trên, nếu không một món khô/hun khói/bột do LLM gợi ý lặng lẽ thành nút cổ chai protein của cả bữa, dù phần còn lại của phép tính kích cỡ tính đúng đến đâu (lỗi thật mà cả phép kiểm này sinh ra để đóng).
      const wantedFoodUsable =
        wantedFood && wantedFood.protein >= 15 && isCapFriendly(wantedFood)
          ? wantedFood
          : undefined;
      // Week rotation (REAL HTTP 2026-12-06: lunch was tilapia + white rice + olive oil on all 7 days, breakfast rice
      // noodles + soybean oil on all 7). Two causes, both fixed here:
      // - The LLM writes a ONE-day template; its suggested food used to be honored for that meal on every day. It is now
      //   honored on day 1 and joins the rotation pool for the other days.
      // - The carb/fat index was (day * mealsPerDay + meal) % n: with a 3-food pool and 3 meals a day that is always
      //   `meal`, so each meal got the same food all week. (day + meal) % n changes a meal's food every day for any n >= 2
      //   and keeps the meals of one day on different foods when n >= mealsPerDay.
      const rotation = dayIndex + mealIndex;
      const proteinPool = wantedFoodUsable
        ? [wantedFoodUsable, ...proteinFoods.filter((f) => f.id !== wantedFoodUsable.id)]
        : proteinFoods;
      const primary =
        (dayIndex === 0 ? wantedFoodUsable : undefined) ??
        pickRotating(proteinPool, rotation, usedPrimaryToday) ??
        fallbackFoods[rotation % Math.max(1, fallbackFoods.length)];
      usedPrimaryToday.add(primary.id);
      const secondary =
        carbFoods[rotation % Math.max(1, Math.min(DIVERSITY_POOL_SIZE, carbFoods.length))] ??
        fallbackFoods[(rotation + 1) % Math.max(1, fallbackFoods.length)];
      const tertiary =
        // Different day stride from the carb role, so a carb is not always paired with the same fat (bún + dầu ô liu every time).
        fatFoods[(2 * dayIndex + mealIndex + 1) % Math.max(1, Math.min(DIVERSITY_POOL_SIZE, fatFoods.length))] ?? secondary;

      // Thứ tự tính kích cỡ có ý nghĩa: phụ (vai trò carb) và thứ ba (vai trò fat) được tính TRƯỚC, chỉ từ mục tiêu carb/fat, và được giới hạn ngay vào cái sẽ THỰC SỰ được phục vụ: trần/sàn khẩu phần thực tế được áp ngay tại đây, không hoãn. Thực phẩm nguyên không bao giờ là macro thuần: món vai trò fat như cá hồi cũng mang protein thật,
      // món vai trò carb có thể mang một ít, nên phần protein NGẪU NHIÊN của chúng được trừ khỏi cái mà món chính (vai trò protein) còn phải cung cấp.
      //
      // Sửa nguyên nhân gốc (tìm thấy qua catalog USDA 13k dòng thật, sau bản sửa đa dạng catalog ở trên): việc trừ protein ngẫu nhiên này phải tính từ số lượng phụ/thứ ba ĐÃ GIỚI HẠN (sau trần), không từ mục tiêu thô trước trần. Món vai trò carb thường cần số lượng thô lớn để tự đạt carbPerMeal (ví dụ một loại mứt trái cây mật độ carb vừa phải): số lượng thô đó có thể mang
      // nhiều "protein ngẫu nhiên" trên giấy, khiến món chính bị cắt bớt để bù cho protein mà rồi không bao giờ được phục vụ khi trần cắt khẩu phần thật xuống. Lượt co tỷ lệ cuối của bản trước là sửa triệu chứng cho chiều ngược lại (vượt) xây trên cùng cách tính số lượng thô sai đó, và cả việc vượt lẫn thiếu này đều là hệ quả trực tiếp của việc ghi có một khẩu phần không bao giờ lên đĩa.
      // Món rau ăn kèm bữa trưa/tối từ thực phẩm hằng ngày đã tuyển chọn (test/ai-quality-eval 2026-11-08: plan không có rau nào). Carb/protein của nó được trừ khỏi mục tiêu của bữa này TRƯỚC khi các vai trò khác được tính kích cỡ, nên tổng ngày vẫn đạt mục tiêu. Catalog không có rau tuyển chọn -> không có món kèm (hành vi trước).
      const mealTypeHere = normalizeMealType(templateMeal?.mealType, mealIndex);
      const vegetable = (mealTypeHere === "LUNCH" || mealTypeHere === "DINNER") && vegetableFoods.length
        ? vegetableFoods[(dayIndex * mealsPerDay + mealIndex) % Math.min(VEG_ROTATION, vegetableFoods.length)]
        : undefined;
      const vegetableQuantity = vegetable ? Math.min(VEGETABLE_SIDE_G, realisticServingCapG(vegetable.name, vegetable.realisticServingMaxG)) : 0;
      const vegCarbs = vegetable ? (vegetableQuantity / 100) * vegetable.carbs : 0;
      const vegProtein = vegetable ? (vegetableQuantity / 100) * vegetable.protein : 0;
      const rawSecondaryQuantity =
        secondary.id === primary.id
          ? 0
          : macroTargetQuantity(secondary, Math.max(0, carbPerMeal - vegCarbs), "carbs");
      const rawTertiaryQuantity =
        tertiary.id === primary.id || tertiary.id === secondary.id
          ? 0
          : macroTargetQuantity(tertiary, fatPerMeal, "fat");
      // rawSecondaryQuantity/rawTertiaryQuantity cố ý đúng bằng 0 khi vai trò đó trùng một thực phẩm đã dùng (xem trên): applyServingBounds luôn nâng một số lượng lên sàn của loại, nên KHÔNG được gọi trong trường hợp đó, nếu không ý định "bỏ vai trò trùng này" bị phá lặng lẽ và cùng một thực phẩm xuất hiện hai lần trong một bữa.
      const secondaryQuantity =
        rawSecondaryQuantity === 0
          ? 0
          : applyServingBounds(rawSecondaryQuantity, secondary);
      const tertiaryQuantity =
        rawTertiaryQuantity === 0
          ? 0
          : applyServingBounds(rawTertiaryQuantity, tertiary, 10);
      const incidentalProteinFromOtherRoles =
        (secondaryQuantity / 100) * secondary.protein +
        (tertiaryQuantity / 100) * tertiary.protein +
        vegProtein;
      const remainingProteinTarget = Math.max(
        0,
        proteinPerMeal - incidentalProteinFromOtherRoles,
      );
      const rawPrimaryQuantity = macroTargetQuantity(
        primary,
        remainingProteinTarget,
        "protein",
      );
      const primaryQuantity = applyServingBounds(
        rawPrimaryQuantity,
        primary,
        10,
      );
      const items = [
        buildMealItem(primary, primaryQuantity, templateMeal?.items?.[0]?.note),
        ...(secondaryQuantity > 0
          ? [
              buildMealItem(
                secondary,
                secondaryQuantity,
                "Bổ sung năng lượng và vi chất",
              ),
            ]
          : []),
        ...(tertiaryQuantity > 0
          ? [
              buildMealItem(
                tertiary,
                tertiaryQuantity,
                "Bổ sung chất béo và năng lượng theo mục tiêu macro",
              ),
            ]
          : []),
        ...(vegetable && vegetableQuantity > 0 ? [buildMealItem(vegetable, vegetableQuantity, "Rau xanh — chất xơ và vi chất")] : []),
      ];

      const totals = sumItems(items);
      return {
        mealType: normalizeMealType(templateMeal?.mealType, mealIndex),
        title: templateMeal?.title || defaultMealTitle(mealIndex),
        calories: totals.calories,
        protein: totals.protein,
        carbs: totals.carbs,
        fat: totals.fat,
        items,
      };
    });

    const totals = sumMeals(meals);
    return {
      dayNumber: dayIndex + 1,
      title: `Ngày ${dayIndex + 1}`,
      totalCalories: totals.calories,
      protein: totals.protein,
      carbs: totals.carbs,
      fat: totals.fat,
      meals,
    };
  });

  return {
    goal,
    durationWeeks: 1,
    mealsPerDay,
    dailyCaloriesTarget: targetCalories,
    proteinTargetGrams: finalProteinTargetGrams,
    carbTargetGrams: finalCarbTargetGrams,
    fatTargetGrams: finalFatTargetGrams,
    weeklySchedule,
    generalNotes: template.nutritionNotes?.length
      ? [
          ...template.nutritionNotes,
          ...(regionNote ? [regionNote] : []),
          ...(cuisine ? [`Ưu tiên phong cách ẩm thực: ${cuisine}.`] : []),
        ]
      : [
          ...(regionNote ? [regionNote] : []),
          ...(cuisine ? [`Ưu tiên phong cách ẩm thực: ${cuisine}.`] : []),
          "Ưu tiên đủ protein, chia đều năng lượng trong ngày và điều chỉnh khẩu phần theo tiến độ thực tế.",
        ],
  };
}

function buildMealItem(food: AiFood, quantity: number, notes?: string) {
  const factor = quantity / 100;
  return {
    foodId: food.id,
    name: food.name,
    quantity,
    unit: "g",
    calories: Math.max(0, Math.round(food.calories * factor)),
    protein: roundMacro(food.protein * factor),
    carbs: roundMacro(food.carbs * factor),
    fat: roundMacro((food.fat ?? food.fats ?? 0) * factor),
    notes,
  };
}

/**
 * Áp giới hạn khẩu phần thực tế theo loại (Part 6) lên một số lượng thô, bất kể số lượng đó được tính thế nào. minimumQuantity được chặn vào trần trước, để một loại bị chặn chặt (ví dụ dầu 20g) không bao giờ bị ép ngược lên sàn chung 50g.
 */
export function applyServingBounds(
  quantity: number,
  food: AiFood,
  minimumQuantity = 50,
): number {
  const cap = realisticServingCapG(food.name, food.realisticServingMaxG);
  const floor = Math.min(minimumQuantity, cap);
  return Math.max(floor, Math.min(cap, Math.round(quantity)));
}

export function clampQuantity(
  candidate: unknown,
  food: AiFood,
  targetCalories: number,
  minimumQuantity = 50,
): number {
  const calculated =
    food.calories > 0 ? (targetCalories / food.calories) * 100 : 120;
  const requested = Number(candidate);
  const boundedRequest =
    Number.isFinite(requested) && requested > 0 ? requested : calculated;
  const quantity =
    Math.abs(boundedRequest - calculated) > 80 ? calculated : boundedRequest;
  return applyServingBounds(quantity, food, minimumQuantity);
}

function sumItems(items: ReturnType<typeof buildMealItem>[]) {
  return items.reduce(
    (total, item) => ({
      calories: total.calories + item.calories,
      protein: roundMacro(total.protein + item.protein),
      carbs: roundMacro(total.carbs + item.carbs),
      fat: roundMacro(total.fat + item.fat),
    }),
    { calories: 0, protein: 0, carbs: 0, fat: 0 },
  );
}

function sumMeals(
  meals: Array<{
    calories: number;
    protein: number;
    carbs: number;
    fat: number;
  }>,
) {
  return meals.reduce(
    (total, meal) => ({
      calories: total.calories + meal.calories,
      protein: roundMacro(total.protein + meal.protein),
      carbs: roundMacro(total.carbs + meal.carbs),
      fat: roundMacro(total.fat + meal.fat),
    }),
    { calories: 0, protein: 0, carbs: 0, fat: 0 },
  );
}

function roundMacro(value: number): number {
  return Math.round(value * 10) / 10;
}

function normalizeMealType(
  value: unknown,
  index: number,
): "BREAKFAST" | "LUNCH" | "DINNER" | "SNACK" {
  const normalized = typeof value === "string" ? value.toUpperCase() : "";
  if (
    normalized === "BREAKFAST" ||
    normalized === "LUNCH" ||
    normalized === "DINNER" ||
    normalized === "SNACK"
  ) {
    return normalized;
  }
  return (
    (["BREAKFAST", "LUNCH", "DINNER", "SNACK", "SNACK", "SNACK"] as const)[
      index
    ] ?? "SNACK"
  );
}

function defaultMealTitle(index: number): string {
  return (
    ["Bữa sáng", "Bữa trưa", "Bữa tối", "Bữa phụ"][index] ?? `Bữa ${index + 1}`
  );
}
