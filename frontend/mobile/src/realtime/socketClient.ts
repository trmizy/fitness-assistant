import { io, Socket } from "socket.io-client";

import { gatewaySocketUrl, onServerUrlChange } from "../config/serverUrl";
import { ensureFreshAccessToken } from "../services/session";
import { tokenStore } from "../services/tokenStore";
import { isAccessTokenExpiringSoon } from "../services/token";

/**
 * Kết nối Socket.IO realtime của GATEWAY: thông báo, đẩy trạng thái hợp đồng/buổi tập.
 * Port từ `realtime/socketClient.ts` của web. Đừng nhầm với `services/socket.ts`, là kết nối riêng
 * của chat-service (tin nhắn, signaling cuộc gọi).
 *
 * Hai điểm cố ý khác web:
 *
 * 1. URL server được chốt lúc tạo socket chứ không phải một lần lúc load module. Web đóng băng được vì đổi
 *    server bên đó nghĩa là reload trang; trên mobile địa chỉ đổi ngay trong app ("Cấu hình máy chủ") khi
 *    process vẫn chạy, nên hằng số lúc load module sẽ cứ nói chuyện với server cũ tới khi app bị tắt.
 * 2. Đổi địa chỉ đó sẽ bỏ socket hiện tại, nên lần `connectSocket()` kế tiếp tạo socket mới tới server mới.
 */

let socket: Socket | null = null;
// Access token mà kết nối HIỆN TẠI đã dùng để mở. Gateway giữ token handshake này suốt đời socket và dùng nó
// để gọi chat-service ở mỗi lần join/send, nên khi nó hết hạn (15 phút) các lệnh đó bị từ chối dù bản thân
// socket vẫn đang kết nối.
let handshakeToken: string | null = null;

function readAccessToken(): string | null {
  const token = tokenStore.get();
  return token && token !== "null" && token !== "undefined" ? token : null;
}

export function getSocket(): Socket {
  if (!socket) {
    socket = io(gatewaySocketUrl(), {
      // Refresh TRƯỚC khi đưa token. socket.io gọi hàm này ở mỗi lần connect và reconnect, nên thiếu bước này
      // thì app resume sau thời gian dài ở nền sẽ đưa server một token chết, bị từ chối, rồi thử lại với
      // chính token chết đó cho tới khi bỏ cuộc.
      auth: async (cb) => {
        await ensureFreshAccessToken();
        handshakeToken = readAccessToken();
        cb({ token: handshakeToken });
      },
      autoConnect: false,
      reconnection: true,
      reconnectionAttempts: 8,
      reconnectionDelay: 800,
      reconnectionDelayMax: 5000,
      timeout: 8000,
      transports: ["websocket", "polling"],
    });

    // Bị từ chối auth giữa phiên: refresh một lần rồi nối lại với token mới. Có cờ `recovering`
    // để phiên đã chết thật không bị lặp vô hạn ở đây.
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

/**
 * Bảo đảm gateway đang giữ token còn sống cho kết nối này trước khi join/gửi tin chat.
 * Nếu token handshake đã hoặc sắp hết hạn thì nối lại: callback `auth` refresh phiên và đưa gateway token mới.
 * Resolve true khi đã kết nối với token mới. Đây là cách xử lý phía mobile cho MOBILE_BACKEND_GAPS GAP-14,
 * vì gateway không bao giờ đọc lại token.
 */
export async function ensureFreshSocket(timeoutMs = 8000): Promise<boolean> {
  const current = getSocket();
  if (current.connected && !isAccessTokenExpiringSoon(handshakeToken, 60)) return true;
  return new Promise<boolean>((resolve) => {
    const done = (ok: boolean) => {
      clearTimeout(timer);
      current.off("connect", onConnect);
      resolve(ok);
    };
    const onConnect = () => done(true);
    const timer = setTimeout(() => done(false), timeoutMs);
    current.on("connect", onConnect);
    if (current.connected) current.disconnect();
    current.connect();
  });
}

export function isSocketTokenStale(): boolean {
  return isAccessTokenExpiringSoon(handshakeToken, 60);
}

export function disconnectSocket() {
  socket?.disconnect();
}

export function resetSocket() {
  socket?.disconnect();
  socket = null;
}

export function getSocketUrl(): string {
  return gatewaySocketUrl();
}

onServerUrlChange(() => resetSocket());
