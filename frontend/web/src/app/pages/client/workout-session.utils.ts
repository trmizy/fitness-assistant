/**
 * Các phép thuần cho màn "kết thúc buổi tập" của WorkoutLogPage (QA đối tác 2026-12-22):
 * danh sách "Buổi tập sắp tới" không được chứa buổi đã xong, và màn hoàn thành phải hiện thời gian
 * thật của buổi (đồng hồ bài tập bị reset về 0 sau mỗi bài nên không dùng được làm thời gian buổi).
 */

export interface UpcomingCandidate {
  date: string;
  status?: string | null;
}

/** Buổi đã hoàn thành chỉ là lịch sử — không còn là "sắp tới" dù vẫn rơi vào hôm nay. */
export function isScheduleCompleted(schedule: { status?: string | null } | null | undefined): boolean {
  return schedule?.status === "COMPLETED";
}

/**
 * Hôm nay hoặc ngày tương lai, chưa hoàn thành, mỗi ngày lịch tối đa một dòng (giữ dòng đầu tiên),
 * sắp theo ngày. `isPast`/`dateLabel` được truyền vào để dùng đúng phép so sánh múi giờ của schedule-lock.
 */
export function selectUpcomingSchedules<T extends UpcomingCandidate>(
  schedules: readonly T[] | null | undefined,
  isPast: (apiDate: string) => boolean,
  dateLabel: (apiDate: string) => string,
): T[] {
  const seenDates = new Set<string>();
  return (schedules ?? [])
    .filter((s) => !isScheduleCompleted(s))
    .filter((s) => !isPast(s.date))
    .filter((s) => {
      const label = dateLabel(s.date);
      if (seenDates.has(label)) return false;
      seenDates.add(label);
      return true;
    })
    .sort((a, b) => a.date.localeCompare(b.date));
}

/** Số giây đã trôi qua kể từ lúc vào màn tập; null khi chưa có mốc bắt đầu. */
export function elapsedSessionSeconds(startedAtMs: number | null, nowMs: number): number | null {
  if (startedAtMs == null || !Number.isFinite(startedAtMs)) return null;
  return Math.max(0, Math.round((nowMs - startedAtMs) / 1000));
}

/** mm:ss, hoặc h:mm:ss từ một giờ trở lên. */
export function formatSessionDuration(totalSeconds: number): string {
  const safe = Math.max(0, Math.round(totalSeconds));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Ràng buộc của createWorkoutSchema (workout-validation.ts DURATION_MIN/MAX). */
const DURATION_MIN_MINUTES = 1;
const DURATION_MAX_MINUTES = 600;

/** Số phút lưu vào Workout.duration — kẹp trong [1, 600] để một tab bỏ quên không làm request bị từ chối. */
export function sessionDurationMinutes(totalSeconds: number | null): number | undefined {
  if (totalSeconds == null) return undefined;
  return Math.min(DURATION_MAX_MINUTES, Math.max(DURATION_MIN_MINUTES, Math.ceil(totalSeconds / 60)));
}

/**
 * Bài có tạ (REPS_LOAD) mà kế hoạch không ghi số reps (vd. AI plan "đến khi mỏi", bài thêm tay): reps của set không có
 * nguồn nào khác ngoài người dùng — để trống thì WorkoutSet.reps = null và volume kg×reps của buổi/cycle ra 0 dù đã
 * ghi tạ (QA 2026-12-22). Khi đó UI phải bắt nhập reps thật.
 */
export function repsMustBeEntered(
  loggingMode: string,
  plannedReps: number | string | null | undefined,
): boolean {
  return loggingMode === "REPS_LOAD" && !(Number(plannedReps) > 0);
}
