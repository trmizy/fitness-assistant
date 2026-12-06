import { io, Socket } from "socket.io-client";
import { chatSocketTarget } from "../config/serverUrl";
import { ensureFreshAccessToken } from "./session";
import { tokenStore } from "./tokenStore";
import { answerTokenRequest } from "./socketTokenAuth";

// Socket của chat-service (chat + tín hiệu cuộc gọi), tách khỏi socket của gateway.
//
// URL rỗng = cùng origin với trang hiện tại; ở dev Vite proxy "/chat-socket.io" (xem
// vite.config.ts) sang "/socket.io" thật của chat-service. Cần path proxy riêng vì
// chat-service chạy một server Socket.IO KHÁC với gateway, và cả hai mặc định dùng
// "/socket.io" nên sẽ đụng nhau trên cùng một origin.
// Đặt VITE_CHAT_WS_URL là URL tuyệt đối để bỏ qua proxy và nối thẳng chat-service (khi đó
// vẫn dùng path "/socket.io" thật của nó).
// Nếu có override runtime đã lưu (màn "Cấu hình máy chủ" trong app) thì chat đi qua proxy
// "/chat-socket.io" của gateway, để tunnel chỉ cần MỘT URL công khai — xem config/serverUrl.ts.
//
// Tính lazy trong getSocket() (không tính lúc load module) để lấy được /runtime-config.json
// mà serverUrl.ts fetch về, thay vì chốt cứng giá trị lúc build ngay khi module được import lần đầu.
let socket: Socket | null = null;

export function getSocket(): Socket {
  if (!socket) {
    const { url: CHAT_WS_URL, path: CHAT_WS_PATH } = chatSocketTarget();
    socket = io(CHAT_WS_URL, {
      path: CHAT_WS_PATH,
      // Giống socket của gateway: refresh trước, để reconnect sau một khoảng nghỉ dài không đưa
      // chat-service token hết hạn rồi cứ thử lại mãi với token đó.
      auth: async (cb) => {
        // Refresh lỗi vẫn phải trả lời handshake (với token đang có): callback không bao giờ được gọi
        // sẽ để socket "connecting" mãi và không có lần thử lại nào sau đó.
        try {
          await ensureFreshAccessToken();
        } catch {
          /* dùng token đang lưu; server sẽ quyết định */
        }
        // Vòng 4 / Phase D3 — tokenStore vừa được làm mới sau await ở trên.
        cb({ token: tokenStore.get() });
      },
      autoConnect: false,
      // Tín hiệu gọi thoại/video vẫn chạy trên chat-service cho tới khi call service được
      // chuyển ra sau socket của gateway.
      transports: ["websocket"],
      // Không bao giờ bỏ cuộc: sau 5 lần thất bại socket từng chết cho tới khi reload trang, mà socket
      // gọi chết nghĩa là "B gọi A nhưng A không đổ chuông" (ND-08). Back-off mặc định tối đa 5 giây.
      reconnectionAttempts: Infinity,
      timeout: 5000,
    });
    // CALL-01: chat-service xin token còn sống khi bản nó giữ từ lúc handshake đã hết hạn (xem socketTokenAuth.ts).
    socket.on("auth:request_token", (ack: unknown) => {
      void answerTokenRequest(ack, { ensureFresh: ensureFreshAccessToken, readToken: () => tokenStore.get() });
    });
    // Server ngắt socket có token bị từ chối hoặc không gia hạn được (socket.io không tự reconnect sau khi server
    // chủ động ngắt): thử nối lại một lần với token vừa refresh. Phiên đã chết thì handshake lại bị từ chối.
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
}
