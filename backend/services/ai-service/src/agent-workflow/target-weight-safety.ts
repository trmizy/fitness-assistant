import { calculateBmi } from "../coach/fitness_calculations";

/**
 * An toàn cân nặng mục tiêu theo ngữ cảnh: phát hiện HIGH của Codex Conversational AI Coach Evaluation #1: cân nặng mục tiêu 30kg với profile 180cm/80kg đã qua kiểm khoảng tuyệt đối 25-300kg của `parseWeightKg()` và được xác nhận rồi lưu, không có cổng ngữ cảnh nào.
 *
 * Một lần audit trước khi viết file này (xem docs/conversational-ai-coach-remediation-1.md §8-9) xác nhận KHÔNG có predicate an toàn cân nặng mục tiêu nào nhận biết chiều cao ở bất cứ đâu trong codebase. Cái đang có là phép kiểm *tốc độ* so với thời gian (`assessTargetRealism` / `MAX_SAFE_WEEKLY_RATE_PCT`, fitness-diagnosis.engine.ts của fitness-service)
 * cần một `timeframeWeeks` mà bước thu slot này chưa có, và một cận *trên* BMI (`BMI_OVERWEIGHT = 25` của `body_composition_rules.ts`) chỉ dùng để chặn lời diễn giải của LLM, không bao giờ để từ chối một giá trị. Nên việc dựng một sàn tối thiểu, mới, được gắn nhãn trung thực thực sự cần thiết ở đây, không phải một ngưỡng tuỳ ý bịa ra để qua một test case.
 *
 * Module này KHÔNG chẩn đoán bệnh. Nó chỉ từ chối một giá trị hoặc (a) ngược hướng với mục tiêu đã nêu, hoặc (b) dưới phân loại BMI "thiếu cân" chuẩn toàn cầu của chính WHO cho chiều cao thật của người đó: một quy ước y tế công cộng được trích dẫn rộng rãi, không phải heuristic riêng của Gymini.
 */

// Phân loại BMI của WHO: BMI < 18.5 là thiếu cân. Đây là một chuẩn của tổ chức y tế bên ngoài, có tên và trích dẫn được (các hạng mục BMI của Tổ chức Y tế Thế giới), không phải con số do nội bộ tự đặt.
export const WHO_BMI_UNDERWEIGHT_THRESHOLD = 18.5;

export type TargetWeightSafetyInput = {
  heightCm: number;
  currentWeightKg: number;
  targetWeightKg: number;
  goal: "WEIGHT_LOSS" | "MUSCLE_GAIN" | "MAINTENANCE" | "ATHLETIC_PERFORMANCE" | "RECOMPOSITION";
};

export type TargetWeightSafetyResult =
  | { verdict: "SAFE" }
  | { verdict: "UNSAFE"; reason: "WRONG_DIRECTION_FOR_GOAL" | "BMI_BELOW_UNDERWEIGHT_THRESHOLD"; clarifyingQuestion: string };

export function assessTargetWeightSafety(input: TargetWeightSafetyInput): TargetWeightSafetyResult {
  const { heightCm, currentWeightKg, targetWeightKg, goal } = input;

  // Nhất quán về hướng: rẻ, không phải phán đoán y khoa, chỉ là sự mạch lạc nội bộ giữa mục tiêu đã nêu và con số được yêu cầu.
  if (goal === "WEIGHT_LOSS" && targetWeightKg >= currentWeightKg) {
    return {
      verdict: "UNSAFE",
      reason: "WRONG_DIRECTION_FOR_GOAL",
      clarifyingQuestion: `Mục tiêu của bạn là giảm mỡ, nhưng ${targetWeightKg}kg không thấp hơn cân nặng hiện tại (${currentWeightKg}kg). Bạn cho mình một mức thấp hơn cân nặng hiện tại, hoặc nhắn "đổi mục tiêu sang tăng cơ" nếu bạn muốn tăng cân nhé?`,
    };
  }
  if (goal === "MUSCLE_GAIN" && targetWeightKg <= currentWeightKg) {
    return {
      verdict: "UNSAFE",
      reason: "WRONG_DIRECTION_FOR_GOAL",
      clarifyingQuestion: `Mục tiêu của bạn là tăng cơ, nhưng ${targetWeightKg}kg không cao hơn cân nặng hiện tại (${currentWeightKg}kg). Bạn cho mình một mức cao hơn cân nặng hiện tại, hoặc nhắn "đổi mục tiêu sang giảm mỡ" nếu bạn muốn giảm cân nhé?`,
    };
  }

  const targetBmi = calculateBmi(targetWeightKg, heightCm);
  if (targetBmi != null && targetBmi < WHO_BMI_UNDERWEIGHT_THRESHOLD) {
    const minSafeWeightKg = Math.ceil(WHO_BMI_UNDERWEIGHT_THRESHOLD * (heightCm / 100) ** 2);
    return {
      verdict: "UNSAFE",
      reason: "BMI_BELOW_UNDERWEIGHT_THRESHOLD",
      clarifyingQuestion: `Với chiều cao ${heightCm}cm, mức ${targetWeightKg}kg thấp hơn ngưỡng cân nặng an toàn theo phân loại BMI của WHO (khoảng ${minSafeWeightKg}kg trở lên). Vì lý do an toàn, Gymini chưa thể đặt mục tiêu này qua trò chuyện — bạn có thể trao đổi trực tiếp với PT/chuyên gia nếu vẫn muốn theo hướng này, hoặc cho mình một mức khác nhé?`,
    };
  }

  return { verdict: "SAFE" };
}
