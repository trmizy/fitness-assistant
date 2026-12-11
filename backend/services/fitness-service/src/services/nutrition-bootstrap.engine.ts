import { cycleThresholds } from "../config/cycle-thresholds.config";

/**
 * AI Nutrition Cycle Engine (Gymini) — phép tính tất định MỘT LẦN cho
 * NutritionGoal đầu tiên của người dùng ngay sau onboarding (spec §4/§5), khi
 * chưa có dữ liệu xu hướng cân nặng để nutrition-decision.engine.ts suy luận.
 *
 * Quy tắc kiến trúc, giống nutrition-decision.engine.ts: đây là nơi DUY NHẤT
 * được quyết định các con số ban đầu. LLM chỉ được diễn giải kết quả thành
 * lời giải thích và một thực đơn cụ thể (xem nutrition.processor.ts của
 * ai-service, được nutrition-onboarding-bootstrap.service.ts gọi với
 * dailyCaloriesTarget của engine này truyền vào tường minh) chứ không bao giờ
 * tính lại hay ghi đè. Cố ý tự chứa (không import từ ai-service) để đơn kê đầu
 * tiên vẫn tạo được khi ai-service/nhà cung cấp LLM sập (quy tắc fallback
 * spec §LI) — fitness-service không phụ thuộc ai-service cho phần này.
 *
 * Tóm tắt công thức: BMR (InBody nếu có, không thì Mifflin-St Jeor) x hệ số
 * hoạt động = TDEE (maintenanceCalories); mục tiêu giảm/tăng cơ cộng trừ một
 * tỉ lệ nhỏ của TDEE; protein tính theo g/kg, chất béo tối thiểu theo g/kg
 * (hoặc 25% calo nếu lớn hơn), phần calo còn lại là carb.
 */

export type Gender = "MALE" | "FEMALE" | "OTHER";
export type Goal = "WEIGHT_LOSS" | "MUSCLE_GAIN" | "MAINTENANCE" | "ATHLETIC_PERFORMANCE" | "RECOMPOSITION";
export type ActivityLevel =
  | "SEDENTARY"
  | "LIGHTLY_ACTIVE"
  | "MODERATELY_ACTIVE"
  | "VERY_ACTIVE"
  | "EXTREMELY_ACTIVE";
export type ExperienceLevel = "BEGINNER" | "INTERMEDIATE" | "ADVANCED";

export interface NutritionBootstrapInput {
  weightKg: number;
  heightCm: number;
  age: number;
  gender: Gender;
  goal: Goal;
  activityLevel: ActivityLevel;
  experienceLevel: ExperienceLevel | null;
  /** BMR đo bằng InBody (kcal/ngày), khi có — luôn được ưu tiên hơn ước
     * lượng Mifflin-St Jeor bên dưới (spec §V/§XX: dữ liệu InBody chính xác hơn
     * công thức bất cứ khi nào nó tồn tại). */
  measuredBmr?: number | null;
  /** Phase 2 safety hardening — được
     * nutrition-onboarding-bootstrap.service.ts đặt khi
     * nutritionBootstrapScreening() báo `professionalReviewRequired`. Bỏ hoàn toàn
     * phần thâm hụt/thặng dư theo mục tiêu và nhắm vào calo duy trì, bất kể
     * `goal` — không giữ lại con số (theo nguyên tắc "cảnh báo, không chặn cứng"
     * của UserProfile.SafetyScreeningStatus) nhưng cũng không đưa ra mức thâm
     * hụt/thặng dư mạnh cho người đã khai báo vấn đề sức khỏe khi chưa có người
     * xem xét. Protein/chất béo/nước và sàn an toàn vẫn tính như bình thường. */
  useMaintenanceOnly?: boolean;
}

export interface NutritionBootstrapResult {
  bmr: number;
  bmrFormula: "inbody_measured" | "mifflin_st_jeor";
  maintenanceCalories: number;
  targetCalories: number;
  deficitOrSurplusKcal: number;
  proteinGrams: number;
  carbGrams: number;
  fatGrams: number;
  waterMl: number;
  /** Mã lý do dạng máy đọc được cho màn giải thích "vì sao Gymini đặt các con
     * số này" (spec §XXVIII) — caller ghép thành câu cho người đọc, không bịa
     * theo từng lần gọi. */
  reasonCodes: string[];
  /** Chỉ là id thật có trong data/processed/evidence/_index.json. */
  evidenceIds: string[];
}

export interface MissingFieldsResult {
  ok: false;
  missingFields: string[];
}

export type NutritionBootstrapOutcome =
  | ({ ok: true } & NutritionBootstrapResult)
  | MissingFieldsResult;

const REQUIRED_FIELDS: Array<keyof NutritionBootstrapInput> = [
  "weightKg",
  "heightCm",
  "age",
  "gender",
  "goal",
  "activityLevel",
];

/** Kiểm tra các field profile tối thiểu cần để tính bất cứ thứ gì (spec
 * §XXXIII: "cần thêm N field", không bao giờ là form 20 field chặn hết). KHÔNG
 * yêu cầu experienceLevel hay InBody — cả hai chỉ là tinh chỉnh tùy chọn (thiếu
 * experienceLevel thì dùng tỉ lệ tương đương INTERMEDIATE bên dưới; thiếu
 * InBody thì dùng ước lượng Mifflin-St Jeor). */
export function findMissingBootstrapFields(
  input: Partial<Record<keyof NutritionBootstrapInput, unknown>>,
): string[] {
  return REQUIRED_FIELDS.filter((field) => {
    const value = input[field];
    return value === null || value === undefined || (typeof value === "number" && Number.isNaN(value));
  });
}

// Protein g/kg: giảm mỡ/tăng cơ lấy theo trình độ (mặc định INTERMEDIATE khi chưa rõ); mục tiêu duy trì/hiệu suất dùng một mức phẳng.
function proteinGPerKgFor(goal: Goal, experienceLevel: ExperienceLevel | null): number {
  const t = cycleThresholds.nutritionBootstrap;
  if (goal === "RECOMPOSITION") return t.proteinGPerKgRecomposition;
  if (goal === "WEIGHT_LOSS" || goal === "MUSCLE_GAIN") {
    return t.proteinGPerKgByExperience[experienceLevel ?? "INTERMEDIATE"];
  }
  return t.proteinGPerKgMaintenance;
}

// Tính đơn dinh dưỡng đầu tiên. Các hệ số (activityMultiplier, tỉ lệ thâm hụt/thặng dư, g/kg protein, sàn chất béo, nước ml/kg)
// nằm trong cycleThresholds.nutritionBootstrap (có thể chỉnh qua env). Hàm thuần: cùng đầu vào luôn ra cùng kết quả.
export function computeInitialNutritionPrescription(
  input: NutritionBootstrapInput,
): NutritionBootstrapResult {
  const t = cycleThresholds.nutritionBootstrap;
  const reasonCodes: string[] = [];
  const evidenceIds: string[] = [];

  let bmr: number;
  let bmrFormula: NutritionBootstrapResult["bmrFormula"];
  if (input.measuredBmr && input.measuredBmr > 0) {
    bmr = Math.round(input.measuredBmr);
    bmrFormula = "inbody_measured";
    reasonCodes.push("BMR_FROM_INBODY_MEASUREMENT");
  } else {
    // Mifflin-St Jeor: BMR = 10 x cân nặng(kg) + 6.25 x chiều cao(cm) - 5 x tuổi + hằng số giới (nam +5, nữ -161, khác 0).
    const genderTerm = input.gender === "MALE" ? 5 : input.gender === "FEMALE" ? -161 : 0;
    bmr = Math.round(10 * input.weightKg + 6.25 * input.heightCm - 5 * input.age + genderTerm);
    bmrFormula = "mifflin_st_jeor";
    reasonCodes.push("BMR_FROM_MIFFLIN_ST_JEOR_ESTIMATE");
    evidenceIds.push("mifflin-1990-original-equation");
  }

  const activityFactor = t.activityMultiplier[input.activityLevel];
  const maintenanceCalories = Math.round(bmr * activityFactor);

  let targetCalories = maintenanceCalories;
  let deficitOrSurplusKcal = 0;
  const experienceKey = input.experienceLevel ?? "INTERMEDIATE";
  if (input.useMaintenanceOnly) {
    // Safety hardening — xem doc của NutritionBootstrapInput.useMaintenanceOnly.
    // Cố ý bỏ qua hẳn các nhánh WEIGHT_LOSS/MUSCLE_GAIN bên dưới thay vì tính rồi
    // bỏ đi mức thâm hụt/thặng dư, để không tồn tại đường nào mà một con số mạnh
    // được tính ra cho người dùng đã bị gắn cờ.
    reasonCodes.push("MAINTENANCE_ONLY_PENDING_SAFETY_SCREENING_REVIEW");
  } else if (input.goal === "WEIGHT_LOSS") {
    const pct = t.deficitFractionByExperience[experienceKey];
    deficitOrSurplusKcal = -Math.round(maintenanceCalories * pct);
    targetCalories = maintenanceCalories + deficitOrSurplusKcal;
    reasonCodes.push("INITIAL_DEFICIT_FOR_WEIGHT_LOSS_GOAL");
    evidenceIds.push("hall-2011-dynamic-energy-balance", "garthe-2011-weight-loss-rate-athletes");
  } else if (input.goal === "RECOMPOSITION") {
    deficitOrSurplusKcal = -Math.round(maintenanceCalories * t.deficitFractionRecomposition);
    targetCalories = maintenanceCalories + deficitOrSurplusKcal;
    reasonCodes.push("INITIAL_SMALL_DEFICIT_FOR_RECOMPOSITION_GOAL");
    evidenceIds.push("hall-2011-dynamic-energy-balance");
  } else if (input.goal === "MUSCLE_GAIN") {
    const pct = t.surplusFractionByExperience[experienceKey];
    deficitOrSurplusKcal = Math.round(maintenanceCalories * pct);
    targetCalories = maintenanceCalories + deficitOrSurplusKcal;
    reasonCodes.push("INITIAL_SURPLUS_FOR_MUSCLE_GAIN_GOAL");
    evidenceIds.push("slater-2019-energy-surplus-hypertrophy");
  } else {
    reasonCodes.push("MAINTENANCE_CALORIES_FOR_MAINTENANCE_OR_PERFORMANCE_GOAL");
  }

  // Sàn an toàn — không bao giờ đề xuất đơn thấp hơn mức này bất kể mục tiêu/
  // trình độ (cùng sàn mà các điều chỉnh thích ứng của nutrition-decision.engine.ts
  // tuân theo, nên mục tiêu đầu tiên và mọi điều chỉnh về sau dùng chung một rào chắn).
  targetCalories = Math.max(cycleThresholds.nutritionAdaptive.minPrescriptionCalories, targetCalories);

  const proteinGPerKg = proteinGPerKgFor(input.goal, input.experienceLevel);
  const proteinGrams = Math.round(input.weightKg * proteinGPerKg);
  evidenceIds.push("issn-protein-2017");

  const fatFloorGrams = Math.round(input.weightKg * t.fatFloorGPerKg);
  const proteinKcal = proteinGrams * 4;
  // Chất béo mặc định chiếm ~25% tổng calo (nằm trong khoảng AMDR 20-35%), kéo
  // lên mức sàn chất béo thiết yếu nếu 25% không đủ — không bao giờ kéo xuống,
  // vì sàn là mức tối thiểu chứ không phải mục tiêu. 1 g chất béo = 9 kcal;
  // 1 g protein/carb = 4 kcal; carb nhận phần calo còn lại sau protein và chất béo.
  const fatFromPct = Math.round((targetCalories * 0.25) / 9);
  const fatGrams = Math.max(fatFloorGrams, fatFromPct);
  evidenceIds.push("iom-amdr-macronutrients");
  const fatKcal = fatGrams * 9;

  const remainingKcal = Math.max(0, targetCalories - proteinKcal - fatKcal);
  const carbGrams = Math.round(remainingKcal / 4);

  const waterMl = Math.round(input.weightKg * t.waterMlPerKg);
  evidenceIds.push("nata-fluid-replacement-2017");

  return {
    bmr,
    bmrFormula,
    maintenanceCalories,
    targetCalories,
    deficitOrSurplusKcal,
    proteinGrams,
    carbGrams,
    fatGrams,
    waterMl,
    reasonCodes,
    evidenceIds: Array.from(new Set(evidenceIds)),
  };
}
