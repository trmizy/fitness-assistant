import { cycleThresholds } from "../config/cycle-thresholds.config";
import type { CycleMetricsResult } from "./cycle-metrics.engine";
import type { WeightTrendResult } from "./weight-trend.util";

/**
 * Adaptive Nutrition Decision Engine (Phase 2) — đối ứng tất định của
 * cycle-decision.engine.ts (tập luyện), được đánh giá cùng điểm chạm với nó
 * (runVersionedAssessment trong training-cycle.service.ts) nhưng suy luận trên
 * một không gian quyết định KHÁC — xem docs/body-state-and-adaptive-planning.md.
 *
 * Quy tắc kiến trúc (spec §3, §5, §41): engine này là nơi DUY NHẤT được quyết
 * định `decision`/`proposedChanges`. LLM chỉ được giải thích output bằng ngôn
 * ngữ tự nhiên (xem luồng giải thích nutrition-decision của ai-service) chứ
 * không bao giờ ghi đè, và bản thân engine không sửa UserProfile/NutritionGoal
 * — nó chỉ trả về đề xuất; caller (training-cycle.service.ts) quyết định lưu gì,
 * và chỉ sau khi có xác nhận tường minh (xem §15/§41). NutritionGoal vẫn là
 * nguồn chuẩn của calo/macro.
 */

export type AdaptiveNutritionDecision =
  | "KEEP_PLAN"
  | "PROPOSE_ADJUSTMENT"
  | "PROPOSE_DIET_BREAK"
  | "REQUEST_MORE_DATA"
  | "EARLY_REVIEW"
  | "ESCALATE";

// Mã lý do mà diet break do chính thuật toán của engine này kích hoạt dùng.
// PT cũng có thể tự kích hoạt thủ công (triggerDietBreakRecommendation của
// coach.service.ts, nằm ngoài lượt đánh giá của engine này — xem doc của nó để
// biết vì sao là đường code riêng chứ không phải đường vòng) với một mã KHÁC,
// khác biệt trung thực (PT_INITIATED_DIET_BREAK) để hai loại không bao giờ bị
// lẫn trong audit trail. computeWeeksSinceDeficitPhaseStarted của
// training-cycle.service.ts đặt lại đồng hồ thời gian thâm hụt với CẢ HAI — vì cả
// hai đều đưa người dùng về calo duy trì kể từ bây giờ, và đó là thứ duy nhất
// quan trọng với phép tính đó.
export const DIET_BREAK_REASON_CODE_ALGORITHM = "SUSTAINED_DEFICIT_DIET_BREAK_RECOMMENDED";
export const DIET_BREAK_REASON_CODE_PT_INITIATED = "PT_INITIATED_DIET_BREAK";
export const DIET_BREAK_REASON_CODES: readonly string[] = [
  DIET_BREAK_REASON_CODE_ALGORITHM,
  DIET_BREAK_REASON_CODE_PT_INITIATED,
];

export type NutritionConfidence = "LOW" | "MEDIUM" | "HIGH";

export interface NutritionDecisionSignals {
  trendWeightKg: number | null;
  latestWeightKg: number | null;
  /** Phản chiếu trực tiếp độ tin cậy của weight-trend.util.ts — tiện ích đó đã
     * định nghĩa "LOW" là "ít hơn minWeightSamples lần đo", chính là tín hiệu
     * "chưa đủ dữ liệu"; không cần bậc riêng (một phiên bản trước của engine từng
     * thêm bậc thứ 4 "INSUFFICIENT" thừa, chỉ kích hoạt khi đúng 0 mẫu và để lọt
     * xu hướng LOW chỉ có 1-2 mẫu — test suite của chính file này phát hiện, sửa
     * bằng cách bỏ bậc thừa thay vì vá vòng quanh). */
  weightTrendConfidence: NutritionConfidence;
  /** kg/tuần, từ hồi quy cửa sổ cycle mà bodyWeightTrend của
     * cycle-metrics.engine.ts đã tính — một góc nhìn khác (cửa sổ dài hơn, cả
     * cycle) so với trung bình trượt ngắn của weight-trend.util.ts; hiển thị cả
     * hai vì trả lời hai câu hỏi khác nhau (xem docs/body-state-and-adaptive-planning.md). */
  weightChangeRateKgPerWeek: number | null;
  nutritionAdherence: number | null; // 0-1, cycle-metrics.engine's nutritionConsistencyScore — calorie logging only; no protein-specific adherence data source exists in this repo yet (not fabricated).
  trainingAdherence: number; // 0-1
  recovery: number | null; // 0-1
  painOrDiscomfort: number | null; // 0-10 average session pain score
  bodyFatTrendDirection: "up" | "flat" | "down" | null;
  measurementQuality: NutritionConfidence;
}

export interface ActiveNutritionPrescription {
  calories: number;
  protein: number;
  carbs: number;
  fat: number;
}

export interface NutritionDecisionInput {
  /** UserProfile.goal — chỉ dùng giá trị enum backend thật. */
  goal: "WEIGHT_LOSS" | "MUSCLE_GAIN" | "MAINTENANCE" | "ATHLETIC_PERFORMANCE" | "RECOMPOSITION" | null;
  targetWeightKg: number | null;
  weightTrend: WeightTrendResult;
  metrics: CycleMetricsResult;
  activeNutritionGoal: ActiveNutritionPrescription | null;
  cycleDurationDaysSoFar: number;
  /** Mô hình diet break (2026-09-07, xem doc của dietBreakThresholdWeeks trong
     * cycle-thresholds.config.ts về nghiên cứu làm nền). Số tuần liên tục người
     * dùng ở mức thâm hụt WEIGHT_LOSS đang hoạt động, do CALLER tính (engine thuần
     * này không truy cập DB) từ đầu chuỗi các cycle WEIGHT_LOSS chưa bị ngắt hoặc từ
     * goal diet break gần nhất, lấy mốc nào gần hơn. Null khi mục tiêu không phải
     * WEIGHT_LOSS hoặc không tính được (vd chưa có lịch sử cycle) — không bao giờ
     * mặc định 0, vì sẽ trông giống "vừa bắt đầu" và có thể bỏ sót đợt nghỉ đã đến
     * hạn do lỗi của caller, hoặc đề xuất nhầm khi thiếu dữ liệu. */
  weeksSinceDeficitPhaseStarted?: number | null;
  /** Cùng ước lượng BMR/TDEE mà computeInitialNutritionPrescription của
     * nutrition-bootstrap.engine.ts sẽ cho ngay bây giờ với người dùng này (chế độ
     * useMaintenanceOnly) — dùng lại, không tính lại, để calo đề xuất của diet break
     * và một lần bootstrap mới luôn khớp nhau. Null nếu caller không xác định được
     * cân nặng/chiều cao/tuổi/giới/mức hoạt động hiện tại (khi đó không bao giờ đề
     * xuất diet break). */
  estimatedMaintenanceCalories?: number | null;
}

export interface NutritionDecisionResult {
  decision: AdaptiveNutritionDecision;
  confidence: NutritionConfidence;
  evaluatedWindowDays: number;
  signals: NutritionDecisionSignals;
  proposedChanges: Partial<ActiveNutritionPrescription> | null;
  reasonCodes: string[];
  /** Chỉ là id thật có trong data/processed/evidence/_index.json — không bịa.
     * Xem docs/research/fitness-nutrition-evidence.md. */
  evidenceIds: string[];
  requiresConfirmation: boolean;
}

function measurementQualityFrom(metrics: CycleMetricsResult, weightTrend: WeightTrendResult): NutritionConfidence {
  // Không có dữ liệu InBody nào so sánh được — không thể đánh giá chất lượng số
  // đo cao hơn LOW, bất kể trung bình trượt cân nặng trông ra sao.
  if (!metrics.inBodyQuality.hasSufficientData) return "LOW";
  if (metrics.dataQualityScore >= 0.75 && weightTrend.confidence === "HIGH") return "HIGH";
  if (metrics.dataQualityScore >= 0.4 || weightTrend.confidence !== "LOW") return "MEDIUM";
  return "LOW";
}

function buildSignals(input: NutritionDecisionInput): NutritionDecisionSignals {
  const { metrics, weightTrend } = input;
  return {
    trendWeightKg: weightTrend.trendWeight,
    latestWeightKg: weightTrend.latestWeight,
    weightTrendConfidence: weightTrend.confidence,
    weightChangeRateKgPerWeek: metrics.bodyWeightTrend?.changePerWeek ?? null,
    nutritionAdherence: metrics.nutritionConsistencyScore,
    trainingAdherence: metrics.adherenceRate,
    recovery: metrics.recoveryScore,
    painOrDiscomfort: metrics.averagePainScore,
    bodyFatTrendDirection: metrics.bodyFatTrend?.direction ?? null,
    measurementQuality: measurementQualityFrom(metrics, weightTrend),
  };
}

/**
 * Phân bổ lại một thay đổi calo vào macro KHÔNG co protein theo tỉ lệ (spec §13
 * cấm rõ "calo -10% => protein -10%"). Protein được giữ ở (hoặc nâng lên tới,
 * không bao giờ hạ dưới) mức đơn hiện tại, kẹp trong khoảng 1.4-2.0 g/kg/ngày
 * mà NUTRITION-001 (Jäger et al. 2017) ủng hộ; chất béo giữ ổn định; carb hấp
 * thụ phần ngân sách calo còn lại (1 g protein/carb = 4 kcal, 1 g chất béo = 9
 * kcal). currentWeightKg bắt buộc để neo khoảng g/kg — caller không được gọi khi
 * chưa xác định được cân nặng (xem phần chặn của evaluateNutritionAdaptive bên dưới).
 */
export function redistributeMacros(
  active: ActiveNutritionPrescription,
  newCalories: number,
  currentWeightKg: number,
): Partial<ActiveNutritionPrescription> {
  const t = cycleThresholds.nutritionAdaptive;
  const proteinFloorG = Math.round(currentWeightKg * t.proteinFloorGPerKg);
  const proteinCeilingG = Math.round(currentWeightKg * t.proteinCeilingGPerKg);
  const proposedProteinG = Math.min(proteinCeilingG, Math.max(proteinFloorG, active.protein));
  const proposedFatG = active.fat;
  const nonCarbKcal = proposedProteinG * 4 + proposedFatG * 9;
  const carbKcal = Math.max(0, newCalories - nonCarbKcal);
  const proposedCarbsG = Math.round(carbKcal / 4);
  return {
    calories: newCalories,
    protein: proposedProteinG,
    fat: proposedFatG,
    carbs: proposedCarbsG,
  };
}

function clampCalorieDelta(deltaKcal: number): number {
  const t = cycleThresholds.nutritionAdaptive;
  const magnitude = Math.min(t.maxCalorieAdjustmentKcal, Math.max(t.minCalorieAdjustmentKcal, Math.abs(deltaKcal)));
  return deltaKcal < 0 ? -magnitude : magnitude;
}

export function evaluateNutritionAdaptive(input: NutritionDecisionInput): NutritionDecisionResult {
  const t = cycleThresholds.nutritionAdaptive;
  const at = cycleThresholds.assessment;
  const { metrics } = input;
  const signals = buildSignals(input);
  const evaluatedWindowDays = input.cycleDurationDaysSoFar;

  // ── 1. Cổng an toàn — kiểm tra ĐẦU TIÊN, vô điều kiện ghi đè mọi thứ bên dưới
  // (khớp thứ tự evaluateSafetyFlags của cycle-decision.engine.ts). Không bao giờ
  // là chẩn đoán (spec §21/§52) — chỉ chuyển sang chuyên gia / kích hoạt review
  // của người sớm hơn thay vì đề xuất cắt calo mạnh hơn khi đang có tín hiệu đau.
  // Đau >= highPainScore là đau cao; >= highPainScore + 2 là nặng.
  const severePain = signals.painOrDiscomfort != null && signals.painOrDiscomfort >= at.highPainScore + 2;
  const highPain = signals.painOrDiscomfort != null && signals.painOrDiscomfort >= at.highPainScore;
  const risingPain = metrics.painTrend?.direction === "up";
  if (severePain) {
    return {
      decision: "ESCALATE",
      confidence: "HIGH",
      evaluatedWindowDays,
      signals,
      proposedChanges: null,
      reasonCodes: ["SEVERE_PAIN_OR_DISCOMFORT_REPORTED"],
      evidenceIds: [],
      requiresConfirmation: true,
    };
  }
  if (highPain || risingPain) {
    return {
      decision: "EARLY_REVIEW",
      confidence: "MEDIUM",
      evaluatedWindowDays,
      signals,
      proposedChanges: null,
      reasonCodes: [highPain ? "ELEVATED_PAIN_OR_DISCOMFORT" : "RISING_PAIN_TREND"],
      evidenceIds: [],
      requiresConfirmation: true,
    };
  }

  // ── 2. Cổng chất lượng dữ liệu / độ tin cậy (spec §8, §10) — không bao giờ để
  // một lần đo đơn lẻ hay cửa sổ dữ liệu mỏng quyết định.
  if (signals.weightTrendConfidence === "LOW" || signals.measurementQuality === "LOW") {
    return {
      decision: "REQUEST_MORE_DATA",
      confidence: "LOW",
      evaluatedWindowDays,
      signals,
      proposedChanges: null,
      reasonCodes: ["INSUFFICIENT_WEIGHT_SAMPLES"],
      evidenceIds: ["hall-2011-dynamic-energy-balance"],
      requiresConfirmation: false,
    };
  }
  if (signals.nutritionAdherence == null) {
    return {
      decision: "REQUEST_MORE_DATA",
      confidence: "LOW",
      evaluatedWindowDays,
      signals,
      proposedChanges: null,
      reasonCodes: ["NO_NUTRITION_LOGGING_IN_WINDOW"],
      evidenceIds: [],
      requiresConfirmation: false,
    };
  }

  // ── 3. Cổng tuân thủ — xu hướng đứng yên khi người dùng KHÔNG thật sự ăn theo
  // calo đã kê là vấn đề hành vi, không phải bằng chứng rằng chính MỤC TIÊU calo sai.
  // Không bao giờ đề xuất đổi con số ở đây; KEEP_PLAN với mã lý do riêng để lớp giải
  // thích nói được điều đó.
  if (signals.nutritionAdherence < t.minAdherenceForAdjustment) {
    return {
      decision: "KEEP_PLAN",
      confidence: "MEDIUM",
      evaluatedWindowDays,
      signals,
      proposedChanges: null,
      reasonCodes: ["LOW_NUTRITION_ADHERENCE_ADDRESS_BEHAVIOR_NOT_TARGET"],
      evidenceIds: [],
      requiresConfirmation: false,
    };
  }

  // No active prescription or no resolvable current weight — cannot safely
  // compute macro-safe proposedChanges even if the trend looks off; ask for
  // more data rather than guessing.
  const currentWeightKg = signals.trendWeightKg ?? signals.latestWeightKg;
  if (!input.activeNutritionGoal || currentWeightKg == null) {
    return {
      decision: "REQUEST_MORE_DATA",
      confidence: "LOW",
      evaluatedWindowDays,
      signals,
      proposedChanges: null,
      reasonCodes: ["NO_ACTIVE_PRESCRIPTION_OR_UNRESOLVED_WEIGHT"],
      evidenceIds: [],
      requiresConfirmation: false,
    };
  }

  // Tới đây nghĩa là cổng bước 2 ở trên đã loại measurementQuality === "LOW"
  // (nó đã trả REQUEST_MORE_DATA).
  const confidence: NutritionConfidence = signals.measurementQuality;
  const enoughWindow = evaluatedWindowDays >= at.plateauWindowWeeks * 7;
  const rateKgPerWeek = signals.weightChangeRateKgPerWeek;
  const pctPerWeek =
    rateKgPerWeek != null && currentWeightKg > 0 ? (Math.abs(rateKgPerWeek) / currentWeightKg) * 100 : null;

  // ── 4. Đánh giá theo mục tiêu — không bao giờ chỉ dựa vào cân nặng; đòi tình
  // trạng đứng yên/lệch nhịp phải kéo dài đủ cùng cửa sổ mà engine quyết định tập
  // luyện dùng (plateauWindowWeeks), nếu không thì đây là "chưa đủ thời gian để
  // đánh giá", chứ không phải KEEP so với ADJUST.
  if (!enoughWindow) {
    return {
      decision: "KEEP_PLAN",
      confidence: "MEDIUM",
      evaluatedWindowDays,
      signals,
      proposedChanges: null,
      reasonCodes: ["EVALUATION_WINDOW_TOO_SHORT_FOR_A_CONFIDENT_CALL"],
      evidenceIds: ["hall-2011-dynamic-energy-balance"],
      requiresConfirmation: false,
    };
  }

  const goal = input.goal;

  // ── 4.5 Diet break — kiểm tra TRƯỚC đánh giá nhịp độ bình thường bên dưới và ưu
  // tiên hơn nó: ngay cả đợt cắt đang ĐÚNG nhịp cũng được lợi từ một đợt nghỉ trao
  // đổi chất theo lịch theo nghiên cứu làm nền (xem doc của dietBreakThresholdWeeks),
  // nên không đòi offTarget. Chỉ đề xuất khi đủ dữ liệu để tính ra con số calo duy
  // trì an toàn và calo duy trì ước lượng lớn hơn calo của goal hiện tại.
  if (
    goal === "WEIGHT_LOSS" &&
    input.weeksSinceDeficitPhaseStarted != null &&
    input.weeksSinceDeficitPhaseStarted >= t.dietBreakThresholdWeeks &&
    input.estimatedMaintenanceCalories != null &&
    input.estimatedMaintenanceCalories > input.activeNutritionGoal.calories
  ) {
    // Dùng cùng hàm phân bổ lại mà đường điều chỉnh bình thường bên dưới dùng —
    // protein giữ ở/trên mức hiện tại (không hạ), chất béo giữ ổn định, carb hấp
    // thụ phần tăng lên tới mức duy trì. Giữ protein cao trong diet break (thay vì
    // để nó co theo lượng calo tăng) là hướng dẫn diet break chung mà app thực hiện
    // được mà không phải bịa logic macro mới.
    const proposedChanges = redistributeMacros(
      input.activeNutritionGoal,
      input.estimatedMaintenanceCalories,
      currentWeightKg,
    );
    return {
      decision: "PROPOSE_DIET_BREAK",
      confidence,
      evaluatedWindowDays,
      signals,
      proposedChanges,
      reasonCodes: [DIET_BREAK_REASON_CODE_ALGORITHM],
      evidenceIds: [],
      requiresConfirmation: true,
    };
  }

  let offTarget = false;
  let direction: "increase" | "decrease" | null = null;
  const reasonCodes: string[] = [];
  const evidenceIds: string[] = ["hall-2011-dynamic-energy-balance"];

  // Đánh giá off-target theo mục tiêu. Giảm cân: không giảm hoặc giảm chậm dưới 0.3%/tuần => tăng độ thâm hụt (decrease calo);
  // giảm nhanh trên 1.0%/tuần => giảm thâm hụt (increase calo) vì nguy cơ mất khối nạc. Tăng cơ: không tăng cân => tăng calo; tăng nhanh
  // trên 1.0%/tuần cùng % mỡ đang tăng => giảm calo. Duy trì/hiệu suất: lệch quá dung sai kg/tuần thì kéo ngược lại.
  if (goal === "WEIGHT_LOSS") {
    const losing = rateKgPerWeek != null && rateKgPerWeek < 0;
    if (!losing || (pctPerWeek != null && pctPerWeek < t.weightLossPaceSlowPctPerWeek)) {
      offTarget = true;
      direction = "decrease";
      reasonCodes.push("WEIGHT_LOSS_PLATEAUED_OR_TOO_SLOW");
    } else if (pctPerWeek != null && pctPerWeek > t.weightLossPaceFastPctPerWeek) {
      offTarget = true;
      direction = "increase";
      reasonCodes.push("WEIGHT_LOSS_FASTER_THAN_REFERENCE_PACE_LEAN_MASS_RISK");
      evidenceIds.push("garthe-2011-weight-loss-rate-athletes");
    }
  } else if (goal === "RECOMPOSITION") {
    // Giảm mỡ + tăng cơ: cân nặng đứng yên hoặc giảm chậm là đúng hướng. Chỉ chỉnh khi cân tăng quá dung sai
    // hoặc giảm nhanh hơn tốc độ tham chiếu (nguy cơ mất khối nạc).
    if (rateKgPerWeek != null && rateKgPerWeek > t.maintenanceToleranceKgPerWeek) {
      offTarget = true;
      direction = "decrease";
      reasonCodes.push("RECOMPOSITION_WEIGHT_RISING");
    } else if (rateKgPerWeek != null && rateKgPerWeek < 0 && pctPerWeek != null && pctPerWeek > t.weightLossPaceFastPctPerWeek) {
      offTarget = true;
      direction = "increase";
      reasonCodes.push("RECOMPOSITION_LOSING_TOO_FAST_LEAN_MASS_RISK");
      evidenceIds.push("garthe-2011-weight-loss-rate-athletes");
    }
  } else if (goal === "MUSCLE_GAIN") {
    const gaining = rateKgPerWeek != null && rateKgPerWeek > 0;
    if (!gaining) {
      offTarget = true;
      direction = "increase";
      reasonCodes.push("MUSCLE_GAIN_PLATEAUED_NO_WEIGHT_INCREASE");
    } else if (
      pctPerWeek != null &&
      pctPerWeek > t.weightLossPaceFastPctPerWeek &&
      signals.bodyFatTrendDirection === "up"
    ) {
      offTarget = true;
      direction = "decrease";
      reasonCodes.push("WEIGHT_GAIN_TOO_FAST_WITH_RISING_BODY_FAT");
      evidenceIds.push("brewer-2021-inbody-validation");
    }
  } else {
    // MAINTENANCE / ATHLETIC_PERFORMANCE — weight should stay within a
    // tolerance band; not chasing either direction.
    if (rateKgPerWeek != null && Math.abs(rateKgPerWeek) > t.maintenanceToleranceKgPerWeek) {
      offTarget = true;
      direction = rateKgPerWeek > 0 ? "decrease" : "increase";
      reasonCodes.push("MAINTENANCE_GOAL_WEIGHT_DRIFTING_OUTSIDE_TOLERANCE_BAND");
    }
  }

  if (!offTarget || !direction) {
    return {
      decision: "KEEP_PLAN",
      confidence,
      evaluatedWindowDays,
      signals,
      proposedChanges: null,
      reasonCodes: ["TREND_ON_TARGET_FOR_GOAL", "GOOD_ADHERENCE_NO_ADJUSTMENT_NEEDED"],
      evidenceIds: ["hall-2011-dynamic-energy-balance"],
      requiresConfirmation: false,
    };
  }

  // ── 5. Đề xuất điều chỉnh — phân bổ lại macro có giới hạn, dựa trên bằng chứng,
  // không bao giờ tự áp dụng (requiresConfirmation=true; caller phải lưu thành
  // phiên bản NutritionGoal MỚI chỉ sau khi người dùng/PT xác nhận tường minh —
  // xem §14/§15/§41). Mỗi bước đổi calo là 150 kcal/ngày (kẹp 100-300), không thấp hơn sàn kê.
  const rawDelta = direction === "decrease" ? -t.calorieAdjustmentStepKcal : t.calorieAdjustmentStepKcal;
  const delta = clampCalorieDelta(rawDelta);
  const newCalories = Math.max(t.minPrescriptionCalories, input.activeNutritionGoal.calories + delta);
  const proposedChanges = redistributeMacros(input.activeNutritionGoal, newCalories, currentWeightKg);
  reasonCodes.push("GOOD_ADHERENCE_SUFFICIENT_DATA_TREND_OFF_TARGET");
  evidenceIds.push("tinsley-2022-bodycomp-standardization");

  return {
    decision: "PROPOSE_ADJUSTMENT",
    confidence,
    evaluatedWindowDays,
    signals,
    proposedChanges,
    reasonCodes,
    evidenceIds: Array.from(new Set(evidenceIds)),
    requiresConfirmation: true,
  };
}
