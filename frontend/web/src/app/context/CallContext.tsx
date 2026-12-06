import {
  createContext,
  useContext,
  useReducer,
  useEffect,
  useRef,
  useCallback,
  type ReactNode,
} from "react";
import { toast } from "sonner";
import { connectSocket, getSocket } from "../services/socket";
import { isChatWsEnabled } from "../config/serverUrl";
import { useWebRTC } from "../hooks/useWebRTC";
import { acquireWithPermissionRetry } from "../services/mediaPermission";
import { useApp } from "./AppContext";
import type { CallUIState, CallSessionInfo, CallType } from "../types";

// BUG FIX: acquireMedia() giờ âm thầm hạ xuống chỉ-âm-thanh khi chính camera bị lỗi
// (xem useWebRTC.ts) — stream trả về là nơi duy nhất cho thấy điều đó, nên báo người dùng
// camera không lên thay vì để họ thắc mắc vì sao bên kia không thấy hình. Gọi ngay sau
// mỗi acquireMedia() của cuộc gọi VIDEO.
function warnIfVideoUnavailable(stream: MediaStream, requestedType: CallType) {
  if (requestedType === "VIDEO" && stream.getVideoTracks().length === 0) {
    toast.warning(
      "Không tìm thấy camera khả dụng — đã vào phòng chỉ với âm thanh. Bạn có thể bật lại camera bất cứ lúc nào.",
    );
  }
}

const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
];

interface ExistingCallData {
  callSessionId: string;
  status: string;
  iceServers?: RTCIceServer[];
  /** Client này đóng vai nào trên bản ghi cuộc gọi đã có — cố định suốt vòng đời, vì
   * call:offer/call:answer chỉ được chuyển tiếp caller→callee / callee→caller. */
  isCaller?: boolean;
}
interface PendingSessionJoin {
  id: string;
  otherUserId: string;
  joinToken: string;
  /** Thời điểm phòng đóng hẳn — xem CallSessionInfo.roomClosesAt. */
  roomClosesAt?: string;
}
interface MediaToggledData {
  callSessionId: string;
  userId: string;
  kind: "audio" | "video";
  enabled: boolean;
}
interface CallErrorData {
  message?: string;
}

// ── State ──────────────────────────────────────────────────────
interface CallState {
  uiState: CallUIState;
  callInfo: CallSessionInfo | null;
  isMuted: boolean;
  isVideoOff: boolean;
  remoteMuted: boolean;
  remoteVideoOff: boolean;
  callDuration: number;
  /** Chỉ cho phòng mở (SESSION): bên kia đang kết nối không? Chuyển false bởi
   * call:peer_left_room / call:peer_disconnected, và true khi có call:offer mới / họ vào lại —
   * bản thân nó không kết thúc cuộc gọi, chỉ điều khiển banner "đang chờ họ quay lại" trong khi
   * phía này vẫn kết nối đầy đủ và sẵn sàng. */
  peerPresent: boolean;
}

const initialState: CallState = {
  uiState: "idle",
  callInfo: null,
  isMuted: false,
  isVideoOff: false,
  remoteMuted: false,
  remoteVideoOff: false,
  callDuration: 0,
  peerPresent: true,
};

type Action =
  | { type: "SET_OUTGOING"; payload: CallSessionInfo }
  | { type: "SET_INCOMING"; payload: CallSessionInfo }
  | { type: "SET_PREVIEW"; payload: CallSessionInfo }
  | { type: "SET_WAITING" }
  | { type: "SET_CONNECTING" }
  | { type: "SET_ACTIVE" }
  | { type: "SET_IDLE" }
  | { type: "SET_PEER_PRESENT"; payload: boolean }
  | { type: "TOGGLE_MUTE"; payload: boolean }
  | { type: "TOGGLE_VIDEO"; payload: boolean }
  | {
      type: "SET_REMOTE_MEDIA";
      payload: { kind: "audio" | "video"; enabled: boolean };
    }
  | { type: "TICK_DURATION" }
  | { type: "UPDATE_CALL_SESSION_ID"; payload: string };

function callReducer(state: CallState, action: Action): CallState {
  switch (action.type) {
    case "SET_OUTGOING":
      return { ...state, uiState: "outgoing", callInfo: action.payload };
    case "SET_INCOMING":
      return { ...state, uiState: "incoming", callInfo: action.payload };
    case "SET_PREVIEW":
      return { ...state, uiState: "preview", callInfo: action.payload };
    case "SET_WAITING":
      return { ...state, uiState: "waiting", peerPresent: true };
    case "SET_CONNECTING":
      return { ...state, uiState: "connecting", peerPresent: true };
    case "SET_ACTIVE":
      return { ...state, uiState: "active", callDuration: 0, peerPresent: true };
    case "SET_IDLE":
      return initialState;
    case "SET_PEER_PRESENT":
      return { ...state, peerPresent: action.payload };
    case "TOGGLE_MUTE":
      return { ...state, isMuted: action.payload };
    case "TOGGLE_VIDEO":
      return { ...state, isVideoOff: action.payload };
    case "SET_REMOTE_MEDIA":
      if (action.payload.kind === "audio")
        return { ...state, remoteMuted: !action.payload.enabled };
      return { ...state, remoteVideoOff: !action.payload.enabled };
    case "TICK_DURATION":
      return { ...state, callDuration: state.callDuration + 1 };
    case "UPDATE_CALL_SESSION_ID":
      return state.callInfo
        ? {
            ...state,
            callInfo: { ...state.callInfo, callSessionId: action.payload },
          }
        : state;
    default:
      return state;
  }
}

// ── Context ────────────────────────────────────────────────────
interface CallContextValue {
  state: CallState;
  initiateCall: (
    calleeId: string,
    callType: CallType,
    conversationId: string,
    /** Hiện trên màn hình của chính người gọi (đang gọi cho ai). */
    peerName?: string,
  ) => void;
  /** Phòng mở (SESSION): lấy media và hiện màn xem trước mic/cam — CHƯA báo tín hiệu gì
   * tới bên kia. Xem confirmJoinFromPreview. */
  startSessionPreview: (session: PendingSessionJoin) => Promise<void>;
  /** Phòng mở (SESSION): thực sự vào phòng sau màn xem trước — lúc này call:initiate mới
   * được phát. */
  confirmJoinFromPreview: () => void;
  /** Phòng mở (SESSION): thoát màn xem trước khi chưa phát tín hiệu gì. */
  cancelPreview: () => void;
  acceptCall: () => void;
  rejectCall: () => void;
  cancelCall: () => void;
  /** Kết thúc cuộc gọi CHAT cho cả hai bên, hoặc — với cuộc gọi phòng mở SESSION — chỉ rời
   * phòng mà không kết thúc với bên kia (xem call:leave_room). */
  endCall: () => void;
  toggleMute: () => void;
  toggleVideo: () => void;
  localStream: MediaStream | null;
  remoteStream: MediaStream;
}

const CallContext = createContext<CallContextValue | null>(null);

export function useCall() {
  const ctx = useContext(CallContext);
  if (!ctx) throw new Error("useCall must be used within CallProvider");
  return ctx;
}

// ── Provider ───────────────────────────────────────────────────
/**
 * Máy trạng thái cuộc gọi thoại/video (WebRTC + tín hiệu qua socket chat-service). Hai loại:
 * CHAT (gọi 1-1 trong hội thoại, có đổ chuông) và SESSION (phòng mở của buổi tập, vào/ra
 * nhiều lần). Chỉ lắng nghe socket khi đã đăng nhập; mọi sự kiện đều kiểm tra callSessionId
 * để bỏ qua tín hiệu của cuộc gọi mà phía này không còn tham gia.
 */
export function CallProvider({ children }: { children: ReactNode }) {
  const { isAuthenticated } = useApp();
  const [state, dispatch] = useReducer(callReducer, initialState);
  const stateRef = useRef(state);
  stateRef.current = state;

  const durationRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const iceServersRef = useRef<RTCIceServer[]>([]);
  const isCallerRef = useRef(false);
  // Phòng mở (SESSION): phiên mà startSessionPreview đã lấy media cho, đang chờ một cú bấm trên
  // màn xem trước (confirmJoinFromPreview) rồi mới phát tín hiệu thật.
  const pendingJoinRef = useRef<PendingSessionJoin | null>(null);
  // ND-08: cuộc gọi CHAT mà phía này đã bắt đầu rồi bỏ trước khi call:initiated (chứa id) của server
  // quay về. cancelCall khi đó chưa có id để gửi nên cuộc gọi vẫn đổ chuông trên server; mỗi phần tử
  // sẽ được đáp bằng một lệnh cancel ngay khi id xuất hiện.
  const orphanedOutgoingRef = useRef<number[]>([]);
  // Đồng hồ canh cho trạng thái "Đang gọi..." mà server không bao giờ xác nhận (xem initiateCall).
  const initiateWatchdogRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearInitiateWatchdog = useCallback(() => {
    if (initiateWatchdogRef.current) {
      clearTimeout(initiateWatchdogRef.current);
      initiateWatchdogRef.current = null;
    }
  }, []);
  const chatWsEnabled = isChatWsEnabled();

  const showRealtimeDisabled = useCallback(() => {
    toast.info("Realtime chat/call chưa được bật trong môi trường này.");
  }, []);

  // ── WebRTC ─────────────────────────────────────────────────
  const handleIceCandidate = useCallback((candidate: RTCIceCandidate) => {
    const s = stateRef.current;
    if (s.callInfo?.callSessionId) {
      if (!chatWsEnabled) return;
      const socket = getSocket();
      socket.emit("call:ice_candidate", {
        callSessionId: s.callInfo.callSessionId,
        candidate: candidate.toJSON(),
      });
    }
  }, []);

  const handleConnectionStateChange = useCallback(
    (connState: RTCPeerConnectionState) => {
      if (connState === "connected") {
        dispatch({ type: "SET_ACTIVE" });
        if (durationRef.current) clearInterval(durationRef.current);
        durationRef.current = setInterval(
          () => dispatch({ type: "TICK_DURATION" }),
          1000,
        );
        // Media thật sự đã chạy — server bắt đầu tính thời lượng cuộc gọi từ báo cáo đầu tiên này.
        const connectedId = stateRef.current.callInfo?.callSessionId;
        if (connectedId && chatWsEnabled) {
          getSocket().emit("call:connected", { callSessionId: connectedId });
        }
      } else if (connState === "failed") {
        const s = stateRef.current;
        if (s.callInfo?.callSessionId && chatWsEnabled) {
          const socket = getSocket();
          if (s.callInfo.origin === "SESSION") {
            // Chỉ là trục trặc kỹ thuật, không phải kết thúc thật — rời phòng thay vì kết thúc với
            // bên kia; họ cứ chờ tiếp trong khi phía này có thể vào lại.
            socket.emit("call:leave_room", {
              callSessionId: s.callInfo.callSessionId,
            });
            toast.error("Kết nối gián đoạn. Vui lòng vào lại phòng.");
            doCleanup();
            return;
          }
          socket.emit("call:end", {
            callSessionId: s.callInfo.callSessionId,
            reason: "ice_failed",
          });
        }
        toast.error("Kết nối cuộc gọi thất bại");
        doCleanup();
      }
    },
    [],
  );

  const webrtc = useWebRTC(handleIceCandidate, handleConnectionStateChange);
  const webrtcRef = useRef(webrtc);
  webrtcRef.current = webrtc;

  const acceptInFlightForRef = useRef<string | null>(null);

  const doCleanup = useCallback(() => {
    clearInitiateWatchdog();
    acceptInFlightForRef.current = null;
    webrtcRef.current.cleanup();
    if (durationRef.current) {
      clearInterval(durationRef.current);
      durationRef.current = null;
    }
    dispatch({ type: "SET_IDLE" });
  }, [clearInitiateWatchdog]);

  // ── Socket listeners (đăng ký một lần) ─────────────────────
  useEffect(() => {
    if (!isAuthenticated || !chatWsEnabled) return;

    const socket = connectSocket();

    const onIncoming = (data: any) => {
      if (stateRef.current.uiState !== "idle") return;
      iceServersRef.current = data.iceServers || [];
      dispatch({
        type: "SET_INCOMING",
        payload: {
          callSessionId: data.callSessionId,
          callerId: data.callerId,
          calleeId: "",
          callerName: data.callerName,
          callType: data.callType,
          origin: data.origin,
          conversationId: data.conversationId,
          iceServers: data.iceServers,
        },
      });
    };

    const onInitiated = (data: any) => {
      clearInitiateWatchdog();
      // Người dùng đã cúp cuộc gọi này trước khi id của nó về: kết thúc nó trên server ngay, nếu không nó
      // vẫn đổ chuông bên kia và giữ tài khoản này ở trạng thái "bận" tới khi hết 30 s đổ chuông.
      const stillOrphaned = orphanedOutgoingRef.current.filter((at) => Date.now() - at < 40_000);
      orphanedOutgoingRef.current = stillOrphaned;
      if (stillOrphaned.length > 0 && data?.callSessionId) {
        orphanedOutgoingRef.current = stillOrphaned.slice(1);
        socket.emit("call:cancel", { callSessionId: data.callSessionId });
        return;
      }
      iceServersRef.current = data.iceServers || [];
      isCallerRef.current = data.isCaller ?? true;
      dispatch({ type: "UPDATE_CALL_SESSION_ID", payload: data.callSessionId });
      // Phòng SESSION mới tinh: đây là người đầu tiên (và hiện giờ duy nhất) trong phòng — hiện
      // màn "đang chờ bên kia" thay vì giao diện đổ chuông kiểu CHAT.
      if (stateRef.current.callInfo?.origin === "SESSION") {
        dispatch({ type: "SET_WAITING" });
      }
    };

    // Sự kiện lạc của một cuộc gọi mà phía này không còn tham gia (đã rời, hoặc chưa từng vào)
    // phải bị bỏ qua hoàn toàn. Thiếu bước này, BẤT KỲ call:offer/peer_rejoined nào tới socket
    // — socket vẫn kết nối rất lâu sau khi người dùng thoát giao diện cuộc gọi, vì rời phòng
    // SESSION không ngắt chính socket — sẽ âm thầm kéo họ quay lại "Connecting..." ngay khi
    // bên KIA vào (lại), dù phía NÀY chưa hề yêu cầu vào lại. doCleanup() đặt callInfo về null
    // ở mọi lần thoát thật (rời, cúp, lỗi), nên so với callSessionId ĐANG theo dõi chính là
    // "giờ tôi có còn thuộc cuộc gọi này không" — sự kiện cũ/không liên quan (id khác hoặc
    // không có id) thì không làm gì.
    const isRelevantCall = (callSessionId: string) =>
      stateRef.current.callInfo?.callSessionId === callSessionId;

    // Bên là caller của bản ghi (gửi lại) offer mỗi khi callee vào (lại) — lần bắt tay đầu tiên
    // (CHAT được chấp nhận, hoặc người thứ hai vào phòng SESSION) và mọi lần nối lại SESSION sau
    // đó đều đi qua đây, vì call:offer chỉ được phép đến từ callerId trong DB, không bao giờ
    // theo chiều ngược lại, kể cả giữa chừng.
    const sendFreshOffer = async (callSessionId: string) => {
      dispatch({ type: "SET_CONNECTING" });
      try {
        webrtcRef.current.createConnection(iceServersRef.current);
        const offer = await webrtcRef.current.createOffer();
        socket.emit("call:offer", { callSessionId, sdp: offer });
      } catch (err) {
        console.error("Failed to create offer:", err);
        giveUp(callSessionId, "webrtc_error");
        toast.error("Không thiết lập được kết nối cuộc gọi");
      }
    };

    // Lỗi WebRTC cục bộ không được kết thúc phòng SESSION với bên kia — chỉ cuộc gọi CHAT mới thật
    // sự kết thúc ở đây; cuộc gọi SESSION chỉ rời phòng (xem call:leave_room) để phía này có thể
    // thử vào lại mà không cắt bên kia.
    const giveUp = (callSessionId: string, reason: string) => {
      const isSession = stateRef.current.callInfo?.origin === "SESSION";
      socket.emit(isSession ? "call:leave_room" : "call:end", {
        callSessionId,
        ...(isSession ? {} : { reason }),
      });
      doCleanup();
    };

    // Caller nhận "accepted" (chỉ CHAT — phòng SESSION có tương đương là
    // call:existing/call:peer_rejoined bên dưới) → tạo PeerConnection + offer.
    const onAccepted = async (data: any) => {
      if (!isCallerRef.current || !isRelevantCall(data.callSessionId)) return;
      iceServersRef.current = data.iceServers || iceServersRef.current;
      await sendFreshOffer(data.callSessionId);
    };

    // Bên là callee của bản ghi nhận offer mỗi khi caller (gửi lại) — tạo PeerConnection + answer.
    // Nhận được offer nghĩa là bên kia đang có mặt ngay lúc này.
    const onOffer = async (data: any) => {
      if (isCallerRef.current || !isRelevantCall(data.callSessionId)) return;
      dispatch({ type: "SET_PEER_PRESENT", payload: true });
      dispatch({ type: "SET_CONNECTING" });
      try {
        webrtcRef.current.createConnection(iceServersRef.current);
        const answer = await webrtcRef.current.createAnswer(data.sdp);
        socket.emit("call:answer", {
          callSessionId: data.callSessionId,
          sdp: answer,
        });
      } catch (err) {
        console.error("Failed to create answer:", err);
        giveUp(data.callSessionId, "webrtc_error");
        toast.error("Không thiết lập được kết nối cuộc gọi");
      }
    };

    const onAnswer = async (data: any) => {
      if (!isRelevantCall(data.callSessionId)) return;
      try {
        await webrtcRef.current.setRemoteAnswer(data.sdp);
      } catch (err) {
        console.error("Failed to set remote answer:", err);
      }
    };

    const onIceCandidate = async (data: any) => {
      if (!isRelevantCall(data.callSessionId)) return;
      try {
        await webrtcRef.current.addIceCandidate(data.candidate);
      } catch (err) {
        console.error("Failed to add ICE candidate:", err);
      }
    };

    const onCallEnd = (data?: { callSessionId?: string }) => {
      if (data?.callSessionId && !isRelevantCall(data.callSessionId)) return;
      doCleanup();
    };

    const onMissed = (data?: { callSessionId?: string }) => {
      if (data?.callSessionId && !isRelevantCall(data.callSessionId)) return;
      const s = stateRef.current;
      if (s.callInfo?.origin === "SESSION") {
        toast.info(
          "Người còn lại chưa online trong buổi học. Vui lòng chờ hoặc thử lại sau.",
        );
      }
      doCleanup();
    };

    // Phòng cho buổi tập này đã tồn tại — hoặc là lần đầu bên thứ hai tới, hoặc là vào lại sau khi
    // chính người này đã rời/mất kết nối. Các trạng thái kết thúc nghĩa là bản ghi đã đóng (vd. job
    // dọn dẹp hoặc thao tác thủ công đã kết thúc nó) — không có gì để vào, xử lý như mọi lỗi khác.
    const onExisting = async (data: ExistingCallData) => {
      const { callSessionId, status, iceServers, isCaller } = data;
      if (["ENDED", "REJECTED", "CANCELLED", "MISSED", "FAILED"].includes(status)) {
        toast.error("Buổi học này đã kết thúc.");
        doCleanup();
        return;
      }
      isCallerRef.current = !!isCaller;
      iceServersRef.current = iceServers?.length ? iceServers : DEFAULT_ICE_SERVERS;
      dispatch({ type: "UPDATE_CALL_SESSION_ID", payload: callSessionId });
      dispatch({ type: "SET_PEER_PRESENT", payload: true });
      if (isCaller) {
        // Ta là caller của bản ghi, đang vào (lại) — chỉ caller mới được gửi offer, nên phải tự
        // thương lượng lại ngay chứ không đợi server báo gì.
        await sendFreshOffer(callSessionId);
      } else {
        // Ta là callee — server đã báo riêng cho caller (call:peer_rejoined) gửi offer mới cho ta;
        // chỉ cần chờ call:offer.
        dispatch({ type: "SET_CONNECTING" });
      }
    };

    // Chỉ phòng mở (SESSION): gửi cho caller của bản ghi khi callee vào (lại) — caller không có cách
    // nào khác để biết chuyện này. Quan trọng: cũng phải qua isRelevantCall, vì rời phòng SESSION
    // không ngắt socket (xem call:leave_room), nên caller đã tự rời — và đang rảnh — VẪN còn đăng ký ở
    // slot caller của bản ghi, nếu không sẽ bị âm thầm kéo lại "Connecting..." ngay khi bên kia vào
    // lại, dù chính họ chưa hề yêu cầu vào lại.
    const onPeerRejoined = async (data: any) => {
      if (!isCallerRef.current || !isRelevantCall(data.callSessionId)) return;
      dispatch({ type: "SET_PEER_PRESENT", payload: true });
      await sendFreshOffer(data.callSessionId);
    };

    // Chỉ phòng mở (SESSION): bên kia chủ động rời (hoặc kết nối của họ lỗi cục bộ) — phòng vẫn mở ở
    // phía ta. Chủ động đóng peer connection CỦA TA ở đây (không phải cả cuộc gọi — media cục bộ vẫn
    // chạy) quan trọng chứ không chỉ cho gọn: nếu để yên, RTCPeerConnection của phía này sẽ tự nhận
    // ra đầu bên kia đã mất và bắn connectionState "failed" sau vài giây, mà
    // handleConnectionStateChange sẽ hiểu nhầm là kết nối của CHÍNH phía này hỏng và rời/kết thúc
    // cuộc gọi sai ở phía chưa hề rời.
    const onPeerLeftRoom = (data: { callSessionId: string }) => {
      if (!isRelevantCall(data.callSessionId)) return;
      webrtcRef.current.closePeerConnection();
      dispatch({ type: "SET_PEER_PRESENT", payload: false });
    };

    // Cả CHAT lẫn SESSION: mất mạng, khác với việc chủ động rời. Chỉ đóng peer connection với cuộc gọi
    // SESSION (cùng lý do với onPeerLeftRoom ở trên) — bộ đếm ân hạn 30s của cuộc gọi CHAT đã tự kết
    // thúc nó phía server rồi, nên giữ nguyên hành vi cũ của CHAT.
    const onPeerDisconnected = (data: { callSessionId: string }) => {
      if (!isRelevantCall(data.callSessionId)) return;
      if (stateRef.current.callInfo?.origin === "SESSION") {
        webrtcRef.current.closePeerConnection();
      }
      dispatch({ type: "SET_PEER_PRESENT", payload: false });
    };
    const onPeerReconnected = (data: { callSessionId: string }) => {
      if (!isRelevantCall(data.callSessionId)) return;
      dispatch({ type: "SET_PEER_PRESENT", payload: true });
    };

    const onMediaToggled = (data: MediaToggledData) => {
      if (!isRelevantCall(data.callSessionId)) return;
      dispatch({
        type: "SET_REMOTE_MEDIA",
        payload: { kind: data.kind, enabled: data.enabled },
      });
    };

    const onError = (data: CallErrorData) => {
      clearInitiateWatchdog();
      // Server đã từ chối call:initiate bị bỏ dở, nên không còn gì để huỷ.
      orphanedOutgoingRef.current = [];
      const isTokenError =
        data.message?.includes("token") || data.message?.includes("join");
      toast.error(
        isTokenError
          ? "Phiên tham gia không hợp lệ hoặc đã hết hạn. Vui lòng bấm tham gia lại."
          : data.message || "Cuộc gọi gặp lỗi, vui lòng thử lại",
      );
      doCleanup();
    };

    socket.on("call:incoming", onIncoming);
    socket.on("call:initiated", onInitiated);
    socket.on("call:accepted", onAccepted);
    socket.on("call:offer", onOffer);
    socket.on("call:answer", onAnswer);
    socket.on("call:ice_candidate", onIceCandidate);
    socket.on("call:rejected", onCallEnd);
    socket.on("call:cancelled", onCallEnd);
    socket.on("call:ended", onCallEnd);
    socket.on("call:missed", onMissed);
    socket.on("call:failed", onCallEnd);
    socket.on("call:accepted_elsewhere", onCallEnd);
    socket.on("call:existing", onExisting);
    socket.on("call:peer_rejoined", onPeerRejoined);
    socket.on("call:peer_left_room", onPeerLeftRoom);
    socket.on("call:peer_disconnected", onPeerDisconnected);
    socket.on("call:peer_reconnected", onPeerReconnected);
    socket.on("call:media_toggled", onMediaToggled);
    socket.on("call:error", onError);

    // Cuộc gọi đổ chuông lúc socket này đang mất (hoặc trước khi listener tồn tại) vẫn "đang đổ chuông"
    // trên server trong 30 s; hỏi lại ở mọi lần (re)connect, và một lần ngay bây giờ nếu socket đã sẵn sàng.
    const onConnect = () => socket.emit("call:sync");
    socket.on("connect", onConnect);
    if (socket.connected) onConnect();

    return () => {
      socket.off("connect", onConnect);
      socket.off("call:incoming", onIncoming);
      socket.off("call:initiated", onInitiated);
      socket.off("call:accepted", onAccepted);
      socket.off("call:offer", onOffer);
      socket.off("call:answer", onAnswer);
      socket.off("call:ice_candidate", onIceCandidate);
      socket.off("call:rejected", onCallEnd);
      socket.off("call:cancelled", onCallEnd);
      socket.off("call:ended", onCallEnd);
      socket.off("call:missed", onMissed);
      socket.off("call:failed", onCallEnd);
      socket.off("call:accepted_elsewhere", onCallEnd);
      socket.off("call:existing", onExisting);
      socket.off("call:peer_rejoined", onPeerRejoined);
      socket.off("call:peer_left_room", onPeerLeftRoom);
      socket.off("call:peer_disconnected", onPeerDisconnected);
      socket.off("call:peer_reconnected", onPeerReconnected);
      socket.off("call:media_toggled", onMediaToggled);
      socket.off("call:error", onError);
    };
  }, [isAuthenticated, chatWsEnabled, doCleanup, clearInitiateWatchdog]);

  // ── Actions (lấy media trong ngữ cảnh cú bấm, RỒI mới phát tín hiệu) ──

  const initiateCall = useCallback(
    async (calleeId: string, callType: CallType, conversationId: string, peerName?: string) => {
      if (stateRef.current.uiState !== "idle") return;
      if (!chatWsEnabled) {
        showRealtimeDisabled();
        return;
      }

      // 1. Acquire media FIRST (user gesture context = click)
      if (!navigator.mediaDevices?.getUserMedia) {
        toast.error("Trình duyệt không hỗ trợ micro/camera hoặc cần chạy trên HTTPS/localhost");
        return;
      }
      // ND-08: emit trên socket chưa kết nối chỉ bị xếp hàng chờ. Người gọi từng thấy "Đang gọi..." suốt thời
      // gian đổ chuông trong khi callee chưa hề được hỏi. Báo ngay từ đầu và nối lại thay vì để vậy.
      const readySocket = connectSocket();
      if (!readySocket.connected) {
        toast.error("Chưa kết nối được máy chủ cuộc gọi. Vui lòng thử lại sau vài giây.");
        return;
      }
      try {
        const stream = await acquireWithPermissionRetry(() => webrtcRef.current.acquireMedia(callType));
        warnIfVideoUnavailable(stream, callType);
      } catch (err: any) {
        console.error("getUserMedia failed:", err?.name, err?.message, err);
        toast.error("Không truy cập được micro/camera. Vui lòng kiểm tra quyền của trình duyệt.");
        return;
      }

      // 2. Now emit socket event
      const socket = connectSocket();
      isCallerRef.current = true;

      dispatch({
        type: "SET_OUTGOING",
        payload: {
          callSessionId: "",
          callerId: "",
          calleeId,
          callType,
          origin: "CHAT",
          conversationId,
          calleeName: peerName,
        },
      });

      socket.emit("call:initiate", {
        calleeId,
        callType,
        conversationId,
        origin: "CHAT",
      });

      // Server xác nhận bằng call:initiated (hoặc từ chối bằng call:error) trong chốc lát. Không có trả lời
      // sau 10 s nghĩa là yêu cầu chưa hề tới nơi: ngừng giả vờ đang đổ chuông, và huỷ nó nếu nó tới muộn.
      clearInitiateWatchdog();
      initiateWatchdogRef.current = setTimeout(() => {
        initiateWatchdogRef.current = null;
        const s = stateRef.current;
        if (s.uiState === "outgoing" && !s.callInfo?.callSessionId) {
          orphanedOutgoingRef.current = [...orphanedOutgoingRef.current, Date.now()];
          toast.error("Không bắt đầu được cuộc gọi. Kiểm tra kết nối rồi thử lại.");
          doCleanup();
        }
      }, 10_000);
    },
    [chatWsEnabled, showRealtimeDisabled, clearInitiateWatchdog, doCleanup],
  );

  // Phòng mở (SESSION): lấy media để tự xem hình mình và hiện màn xem trước mic/cam — giống
  // Meet/Teams, chưa báo gì cho bên kia, và người dùng vẫn có thể tắt mic/cam của mình trước khi
  // vào (toggleMute/toggleVideo đã chạy được trên các track đã lấy, không cần cơ chế riêng).
  const startSessionPreview = useCallback(
    async (session: PendingSessionJoin): Promise<void> => {
      if (stateRef.current.uiState !== "idle") return;
      if (!chatWsEnabled) {
        showRealtimeDisabled();
        return;
      }
      if (!navigator.mediaDevices?.getUserMedia) {
        toast.error(
          "Trình duyệt không hỗ trợ camera/micro hoặc cần chạy trên HTTPS/localhost",
        );
        return;
      }
      try {
        const stream = await acquireWithPermissionRetry(() => webrtcRef.current.acquireMedia("VIDEO"));
        warnIfVideoUnavailable(stream, "VIDEO");
      } catch (err: any) {
        toast.error(
          "Không thể truy cập camera/micro. Vui lòng kiểm tra quyền trình duyệt.",
        );
        return;
      }

      pendingJoinRef.current = session;
      dispatch({
        type: "SET_PREVIEW",
        payload: {
          callSessionId: "",
          callerId: "",
          calleeId: session.otherUserId,
          callType: "VIDEO",
          origin: "SESSION",
          conversationId: "",
          coachingSessionId: session.id,
          roomClosesAt: session.roomClosesAt,
        },
      });
    },
    [chatWsEnabled, showRealtimeDisabled],
  );

  // Bước "vào phòng" thật sự — media đã lấy từ lúc xem trước nên chỉ còn phát tín hiệu.
  // call:initiated (phòng mới) hoặc call:existing (đã có người) sẽ đưa tiếp từ đây.
  const confirmJoinFromPreview = useCallback(() => {
    const s = stateRef.current;
    const pending = pendingJoinRef.current;
    if (s.uiState !== "preview" || !s.callInfo || !pending) return;

    const socket = connectSocket();
    isCallerRef.current = true; // sẽ được sửa theo isCaller của call:existing nếu phòng đã có người
    dispatch({ type: "SET_WAITING" });
    socket.emit("call:initiate", {
      calleeId: s.callInfo.calleeId,
      callType: "VIDEO",
      origin: "SESSION",
      coachingSessionId: pending.id,
      joinToken: pending.joinToken,
    });
  }, []);

  // Thoát màn xem trước — chưa phát tín hiệu gì nên chỉ cần dọn cục bộ.
  const cancelPreview = useCallback(() => {
    pendingJoinRef.current = null;
    doCleanup();
  }, [doCleanup]);

  const acceptCall = useCallback(async () => {
    const s = stateRef.current;
    if (!s.callInfo?.callSessionId) return;
    // Cú bấm thứ hai khi cú đầu còn đang lấy media (hoặc đã gửi call:accept) không được chạy lại phần thiết lập:
    // call:accept thứ hai sẽ thua chính ta trong cuộc đua "accept đầu tiên thắng" của server.
    if (acceptInFlightForRef.current === s.callInfo.callSessionId) return;
    acceptInFlightForRef.current = s.callInfo.callSessionId;
    if (!chatWsEnabled) {
      doCleanup();
      return;
    }

    // 1. Acquire media FIRST (user gesture context = click)
    if (!navigator.mediaDevices?.getUserMedia) {
      toast.error("Trình duyệt không hỗ trợ micro/camera hoặc cần chạy trên HTTPS/localhost");
      doCleanup();
      return;
    }
    try {
      const callType = s.callInfo.callType || "VOICE";
      const stream = await acquireWithPermissionRetry(() => webrtcRef.current.acquireMedia(callType));
      warnIfVideoUnavailable(stream, callType);
    } catch (err: any) {
      console.error("getUserMedia failed:", err?.name, err?.message, err);
      toast.error("Không truy cập được micro/camera. Vui lòng kiểm tra quyền của trình duyệt.");

      // Từ chối cuộc gọi vì ta không nhận được (không lấy được micro/camera)
      const socket = connectSocket();
      socket.emit("call:reject", { callSessionId: s.callInfo.callSessionId });
      doCleanup();
      return;
    }

    // 2. Now accept on server
    isCallerRef.current = false;
    const socket = connectSocket();
    socket.emit("call:accept", { callSessionId: s.callInfo.callSessionId });
  }, [chatWsEnabled, doCleanup]);

  const rejectCall = useCallback(() => {
    const s = stateRef.current;
    if (!s.callInfo?.callSessionId) return;
    if (!chatWsEnabled) {
      doCleanup();
      return;
    }
    const socket = connectSocket();
    socket.emit("call:reject", { callSessionId: s.callInfo.callSessionId });
    doCleanup();
  }, [chatWsEnabled, doCleanup]);

  const cancelCall = useCallback(() => {
    const s = stateRef.current;
    if (!chatWsEnabled) {
      doCleanup();
      return;
    }
    if (s.callInfo?.callSessionId) {
      const socket = connectSocket();
      socket.emit("call:cancel", { callSessionId: s.callInfo.callSessionId });
    } else if (s.uiState === "outgoing" && s.callInfo?.origin === "CHAT") {
      // Cúp trước khi server cho biết đây là cuộc gọi nào: huỷ nó ngay khi call:initiated nêu tên id.
      orphanedOutgoingRef.current = [...orphanedOutgoingRef.current, Date.now()];
    }
    doCleanup();
  }, [chatWsEnabled, doCleanup]);

  // Kết thúc cuộc gọi CHAT cho cả hai bên. Với phòng mở SESSION, "kết thúc" không phải việc bên nào
  // làm với bên kia được — hàm này chỉ RỜI phòng (xem doc comment của call:leave_room): bên kia chỉ
  // được báo và tiếp tục chờ, còn phòng tự đóng theo lịch riêng của nó, qua job dọn phòng của user-service.
  const endCall = useCallback(() => {
    const s = stateRef.current;
    if (!s.callInfo?.callSessionId) return;
    if (!chatWsEnabled) {
      doCleanup();
      return;
    }
    const socket = connectSocket();
    if (s.callInfo.origin === "SESSION") {
      socket.emit("call:leave_room", { callSessionId: s.callInfo.callSessionId });
    } else {
      socket.emit("call:end", { callSessionId: s.callInfo.callSessionId });
    }
    doCleanup();
  }, [chatWsEnabled, doCleanup]);

  const toggleMute = useCallback(() => {
    const newMuted = webrtcRef.current.toggleMute();
    dispatch({ type: "TOGGLE_MUTE", payload: newMuted });

    const s = stateRef.current;
    if (chatWsEnabled && s.callInfo?.callSessionId) {
      const socket = getSocket();
      socket.emit("call:media_toggle", {
        callSessionId: s.callInfo.callSessionId,
        kind: "audio",
        enabled: !newMuted,
      });
    }
  }, [chatWsEnabled]);

  const toggleVideo = useCallback(() => {
    const newOff = webrtcRef.current.toggleVideo();
    dispatch({ type: "TOGGLE_VIDEO", payload: newOff });

    const s = stateRef.current;
    if (chatWsEnabled && s.callInfo?.callSessionId) {
      const socket = getSocket();
      socket.emit("call:media_toggle", {
        callSessionId: s.callInfo.callSessionId,
        kind: "video",
        enabled: !newOff,
      });
    }
  }, [chatWsEnabled]);

  return (
    <CallContext.Provider
      value={{
        state,
        initiateCall,
        startSessionPreview,
        confirmJoinFromPreview,
        cancelPreview,
        acceptCall,
        rejectCall,
        cancelCall,
        endCall,
        toggleMute,
        toggleVideo,
        localStream: webrtc.localStream,
        remoteStream: webrtc.remoteStream,
      }}
    >
      {children}
    </CallContext.Provider>
  );
}
