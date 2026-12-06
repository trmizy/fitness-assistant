/**
 * Gọi fitness-service: kiểm tra người dùng đã thật sự hoàn thành training cycle xây trên một plan hay chưa (điều kiện để được để lại review marketplace),
 * kiểm tra listing có map được vào catalog bài tập, và commit plan cá nhân hoá. Cùng mẫu internalHeaders(userId) của worker-user-context.ts
 * (x-internal-token + x-user-id).
 */
import { logger } from "@gym-coach/shared";
import { requestService } from "./service-lambda.client";

function internalHeaders(userId: string) {
  return {
    "x-internal-token": process.env.INTERNAL_SERVICE_SECRET || "",
    "x-user-id": userId,
  };
}

export async function hasCompletedCycleForPlan(
  userId: string,
  sourcePlanId: string,
): Promise<boolean> {
  try {
    const res = await requestService({
      service: "fitness",
      method: "GET",
      path: "/internal/training-cycles/completed",
      headers: internalHeaders(userId),
      params: { sourcePlanId },
      timeoutMs: 5000,
    });
    return !!res.data?.data?.completed;
  } catch (error) {
    logger.warn(
      { err: (error as Error).message, userId, sourcePlanId },
      "[marketplace] cycle-completion check failed",
    );
    return false;
  }
}

/**
 * Kiểm hàng loạt xem bài tập của từng listing có resolve được với catalog bài tập thật của fitness-service không; browse() của marketplace.service.ts dùng
 * để lọc listing có nội dung không áp dụng được (thường là dữ liệu fixture E2E còn sót: "Fixture Exercise 1"... tìm thấy khi test luồng marketplace trực tiếp).
 * Một lời gọi mạng cho mỗi request browse() bất kể kích cỡ pool, không phải mỗi listing một lời gọi.
 *
 * Fail OPEN (trả mọi listingId là map được) khi lỗi mạng/service: đây là bộ lọc chất lượng UX, không phải ranh giới bảo mật, và ẩn cả marketplace vì
 * fitness-service trục trặc còn tệ hơn việc thỉnh thoảng cho lọt một listing không map được (importAiPlanToSchedule vẫn từ chối an toàn lúc apply).
 */
export async function validateMarketplaceSchedulesMappable(
  schedules: Array<{ listingId: string; weeklySchedule: unknown }>,
): Promise<Set<string>> {
  if (schedules.length === 0) return new Set();
  try {
    const res = await requestService({
      service: "fitness",
      method: "POST",
      path: "/internal/exercises/validate-marketplace-schedules",
      body: { schedules },
      headers: {
        "x-internal-token": process.env.INTERNAL_SERVICE_SECRET || "",
        "x-user-id": "system-marketplace-browse",
      },
      timeoutMs: 10000,
    });
    const results = res.data?.data?.results as
      | Array<{ listingId: string; mappable: boolean }>
      | undefined;
    if (!Array.isArray(results)) return new Set(schedules.map((s) => s.listingId));
    return new Set(results.filter((r) => r.mappable).map((r) => r.listingId));
  } catch (error) {
    logger.warn(
      { err: (error as Error).message, count: schedules.length },
      "[marketplace] exercise-mappability check failed — failing open (not filtering)",
    );
    return new Set(schedules.map((s) => s.listingId));
  }
}

export interface CommittedProgramResult {
  createdProgramId: string;
  createdScheduleCount: number;
}

/**
 * Gọi khi đơn Personalized PT Service được ACCEPTED: commit draft PT đã giao (đã đúng dạng createManualProgramSchema) vào WorkoutProgram + WorkoutSchedule thật
 * của NGƯỜI MUA, qua đúng đường workoutService.createManualProgram mà createAndAssignPlan của coach.service.ts đã dùng cho PT coaching theo Contract.
 * Ném lỗi khi thất bại: khác các kiểm tra chỉ đọc ở trên, một lần commit lỗi phải hiện thành lỗi thật cho người gọi (đơn không thể lặng lẽ ở trạng thái
 * ACCEPTED mà không có gì thực sự được gán).
 */
export async function commitPersonalizedPlan(
  buyerUserId: string,
  draftContent: unknown,
): Promise<CommittedProgramResult> {
  const res = await requestService({
    service: "fitness",
    method: "POST",
    path: "/internal/workouts/manual-program",
    body: draftContent,
    headers: internalHeaders(buyerUserId),
    timeoutMs: 15000,
  });
  const data = res.data?.data;
  return { createdProgramId: data.createdProgramId, createdScheduleCount: data.createdScheduleCount };
}
