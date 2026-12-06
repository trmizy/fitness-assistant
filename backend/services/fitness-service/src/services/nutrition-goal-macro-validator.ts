/**
 * Kiểm tra tất định tính nhất quán Atwater cho một lần lưu NutritionGoal
 * (PUT /nutrition/goals). Bối cảnh gốc: ca tái hiện của báo cáo lỗi AI-nutrition là
 * một goal lưu 3000 kcal / 150g protein / 200g carb / 65g chất béo — mà macro của nó
 * (150*4 + 200*4 + 65*9 = 1985 kcal) chỉ cộng ra 1985 kcal chứ không phải 3000 —
 * vẫn được lưu và hiển thị không cảnh báo. Mô phỏng mẫu có sẵn cho mealPlanDraft của
 * cycle-assessment do LLM sinh (ai-service/src/llm/meal-plan-validator.ts) — cùng dung
 * sai, cùng hằng số Atwater — áp cho đường lưu NutritionGoal phía người dùng/PT.
 *
 * Calorie-floor audit (2026-09-07): phát hiện ba con số "calo tối thiểu" KHÁC NHAU
 * trong codebase — 1200 của các engine tất định
 * (cycleThresholds.nutritionAdaptive.minPrescriptionCalories, "rào chắn an toàn cơ
 * bản, không phải mức tối thiểu lâm sàng"), 800 hard-code không giải thích trong schema
 * Zod của PT-modify, và KHÔNG có sàn nào ở việc client tự sửa goal (PUT /nutrition/goals
 * chỉ kiểm `.positive()`) — nên một client, hoặc PT hành động thay client, có thể lưu
 * mục tiêu calo thấp tùy ý (kể cả một chữ số) qua hai đường nhập trực tiếp đó trong khi
 * chỉ các đường do AI suy ra thật sự được bảo vệ. Sửa bằng cách cho mọi đường nhập
 * trực tiếp (client tự sửa, PT modify) dùng chung MỘT check sàn này, dùng lại hằng
 * số 1200 có sẵn thay vì bịa số mới — xem assertCalorieFloor bên dưới.
 */
import { cycleThresholds } from "../config/cycle-thresholds.config";

// Năng lượng quy đổi Atwater: protein 4, carb 4, chất béo 9 kcal mỗi gram.
export const ATWATER_KCAL_PER_GRAM = { protein: 4, carb: 4, fat: 9 } as const;

// PRODUCT_HEURISTIC: khớp dung sai của meal-plan-validator.ts bên ai-service —
// xấp xỉ một lần làm tròn gram điển hình, không phải con số suy từ lâm sàng (50 kcal).
export const MACRO_CALORIE_TOLERANCE_KCAL = 50;

export interface NutritionGoalMacroCheck {
  statedCalories: number;
  computedCalories: number;
  discrepancyKcal: number;
  consistent: boolean;
}

// So calo khai báo với calo tính từ macro (protein*4 + carb*4 + fat*9); nhất quán khi chênh không quá dung sai.
export function checkNutritionGoalMacroConsistency(
  calories: number,
  protein: number,
  carbs: number,
  fat: number,
  toleranceKcal: number = MACRO_CALORIE_TOLERANCE_KCAL,
): NutritionGoalMacroCheck {
  const computedCalories =
    protein * ATWATER_KCAL_PER_GRAM.protein +
    carbs * ATWATER_KCAL_PER_GRAM.carb +
    fat * ATWATER_KCAL_PER_GRAM.fat;
  const discrepancyKcal = Math.round(computedCalories - calories);
  return {
    statedCalories: calories,
    computedCalories: Math.round(computedCalories),
    discrepancyKcal,
    consistent: Math.abs(discrepancyKcal) <= toleranceKcal,
  };
}

/** Throw 400 (không bao giờ lặng lẽ kẹp — đây là một con số do client/PT TỰ GÕ
 * rõ ràng, không phải một phép tính nội bộ của engine; lặng lẽ ghi đè thứ ai đó
 * thật sự gõ sẽ làm ý định lệch với thứ được lưu, cùng lý do mà
 * checkNutritionGoalMacroConsistency ở trên áp cho macro không khớp). Phép kẹp
 * `Math.max(floor, targetCalories)` của các ENGINE bootstrap/thích ứng là một mẫu
 * khác, vẫn đúng, cho con số CHÚNG tính, không phải con số một người nhập. */
export function assertCalorieFloor(calories: number, context: "CLIENT" | "PT"): void {
  const floor = cycleThresholds.nutritionAdaptive.minPrescriptionCalories;
  if (calories >= floor) return;
  const message =
    context === "PT"
      ? `Mục tiêu ${calories} kcal thấp hơn mức an toàn tối thiểu (${floor} kcal). Nếu đây là chỉ định có giám sát y tế đặc biệt, vui lòng liên hệ đội ngũ kỹ thuật — hệ thống hiện chưa hỗ trợ vượt sàn này.`
      : `Mục tiêu ${calories} kcal thấp hơn mức an toàn tối thiểu (${floor} kcal/ngày). Vui lòng đặt mục tiêu cao hơn, hoặc trao đổi với PT/bác sĩ nếu bạn thực sự cần một mức thấp hơn.`;
  throw {
    status: 400,
    message,
    code: "NUTRITION_GOAL_BELOW_SAFETY_FLOOR",
    minCalories: floor,
  };
}
