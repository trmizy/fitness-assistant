import { Preferences } from "../services/storage";

/**
 * Địa chỉ server lúc chạy. Port từ config/serverUrl.ts của web, cùng thứ tự ưu tiên:
 *
 *     địa chỉ người dùng tự đặt (lưu trong storage)  >  biến env lúc build  >  mặc định
 *
 * Có hai điểm khác web, đều do nền tảng bắt buộc:
 *
 * 1. **Không có same-origin.** Web mặc định dùng đường dẫn tương đối "/api", Vite dev server proxy tới gateway
 *    (và bỏ tiền tố; route của gateway là "/auth/login", KHÔNG phải "/api/auth/login"). App native không có
 *    origin nào để "cùng", nên mặc định phải là URL tuyệt đối trỏ thẳng vào gateway, không có tiền tố /api.
 *
 * 2. **Đọc là đồng bộ, còn storage thì không.** Web đọc localStorage đồng bộ trong `apiBaseUrl()`, hàm mà api.ts
 *    gọi ngay lúc load module. AsyncStorage không có đọc đồng bộ nên địa chỉ đã lưu được sao vào một cache cấp
 *    module, do `loadServerOverride()` nạp một lần lúc khởi động, trước request đầu tiên. api.ts đăng ký nghe
 *    thay đổi (xem `onServerUrlChange`) và trỏ lại các axios instance đang chạy, vì khác web, app native không tự
 *    reload để nhận địa chỉ mới.
 */

const STORAGE_KEY = "serverUrl";

/**
 * 10.0.2.2 là bí danh của emulator Android cho loopback của máy chủ (máy dev), nên emulator mặc định
 * tới được gateway chạy trên máy dev mà không cần cấu hình. Máy thật trong LAN cần trỏ EXPO_PUBLIC_API_URL
 * (hoặc địa chỉ tự đặt trong app) tới địa chỉ LAN của máy chủ.
 */
const DEFAULT_GATEWAY_URL = "http://10.0.2.2:3000";

/**
 * Expo chỉ thay EXPO_PUBLIC_* lúc build khi viết đúng dạng literal `process.env.EXPO_PUBLIC_X`;
 * `process.env[key]` động sẽ đọc ra object rỗng trong bản release. Lỗi này từng làm mất lặng lẽ mọi cờ build
 * ở release (realtime/chat luôn tắt dù build APK thế nào; ở dev thì không thấy vì mặc định theo __DEV__).
 * Vì vậy mỗi key được đọc tĩnh, bọc trong getter để test vẫn đặt được process.env lúc chạy.
 */
const ENV_READERS: Record<string, () => string | undefined> = {
  EXPO_PUBLIC_API_URL: () => process.env.EXPO_PUBLIC_API_URL,
  EXPO_PUBLIC_AI_STREAM_URL: () => process.env.EXPO_PUBLIC_AI_STREAM_URL,
  EXPO_PUBLIC_SOCKET_URL: () => process.env.EXPO_PUBLIC_SOCKET_URL,
  EXPO_PUBLIC_CHAT_WS_URL: () => process.env.EXPO_PUBLIC_CHAT_WS_URL,
  EXPO_PUBLIC_ENABLE_REALTIME: () => process.env.EXPO_PUBLIC_ENABLE_REALTIME,
  EXPO_PUBLIC_ENABLE_CHAT: () => process.env.EXPO_PUBLIC_ENABLE_CHAT,
  EXPO_PUBLIC_ENABLE_CHAT_WS: () => process.env.EXPO_PUBLIC_ENABLE_CHAT_WS,
};

function env(key: string): string {
  return ENV_READERS[key]?.()?.trim() || "";
}

function envFlag(key: string, defaultValue: boolean): boolean {
  const value = env(key).toLowerCase();
  if (!value) return defaultValue;
  return ["1", "true", "yes", "on"].includes(value);
}

function isDevBuild(): boolean {
  return __DEV__;
}

/** Bỏ dấu "/" cuối để nối path an toàn, và bổ sung giao thức nếu thiếu. */
function normalize(url: string): string {
  let clean = url.trim().replace(/\/+$/, "");
  if (clean && !clean.startsWith("http://") && !clean.startsWith("https://")) {
    // IP/hostname nội bộ mặc định http, còn lại (tunnel, production) mặc định https
    if (/^(localhost|127\.0\.0\.1|10\.0\.2\.2|\d+\.\d+\.\d+\.\d+)/.test(clean)) {
      clean = "http://" + clean;
    } else {
      clean = "https://" + clean;
    }
  }
  return clean;
}

const SERVER_URL_RE = /^https?:\/\/[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d{1,5})?(\/[^\s]*)?$/i;

/**
 * Lý do một địa chỉ server do người dùng gõ không dùng được, hoặc null nếu dùng được. Trước đây lưu là
 * nhận mọi thứ: gõ thừa một ký tự trước link dán vào sẽ lưu "https://lhttps://…" và mọi request sau đó lỗi mà
 * không có gì chỉ ra địa chỉ sai (máy thật, 6/10). `allowHttp` là false ở bản release, vì cấu hình mạng của
 * nó chặn cleartext, địa chỉ http:// ở đó chắc chắn không kết nối được.
 */
export function serverUrlError(input: string, allowHttp: boolean = isDevBuild()): string | null {
  const clean = normalize(input);
  if (!clean) return null; // rỗng = quay về mặc định của bản build
  if (!SERVER_URL_RE.test(clean) || clean.indexOf("://", 8) !== -1) {
    return "Địa chỉ không hợp lệ. Ví dụ đúng: https://ten-mien.trycloudflare.com";
  }
  if (!allowHttp && clean.startsWith("http://")) {
    return "Bản phát hành chỉ kết nối được địa chỉ https://";
  }
  return null;
}

// Bản sao đồng bộ của địa chỉ đã lưu, xem comment đầu file.
let overrideCache = "";

type ChangeListener = (baseUrl: string) => void;
const changeListeners = new Set<ChangeListener>();

/** api.ts đăng ký ở đây để địa chỉ mới lưu có hiệu lực mà không phải khởi động lại app. */
export function onServerUrlChange(listener: ChangeListener): () => void {
  changeListeners.add(listener);
  return () => {
    changeListeners.delete(listener);
  };
}

function notifyChanged(): void {
  const next = apiBaseUrl();
  for (const listener of [...changeListeners]) {
    try {
      listener(next);
    } catch (err) {
      console.error("[serverUrl] change listener failed", err);
    }
  }
}

/**
 * Nạp cache đồng bộ từ storage. PHẢI await trước request đầu tiên; session bootstrap làm việc này
 * đầu tiên nên không có request nào đi tới sai địa chỉ.
 */
export async function loadServerOverride(): Promise<void> {
  const { value } = await Preferences.get({ key: STORAGE_KEY });
  const loaded = normalize(value ?? "");
  if (loaded === overrideCache) return;

  overrideCache = loaded;
  // api.ts đã chốt baseURL lúc load module, khi cache này còn rỗng; phải báo cho nó biết, nếu không
  // địa chỉ đã lưu bị bỏ qua suốt phiên dù đã nạp ở đây.
  notifyChanged();
}

/** Địa chỉ server do người dùng đặt, hoặc "" nếu chưa lưu. */
export function getServerOverride(): string {
  return overrideCache;
}

export async function setServerOverride(url: string): Promise<void> {
  const clean = normalize(url);
  overrideCache = clean;
  if (clean) await Preferences.set({ key: STORAGE_KEY, value: clean });
  else await Preferences.remove({ key: STORAGE_KEY });
  notifyChanged();
}

export async function clearServerOverride(): Promise<void> {
  overrideCache = "";
  await Preferences.remove({ key: STORAGE_KEY });
  notifyChanged();
}

/** Base URL cho các lệnh REST (baseURL của axios). */
export function apiBaseUrl(): string {
  return getServerOverride() || env("EXPO_PUBLIC_API_URL") || DEFAULT_GATEWAY_URL;
}

/**
 * URL đầy đủ của endpoint SSE cho AI Coach (POST /ai/ask/stream). Cùng quy tắc với web: trên AWS,
 * API Gateway gom đệm response của Lambda nên EXPO_PUBLIC_AI_STREAM_URL trỏ tới Lambda streaming
 * đặt sau CloudFront. Địa chỉ server người dùng tự đặt (gateway LAN/tunnel) được ưu tiên vì gateway đó tự
 * phục vụ route stream. Đọc tại thời điểm gọi, giống API_URL.
 */
export function aiStreamUrl(): string {
  const override = getServerOverride();
  if (override) return `${override}/ai/ask/stream`;
  return env("EXPO_PUBLIC_AI_STREAM_URL") || `${apiBaseUrl()}/ai/ask/stream`;
}

/**
 * Realtime mặc định bật ở bản dev, giống web. Giữ dạng cờ env để bản build trỏ tới môi trường
 * chưa triển khai backend realtime có thể tắt đi.
 */
export function isRealtimeEnabled(): boolean {
  return envFlag("EXPO_PUBLIC_ENABLE_REALTIME", isDevBuild());
}

export function isChatWsEnabled(): boolean {
  const explicitChatWs = env("EXPO_PUBLIC_ENABLE_CHAT_WS");
  if (explicitChatWs) return envFlag("EXPO_PUBLIC_ENABLE_CHAT_WS", isDevBuild());
  return envFlag("EXPO_PUBLIC_ENABLE_CHAT", isDevBuild());
}

/** URL server cho Socket.IO của chính gateway. */
export function gatewaySocketUrl(): string {
  return getServerOverride() || env("EXPO_PUBLIC_SOCKET_URL") || DEFAULT_GATEWAY_URL;
}

/**
 * Socket.IO của chat nằm trên server riêng, tách khỏi của gateway, và cả hai đều mặc định path "/socket.io".
 * Vì vậy khi tới chat *qua* gateway phải dùng tiền tố riêng "/chat-socket.io" (gateway rewrite về path thật).
 * Chỉ khi nối thẳng vào chat-service mới giữ "/socket.io".
 */
export function chatSocketTarget(): { url: string; path: string } {
  const override = getServerOverride();
  if (override) return { url: override, path: "/chat-socket.io" }; // một tunnel, đi qua gateway

  const direct = env("EXPO_PUBLIC_CHAT_WS_URL");
  if (direct) return { url: direct, path: "/socket.io" }; // nối thẳng chat-service

  const gateway = env("EXPO_PUBLIC_SOCKET_URL");
  if (gateway) return { url: gateway, path: "/chat-socket.io" }; // qua proxy của gateway

  return { url: DEFAULT_GATEWAY_URL, path: "/chat-socket.io" };
}
