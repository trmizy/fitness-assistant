import { useRef, useCallback, useEffect, useState } from "react";

export interface WebRTCHandle {
  /** Lấy mic/camera — phải gọi từ thao tác của người dùng (click handler) */
  acquireMedia: (callType: "VOICE" | "VIDEO") => Promise<MediaStream>;
  /** Tạo RTCPeerConnection với ICE servers + stream đã lấy trước đó */
  createConnection: (iceServers: RTCIceServer[]) => RTCPeerConnection;
  createOffer: () => Promise<RTCSessionDescriptionInit>;
  createAnswer: (
    offerSdp: RTCSessionDescriptionInit,
  ) => Promise<RTCSessionDescriptionInit>;
  setRemoteAnswer: (answerSdp: RTCSessionDescriptionInit) => Promise<void>;
  addIceCandidate: (candidate: RTCIceCandidateInit) => Promise<void>;
  toggleMute: () => boolean;
  toggleVideo: () => boolean;
  /** Phòng mở (SESSION): chỉ đóng peer connection (khi bên kia rời/rớt mạng), giữ media cục bộ
   * chạy tiếp — xem doc comment ở phần cài đặt. */
  closePeerConnection: () => void;
  cleanup: () => void;
  localStream: MediaStream | null;
  remoteStream: MediaStream;
}

export function useWebRTC(
  onIceCandidate: (candidate: RTCIceCandidate) => void,
  onConnectionStateChange?: (state: RTCPeerConnectionState) => void,
): WebRTCHandle {
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const remoteStreamRef = useRef<MediaStream>(new MediaStream());
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remoteStream] = useState<MediaStream>(() => remoteStreamRef.current);
  const iceQueueRef = useRef<RTCIceCandidateInit[]>([]);

  const onIceCandidateRef = useRef(onIceCandidate);
  onIceCandidateRef.current = onIceCandidate;
  const onConnStateRef = useRef(onConnectionStateChange);
  onConnStateRef.current = onConnectionStateChange;

  /**
   * Bước 1: lấy media — PHẢI gọi từ thao tác của người dùng (click).
   *
   * BUG FIX: cuộc gọi VIDEO từng xin {audio: true, video: true} trong một lần getUserMedia —
   * nếu camera thiếu/hỏng/đang bị dùng (NotFoundError, NotReadableError, OverconstrainedError, ...),
   * trình duyệt từ chối CẢ yêu cầu, kể cả mic vẫn tốt, và nơi gọi (CallContext) không cho người dùng
   * vào phòng. Báo cáo thực tế: PT có webcam hỏng không vào được buổi tập của chính mình. Tắt camera
   * vốn là trạng thái được hỗ trợ đầy đủ giữa cuộc gọi (toggleVideo, phát qua call:media_toggled) —
   * cách sửa chỉ là đi tới đúng trạng thái đó khi camera chưa từng chạy, thay vì làm hỏng việc vào
   * phòng. Chỉ mic hỏng thật (thứ buổi online không thể thiếu) mới vẫn chặn việc vào.
   */
  const acquireMedia = useCallback(async (callType: "VOICE" | "VIDEO") => {
    // Dừng các track đang có
    localStreamRef.current?.getTracks().forEach((t) => t.stop());

    let stream: MediaStream;
    if (callType === "VIDEO") {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
      } catch {
        // Camera lỗi — thử lại chỉ âm thanh thay vì làm hỏng cả việc vào phòng. Nếu mic CŨNG lỗi
        // thì lần gọi thứ hai này ném lỗi thật và catch của nơi gọi sẽ xử lý.
        stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      }
    } else {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    }
    localStreamRef.current = stream;
    setLocalStream(stream);
    return stream;
  }, []);

  /** Bước 2: tạo PeerConnection — có thể gọi từ handler của socket */
  const createConnection = useCallback((iceServers: RTCIceServer[]) => {
    pcRef.current?.close();

    // Nối lại phòng mở gọi hàm này lần thứ hai (thứ ba...) trên CÙNG một instance hook.
    // Các track còn trong remoteStream dùng chung thuộc về connection đã đóng ở trên và sẽ không
    // nhận thêm frame nào — nếu không xoá, khung hình cũ sẽ đứng yên mãi cạnh track mới khi
    // connection mới lên.
    remoteStreamRef.current.getTracks().forEach((t) => {
      remoteStreamRef.current.removeTrack(t);
      t.stop();
    });

    const pc = new RTCPeerConnection({ iceServers });
    pcRef.current = pc;

    // Thêm track cục bộ (đã lấy qua acquireMedia)
    const stream = localStreamRef.current;
    if (stream) {
      for (const track of stream.getTracks()) {
        pc.addTrack(track, stream);
      }
    }

    pc.ontrack = (event) => {
      for (const track of event.streams[0]?.getTracks() || []) {
        remoteStreamRef.current.addTrack(track);
      }
    };

    pc.onicecandidate = (event) => {
      if (event.candidate) onIceCandidateRef.current(event.candidate);
    };

    pc.onconnectionstatechange = () => {
      onConnStateRef.current?.(pc.connectionState);
    };

    return pc;
  }, []);

  const createOffer = useCallback(async () => {
    const pc = pcRef.current;
    if (!pc) throw new Error("PeerConnection not initialized");
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    return offer;
  }, []);

  const createAnswer = useCallback(
    async (offerSdp: RTCSessionDescriptionInit) => {
      const pc = pcRef.current;
      if (!pc) throw new Error("PeerConnection not initialized");
      await pc.setRemoteDescription(new RTCSessionDescription(offerSdp));
      // Process queued candidates
      for (const candidate of iceQueueRef.current) {
        await pc.addIceCandidate(new RTCIceCandidate(candidate)).catch(console.error);
      }
      iceQueueRef.current = [];
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      return answer;
    },
    [],
  );

  const setRemoteAnswer = useCallback(
    async (answerSdp: RTCSessionDescriptionInit) => {
      const pc = pcRef.current;
      if (!pc) return;
      await pc.setRemoteDescription(new RTCSessionDescription(answerSdp));
      // Process queued candidates
      for (const candidate of iceQueueRef.current) {
        await pc.addIceCandidate(new RTCIceCandidate(candidate)).catch(console.error);
      }
      iceQueueRef.current = [];
    },
    [],
  );

  const addIceCandidate = useCallback(
    async (candidate: RTCIceCandidateInit) => {
      const pc = pcRef.current;
      if (!pc || !pc.remoteDescription) {
        iceQueueRef.current.push(candidate);
        return;
      }
      await pc.addIceCandidate(new RTCIceCandidate(candidate)).catch(console.error);
    },
    [],
  );

  const toggleMute = useCallback(() => {
    const track = localStreamRef.current?.getAudioTracks()[0];
    if (!track) return false;
    track.enabled = !track.enabled;
    return !track.enabled;
  }, []);

  const toggleVideo = useCallback(() => {
    const track = localStreamRef.current?.getVideoTracks()[0];
    if (!track) return false;
    track.enabled = !track.enabled;
    return !track.enabled;
  }, []);

  /**
   * Phòng mở (SESSION): CHỈ đóng peer connection tới người vừa rời — media cục bộ (xem trước
   * camera/mic) vẫn chạy nên giao diện phía này giữ nguyên. Đóng ở đây cố ý bắn connectionState
   * "closed", không bao giờ "failed" — nơi gọi (onPeerLeftRoom/onPeerDisconnected của CallContext)
   * dùng đúng mục đích này để việc bên kia rời không bị hiểu nhầm, vài giây sau, là kết nối của
   * CHÍNH phía này hỏng (sẽ làm kết thúc sai cuộc gọi ở phía còn ở lại).
   */
  const closePeerConnection = useCallback(() => {
    pcRef.current?.close();
    pcRef.current = null;
    remoteStreamRef.current.getTracks().forEach((t) => {
      remoteStreamRef.current.removeTrack(t);
      t.stop();
    });
    iceQueueRef.current = [];
  }, []);

  const cleanup = useCallback(() => {
    localStreamRef.current?.getTracks().forEach((t) => t.stop());
    localStreamRef.current = null;
    setLocalStream(null);

    pcRef.current?.close();
    pcRef.current = null;

    remoteStreamRef.current.getTracks().forEach((t) => {
      remoteStreamRef.current.removeTrack(t);
      t.stop();
    });
    iceQueueRef.current = [];
  }, []);

  useEffect(
    () => () => {
      cleanup();
    },
    [cleanup],
  );

  return {
    localStream,
    remoteStream,
    acquireMedia,
    createConnection,
    createOffer,
    createAnswer,
    setRemoteAnswer,
    addIceCandidate,
    toggleMute,
    toggleVideo,
    closePeerConnection,
    cleanup,
  };
}
