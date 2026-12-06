import type { ActivityDayState } from "./activity-heatmap.util";

/**
 * Roadmap P3.4 "Training consistency and adherence" (§ 24,
 * docs/features/TRAINING_CONSISTENCY_ADHERENCE_IMPACT_ANALYSIS.md).
 *
 * §24: hiện `planned / completed / rescheduled / missed` — không chỉ số đếm thô. Phát hiện audit thật:
 * `getCycleReport` có sẵn của `training-cycle.service.ts` vốn đã có một phân tích `workouts`, nhưng
 * đúng dạng "chỉ số đếm thô" đó (`completed`/`missed`/`upcoming`, missed và upcoming đều chỉ là
 * `status !== "COMPLETED"` chia theo ngày), và — quan trọng hơn — một buổi bị DỜI LỊCH biến mất hẳn
 * khỏi nó: `date` của dòng `WorkoutSchedule` của nó chuyển sang ngày mới (xem cơ chế dời lịch của
 * P1.2, cũng được Activity Heatmap của P3.2 dựa vào), nên dòng chỉ đơn giản xuất hiện lại dưới
 * `completed` hay `missed`/`upcoming` ở ngày MỚI của nó mà không có dấu hiệu nào cho thấy từng dời lịch.
 *
 * Module này là bộ tổng hợp thuần, cố ý KHÔNG suy ra lại trạng thái theo từng ngày — nó dùng lại
 * `classifyDayState` (P3.2, đã được chứng minh đúng và unit test cho đúng phép phân loại ngày 5
 * trạng thái này, kể cả phân biệt nguồn-với-đích của dời lịch) cho mọi ngày lịch. Điều duy nhất mà
 * `classifyDayState` cố ý KHÔNG bao phủ — một ngày TƯƠNG LAI có một buổi đã lên kế hoạch thật — được
 * thêm ở đây như một nhóm `planned` thứ 5, bổ sung (danh mục đầu tiên trong danh sách của §24).
 */

export interface CycleAdherenceDayInput {
  /** giá trị trả về của chính classifyDayState cho ngày này — dùng lại nguyên vẹn. */
  state: ActivityDayState | null;
  /** Có một dòng WorkoutSchedule thật ở đúng ngày này không, bất kể trạng thái — chỉ có
     * nghĩa khi `state` là null (một ngày tương lai), để phân biệt "một buổi thật được lên kế
     * hoạch ở đây" (→ planned) với "chưa từng lên kế hoạch gì ngày này" (→ bị loại, như ngày `rest`). */
  hasRealSchedule: boolean;
}

export interface CycleAdherenceBreakdown {
  completed: number;
  partial: number;
  missed: number;
  rescheduled: number;
  planned: number;
  /**
     * completed / (completed + partial + missed + rescheduled) — tức "trong mọi buổi đã đến
     * lượt của nó (dù có từng bị dời hay không), bao nhiêu buổi thật sự đã hoàn thành."
     * `planned` (chưa có kết quả) và các ngày `rest`/không lên kế hoạch cố ý bị loại khỏi mẫu số
     * này — chúng chưa thể đánh giá.
     * null khi mẫu số đó bằng 0 (chưa có dữ liệu để đánh giá), khớp quy ước đã đặt của chính
     * codebase này "0/0 không bao giờ được đọc là 0% hay 100%" (xem AdherenceMetric.percent trong
     * training-cycle-metrics.service.ts).
     */
  adherencePct: number | null;
}

export function aggregateCycleAdherence(
  days: CycleAdherenceDayInput[],
): CycleAdherenceBreakdown {
  let completed = 0;
  let partial = 0;
  let missed = 0;
  let rescheduled = 0;
  let planned = 0;

  for (const day of days) {
    if (day.state === "completed") completed += 1;
    else if (day.state === "partial") partial += 1;
    else if (day.state === "missed") missed += 1;
    else if (day.state === "rescheduled") rescheduled += 1;
    else if (day.state === null && day.hasRealSchedule) planned += 1;
    // day.state === "rest", hoặc một ngày tương lai không có dòng lịch thật:
        // chưa từng lên kế hoạch gì ngày này — bị loại khỏi mọi số đếm.
  }

  const resolvedTotal = completed + partial + missed + rescheduled;
  const adherencePct =
    resolvedTotal > 0 ? Math.round((completed / resolvedTotal) * 100) : null;

  return { completed, partial, missed, rescheduled, planned, adherencePct };
}
