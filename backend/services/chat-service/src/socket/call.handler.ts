import axios from "axios";
import { Server, Socket } from "socket.io";
import { CallType, CallOrigin } from "@prisma/client";
import { logger } from "@gym-coach/shared";
import { callService } from "../services/call.service";
import { canInitiateCallFromChat } from "../services/call.policy";
import { verifyJoinToken } from "../utils/joinToken";
import { onlineUsers } from "./index";
import { chatRepository } from "../repositories/chat.repository";
import { callRepository } from "../repositories/call.repository";
import { callErrorText, VALID_CALL_TYPES } from "../utils/callErrors";
import { CALL_RING_SECONDS, displayName, pushIncomingCall, pushMissedCall } from "../services/push-relay";

// Báo hiệu cuộc gọi (WebRTC) qua Socket.IO: khởi tạo, nhận, từ chối, trao đổi offer/answer/ICE, kết thúc, vào/ra phòng buổi tập.
// Theo dõi timer đổ chuông: callSessionId -> timer
const ringTimeouts = new Map<string, NodeJS.Timeout>();

// Theo dõi timer chờ nối lại: userId -> { callSessionId, timeout }
export const graceTimers = new Map<
  string,
  { callSessionId: string; timeout: NodeJS.Timeout; otherUserId?: string }
>();

// Chỉ có STUN thì hai peer chỉ tìm thấy nhau khi NAT đơn giản/tương thích; không giúp được khi một bên sau
// NAT đối xứng (mặc định ở đa số mạng di động) hoặc tường lửa chặt. Đã gặp đúng trường hợp này: điện thoại
// thật (dữ liệu di động) gọi laptop thật (mạng nhà khác) luôn lỗi "ice_failed" khi chỉ có STUN dù báo hiệu
// (initiate/accept) chạy tốt; thứ thiếu là TURN (relay cả hai đều tới được), không phải lỗi báo hiệu.
function staticIceServers(): any[] {
  const servers: any[] = [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" },
  ];
  // TURN_URL nhận danh sách phân cách bằng dấu phẩy (như CORS_ORIGIN ở nơi khác) vì một TURN thật công bố nhiều
  // kiểu truyền (UDP/TCP/TLS, nhiều cổng) để chịu được các giới hạn mạng khác nhau; một URL hiếm khi đủ.
  // Đây là đường dự phòng, đường chính là getIceServers() bên dưới.
  if (process.env.TURN_URL) {
    const urls = process.env.TURN_URL.split(",").map((u) => u.trim()).filter(Boolean);
    if (urls.length > 0) {
      servers.push({
        urls,
        username: process.env.TURN_USERNAME || "",
        credential: process.env.TURN_CREDENTIAL || "",
      });
    }
  }
  return servers;
}

const METERED_DOMAIN = process.env.METERED_DOMAIN;
const METERED_API_KEY = process.env.METERED_API_KEY;
// Metered cấp credential TURN có thời hạn (không phải username/password cố định), sống khoảng 24 giờ; lấy lại
// sớm hơn nhiều (mỗi 6 giờ) để credential giao cho client không gần hết hạn giữa cuộc gọi, với giá là một
// lời gọi HTTP nhẹ mỗi 6 giờ chứ không phải mỗi cuộc gọi.
const METERED_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
let meteredCache: { servers: any[]; fetchedAt: number } | null = null;

/**
 * Credential TURN riêng (không dùng chung) từ metered.ca, lấy mới và cache; thay cho credential miễn phí dùng
 * chung của Open Relay Project vốn công khai, có thể bị giới hạn hoặc cạn bởi lưu lượng không liên quan mà phía
 * này không biết. Rơi về TURN_URL/chỉ-STUN (staticIceServers) nếu chưa cấu hình Metered, lời gọi lỗi, hoặc
 * response không phải mảng ICE server như tài liệu mô tả: lỗi lấy TURN không bao giờ được là lý do cuộc gọi
 * không thể thử kết nối.
 */
async function getIceServers(): Promise<any[]> {
  if (!METERED_DOMAIN || !METERED_API_KEY) return staticIceServers();

  if (meteredCache && Date.now() - meteredCache.fetchedAt < METERED_CACHE_TTL_MS) {
    return meteredCache.servers;
  }

  try {
    const { data } = await axios.get(
      `https://${METERED_DOMAIN}/api/v1/turn/credentials`,
      { params: { apiKey: METERED_API_KEY }, timeout: 5000 },
    );
    if (Array.isArray(data) && data.length > 0) {
      meteredCache = { servers: data, fetchedAt: Date.now() };
      return data;
    }
    logger.warn({ data }, "Metered TURN credentials response was not the expected array");
  } catch (error) {
    logger.error(error, "Failed to fetch Metered TURN credentials");
  }

  // Credential cache cũ nhưng còn hợp lý vẫn hơn không có gì nếu lần lấy này lỗi mà một lần trước đó
  // (trong đời tiến trình) đã thành công.
  return meteredCache?.servers ?? staticIceServers();
}

/** Các trạng thái cuộc gọi mà người vừa rớt kết nối được phép quay lại cùng cuộc gọi. */
const REJOINABLE_STATUSES: string[] = ["ACCEPTED", "CONNECTING", "ACTIVE"];

function clearRingTimeout(callSessionId: string) {
  const t = ringTimeouts.get(callSessionId);
  if (t) {
    clearTimeout(t);
    ringTimeouts.delete(callSessionId);
  }
}

// "callSessionId:socketId" của mọi call:accept mà một socket đã gửi, để bỏ qua bản gửi trùng. Chỉ vài giây mà bản trùng
// còn có thể tới là quan trọng, nên mục hết hạn sau 2 phút thay vì theo dõi suốt đời cuộc gọi.
const ACCEPT_SEEN_TTL_MS = 2 * 60 * 1000;
const acceptsSeen = new Map<string, number>();

/** Đồng bộ (không await trước nó): đánh dấu lần accept của socket này cho cuộc gọi là đã thấy; trả false nếu đã thấy rồi. */
function markAcceptSeen(callSessionId: string, socketId: string): boolean {
  const now = Date.now();
  for (const [k, at] of acceptsSeen) if (now - at > ACCEPT_SEEN_TTL_MS) acceptsSeen.delete(k);
  const key = `${callSessionId}:${socketId}`;
  if (acceptsSeen.has(key)) return false;
  acceptsSeen.set(key, now);
  return true;
}

function forgetAcceptSeen(callSessionId: string, socketId: string): void {
  acceptsSeen.delete(`${callSessionId}:${socketId}`);
}

/** Chỉ để test. */
export function __resetAcceptsSeenForTests(): void {
  acceptsSeen.clear();
}

/**
 * True chỉ với hai người tham gia thật của cuộc gọi. Mọi sự kiện chuyển tiếp báo hiệu (ice_candidate,
 * media_toggle, ...) dùng chung hàm này để việc kiểm tra nằm đúng một chỗ. Lỗi đã sửa: tính `targetId` bằng
 * `user.id === call.callerId ? call.calleeId : call.callerId` mà không kiểm tra thành viên trước thì bên thứ ba
 * bất kỳ cũng bị coi là `call.callerId` (vì "không phải caller" cũng đúng với người không phải callee), khiến một
 * user đã đăng nhập không liên quan chèn được báo hiệu giả vào cuộc gọi của người khác chỉ cần biết callSessionId.
 */
export function isCallParticipant(
  userId: string,
  call: { callerId: string; calleeId: string },
): boolean {
  return userId === call.callerId || userId === call.calleeId;
}

/**
 * Dòng hệ thống đăng vào cuộc trò chuyện khi cuộc gọi CHAT kết thúc hoặc nhỡ. Web và mobile hiển thị nguyên
 * văn (giao diện tiếng Việt); 📞 là icon duy nhất web dùng cho các bong bóng này. Thời lượng tính từ lần
 * `call:connected` đầu tiên (startedAt); cuộc gọi chưa từng kết nối hiện 0:00.
 */
export function callLogContent(
  call: { callType: string; startedAt?: Date | null; endedAt?: Date | null },
  isMissed: boolean,
  isRejected: boolean = false,
): string {
  const kind = call.callType === "VIDEO" ? "video" : "thoại";
  if (isRejected) return `📞 Cuộc gọi ${kind} bị từ chối`;
  if (isMissed) return `📞 Cuộc gọi ${kind} nhỡ`;
  const durationMs = call.startedAt && call.endedAt ? Math.max(0, call.endedAt.getTime() - call.startedAt.getTime()) : 0;
  const durationMins = Math.floor(durationMs / 60000);
  const durationSecs = Math.floor((durationMs % 60000) / 1000);
  return `📞 Cuộc gọi ${kind} đã kết thúc (${durationMins}:${durationSecs.toString().padStart(2, "0")})`;
}

// Đăng dòng nhật ký cuộc gọi vào cuộc trò chuyện (chỉ cuộc gọi CHAT) rồi phát tới cả hai bên
async function emitCallLogMessage(io: Server, call: any, isMissed: boolean = false, isRejected: boolean = false) {
  if (!call.conversationId || call.origin !== CallOrigin.CHAT) return;
  try {
    const content = callLogContent(call, isMissed, isRejected);
    const msg = await chatRepository.createMessage(call.conversationId, "system", content);

    // Đổi senderId thành authorId cho frontend
    const payload = {
      id: msg.id,
      authorId: msg.senderId,
      content: msg.content,
      createdAt: msg.createdAt,
      conversationId: msg.conversationId,
    };
    io.to(`user:${call.callerId}`).emit("chat:message", payload);
    io.to(`user:${call.calleeId}`).emit("chat:message", payload);
  } catch (err) {
    logger.error(err, "Failed to emit call log message");
  }
}

export function registerCallHandlers(
  io: Server,
  socket: Socket,
  user: { id: string; email: string },
  tokenSource?: { ensureFresh(): Promise<string | null> },
) {
  // Không dùng token handshake chụp lúc kết nối (hết hạn sau ~15 phút mà user-service xác thực lại ở mỗi lần gọi).
  // Socket thật truyền SocketAuth của nó, nơi giữ token đã làm mới và đã xác thực lại.
  const getAuthToken = async (): Promise<string | null> =>
    tokenSource ? tokenSource.ensureFresh() : ((socket.handshake.auth?.token as string | undefined) ?? null);

  // Bắt đầu cuộc gọi: kiểm tra đầu vào, join token (cuộc gọi buổi tập) hoặc quyền gọi từ chat, rồi tạo và báo cho callee
  socket.on(
    "call:initiate",
    async (payload: {
      calleeId: string;
      callType: string;
      conversationId?: string;
      origin?: string;
      coachingSessionId?: string;
      joinToken?: string;
    }) => {
      try {
        const {
          calleeId,
          callType,
          conversationId,
          origin,
          coachingSessionId,
          joinToken,
        } = payload;

        const isSessionCall = origin === "SESSION" && coachingSessionId;
        if (
          typeof callType === "string" &&
          callType &&
          !(VALID_CALL_TYPES as readonly string[]).includes(callType)
        ) {
          socket.emit("call:error", { message: callErrorText("Invalid call type") });
          return;
        }
        if (!calleeId || !callType || (!conversationId && !isSessionCall)) {
          socket.emit("call:error", { message: callErrorText("Missing required fields") });
          return;
        }
        // Gọi cho chính mình sẽ làm đổ chuông các tab của mình, chặn các cuộc gọi thật và để lại dòng "nhỡ".
        if (calleeId === user.id) {
          socket.emit("call:error", { message: callErrorText("You cannot call yourself") });
          return;
        }

        // Cuộc gọi buổi tập bắt buộc có join token hợp lệ
        if (isSessionCall) {
          if (!joinToken) {
            socket.emit("call:error", {
              message: "Join token required for session calls",
            });
            return;
          }
          const check = verifyJoinToken(
            joinToken,
            user.id,
            coachingSessionId!,
            calleeId,
          );
          if (!check.valid) {
            // Thông báo gửi client cố ý chung chung, nên lý do THẬT (hết hạn / sai user / sai buổi / sai chữ ký,
            // xem `reason` ở joinToken.ts) được ghi vào log để điều tra khi có báo "không vào được buổi của mình".
            logger.warn(
              {
                userId: user.id,
                coachingSessionId,
                calleeId,
                reason: check.reason,
              },
              "call:initiate rejected — invalid/expired join token",
            );
            socket.emit("call:error", {
              message: "Invalid or expired join token",
            });
            return;
          }
        }

        // Kiểm tra quyền gọi. Cuộc gọi SESSION đã chứng minh mọi thứ mà bước này kiểm lại (danh tính, thuộc buổi
        // tập, và khung giờ vừa mở) qua verifyJoinToken ở trên, nên cố ý bỏ qua ở đây, không chỉ vì thừa:
        // canInitiateCallFromSession chuyển `authToken` là socket.handshake.auth.token chụp MỘT lần lúc kết nối và
        // không bao giờ được làm mới trong đời socket. Phòng mở cố ý sống lâu (tới hết thời lượng phòng, ra vào
        // tự do); mọi lần vào lại sau khi access token ~15 phút đã hết hạn sẽ lỗi kiểm tra này với 401 token cũ
        // ("Failed to verify session"), dù join token ở trên vừa được cấp vài giây trước bởi chính lời gọi REST đã
        // kiểm lại khung giờ của phòng mỗi lần. Trường hợp duy nhất không còn bị bắt là phòng đóng trong vài phút
        // cuối của 10 phút sống của joinToken, hẹp và đỡ hại hơn nhiều so với việc người đã vào hợp lệ bị khoá khỏi
        // phòng đang mở của chính mình.
        if (origin !== "SESSION") {
          const authToken = await getAuthToken();
          if (!authToken) {
            socket.emit("call:error", { message: callErrorText("Session expired") });
            return;
          }
          const perm = await canInitiateCallFromChat(
            user.id,
            calleeId,
            conversationId!,
            authToken,
          );
          if (!perm.allowed) {
            socket.emit("call:error", { message: callErrorText(perm.reason || "Not allowed") });
            return;
          }
        }

        // Cuộc gọi SESSION hoàn toàn không "đổ chuông": bên nào đến trước thì chờ trong phòng, chừng nào khung giờ
        // của phòng (đã kiểm ở joinSession/verifyJoinToken trước đây) còn mở. Các quy tắc "callee offline thì nhỡ"
        // và hết chuông 30 giây ở dưới CHỈ để mô phỏng chuông kiểu điện thoại, thứ mà cuộc gọi CHAT vẫn là.
        // Callee offline trước đây khiến cuộc gọi bị đánh dấu NHỠ ngay; nay vẫn đổ chuông như thường trong
        // CALL_RING_SECONDS trong khi một push ("X đang gọi…") đánh thức điện thoại của callee; mở app trong
        // lúc đó sẽ tìm thấy cuộc gọi qua call:sync bên dưới. Không ai nghe thì timer đổ chuông đánh dấu nhỡ như với callee online.

        const result = await callService.initiateCall({
          conversationId: conversationId || undefined,
          callerId: user.id,
          calleeId,
          callType: callType as CallType,
          origin: (origin as CallOrigin) || CallOrigin.CHAT,
          coachingSessionId,
        });

        if ("error" in result) {
          socket.emit("call:error", { message: callErrorText(result.error) });
          return;
        }

        // Buổi tập: phòng của buổi này đã tồn tại (bên kia đang chờ trong đó, hoặc chính người này vào lại sau khi
        // rời/rớt; dòng không bao giờ bị kết thúc chỉ vì một bên bước ra, xem call:leave_room bên dưới).
        // `isCaller` cho client biết vai của nó trên dòng NÀY, cố định suốt đời dòng, vì call:offer/call:answer
        // chỉ được chuyển caller->callee / callee->caller, không bao giờ ngược lại, kể cả khi vào lại.
        if ("existingCall" in result && result.existingCall) {
          const existing = result.existingCall;
          const isCaller = user.id === existing.callerId;
          socket.emit("call:existing", {
            callSessionId: existing.id,
            status: existing.status,
            iceServers: await getIceServers(),
            isCaller,
          });
          // Bên vào là CALLEE; chỉ CALLER mới được gửi offer, nên caller (còn ở đó hoặc đã từng ở đó) cần được
          // báo rõ để (đàm phán lại), vì họ không còn cách nào khác biết có người vừa đến.
          if (!isCaller) {
            io.to(`user:${existing.callerId}`).emit("call:peer_rejoined", {
              callSessionId: existing.id,
            });
          }
          logger.info(
            { callSessionId: existing.id, userId: user.id, isCaller },
            "Session room (re)joined — existing call row reused",
          );
          return;
        }

        const call = result.call!;
        const iceServers = await getIceServers();

        // Tên thật của người gọi (trước đây là email), hiện ở màn hình đổ chuông và làm tiêu đề push.
        const callerName = (await displayName(user.id)) ?? user.email;

        if (!isSessionCall) {
          // Báo cho callee (mọi tab qua room của user): đổ chuông thật, chỉ với cuộc gọi CHAT.
          io.to(`user:${calleeId}`).emit("call:incoming", {
            callSessionId: call.id,
            callerId: user.id,
            callerName,
            callType: call.callType,
            origin: call.origin,
            conversationId: call.conversationId,
            iceServers,
          });
          // ...và tới điện thoại của họ, có thể đang ngủ hoặc đã đóng app.
          pushIncomingCall(call, callerName);
        }

        // Xác nhận với caller. Với cuộc gọi SESSION đây là người ĐẦU TIÊN trong phòng: luôn là caller của dòng
        // này (isCaller: true) và chỉ chờ; không gửi gì cho bên kia (không đổ chuông, họ thấy phòng khi tự mở,
        // giống bước vào một cuộc họp Meet/Teams trống đã mở sẵn).
        socket.emit("call:initiated", {
          callSessionId: call.id,
          iceServers,
          isCaller: true,
        });

        if (!isSessionCall) {
          // Hết chuông sau CALL_RING_SECONDS (30 giây), chỉ với cuộc gọi CHAT; phòng SESSION không có timer riêng ở
          // đây, TOÀN BỘ vòng đời của nó bị chặn bởi khung giờ phòng đã kiểm ở trên.
          const timeout = setTimeout(async () => {
            ringTimeouts.delete(call.id);
            const missed = await callService.markMissed(call.id);
            if (missed) {
              io.to(`user:${user.id}`).emit("call:missed", {
                callSessionId: call.id,
              });
              io.to(`user:${calleeId}`).emit("call:missed", {
                callSessionId: call.id,
              });
              await emitCallLogMessage(io, missed, true);
              // Replaces the "đang gọi" push in the callee's shade (same tag).
              pushMissedCall(missed, callerName);
            }
          }, CALL_RING_SECONDS * 1000);
          ringTimeouts.set(call.id, timeout);
        }

        logger.info(
          { callSessionId: call.id, callerId: user.id, calleeId, isSessionCall },
          "Call initiated",
        );
      } catch (error) {
        logger.error(error, "call:initiate error");
        socket.emit("call:error", { message: callErrorText("Failed to initiate call") });
      }
    },
  );

  // Nhận cuộc gọi (chỉ callee). Ai nhận trước thắng; các tab khác của callee được báo "đã nhận ở nơi khác".
  socket.on(
    "call:accept",
    async ({ callSessionId }: { callSessionId: string }) => {
      try {
        // Nhận idempotent: `call:accept` lần hai cho cùng cuộc gọi từ CHÍNH socket đó (bấm đúp "Chấp nhận", client
        // thử lại) trước đây thua cuộc đua ai-nhận-trước-thắng CHỐNG LẠI CHÍNH NÓ và rơi vào nhánh "đã nhận ở nơi
        // khác" bên dưới, báo cho chính socket đang giữ cuộc gọi là người khác đã nhận -> callee tự huỷ cuộc gọi trong
        // khi caller đã được báo "accepted" và đang gửi offer. Quyết định đồng bộ, trước mọi await, để hai accept liên
        // tiếp không thể cùng lọt qua.
        if (!markAcceptSeen(callSessionId, socket.id)) {
          logger.info({ callSessionId, by: user.id }, "Duplicate call:accept from the same socket ignored");
          return;
        }
        const result = await callService.acceptCall(callSessionId, user.id);
        if ("error" in result) {
          if (!result.alreadyHandled) forgetAcceptSeen(callSessionId, socket.id); // lỗi thật thì cho phép thử lại
          if (result.alreadyHandled) {
            // Nhiều tab: tab này thua cuộc đua (ai nhận trước thắng, xem callRepository.claimRinging)
            const message = callErrorText("Call accepted on another device");
            socket.emit("call:accepted_elsewhere", { callSessionId, message });
            socket.emit("call:error", { message });
          } else {
            socket.emit("call:error", { message: callErrorText(result.error) });
          }
          return;
        }

        clearRingTimeout(callSessionId);
        const call = result.call!;
        const iceServers = await getIceServers();

        // Báo cho caller
        io.to(`user:${call.callerId}`).emit("call:accepted", {
          callSessionId,
          iceServers,
        });

        // Báo các socket khác của callee (nhiều tab: tắt modal cuộc gọi đến)
        const calleeSockets = onlineUsers.get(user.id);
        if (calleeSockets) {
          for (const sid of calleeSockets) {
            if (sid !== socket.id) {
              io.to(sid).emit("call:accepted_elsewhere", { callSessionId });
            }
          }
        }

        logger.info({ callSessionId, acceptedBy: user.id }, "Call accepted");
      } catch (error) {
        forgetAcceptSeen(callSessionId, socket.id);
        logger.error(error, "call:accept error");
        socket.emit("call:error", { message: callErrorText("Failed to accept call") });
      }
    },
  );

  // Từ chối cuộc gọi (chỉ callee): báo caller và ghi dòng "bị từ chối" vào chat
  socket.on(
    "call:reject",
    async ({ callSessionId }: { callSessionId: string }) => {
      try {
        const result = await callService.rejectCall(callSessionId, user.id);
        if ("error" in result) {
          socket.emit("call:error", { message: callErrorText(result.error) });
          return;
        }

        clearRingTimeout(callSessionId);
        const call = result.call!;

        io.to(`user:${call.callerId}`).emit("call:rejected", { callSessionId });
        await emitCallLogMessage(io, call, true, true);

        logger.info({ callSessionId, rejectedBy: user.id }, "Call rejected");
      } catch (error) {
        logger.error(error, "call:reject error");
        socket.emit("call:error", { message: callErrorText("Failed to reject call") });
      }
    },
  );

  // Huỷ cuộc gọi (caller dập máy trước khi có người nghe)
  socket.on(
    "call:cancel",
    async ({ callSessionId }: { callSessionId: string }) => {
      try {
        const result = await callService.cancelCall(callSessionId, user.id);
        if ("error" in result) {
          socket.emit("call:error", { message: callErrorText(result.error) });
          return;
        }

        clearRingTimeout(callSessionId);
        const call = result.call!;

        io.to(`user:${call.calleeId}`).emit("call:cancelled", {
          callSessionId,
        });
        // Caller dập máy trước khi có người nghe: với callee đó là cuộc gọi nhỡ; push này thay thế push
        // "đang gọi" còn nằm trên thanh thông báo của họ.
        pushMissedCall(call, (await displayName(user.id)) ?? user.email);
        // ...và cuộc trò chuyện nhận cùng dòng hệ thống "nhỡ" như khi hết chuông (từ chối giữ cách viết "bị từ chối"
        // riêng). Chữ thoại/video lấy từ callLogContent; cuộc gọi không phải CHAT bị bỏ qua bên trong.
        await emitCallLogMessage(io, call, true);

        logger.info({ callSessionId, cancelledBy: user.id }, "Call cancelled");
      } catch (error) {
        logger.error(error, "call:cancel error");
        socket.emit("call:error", { message: callErrorText("Failed to cancel call") });
      }
    },
  );

  // SDP offer (caller -> callee): chỉ đúng caller của cuộc gọi mới gửi được, nếu không thì bị bỏ qua
  socket.on(
    "call:offer",
    async ({ callSessionId, sdp }: { callSessionId: string; sdp: any }) => {
      try {
        const call = await callService.findById(callSessionId);
        if (!call || call.callerId !== user.id) return;

        await callService.setConnecting(callSessionId);
        io.to(`user:${call.calleeId}`).emit("call:offer", {
          callSessionId,
          sdp,
        });
      } catch (error) {
        logger.error(error, "call:offer error");
      }
    },
  );

  // SDP answer (callee -> caller): chỉ đúng callee của cuộc gọi mới gửi được
  socket.on(
    "call:answer",
    async ({ callSessionId, sdp }: { callSessionId: string; sdp: any }) => {
      try {
        const call = await callService.findById(callSessionId);
        if (!call || call.calleeId !== user.id) return;

        io.to(`user:${call.callerId}`).emit("call:answer", {
          callSessionId,
          sdp,
        });
      } catch (error) {
        logger.error(error, "call:answer error");
      }
    },
  );

  // Client (gắn lại) listener cuộc gọi: có cuộc gọi nào đang đổ chuông cho nó không?
  // Điện thoại được đánh thức bởi push "đang gọi" kết nối SAU khi call:incoming đã gửi vào room trống, nên nó hỏi.
  // Kéo chứ không đẩy khi kết nối: server không biết lúc nào listener của client đã gắn xong, và sự kiện gửi
  // trước đó sẽ mất.
  socket.on("call:sync", async () => {
    try {
      const since = new Date(Date.now() - CALL_RING_SECONDS * 1000);
      const call = await callRepository.findRingingChatCallForCallee(user.id, since);
      if (!call) return;
      socket.emit("call:incoming", {
        callSessionId: call.id,
        callerId: call.callerId,
        callerName: (await displayName(call.callerId)) ?? "",
        callType: call.callType,
        origin: call.origin,
        conversationId: call.conversationId,
        iceServers: await getIceServers(),
      });
    } catch (error) {
      logger.error(error, "call:sync error");
    }
  });

  // Kết nối peer đã thiết lập (bên nào cũng gửi được).
  // Client gửi khi RTCPeerConnection của nó đạt "connected", lúc media thực sự chạy, và đó là mốc thời lượng
  // trong nhật ký cuộc gọi cần đo (không phải lúc nhận, không phải lúc có SDP answer: cuộc gọi mà ICE không bao
  // giờ nối được phải ghi 0:00). Không chuyển tiếp gì, chỉ ghi nhận.
  socket.on(
    "call:connected",
    async ({ callSessionId }: { callSessionId: string }) => {
      try {
        const result = await callService.markConnected(callSessionId, user.id);
        if ("error" in result) return;
        if (result.started) logger.info({ callSessionId, by: user.id }, "Call connected");
      } catch (error) {
        logger.error(error, "call:connected error");
      }
    },
  );

  // Chuyển tiếp ICE candidate cho bên kia (chỉ hai người tham gia cuộc gọi mới gửi được)
  socket.on(
    "call:ice_candidate",
    async ({
      callSessionId,
      candidate,
    }: {
      callSessionId: string;
      candidate: any;
    }) => {
      try {
        const call = await callService.findById(callSessionId);
        if (!call || !isCallParticipant(user.id, call)) return;

        const targetId =
          user.id === call.callerId ? call.calleeId : call.callerId;
        io.to(`user:${targetId}`).emit("call:ice_candidate", {
          callSessionId,
          candidate,
        });
      } catch (error) {
        logger.error(error, "call:ice_candidate error");
      }
    },
  );

  // Kết thúc cuộc gọi (dập máy): báo bên kia và ghi dòng nhật ký cuộc gọi vào chat
  socket.on(
    "call:end",
    async ({
      callSessionId,
      reason,
    }: {
      callSessionId: string;
      reason?: string;
    }) => {
      try {
        const result = await callService.endCall(
          callSessionId,
          user.id,
          reason,
        );
        if ("error" in result) {
          socket.emit("call:error", { message: callErrorText(result.error) });
          return;
        }

        const call = result.call!;
        const otherUserId =
          user.id === call.callerId ? call.calleeId : call.callerId;

        io.to(`user:${otherUserId}`).emit("call:ended", {
          callSessionId,
          endReason: reason || "hangup",
        });
        await emitCallLogMessage(io, call, false);

        logger.info({ callSessionId, endedBy: user.id, reason }, "Call ended");
      } catch (error) {
        logger.error(error, "call:end error");
        socket.emit("call:error", { message: callErrorText("Failed to end call") });
      }
    },
  );

  // Rời phòng buổi tập open-room (không kết thúc phòng với bên kia).
  // Tương ứng của call:end/call:cancel cho cuộc gọi SESSION: khác cuộc gọi CHAT, một bên bước ra khỏi phòng mở
  // không bao giờ được kết thúc phòng với người còn lại, họ có thể vẫn ở đó hoặc vào sau, cho tới khi khung giờ
  // của phòng đóng (do sweep đóng phòng của user-service xử lý hoàn toàn, không phải ở đây). Không đổi trạng
  // thái trong DB: dòng giữ nguyên, nên lần vào lại sau tìm thấy CÙNG "existingCall" và nối lại thay vì tạo mới.
  socket.on(
    "call:leave_room",
    async ({ callSessionId }: { callSessionId: string }) => {
      try {
        const call = await callService.findById(callSessionId);
        if (!call || !isCallParticipant(user.id, call)) return;
        if (call.origin !== CallOrigin.SESSION) return;

        const otherUserId =
          user.id === call.callerId ? call.calleeId : call.callerId;
        io.to(`user:${otherUserId}`).emit("call:peer_left_room", {
          callSessionId,
          userId: user.id,
        });

        logger.info({ callSessionId, leftBy: user.id }, "Left open-room session (room stays open)");
      } catch (error) {
        logger.error(error, "call:leave_room error");
      }
    },
  );

  // Báo cho bên kia biết mic/camera được bật hay tắt
  socket.on(
    "call:media_toggle",
    async ({
      callSessionId,
      kind,
      enabled,
    }: {
      callSessionId: string;
      kind: "audio" | "video";
      enabled: boolean;
    }) => {
      try {
        const call = await callService.findById(callSessionId);
        if (!call || !isCallParticipant(user.id, call)) return;

        const targetId =
          user.id === call.callerId ? call.calleeId : call.callerId;
        io.to(`user:${targetId}`).emit("call:media_toggled", {
          callSessionId,
          userId: user.id,
          kind,
          enabled,
        });
      } catch (error) {
        logger.error(error, "call:media_toggle error");
      }
    },
  );

  // Vào lại sau khi rớt kết nối (thời gian chờ nối lại).
  // Chính lần kết nối lại đã huỷ timer chờ (socket/index.ts) và báo bên kia, nên lúc client gửi sự kiện này thì
  // timer thường đã mất. Vì vậy người tham gia của một cuộc gọi còn sống cũng được chấp nhận, và bên kia được báo
  // (lại); báo lặp không hại gì, client chỉ đánh dấu đối phương có mặt.
  socket.on(
    "call:rejoin",
    async ({ callSessionId }: { callSessionId: string }) => {
      try {
        const grace = graceTimers.get(user.id);
        const hadGrace = !!grace && grace.callSessionId === callSessionId;
        if (hadGrace) {
          clearTimeout(grace!.timeout);
          graceTimers.delete(user.id);
        }

        const call = callSessionId ? await callService.findById(callSessionId) : null;
        const live = !!call && isCallParticipant(user.id, call) && REJOINABLE_STATUSES.includes(call.status);
        if (!call || !live) {
          socket.emit("call:error", { message: callErrorText("No active grace period for this call") });
          return;
        }

        logger.info({ callSessionId, userId: user.id, hadGrace }, "Call rejoined");
        const otherUserId = user.id === call.callerId ? call.calleeId : call.callerId;
        io.to(`user:${otherUserId}`).emit("call:peer_reconnected", { callSessionId });
      } catch (error) {
        logger.error(error, "call:rejoin error");
      }
    },
  );
}
