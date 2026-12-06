/**
 * Gymini Adaptive Forecast Reconciliation — module thuần, tất định, so sánh
 * forecast GỐC của một phase đã hoàn thành với những gì thật sự xảy ra. Xem
 * docs/GYMINI_ADAPTIVE_FORECAST_RECONCILIATION_DESIGN.md §10.
 *
 * Ranh giới kiến trúc (design doc §10 / master task §13): module này trả lời "so với
 * forecast thì đã xảy ra gì?" — nó KHÔNG biết gì về CycleAssessment.decision
 * (KEEP/PROGRESS/ADJUST/DELOAD/REBUILD) và không bao giờ ảnh hưởng nó.
 * CycleAssessment (cycle-decision.engine.ts, không đổi) vẫn là thẩm quyền duy nhất cho
 * "tiếp theo nên làm gì?". Module nhận dữ liệu thường và trả dữ liệu thường — không
 * Prisma client, không I/O, không gọi AI. Forecast chỉ là kịch bản không ràng buộc,
 * số đo thực tế mới là thứ được dùng để so.
 */

import type { PhaseForecastResult } from "./fitness-roadmap-forecast.engine";

export type ReconciliationStatus = "ON_TRACK" | "AHEAD_OF_FORECAST" | "BEHIND_FORECAST" | "INSUFFICIENT_DATA";

export interface ActualPhaseOutcome {
  weightKg: number | null;
  bodyFatPct: number | null;
  /** Ngày ISO của số đo thực tế được dùng — null nếu không tìm thấy. */
  measuredAt: string | null;
  /** 0-1, từ TrainingCycle.latestAssessment.computedMetrics (mới nhất) của chính phase — dùng lại, không tính lại. */
  adherenceRate: number | null;
  /** 0-1, cùng nguồn. */
  strengthProgressScore: number | null;
}

export interface ReconciliationMetricComparison {
  expected: number;
  actual: number;
  delta: number;
}

export interface PhaseReconciliationResult {
  phaseIndex: number;
  weight: ReconciliationMetricComparison | null;
  bodyFat: ReconciliationMetricComparison | null;
  adherenceRate: number | null;
  strengthProgressScore: number | null;
  status: ReconciliationStatus;
  reasonCodes: string[];
}

function roundTo(value: number, decimals: number) {
  const f = 10 ** decimals;
  return Math.round(value * f) / f;
}

/** Ngưỡng ahead/on-track/behind, áp lên TỈ LỆ giữa tiến độ thực tế và tiến độ
 * kỳ vọng (design doc §10): nhanh hơn >= 1.15, đúng nhịp >= 0.85. Cố ý không bao giờ
 * phân loại chỉ từ cân nặng — các lối thoát theo adherence (>= 0.85) / sức mạnh
 * (>= 0.5) bên dưới bảo đảm "cân nặng chậm nhưng adherence/sức mạnh tốt" không bao giờ
 * tự động bị gắn là thất bại (ví dụ điển hình của master task §12). */
const AHEAD_RATIO_THRESHOLD = 1.15;
const ON_TRACK_RATIO_FLOOR = 0.85;
const STRONG_ADHERENCE_THRESHOLD = 0.85;
const STRONG_PERFORMANCE_THRESHOLD = 0.5;
/** Dưới mức này (kg), delta kỳ vọng được coi là "không có kỳ vọng theo hướng thật"
 * (phase MAINTENANCE/DIET_BREAK/RECOMPOSITION) — trạng thái được đánh giá là ổn định
 * như kỳ vọng thay vì chia cho ~0. */
const NEGLIGIBLE_EXPECTED_DELTA_KG = 0.3;

export function reconcilePhase(
  original: Pick<PhaseForecastResult, "phaseIndex" | "projectedStartWeightKg" | "projectedEndWeightKg" | "projectedStartBodyFatPct" | "projectedEndBodyFatPct">,
  actual: ActualPhaseOutcome,
): PhaseReconciliationResult {
  const reasonCodes: string[] = [];

  if (actual.weightKg == null) {
    return {
      phaseIndex: original.phaseIndex,
      weight: null,
      bodyFat: null,
      adherenceRate: actual.adherenceRate,
      strengthProgressScore: actual.strengthProgressScore,
      status: "INSUFFICIENT_DATA",
      reasonCodes: ["NO_ACTUAL_MEASUREMENT_AVAILABLE"],
    };
  }

  const weight: ReconciliationMetricComparison = {
    expected: original.projectedEndWeightKg,
    actual: actual.weightKg,
    delta: roundTo(actual.weightKg - original.projectedEndWeightKg, 1),
  };

  const bodyFat: ReconciliationMetricComparison | null =
    original.projectedEndBodyFatPct != null && actual.bodyFatPct != null
      ? {
          expected: original.projectedEndBodyFatPct,
          actual: actual.bodyFatPct,
          delta: roundTo(actual.bodyFatPct - original.projectedEndBodyFatPct, 1),
        }
      : null;

  const expectedDeltaKg = original.projectedEndWeightKg - original.projectedStartWeightKg;
  const actualDeltaKg = actual.weightKg - original.projectedStartWeightKg;

  let status: ReconciliationStatus;
  if (Math.abs(expectedDeltaKg) < NEGLIGIBLE_EXPECTED_DELTA_KG) {
    // Phase kiểu duy trì kỳ vọng gần như không đổi — đánh giá theo mức kết quả thực
    // tế giữ gần cân nặng cuối kỳ vọng đến đâu (trong 2 lần ngưỡng), không phải tỉ lệ
    // (vô nghĩa khi gần 0).
    status = Math.abs(weight.delta) <= NEGLIGIBLE_EXPECTED_DELTA_KG * 2 ? "ON_TRACK" : "BEHIND_FORECAST";
    reasonCodes.push("MAINTENANCE_STYLE_PHASE_COMPARISON");
  } else {
    const ratio = actualDeltaKg / expectedDeltaKg;
    if (ratio >= AHEAD_RATIO_THRESHOLD) {
      status = "AHEAD_OF_FORECAST";
      reasonCodes.push("WEIGHT_CHANGE_EXCEEDED_FORECAST");
    } else if (ratio >= ON_TRACK_RATIO_FLOOR) {
      status = "ON_TRACK";
      reasonCodes.push("WEIGHT_CHANGE_MATCHED_FORECAST");
    } else if (actual.adherenceRate != null && actual.adherenceRate >= STRONG_ADHERENCE_THRESHOLD) {
      status = "ON_TRACK";
      reasonCodes.push("WEIGHT_BEHIND_BUT_ADHERENCE_STRONG");
    } else if (actual.strengthProgressScore != null && actual.strengthProgressScore >= STRONG_PERFORMANCE_THRESHOLD) {
      status = "ON_TRACK";
      reasonCodes.push("WEIGHT_BEHIND_BUT_PERFORMANCE_STRONG");
    } else {
      status = "BEHIND_FORECAST";
      reasonCodes.push("WEIGHT_CHANGE_BEHIND_FORECAST");
    }
  }

  return {
    phaseIndex: original.phaseIndex,
    weight,
    bodyFat,
    adherenceRate: actual.adherenceRate,
    strengthProgressScore: actual.strengthProgressScore,
    status,
    reasonCodes,
  };
}

// ── Giải thích tiếng Việt tất định cho việc vì sao forecast đổi
// (master task §23) — dựa trên mẫu, không bao giờ là lập luận thô của AI. ──

export type ForecastChangeReasonCode =
  | "FORECAST_UPDATED_FROM_NEW_WEIGHT"
  | "BODY_FAT_MEASUREMENT_UPDATED"
  | "ADHERENCE_BELOW_EXPECTED"
  | "ROADMAP_REBUILT"
  | "MEASUREMENT_STALE";

const FORECAST_CHANGE_REASON_LABEL: Record<ForecastChangeReasonCode, string> = {
  FORECAST_UPDATED_FROM_NEW_WEIGHT: "cân nặng thực tế khác với kịch bản ban đầu",
  BODY_FAT_MEASUREMENT_UPDATED: "có số đo tỷ lệ mỡ mới",
  ADHERENCE_BELOW_EXPECTED: "mức tuân thủ tập luyện thấp hơn dự kiến",
  ROADMAP_REBUILT: "lộ trình đã được xây dựng lại",
  MEASUREMENT_STALE: "dữ liệu cơ thể gần nhất đã khá lâu",
};

/** Tất định, dựa trên mẫu — không bao giờ là lập luận tự do của model (master
 * task §23/§24: không đổ lỗi cho người dùng, luôn trình bày như một phép so sánh
 * dữ liệu/forecast). */
export function buildForecastChangeExplanation(codes: ForecastChangeReasonCode[]): string {
  if (codes.length === 0) return "";
  const parts = codes.map((c) => FORECAST_CHANGE_REASON_LABEL[c]);
  return `Dự báo được cập nhật vì ${parts.join(", ")}.`;
}
