import { io, Socket } from "socket.io-client";
import { chatSocketTarget } from "../config/serverUrl";
import { ensureFreshAccessToken } from "./session";
import { tokenStore } from "./tokenStore";
import { answerTokenRequest } from "./socketTokenAuth";

// Empty string = same-origin (current page), proxied by Vite in dev under
// "/chat-socket.io" (see vite.config.ts) to chat-service's real
// "/socket.io" path — a distinct proxy path is needed because chat-service
// runs a SEPARATE Socket.IO server from the gateway's, and both default to
// the same "/socket.io" path, which would otherwise collide on one origin.
// Set VITE_CHAT_WS_URL to an absolute URL to bypass the proxy and connect
// directly to chat-service, which still expects its own real "/socket.io"
// path in that case.
// A stored runtime override (in-app "Cấu hình máy chủ") routes chat through the
// gateway's "/chat-socket.io" proxy so a tunnel only needs ONE public URL — see
// config/serverUrl.ts.
//
// Evaluated lazily inside getSocket() (not at module load) so it picks up
// serverUrl.ts's fetched /runtime-config.json once that resolves, instead of
// freezing on the build-time value the instant this module is first imported.
let socket: Socket | null = null;

export function getSocket(): Socket {
  if (!socket) {
    const { url: CHAT_WS_URL, path: CHAT_WS_PATH } = chatSocketTarget();
    socket = io(CHAT_WS_URL, {
      path: CHAT_WS_PATH,
      // Same reasoning as the gateway socket: refresh first, so a reconnect after a long
      // pause does not hand chat-service an expired token and then keep retrying with it.
      auth: async (cb) => {
        // A failed refresh must still answer the handshake (with whatever token there is): a callback that
        // is never called leaves the socket "connecting" forever and no later attempt is ever made.
        try {
          await ensureFreshAccessToken();
        } catch {
          /* fall through with the stored token; the server decides */
        }
        // Vòng 4 / Phase D3 — tokenStore is fresh right after the await above.
        cb({ token: tokenStore.get() });
      },
      autoConnect: false,
      // Voice/video call signaling still runs on chat-service until the call
      // service is moved behind the gateway socket.
      transports: ["websocket"],
      // Never give up: after 5 failed attempts the socket used to stay dead until a page reload, and a dead
      // call socket means "B calls A and A never rings" (ND-08). The default back-off caps at 5 s.
      reconnectionAttempts: Infinity,
      timeout: 5000,
    });
    // CALL-01: chat-service asks for a live token when its handshake copy has expired (see socketTokenAuth.ts).
    socket.on("auth:request_token", (ack: unknown) => {
      void answerTokenRequest(ack, { ensureFresh: ensureFreshAccessToken, readToken: () => tokenStore.get() });
    });
    // The server cuts a socket whose token it refused or could not renew (socket.io never auto-reconnects after a
    // server-side disconnect): try once with a freshly refreshed token. A dead session is refused again at the handshake.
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
