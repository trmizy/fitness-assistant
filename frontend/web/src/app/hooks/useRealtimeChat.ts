import { useCallback, useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  REALTIME_EVENTS,
  type RealtimeChatMessage,
} from "../realtime/events";
import { useApp } from "../context/AppContext";
import { chatService } from "../services/api";
import { useSocket } from "./useSocket";

function normalizeMessage(message: RealtimeChatMessage) {
  return {
    id: message.id,
    authorId: message.authorId || message.senderId,
    content: message.content,
    createdAt: message.createdAt,
    conversationId: message.conversationId,
  };
}

/**
 * Đẩy tin nhắn realtime vào cache React Query của chat. Mọi khoá cache gắn `userScopeId` (id người dùng)
 * để tin của tài khoản trước không lẫn sang tài khoản sau. Phần nhận tin nhờ socket của gateway; phần
 * gửi tin đi qua REST (xem sendMessage).
 */
export function useRealtimeChat(
  activeConversationId?: string | null,
  allConversationIds: string[] = [],
) {
  const queryClient = useQueryClient();
  const { socket, status } = useSocket();
  const { user } = useApp();
  const userScopeId = user?.id ?? "guest";

  useEffect(() => {
    if (!socket) return;

    const handleMessage = (message: RealtimeChatMessage) => {
      const mapped = normalizeMessage(message);

      queryClient.setQueryData(
        ["messages", userScopeId, mapped.conversationId],
        (old: any[] | undefined) => {
          if (!old) return [mapped];
          if (old.some((item) => item.id === mapped.id)) return old;
          return [...old, mapped];
        },
      );

      queryClient.invalidateQueries({
        queryKey: ["conversations", userScopeId],
      });
    };

    const handleConversationUpdated = () => {
      queryClient.invalidateQueries({
        queryKey: ["conversations", userScopeId],
      });
    };

    socket.on(REALTIME_EVENTS.chatMessageNew, handleMessage);
    socket.on(REALTIME_EVENTS.chatMessageNewLegacy, handleMessage);
    socket.on(
      REALTIME_EVENTS.chatConversationUpdatedLegacy,
      handleConversationUpdated,
    );

    return () => {
      socket.off(REALTIME_EVENTS.chatMessageNew, handleMessage);
      socket.off(REALTIME_EVENTS.chatMessageNewLegacy, handleMessage);
      socket.off(
        REALTIME_EVENTS.chatConversationUpdatedLegacy,
        handleConversationUpdated,
      );
    };
  }, [queryClient, socket, userScopeId]);

  // Cuộc hội thoại đang mở, để handler (re)connect đọc mà không phải đăng ký lại.
  const activeConversationRef = useRef<string | null | undefined>(activeConversationId);
  activeConversationRef.current = activeConversationId;
  const conversationIdsKey = JSON.stringify(allConversationIds);

  // Vào mọi phòng hội thoại, và làm LẠI sau mỗi lần reconnect: reconnect là một socket mới tinh phía
  // server chưa ở phòng nào, nên thiếu bước này thì tin gửi sau lúc rớt mạng sẽ không được đẩy tới.
  // Tin gửi trong lúc socket mất cũng chưa từng được đẩy, nên khi đã vào lại các phòng (gateway xác nhận
  // ack, nên không có tin nào lọt giữa chừng) thì thread đang mở và danh sách hội thoại được đọc lại từ server.
  useEffect(() => {
    if (!socket || allConversationIds.length === 0) return;

    let cancelled = false;
    const joinAll = () => {
      const joins = allConversationIds.map(
        (conversationId) =>
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 4000);
            socket.emit(REALTIME_EVENTS.chatJoinConversation, { conversationId }, () => {
              clearTimeout(timer);
              resolve();
            });
          }),
      );
      void Promise.all(joins).then(() => {
        if (cancelled) return;
        const open = activeConversationRef.current;
        if (open) queryClient.invalidateQueries({ queryKey: ["messages", userScopeId, open] });
        queryClient.invalidateQueries({ queryKey: ["conversations", userScopeId] });
      });
    };

    if (socket.connected) joinAll();
    socket.on("connect", joinAll);

    return () => {
      cancelled = true;
      socket.off("connect", joinAll);
      allConversationIds.forEach((conversationId) => {
        socket.emit(REALTIME_EVENTS.chatLeaveConversation, { conversationId });
      });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [socket, conversationIdsKey, queryClient, userScopeId]);

  // Tin được lưu qua REST nên câu trả lời là xác nhận thật: chỉ resolve khi server đã lưu, và REJECT
  // (nơi gọi giữ lại văn bản và cho thử lại) khi chưa lưu. Trước đây socket gánh việc gửi, nhưng
  // `socket.emit` trả về ngay dù socket còn sống hay không, nên chữ gõ trong vài giây trước lúc phát hiện
  // rớt mạng bị xoá và mất mà không báo lỗi. Gateway chuyển tin gửi bằng REST vào phòng hội thoại,
  // nên bên kia vẫn nhận được realtime.
  const sendMessage = useCallback(
    async (conversationId: string, content: string) => {
      const text = content.trim();
      if (!text) return false;
      const saved = await chatService.sendMessage(conversationId, text);
      if (saved?.id) {
        const mapped = normalizeMessage({ ...saved, conversationId: saved.conversationId ?? conversationId });
        queryClient.setQueryData(
          ["messages", userScopeId, conversationId],
          (old: any[] | undefined) => {
            if (!old) return [mapped];
            if (old.some((item) => item.id === mapped.id)) return old;
            return [...old, mapped];
          },
        );
      }
      queryClient.invalidateQueries({ queryKey: ["conversations", userScopeId] });
      return true;
    },
    [queryClient, userScopeId],
  );

  const sendTyping = useCallback(
    (conversationId: string, typing: boolean) => {
      socket?.emit(REALTIME_EVENTS.chatTyping, { conversationId, typing });
    },
    [socket],
  );

  return {
    status,
    sendMessage,
    sendTyping,
  };
}
