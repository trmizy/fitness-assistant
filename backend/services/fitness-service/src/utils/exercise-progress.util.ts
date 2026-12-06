/**
 * Roadmap P3.3 "Exercise progress charts" (§ 23,
 * docs/features/EXERCISE_PROGRESS_CHARTS_IMPACT_ANALYSIS.md).
 *
 * Tổng hợp thuần theo từng buổi trên các dòng `WorkoutSet` hoàn thành thật của một bài trong một
 * workout — không bao giờ dùng các field tổng thô hơn weight/reps/sets của `WorkoutExercise`. Phân
 * biệt đó không phải lý thuyết: integration test của chính P3.2 bắt được các field tổng đó báo thiếu
 * âm thầm dữ liệu theo từng set thật (xem "Real bug found and fixed" của ACTIVITY_HEATMAP_IMPACT_ANALYSIS.md).
 * Cùng lớp lỗi được tránh ở đây theo cách xây, chỉ đọc các dòng `WorkoutSet` ngay từ đầu.
 *
 * §23 liệt kê 7 loại xu hướng (weight / rep / e1RM / best-set / duration / distance-pace /
 * bodyweight-rep) kèm cảnh báo tường minh: "do not graph 'weight' for exercises where weight is not
 * meaningful." Module này cố ý KHÔNG quyết định dòng nào hiện cho `Exercise.loggingMode` nào — mọi
 * field bên dưới được tính độc lập và để `null` khi buổi không có set nào có chiều đó (cùng quy ước
 * "chưa biết tường minh, không bao giờ đoán" mà comment schema của `WorkoutSet` đã đặt). Caller
 * (biểu đồ frontend) quyết định dòng nào hiển thị dựa trên `loggingMode` + field nào khác null — giữ
 * ở một nơi (component UI) thay vì nhân đôi thành logic rẽ nhánh theo chế độ ở đây nữa.
 *
 * "rep trend" so với "bodyweight-rep trend": cả hai đọc đúng cùng field `maxReps` ở đây — §23 liệt
 * kê chúng thành hai tên dòng riêng vì áp cho hai `loggingMode` khác nhau (REPS_LOAD so với
 * BODYWEIGHT_REPS), không phải vì tính khác nhau. Gắn nhãn phân biệt đó là việc trình bày, để frontend.
 *
 * "best-set trend": roadmap liệt kê nó thành một dòng riêng bên cạnh xu hướng e1RM. Quyết định
 * phạm vi (xem impact analysis): "set tốt nhất" của một buổi được định nghĩa là set hoàn thành có
 * e1RM ước tính cao nhất (cách chuẩn để so các set có tổ hợp tạ/rep khác nhau) — nên
 * `bestSetWeightKg`/`bestSetReps` ở đây đúng là cặp (tạ, rep) tạo ra `bestEstimated1RmKg`.
 * Xu hướng e1RM là dòng số; xu hướng best-set là chi tiết (tạ, rep) bên dưới của chính điểm đó, vd cho tooltip.
 */

export interface CompletedSetInput {
  weight: number | null;
  reps: number | null;
  durationSeconds: number | null;
  distanceMeters: number | null;
}

export interface SessionProgressPoint {
  date: string;
  workoutId: string;
  maxWeightKg: number | null;
  repsAtMaxWeight: number | null;
  maxReps: number | null;
  bestEstimated1RmKg: number | null;
  bestSetWeightKg: number | null;
  bestSetReps: number | null;
  maxDurationSeconds: number | null;
  maxDistanceMeters: number | null;
  bestPaceSecPerKm: number | null;
}

/** Epley e1RM; nhân đôi nó ở đây sẽ là một bản thứ hai của công thức —
 * luôn import estimate1RM từ estimated-1rm.util.ts. Chỉ giữ như một wrapper cục bộ mỏng để doc
 * của chính file này giải thích định nghĩa "set tốt nhất = e1RM cao nhất" ngay cạnh nơi dùng nó. */
import { estimate1RM } from "./estimated-1rm.util";

export function computeSessionProgressPoint(
  date: string,
  workoutId: string,
  sets: CompletedSetInput[],
): SessionProgressPoint {
  let maxWeightKg: number | null = null;
  let repsAtMaxWeight: number | null = null;
  let maxReps: number | null = null;
  let bestEstimated1RmKg: number | null = null;
  let bestSetWeightKg: number | null = null;
  let bestSetReps: number | null = null;
  let maxDurationSeconds: number | null = null;
  let maxDistanceMeters: number | null = null;
  let bestPaceSecPerKm: number | null = null;

  for (const s of sets) {
    // Xu hướng tạ — set hoàn thành nặng nhất của buổi này, bất kể số rep
    // (theo dõi "bao nhiêu tải", độc lập với "bao nhiêu rep").
    if (s.weight != null && s.weight > 0) {
      if (maxWeightKg == null || s.weight > maxWeightKg) {
        maxWeightKg = s.weight;
        repsAtMaxWeight = s.reps ?? null;
      }
    }

    // Xu hướng rep / bodyweight-rep — số rep của một set cao nhất trong buổi này,
    // qua mọi chế độ có log rep.
    if (s.reps != null && s.reps > 0) {
      if (maxReps == null || s.reps > maxReps) {
        maxReps = s.reps;
      }
    }

    // Xu hướng e1RM / best-set — chỉ có nghĩa khi một set có CẢ tạ ngoài thật
    // lẫn số rep (điều kiện tiên quyết của chính estimate1RM).
    if (s.weight != null && s.weight > 0 && s.reps != null && s.reps > 0) {
      const e1rm = estimate1RM(s.weight, s.reps);
      if (bestEstimated1RmKg == null || e1rm > bestEstimated1RmKg) {
        bestEstimated1RmKg = e1rm;
        bestSetWeightKg = s.weight;
        bestSetReps = s.reps;
      }
    }

    // Xu hướng thời lượng — lần giữ/khoảng hoàn thành dài nhất của buổi này
    // (bài TIME / TIME_LOAD).
    if (s.durationSeconds != null && s.durationSeconds > 0) {
      if (maxDurationSeconds == null || s.durationSeconds > maxDurationSeconds) {
        maxDurationSeconds = s.durationSeconds;
      }
    }

    // Xu hướng quãng đường — set hoàn thành xa nhất của buổi này (DISTANCE_TIME).
    if (s.distanceMeters != null && s.distanceMeters > 0) {
      if (maxDistanceMeters == null || s.distanceMeters > maxDistanceMeters) {
        maxDistanceMeters = s.distanceMeters;
      }
    }

    // Xu hướng pace — chỉ tính được từ một set đã log CẢ thời lượng và quãng
    // đường cùng nhau (một set "chạy 5km trong 25 phút", không phải trộn hai set
    // khác nhau). Set nhanh nhất (sec/km thấp nhất) thắng.
    if (
      s.durationSeconds != null &&
      s.durationSeconds > 0 &&
      s.distanceMeters != null &&
      s.distanceMeters > 0
    ) {
      const secPerKm = s.durationSeconds / (s.distanceMeters / 1000);
      if (bestPaceSecPerKm == null || secPerKm < bestPaceSecPerKm) {
        bestPaceSecPerKm = secPerKm;
      }
    }
  }

  const round1 = (n: number | null) => (n == null ? null : Math.round(n * 10) / 10);

  return {
    date,
    workoutId,
    maxWeightKg: round1(maxWeightKg),
    repsAtMaxWeight,
    maxReps,
    bestEstimated1RmKg: round1(bestEstimated1RmKg),
    bestSetWeightKg,
    bestSetReps,
    maxDurationSeconds,
    maxDistanceMeters: round1(maxDistanceMeters),
    bestPaceSecPerKm: round1(bestPaceSecPerKm),
  };
}
