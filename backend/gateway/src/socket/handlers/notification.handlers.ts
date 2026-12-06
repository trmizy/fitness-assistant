import type { Server, Socket } from "socket.io";

export function registerNotificationHandlers(_io: Server, _socket: Socket) {
  // Thông báo được server phát qua emitToUser(userId, "notification:new", payload).
  // Cố ý không có sự kiện đăng ký từ client: user đã xác thực tự động được đưa vào room user:{userId} của mình lúc kết nối.
}
