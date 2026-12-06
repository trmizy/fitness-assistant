import { ROLE_HOME } from "../../config/landing";
import type { UserRole } from "../../context/AppContext";
import { notificationRoute } from "../notifications/notifications";

/**
 * Phase 14.2: nửa thuần (không phụ thuộc native) của việc xử lý khi người dùng bấm vào push.
 *
 * Server (user-service push.service.ts) đặt gợi ý điều hướng trong khối `data` của FCM dưới dạng chuỗi:
 * id thông báo, user mà thông báo viết cho, và cùng `link` / `entityType` mà danh sách trong app đã dùng để điều hướng.
 */
export type PushData = {
  notificationId: string | null;
  userId: string | null;
  link: string | null;
  entityType: string | null;
  /** Id của thực thể đó (hợp đồng / buổi tập mà thông báo nói tới); bấm vào sẽ mở đúng nó. */
  entityId: string | null;
  /** Chuyện gì đã xảy ra ("CONTRACT_REQUESTED", …); cho biết push làm những danh sách nào đã cũ. */
  eventType: string | null;
  /** E2/E3: tín hiệu realtime của chat-service (không có dòng trong bảng notifications): "CALL" | "CHAT", còn lại null. */
  kind: "CALL" | "CHAT" | null;
  callSessionId: string | null;
};

const str = (value: unknown) => (typeof value === "string" && value.length > 0 ? value : null);

export function readPushData(raw: unknown): PushData {
  const data = (raw ?? {}) as Record<string, unknown>;
  return {
    notificationId: str(data.notificationId),
    userId: str(data.userId),
    link: str(data.link),
    entityType: str(data.entityType),
    entityId: str(data.entityId),
    eventType: str(data.eventType),
    kind: data.kind === "CALL" || data.kind === "CHAT" ? data.kind : null,
    callSessionId: str(data.callSessionId),
  };
}

const CONVERSATION_LINK = /^\/client\/messages\/[A-Za-z0-9_-]+$/;

/**
 * Push của cuộc gọi hoặc chat nói về hội thoại, mà app đã hiển thị trực tiếp khi đang mở (overlay đổ chuông,
 * danh sách tin nhắn), nên khi đó không hiện thêm banner. Ở nền, hệ thống tự vẽ chúng; handler này chỉ chạy ở foreground.
 */
export function showsWhileOpen(data: PushData): boolean {
  return data.kind === null;
}

/**
 * Push chỉ được xử lý cho đúng tài khoản mà nó viết cho. Dòng token chuyển sang người đăng nhập kế tiếp, nhưng
 * một thông báo đang trên đường tới, hoặc còn nằm trên thanh trạng thái, có thể thuộc tài khoản trước: nó không
 * được hiện lên hay mở gì cho tài khoản mới (chống rò thông báo khi đổi tài khoản).
 */
export function isForCurrentUser(data: PushData, currentUserId: string | null | undefined): boolean {
  return !!data.userId && !!currentUserId && data.userId === currentUserId;
}

/**
 * Bấm vào push thì đi đâu. Client (hoặc PT với link phía client, vì PT cũng là client) tới nơi danh sách trong app
 * sẽ đưa họ tới, không thì tới chính danh sách; các workspace khác tới trang chủ của mình, vì hiện chỉ danh sách
 * của client có route cho từng thông báo. Route vẫn đi qua guard RequireRole của workspace như mọi điều hướng khác.
 */
export function pushTapRoute(
  data: PushData,
  currentUserId: string | null | undefined,
  role: UserRole | null | undefined,
): string | null {
  if (!role || !isForCurrentUser(data, currentUserId)) return null;
  // Listing Management (M1): quyết định về tin đăng của PT mở màn "Tin đăng" của PT đó. Chỉ PT mới có màn này;
  // vai trò khác rơi xuống trang chủ của mình như mọi link riêng của workspace khác.
  if (!data.kind && role === "pt") {
    const own = notificationRoute({ link: data.link, entityType: data.entityType, entityId: data.entityId });
    if (own?.startsWith("/pt/")) return own;
  }
  // Listing Management (M2): tương tự với chủ gym, quyết định về tin đăng mở "Tin đăng & tiện ích" của chi nhánh đó.
  if (!data.kind && role === "gym_owner") {
    const own = notificationRoute({ link: data.link, entityType: data.entityType, entityId: data.entityId });
    if (own?.startsWith("/gym-owner/")) return own;
  }
  // E2/E3: đi thẳng tới hội thoại (PT cũng chat từ màn phía client). Cuộc gọi đến không cần route riêng;
  // overlay đổ chuông phủ lên màn nào được mở ở đây (call:sync).
  if (data.kind) {
    if ((role === "client" || role === "pt") && data.link && CONVERSATION_LINK.test(data.link)) return data.link;
    return ROLE_HOME[role];
  }
  const clientSide = role === "client" || (role === "pt" && (data.link ?? "").startsWith("/client"));
  if (clientSide) {
    const route = notificationRoute({ link: data.link, entityType: data.entityType, entityId: data.entityId });
    // Đích /pt/... dành cho workspace PT (đã xử lý ở trên); client thường không có màn đó.
    return route && !route.startsWith("/pt/") && !route.startsWith("/gym-owner/") ? route : "/client/notifications";
  }
  return ROLE_HOME[role];
}

/** Phần của thông báo đang hiển thị mà việc dọn thông báo cuộc gọi cần (tập con của NotificationContent của expo). */
export type PresentedNotice = { identifier: string; body?: string | null; data?: unknown };

const MISSED_NOTICE = /nhỡ/i;

/**
 * NE-08: những thông báo "Đang gọi…" nào trên thanh trạng thái đã cũ.
 *
 * Có `endedCallSessionId` thì chỉ thông báo của cuộc gọi đó bị xoá (đã nhận, từ chối, huỷ hoặc kết thúc).
 * Không có thì mọi thông báo cuộc gọi trừ cuộc đang diễn ra (`activeCallSessionId`) bị xoá; dùng khi app lên
 * foreground, vì cuộc gọi kết thúc lúc app đóng không bao giờ tới app dưới dạng sự kiện socket. Thông báo
 * "Cuộc gọi … nhỡ" dùng chung tag với thông báo đổ chuông và là bản ghi người dùng muốn giữ, nên không bao giờ
 * nằm trong kết quả.
 */
export function staleCallNoticeIds(
  shown: PresentedNotice[],
  opts: { endedCallSessionId?: string | null; activeCallSessionId?: string | null },
): string[] {
  const ids: string[] = [];
  for (const n of shown) {
    const data = readPushData(n.data);
    if (data.kind !== "CALL" || !data.callSessionId) continue;
    if (n.body && MISSED_NOTICE.test(n.body)) continue;
    if (opts.endedCallSessionId) {
      if (data.callSessionId === opts.endedCallSessionId) ids.push(n.identifier);
    } else if (data.callSessionId !== opts.activeCallSessionId) {
      ids.push(n.identifier);
    }
  }
  return ids;
}
