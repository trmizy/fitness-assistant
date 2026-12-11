/**
 * Cân nặng mong muốn còn hợp lý theo chiều cao hay không. Mục đích là chặn lỗi gõ (ví dụ 20 kg cho người cao 1m73)
 * trước khi nó đi vào cảnh báo mục tiêu và dự báo, không phải đánh giá y khoa. Ngưỡng là PRODUCT_HEURISTIC:
 * BMI 16 là mức "rất thấp" mà bộ gợi ý mục tiêu đang dùng (dưới 18 tuổi nới xuống 14), 45 là trần rộng rãi.
 */
const MIN_TARGET_BMI_ADULT = 16;
const MIN_TARGET_BMI_MINOR = 14;
const MAX_TARGET_BMI = 45;

export function targetWeightRange(heightCm?: number | null, age?: number | null): { minKg: number; maxKg: number } | null {
  if (typeof heightCm !== "number" || !(heightCm > 0)) return null;
  const m2 = (heightCm / 100) ** 2;
  const minBmi = typeof age === "number" && age < 18 ? MIN_TARGET_BMI_MINOR : MIN_TARGET_BMI_ADULT;
  return { minKg: Math.ceil(minBmi * m2), maxKg: Math.floor(MAX_TARGET_BMI * m2) };
}

/**
 * Ngoài khoảng vẫn được chấp nhận khi nó đi về phía khoảng đó so với cân nặng hiện tại (người đang rất nhẹ đặt mục tiêu
 * tăng, người đang rất nặng đặt mục tiêu giảm). Chưa biết chiều cao thì không phán xét.
 */
export function isPlausibleTargetWeight(
  targetKg: number,
  body: { heightCm?: number | null; currentWeightKg?: number | null; age?: number | null },
): boolean {
  const range = targetWeightRange(body.heightCm, body.age);
  if (!range) return true;
  const current = body.currentWeightKg;
  if (targetKg < range.minKg) return typeof current === "number" && targetKg >= current;
  if (targetKg > range.maxKg) return typeof current === "number" && targetKg <= current;
  return true;
}
