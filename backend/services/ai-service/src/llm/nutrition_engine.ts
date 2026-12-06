/**
 * Engine tính toán + kiểm tra dinh dưỡng tất định.
 *
 * Bối cảnh nguyên nhân gốc: câu trả lời dinh dưỡng của AI chat trước đây được tạo hoặc bởi (a) template cứng
 * "chưa có thực đơn đã lưu" (nutrition_context.ts) hoặc (b) một LLM bị yêu cầu tự làm phép tính mà
 * không có kiểm tra phía server. Không đường nào kiểm tra rằng một mục tiêu đã lưu/được trích
 * (vd "3000 kcal | 150g protein | 200g carb | 65g fat") thực sự cộng lại đúng
 * (150*4 + 200*4 + 65*9 = 1985 kcal, không phải 3000), và cũng không đường nào giải quyết
 * xung đột giữa cân nặng cache trong profile và cân nặng người dùng vừa gõ ở tin nhắn hiện tại.
 *
 * Module này là nguồn sự thật duy nhất cho phép tính đó - LLM chỉ được giải thích kết quả tính ở đây,
 * không bao giờ được tự bịa. Mọi hàm xuất ra đều thuần (không I/O), nên test đơn vị được hoàn toàn
 * mà không cần LLM/DB đang chạy.
 */

// ── Atwater conversion ───────────────────────────────────────────────────

export const ATWATER_KCAL_PER_GRAM = {
  protein: 4,
  carb: 4,
  fat: 9,
} as const;

export function computeMacroCalories(
  proteinG: number,
  carbG: number,
  fatG: number,
): number {
  return (
    proteinG * ATWATER_KCAL_PER_GRAM.protein +
    carbG * ATWATER_KCAL_PER_GRAM.carb +
    fatG * ATWATER_KCAL_PER_GRAM.fat
  );
}

// PRODUCT_HEURISTIC: dung sai tuyệt đối 50 kcal phản chiếu quy ước của meal-plan-validator.ts
// dùng cho luồng mealPlanDraft của training-cycle - xấp xỉ một lỗi làm tròn gram điển hình,
// không phải con số suy ra từ lâm sàng.
export const MACRO_CALORIE_TOLERANCE_KCAL = 50;

export interface MacroCalorieCheck {
  statedCalories: number;
  computedCalories: number;
  discrepancyKcal: number;
  consistent: boolean;
}

/** Kiểm tra gram protein/carb/fat (Atwater 4/4/9) có thực sự cộng ra
 * mục tiêu calo đã nêu hay không, trong dung sai MACRO_CALORIE_TOLERANCE_KCAL. */
export function checkMacroCalorieConsistency(
  statedCalories: number,
  proteinG: number,
  carbG: number,
  fatG: number,
  toleranceKcal: number = MACRO_CALORIE_TOLERANCE_KCAL,
): MacroCalorieCheck {
  const computedCalories = computeMacroCalories(proteinG, carbG, fatG);
  const discrepancyKcal = Math.round(computedCalories - statedCalories);
  return {
    statedCalories,
    computedCalories: Math.round(computedCalories),
    discrepancyKcal,
    consistent: Math.abs(discrepancyKcal) <= toleranceKcal,
  };
}

// ── Trích macro người dùng nêu (bug report Q3: "Đánh giá 3000 kcal, 150g
// protein, 200g carb, 65g fat") ───────────────────────────────────────────
// Trước đây, khi người dùng nêu một bộ số MỚI cần kiểm (không phải NutritionGoal
// đã lưu) thì không có kiểm tra tất định nào - LLM phải tự làm phép tính
// Atwater, đúng loại phép tính mà nguyên tắc của codebase này nói không bao giờ được
// giao cho model. Hàm này trích mọi bộ số {calories, protein, carbs, fat} được nêu
// cùng nhau trong một tin nhắn để orchestrator đưa chúng qua
// checkMacroCalorieConsistency() TRƯỚC lời gọi LLM và đưa kết quả thật
// vào làm sự thật nền.

export interface ClaimedMacros {
  calories?: number;
  proteinG?: number;
  carbG?: number;
  fatG?: number;
}

export function extractClaimedMacros(message: string): ClaimedMacros | undefined {
  const q = message.toLowerCase();
  const calMatch = /\b(\d{2,5})\s*(kcal|calo|calories)\b/i.exec(q);
  const proteinMatch = /\b(\d{1,4})\s*g\w*\s*(protein|đạm|dam)\b/i.exec(q);
  const carbMatch = /\b(\d{1,4})\s*g\w*\s*(carb|carbohydrate)\b/i.exec(q);
  const fatMatch = /\b(\d{1,4})\s*g\w*\s*(fat|chất béo|chat beo)\b/i.exec(q);

  const result: ClaimedMacros = {
    calories: calMatch ? Number(calMatch[1]) : undefined,
    proteinG: proteinMatch ? Number(proteinMatch[1]) : undefined,
    carbG: carbMatch ? Number(carbMatch[1]) : undefined,
    fatG: fatMatch ? Number(fatMatch[1]) : undefined,
  };
  // Chỉ có ý nghĩa khi có số calo VÀ ít nhất hai trong ba
  // macro - một con số lạc lõng đơn lẻ (vd "500g rice") không phải một khẳng định
  // đáng kiểm.
  const macroCount = [result.proteinG, result.carbG, result.fatG].filter(
    (v) => v != null,
  ).length;
  if (result.calories == null || macroCount < 2) return undefined;
  return result;
}

// ── Giải quyết xung đột cân nặng (quy tắc ưu tiên Part 3) ──────────

export type WeightSource =
  | "message_stated"
  | "conversation_confirmed"
  | "latest_measurement"
  | "profile_cache"
  | "none";

export interface WeightResolution {
  weightKg?: number;
  source: WeightSource;
  /** True khi giá trị được dùng khác một giá trị khác đã biết của
   * người dùng này (vd vừa nói 76kg, InBody mới nhất là 73.2kg). Tầng
   * trả lời phải nêu điều này tường minh, không bao giờ âm thầm chọn một giá trị. */
  conflict: boolean;
  conflictNote?: string;
  /** Các giá trị KHÔNG được dùng, để minh bạch trong câu trả lời. */
  alternateWeightKg?: number;
  alternateSource?: WeightSource;
}

/**
 * Trích cân nặng (kg) mà người dùng nêu rõ trong tin nhắn HIỆN TẠI,
 * vd "tôi nặng 76kg", "76 kg", "cân nặng hiện tại 76kg", "weight 76kg".
 * Cố ý thận trọng: chỉ kích hoạt khi có một con số rõ ràng ngay cạnh
 * "kg" hoặc từ chỉ cân nặng ("nặng"/"cân nặng"/"weight") - một số trần
 * ở chỗ khác trong tin nhắn (rep, set, ngày) không bao giờ được đọc nhầm là cân nặng cơ thể.
 */
export function extractStatedWeightKg(message: string): number | undefined {
  const q = message
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/đ/g, "d");

  // "76kg", "76 kg", "nang 76kg", "toi nang 76 kg", "can nang 76kg"
  const patterns = [
    /(?:nang|weight|can nang)\s*(?:hien tai\s*)?(?:la\s*)?(\d{2,3}(?:[.,]\d)?)\s*kg\b/,
    /\b(\d{2,3}(?:[.,]\d)?)\s*kg\b.{0,15}\b(?:nang|weight)\b/,
    /\b(\d{2,3}(?:[.,]\d)?)\s*kg\b/,
  ];
  for (const p of patterns) {
    const m = q.match(p);
    if (m) {
      const value = Number(m[1].replace(",", "."));
      // Giới hạn cân nặng người lớn hợp lý - chống đọc nhầm một
      // con số không liên quan (vd "76kg tạ" không phải trường hợp thật, nhưng một
      // "500kg" hay "1kg" gõ nhầm không được âm thầm thành cân nặng "chính thức").
      if (Number.isFinite(value) && value >= 25 && value <= 300) return value;
    }
  }
  return undefined;
}

/** Cách nói ghi đè tường minh "bỏ qua dữ liệu đã lưu, dùng số tôi vừa đưa" -
 * yêu cầu "bỏ qua dữ liệu đã lưu" của Part 3. */
export function requestsIgnoreSavedData(message: string): boolean {
  const q = message
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/đ/g, "d");
  return /\bbo qua\b.{0,20}\b(du lieu|thong tin|so lieu)\b.{0,15}\b(da luu|cu|inbody)\b/.test(
    q,
  );
}

export interface WeightInputs {
  /** Từ văn bản tin nhắn HIỆN TẠI. */
  messageStatedWeightKg?: number;
  /** Người dùng có yêu cầu tường minh ghi đè dữ liệu đã lưu bằng
   * giá trị nêu trong tin nhắn hay không. */
  ignoreSavedData?: boolean;
  /** Số đo thật mới nhất (InBody), kèm timestamp của chính nó. */
  latestMeasurement?: { weightKg?: number; measuredAt?: string };
  /** Cache "hiện tại" phi chuẩn hoá trên profile (có thể trễ so với số đo
   * mới nhất, hoặc là giá trị duy nhất có cho các tài khoản chưa có lịch sử
   * InBody). */
  profileCurrentWeightKg?: number;
}

/**
 * Quyết định dùng giá trị cân nặng nào theo thứ tự ưu tiên của Part 3:
 *   1. Giá trị tường minh trong tin nhắn hiện tại
 *   2. (giá trị đã xác nhận trong hội thoại - không giải quyết ở đây; tầng orchestrator
 *      gộp mọi xác nhận ở lượt trước vào messageStatedWeightKg trước
 *      khi gọi hàm này, vì việc đó cần truy cập lịch sử chat mà hàm thuần
 *      này cố ý không nhận)
 *   3. Số đo mới nhất (InBody) có timestamp
 *   4. Cache của profile
 *   5. không có - caller phải hỏi
 * Không bao giờ âm thầm chọn một giá trị khi tin nhắn và số đo lệch nhau
 * một mức có ý nghĩa lâm sàng - nó gắn cờ xung đột để tầng trả lời nêu tường minh,
 * trong khi vẫn trả một giá trị dùng được để trợ lý có thể tiếp tục
 * (theo ví dụ minh hoạ trong chính spec).
 */
export function resolveWeightForCalculation(
  inputs: WeightInputs,
): WeightResolution {
  const {
    messageStatedWeightKg,
    ignoreSavedData,
    latestMeasurement,
    profileCurrentWeightKg,
  } = inputs;
  const measurementKg = latestMeasurement?.weightKg;

  // PRODUCT_HEURISTIC: chênh > 1.5kg được coi là xung đột "thật"
  // đáng nêu (không phải nhiễu số lẻ / chênh lệch cân lại trong ngày).
  const CONFLICT_THRESHOLD_KG = 1.5;

  if (messageStatedWeightKg != null) {
    const conflict =
      measurementKg != null &&
      Math.abs(messageStatedWeightKg - measurementKg) > CONFLICT_THRESHOLD_KG;
    return {
      weightKg: messageStatedWeightKg,
      source: "message_stated",
      conflict,
      conflictNote: conflict
        ? `Bạn vừa cung cấp ${messageStatedWeightKg}kg, khác với số đo InBody gần nhất (${measurementKg}kg${
            latestMeasurement?.measuredAt
              ? ` — đo ngày ${latestMeasurement.measuredAt}`
              : ""
          }). ${ignoreSavedData ? "Mình dùng số bạn vừa cung cấp theo yêu cầu." : "Mình dùng số bạn vừa cung cấp cho câu trả lời này."}`
        : undefined,
      alternateWeightKg: conflict ? measurementKg : undefined,
      alternateSource: conflict ? "latest_measurement" : undefined,
    };
  }

  if (measurementKg != null) {
    return { weightKg: measurementKg, source: "latest_measurement", conflict: false };
  }

  if (profileCurrentWeightKg != null) {
    return { weightKg: profileCurrentWeightKg, source: "profile_cache", conflict: false };
  }

  return { source: "none", conflict: false };
}

// ── Đánh giá protein g/kg (Part 5) ─────────────────────────────────

// SCIENTIFIC_EVIDENCE: khoảng 1.4-2.0 g/kg/ngày cho người lớn vận động
// - Jäger et al. 2017 (ISSN Position Stand: Protein and Exercise), PMID
// 28642676, DOI 10.1186/s12970-017-0177-8. 1.6 g/kg là điểm khởi đầu thực tế
// hay được trích NẰM TRONG khoảng đó, không phải một ngưỡng riêng.
export const PROTEIN_EVIDENCE_RANGE_G_PER_KG = { floor: 1.4, ceiling: 2.0 };
export const PROTEIN_PRACTICAL_STARTING_POINT_G_PER_KG = 1.6;
// PRODUCT_HEURISTIC: trên mức này thì gắn cờ "rất cao" - đáng có ghi chú về sự đa dạng/
// xem xét y khoa - không tự nó là giới hạn an toàn cứng cho người lớn khoẻ mạnh.
export const PROTEIN_VERY_HIGH_G_PER_KG = 2.5;

export type ProteinIntakeTier =
  | "below_range"
  | "within_range"
  | "very_high";

export interface ProteinEvaluation {
  proteinG: number;
  weightKg: number;
  gPerKg: number;
  tier: ProteinIntakeTier;
  note: string;
}

export function evaluateProteinIntake(
  proteinG: number,
  weightKg: number,
): ProteinEvaluation {
  const gPerKg = weightKg > 0 ? proteinG / weightKg : 0;
  const rounded = Math.round(gPerKg * 100) / 100;
  let tier: ProteinIntakeTier;
  let note: string;
  if (gPerKg < PROTEIN_EVIDENCE_RANGE_G_PER_KG.floor) {
    tier = "below_range";
    note = `${rounded} g/kg/ngày thấp hơn khoảng tham chiếu ${PROTEIN_EVIDENCE_RANGE_G_PER_KG.floor}-${PROTEIN_EVIDENCE_RANGE_G_PER_KG.ceiling} g/kg cho người tập luyện.`;
  } else if (gPerKg > PROTEIN_VERY_HIGH_G_PER_KG) {
    tier = "very_high";
    note = `${rounded} g/kg/ngày cao hơn đáng kể so với khoảng tham chiếu ${PROTEIN_EVIDENCE_RANGE_G_PER_KG.floor}-${PROTEIN_EVIDENCE_RANGE_G_PER_KG.ceiling} g/kg — mức này thường không cần thiết và có thể chiếm chỗ của carb/fat/chất xơ trong khẩu phần.`;
  } else {
    tier = "within_range";
    const nearCeiling = gPerKg >= PROTEIN_EVIDENCE_RANGE_G_PER_KG.ceiling - 0.15;
    note = nearCeiling
      ? `${rounded} g/kg/ngày nằm ở đầu trên của khoảng thường dùng cho người tập (${PROTEIN_EVIDENCE_RANGE_G_PER_KG.floor}-${PROTEIN_EVIDENCE_RANGE_G_PER_KG.ceiling} g/kg).`
      : `${rounded} g/kg/ngày nằm trong khoảng thường dùng cho người tập (${PROTEIN_EVIDENCE_RANGE_G_PER_KG.floor}-${PROTEIN_EVIDENCE_RANGE_G_PER_KG.ceiling} g/kg).`;
  }
  return { proteinG, weightKg, gPerKg: rounded, tier, note };
}

// ── Kiểm tra hợp lý mức thặng dư tăng cân (quy tắc thặng dư tăng cơ Part 4) ─

// PRODUCT_HEURISTIC: dải thặng dư mặc định thận trọng cho tăng cơ.
// Bằng chứng không xác lập một mức thặng dư tối ưu duy nhất (Slater et al.
// 2019; Helms et al. 2023 "small vs large surplus") - đây là điểm
// khởi đầu để cá nhân hoá, không phải đơn thuốc.
export const CONSERVATIVE_SURPLUS_PCT = { min: 0.05, max: 0.15 };
export const LARGE_SURPLUS_WARNING_PCT = 0.2;

export interface SurplusEvaluation {
  surplusPct: number;
  isLarge: boolean;
  note: string;
}

export function evaluateCalorieSurplus(
  maintenanceCalories: number,
  targetCalories: number,
): SurplusEvaluation {
  const surplusPct =
    maintenanceCalories > 0
      ? (targetCalories - maintenanceCalories) / maintenanceCalories
      : 0;
  const isLarge = surplusPct > LARGE_SURPLUS_WARNING_PCT;
  const note = isLarge
    ? `Mức thặng dư ~${Math.round(surplusPct * 100)}% cao hơn khoảng bảo thủ thường dùng (${Math.round(CONSERVATIVE_SURPLUS_PCT.min * 100)}-${Math.round(CONSERVATIVE_SURPLUS_PCT.max * 100)}%) — thặng dư lớn thường tăng tích mỡ nhiều hơn mà không tăng thêm lợi ích xây cơ tương ứng.`
    : `Mức thặng dư ~${Math.round(surplusPct * 100)}% nằm trong khoảng bảo thủ, phù hợp để điều chỉnh dần theo xu hướng cân nặng thực tế.`;
  return { surplusPct: Math.round(surplusPct * 1000) / 1000, isLarge, note };
}

// ── Ước lượng calo/TDEE tất định (Part 4) ──────────────────────────

// Lỗ hổng gốc: không hàm nào trong codebase tính ước lượng BMR/TDEE -
// một câu hỏi kiểu CALORIE_ESTIMATION ("mình cần bao nhiêu calo
// một ngày?") không có gì để đưa vào làm sự thật nền, nên LLM phải
// tự làm phép tính (hoặc tệ hơn, tự bịa con số), đúng điều mà doc comment
// cấp file của module này nói không bao giờ được xảy ra. Đây là nguồn sự thật duy nhất cho ước lượng đó:
// nó KHÔNG BAO GIỜ đoán một đầu vào còn thiếu - checkCalorieEstimationInputs() phải báo
// `complete: true` trước khi estimateTdee() được gọi, và orchestrator được kỳ vọng hỏi
// người dùng đúng các trường mà checkCalorieEstimationInputs() liệt kê
// thay vì rơi về một mặc định giả định.

export type BiologicalSexForBmr = "male" | "female";

export type ActivityLevel =
  | "sedentary"
  | "light"
  | "moderate"
  | "active"
  | "very_active";

// SCIENTIFIC_EVIDENCE: hệ số hoạt động TDEE chuẩn xây trên BMR
// Mifflin-St Jeor - các dải dùng khắp y văn dinh dưỡng thể thao
// (vd tóm tắt trong joint position stand ACSM/AND/DC 2016). Đây là các DẢI hệ số rộng, chưa được
// kiểm chứng riêng cho từng cá nhân - vì vậy estimateTdee() luôn trả một khoảng, không phải một con số.
export const ACTIVITY_MULTIPLIERS: Record<ActivityLevel, number> = {
  sedentary: 1.2,
  light: 1.375,
  moderate: 1.55,
  active: 1.725,
  very_active: 1.9,
};

export interface CalorieEstimationInputs {
  weightKg?: number;
  heightCm?: number;
  age?: number;
  sex?: BiologicalSexForBmr;
  activityLevel?: ActivityLevel;
  /** Ngữ cảnh tuỳ chọn mà module này không cần để tính ra số,
   * nhưng tầng trả lời vẫn nên hỏi khi hoàn toàn vắng mặt -
   * một mục tiêu calo không có mục tiêu/ngữ cảnh tập luyện nêu ra dễ
   * bị áp dụng sai (xem ghi chú APPLICABILITY bên dưới). */
  goal?: "maintain" | "muscle_gain" | "fat_loss";
  trainingDaysPerWeek?: number;
}

export const REQUIRED_CALORIE_CALC_FIELDS = [
  "weightKg",
  "heightCm",
  "age",
  "sex",
  "activityLevel",
] as const;

export type RequiredCalorieCalcField =
  (typeof REQUIRED_CALORIE_CALC_FIELDS)[number];

const MISSING_FIELD_LABEL_VI: Record<RequiredCalorieCalcField, string> = {
  weightKg: "cân nặng (kg)",
  heightCm: "chiều cao (cm)",
  age: "tuổi",
  sex: "giới tính sinh học (nam/nữ, để chọn đúng công thức)",
  activityLevel: "mức độ vận động hằng ngày (ít vận động/nhẹ/vừa/nhiều/rất nhiều)",
};

export interface CalorieInputsCheck {
  complete: boolean;
  missingFields: RequiredCalorieCalcField[];
  /** Prompt tiếng Việt sẵn sàng đưa vào, hỏi đúng thứ còn thiếu -
   * yêu cầu "hỏi dữ liệu thiếu thay vì đoán" của Part 4. */
  missingFieldsPromptVi?: string;
}

export function checkCalorieEstimationInputs(
  inputs: CalorieEstimationInputs,
): CalorieInputsCheck {
  const missingFields = REQUIRED_CALORIE_CALC_FIELDS.filter(
    (field) => inputs[field] == null,
  );
  if (missingFields.length === 0) {
    return { complete: true, missingFields: [] };
  }
  const labels = missingFields.map((f) => MISSING_FIELD_LABEL_VI[f]).join(", ");
  return {
    complete: false,
    missingFields,
    missingFieldsPromptVi: `Để tính lượng calo cần thiết chính xác, mình cần thêm: ${labels}. Bạn cho mình biết các thông tin này nhé — mình sẽ không đoán để tránh đưa ra con số sai lệch.`,
  };
}

export const MIFFLIN_ST_JEOR_FORMULA_VERSION = "Mifflin-St Jeor (1990)";

// PRODUCT_HEURISTIC: dải ±10% quanh ước lượng điểm - Mifflin-St Jeor
// là chính xác nhất trong các phương trình dự đoán phổ biến theo các nghiên cứu kiểm chứng nhưng
// vẫn có sai số cá nhân đáng kể, nên nó được trình bày như một khoảng khởi đầu để hiệu chỉnh bằng dữ liệu
// lượng ăn/xu hướng cân nặng thật (khuyến nghị "ưu tiên hiệu chỉnh 2-4 tuần bằng dữ liệu thật khi có" của Part 4), không phải một
// con số chính xác. Việc hiệu chỉnh bằng dữ liệu thật (suy ra TDEE từ
// lượng ăn đã ghi + lịch sử xu hướng cân nặng thực tế của người dùng) CHƯA được triển khai
// trong đợt này - cần một pipeline dữ liệu lớn hơn nhiều so với một hàm thuần đơn lẻ, và được ghi rõ là hoãn
// thay vì âm thầm bị bỏ.
const TDEE_RANGE_BAND_PCT = 0.1;

export interface TdeeEstimate {
  bmrKcal: number;
  tdeeKcal: number;
  tdeeRangeLowKcal: number;
  tdeeRangeHighKcal: number;
  activityMultiplier: number;
  formulaVersion: string;
  /** Được điền khi đầu vào nằm ngoài quần thể người lớn đã được
   * kiểm chứng của Mifflin-St Jeor (Part 4: "không bao giờ áp dụng mù quáng cho trẻ em/
   * thai kỳ/vận động viên/bệnh lý") - caller phải nêu điều này như một lưu ý thật,
   * không được âm thầm áp dụng con số. Việc sàng lọc tuổi/thai kỳ/
   * bệnh lý cho trẻ VỊ THÀNH NIÊN và thai kỳ chủ yếu là việc của
   * safety_guard.ts (nó có thể từ chối/chuyển hướng trước khi hàm này được
   * gọi); cờ này là lớp thứ hai, hẹp hơn, riêng về quần thể đã kiểm chứng
   * của chính công thức và không thay thế việc phân loại đó. */
  applicabilityWarnings: string[];
}

/**
 * Tính BMR Mifflin-St Jeor + TDEE điều chỉnh theo hoạt động, dưới dạng một
 * khoảng chứ không phải một con số. Caller PHẢI gọi
 * checkCalorieEstimationInputs() trước và chỉ gọi hàm này khi `complete`
 * là true - hàm này không tự đoán trường còn thiếu.
 */
export function estimateTdee(
  inputs: Required<
    Pick<CalorieEstimationInputs, RequiredCalorieCalcField>
  >,
): TdeeEstimate {
  const { weightKg, heightCm, age, sex, activityLevel } = inputs;
  // Mifflin-St Jeor (1990): nam = 10w + 6.25h - 5a + 5; nữ = ... - 161.
  const sexConstant = sex === "male" ? 5 : -161;
  const bmrKcal = 10 * weightKg + 6.25 * heightCm - 5 * age + sexConstant;
  const activityMultiplier = ACTIVITY_MULTIPLIERS[activityLevel];
  const tdeeKcal = bmrKcal * activityMultiplier;

  const applicabilityWarnings: string[] = [];
  // PRODUCT_HEURISTIC: Mifflin-St Jeor được xây dựng và kiểm chứng trên
  // người lớn nhìn chung khoẻ mạnh - dưới 18 tuổi, tuổi rất cao và khối lượng
  // tập rất lớn đều là các quần thể mà kiểm chứng gốc không phủ tốt.
  if (age < 18) {
    applicabilityWarnings.push(
      "Công thức Mifflin-St Jeor được xây dựng cho người trưởng thành — với người dưới 18 tuổi, nhu cầu năng lượng nên được đánh giá bởi bác sĩ nhi khoa/chuyên gia dinh dưỡng, số ước tính này chỉ mang tính tham khảo rất thô.",
    );
  }
  if (age > 65) {
    applicabilityWarnings.push(
      "Với người trên 65 tuổi, sai số của công thức này thường lớn hơn — nên xem đây là điểm khởi đầu để theo dõi cân nặng thực tế rồi điều chỉnh, không phải con số cố định.",
    );
  }
  if (activityLevel === "very_active") {
    applicabilityWarnings.push(
      "Ở mức vận động rất cao (vận động viên/tập luyện khối lượng lớn), công thức dự đoán chung này thường kém chính xác hơn — nên ưu tiên hiệu chỉnh theo cân nặng thực tế đo được trong 2-4 tuần thay vì dùng số ước tính này lâu dài.",
    );
  }

  return {
    bmrKcal: Math.round(bmrKcal),
    tdeeKcal: Math.round(tdeeKcal),
    tdeeRangeLowKcal: Math.round(tdeeKcal * (1 - TDEE_RANGE_BAND_PCT)),
    tdeeRangeHighKcal: Math.round(tdeeKcal * (1 + TDEE_RANGE_BAND_PCT)),
    activityMultiplier,
    formulaVersion: MIFFLIN_ST_JEOR_FORMULA_VERSION,
    applicabilityWarnings,
  };
}

/** Phát hiện câu hỏi ước lượng calo/TDEE/BMR - "mình cần bao nhiêu
 * calo một ngày?", "TDEE của mình là bao nhiêu?", "how many calories do I
 * need?". Cố ý hẹp (một yêu cầu cụ thể về CON SỐ calo cá nhân), không phải
 * câu hỏi kiến thức dinh dưỡng chung về calo nói chung - những câu đó
 * ở lại đường GENERAL_NUTRITION_QA. */
export function hasCalorieEstimationSignal(message: string): boolean {
  const q = message
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/đ/g, "d");
  const viPatterns = [
    /\b(bao nhieu|can bao nhieu)\b.{0,20}\b(calo|kcal)\b/,
    /\b(calo|kcal)\b.{0,20}\bcan (thiet|nap)\b/,
    /\bnhu cau\b.{0,10}\bcalo\b/,
    /\btinh\b.{0,10}\b(calo|kcal|tdee|bmr)\b/,
    /\btdee\b/,
    /\bbmr\b/,
  ];
  const enPatterns = [
    /how many calories/,
    /calorie(s)? (needs?|requirement|intake) (per|a) day/,
    /daily calorie (need|target|requirement)/,
    /\btdee\b/,
    /\bbmr\b/,
  ];
  return [...viPatterns, ...enPatterns].some((p) => p.test(q));
}

/** Ánh xạ enum gender/activityLevel của UserProfile (AI-service) sang
 * đầu vào Mifflin-St Jeor của engine này. Trả undefined cho trường mà engine
 * này không ánh xạ chắc chắn được - caller khi đó phải coi nó là
 * thiếu (hỏi, không bao giờ đoán), thay vì âm thầm chọn mặc định. */
export function mapGenderToBiologicalSex(
  gender: "MALE" | "FEMALE" | "OTHER" | undefined,
): BiologicalSexForBmr | undefined {
  if (gender === "MALE") return "male";
  if (gender === "FEMALE") return "female";
  // "OTHER" và undefined đều để không ánh xạ - Mifflin-St Jeor chỉ
  // có hằng số giới tính nhị phân đã kiểm chứng, nên phải hỏi
  // tường minh (đặt khung "hằng số công thức nào áp dụng"), không bao giờ
  // mặc định/đoán cho một câu trả lời "OTHER" thật.
  return undefined;
}

export function mapActivityLevel(
  activityLevel:
    | "SEDENTARY"
    | "LIGHTLY_ACTIVE"
    | "MODERATELY_ACTIVE"
    | "VERY_ACTIVE"
    | "EXTREMELY_ACTIVE"
    | undefined,
): ActivityLevel | undefined {
  switch (activityLevel) {
    case "SEDENTARY":
      return "sedentary";
    case "LIGHTLY_ACTIVE":
      return "light";
    case "MODERATELY_ACTIVE":
      return "moderate";
    case "VERY_ACTIVE":
      return "active";
    case "EXTREMELY_ACTIVE":
      return "very_active";
    default:
      return undefined;
  }
}
