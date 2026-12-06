import { logger } from "@gym-coach/shared";
import { prisma } from "../repositories/prisma";
import { todayAsScheduleDate } from "../utils/schedule-lock.util";
import { createPersistentNotification } from "../clients/notification.client";

/**
 * Roadmap P4.1 "Notifications/reminders" (§27) — "buổi tập sắp tới" và "buổi tập đang
 * dở chưa xong". Về cấu trúc phản chiếu mẫu sweep-job đã được chứng minh của chính user-service
 * (session-autoconfirm.service.ts, reschedule-expiry.service.ts): `setInterval` thường, cờ chống
 * chồng `running` ở mức module, cô lập lỗi theo từng lô, một object `deps` có thể tiêm để test —
 * job nền đầu tiên mà service này cần, nhưng không phải một MẪU mới trong codebase.
 *
 * §27: "Need preference controls. Do not spam." Chống spam ở đây là idempotency, không phải bộ giới
 * hạn tần suất: mỗi dòng `WorkoutSchedule` chỉ có thể kích hoạt MỘT lời nhắc sắp tới và MỘT lời nhắc
 * chưa xong, mãi mãi (theo dõi bằng `upcomingReminderSentAt`/`unfinishedReminderSentAt`, đặt một lần và
 * không bao giờ xóa). Bản thân kiểm soát tùy chọn nằm hoàn toàn trong `notificationService.create` của
 * user-service (đã dùng lại nguyên qua `createPersistentNotification`) — job này không nhân đôi kiểm tra đó.
 *
 * Ràng buộc schema thật, được nêu rõ thay vì lách: `WorkoutSchedule.date` là nhãn mức ngày (UTC midnight),
 * không có field giờ trong ngày nào trong schema này. "Buổi tập sắp tới" vì vậy tất yếu cũng ở mức ngày —
 * "bạn có buổi tập hôm nay, chưa bắt đầu" — không phải lời nhắc chính xác "trong 2 giờ nữa", điều mà
 * schema này không biểu diễn được.
 */

const UPCOMING_INTERVAL_MS = Number(process.env.WORKOUT_UPCOMING_REMINDER_INTERVAL_MS ?? 30 * 60 * 1000);
const UNFINISHED_INTERVAL_MS = Number(process.env.WORKOUT_UNFINISHED_REMINDER_INTERVAL_MS ?? 30 * 60 * 1000);
// Một buổi để IN_PROGRESS chừng này (3 giờ) mà không hoàn thành/bỏ là thực tế đã cũ,
// không chỉ "vẫn đang tập" — 3 giờ vượt xa thời lượng của bất kỳ buổi đơn thực tế nào.
const UNFINISHED_THRESHOLD_MS = Number(process.env.WORKOUT_UNFINISHED_THRESHOLD_MS ?? 3 * 60 * 60 * 1000);
const BATCH_SIZE = 100;

export interface UpcomingReminderRow {
  id: string;
  userId: string;
}
export interface UnfinishedReminderRow {
  id: string;
  userId: string;
}

export interface WorkoutReminderDeps {
  findUpcomingCandidates: (todayStart: Date, limit: number) => Promise<UpcomingReminderRow[]>;
  markUpcomingReminderSent: (id: string) => Promise<unknown>;
  findUnfinishedCandidates: (staleBefore: Date, limit: number) => Promise<UnfinishedReminderRow[]>;
  markUnfinishedReminderSent: (id: string) => Promise<unknown>;
  notify: (params: { userId: string; text: string; eventType: "WORKOUT_UPCOMING" | "WORKOUT_UNFINISHED"; entityId: string; link: string }) => Promise<unknown>;
}

export const defaultWorkoutReminderDeps: WorkoutReminderDeps = {
  findUpcomingCandidates: (todayStart, limit) =>
    prisma.workoutSchedule.findMany({
      where: { date: todayStart, status: "NOT_STARTED", upcomingReminderSentAt: null },
      take: limit,
      select: { id: true, userId: true },
    }),
  markUpcomingReminderSent: (id) =>
    prisma.workoutSchedule.update({ where: { id }, data: { upcomingReminderSentAt: new Date() } }),
  findUnfinishedCandidates: (staleBefore, limit) =>
    prisma.workoutSchedule.findMany({
      where: {
        status: "IN_PROGRESS",
        startedAt: { not: null, lte: staleBefore },
        unfinishedReminderSentAt: null,
      },
      take: limit,
      select: { id: true, userId: true },
    }),
  markUnfinishedReminderSent: (id) =>
    prisma.workoutSchedule.update({ where: { id }, data: { unfinishedReminderSentAt: new Date() } }),
  notify: (params) => createPersistentNotification(params),
};

let upcomingRunning = false;
let unfinishedRunning = false;

export function startWorkoutUpcomingReminderJob(): void {
  logger.info(`Workout upcoming-reminder job started (interval: ${Math.round(UPCOMING_INTERVAL_MS / 60000)} min)`);
  setInterval(() => {
    void runUpcomingReminderSweep();
  }, UPCOMING_INTERVAL_MS);
}

export function startWorkoutUnfinishedReminderJob(): void {
  logger.info(`Workout unfinished-reminder job started (interval: ${Math.round(UNFINISHED_INTERVAL_MS / 60000)} min)`);
  setInterval(() => {
    void runUnfinishedReminderSweep();
  }, UNFINISHED_INTERVAL_MS);
}

export async function runUpcomingReminderSweep(
  deps: WorkoutReminderDeps = defaultWorkoutReminderDeps,
): Promise<{ scanned: number; notified: number }> {
  if (upcomingRunning) {
    logger.info("[WorkoutUpcomingReminder] Previous run still in progress — skipping tick");
    return { scanned: 0, notified: 0 };
  }
  upcomingRunning = true;
  try {
    const todayStart = todayAsScheduleDate();
    const candidates = await deps.findUpcomingCandidates(todayStart, BATCH_SIZE);
    let notified = 0;
    for (const row of candidates) {
      try {
        await deps.notify({
          userId: row.userId,
          text: "Bạn có một buổi tập được lên lịch hôm nay, chưa bắt đầu.",
          eventType: "WORKOUT_UPCOMING",
          entityId: row.id,
          link: "/client/workout",
        });
        await deps.markUpcomingReminderSent(row.id);
        notified += 1;
      } catch (err) {
        // Cô lập theo từng dòng — một lỗi không bao giờ dừng phần còn lại của lô.
        logger.warn({ err: (err as Error).message, scheduleId: row.id }, "[WorkoutUpcomingReminder] row failed");
      }
    }
    if (candidates.length > 0) {
      logger.info(`[WorkoutUpcomingReminder] Notified ${notified}/${candidates.length}`);
    }
    return { scanned: candidates.length, notified };
  } finally {
    upcomingRunning = false;
  }
}

export async function runUnfinishedReminderSweep(
  deps: WorkoutReminderDeps = defaultWorkoutReminderDeps,
): Promise<{ scanned: number; notified: number }> {
  if (unfinishedRunning) {
    logger.info("[WorkoutUnfinishedReminder] Previous run still in progress — skipping tick");
    return { scanned: 0, notified: 0 };
  }
  unfinishedRunning = true;
  try {
    const staleBefore = new Date(Date.now() - UNFINISHED_THRESHOLD_MS);
    const candidates = await deps.findUnfinishedCandidates(staleBefore, BATCH_SIZE);
    let notified = 0;
    for (const row of candidates) {
      try {
        await deps.notify({
          userId: row.userId,
          text: "Bạn có một buổi tập đang dang dở, chưa được hoàn thành.",
          eventType: "WORKOUT_UNFINISHED",
          entityId: row.id,
          link: "/client/workout",
        });
        await deps.markUnfinishedReminderSent(row.id);
        notified += 1;
      } catch (err) {
        logger.warn({ err: (err as Error).message, scheduleId: row.id }, "[WorkoutUnfinishedReminder] row failed");
      }
    }
    if (candidates.length > 0) {
      logger.info(`[WorkoutUnfinishedReminder] Notified ${notified}/${candidates.length}`);
    }
    return { scanned: candidates.length, notified };
  } finally {
    unfinishedRunning = false;
  }
}
