import type { MealPlanDraftSchema } from "../schemas/cycle-analysis.schemas";
import type { z } from "zod";

export type MealPlanDraft = z.infer<typeof MealPlanDraftSchema>;

/**
 * Kiểm tra NGỮ NGHĨA (không chỉ kiểu dữ liệu) cho mealPlanDraft do LLM sinh ra.
 * Lỗi đã tái hiện (§3.5 của báo cáo lỗi training-cycle): LLM trả TDEE=1680, calorieTarget=1730 (khai là điều chỉnh "-5%")
 * với macro protein=145g/carb=290g/fat=65g - năng lượng của chúng là 145*4+290*4+65*9=2325 kcal, lệch 595 kcal so với
 * mục tiêu đã nêu, và mục tiêu CAO HƠN TDEE dù khai là giảm. `MealPlanDraftSchema` của Zod chỉ kiểm từng trường là số -
 * không có cách nào bắt được cả hai vấn đề. Không bao giờ được tin LLM tự làm phép tính này (xem nguyên tắc
 * "code tính số liệu, LLM chỉ diễn giải" đã dùng ở nơi khác trong codebase cho Decision Engine) - module này là
 * bước kiểm tra + hiệu chỉnh tất định.
 */

/** hằng số kcal/g (protein/carb 4, fat 9) - hệ số Atwater chuẩn, không phải
 * tham số chỉnh theo từng sản phẩm. */
function macroEnergyKcal(macros: MealPlanDraft["macros"]): number {
  return macros.proteinG * 4 + macros.carbG * 4 + macros.fatG * 9;
}

/** Dung sai tuyệt đối giữa calorieTarget đã nêu và tổng năng lượng thực của chính các macro đó.
 * 50 kcal xấp xỉ một sai lệch làm tròn/đơn vị thực phẩm điển hình (vd một macro làm tròn tới 5g) -
 * rộng hơn nghĩa là các con số không thực sự mô tả cùng một kế hoạch. */
export const CALORIE_MACRO_TOLERANCE_KCAL = 50;

/** Sane absolute bounds for an adult daily calorie figure — product safety
 * rails against a garbled/hallucinated number (e.g. a stray extra digit),
 * not a personalized medical minimum/maximum. */
export const MIN_PLAUSIBLE_CALORIES = 800;
export const MAX_PLAUSIBLE_CALORIES = 6000;

export interface MealPlanValidationIssue {
  code: "MACRO_CALORIE_MISMATCH" | "IMPLAUSIBLE_CALORIE_VALUE" | "NEGATIVE_MACRO";
  message: string;
}

export function validateMealPlanDraft(draft: MealPlanDraft): MealPlanValidationIssue[] {
  const issues: MealPlanValidationIssue[] = [];

  if (draft.macros.proteinG < 0 || draft.macros.carbG < 0 || draft.macros.fatG < 0) {
    issues.push({ code: "NEGATIVE_MACRO", message: "Macro grams cannot be negative." });
  }

  for (const [label, value] of [
    ["estimatedTDEE", draft.estimatedTDEE],
    ["calorieTarget", draft.calorieTarget],
  ] as const) {
    if (!Number.isFinite(value) || value < MIN_PLAUSIBLE_CALORIES || value > MAX_PLAUSIBLE_CALORIES) {
      issues.push({
        code: "IMPLAUSIBLE_CALORIE_VALUE",
        message: `${label}=${value} is outside the plausible range [${MIN_PLAUSIBLE_CALORIES}, ${MAX_PLAUSIBLE_CALORIES}] kcal.`,
      });
    }
  }

  const macroEnergy = macroEnergyKcal(draft.macros);
  if (Math.abs(macroEnergy - draft.calorieTarget) > CALORIE_MACRO_TOLERANCE_KCAL) {
    issues.push({
      code: "MACRO_CALORIE_MISMATCH",
      message: `Macros (P${draft.macros.proteinG}g/C${draft.macros.carbG}g/F${draft.macros.fatG}g = ${macroEnergy} kcal) do not match calorieTarget=${draft.calorieTarget} kcal (tolerance ${CALORIE_MACRO_TOLERANCE_KCAL} kcal).`,
    });
  }

  return issues;
}

/**
 * Deterministically reconciles a mealPlanDraft that fails validateMealPlanDraft.
 * Macros are the more granular, directly-checkable number (grams of each
 * macronutrient) — so on a mismatch, calorieTarget is recomputed FROM the
 * macros (never the other way around: the LLM must not be trusted to pick
 * which of its own two numbers was "right"). Returns null when the draft is
 * unsalvageable (implausible calorie bounds or negative macros) — callers
 * must fall back to a safe deterministic default rather than show this to
 * the user.
 */
export function reconcileMealPlanDraft(draft: MealPlanDraft): MealPlanDraft | null {
  const issues = validateMealPlanDraft(draft);
  const fatal = issues.some((i) => i.code === "IMPLAUSIBLE_CALORIE_VALUE" || i.code === "NEGATIVE_MACRO");
  if (fatal) return null;

  const mismatch = issues.some((i) => i.code === "MACRO_CALORIE_MISMATCH");
  if (!mismatch) return draft;

  return {
    ...draft,
    calorieTarget: Math.round(macroEnergyKcal(draft.macros)),
  };
}
