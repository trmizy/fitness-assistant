import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { AppState } from "react-native";
import type { Socket } from "socket.io-client";

import { connectSocket, disconnectSocket, getSocket } from "../realtime/socketClient";
import { isRealtimeEnabled } from "../config/serverUrl";
import type { RealtimeConnectionStatus } from "../realtime/events";
import { useApp } from "./AppContext";

type SocketContextValue = {
  socket: Socket | null;
  status: RealtimeConnectionStatus;
  connected: boolean;
  reconnect: () => void;
};

const SocketContext = createContext<SocketContextValue | undefined>(undefined);

/**
 * Giữ socket realtime của gateway mở suốt khi còn phiên. Port từ `context/SocketContext.tsx` của web:
 * kết nối khi đã đăng nhập (và realtime được bật), ngắt khi đăng xuất.
 *
 * Phát hiện thiếu ở bước kiểm tra "socket xác nhận sống" của Phase 5: Phase 2 đã port socket chat
 * (`services/socket.ts`) nhưng chưa port provider này, nên app mobile hoàn toàn không mở kết nối realtime.
 * Đây là port cho đủ tính năng như web, không phải hành vi mới.
 *
 * Phần riêng của mobile (MOBILE_PLATFORM_ADAPTERS.md §8): Android đóng socket của app bị bỏ ở nền, và timer
 * reconnect của socket.io không chạy khi process bị đóng băng, nên khi quay lại foreground phải chủ động
 * nối lại thay vì giả định kết nối còn sống.
 */
export function SocketProvider({ children }: { children: ReactNode }) {
  const { isAuthenticated } = useApp();
  const [socket, setSocket] = useState<Socket | null>(null);
  const [status, setStatus] = useState<RealtimeConnectionStatus>("idle");
  const realtimeEnabled = isRealtimeEnabled();

  useEffect(() => {
    if (!isAuthenticated || !realtimeEnabled) {
      disconnectSocket();
      setSocket(null);
      setStatus("idle");
      return;
    }

    const current = connectSocket();
    setSocket(current);
    setStatus(current.connected ? "connected" : "connecting");

    const handleConnect = () => {
      console.info("[socket] connected", current.id);
      setStatus("connected");
    };
    const handleDisconnect = (reason: string) => {
      console.warn("[socket] disconnected:", reason);
      setStatus("disconnected");
    };
    const handleConnectError = (err: Error) => {
      // In lý do lỗi là cách duy nhất để chẩn đoán lỗi transport/auth khi không gắn debugger; nếu không
      // socket chỉ lặng lẽ thử lại ở nền.
      console.error("[socket] connect_error:", err.message);
      setStatus("error");
    };
    const handleReconnectAttempt = () => setStatus("connecting");

    current.on("connect", handleConnect);
    current.on("disconnect", handleDisconnect);
    current.on("connect_error", handleConnectError);
    current.io.on("reconnect_attempt", handleReconnectAttempt);

    const appStateSub = AppState.addEventListener("change", (next) => {
      if (next === "active" && !current.connected) {
        connectSocket();
      }
    });

    return () => {
      current.off("connect", handleConnect);
      current.off("disconnect", handleDisconnect);
      current.off("connect_error", handleConnectError);
      current.io.off("reconnect_attempt", handleReconnectAttempt);
      appStateSub.remove();
    };
  }, [isAuthenticated, realtimeEnabled]);

  const value = useMemo<SocketContextValue>(
    () => ({
      socket,
      status,
      connected: status === "connected",
      reconnect: () => {
        if (!realtimeEnabled) {
          setSocket(null);
          setStatus("idle");
          return;
        }
        setSocket(connectSocket());
        setStatus(getSocket().connected ? "connected" : "connecting");
      },
    }),
    [socket, status, realtimeEnabled],
  );

  return <SocketContext.Provider value={value}>{children}</SocketContext.Provider>;
}

export function useSocketContext() {
  const value = useContext(SocketContext);
  if (!value) {
    throw new Error("useSocketContext must be used inside SocketProvider");
  }
  return value;
}
