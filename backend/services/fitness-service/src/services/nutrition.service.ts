// Service dinh dưỡng: nhật ký ăn (NutritionLog), NutritionGoal (nguồn chuẩn của calo/macro), NutritionProgram (thực đơn suy ra từ goal
// qua sourceGoalId), hoàn thành bữa ăn, tổng hợp theo ngày và gợi ý/thay thế món. Số "đã ăn" luôn tính một chỗ (getDailyTask).
import { localizeProgramFoods, planItemDisplayName } from "../utils/localizeFood";
import { nutritionRepository } from "../repositories/nutrition.repository";
import type { CreateNutritionDto } from "../models/fitness.models";
import type { UpsertNutritionGoalDto } from "../models/fitness.models";
import { checkNutritionGoalMacroConsistency, assertCalorieFloor } from "./nutrition-goal-macro-validator";
import { nutritionGoalPlanConsistencyService } from "./nutrition-goal-plan-consistency.service";
import { buildFoodSuggestions, dietaryPreferenceToVegetarianMode, type BudgetLevel } from "./nutrition-food-suggestion.engine";
import { findFoodSubstitute, type SubstituteMode } from "./nutrition-food-substitution.engine";
import { isVietnameseRegion } from "../config/vietnamese-region-food.config";
import { fetchUserProfile } from "../clients/user.client";

const DEFAULT_NUTRITION_GOAL = {
  calories: 2000,
  protein: 150,
  carbs: 200,
  fat: 65,
  waterMl: null as number | null,
  goalMode: "RECOMMENDED" as const,
};

const PLAN_TO_LOG_MEAL_TYPE: Record<string, string> = {
  BREAKFAST: "breakfast",
  LUNCH: "lunch",
  DINNER: "dinner",
  SNACK: "snack",
};

function roundMacro(value: number) {
  return Math.round(value * 10) / 10;
}

function sumNutritionItems(items: any[]) {
  return items.reduce(
    (sum, item) => {
      sum.calories += Number(item.calories ?? 0);
      sum.protein += Number(item.proteinGrams ?? item.protein ?? 0);
      sum.carbs += Number(item.carbGrams ?? item.carbs ?? 0);
      sum.fat += Number(item.fatGrams ?? item.fat ?? item.fats ?? 0);
      return sum;
    },
    { calories: 0, protein: 0, carbs: 0, fat: 0 },
  );
}

/**
 * Phát hiện 2026-09-07 (việc thay thế món do AI agent): addMealItem/
 * updateMealItem/deleteMealItem đều chỉ ghi một dòng NutritionProgramMealItem
 * mà không cập nhật các cột tổng của NutritionProgramMeal.calories/proteinGrams/
 * carbGrams/fatGrams hay NutritionProgramDay.totalCalories/... — nên mọi lần sửa
 * (thủ công, hoặc qua action thay thế món mới của AI) để các tổng đã lưu bị cũ,
 * trong khi frontend (CurrentNutritionProgram.tsx, NutritionPage.tsx) hiển thị
 * thẳng các field đã lưu đó, không cộng lại phía client. Đây là lỗ hổng thật, có
 * sẵn từ trước, độc lập với tính năng agent — chỉ là nó sẽ bị lộ ra ngay.
 *
 * Lúc TẠO plan (createProgramFromPlan bên dưới) tổng ngày/bữa được tin nguyên văn
 * từ payload do AI sinh thay vì cộng lại — một lựa chọn có chủ ý "tin nguồn, nó đã
 * tính rồi" cho riêng đường đó. Mọi lần sửa SAU khi tạo phá vỡ sự tin cậy ấy, nên
 * phải tính lại từ các item thật, không để cũ hay sao chép lại từ request sửa.
 *
 * Gọi trong cùng transaction với thay đổi item đã kích hoạt nó, truyền mealId của
 * bữa vừa đổi item — tính lại bữa đó từ các item hiện có, rồi tính lại ngày của bữa
 * đó từ TẤT CẢ các bữa hiện hành của ngày.
 */
async function recomputeMealAndDayTotals(tx: any, mealId: string): Promise<void> {
  const meal = await tx.nutritionProgramMeal.findUnique({
    where: { id: mealId },
    include: { items: true },
  });
  if (!meal) return; // meal itself was deleted in the same transaction — nothing to roll up
  const mealTotals = sumNutritionItems(meal.items);
  await tx.nutritionProgramMeal.update({
    where: { id: mealId },
    data: {
      calories: Math.round(mealTotals.calories),
      proteinGrams: roundMacro(mealTotals.protein),
      carbGrams: roundMacro(mealTotals.carbs),
      fatGrams: roundMacro(mealTotals.fat),
    },
  });

  // Đọc lại TẤT CẢ các bữa của ngày (không dùng object `meal` ở trên, vốn đã cũ
  // với bữa này sau lần cập nhật ngay trước đó) để tổng ngày phản ánh bữa vừa tính
  // lại cộng mọi bữa anh em.
  const freshMeals = await tx.nutritionProgramMeal.findMany({ where: { dayId: meal.dayId } });
  const dayTotals = sumNutritionItems(freshMeals);
  await tx.nutritionProgramDay.update({
    where: { id: meal.dayId },
    data: {
      totalCalories: Math.round(dayTotals.calories),
      proteinGrams: roundMacro(dayTotals.protein),
      carbGrams: roundMacro(dayTotals.carbs),
      fatGrams: roundMacro(dayTotals.fat),
    },
  });
}

function normalizePlanMealItem(item: any) {
  return {
    ...item,
    id: item.id,
    sourceType: "PLAN_ITEM",
    programMealItemId: item.id,
    logItemId: null,
    foodId: item.foodId ?? item.food?.id ?? null,
    customFoodName: item.customFoodName ?? null,
    foodName: planItemDisplayName(item) || "Món ăn",
    quantity: item.quantity ?? 100,
    unit: item.unit ?? "g",
    calories: item.calories ?? 0,
    proteinGrams: item.proteinGrams ?? 0,
    carbGrams: item.carbGrams ?? 0,
    fatGrams: item.fatGrams ?? 0,
    protein: item.proteinGrams ?? 0,
    carbs: item.carbGrams ?? 0,
    fat: item.fatGrams ?? 0,
    editable: true,
  };
}

/**
 * AI Nutrition Cycle Engine (Gymini) — "hôm nay tôi còn bao nhiêu"
 * (spec §XI/§XXV). `target` ưu tiên mục tiêu theo ngày của chính plan đang chạy
 * (cái người dùng thật sự theo trong ngày đó) và rơi về đơn NutritionGoal đang
 * có khi ngày này không có plan (spec §IV: dinh dưỡng phải dùng được cả khi chưa có
 * plan/InBody — chỉ goal tất định là đủ để tính). `remaining` cố ý có dấu (có thể
 * âm) thay vì kẹp ở 0 — frontend quyết định diễn đạt "bạn đã vượt mục tiêu" hay ẩn
 * số âm; hàm này chỉ tính, không bao giờ trình bày (tách tất định/trình bày AI của
 * spec §IX).
 */
function buildDailySummary(
  target: { calories: number; protein: number; carbs: number; fat: number } | null,
  consumed: { calories: number; protein: number; carbs: number; fat: number },
) {
  if (!target) return null;
  return {
    targetCalories: Math.round(target.calories),
    targetProtein: roundMacro(target.protein),
    targetCarbs: roundMacro(target.carbs),
    targetFat: roundMacro(target.fat),
    consumedCalories: Math.round(consumed.calories),
    consumedProtein: roundMacro(consumed.protein),
    consumedCarbs: roundMacro(consumed.carbs),
    consumedFat: roundMacro(consumed.fat),
    remainingCalories: Math.round(target.calories - consumed.calories),
    remainingProtein: roundMacro(target.protein - consumed.protein),
    remainingCarbs: roundMacro(target.carbs - consumed.carbs),
    remainingFat: roundMacro(target.fat - consumed.fat),
  };
}

function normalizeLogMealItem(log: any) {
  return {
    id: log.id,
    sourceType: "LOG_ITEM",
    programMealItemId: null,
    logItemId: log.id,
    foodId: (log as any).foodId ?? null,
    customFoodName: log.foodName,
    foodName: log.foodName,
    quantity: (log as any).quantity ?? null,
    unit: (log as any).unit ?? null,
    calories: log.calories ?? 0,
    proteinGrams: log.protein ?? 0,
    carbGrams: log.carbs ?? 0,
    fatGrams: log.fats ?? 0,
    protein: log.protein ?? 0,
    carbs: log.carbs ?? 0,
    fat: log.fats ?? 0,
    notes: log.notes ?? null,
    editable: true,
  };
}

export const nutritionService = {
  async listLogs(
    userId: string,
    filters: { startDate?: string; endDate?: string; mealType?: string },
  ) {
    const where: any = { userId };
    if (filters.startDate || filters.endDate) {
      where.date = {};
      if (filters.startDate) where.date.gte = new Date(filters.startDate);
      if (filters.endDate) {
        const end = new Date(filters.endDate);
        end.setUTCHours(23, 59, 59, 999);
        where.date.lte = end;
      }
    }
    if (filters.mealType) where.mealType = filters.mealType;
    return nutritionRepository.findMany(where);
  },

  async createLog(userId: string, data: CreateNutritionDto) {
    return nutritionRepository.create(userId, data);
  },

  async deleteLog(id: string, userId: string) {
    const log = await nutritionRepository.findOne(id, userId);
    if (!log) throw { status: 404, message: "Nutrition log not found" };
    await nutritionRepository.delete(id);
    return { message: "Nutrition log deleted" };
  },

  // PATCH /nutrition/:id - cập nhật một phần, chỉ chủ sở hữu, trên dòng snapshot.
  // NutritionLog lưu macro trực tiếp (không tự tính từ Food), nên chấp nhận sửa các
  // field snapshot giống lúc tạo. KHÔNG tính lại macro.
  async updateLog(id: string, userId: string, data: any) {
    const existing = await nutritionRepository.findOne(id, userId);
    if (!existing) throw { status: 404, message: "Nutrition log not found" };
    return nutritionRepository.update(id, data);
  },

  // Không có dòng NutritionGoal ACTIVE => KHÔNG phải một mục tiêu: DEFAULT_NUTRITION_GOAL chỉ là số giữ chỗ
  // (không id) để các client cũ không vỡ. Cờ `hasGoal:false`/`isDefault:true` cho client biết đó là số mặc định,
  // không phải đơn kê (PRESCRIBED) hay gợi ý đã tính (ESTIMATED) — gợi ý thật lấy từ GET /nutrition/target-preview?fresh=true
  // và chỉ thành mục tiêu khi người dùng bấm áp dụng (PUT /nutrition/goals). Không bao giờ tự ghi ở đây.
  async getGoal(userId: string) {
    const goal = await nutritionRepository.findGoalByUserId(userId);
    return goal ? { ...goal, hasGoal: true, isDefault: false } : { ...DEFAULT_NUTRITION_GOAL, hasGoal: false, isDefault: true };
  },

  async upsertGoal(userId: string, data: UpsertNutritionGoalDto) {
    // Sửa tận gốc (báo cáo lỗi AI-nutrition): không bao giờ lưu một mục tiêu mà
    // macro của chính nó không cộng ra đúng con số calo của nó — đúng trường hợp
    // "3000 kcal bên cạnh 150P/200C/65F (=1985 kcal)". Client phải tự đối chiếu
    // trước khi lưu; ta tính con số thực để thông báo lỗi dùng được ngay thay vì
    // một 400 chung chung.
    const check = checkNutritionGoalMacroConsistency(
      data.calories,
      data.protein,
      data.carbs,
      data.fat,
    );
    if (!check.consistent) {
      throw {
        status: 400,
        message: `Mục tiêu không nhất quán: ${data.protein}g protein + ${data.carbs}g carb + ${data.fat}g fat = ${check.computedCalories} kcal, không khớp với ${data.calories} kcal đã nhập (chênh ${Math.abs(check.discrepancyKcal)} kcal). Vui lòng điều chỉnh calo hoặc macro cho khớp trước khi lưu.`,
        code: "NUTRITION_GOAL_MACRO_MISMATCH",
        computedCalories: check.computedCalories,
      };
    }
    // Safety-floor audit (2026-09-07) — đường tự sửa thủ công này là con số do client
    // tự gõ, trước đây hoàn toàn không có sàn (chỉ `.positive()` trong schema Zod);
    // xem doc của assertCalorieFloor về toàn bộ chỗ không nhất quán mà việc này đóng lại.
    assertCalorieFloor(data.calories, "CLIENT");
    const goal = await nutritionRepository.upsertGoal(userId, data);

    // Khoảng hở đồng bộ Goal <-> Plan (docs/audit/nutrition-ai-current-flow-audit.md,
    // câu 6): lưu một goal mới không bao giờ đụng tới program đang active, nên báo
    // ngay cho caller plan active (giờ có thể đã cũ) còn khớp hay không — UI hiện
    // cảnh báo tức thì thay vì người dùng phát hiện muộn. Lời gọi này chỉ đọc —
    // không bao giờ tự archive/tạo lại plan.
    const planConsistency = await nutritionGoalPlanConsistencyService.compute(userId);

    return { goal, planConsistency };
  },

  // Phase 2 — xem lịch sử phiên bản tối giản (spec: "Current/Previous/Changed
  // date/Reason"). Truy vấn repository đã có sẵn (Phase 1) nhưng chưa route nào
  // dùng — đây là phần nối còn thiếu đó, không phải logic phiên bản mới.
  async getGoalHistory(userId: string) {
    return nutritionRepository.findGoalHistoryByUserId(userId);
  },

  // Khoảng hở đồng bộ Goal <-> Plan (docs/audit/nutrition-ai-current-flow-audit.md,
  // câu 6) — chỉ đọc.
  async getGoalPlanConsistency(userId: string) {
    return nutritionGoalPlanConsistencyService.compute(userId);
  },

  async getCurrentProgram(userId: string) {
    const { prisma } = await import("../repositories/prisma");
    const program = await prisma.nutritionProgram.findFirst({
      where: { userId, status: "ACTIVE" },
      include: {
        days: {
          orderBy: { dayNumber: "asc" },
          include: {
            meals: {
              orderBy: { createdAt: "asc" },
              include: {
                items: {
                  include: { food: true },
                },
              },
            },
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });
    return localizeProgramFoods(program);
  },

  async updateProgram(id: string, userId: string, data: any) {
    const { prisma } = await import("../repositories/prisma");
    const existing = await prisma.nutritionProgram.findFirst({
      where: { id, userId },
    });
    if (!existing)
      throw { status: 404, message: "Nutrition program not found" };
    const patch: any = {};
    if (typeof data.name === "string") patch.name = data.name.trim();
    if (typeof data.goal === "string") patch.goal = data.goal.trim();
    if (typeof data.dailyCaloriesTarget === "number")
      patch.dailyCaloriesTarget = data.dailyCaloriesTarget;
    if (typeof data.proteinTargetGrams === "number")
      patch.proteinTargetGrams = data.proteinTargetGrams;
    if (typeof data.carbTargetGrams === "number")
      patch.carbTargetGrams = data.carbTargetGrams;
    if (typeof data.fatTargetGrams === "number")
      patch.fatTargetGrams = data.fatTargetGrams;
    return prisma.nutritionProgram.update({ where: { id }, data: patch });
  },

  async deleteProgram(id: string, userId: string) {
    const { prisma } = await import("../repositories/prisma");
    const existing = await prisma.nutritionProgram.findFirst({
      where: { id, userId },
    });
    if (!existing)
      throw { status: 404, message: "Nutrition program not found" };
    return prisma.nutritionProgram.update({
      where: { id },
      data: { status: "ARCHIVED", archivedAt: new Date() },
    });
  },

  async addMealItem(mealId: string, userId: string, data: any) {
    const { prisma } = await import("../repositories/prisma");
    const meal = await prisma.nutritionProgramMeal.findFirst({
      where: { id: mealId },
      include: { day: { include: { program: { select: { userId: true } } } } },
    });
    if (!meal) throw { status: 404, message: "Meal not found" };
    if ((meal as any).day?.program?.userId !== userId)
      throw { status: 403, message: "Not authorized" };

    if (data.foodId) {
      const food = await prisma.food.findUnique({ where: { id: data.foodId } });
      if (!food) throw { status: 400, message: "Food not found in catalog" };
    }

    return prisma.$transaction(async (tx: any) => {
      const created = await tx.nutritionProgramMealItem.create({
        data: {
          mealId,
          foodId: data.foodId || null,
          customFoodName: data.customFoodName || data.name || null,
          quantity: typeof data.quantity === "number" ? data.quantity : 100,
          unit: data.unit || "g",
          calories: typeof data.calories === "number" ? data.calories : 0,
          proteinGrams:
            typeof data.protein === "number"
              ? data.protein
              : typeof data.proteinGrams === "number"
                ? data.proteinGrams
                : 0,
          carbGrams:
            typeof data.carbs === "number"
              ? data.carbs
              : typeof data.carbGrams === "number"
                ? data.carbGrams
                : 0,
          fatGrams:
            typeof data.fat === "number"
              ? data.fat
              : typeof data.fatGrams === "number"
                ? data.fatGrams
                : 0,
          notes: data.notes || null,
        },
        include: { food: true },
      });
      await recomputeMealAndDayTotals(tx, mealId);
      return created;
    });
  },

  async updateMealItem(itemId: string, userId: string, data: any) {
    const { prisma } = await import("../repositories/prisma");
    const item = await prisma.nutritionProgramMealItem.findFirst({
      where: { id: itemId },
      include: {
        meal: {
          include: {
            day: { include: { program: { select: { userId: true } } } },
          },
        },
      },
    });
    if (!item) throw { status: 404, message: "Meal item not found" };
    if ((item as any).meal?.day?.program?.userId !== userId)
      throw { status: 403, message: "Not authorized" };
    const lockedCompletion = await prisma.nutritionMealCompletion.findFirst({
      where: {
        userId,
        mealId: (item as any).mealId,
        status: { in: ["COMPLETED", "PARTIAL"] },
      },
    });
    if (lockedCompletion)
      throw {
        status: 409,
        message: "Cannot edit items from a completed or partial meal",
      };

    if (data.foodId) {
      const food = await prisma.food.findUnique({ where: { id: data.foodId } });
      if (!food) throw { status: 400, message: "Food not found in catalog" };
    }

    const patch: any = {};
    if (data.foodId !== undefined) patch.foodId = data.foodId;
    if (data.customFoodName !== undefined)
      patch.customFoodName = data.customFoodName;
    if (typeof data.quantity === "number") patch.quantity = data.quantity;
    if (data.unit !== undefined) patch.unit = data.unit;
    if (typeof data.calories === "number") patch.calories = data.calories;
    if (typeof data.protein === "number") patch.proteinGrams = data.protein;
    if (typeof data.proteinGrams === "number")
      patch.proteinGrams = data.proteinGrams;
    if (typeof data.carbs === "number") patch.carbGrams = data.carbs;
    if (typeof data.carbGrams === "number") patch.carbGrams = data.carbGrams;
    if (typeof data.fat === "number") patch.fatGrams = data.fat;
    if (typeof data.fatGrams === "number") patch.fatGrams = data.fatGrams;
    if (data.notes !== undefined) patch.notes = data.notes;

    return prisma.$transaction(async (tx: any) => {
      const updated = await tx.nutritionProgramMealItem.update({
        where: { id: itemId },
        data: patch,
        include: { food: true },
      });
      await recomputeMealAndDayTotals(tx, (item as any).mealId);
      return updated;
    });
  },

  async deleteMealItem(itemId: string, userId: string) {
    const { prisma } = await import("../repositories/prisma");
    const item = await prisma.nutritionProgramMealItem.findFirst({
      where: { id: itemId },
      include: {
        meal: {
          include: {
            day: { include: { program: { select: { userId: true } } } },
          },
        },
      },
    });
    if (!item) throw { status: 404, message: "Meal item not found" };
    if ((item as any).meal?.day?.program?.userId !== userId)
      throw { status: 403, message: "Not authorized" };
    const lockedCompletion = await prisma.nutritionMealCompletion.findFirst({
      where: {
        userId,
        mealId: (item as any).mealId,
        status: { in: ["COMPLETED", "PARTIAL"] },
      },
    });
    if (lockedCompletion)
      throw {
        status: 409,
        message: "Cannot delete items from a completed or partial meal",
      };
    return prisma.$transaction(async (tx: any) => {
      const deleted = await tx.nutritionProgramMealItem.delete({ where: { id: itemId } });
      await recomputeMealAndDayTotals(tx, (item as any).mealId);
      return deleted;
    });
  },

  /**
     * Xóa một bữa đã lên kế hoạch khỏi program.
     * COMPLETED hoặc PARTIAL -> bị chặn. PENDING / SKIPPED -> cho phép.
     */
  async deletePlanMeal(mealId: string, userId: string) {
    const { prisma } = await import("../repositories/prisma");

    const meal = await prisma.nutritionProgramMeal.findFirst({
      where: { id: mealId },
      include: { day: { include: { program: { select: { userId: true } } } } },
    });
    if (!meal) throw { status: 404, message: "Meal not found" };
    if ((meal as any).day?.program?.userId !== userId)
      throw { status: 403, message: "Forbidden" };

    const blockedCompletion = await prisma.nutritionMealCompletion.findFirst({
      where: { mealId, userId, status: { in: ["COMPLETED", "PARTIAL"] } },
    });
    if (blockedCompletion) {
      throw {
        status: 409,
        message: "Cannot delete a meal that already has consumption history.",
      };
    }

    await prisma.nutritionMealCompletion.deleteMany({
      where: { mealId, userId },
    });
    await prisma.nutritionProgramMeal.delete({ where: { id: mealId } });
    return { deleted: true };
  },

  /**
     * Vô hiệu hóa / archive program dinh dưỡng đang active, có áp quy tắc nghiệp vụ.
     * - Không có bữa COMPLETED/PARTIAL -> archive hẳn, xóa các completion đang chờ
     * - Có bất kỳ bữa COMPLETED/PARTIAL -> chỉ archive mềm (giữ lịch sử)
     */
  async deactivateNutritionProgram(programId: string, userId: string) {
    const { prisma } = await import("../repositories/prisma");

    const program = await prisma.nutritionProgram.findFirst({
      where: { id: programId, userId },
    });
    if (!program) throw { status: 404, message: "Nutrition plan not found" };

    const completedOrPartial = await prisma.nutritionMealCompletion.findFirst({
      where: {
        userId,
        status: { in: ["COMPLETED", "PARTIAL"] },
        meal: { day: { programId } },
      },
    });
    const hadCompletedMeals = !!completedOrPartial;

    await prisma.nutritionProgram.update({
      where: { id: programId },
      data: { status: "ARCHIVED", archivedAt: new Date() },
    });

    if (!hadCompletedMeals) {
      const dayIds = (
        await prisma.nutritionProgramDay.findMany({
          where: { programId },
          select: { id: true },
        })
      ).map((d: any) => d.id);
      if (dayIds.length > 0) {
        const mealIds = (
          await prisma.nutritionProgramMeal.findMany({
            where: { dayId: { in: dayIds } },
            select: { id: true },
          })
        ).map((m: any) => m.id);
        if (mealIds.length > 0) {
          await prisma.nutritionMealCompletion.deleteMany({
            where: { userId, mealId: { in: mealIds } },
          });
        }
      }
    }

    return { archived: true, hadCompletedMeals };
  },

  /**
     * Trả tóm tắt dinh dưỡng theo từng ngày trong khoảng tháng được yêu cầu.
     * Dùng cho lịch để tô màu từng ngày.
     */
  async getMonthlySummary(userId: string, startDate: string, endDate: string) {
    const { prisma } = await import("../repositories/prisma");

    const start = new Date(startDate + "T00:00:00");
    const end = new Date(endDate + "T23:59:59");

    // Lấy mọi completion của bữa ăn trong khoảng
    const completions = await prisma.nutritionMealCompletion.findMany({
      where: {
        userId,
        logDate: {
          gte: new Date(
            Date.UTC(start.getFullYear(), start.getMonth(), start.getDate()),
          ),
          lte: new Date(
            Date.UTC(end.getFullYear(), end.getMonth(), end.getDate()),
          ),
        },
      },
      include: {
        meal: {
          include: {
            day: { select: { programId: true } },
          },
        },
      },
    });

    // Gom theo chuỗi ngày
    const byDate: Record<
      string,
      {
        completed: number;
        partial: number;
        skipped: number;
        total: number;
        calories: number;
      }
    > = {};

    for (const c of completions) {
      // logDate lưu dạng ngày UTC (date-only); đổi lại thành YYYY-MM-DD
      const d = c.logDate instanceof Date ? c.logDate : new Date(c.logDate);
      const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
      if (!byDate[key])
        byDate[key] = {
          completed: 0,
          partial: 0,
          skipped: 0,
          total: 0,
          calories: 0,
        };
      byDate[key].total += 1;
      if (c.status === "COMPLETED") byDate[key].completed += 1;
      else if (c.status === "PARTIAL") byDate[key].partial += 1;
      else if (c.status === "SKIPPED") byDate[key].skipped += 1;
      byDate[key].calories += c.consumedCalories ?? 0;
    }

    // Chuyển thành mảng { date, status, ... }
    return Object.entries(byDate).map(([date, v]) => {
      let status = "pending";
      const acted = v.completed + v.partial + v.skipped;
      if (acted === v.total && v.total > 0) {
        if (v.completed === v.total) status = "completed";
        else if (v.skipped === v.total) status = "skipped";
        else status = "partial";
      } else if (acted > 0) {
        status = "in_progress";
      }
      return {
        date,
        status,
        completedMeals: v.completed,
        partialMeals: v.partial,
        totalMeals: v.total,
        calories: v.calories,
      };
    });
  },

  /**
     * Ánh xạ một ngày lịch sang số thứ tự ngày trong plan.
     * Trả null nếu ngày nằm trước startDate HOẶC sau ngày cuối của plan.
     * KHÔNG lặp vòng — mỗi ngày của plan gắn với một ngày lịch cụ thể.
     * @param totalDays - số ngày của plan (vd 7)
     */
  getDayNumberForDate(
    startDate: Date,
    selectedDate: Date,
    totalDays: number,
  ): number | null {
    const startMs = Date.UTC(
      startDate.getFullYear(),
      startDate.getMonth(),
      startDate.getDate(),
    );
    const selMs = Date.UTC(
      selectedDate.getFullYear(),
      selectedDate.getMonth(),
      selectedDate.getDate(),
    );
    const diffDays = Math.round((selMs - startMs) / (1000 * 60 * 60 * 24));
    if (diffDays < 0) return null; // before plan starts
    if (diffDays >= totalDays) return null; // after plan ends (e.g. day 8+ for a 7-day plan)
    return diffDays + 1; // Day 1 ... Day N
  },

  /** Trả nhiệm vụ dinh dưỡng của hôm nay (hoặc ngày bất kỳ) từ program đang active. */
  async getDailyTask(userId: string, dateStr: string) {
    const { prisma } = await import("../repositories/prisma");

    const selectedDate = dateStr ? new Date(dateStr + "T00:00:00") : new Date();
    const logDateOnly = new Date(
      Date.UTC(
        selectedDate.getFullYear(),
        selectedDate.getMonth(),
        selectedDate.getDate(),
      ),
    );

    const program = localizeProgramFoods(await prisma.nutritionProgram.findFirst({
      where: { userId, status: "ACTIVE" },
      include: {
        days: {
          orderBy: { dayNumber: "asc" },
          include: {
            meals: {
              orderBy: { createdAt: "asc" },
              include: {
                items: { include: { food: true } },
                completions: {
                  where: { userId, logDate: logDateOnly },
                },
              },
            },
          },
        },
      },
      orderBy: { createdAt: "desc" },
    }));

    const dayStart = new Date(logDateOnly);
    const dayEnd = new Date(logDateOnly);
    dayEnd.setUTCHours(23, 59, 59, 999);
    const dailyLogs = await prisma.nutritionLog.findMany({
      where: {
        userId,
        date: { gte: dayStart, lte: dayEnd },
      },
      orderBy: { createdAt: "asc" },
    });
    const logsByMealType = new Map<string, any[]>();
    for (const log of dailyLogs) {
      const key = String(log.mealType || "").toLowerCase();
      logsByMealType.set(key, [
        ...(logsByMealType.get(key) ?? []),
        normalizeLogMealItem(log),
      ]);
    }

    // AI Nutrition Cycle Engine (Gymini) — NutritionGoal đang có là mục tiêu dự phòng
    // của dailySummary khi không có plan active (hoặc ngày đang chọn nằm ngoài plan),
    // và là mục tiêu duy nhất khi hoàn toàn không có plan (spec §IV: dinh dưỡng phải
    // dùng được chỉ từ profile).
    const activeGoal = await nutritionRepository.findGoalByUserId(userId);
    const goalTarget = activeGoal
      ? { calories: activeGoal.calories, protein: activeGoal.protein, carbs: activeGoal.carbs, fat: activeGoal.fat }
      : null;

    if (!program) {
      // Hoàn toàn không có plan có cấu trúc — mọi món đã log trong ngày đều đến từ
      // nhật ký văn bản tự do (NutritionLog), không bao giờ được gộp vào items của bữa nào ở trên.
      const allLogTotals = sumNutritionItems(dailyLogs.map(normalizeLogMealItem));
      return {
        hasProgram: false,
        date: dateStr,
        program: null,
        day: null,
        meals: [],
        actualProgress: null,
        dailySummary: buildDailySummary(goalTarget, allLogTotals),
      };
    }

    const startDate = program.startDate
      ? new Date(program.startDate)
      : new Date((program as any).createdAt);

    const endDate: Date | null = (program as any).endDate
      ? new Date((program as any).endDate)
      : null;
    const repeatEnabled: boolean = (program as any).repeatEnabled === true;
    const totalDays = program.days.length || 7;

    // Các giá trị mili-giây UTC dùng chung để so sánh ngày
    const startMs = Date.UTC(
      startDate.getFullYear(),
      startDate.getMonth(),
      startDate.getDate(),
    );
    const selMs = Date.UTC(
      selectedDate.getFullYear(),
      selectedDate.getMonth(),
      selectedDate.getDate(),
    );
    const diffDays = Math.round((selMs - startMs) / (1000 * 60 * 60 * 24));

    // Kiểm tra giới hạn endDate trước
    if (endDate) {
      const endMs = Date.UTC(
        endDate.getFullYear(),
        endDate.getMonth(),
        endDate.getDate(),
      );
      if (selMs > endMs) {
        const programSummary = {
          id: program.id,
          name: program.name,
          goal: program.goal,
          dailyCaloriesTarget: program.dailyCaloriesTarget,
          proteinTargetGrams: program.proteinTargetGrams,
          carbTargetGrams: program.carbTargetGrams,
          fatTargetGrams: program.fatTargetGrams,
        };
        return {
          hasProgram: true,
          date: dateStr,
          program: programSummary,
          day: null,
          meals: [],
          actualProgress: null,
          outOfRange: true,
          message: "Nutrition plan has ended for this date.",
          dailySummary: buildDailySummary(
            goalTarget ?? {
              calories: program.dailyCaloriesTarget ?? 0,
              protein: program.proteinTargetGrams ?? 0,
              carbs: program.carbTargetGrams ?? 0,
              fat: program.fatTargetGrams ?? 0,
            },
            sumNutritionItems(dailyLogs.map(normalizeLogMealItem)),
          ),
        };
      }
    }

    // Ánh xạ ngày sang số thứ tự ngày
    let dayNumber: number | null;
    if (diffDays < 0) {
      dayNumber = null; // before plan starts
    } else if (repeatEnabled) {
      // Lặp mỗi 7 ngày (hoặc totalDays)
      dayNumber = (diffDays % totalDays) + 1;
    } else {
      // Nghiêm ngặt: chỉ trong cửa sổ 7 ngày của plan
      dayNumber = this.getDayNumberForDate(startDate, selectedDate, totalDays);
    }

    if (dayNumber === null) {
      const isBeforeStart = diffDays < 0;
      const programSummary = {
        id: program.id,
        name: program.name,
        goal: program.goal,
        dailyCaloriesTarget: program.dailyCaloriesTarget,
        proteinTargetGrams: program.proteinTargetGrams,
        carbTargetGrams: program.carbTargetGrams,
        fatTargetGrams: program.fatTargetGrams,
        repeatEnabled,
        endDate: endDate?.toISOString().slice(0, 10) ?? null,
      };
      return {
        hasProgram: true,
        date: dateStr,
        program: programSummary,
        day: null,
        meals: [],
        actualProgress: null,
        outOfRange: true,
        message: isBeforeStart
          ? "Nutrition plan has not started on this date."
          : `This date is outside the ${totalDays}-day nutrition plan range. Enable repeat menu to apply the cycle.`,
        dailySummary: buildDailySummary(
          goalTarget ?? {
            calories: program.dailyCaloriesTarget ?? 0,
            protein: program.proteinTargetGrams ?? 0,
            carbs: program.carbTargetGrams ?? 0,
            fat: program.fatTargetGrams ?? 0,
          },
          sumNutritionItems(dailyLogs.map(normalizeLogMealItem)),
        ),
      };
    }

    const day = program.days.find((d: any) => d.dayNumber === dayNumber);
    if (!day) {
      return {
        hasProgram: true,
        date: dateStr,
        program: {
          id: program.id,
          name: program.name,
          goal: program.goal,
          dailyCaloriesTarget: program.dailyCaloriesTarget,
          proteinTargetGrams: program.proteinTargetGrams,
          carbTargetGrams: program.carbTargetGrams,
          fatTargetGrams: program.fatTargetGrams,
        },
        day: null,
        meals: [],
        actualProgress: null,
        dailySummary: buildDailySummary(
          goalTarget ?? {
            calories: program.dailyCaloriesTarget ?? 0,
            protein: program.proteinTargetGrams ?? 0,
            carbs: program.carbTargetGrams ?? 0,
            fat: program.fatTargetGrams ?? 0,
          },
          sumNutritionItems(dailyLogs.map(normalizeLogMealItem)),
        ),
      };
    }

    let totalCal = 0,
      totalPro = 0,
      totalCarb = 0,
      totalFat = 0;

    // AI Nutrition Cycle Engine (Gymini) — mọi khóa loại bữa mà plan của ngày này
    // thật sự có chỗ; một NutritionLog ghi dưới loại bữa KHÁC (vd "snack" khi plan
    // không có bữa phụ) không bao giờ được gộp vào `items` ở trên, nên phải được cộng
    // riêng vào tổng đã ăn của dailySummary bên dưới, nếu không sẽ biến mất âm thầm.
    const matchedMealTypeKeys = new Set(
      (day.meals as any[]).map(
        (meal: any) =>
          PLAN_TO_LOG_MEAL_TYPE[String(meal.mealType || "").toUpperCase()] ??
          String(meal.mealType || "").toLowerCase(),
      ),
    );
    let tableTotalsSum = { calories: 0, protein: 0, carbs: 0, fat: 0 };

    const meals = (day.meals as any[]).map((meal: any) => {
      const completion = meal.completions?.[0] ?? null;
      const mealTypeKey =
        PLAN_TO_LOG_MEAL_TYPE[String(meal.mealType || "").toUpperCase()] ??
        String(meal.mealType || "").toLowerCase();
      const planItems = Array.isArray(meal.items)
        ? meal.items.map(normalizePlanMealItem)
        : [];
      const logItems = logsByMealType.get(mealTypeKey) ?? [];
      const items = [...planItems, ...logItems];
      const plannedTotals = sumNutritionItems(planItems);
      const tableTotals = sumNutritionItems(items);

      // Sửa lỗi hợp nhất hai đường ghi (tìm ra khi audit "log món sau khi đánh dấu bữa
      // hoàn thành"): upsertMealCompletion đóng băng consumedCalories/... tại thời
      // điểm nó được gọi, tính từ các dòng NutritionLog tồn tại cho mealType+ngày LÚC
      // ĐÓ. Một NutritionLog tạo SAU cho CÙNG mealType+ngày (form "Add food" văn bản tự
      // do, hay "Thêm bữa này" của applyFoodSuggestion) đã hiện trong `items`/
      // `tableTotals` ở trên (nên UI trông như đã ghi) nhưng trước đây vô hình với
      // consumedTotals — log món sau khi hoàn thành bữa bị đếm thiếu âm thầm. Không
      // bao giờ ghi đè tại chỗ (có nguy cơ đè mất overrideCalories người dùng đã gõ,
      // vốn không phân biệt được với con số suy từ phần trăm trên dòng này) — thay vào
      // đó, mọi thứ log NGAY SAU lần ghi cuối của chính completion được coi là phần
      // cộng thêm thuần túy trên snapshot đã đóng băng, dùng đúng các dòng thô (trước
      // chuẩn hóa, nên createdAt thật còn nguyên) đã dựng logItems ở trên.
      const rawLogsForMeal = dailyLogs.filter(
        (log: any) => String(log.mealType || "").toLowerCase() === mealTypeKey,
      );
      const loggedAfterCompletion = completion
        ? rawLogsForMeal.filter(
            (log: any) => new Date(log.createdAt).getTime() > new Date(completion.updatedAt).getTime(),
          )
        : [];
      const extraSinceCompletion =
        loggedAfterCompletion.length > 0
          ? sumNutritionItems(loggedAfterCompletion.map(normalizeLogMealItem))
          : { calories: 0, protein: 0, carbs: 0, fat: 0 };

      // AI Nutrition Cycle Engine (Gymini) — quy tắc chuẩn PLANNED-so-với-CONSUMED
      // (Phase 2 §III/§IX). `tableTotals` là phần ĐÃ LÊN KẾ HOẠCH/liệt kê của bữa này;
      // phần được tính là ĐÃ ĂN phụ thuộc trạng thái hoàn thành, tính một lần ở đây và
      // dùng lại cho cả `dailySummary` lẫn `actualProgress` để chúng không bao giờ lệch:
      //   SKIPPED            -> 0, bất kể các món được liệt kê (lời khai rõ
      //                          "tôi không ăn bữa này" ghi đè danh sách)
      //   COMPLETED / PARTIAL -> completion.consumedCalories/Protein/Carbs/Fat
      //                          (đã được co giãn theo percentConsumed hoặc giá trị
      //                          người dùng tự đặt lúc upsertMealCompletion — con số
      //                          chuẩn, tính một lần; cộng tableTotals lần nữa ở đây sẽ
      //                          đếm đôi bữa PARTIAL, hoặc bỏ qua override tường minh)
      //                          CỘNG thêm mọi thứ được log sau khi snapshot đó bị
      //                          đóng băng (xem extraSinceCompletion ở trên).
      //   không có completion / PENDING -> tableTotals (tạm thời: các món đã được
      //                          thêm nhưng người dùng chưa đánh dấu rõ bữa này
      //                          theo hướng nào)
      const consumedTotals =
        completion && completion.status === "SKIPPED"
          ? { calories: 0, protein: 0, carbs: 0, fat: 0 }
          : completion && (completion.status === "COMPLETED" || completion.status === "PARTIAL")
            ? {
                calories: (completion.consumedCalories ?? 0) + extraSinceCompletion.calories,
                protein: (completion.consumedProtein ?? 0) + extraSinceCompletion.protein,
                carbs: (completion.consumedCarbs ?? 0) + extraSinceCompletion.carbs,
                fat: (completion.consumedFat ?? 0) + extraSinceCompletion.fat,
              }
            : tableTotals;

      tableTotalsSum.calories += consumedTotals.calories;
      tableTotalsSum.protein += consumedTotals.protein;
      tableTotalsSum.carbs += consumedTotals.carbs;
      tableTotalsSum.fat += consumedTotals.fat;
      // `actualProgress` (thẻ "Calo"/"Tiến độ hôm nay" của web) = những gì người dùng THỰC SỰ đã ăn:
      //   COMPLETED/PARTIAL -> consumedTotals (snapshot của completion + log thêm sau đó)
      //   SKIPPED           -> 0
      //   chưa có completion / PENDING -> chỉ các dòng NutritionLog người dùng tự ghi cho bữa này. Các món CỦA PLAN chưa
      //                        đánh dấu thì chưa phải "đã ăn" (khác `dailySummary`, vốn tạm cộng cả món plan — xem trên).
      // Trước đây nhánh cuối bị bỏ => sau khi lưu plan 7 ngày, calo ghi tay (775 kcal) rơi về 0 vì có plan nên web không
      // còn rơi về tổng log.
      const actualMealTotals =
        completion && completion.status === "SKIPPED"
          ? { calories: 0, protein: 0, carbs: 0, fat: 0 }
          : completion && (completion.status === "COMPLETED" || completion.status === "PARTIAL")
            ? consumedTotals
            : sumNutritionItems(logItems);
      totalCal += actualMealTotals.calories;
      totalPro += actualMealTotals.protein;
      totalCarb += actualMealTotals.carbs;
      totalFat += actualMealTotals.fat;
      return {
        ...meal,
        calories: Math.round(tableTotals.calories),
        proteinGrams: roundMacro(tableTotals.protein),
        carbGrams: roundMacro(tableTotals.carbs),
        fatGrams: roundMacro(tableTotals.fat),
        plannedTotals: {
          calories: Math.round(plannedTotals.calories),
          protein: roundMacro(plannedTotals.protein),
          carbs: roundMacro(plannedTotals.carbs),
          fat: roundMacro(plannedTotals.fat),
        },
        tableTotals: {
          calories: Math.round(tableTotals.calories),
          protein: roundMacro(tableTotals.protein),
          carbs: roundMacro(tableTotals.carbs),
          fat: roundMacro(tableTotals.fat),
        },
        itemCount: items.length,
        items,
        completions: undefined,
        completion,
      };
    });

    const unmatchedLogs = dailyLogs.filter((log: any) => {
      const key = String(log.mealType || "").toLowerCase();
      return !matchedMealTypeKeys.has(key);
    });
    if (unmatchedLogs.length > 0) {
      const unmatchedTotals = sumNutritionItems(unmatchedLogs.map(normalizeLogMealItem));
      tableTotalsSum.calories += unmatchedTotals.calories;
      tableTotalsSum.protein += unmatchedTotals.protein;
      tableTotalsSum.carbs += unmatchedTotals.carbs;
      tableTotalsSum.fat += unmatchedTotals.fat;
      // Log tay ở loại bữa mà plan hôm nay không có (vd "snack") cũng là đã ăn thật.
      totalCal += unmatchedTotals.calories;
      totalPro += unmatchedTotals.protein;
      totalCarb += unmatchedTotals.carbs;
      totalFat += unmatchedTotals.fat;
    }

    const dayTarget = {
      calories: day.totalCalories ?? program.dailyCaloriesTarget ?? goalTarget?.calories ?? 0,
      protein: day.proteinGrams ?? program.proteinTargetGrams ?? goalTarget?.protein ?? 0,
      carbs: day.carbGrams ?? program.carbTargetGrams ?? goalTarget?.carbs ?? 0,
      fat: day.fatGrams ?? program.fatTargetGrams ?? goalTarget?.fat ?? 0,
    };

    return {
      hasProgram: true,
      date: dateStr,
      program: {
        id: program.id,
        name: program.name,
        goal: program.goal,
        dailyCaloriesTarget: program.dailyCaloriesTarget,
        proteinTargetGrams: program.proteinTargetGrams,
        carbTargetGrams: program.carbTargetGrams,
        fatTargetGrams: program.fatTargetGrams,
        repeatEnabled,
        endDate: endDate?.toISOString().slice(0, 10) ?? null,
      },
      day: {
        id: day.id,
        dayNumber: day.dayNumber,
        title: day.title,
        totalCalories: day.totalCalories,
        proteinGrams: day.proteinGrams,
        carbGrams: day.carbGrams,
        fatGrams: day.fatGrams,
      },
      meals,
      actualProgress: {
        calories: Math.round(totalCal),
        protein: Math.round(totalPro * 10) / 10,
        carbs: Math.round(totalCarb * 10) / 10,
        fat: Math.round(totalFat * 10) / 10,
      },
      dailySummary: buildDailySummary(dayTarget, tableTotalsSum),
    };
  },

  // AI Nutrition Cycle Engine (Gymini) — Phase 2 §III/§IX/nguồn sự thật chuẩn.
  // Dùng lại dailySummary của getDailyTask (vốn là phép tính tổng đã ăn duy nhất
  // đúng, tôn trọng trạng thái SKIPPED/PARTIAL/COMPLETED nên không đếm đôi) cho từng
  // trong `days` ngày lịch gần nhất, để mọi nơi cần "người dùng thật sự ăn bao
  // nhiêu gần đây" (ngữ cảnh chat AI, adherence, biểu đồ xu hướng sau này) đọc ĐÚNG
  // các con số mà dashboard Nutrition hiển thị — không bao giờ là một tổng gộp thứ
  // hai, độc lập, có thể âm thầm lệch (nutritionHistory của chat AI trước đây chỉ đọc
  // dòng NutritionLog thô, bỏ sót hoàn toàn mọi thứ log qua luồng món có cấu trúc).
  async getDailyConsumptionHistory(userId: string, days: number) {
    const clampedDays = Math.max(1, Math.min(30, Math.trunc(days) || 7));
    const today = new Date();
    const results: Array<{
      date: string;
      hasProgram: boolean;
      targetCalories: number | null;
      targetProtein: number | null;
      consumedCalories: number | null;
      consumedProtein: number | null;
      consumedCarbs: number | null;
      consumedFat: number | null;
    }> = [];
    for (let i = 0; i < clampedDays; i++) {
      const d = new Date(today);
      d.setDate(d.getDate() - i);
      const dateStr = d.toISOString().slice(0, 10);
      const day = await this.getDailyTask(userId, dateStr);
      results.push({
        date: dateStr,
        hasProgram: day.hasProgram,
        targetCalories: day.dailySummary?.targetCalories ?? null,
        targetProtein: day.dailySummary?.targetProtein ?? null,
        consumedCalories: day.dailySummary?.consumedCalories ?? null,
        consumedProtein: day.dailySummary?.consumedProtein ?? null,
        consumedCarbs: day.dailySummary?.consumedCarbs ?? null,
        consumedFat: day.dailySummary?.consumedFat ?? null,
      });
    }
    return results;
  },

  // AI Nutrition Cycle Engine (Gymini) — spec §XII/§XIII. `budgetLevelOverride`
  // cho caller đã có sẵn profile bỏ qua một lượt gọi cross-service thêm; nếu bỏ qua,
  // hàm rơi về UserProfile.nutritionBudgetLevel đã lưu của người dùng (mặc định
  // NORMAL nếu chưa đặt).
  async getFoodSuggestions(userId: string, dateStr: string, budgetLevelOverride?: string) {
    const daily = await this.getDailyTask(userId, dateStr);
    const remainingCalories = daily.dailySummary?.remainingCalories ?? 0;
    const remainingProtein = daily.dailySummary?.remainingProtein ?? 0;

    // Một lần lấy profile cho cả ngân sách, vùng miền và chế độ ăn — không bao giờ ba
    // lượt gọi cross-service riêng cho một lần tải trang.
    const profile = await fetchUserProfile(userId);

    let budgetLevel = (budgetLevelOverride?.toUpperCase() as BudgetLevel | undefined) ?? undefined;
    if (!budgetLevel || !["LOW", "NORMAL", "FLEXIBLE"].includes(budgetLevel)) {
      const saved = (profile?.nutritionBudgetLevel ?? "NORMAL").toUpperCase();
      budgetLevel = (["LOW", "NORMAL", "FLEXIBLE"].includes(saved) ? saved : "NORMAL") as BudgetLevel;
    }
    const region = isVietnameseRegion(profile?.region) ? profile!.region : null;
    const vegetarianMode = dietaryPreferenceToVegetarianMode(profile?.dietaryPreference);

    const options = await buildFoodSuggestions(remainingCalories, remainingProtein, budgetLevel, region, vegetarianMode);
    return {
      date: dateStr,
      remainingCalories,
      remainingProtein,
      budgetLevel,
      region,
      options,
    };
  },

  // Các biến thể Smart Substitute (Production Hardening report §16) — đổi MỘT món
  // sang món khác rẻ hơn, nhiều protein hơn, hoặc chay. Vùng miền + dietaryPreference
  // lấy từ cùng mẫu snapshot profile như getFoodSuggestions ở trên; một ghi đè theo
  // từng lần gọi cho phép frontend xem trước "nếu tôi ở Miền Trung" mà không đổi
  // profile đã lưu (dùng cho luồng thử nhanh không cần Settings, nếu có — hiện
  // chỉ giá trị profile đã lưu thật sự được gửi).
  async getFoodSubstitute(
    userId: string,
    item: { foodId?: string | null; foodName: string; quantityG: number; calories: number; protein: number },
    mode: SubstituteMode,
  ) {
    const profile = await fetchUserProfile(userId);
    const budgetLevel = (["LOW", "NORMAL", "FLEXIBLE"].includes((profile?.nutritionBudgetLevel ?? "").toUpperCase())
      ? (profile!.nutritionBudgetLevel as string).toUpperCase()
      : "NORMAL") as BudgetLevel;
    const region = isVietnameseRegion(profile?.region) ? profile!.region : null;
    const vegetarianMode = dietaryPreferenceToVegetarianMode(profile?.dietaryPreference);

    return findFoodSubstitute({
      currentFoodId: item.foodId ?? null,
      currentFoodName: item.foodName,
      currentQuantityG: item.quantityG,
      currentCalories: item.calories,
      currentProtein: item.protein,
      mode,
      budgetLevel,
      region,
      vegetarianMode,
    });
  },

  // AI Nutrition Cycle Engine (Gymini) — Phase 2 §VI "Add this suggestion":
  // một combo gợi ý không gắn với ô bữa cụ thể nào đã lên kế hoạch (là "ăn gì tiếp",
  // không phải "bữa sáng có gì"), nên ghi nó qua đường NutritionLog văn bản tự do
  // (một dòng cho mỗi món) thay vì đòi NutritionProgramMealItem/mealId — chạy giống
  // nhau cho người dùng có hoặc không có NutritionProgram active, và được dailySummary
  // chuẩn của getDailyTask nhặt đúng (hoặc gộp vào bữa khớp đã lên kế hoạch, hoặc đếm
  // qua đường log không khớp — xem nutrition-daily-summary.integration.test.ts).
  // Không bao giờ giả thành công: mỗi món là một dòng NutritionLog thật được lưu riêng;
  // nếu một lần insert nào lỗi thì caller nhận lỗi thật, không phải một kết quả một
  // phần "best-effort" bị âm thầm báo là thành công.
  async applyFoodSuggestion(
    userId: string,
    dateStr: string,
    items: Array<{ foodName: string; quantityG: number; calories: number; protein: number; carbs: number; fat: number }>,
  ) {
    if (!Array.isArray(items) || items.length === 0) {
      throw { status: 400, message: "items must be a non-empty array" };
    }
    const hour = new Date().getHours();
    const mealType = hour < 10 ? "breakfast" : hour < 15 ? "lunch" : hour < 19 ? "dinner" : "snack";
    const created = [];
    for (const item of items) {
      const row = await nutritionRepository.create(userId, {
        date: dateStr,
        mealType,
        foodName: `${item.foodName} (${Math.round(item.quantityG)}g)`,
        calories: Math.round(item.calories),
        protein: item.protein,
        carbs: item.carbs,
        fats: item.fat,
        notes: "Từ gợi ý món ăn của Gymini",
      });
      created.push(row);
    }
    return created;
  },

  /** Đánh dấu một bữa là COMPLETED / PARTIAL / SKIPPED cho một ngày.
     *  Nếu có `overrideCalories` thì nó ưu tiên hơn percentConsumed.
     *  percentConsumed có thể vượt 100 (vd 120 = ăn nhiều hơn kế hoạch 20%).
     */
  async upsertMealCompletion(
    userId: string,
    mealId: string,
    dateStr: string,
    body: {
      status: "COMPLETED" | "PARTIAL" | "SKIPPED" | "PENDING";
      percentConsumed?: number;
      overrideCalories?: number;
      overrideProtein?: number;
      overrideCarbs?: number;
      overrideFat?: number;
      notes?: string;
    },
  ) {
    const { prisma } = await import("../repositories/prisma");

    // Xác minh quyền sở hữu bữa ăn
    const meal = await prisma.nutritionProgramMeal.findFirst({
      where: { id: mealId },
      include: {
        day: { include: { program: { select: { userId: true, id: true } } } },
        items: true,
      },
    });
    if (!meal) throw { status: 404, message: "Meal not found" };
    if ((meal as any).day?.program?.userId !== userId)
      throw { status: 403, message: "Not authorized" };

    const selectedDate = new Date(dateStr + "T00:00:00");
    const logDate = new Date(
      Date.UTC(
        selectedDate.getFullYear(),
        selectedDate.getMonth(),
        selectedDate.getDate(),
      ),
    );
    const dayEnd = new Date(logDate);
    dayEnd.setUTCHours(23, 59, 59, 999);
    const logMealType =
      PLAN_TO_LOG_MEAL_TYPE[String(meal.mealType || "").toUpperCase()] ??
      String(meal.mealType || "").toLowerCase();
    const dailyLogs = await prisma.nutritionLog.findMany({
      where: {
        userId,
        mealType: logMealType,
        date: { gte: logDate, lte: dayEnd },
      },
    });
    const mealTotals = sumNutritionItems([
      ...((meal as any).items ?? []).map(normalizePlanMealItem),
      ...dailyLogs.map(normalizeLogMealItem),
    ]);

    // percentConsumed có thể từ 0-999 (vd 120 = ăn nhiều hơn kế hoạch 20%)
    const rawPct =
      body.status === "SKIPPED"
        ? 0
        : body.status === "PARTIAL"
          ? Math.max(0, body.percentConsumed ?? 50)
          : body.status === "COMPLETED"
            ? (body.percentConsumed ?? 100)
            : 0;
    const pct = Math.round(rawPct);

    let consumedCalories: number;
    let consumedProtein: number;
    let consumedCarbs: number;
    let consumedFat: number;

    if (body.overrideCalories !== undefined && body.overrideCalories >= 0) {
      // Người dùng nhập thẳng calo thực tế - dùng giá trị ghi đè, tính phần trăm từ calo
      consumedCalories = Math.round(body.overrideCalories);
      consumedProtein =
        body.overrideProtein !== undefined
          ? Math.round(body.overrideProtein * 10) / 10
          : 0;
      consumedCarbs =
        body.overrideCarbs !== undefined
          ? Math.round(body.overrideCarbs * 10) / 10
          : 0;
      consumedFat =
        body.overrideFat !== undefined
          ? Math.round(body.overrideFat * 10) / 10
          : 0;
    } else {
      // Chế độ phần trăm - nhân macro kế hoạch với hệ số
      const factor = pct / 100;
      consumedCalories = Math.round((mealTotals.calories ?? 0) * factor);
      consumedProtein = roundMacro((mealTotals.protein ?? 0) * factor);
      consumedCarbs = roundMacro((mealTotals.carbs ?? 0) * factor);
      consumedFat = roundMacro((mealTotals.fat ?? 0) * factor);
    }

    const completion = await prisma.nutritionMealCompletion.upsert({
      where: { nutrition_meal_completion_unique: { userId, mealId, logDate } },
      create: {
        userId,
        mealId,
        logDate,
        status: body.status,
        percentConsumed: pct,
        consumedCalories,
        consumedProtein,
        consumedCarbs,
        consumedFat,
        completedAt: body.status !== "PENDING" ? new Date() : null,
      },
      update: {
        status: body.status,
        percentConsumed: pct,
        consumedCalories,
        consumedProtein,
        consumedCarbs,
        consumedFat,
        completedAt: body.status !== "PENDING" ? new Date() : null,
      },
    });

    return { completion, mealId, date: dateStr };
  },

  /** Xóa một completion của bữa ăn (hoàn tác / đặt lại về PENDING). */
  async deleteMealCompletion(userId: string, mealId: string, dateStr: string) {
    const { prisma } = await import("../repositories/prisma");

    const selectedDate = new Date(dateStr + "T00:00:00");
    const logDate = new Date(
      Date.UTC(
        selectedDate.getFullYear(),
        selectedDate.getMonth(),
        selectedDate.getDate(),
      ),
    );

    const existing = await prisma.nutritionMealCompletion.findFirst({
      where: { userId, mealId, logDate },
    });
    if (!existing) throw { status: 404, message: "Meal completion not found" };

    await prisma.nutritionMealCompletion.delete({ where: { id: existing.id } });
    return { deleted: true };
  },

  async importAiPlan(userId: string, payload: any) {
    const { prisma } = await import("../repositories/prisma");

    if (payload.durationWeeks !== 1) {
      throw {
        status: 400,
        message: "AI nutrition plans currently support up to 1 week.",
      };
    }
    if (
      !Array.isArray(payload.weeklySchedule) ||
      payload.weeklySchedule.length !== 7
    ) {
      throw {
        status: 400,
        message: "Nutrition plan must contain exactly 7 days.",
      };
    }

    const foodIds = Array.from(
      new Set(
        payload.weeklySchedule.flatMap((day: any) =>
          Array.isArray(day.meals)
            ? day.meals.flatMap((meal: any) =>
                Array.isArray(meal.items)
                  ? meal.items
                      .map((item: any) => item.foodId)
                      .filter((id: unknown) => typeof id === "string" && id)
                  : [],
              )
            : [],
        ),
      ),
    ) as string[];

    if (foodIds.length > 0) {
      const foundFoods = await prisma.food.findMany({
        where: { id: { in: foodIds } },
        select: { id: true },
      });
      const foundFoodIds = new Set(
        foundFoods.map((food: { id: string }) => food.id),
      );
      const missingFoodIds = foodIds.filter((id) => !foundFoodIds.has(id));
      if (missingFoodIds.length > 0) {
        throw {
          status: 400,
          message: `Food not found: ${missingFoodIds.join(", ")}`,
        };
      }
    }

    // Khoảng hở đồng bộ Goal <-> Plan (docs/audit/nutrition-ai-current-flow-audit.md,
    // câu 6): ghi lại goal nào đang active lúc import, chỉ để truy vết —
    // nutrition-goal-plan-consistency.service.ts dùng nó để phát hiện "liên kết của
    // plan này đã cũ" kể cả khi các con số vẫn tình cờ khớp. Không bao giờ chặn import
    // khi không có goal active (activeGoal giữ null, sourceGoalId giữ null trên program).
    const activeGoal = await nutritionRepository.findGoalByUserId(userId);

    // Idempotent khi đồng thời: UNIQUE (user_id, source_plan_id) biến một race check-rồi-tạo bị thua (hai lần lưu đồng thời cùng một plan AI,
    // vd một worker đang chạy và một lần phát lại recovery của ai-service) thành alreadyExists, không phải lỗi.
    try {
    return await prisma.$transaction(async (tx) => {
      const existing = await tx.nutritionProgram.findFirst({
        where: { userId, sourcePlanId: payload.sourcePlanId },
      });

      if (existing) {
        return {
          createdNutritionPlanId: existing.id,
          createdProgramId: existing.id,
          existingNutritionPlanId: existing.id,
          alreadyExists: true,
          createdDayCount: 0,
          createdMealCount: 0,
          createdItemCount: 0,
          message: "This plan was already saved.",
        };
      }

      if (payload.forceArchive) {
        await tx.nutritionProgram.updateMany({
          where: { userId, status: "ACTIVE" },
          data: {
            status: "ARCHIVED",
            archivedAt: new Date(),
            updatedAt: new Date(),
          },
        });
      }

      const program = await tx.nutritionProgram.create({
        data: {
          userId,
          name: (payload.sourcePlanName || "AI Nutrition Plan").normalize(
            "NFC",
          ),
          goal: (payload.goal || "General Health").normalize("NFC"),
          durationWeeks: 1,
          mealsPerDay: payload.mealsPerDay || 3,
          dailyCaloriesTarget: payload.dailyCaloriesTarget,
          proteinTargetGrams: payload.proteinTargetGrams,
          carbTargetGrams: payload.carbTargetGrams,
          fatTargetGrams: payload.fatTargetGrams,
          sourcePlanId: payload.sourcePlanId,
          sourceGoalId: activeGoal?.id ?? null,
          sourceType: "AI_PLAN",
          status: "ACTIVE",
          startDate: payload.startDate
            ? new Date(payload.startDate)
            : new Date(),
          endDate: payload.endDate ? new Date(payload.endDate) : null,
          repeatEnabled: payload.repeatEnabled === true,
        },
      });

      let createdDayCount = 0;
      let createdMealCount = 0;
      let createdItemCount = 0;

      for (
        let dayIndex = 0;
        dayIndex < payload.weeklySchedule.length;
        dayIndex++
      ) {
        const dayPayload = payload.weeklySchedule[dayIndex];
        const day = await tx.nutritionProgramDay.create({
          data: {
            programId: program.id,
            dayNumber: Number(
              dayPayload.dayNumber ?? dayPayload.day ?? dayIndex + 1,
            ),
            title: (dayPayload.title || `Day ${dayIndex + 1}`).normalize("NFC"),
            totalCalories:
              dayPayload.totalCalories ?? dayPayload.dailyCaloriesTarget,
            proteinGrams:
              dayPayload.protein ??
              dayPayload.proteinGrams ??
              dayPayload.proteinTargetGrams,
            carbGrams:
              dayPayload.carbs ??
              dayPayload.carbGrams ??
              dayPayload.carbTargetGrams,
            fatGrams:
              dayPayload.fat ??
              dayPayload.fatGrams ??
              dayPayload.fatTargetGrams,
          },
        });
        createdDayCount += 1;

        if (!Array.isArray(dayPayload.meals) || dayPayload.meals.length === 0) {
          throw {
            status: 400,
            message: "Each nutrition plan day must include meals.",
          };
        }

        for (const mealPayload of dayPayload.meals) {
          const meal = await tx.nutritionProgramMeal.create({
            data: {
              dayId: day.id,
              mealType: String(mealPayload.mealType || "SNACK").toUpperCase(),
              title: (mealPayload.title || mealPayload.mealType).normalize(
                "NFC",
              ),
              notes:
                mealPayload.note || mealPayload.notes
                  ? String(mealPayload.note || mealPayload.notes).normalize(
                      "NFC",
                    )
                  : null,
              calories: mealPayload.calories ?? mealPayload.totalCalories,
              proteinGrams: mealPayload.protein ?? mealPayload.proteinGrams,
              carbGrams: mealPayload.carbs ?? mealPayload.carbGrams,
              fatGrams:
                mealPayload.fat ?? mealPayload.fatGrams ?? mealPayload.fats,
            },
          });
          createdMealCount += 1;

          if (
            !Array.isArray(mealPayload.items) ||
            mealPayload.items.length === 0
          ) {
            throw {
              status: 400,
              message: "Each nutrition plan meal must include foods.",
            };
          }

          for (const itemPayload of mealPayload.items) {
            await tx.nutritionProgramMealItem.create({
              data: {
                mealId: meal.id,
                foodId: itemPayload.foodId,
                customFoodName: (
                  itemPayload.customFoodName || itemPayload.name
                ).normalize("NFC"),
                quantity: itemPayload.quantity ?? itemPayload.amount ?? 100,
                unit: itemPayload.unit || "g",
                calories: itemPayload.calories,
                proteinGrams: itemPayload.protein ?? itemPayload.proteinGrams,
                carbGrams: itemPayload.carbs ?? itemPayload.carbGrams,
                fatGrams:
                  itemPayload.fat ?? itemPayload.fatGrams ?? itemPayload.fats,
                notes: itemPayload.note || itemPayload.notes,
              },
            });
            createdItemCount += 1;
          }
        }
      }

      return {
        createdNutritionPlanId: program.id,
        createdProgramId: program.id,
        createdDayCount,
        createdMealCount,
        createdItemCount,
        alreadyExists: false,
        message: "Nutrition plan saved successfully.",
      };
    });
    } catch (err: any) {
      if (err?.code === "P2002" && payload.sourcePlanId) {
        const winner = await prisma.nutritionProgram.findFirst({
          where: { userId, sourcePlanId: payload.sourcePlanId },
        });
        if (winner) {
          return {
            createdNutritionPlanId: winner.id,
            createdProgramId: winner.id,
            existingNutritionPlanId: winner.id,
            alreadyExists: true,
            createdDayCount: 0,
            createdMealCount: 0,
            createdItemCount: 0,
            message: "This plan was already saved.",
          };
        }
      }
      throw err;
    }
  },
};
