import {
  computeInitialNutritionPrescription,
  type Gender,
  type ActivityLevel,
  type Goal,
} from "./nutrition-bootstrap.engine";

/**
 * Gymini Guided Roadmap Creation — chẩn đoán thể trạng / tính năng lượng chỉ đọc
 * (docs/GYMINI_GUIDED_ROADMAP_CREATION_DESIGN.md §4/§15/§16).
 *
 * Cố ý phản chiếu quy tắc kiến trúc của nutrition-bootstrap.engine.ts: tự chứa,
 * không phụ thuộc AI, để màn chẩn đoán chạy được cả khi ai-service/nhà cung cấp LLM sập.
 * Phép tính BMR/TDEE có thẩm quyền DUY NHẤT của sản phẩm là
 * computeInitialNutritionPrescription (dùng lại trực tiếp, không viết lại ở đây) —
 * mọi thứ trong file này hoặc là phép số học thuần trên đầu vào thật (FFMI) hoặc là
 * một cách phân rã minh họa, luôn được đối chiếu về đúng tổng thật (các dòng con
 * bước chân/tập luyện/TEF của energy breakdown).
 */

export interface EnergyBreakdownInput {
  weightKg: number;
  heightCm: number;
  age: number;
  gender: Gender;
  activityLevel: ActivityLevel;
  experienceLevel: "BEGINNER" | "INTERMEDIATE" | "ADVANCED" | null;
  measuredBmr?: number | null;
  /** Chỉ dùng trong wizard, không bao giờ lưu vào UserProfile — xem design doc §5/§12. */
  trainingDaysPerWeek?: number | null;
  dailyGoalSteps?: number | null;
}

export interface EnergyBreakdownComponent {
  label: string;
  kcal: number;
  /** true cho các dòng con là phân bổ MINH HỌA của khoảng chênh thật
     * (TDEE - BMR), không bao giờ là con số đo độc lập. */
  estimated: boolean;
}

export interface EnergyBreakdownResult {
  bmr: number;
  bmrFormula: "inbody_measured" | "mifflin_st_jeor";
  /** Thật, có thẩm quyền — luôn bằng bmr + tổng(components[].kcal). */
  tdee: number;
  components: EnergyBreakdownComponent[];
}

/** Phân bổ khoảng chênh thật (TDEE - BMR) vào các thành phần minh họa, có nhãn,
 * luôn cộng lại đúng bằng chính khoảng chênh thật đó — không bao giờ là phép tính
 * TDEE thứ hai, cạnh tranh (design doc §4/§7).
 *
 * Sửa trong Roadmap Projection Hardening (docs/GYMINI_ROADMAP_PROJECTION_HARDENING_DESIGN.md
 * §2/§7): một thành phần chỉ có dòng riêng có nhãn khi đầu vào biện minh cho nó thật sự
 * có mặt và khác 0. Không có cách độc lập nào đáng tin để tính dòng TEF (hiệu ứng nhiệt
 * của thực phẩm) từ dữ liệu wizard thu thập, nên TEF KHÔNG hiện thành dòng riêng — trước
 * đây nó là một "thùng dư" cố định 15% của khoảng chênh bị gắn nhãn sai thành một đại
 * lượng sinh lý cụ thể (một lỗi thật mà lượt này sửa). Mọi thứ không quy được cho đầu vào
 * bước chân/tập luyện thật — gồm cả TEF — gộp vào một dòng đặt tên trung thực "Hoạt động
 * & tiêu hao khác", nên tổng vẫn luôn khớp đúng TDEE thật mà không ngụ ý độ chính xác đo
 * giả ở bất kỳ đâu. */
export function computeEnergyBreakdown(input: EnergyBreakdownInput): EnergyBreakdownResult {
  const prescription = computeInitialNutritionPrescription({
    weightKg: input.weightKg,
    heightCm: input.heightCm,
    age: input.age,
    gender: input.gender,
    activityLevel: input.activityLevel,
    experienceLevel: input.experienceLevel,
    measuredBmr: input.measuredBmr,
    goal: "MAINTENANCE", // goal-neutral — this screen shows current expenditure, not a target
  });

  const gap = Math.max(0, prescription.maintenanceCalories - prescription.bmr);
  const trainingDays = Math.max(0, Math.min(7, input.trainingDaysPerWeek ?? 0));
  const steps = Math.max(0, input.dailyGoalSteps ?? 0);

  // Trọng số tương đối thô, không tuyệt đối — chỉ dùng để PHÂN CHIA khoảng chênh
  // thật cho các dòng có nhãn mà caller thật sự đưa bằng chứng, không bao giờ để
  // tính một tổng độc lập.
  const stepsWeight = steps > 0 ? Math.min(1, steps / 10_000) : 0; // saturates at 10k steps
  const trainingWeight = trainingDays > 0 ? trainingDays / 7 : 0;
  const totalWeight = stepsWeight + trainingWeight;

  let stepsKcal = 0;
  let trainingKcal = 0;
  if (totalWeight > 0) {
    // Bước chân/tập luyện chỉ nhận phần khoảng chênh mà chúng có thể đòi một cách hợp
    // lý (tối đa 70% gộp) — phần còn lại luôn ở "Hoạt động & tiêu hao khác" (chính BMR đã
    // lấn át cả hai; một người đi 30km/ngày vẫn không quy 100% phần đốt ngoài BMR cho bước chân).
    const claimableShare = 0.7;
    stepsKcal = Math.round((gap * claimableShare * stepsWeight) / totalWeight);
    trainingKcal = Math.round((gap * claimableShare * trainingWeight) / totalWeight);
  }
  const otherKcal = gap - stepsKcal - trainingKcal; // reconciliation remainder, never dropped, never fabricated as TEF

  const components: EnergyBreakdownComponent[] = [];
  if (stepsKcal > 0) components.push({ label: "Bước chân hằng ngày", kcal: stepsKcal, estimated: true });
  if (trainingKcal > 0) components.push({ label: "Tập kháng lực", kcal: trainingKcal, estimated: true });
  components.push({ label: "Hoạt động & tiêu hao khác", kcal: otherKcal, estimated: true });

  return {
    bmr: prescription.bmr,
    bmrFormula: prescription.bmrFormula,
    tdee: prescription.maintenanceCalories,
    components,
  };
}

export interface FfmiResult {
  /** Khối lượng không mỡ, kg — cân nặng * (1 - bodyFatPct/100). Phép suy ra chuẩn,
     * không phải giá trị đo riêng. */
  fatFreeMassKg: number;
  ffmi: number;
  /** FFMI chuẩn hóa theo chiều cao (quy ước Kouri et al. 1995:
     * ffmi + 6.1 * (1.8 - heightM)) — biến thể thường được trích dẫn là "so sánh được
     * giữa các chiều cao". FFMI = khối lượng không mỡ (kg) / chiều cao (m)^2. */
  normalizedFfmi: number;
}

export function computeFfmi(weightKg: number, heightCm: number, bodyFatPct: number): FfmiResult {
  const heightM = heightCm / 100;
  const fatFreeMassKg = weightKg * (1 - bodyFatPct / 100);
  const ffmi = fatFreeMassKg / (heightM * heightM);
  const normalizedFfmi = ffmi + 6.1 * (1.8 - heightM);
  return {
    fatFreeMassKg: Math.round(fatFreeMassKg * 10) / 10,
    ffmi: Math.round(ffmi * 100) / 100,
    normalizedFfmi: Math.round(normalizedFfmi * 100) / 100,
  };
}

// Trần an toàn dùng chung — cùng hằng số mà assessTargetRealism() dùng cho
// kiểm tra hợp lý khung thời gian mục tiêu của nó VÀ (phase Roadmap Projection
// Hardening) phép kẹp dự báo thành phần cơ thể của fitness-roadmap-forecast.engine.ts,
// nên một phase dự báo không bao giờ hàm ý thay đổi nhanh hơn trần mà chính engine
// chẩn đoán đã cảnh báo. Là tỉ lệ cân nặng mỗi tuần: 1%/tuần cho giảm mỡ, 0.25%/tuần
// cho tăng cơ — các cận trên an toàn được trích dẫn phổ biến (hall-2011-dynamic-energy-
// balance / garthe-2011-weight-loss-rate-athletes, đã được dẫn là evidenceId bởi
// computeInitialNutritionPrescription cho cùng các tỉ lệ thâm hụt/thặng dư).
export const MAX_SAFE_WEEKLY_RATE_PCT = {
  loss: 0.01,
  gain: 0.0025,
} as const;

export interface TargetRealismInput {
  currentWeightKg: number;
  targetWeightKg: number | null;
  timeframeWeeks: number | null;
  goal: Goal;
}

export interface TargetRealismResult {
  warnings: string[];
  /** Khung thời gian thực tế tối thiểu được gợi ý, tính bằng tuần, chỉ đặt khi
     * khung thời gian yêu cầu quá gắt cho mức đổi cân nặng yêu cầu — không bao giờ
     * tự thay thế, chỉ hiện ra cho người dùng thấy. */
  suggestedMinTimeframeWeeks: number | null;
}

/** Kiểm tra hợp lý tất định, không y khoa, cho mục tiêu/khung thời gian được yêu
 * cầu — dùng các cận tốc độ tuần an toàn dựa trên bằng chứng, đã dùng ở nơi khác trong
 * các trích dẫn an toàn của sản phẩm (nguồn hall-2011/garthe-2011 của
 * nutrition-bootstrap.engine.ts: khoảng tới ~1% cân nặng/tuần cho giảm mỡ là cận trên
 * được trích dẫn phổ biến trước khi lợi ích giảm dần và nguy cơ mất khối nạc tăng).
 * Không bao giờ là chẩn đoán, không bao giờ chặn — chỉ gợi ý, cùng nguyên tắc "cảnh
 * báo, không chặn cứng" mà sàng lọc an toàn đã theo. */
export function assessTargetRealism(input: TargetRealismInput): TargetRealismResult {
  const warnings: string[] = [];
  let suggestedMinTimeframeWeeks: number | null = null;

  if (input.targetWeightKg != null && input.timeframeWeeks != null && input.timeframeWeeks > 0) {
    const deltaKg = Math.abs(input.currentWeightKg - input.targetWeightKg);
    const maxSafeRatePctPerWeek = input.goal === "MUSCLE_GAIN" ? MAX_SAFE_WEEKLY_RATE_PCT.gain : MAX_SAFE_WEEKLY_RATE_PCT.loss;
    const maxSafeKgPerWeek = input.currentWeightKg * maxSafeRatePctPerWeek;
    const minRealisticWeeks = maxSafeKgPerWeek > 0 ? Math.ceil(deltaKg / maxSafeKgPerWeek) : null;
    if (minRealisticWeeks != null && minRealisticWeeks > input.timeframeWeeks) {
      suggestedMinTimeframeWeeks = minRealisticWeeks;
      warnings.push(
        `Thời gian mong muốn (${input.timeframeWeeks} tuần) có thể quá ngắn cho mức thay đổi cân nặng này. Gymini đề xuất khoảng ${minRealisticWeeks} tuần trở lên để an toàn và bền vững hơn.`,
      );
    }
  }

  return { warnings, suggestedMinTimeframeWeeks };
}

export function buildDiagnosisReasoning(args: {
  goal: Goal;
  currentBodyFatPct: number | null;
  targetBodyFatPct: number | null;
  currentFfmi: number | null;
  targetRealismWarnings: string[];
  safetyReviewRequired: boolean;
}): string {
  const lines: string[] = [];
  if (args.safetyReviewRequired) {
    lines.push(
      "Hồ sơ sức khỏe của bạn có yếu tố Gymini khuyên nên được xem xét thêm — lộ trình đề xuất sẽ ưu tiên an toàn hơn tốc độ.",
    );
  }
  if (args.currentBodyFatPct != null && args.targetBodyFatPct != null) {
    if (args.currentBodyFatPct > args.targetBodyFatPct) {
      lines.push(
        `Tỷ lệ mỡ hiện tại (${args.currentBodyFatPct}%) đang cao hơn mục tiêu (${args.targetBodyFatPct}%)${
          args.currentFfmi != null ? `, trong khi khối nạc đang ở mức FFMI ${args.currentFfmi}` : ""
        } — Gymini đề xuất ưu tiên một giai đoạn giảm mỡ trước.`,
      );
    } else if (args.currentBodyFatPct < args.targetBodyFatPct) {
      lines.push("Tỷ lệ mỡ hiện tại đã thấp hơn mục tiêu — lộ trình có thể ưu tiên tăng cơ có kiểm soát.");
    } else {
      lines.push("Tỷ lệ mỡ hiện tại đã gần với mục tiêu — lộ trình có thể tập trung vào duy trì và cải thiện vóc dáng.");
    }
  } else if (args.currentBodyFatPct != null) {
    // Số đo có tồn tại; chỉ MỤC TIÊU tùy chọn là thiếu. Nói "chưa đủ dữ liệu mỡ cơ thể"
    // ngay dưới một số đo 45% đã đo thì đọc như mâu thuẫn (điện thoại thật, 6/10).
    lines.push("Bạn chưa đặt tỷ lệ mỡ mục tiêu nên Gymini chưa so sánh chi tiết — lộ trình dựa trên mục tiêu bạn đã chọn.");
  } else {
    lines.push("Chưa đủ dữ liệu tỷ lệ mỡ cơ thể để so sánh chi tiết — lộ trình dựa trên mục tiêu bạn đã chọn.");
  }
  lines.push(...args.targetRealismWarnings);
  // Cố ý KHÔNG nối thông điệp thích ứng vĩnh viễn của Gymini
  // ("Lộ trình này không cố định...") ở đây — Bước 4 của wizard hiển thị nó như một
  // phần tử UI luôn hiện, riêng biệt (không bao giờ có điều kiện theo nội dung chẩn
  // đoán), theo phân biệt rõ của master task giữa lý lẽ "Nhận định lộ trình" và một
  // khối thông điệp thích ứng "vĩnh viễn". Tách riêng ở đây tránh cùng một câu bị lặp
  // nguyên văn trên màn hình.
  return lines.join(" ");
}
