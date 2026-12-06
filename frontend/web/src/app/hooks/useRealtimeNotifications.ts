import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { REALTIME_EVENTS } from "../realtime/events";
import type { AppNotification } from "../types";
import { useSocket } from "./useSocket";
import { getSocket as getChatSocket } from "../services/socket";

/**
 * Nhận thông báo realtime và chèn thẳng vào cache ["notifications"] (giữ 10 mục mới nhất) và
 * ["notifications-unread"] (tăng đếm chưa đọc), không refetch. Khoá cache ở đây không gắn userId;
 * dữ liệu của người dùng trước được dọn bởi queryClient.clear() lúc đăng xuất/đổi tài khoản (AppContext).
 */
export function useRealtimeNotifications() {
  const queryClient = useQueryClient();
  const { socket, status } = useSocket();

  useEffect(() => {
    if (!socket) return;

    const handleNewNotification = (notification: AppNotification) => {
      const current = queryClient.getQueryData<{ notifications?: AppNotification[] }>([
        "notifications",
      ]);
      const list = current?.notifications || [];
      if (list.some((item) => item.id === notification.id)) return;

      const isUnread = notification.unread !== false;

      queryClient.setQueryData(["notifications"], (old: any) => {
        const oldList: AppNotification[] = old?.notifications || [];
        return {
          ...(old ?? {}),
          notifications: [notification, ...oldList].slice(0, 10),
          unreadCount: (old?.unreadCount || 0) + (isUnread ? 1 : 0),
        };
      });

      queryClient.setQueryData(["notifications-unread"], (old: any) => {
        if (!isUnread) return old ?? { count: 0 };
        return { ...(old ?? {}), count: (old?.count || 0) + 1 };
      });
    };

    socket.on(REALTIME_EVENTS.notificationNew, handleNewNotification);
    // user-service đẩy `notification:new` qua socket của CHAT-service chứ không phải của gateway
    // (xem chat-service app.ts /internal/push-notification) — chỉ lắng nghe socket gateway thì chuông
    // không bao giờ cập nhật live (phát hiện 7/10). Đây là cùng instance cấp module mà lớp cuộc gọi
    // kết nối; gắn listener không tự mở kết nối. Kiểm tra id ở trên loại bỏ thông báo trùng.
    const chatSocket = getChatSocket();
    chatSocket.on(REALTIME_EVENTS.notificationNew, handleNewNotification);
    return () => {
      socket.off(REALTIME_EVENTS.notificationNew, handleNewNotification);
      chatSocket.off(REALTIME_EVENTS.notificationNew, handleNewNotification);
    };
  }, [queryClient, socket]);

  return { status };
}
