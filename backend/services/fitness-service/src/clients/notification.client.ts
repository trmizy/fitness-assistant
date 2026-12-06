/**
 * Đẩy thông báo thời gian thực, dùng lại đúng chuỗi cross-service mà notification.service.ts của
 * user-service đã dùng (fitness-service không có kết nối socket hướng người dùng riêng): một
 * HTTP POST thường tới endpoint nội bộ của chat-service, nơi phát một sự kiện socket.io tới phòng
 * của người dùng. Không có hạ tầng mới (không queue/bus) — khớp "không thêm Kafka hoặc dịch vụ
 * hạ tầng lớn cho chức năng này" của spec.
 *
 * `pushCycleAssessmentNotification` bên dưới chỉ là thời gian thực (khoảng trống mà doc này
 * từng mô tả): được gửi nếu người dùng đang kết nối, không lấy lại được sau. Roadmap P4.1
 * "Notifications/reminders" (§27) đóng khoảng trống đó cho 5 loại sự kiện mới của nó qua
 * `createPersistentNotification` — một lần GHI cross-service thật vào bảng `Notification` của
 * chính user-service (qua endpoint nội bộ `/internal/notifications` mới), vốn vẫn làm cùng
 * lần đẩy thời gian thực VÀ lưu một dòng thật, liệt kê được.
 * `pushCycleAssessmentNotification` cố ý để nguyên (ngoài phạm vi lượt này — không phải một
 * trong 6 loại thông báo của §27).
 */
import axios from "axios";
import { logger } from "@gym-coach/shared";
import { invokeHttpLambda } from "./lambda-http.client";

const USER_SERVICE_URL =
  process.env.USER_SERVICE_URL ||
  (process.env.NODE_ENV === "production" ? "http://user-service:3004" : "http://localhost:3004");
const CHAT_SERVICE_URL = process.env.CHAT_SERVICE_URL || "http://chat-service:3005";
// /internal/push-notification của chat-service kiểm theo
// INTERNAL_API_SECRET || INTERNAL_SERVICE_SECRET (xem app.ts của nó) - phản chiếu cùng
// thứ tự ưu tiên ở đây để dev cục bộ (nơi hai giá trị được cấu hình thành HAI giá trị thật
// KHÁC nhau) và Lambda (nơi chỉ có INTERNAL_SERVICE_SECRET được đặt) đều rơi vào một giá trị mà
// phía nhận thật sự chấp nhận.
// BUG FIX (tìm ra Phase 13C-A, sửa Phase 14A/14B): trước đây chỉ đọc INTERNAL_API_SECRET, thứ
// chưa Lambda nào ở đây từng được cấu hình - mọi lời gọi đều lặng lẽ gửi chuỗi rỗng làm header
// auth, luôn bị chat-service từ chối, luôn bị catch bên dưới nuốt.
// Một lượt trước từng đảo thành INTERNAL_SERVICE_SECRET trước, điều mà các caller anh em của
// user-service chứng minh trực tiếp (2026-10-08) làm hỏng dev cục bộ, nơi hai giá trị được cấu
// hình khác nhau và phía nhận của chat-service chỉ từng kiểm INTERNAL_API_SECRET -
// được căn lại ở đây khớp thứ tự đã chứng minh là đúng đó.
const CHAT_INTERNAL_SECRET =
  process.env.INTERNAL_API_SECRET || process.env.INTERNAL_SERVICE_SECRET || "";

export async function pushCycleAssessmentNotification(
  userId: string,
  cycleId: string,
  decision: string,
): Promise<void> {
  if (!CHAT_INTERNAL_SECRET) {
    // Thiếu secret là một lỗi cấu hình, không phải "chat-service sập" -
    // phải còn quan sát được và không bao giờ được gửi như một header auth rỗng/undefined
    // (chat-service dù sao cũng từ chối).
    logger.error(
      "[training-cycle] INTERNAL_SERVICE_SECRET/INTERNAL_API_SECRET not configured - skipping assessment-ready push to chat-service",
    );
    return;
  }
  try {
    await axios.post(
      `${CHAT_SERVICE_URL}/internal/push-notification`,
      {
        userId,
        notification: {
          eventType: "CYCLE_ASSESSMENT_READY",
          entityType: "TRAINING_CYCLE",
          entityId: cycleId,
          text: `Chu kỳ tập luyện của bạn đã được đánh giá: ${decision}`,
          // Sửa tiện tay (phát hiện khi thêm CYCLE_REASSESSMENT_READY bên dưới):
          // "/training-cycles/:id" chưa từng là route frontend thật (frontend/web không có
          // đường dẫn đó — UI review assessment của cycle nằm ở /client/workout), nên click-through
          // của lần đẩy thời gian thực này bị chết âm thầm từ khi được viết.
          link: `/client/workout`,
          createdAt: new Date().toISOString(),
        },
      },
      {
        headers: { "x-internal-secret": CHAT_INTERNAL_SECRET },
        timeout: 3000,
      },
    );
  } catch (error) {
    const err = error as { message?: string; response?: { status?: number } };
    if (err?.response?.status === 401) {
      // Secret đã cấu hình nhưng bị từ chối - giá trị dùng chung đã lệch giữa service
      // này và chat-service. Một lỗi thật; phải còn quan sát được, không bao giờ bị gộp vào
      // trường hợp "không tới được" chung.
      logger.error(
        { status: err.response.status, userId, cycleId },
        "[training-cycle] chat-service rejected internal auth - INTERNAL_SERVICE_SECRET/INTERNAL_API_SECRET may be out of sync",
      );
      return;
    }
    // Best-effort — một thông báo thời gian thực bị lỡ không bao giờ được làm lỗi chính
    // request evaluate (assessment đã được lưu).
    logger.warn(
      { err: err?.message, userId, cycleId },
      "[training-cycle] assessment-ready notification push failed",
    );
  }
}

export type WorkoutNotificationEventType =
  | "WORKOUT_UPCOMING"
  | "WORKOUT_RESCHEDULED"
  | "WORKOUT_UNFINISHED"
  | "TRAINING_PLAN_UPDATED"
  | "NUTRITION_PLAN_READY"
  | "CYCLE_REASSESSMENT_READY";

/**
 * Roadmap P4.1 "Notifications/reminders" (§27) — lưu một thông báo thật, liệt kê được
 * (qua `notificationService.create` của chính user-service, vốn vẫn làm lần đẩy thời gian
 * thực VÀ tôn trọng các công tắc tùy chọn của chính người nhận — không bao giờ nhân đôi ở
 * đây). Best-effort: một lời nhắc bị lỡ không bao giờ được làm lỗi request/job đã kích hoạt
 * nó (thay đổi trạng thái bên dưới — dời lịch, gán plan — đã thật và đã lưu bất kể thông
 * báo có thành công không).
 */
export async function createPersistentNotification(params: {
  userId: string;
  text: string;
  eventType: WorkoutNotificationEventType;
  entityId: string;
  link?: string;
}): Promise<void> {
  const payload = {
    userId: params.userId,
    text: params.text,
    eventType: params.eventType,
    entityType:
      params.eventType === "TRAINING_PLAN_UPDATED"
        ? "TRAINING_PROGRAM"
        : params.eventType === "NUTRITION_PLAN_READY"
          ? "NUTRITION_PROGRAM"
          : params.eventType === "CYCLE_REASSESSMENT_READY"
            ? "TRAINING_CYCLE"
            : "WORKOUT_SCHEDULE",
    entityId: params.entityId,
    link: params.link,
  };

  try {
    if (process.env.USER_LAMBDA_NAME) {
      const response = await invokeHttpLambda({
        functionName: process.env.USER_LAMBDA_NAME,
        method: "POST",
        path: "/internal/notifications",
        headers: { "x-service-secret": process.env.INTERNAL_SERVICE_SECRET || "" },
        body: payload,
      });

      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw new Error(`User notification Lambda returned HTTP ${response.statusCode}`);
      }

      return;
    }

    await axios.post(
      `${USER_SERVICE_URL}/internal/notifications`,
      payload,
      {
        headers: { "x-service-secret": process.env.INTERNAL_SERVICE_SECRET || "" },
        timeout: 3000,
      },
    );
  } catch (error) {
    logger.warn(
      { err: (error as Error).message, userId: params.userId, eventType: params.eventType },
      "[notification] persistent notification create failed",
    );
  }
}

/**
 * Giao bền vững STRICT cho các producer at-least-once (outbox của Plan Review). Khác createPersistentNotification
 * ở trên, nó THROW với mọi lỗi, để caller để sự kiện chưa giao và thử lại; `dedupeKey` làm việc thử lại (hoặc một crash giữa
 * "đã giao" và "đã đánh dấu đã giao") vô hại — user-service lưu một dòng cho mỗi key và trả thành công cho một lần phát lại.
 */
export async function deliverPlanReviewNotification(params: {
  userId: string;
  text: string;
  kind: "REQUESTED" | "DECIDED";
  requestId: string;
  dedupeKey: string;
  link: string;
}): Promise<void> {
  const payload = {
    userId: params.userId,
    text: params.text,
    eventType: params.kind === "REQUESTED" ? "PLAN_REVIEW_REQUESTED" : "PLAN_REVIEW_DECIDED",
    entityType: "PLAN_REVIEW",
    entityId: params.requestId,
    link: params.link,
    dedupeKey: params.dedupeKey,
  };
  if (!process.env.INTERNAL_SERVICE_SECRET) {
    throw new Error("INTERNAL_SERVICE_SECRET is not configured — plan-review notification not delivered");
  }
  if (process.env.USER_LAMBDA_NAME) {
    const response = await invokeHttpLambda({
      functionName: process.env.USER_LAMBDA_NAME,
      method: "POST",
      path: "/internal/notifications",
      headers: { "x-service-secret": process.env.INTERNAL_SERVICE_SECRET },
      body: payload,
    });
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw new Error(`User notification Lambda returned HTTP ${response.statusCode}`);
    }
    return;
  }
  await axios.post(`${USER_SERVICE_URL}/internal/notifications`, payload, {
    headers: { "x-service-secret": process.env.INTERNAL_SERVICE_SECRET },
    timeout: 5000,
  });
}
