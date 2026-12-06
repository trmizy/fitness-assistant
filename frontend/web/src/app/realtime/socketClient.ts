import { io, Socket } from "socket.io-client";
import { gatewaySocketUrl } from "../config/serverUrl";
import { ensureFreshAccessToken } from "../services/session";
import { tokenStore } from "../services/tokenStore";

// Chuỗi rỗng báo socket.io-client nối tới origin của trang HIỆN TẠI (hành vi URL mặc định đã
// được tài liệu hoá) ở path mặc định "/socket.io" — dev thì Vite proxy (xem vite.config.ts)
// sang server Socket.IO của gateway. KHÔNG được dùng lại mặc định "/api" của API_URL: truyền
// một path trần như "/api" làm URL server cho socket.io-client không giống nối cùng origin
// và không phải đầu vào được hỗ trợ.
// Đặt VITE_SOCKET_URL là URL tuyệt đối để bỏ qua proxy hoàn toàn. Override runtime đã lưu
// (màn "Cấu hình máy chủ" trong app) được ưu tiên hơn cả hai — xem config/serverUrl.ts.
// Đây là socket của gateway; chat/cuộc gọi dùng socket riêng của chat-service ở services/socket.ts.
const SOCKET_URL = gatewaySocketUrl();

let socket: Socket | null = null;

// Vòng 4 / Phase D3 — trước đây là một lần đọc Preferences riêng; tokenStore chắc chắn mới
// ngay sau khi await ensureFreshAccessToken() ở từng nơi gọi bên dưới.
function readAccessToken(): string | null {
  const token = tokenStore.get();
  return token && token !== "null" && token !== "undefined" ? token : null;
}

export function getSocket(): Socket {
  if (!socket) {
    socket = io(SOCKET_URL, {
      // Refresh TRƯỚC khi đưa token. socket.io gọi hàm này ở mọi lần connect và reconnect, nên nếu
      // thiếu thì app quay lại sau một thời gian dài chạy nền sẽ đưa server token đã chết, bị
      // từ chối, rồi thử lại với đúng token chết đó cho tới khi bỏ cuộc — realtime âm thầm tắt
      // dù phiên vẫn tốt.
      auth: async (cb) => {
        await ensureFreshAccessToken();
        cb({ token: readAccessToken() });
      },
      autoConnect: false,
      reconnection: true,
      reconnectionAttempts: 8,
      reconnectionDelay: 800,
      reconnectionDelayMax: 5000,
      timeout: 8000,
      transports: ["websocket", "polling"],
    });

    // Bị từ chối xác thực giữa phiên: refresh một lần rồi cho socket.io nối lại bằng token mới.
    // Có cờ `recovering` chặn để phiên đã thật sự chết không thể quay vòng ở đây.
    let recovering = false;
    socket.on("connect_error", async (err: Error) => {
      if (recovering) return;
      if (!/auth|token|unauthor/i.test(err?.message ?? "")) return;
      recovering = true;
      try {
        if (await ensureFreshAccessToken()) socket?.connect();
      } finally {
        recovering = false;
      }
    });
  }

  return socket;
}

export function connectSocket(): Socket {
  const current = getSocket();
  if (!current.connected && !current.active) {
    current.connect();
  }
  return current;
}

export function disconnectSocket() {
  socket?.disconnect();
}

export function resetSocket() {
  socket?.disconnect();
  socket = null;
}

export function getSocketUrl(): string {
  return SOCKET_URL;
}
