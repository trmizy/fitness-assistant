import { workoutRepository } from "../repositories/workout.repository";
import { workoutService } from "./workout.service";
import { statsService } from "./stats.service";
import { derivePersonalRecord } from "../utils/exercise-history.util";

/**
 * Roadmap P3.6 "Exercise history detail page" (§ 26,
 * docs/features/EXERCISE_HISTORY_DETAIL_IMPACT_ANALYSIS.md).
 *
 * "Một nơi tốt cho lịch sử sâu thay vì làm rối buổi tập đang chạy" — đây là một BỘ TỔNG HỢP mỏng
 * trên các mảnh đã được chứng minh mà chính audit của phiên này tìm ra, ghép ở đây thay vì suy ra lại:
 *
 *   - biểu đồ / kỷ lục theo chế độ log / e1RM / PR:
 *     `statsService.getExerciseProgress` (P3.3) — cũng là nơi duy nhất đã làm kiểm tra khả năng
 *     nhìn thấy thật (SYSTEM hoặc USER_CUSTOM do chính chủ, 404 nếu không), dùng lại ở đây thay vì bản thứ hai.
 *   - các buổi gần đây / các set thực tế lần trước / ghi chú:
 *     `workoutRepository.findRecentCompletedSessionsForExercise`
 *     (có sẵn, xây cho exercise-progression.engine.ts).
 *   - quyết định progression: `workoutService.getExerciseProgression`
 *     (có sẵn, tất định, vốn đã là một endpoint thật riêng).
 *
 * "Exercise substitutions if available" (gạch đầu dòng cuối của §26) cố ý KHÔNG gộp vào đây —
 * `GET /exercises/:id/substitute` đã tồn tại như một endpoint thật, đầy đủ, biết thiết bị riêng;
 * frontend gọi nó như một request thứ hai, độc lập thay vì bộ tổng hợp này bọc một service thứ tư không liên quan.
 */
export const exerciseHistoryService = {
  async getExerciseHistoryDetail(userId: string, exerciseId: string) {
    // Dùng lại NGUYÊN — cũng là kiểm tra khả năng nhìn thấy thật (throw 404 cho một bài
    // không tồn tại hoặc USER_CUSTOM riêng tư của người khác, không bao giờ phân biệt hai trường
    // hợp, khớp quy tắc riêng tư của chính P3.3).
    const progress = await statsService.getExerciseProgress(userId, exerciseId, {});

    const personalRecord = derivePersonalRecord(progress.sessions, progress.loggingMode);

    const [recentSessionsRaw, progression] = await Promise.all([
      workoutRepository.findRecentCompletedSessionsForExercise(userId, exerciseId, 10),
      // Progression là tham khảo/giải thích, không bao giờ là phụ thuộc cứng — cùng quy
      // ước fail-soft mà chính computeExerciseProgressionInternal đã áp cho CÁC tra cứu bên
      // ngoài của nó (profile/cycle/assessment). Một trang lịch sử vẫn phải hiển thị mọi thứ
      // khác nếu riêng phần này gặp lỗi tạm thời.
      workoutService.getExerciseProgression(userId, exerciseId).catch(() => null),
    ]);

    const recentSessions = recentSessionsRaw.map((s) => ({
      workoutId: s.workout.id,
      workoutName: s.workout.name,
      date: s.workout.date,
      notes: s.notes,
      sets: s.workoutSets,
    }));

    return {
      exercise: {
        id: progress.exerciseId,
        name: progress.exerciseName,
        loggingMode: progress.loggingMode,
      },
      personalRecord,
      progression,
      recentSessions,
      chart: { sessions: progress.sessions },
    };
  },
};
