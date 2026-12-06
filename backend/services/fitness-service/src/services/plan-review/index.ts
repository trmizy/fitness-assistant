import { prisma } from "../../repositories/prisma";
import { fetchActiveClientIdsStrict } from "../../clients/user.client";
import { deliverPlanReviewNotification } from "../../clients/notification.client";
import { createPlanReviewService, type PlanReviewDeps } from "./plan-review.service";
import { prismaPlanReviewRepository } from "./plan-review.prisma-repository";

/**
 * Điểm chèn có thể sửa cho test (cùng quy ước với coachDeps): binding namespace ESM là chỉ đọc, object thường thì không.
 * `fetchActiveClientIds` là lần đọc roster STRICT (throw khi bất kỳ lỗi) — không bao giờ là biến thể nuốt lỗi thành false, để một
 * sự cố được đọc là "không khả dụng" (503) chứ không phải "hợp đồng đã kết thúc" (sẽ thu hồi nhầm các request đang mở).
 */
export const planReviewDeps: PlanReviewDeps = {
  repo: prismaPlanReviewRepository,
  async loadCurrentProgram(clientUserId) {
    // Cùng quy tắc chọn với workoutService.getCurrentProgram, nhưng chỉ lấy các cột đơn thuốc mà snapshot cần.
    return prisma.workoutProgram.findFirst({
      where: { userId: clientUserId, status: "ACTIVE", archivedAt: null },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        name: true,
        goal: true,
        durationWeeks: true,
        daysPerWeek: true,
        version: true,
        sourcePlanId: true,
        aiPlanVersion: true,
        days: {
          orderBy: { dayNumber: "asc" },
          select: {
            dayNumber: true,
            title: true,
            exercises: {
              orderBy: { order: "asc" },
              select: {
                exerciseId: true,
                order: true,
                sets: true,
                reps: true,
                weight: true,
                duration: true,
                restSeconds: true,
                notes: true,
                exercise: { select: { exerciseName: true } },
                setPrescriptions: {
                  orderBy: { setNumber: "asc" },
                  select: {
                    setNumber: true,
                    targetReps: true,
                    targetWeight: true,
                    targetRpe: true,
                    targetRir: true,
                    targetSetType: true,
                    isAmrap: true,
                    restSeconds: true,
                  },
                },
              },
            },
          },
        },
      },
    });
  },
  fetchActiveClientIds: (ptUserId) => fetchActiveClientIdsStrict(ptUserId),
  // Thông báo lưu bền + thời gian thực qua /internal/notifications của user-service (PLAN_REVIEW_REQUESTED / PLAN_REVIEW_DECIDED).
  // Strict (throw khi lỗi => sự kiện outbox còn pending và được thử lại) và idempotent theo dedupeKey của sự kiện.
  notify: (n) => deliverPlanReviewNotification(n),
  now: () => new Date(),
};

// Service đọc `planReviewDeps` lười ở mỗi lần gọi, nên test có thể thay các thành viên của nó sau khi import.
export const planReviewService = createPlanReviewService({
  get repo() {
    return planReviewDeps.repo;
  },
  loadCurrentProgram: (id) => planReviewDeps.loadCurrentProgram(id),
  fetchActiveClientIds: (id) => planReviewDeps.fetchActiveClientIds(id),
  get notify() {
    return planReviewDeps.notify;
  },
  now: () => planReviewDeps.now(),
});
