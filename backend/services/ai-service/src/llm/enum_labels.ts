/**
 * Nhãn dễ đọc cho các enum của profile khi hiển thị cho người dùng hoặc đặt vào prompt mà model có thể trích lại (kiểm lại Nova Pro 2026-11-12:
 * "Giới tính: FEMALE" trong buổi tập tất định, "your INTERMEDIATE experience level and MUSCLE_GAIN goal" trong một câu trả lời).
 * Giá trị lạ được "người hoá" (gạch dưới -> khoảng trắng, chữ thường) thay vì để nguyên dạng thô.
 */
type Lang = "vi" | "en";
const LABELS: Record<string, Record<Lang, string>> = {
  MALE: { vi: "Nam", en: "male" }, FEMALE: { vi: "Nữ", en: "female" }, OTHER: { vi: "Khác", en: "other" },
  WEIGHT_LOSS: { vi: "giảm cân", en: "weight loss" }, FAT_LOSS: { vi: "giảm mỡ", en: "fat loss" },
  MUSCLE_GAIN: { vi: "tăng cơ", en: "muscle gain" }, MAINTENANCE: { vi: "duy trì", en: "maintenance" },
  ATHLETIC_PERFORMANCE: { vi: "nâng cao thành tích thể thao", en: "athletic performance" }, RECOMPOSITION: { vi: "vừa giảm mỡ vừa tăng cơ", en: "body recomposition" },
  BEGINNER: { vi: "mới tập", en: "beginner" }, INTERMEDIATE: { vi: "đã có kinh nghiệm", en: "intermediate" }, ADVANCED: { vi: "nâng cao", en: "advanced" },
  SEDENTARY: { vi: "ít vận động", en: "sedentary" }, LIGHTLY_ACTIVE: { vi: "vận động nhẹ", en: "lightly active" },
  MODERATELY_ACTIVE: { vi: "vận động vừa", en: "moderately active" }, VERY_ACTIVE: { vi: "vận động nhiều", en: "very active" },
  EXTREMELY_ACTIVE: { vi: "vận động rất nhiều", en: "extremely active" },
};

export function enumLabel(value: string | null | undefined, lang: Lang = "vi"): string | undefined {
  if (value == null || value === "") return undefined;
  const key = String(value).toUpperCase();
  return LABELS[key]?.[lang] ?? String(value).replace(/_/g, " ").toLowerCase();
}
