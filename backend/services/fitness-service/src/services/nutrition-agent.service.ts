import { prisma } from "../repositories/prisma";
import { fetchUserProfile } from "../clients/user.client";
import { findFoodSubstitute, type SubstituteMode } from "./nutrition-food-substitution.engine";
import { dietaryPreferenceToVegetarianMode, type BudgetLevel } from "./nutrition-food-suggestion.engine";
import { isVietnameseRegion } from "../config/vietnamese-region-food.config";
import { normalizeVietnamese } from "../utils/normalizeVietnamese";
import { localizeProgramFoods } from "../utils/localizeFood";
import { nutritionService } from "./nutrition.service";

/**
 * Hành động dinh dưỡng của AI Coach (2026-09-07, docs/agentic-fitness/
 * 01_NUTRITION_AGENT_TOOLS_PLAN.md) — ví dụ cụ thể: "tôi muốn ăn cá hồi thay ức gà vào buổi
 * nào đó". Xác định một tên món nói ra so với NutritionProgram ACTIVE của người dùng (không
 * bao giờ đoán người dùng muốn mục catalog nào trong cả catalog 13k dòng — chỉ so với tên món
 * thật sự có trong plan hiện tại của chính họ), rồi dùng lại phép tính tương đương calo của
 * nutrition-food-substitution.engine.ts và updateMealItem của nutrition.service.ts (giờ đã an
 * toàn về tổng, xem recomputeMealAndDayTotals) để lưu việc đổi.
 *
 * Cố ý KHÔNG đi qua luồng hành động agent prepare()/confirm()/execute() mà
 * fitness-agent.service.ts của ai-service dùng cho hành động PT/program — đã xác nhận với
 * chủ sản phẩm: đây là rủi ro THẤP (miễn phí, đảo ngược được, tương đương dinh dưỡng theo cách
 * xây, không bao giờ đụng MỤC TIÊU calo/macro, chỉ đổi món nào lấp đầy nó), nên áp dụng trực
 * tiếp trong một lượt. Sự mơ hồ (bữa nào, món nào) không bao giờ bị đoán lặng lẽ — luôn trả một
 * phản hồi làm rõ (lựa chọn tường minh của chủ sản phẩm), mà caller phải giải quyết thành một
 * lời gọi thứ hai hẹp hơn thay vì hàm này chọn thay họ.
 */

export type SubstituteMealItemInput = {
  currentFoodMention: string;
  desiredFoodMention?: string | null;
  mode?: SubstituteMode;
  /** Gợi ý thu hẹp tùy chọn ("bữa trưa", "ngày 2") — lọc các bữa ứng viên TRƯỚC
     * bước kiểm tra mơ hồ, nhưng không bao giờ bỏ qua nó: nếu sau khi lọc vẫn khớp nhiều hơn
     * một bữa thì vẫn hỏi lại. */
  mealHint?: string | null;
  /** Đặt ở lần gọi THỨ HAI, sau khi caller giải quyết một phản hồi AMBIGUOUS bằng cách chọn
     * một trong các `candidates[].mealId` của nó — bỏ qua hoàn toàn bước xác định và nhắm đúng
     * bữa đó. */
  resolvedMealId?: string | null;
};

const MEAL_TYPE_LABEL_VI: Record<string, string> = {
  BREAKFAST: "Bữa sáng",
  LUNCH: "Bữa trưa",
  DINNER: "Bữa tối",
  SNACK: "Bữa phụ",
};

function mealLabel(dayNumber: number, mealType: string): string {
  return `${MEAL_TYPE_LABEL_VI[mealType] ?? mealType} — Ngày ${dayNumber}`;
}

type ItemMatch = { item: any; meal: any; day: any };

/** The displayed (Vietnamese) name or the USDA English name — a user may still say either. */
function itemMatchesMention(item: any, normalizedMention: string): boolean {
  if (!normalizedMention) return false;
  return [item.customFoodName || item.food?.name || "", item.food?.nameEn || ""].some((raw: string) => {
    const name = normalizeVietnamese(raw);
    return Boolean(name) && (name.includes(normalizedMention) || normalizedMention.includes(name));
  });
}

export const nutritionAgentService = {
  async substituteMealItem(userId: string, input: SubstituteMealItemInput) {
    const mention = input.currentFoodMention?.trim();
    if (!mention) return { status: "INVALID_INPUT" as const, message: "Thiếu tên món ăn cần đổi." };
    const mode: SubstituteMode = input.mode ?? "REPLACE";

    // Localized (Vietnamese display names) so the names matched and echoed back are the ones the user sees in the plan.
    const program = localizeProgramFoods(await prisma.nutritionProgram.findFirst({
      where: { userId, status: "ACTIVE" },
      include: { days: { include: { meals: { include: { items: { include: { food: true } } } } } } },
    }));
    if (!program) {
      return { status: "NO_ACTIVE_PROGRAM" as const, message: "Bạn chưa có thực đơn nào đang áp dụng để đổi món." };
    }

    let matches: ItemMatch[];
    if (input.resolvedMealId) {
      matches = [];
      for (const day of program.days) {
        for (const meal of day.meals) {
          if (meal.id !== input.resolvedMealId) continue;
          for (const item of meal.items) {
            if (itemMatchesMention(item, normalizeVietnamese(mention))) matches.push({ item, meal, day });
          }
        }
      }
    } else {
      const normalizedMention = normalizeVietnamese(mention);
      matches = [];
      for (const day of program.days) {
        for (const meal of day.meals) {
          for (const item of meal.items) {
            if (itemMatchesMention(item, normalizedMention)) matches.push({ item, meal, day });
          }
        }
      }
      if (input.mealHint?.trim()) {
        const hint = normalizeVietnamese(input.mealHint);
        const narrowed = matches.filter((m) => normalizeVietnamese(mealLabel(m.day.dayNumber, m.meal.mealType)).includes(hint));
        if (narrowed.length > 0) matches = narrowed; // only narrow if the hint actually matched something — never discard all candidates on a hint typo
      }
    }

    if (matches.length === 0) {
      return { status: "NOT_FOUND" as const, message: `Không tìm thấy món "${mention}" trong thực đơn hiện tại của bạn.` };
    }

    // Loại các bữa đã bị khóa bởi một completion COMPLETED/PARTIAL — cùng quy tắc mà
    // updateMealItem của nutrition.service.ts tự cưỡng chế; giữ các ứng viên nhất quán với
    // những gì thật sự sửa được tránh đưa ra một lựa chọn mà lần gọi tiếp theo sẽ 409.
    const mealIds = [...new Set(matches.map((m) => m.meal.id))];
    const lockedMealIds = new Set(
      (
        await prisma.nutritionMealCompletion.findMany({
          where: { userId, mealId: { in: mealIds }, status: { in: ["COMPLETED", "PARTIAL"] } },
          select: { mealId: true },
        })
      ).map((c: any) => c.mealId),
    );
    matches = matches.filter((m) => !lockedMealIds.has(m.meal.id));
    if (matches.length === 0) {
      return {
        status: "LOCKED" as const,
        message: `Tìm thấy "${mention}" nhưng bữa ăn đó đã được đánh dấu hoàn thành, không thể chỉnh sửa nữa.`,
      };
    }

    const byMeal = new Map<string, ItemMatch[]>();
    for (const m of matches) {
      const arr = byMeal.get(m.meal.id) ?? [];
      arr.push(m);
      byMeal.set(m.meal.id, arr);
    }

    if (byMeal.size > 1) {
      const candidates = [...byMeal.entries()].map(([mealId, ms]) => ({
        mealId,
        label: mealLabel(ms[0].day.dayNumber, ms[0].meal.mealType),
        itemName: ms[0].item.customFoodName || ms[0].item.food?.name,
      }));
      return {
        status: "AMBIGUOUS_MEAL" as const,
        message: `Có ${candidates.length} bữa trong thực đơn có món "${mention}". Bạn muốn đổi ở bữa nào?`,
        candidates,
      };
    }

    const mealMatches = [...byMeal.values()][0];
    if (mealMatches.length > 1) {
      return {
        status: "AMBIGUOUS_ITEM" as const,
        message: `Bữa này có nhiều món khớp với "${mention}". Bạn muốn đổi món nào?`,
        candidates: mealMatches.map((m) => ({
          itemId: m.item.id,
          itemName: m.item.customFoodName || m.item.food?.name,
          quantity: m.item.quantity,
        })),
      };
    }

    const { item, meal, day } = mealMatches[0];
    const profile = await fetchUserProfile(userId);
    const budgetLevel = (
      ["LOW", "NORMAL", "FLEXIBLE"].includes((profile?.nutritionBudgetLevel ?? "").toUpperCase())
        ? (profile!.nutritionBudgetLevel as string).toUpperCase()
        : "NORMAL"
    ) as BudgetLevel;
    const region = isVietnameseRegion(profile?.region) ? profile!.region : null;
    const vegetarianMode = dietaryPreferenceToVegetarianMode(profile?.dietaryPreference);
    const originalName = item.customFoodName || item.food?.name || mention;

    const substitution = await findFoodSubstitute({
      currentFoodId: item.foodId ?? null,
      currentFoodName: originalName,
      currentQuantityG: item.quantity,
      currentCalories: item.calories ?? 0,
      currentProtein: item.proteinGrams ?? 0,
      mode,
      budgetLevel,
      region,
      vegetarianMode,
      desiredFoodName: input.desiredFoodMention ?? null,
    });
    if (substitution.candidates.length === 0) {
      return { status: "NO_CANDIDATE" as const, message: substitution.note };
    }
    const chosen = substitution.candidates[0];

    await nutritionService.updateMealItem(item.id, userId, {
      foodId: chosen.foodId,
      customFoodName: null,
      quantity: chosen.quantityG,
      unit: "g",
      calories: chosen.calories,
      protein: chosen.protein,
      carbs: chosen.carbs,
      fat: chosen.fat,
    });

    return {
      status: "APPLIED" as const,
      message: `Đã đổi "${originalName}" thành "${chosen.foodName}" (${chosen.quantityG}g, ${chosen.calories} kcal) trong ${mealLabel(day.dayNumber, meal.mealType)}. ${substitution.note}`,
      itemId: item.id,
      mealId: meal.id,
      previousFoodName: originalName,
      newFood: chosen,
    };
  },
};
