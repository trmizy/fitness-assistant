import { AppState, type AppStateStatus } from "react-native";
import { io, Socket } from "socket.io-client";

import { chatSocketTarget } from "../config/serverUrl";
import { ensureFreshAccessToken } from "./session";
import { tokenStore } from "./tokenStore";
import { answerTokenRequest } from "./socketTokenAuth";

/**
 * Kết nối Socket.IO tới chat-service. Port từ services/socket.ts của web.
 *
 * Chat-service chạy một server Socket.IO RIÊNG với của gateway và cả hai đều mặc định path "/socket.io",
 * nên đi tới chat QUA gateway thì dùng tiền tố riêng "/chat-socket.io" (gateway rewrite ngược lại); chỉ khi
 * nối thẳng vào chat-service mới giữ "/socket.io" (xem chatSocketTarget trong config/serverUrl.ts).
 *
 * Điểm mới so với web là phần xử lý AppState bên dưới. Tab trình duyệt hiếm khi bị đóng WebSocket khi chạy
 * nền, nhưng Android có thể đóng nó khi app nằm nền một lúc, và timer reconnect của socket.io không đáng tin
 * khi process bị đóng băng. MOBILE_PLATFORM_ADAPTERS.md §8 nêu đây là lỗi RN kinh điển: khi quay lại foreground
 * phải chủ động nối lại chứ không giả định kết nối còn sống. Màn hình nào giữ dữ liệu mà socket cập nhật
 * (tin nhắn, trạng thái cuộc gọi) vẫn phải refetch khi resume, vì nối lại transport không phát lại những gì
 * đã lỡ trong lúc mất kết nối.
 */

let socket: Socket | null = null;

function resolveTarget() {
  // Đọc mỗi lần gọi chứ không đọc một lần lúc load module: địa chỉ server đổi được trong app, và
  // cách của web (tải lại trang) không có ở đây.
  return chatSocketTarget();
}

export function getSocket(): Socket {
  if (!socket) {
    const { url, path } = resolveTarget();
    socket = io(url, {
      path,
      // Refresh trước, để lần nối lại sau một khoảng nghỉ dài không đưa token hết hạn cho
      // chat-service rồi cứ thử lại bằng token đó.
      auth: async (cb) => {
        await ensureFreshAccessToken();
        cb({ token: tokenStore.get() });
      },
      autoConnect: false,
      // Signaling gọi thoại/video vẫn chạy trên chat-service cho tới khi service gọi được chuyển
      // sau socket của gateway.
      transports: ["websocket"],
      reconnectionAttempts: 5,
      timeout: 5000,
    });
    // CALL-01: chat-service xin token mới khi bản nhận lúc handshake đã hết hạn (xem socketTokenAuth.ts).
    socket.on("auth:request_token", (ack: unknown) => {
      void answerTokenRequest(ack, { ensureFresh: ensureFreshAccessToken, readToken: () => tokenStore.get() });
    });
    // Server ngắt socket có token bị từ chối hoặc không gia hạn được (socket.io không tự nối lại sau khi server
    // ngắt): thử nối lại một lần với token vừa refresh. Phiên đã chết thì handshake sẽ bị từ chối lần nữa.
    socket.on("disconnect", (reason: string) => {
      if (reason === "io server disconnect") setTimeout(() => socket?.connect(), 500);
    });
  }
  return socket;
}

export function connectSocket(): Socket {
  const current = getSocket();
  if (!current.connected) {
    current.connect();
  }
  return current;
}

export function disconnectSocket() {
  socket?.disconnect();
  socket = null;
  appStateSubscription?.remove();
  appStateSubscription = null;
}

let appStateSubscription: { remove: () => void } | null = null;

/**
 * Theo dõi việc app quay lại foreground và nối lại socket khi đó. Gọi một lần khi đã có phiên
 * (AppContext làm việc này); trả về hàm dọn dẹp.
 *
 * Chỉ nối lại socket đã được tạo từ trước, tuyệt đối không phải nơi *mở* kết nối, nếu không thì đưa
 * màn đăng nhập xuống nền rồi mở lại cũng tạo kết nối cho người dùng chưa đăng nhập.
 */
export function watchAppStateForSocketRecovery(): () => void {
  appStateSubscription?.remove();

  const handleChange = (state: AppStateStatus) => {
    if (state !== "active") return;
    if (!socket || socket.connected) return;
    socket.connect();
  };

  const subscription = AppState.addEventListener("change", handleChange);
  appStateSubscription = subscription;

  return () => {
    subscription.remove();
    if (appStateSubscription === subscription) appStateSubscription = null;
  };
}
