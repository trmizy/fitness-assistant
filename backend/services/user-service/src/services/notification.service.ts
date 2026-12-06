import axios from "axios";
import { logger } from "@gym-coach/shared";
import {
  NotificationEventType,
  NotificationEntityType,
} from "../generated/prisma";
import { notificationRepository } from "../repositories/notification.repository";
import { pushDeviceRepository } from "../repositories/push-device.repository";
import { pushService } from "./push.service";
import { resolveChatServiceUrl } from "../utils/chat-service-url";

// Được xác định mỗi lần gọi (utils/chat-service-url.ts): null trên Lambda khi CHAT_SERVICE_URL chưa đặt -> không thử đẩy realtime.
// /internal/push-notification của chat-service kiểm theo INTERNAL_API_SECRET || INTERNAL_SERVICE_SECRET (xem app.ts của nó); ở đây dùng cùng thứ tự ưu tiên để dev local (hai biến được cấu hình
// thành HAI giá trị thật khác nhau) và Lambda (chỉ INTERNAL_SERVICE_SECRET được đặt) đều ra giá trị mà phía nhận chấp nhận.
// Lịch sử: trước đây chỉ đọc INTERNAL_API_SECRET, mà Lambda nào ở đây cũng không có, nên mọi lời gọi lặng lẽ gửi chuỗi rỗng và luôn bị chat-service từ chối (bị .catch bên dưới nuốt).
// Một lần sửa sau đảo thứ tự thành INTERNAL_SERVICE_SECRET trước thì làm hỏng dev local (hai giá trị khác nhau, phía nhận chỉ kiểm INTERNAL_API_SECRET): INTERNAL_API_SECRET phải đứng trước vì đó là giá trị mà hai phía thống nhất ở mọi nơi nó được đặt.
const CHAT_INTERNAL_SECRET =
  process.env.INTERNAL_API_SECRET || process.env.INTERNAL_SERVICE_SECRET || "";

function pushToSocket(payload: {
  userId?: string;
  adminBroadcast?: boolean;
  notification: any;
}) {
  if (!CHAT_INTERNAL_SECRET) {
    // Thiếu secret là lỗi cấu hình, không phải "chat-service đang sập": phải còn quan sát được và không bao giờ được gửi với header auth rỗng / undefined (chat-service vẫn sẽ từ chối).
    logger.error(
      "[notification] INTERNAL_SERVICE_SECRET/INTERNAL_API_SECRET not configured - skipping real-time push to chat-service",
    );
    return;
  }
  const chatServiceUrl = resolveChatServiceUrl();
  if (!chatServiceUrl) return;
  axios
    .post(`${chatServiceUrl}/internal/push-notification`, payload, {
      timeout: 3000,
      headers: { "x-internal-secret": CHAT_INTERNAL_SECRET },
    })
    .catch((err) => {
      if (err?.response?.status === 401) {
        // Có cấu hình secret nhưng bị từ chối: giá trị dùng chung giữa service này và chat-service bị lệch. Đây là lỗi thật; phải còn quan sát được, không bao giờ gộp vào trường hợp "không tới được" chung.
        logger.error(
          { status: err.response.status },
          "[notification] chat-service rejected internal auth - INTERNAL_SERVICE_SECRET/INTERNAL_API_SECRET may be out of sync",
        );
        return;
      }
      logger.warn(
        { err: err?.message },
        "Failed to push realtime notification",
      );
    });
}

// Chỉ 5 loại sự kiện mới của luồng tập luyện bị chặn theo tuỳ chọn thông báo; mọi loại CONTRACT_*/SESSION_* có từ trước cố ý KHÔNG nằm trong map này, nên create() với chúng không đổi 100% (không rủi ro hồi quy cho các đường code chưa được đụng tới).
// CONTRACT_PAUSED_PT_SUSPENDED / CONTRACT_RESUMED_PT_REINSTATED (lúc đình chỉ PT bắt đầu / được gỡ) cũng cố ý vắng: chúng là hệ quả trực tiếp của hợp đồng của chính người nhận, như CONTRACT_CANCELLED, nên luôn được lưu và đẩy:
// client không được tắt việc nghe tin hợp đồng đã trả tiền của mình bị tạm dừng.
const PREFERENCE_FIELD_BY_EVENT_TYPE: Partial<Record<NotificationEventType, keyof NotificationPreferenceRow>> = {
  WORKOUT_UPCOMING: "workoutUpcomingEnabled",
  WORKOUT_RESCHEDULED: "workoutRescheduledEnabled",
  WORKOUT_UNFINISHED: "workoutUnfinishedEnabled",
  TRAINING_PLAN_UPDATED: "planUpdatedEnabled",
  PT_FEEDBACK_RECEIVED: "ptFeedbackEnabled",
  // Plan Review: quyết định của PT về kế hoạch của client là phản hồi của PT nên theo cùng tuỳ chọn. PLAN_REVIEW_REQUESTED (thứ PT nhận) cố ý KHÔNG bị chặn: như một yêu cầu hợp đồng, PT không được lỡ việc giao cho mình.
  PLAN_REVIEW_DECIDED: "ptFeedbackEnabled",
};

type NotificationPreferenceRow = {
  workoutUpcomingEnabled: boolean;
  workoutRescheduledEnabled: boolean;
  workoutUnfinishedEnabled: boolean;
  planUpdatedEnabled: boolean;
  ptFeedbackEnabled: boolean;
};

const DEFAULT_PREFERENCES: NotificationPreferenceRow = {
  workoutUpcomingEnabled: true,
  workoutRescheduledEnabled: true,
  workoutUnfinishedEnabled: true,
  planUpdatedEnabled: true,
  ptFeedbackEnabled: true,
};

type NotificationInput = {
  userId: string;
  text: string;
  eventType: string;
  entityType: string;
  entityId: string;
  link?: string;
  /** Khoá idempotency từ producer giao-ít-nhất-một-lần: phát lại cùng khoá là no-op (lưu một lần, đẩy một lần). */
  dedupeKey?: string;
};

/** Bất cứ thứ gì ghi được dòng thông báo: client dùng chung hoặc client của một transaction. */
type NotificationDb = { notification: { create: (args: { data: any }) => Promise<any> } };

/**
 * Lưu dòng thông báo trên `db` và trả nó (null khi người nhận đã tắt loại này). KHÔNG push, KHÔNG socket: bên gọi cần dòng thông báo nguyên tử với một thay đổi trạng thái truyền transaction client của mình vào đây
 * và push bằng {@link publishNotification} sau khi nó commit.
 */
async function storeNotification(db: NotificationDb | null, data: NotificationInput) {
  const preferenceField = PREFERENCE_FIELD_BY_EVENT_TYPE[data.eventType as NotificationEventType];
  if (preferenceField) {
    const pref = await notificationRepository.findPreference(data.userId);
    const enabled = pref ? (pref as any)[preferenceField] : DEFAULT_PREFERENCES[preferenceField];
    if (!enabled) {
      // Tôn trọng việc người dùng tắt rõ ràng không phải thất bại: bên gọi (vd job nhắc) phải coi nó như "đã gửi".
      return null;
    }
  }

  const row = {
    userId: data.userId,
    text: data.text,
    eventType: data.eventType as NotificationEventType,
    entityType: data.entityType as NotificationEntityType,
    entityId: data.entityId,
    link: data.link,
    ...(data.dedupeKey ? { dedupeKey: data.dedupeKey } : {}),
  };
  // Bên gọi coi thông báo là best-effort và nuốt lỗi của nó, nên bảy loại sự kiện mà enum không có từng không được gửi suốt nhiều tháng mà không để lại dấu vết. Bên gọi làm gì với lỗi thì nó cũng được log ở đây trước.
  return (db ? db.notification.create({ data: row }) : notificationRepository.create(row)).catch((error: unknown) => {
    // Phát lại một dedupeKey đã lưu là thành công, không phải thất bại: không lưu thêm gì và (trả null) không đẩy lần hai. Cùng hợp đồng "coi như đã gửi" với người nhận đã tắt.
    if (data.dedupeKey && (error as { code?: string })?.code === "P2002") return null;
    logger.error(
      { eventType: data.eventType, entityType: data.entityType, entityId: data.entityId, message: (error as Error)?.message?.slice(0, 300) },
      "Failed to store notification",
    );
    throw error;
  });
}

/** Đẩy realtime + điện thoại cho một thông báo đã lưu. Không chặn, không bao giờ ném lỗi. */
function publishNotification(notification: unknown): void {
  if (!notification || typeof notification !== "object") return;
  try {
    pushToSocket({ userId: (notification as any).userId, notification });
    // Cũng đẩy tới điện thoại của user (không chặn, không bao giờ ném lỗi).
    void pushService.sendToUser(notification as any);
  } catch (error) {
    logger.warn({ message: (error as Error)?.message }, "Failed to publish stored notification");
  }
}

export const notificationService = {
  async create(data: NotificationInput) {
    const notification = await storeNotification(null, data);
    if (!notification) return null;

    // Đẩy realtime (không chặn)
    publishNotification(notification);

    return notification;
  },

  /**
   * Chỉ báo realtime tới mọi phiên đang mở của admin (không lưu, như khi có đơn PT mới / PT gửi listing). Best-effort và không chặn: không bao giờ ném lỗi.
   */
  broadcastToAdmins(data: { id: string; text: string; eventType: string; entityType: string; entityId: string; link?: string }): void {
    pushToSocket({
      adminBroadcast: true,
      notification: { ...data, unread: true, createdAt: new Date().toISOString() },
    });
  },

  /**
   * Dòng thông báo bên trong transaction của bên gọi: nó commit hoặc rollback cùng thay đổi trạng thái mà nó báo, nên sập không thể làm mất thông báo của một thay đổi đã commit cũng không để lại thông báo cho thay đổi chưa từng xảy ra.
   * Đẩy nó bằng {@link publish} sau khi transaction đã commit.
   */
  async createInTx(tx: NotificationDb, data: NotificationInput) {
    return storeNotification(tx, data);
  },

  /** Đẩy một thông báo đã lưu bởi {@link createInTx}; gọi sau khi transaction đã commit. Không bao giờ ném lỗi. */
  publish(notification: unknown): void {
    publishNotification(notification);
  },

  async getPreferences(userId: string): Promise<NotificationPreferenceRow> {
    const pref = await notificationRepository.findPreference(userId);
    if (!pref) return { ...DEFAULT_PREFERENCES };
    return {
      workoutUpcomingEnabled: pref.workoutUpcomingEnabled,
      workoutRescheduledEnabled: pref.workoutRescheduledEnabled,
      workoutUnfinishedEnabled: pref.workoutUnfinishedEnabled,
      planUpdatedEnabled: pref.planUpdatedEnabled,
      ptFeedbackEnabled: pref.ptFeedbackEnabled,
    };
  },

  async updatePreferences(userId: string, patch: Partial<NotificationPreferenceRow>) {
    await notificationRepository.upsertPreference(userId, patch);
    return this.getPreferences(userId);
  },

  async list(userId: string, page = 1, limit = 20) {
    const skip = (page - 1) * limit;
    const [notifications, unreadCount] = await Promise.all([
      notificationRepository.findByUser(userId, skip, limit),
      notificationRepository.countUnread(userId),
    ]);
    return { notifications, unreadCount };
  },

  async markRead(id: string, userId: string) {
    return notificationRepository.markRead(id, userId);
  },

  async markAllRead(userId: string) {
    return notificationRepository.markAllRead(userId);
  },

  async getUnreadCount(userId: string) {
    return notificationRepository.countUnread(userId);
  },

  // Điện thoại của người gọi đăng ký / huỷ đăng ký nhận push (xem PushDevice).
  async registerDevice(userId: string, token: string, platform: string) {
    await pushDeviceRepository.register(token, userId, platform);
  },

  async unregisterDevice(userId: string, token: string) {
    await pushDeviceRepository.unregister(token, userId);
  },
};
