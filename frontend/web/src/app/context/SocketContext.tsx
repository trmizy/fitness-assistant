import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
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
 * Giữ kết nối realtime (socket của gateway, xem realtime/socketClient.ts) theo trạng thái đăng nhập:
 * chưa đăng nhập hoặc tắt realtime thì ngắt socket; đăng nhập thì nối lại. Socket dùng chung cho
 * thông báo/chat realtime. Đăng xuất thì ngắt socket; đăng nhập (kể cả tài khoản khác) thì nối lại và
 * handshake lấy token hiện tại từ tokenStore (xem `auth` trong socketClient.ts), không dùng lại token cũ.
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
      // Trước đây connect_error nuốt mất lý do thật — log ra là cách duy nhất để chẩn đoán lỗi
      // transport/CORS/auth khi không gắn debugger, vì socket tự retry âm thầm ở nền.
      console.error("[socket] connect_error:", err.message, err);
      setStatus("error");
    };
    const handleReconnectAttempt = () => setStatus("connecting");

    current.on("connect", handleConnect);
    current.on("disconnect", handleDisconnect);
    current.on("connect_error", handleConnectError);
    current.io.on("reconnect_attempt", handleReconnectAttempt);

    return () => {
      current.off("connect", handleConnect);
      current.off("disconnect", handleDisconnect);
      current.off("connect_error", handleConnectError);
      current.io.off("reconnect_attempt", handleReconnectAttempt);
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

  return (
    <SocketContext.Provider value={value}>{children}</SocketContext.Provider>
  );
}

export function useSocketContext() {
  const value = useContext(SocketContext);
  if (!value) {
    throw new Error("useSocketContext must be used inside SocketProvider");
  }
  return value;
}
