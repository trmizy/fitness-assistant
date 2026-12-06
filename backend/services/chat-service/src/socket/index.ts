import http from "http";
import { Server, Socket } from "socket.io";
import { logger, websocketConnectionsActive } from "@gym-coach/shared";
import { registerChatHandlers } from "./chat.handler";
import { registerCallHandlers, graceTimers } from "./call.handler";
import { callService } from "../services/call.service";
import { verifyToken } from "../clients/auth-service.client";
import { SocketAuth, registerAuthRefreshHandler } from "./socket-auth";

// Socket.IO của chat-service (chat + cuộc gọi). Xác thực token lúc handshake, quản lý online/offline và thời gian chờ nối lại khi đang gọi.
// Theo dõi user đang online: userId -> tập socket id (một user có thể mở nhiều tab)
export const onlineUsers = new Map<string, Set<string>>();

let _io: Server | null = null;
export function getIo(): Server | null {
  return _io;
}

/**
 * Ngắt mọi socket đang mở của một user (mọi tab/thiết bị), dùng khi tài khoản bị khoá. Trả về cho biết có
 * socket server để gọi hay không.
 */
export function disconnectUserSockets(server: Pick<Server, "in"> | null, userId: string): boolean {
  if (!server) return false;
  server.in(`user:${userId}`).disconnectSockets(true);
  return true;
}

export function initSocket(httpServer: http.Server) {
  const io = new Server(httpServer, {
    cors: {
      origin: process.env.CORS_ORIGIN || "http://localhost:5173",
      credentials: true,
    },
  });
  _io = io;

  // Xác thực JWT lúc handshake: token lấy từ handshake.auth.token và được auth-service xác thực.
  // Chỉ xác thực tại đây; việc làm mới token về sau do SocketAuth lo.
  io.use(async (socket: Socket, next) => {
    try {
      const token = socket.handshake.auth?.token as string | undefined;
      if (!token) {
        return next(new Error("Authentication required"));
      }

      const data = await verifyToken(token);
      // Fail closed: auth-service trả 2xx mà không có user thì không tính là kết nối đã xác thực.
      if (!data?.user?.id) return next(new Error("Invalid token"));

      (socket as any).user = data.user;
      (socket as any).handshakeToken = token;
      next();
    } catch {
      next(new Error("Invalid token"));
    }
  });

  io.on("connection", (socket: Socket) => {
    const user = (socket as any).user as {
      id: string;
      email: string;
      role?: string;
    };
    logger.info({ userId: user.id, socketId: socket.id }, "Socket connected");

    // Ghi số liệu số kết nối đang mở
    websocketConnectionsActive.inc();

    // Ghi nhận trạng thái online
    if (!onlineUsers.has(user.id)) onlineUsers.set(user.id, new Set());
    onlineUsers.get(user.id)!.add(socket.id);

    // Tự vào room cá nhân để nhận thông báo của mọi cuộc trò chuyện
    socket.join(`user:${user.id}`);

    // Admin vào room broadcast để nhận thông báo admin theo thời gian thực
    if (String(user.role).toUpperCase() === "ADMIN") {
      socket.join("admin:notifications");
    }

    socket.broadcast.emit("user:online", { userId: user.id });

    // Access token được làm mới trong suốt đời socket (client đẩy auth:refresh / server kéo auth:request_token),
    // mỗi lần đều được auth-service xác thực lại; token bị từ chối hoặc phiên bị thay thế thì socket bị ngắt.
    const socketAuth = new SocketAuth(socket, user.id, (socket as any).handshakeToken as string);
    registerAuthRefreshHandler(socket, socketAuth);

    // Đăng ký các handler sự kiện, truyền io để handler emit tới room
    registerChatHandlers(io, socket, user);
    registerCallHandlers(io, socket, user, socketAuth);

    // Nếu user nối lại trong thời gian chờ (grace period) của cuộc gọi thì huỷ timer đó
    const existingGrace = graceTimers.get(user.id);
    if (existingGrace) {
      clearTimeout(existingGrace.timeout);
      graceTimers.delete(user.id);
      // Phía kia đã được báo peer_disconnected khi user này rớt; giờ báo là họ đã quay lại.
      if (existingGrace.otherUserId) {
        io.to(`user:${existingGrace.otherUserId}`).emit("call:peer_reconnected", {
          callSessionId: existingGrace.callSessionId,
        });
      }
      logger.info(
        { userId: user.id, callSessionId: existingGrace.callSessionId },
        "Grace timer cleared on reconnect",
      );
    }

    socket.on("disconnect", () => {
      socketAuth.close();
      websocketConnectionsActive.dec();

      const sockets = onlineUsers.get(user.id);
      if (sockets) {
        sockets.delete(socket.id);
        if (sockets.size === 0) {
          onlineUsers.delete(user.id);
          socket.broadcast.emit("user:offline", { userId: user.id });

          // Chỉ khi user hết socket nào (offline hẳn) mới xét: đang trong cuộc gọi thì bắt đầu thời gian chờ 30 giây
          callService
            .findActiveCallForUser(user.id)
            .then((activeCall) => {
              // User có thể đã quay lại (nối lại trong lúc tra DB): lúc đó không cần chờ.
              if (onlineUsers.has(user.id)) return;
              if (
                activeCall &&
                (activeCall.status === "ACTIVE" ||
                  activeCall.status === "CONNECTING" ||
                  activeCall.status === "ACCEPTED")
              ) {
                const otherUserId =
                  user.id === activeCall.callerId
                    ? activeCall.calleeId
                    : activeCall.callerId;

                // Cuộc gọi SESSION (open-room) có vòng đời bị chặn bởi khung giờ của phòng, không phải
                // 30 giây chờ nối lại: rớt kết nối ở đây phải hành xử y như call:leave_room chủ động (báo
                // phía kia, giữ nguyên dòng để lần vào lại dùng tiếp), không bao giờ tự kết thúc.
                // Chỉ cuộc gọi CHAT mới đặt timer chờ/tự kết thúc ở dưới.
                if (activeCall.origin === "SESSION") {
                  io.to(`user:${otherUserId}`).emit("call:peer_disconnected", {
                    callSessionId: activeCall.id,
                    userId: user.id,
                  });
                  logger.info(
                    { userId: user.id, callSessionId: activeCall.id },
                    "Session room: peer disconnected, room stays open (no grace-timeout)",
                  );
                  return;
                }

                const timeout = setTimeout(async () => {
                  graceTimers.delete(user.id);
                  if (onlineUsers.has(user.id)) return;
                  // Hết thời gian chờ: kết thúc cuộc gọi
                  const ended = await callService.endCall(
                    activeCall.id,
                    user.id,
                    "disconnect_timeout",
                  );
                  if (ended && "call" in ended) {
                    io.to(`user:${otherUserId}`).emit("call:ended", {
                      callSessionId: activeCall.id,
                      endReason: "disconnect_timeout",
                    });
                  }
                  logger.info(
                    { userId: user.id, callSessionId: activeCall.id },
                    "Call ended after grace period",
                  );
                }, 30_000);

                graceTimers.set(user.id, {
                  callSessionId: activeCall.id,
                  timeout,
                  otherUserId,
                });

                // Báo phía kia là đối phương tạm mất kết nối
                io.to(`user:${otherUserId}`).emit("call:peer_disconnected", {
                  callSessionId: activeCall.id,
                  userId: user.id,
                });

                logger.info(
                  { userId: user.id, callSessionId: activeCall.id },
                  "Grace period started (30s)",
                );
              }
            })
            .catch((err) => {
              logger.error(err, "Error checking active call on disconnect");
            });
        }
      }
      logger.info(
        { userId: user.id, socketId: socket.id },
        "Socket disconnected",
      );
    });
  });

  logger.info("Socket.IO initialized");
  return io;
}
