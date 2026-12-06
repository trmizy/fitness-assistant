/**
 * Logic dựng snapshot thuần cho TrainingCycle.baselineMetrics / targetMetrics — giữ
 * không phụ thuộc thư viện và không DB để unit test trực tiếp bằng node:test (quy ước đã có của repo
 * này; xem cycle-metrics.engine.test.ts cho cùng mẫu trong service này).
 *
 * `baselineMetrics`/`targetMetrics` là các cột có sẵn trên TrainingCycle (thêm ở migration
 * 20260721000000_adaptive_cycle_evaluation, comment schema: "deterministic snapshot computed at cycle
 * start") mà chưa đường code nào từng điền — đây là phần nối còn thiếu đó, không phải model mới. Xem
 * docs/body-state-and-adaptive-planning.md về chỗ khác với UserProfile.startingWeight (user-service):
 * đây là baseline THEO TỪNG CYCLE (baseline của cycle 2 là cân nặng cuối của cycle 1, không phải
 * cân nặng xuất phát mọi thời đại của người dùng), được chụp một lần đúng lúc một cycle thật sự kích
 * hoạt và không bao giờ ghi lại sau đó.
 */

export interface InBodySnapshotInput {
  id: string;
  date: string;
  weight: number;
  bodyFatPct?: number | null;
  muscleMass?: number | null;
  bmr?: number | null;
}

export type CycleBaselineMetrics =
  | {
      source: "INBODY";
      weight: number;
      bodyFatPct: number | null;
      muscleMass: number | null;
      bmr: number | null;
      measuredAt: string;
      inbodyId: string;
    }
  | {
      source: "PROFILE_FALLBACK";
      weight: number;
    };

export interface CycleTargetMetrics {
  source: "GOAL_AT_CYCLE_START";
  targetWeight: number;
}

/**
 * Ưu tiên một số đo InBody thật (tại hoặc trước lúc cycle bắt đầu — chính cái mà `startInbodyId` đã
 * trỏ tới) vì nó mang chi tiết thành phần cơ thể, không chỉ cân nặng. Chỉ rơi về currentWeight tự khai của
 * profile khi người dùng hoàn toàn chưa có lịch sử InBody. Nếu cả hai đều không có, thật sự không có gì để
 * chụp — trả null thay vì bịa giá trị (không bịa dữ liệu baseline).
 */
export function buildCycleBaselineMetrics(
  startInBody: InBodySnapshotInput | null,
  profileCurrentWeight: number | null | undefined,
): CycleBaselineMetrics | null {
  if (startInBody) {
    return {
      source: "INBODY",
      weight: startInBody.weight,
      bodyFatPct: startInBody.bodyFatPct ?? null,
      muscleMass: startInBody.muscleMass ?? null,
      bmr: startInBody.bmr ?? null,
      measuredAt: startInBody.date,
      inbodyId: startInBody.id,
    };
  }
  if (typeof profileCurrentWeight === "number" && Number.isFinite(profileCurrentWeight)) {
    return { source: "PROFILE_FALLBACK", weight: profileCurrentWeight };
  }
  return null;
}

/** Chụp targetWeight của mục tiêu TẠI THỜI ĐIỂM cycle bắt đầu, thuần để hiển thị
 * lịch sử/audit ("mục tiêu lúc cycle này bắt đầu là gì") — đây KHÔNG phải mục tiêu sống (cái đó
 * luôn được đọc mới từ UserProfile.targetWeight) và không bao giờ được cập nhật sau đó; targetMetrics
 * của một cycle được ghi một lần, lúc tạo/kích hoạt. */
export function buildCycleTargetMetrics(
  targetWeight: number | null | undefined,
): CycleTargetMetrics | null {
  if (typeof targetWeight !== "number" || !Number.isFinite(targetWeight)) return null;
  return { source: "GOAL_AT_CYCLE_START", targetWeight };
}
