import { createSign } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { logger } from "@gym-coach/shared";
import { pushDeviceRepository } from "../repositories/push-device.repository";

/**
 * Gửi mọi thông báo đã lưu tới điện thoại của user qua Firebase Cloud Messaging (HTTP v1).
 *
 * Cố ý không thêm dependency: OAuth token được dựng từ service account bằng node:crypto (một JWT ký RS256 đổi ở endpoint token của Google) thay vì kéo firebase-admin vào service này. Theo thiết kế là best-effort:
 * không gì ở đây ném lỗi ngược vào notificationService.create(): dòng thông báo trong app và push socket là nguồn sự thật, push điện thoại chỉ là cú nhắc tới chúng.
 *
 * Thông tin xác thực, cái đầu tiên khớp thắng:
 *   FIREBASE_SERVICE_ACCOUNT_JSON: JSON của file khoá nhúng trực tiếp (Lambda / secret manager)
 *   FIREBASE_CREDENTIALS_DIR     : thư mục chứa file khoá đã tải (mặc định /app/secret, được compose dev mount chỉ đọc)
 * Không có cả hai thì push tắt và log một cảnh báo; mọi thứ khác vẫn chạy.
 */

export type ServiceAccount = { project_id: string; client_email: string; private_key: string };

type PushableNotification = {
  id: string;
  userId: string;
  text: string;
  eventType: string;
  entityType: string;
  entityId: string;
  link?: string | null;
};

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
/** Phải khớp kênh mà app tạo (src/features/push trong frontend/mobile). */
export const ANDROID_CHANNEL_ID = "default";

function isServiceAccount(value: unknown): value is ServiceAccount {
  const v = value as Record<string, unknown> | null;
  return (
    !!v &&
    v.type === "service_account" &&
    typeof v.project_id === "string" &&
    typeof v.client_email === "string" &&
    typeof v.private_key === "string"
  );
}

let cachedAccount: ServiceAccount | null | undefined;

export function loadServiceAccount(env: NodeJS.ProcessEnv = process.env): ServiceAccount | null {
  if (env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    try {
      const parsed = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON);
      if (isServiceAccount(parsed)) return parsed;
    } catch {
      // rơi xuống thư mục
    }
    logger.warn("[push] FIREBASE_SERVICE_ACCOUNT_JSON is set but is not a service-account key");
  }
  const dir = env.FIREBASE_CREDENTIALS_DIR || "/app/secret";
  if (!existsSync(dir)) return null;
  for (const name of readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
    try {
      const parsed = JSON.parse(readFileSync(path.join(dir, name), "utf-8"));
      if (isServiceAccount(parsed)) return parsed;
    } catch {
      // không phải file khoá: tìm tiếp
    }
  }
  return null;
}

function account(): ServiceAccount | null {
  if (cachedAccount === undefined) {
    cachedAccount = loadServiceAccount();
    if (cachedAccount) logger.info({ projectId: cachedAccount.project_id }, "[push] FCM enabled");
    else logger.warn("[push] no Firebase service account found — phone push is OFF");
  }
  return cachedAccount;
}

const base64url = (input: string | Buffer) =>
  Buffer.from(input).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

/** Chứng nhận tự ký mà Google đổi lấy access token (RFC 7523). */
export function signAssertion(sa: ServiceAccount, nowSeconds: number): string {
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64url(
    JSON.stringify({
      iss: sa.client_email,
      scope: FCM_SCOPE,
      aud: TOKEN_URL,
      iat: nowSeconds,
      exp: nowSeconds + 3600,
    }),
  );
  const signature = createSign("RSA-SHA256").update(`${header}.${claims}`).sign(sa.private_key);
  return `${header}.${claims}.${base64url(signature)}`;
}

let cachedToken: { value: string; expiresAt: number } | null = null;

/**
 * Thử lại một lần khi LỖI MẠNG (fetch ném lỗi), không bao giờ khi đã có câu trả lời HTTP. Từng thấy ở dev: một lần "fetch failed" từ container tới Google làm rơi một push cuộc gọi đến mà toàn bộ thời gian hữu ích chỉ là 30 giây đổ chuông.
 */
async function fetchOnceMore(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 400));
    return fetch(url, init);
  }
}

async function accessToken(sa: ServiceAccount): Promise<string> {
  const now = Date.now();
  if (cachedToken && cachedToken.expiresAt - 60_000 > now) return cachedToken.value;
  const res = await fetchOnceMore(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: signAssertion(sa, Math.floor(now / 1000)),
    }),
  });
  if (!res.ok) throw new Error(`token endpoint answered ${res.status}`);
  const body = (await res.json()) as { access_token: string; expires_in: number };
  cachedToken = { value: body.access_token, expiresAt: now + body.expires_in * 1000 };
  return body.access_token;
}

/**
 * Một tin FCM. `data` mang điều app cần để định tuyến khi chạm (và để kiểm push đúng là cho người đang đăng nhập lúc này); mọi giá trị phải là chuỗi với FCM.
 */
export function buildMessage(token: string, n: PushableNotification) {
  return {
    message: {
      token,
      notification: { title: "Gymini", body: n.text },
      data: {
        notificationId: n.id,
        userId: n.userId,
        eventType: n.eventType,
        entityType: n.entityType,
        entityId: n.entityId,
        link: n.link ?? "",
      },
      android: { priority: "HIGH", notification: { channel_id: ANDROID_CHANNEL_ID } },
    },
  };
}

/**
 * A push that is NOT a row in the notifications table — the realtime nudges chat-service sends
 * (an incoming call, a new chat message: E2/E3). The bell list would drown in those, and the
 * conversation itself already records them. `kind` lets the app route a tap and decide whether
 * to show it while open; `tag` makes a later push replace an earlier one in the shade (the
 * "đang gọi" notice becomes "cuộc gọi nhỡ"; a conversation keeps only its latest message);
 * `ttlSeconds` stops a stale ring from being delivered after the call is long over.
 */
export type RawPush = {
  userId: string;
  title: string;
  body: string;
  kind: "CALL" | "CHAT";
  link?: string | null;
  data?: Record<string, string>;
  tag?: string;
  ttlSeconds?: number;
};

export function buildRawMessage(token: string, p: RawPush) {
  return {
    message: {
      token,
      notification: { title: p.title, body: p.body },
      data: { ...(p.data ?? {}), kind: p.kind, userId: p.userId, link: p.link ?? "" },
      android: {
        priority: "HIGH",
        ...(p.ttlSeconds ? { ttl: `${Math.max(1, Math.floor(p.ttlSeconds))}s` } : {}),
        notification: { channel_id: ANDROID_CHANNEL_ID, ...(p.tag ? { tag: p.tag } : {}) },
      },
    },
  };
}

/**
 * Cách FCM nói "token này sẽ không bao giờ dùng được nữa": xoá nó thay vì thử lại. INVALID_ARGUMENT cố ý KHÔNG nằm ở đây: nó cũng nghĩa là "tin của bạn sai dạng", và một lỗi payload không được lặng lẽ huỷ đăng ký mọi điện thoại.
 */
export function isDeadToken(status: number, body: unknown): boolean {
  if (status === 404) return true;
  const details = (body as { error?: { details?: Array<{ errorCode?: string }> } })?.error?.details ?? [];
  return details.some((d) => d.errorCode === "UNREGISTERED");
}

/** Gửi một tin cho mỗi thiết bị đã đăng ký; best-effort, không bao giờ ném lỗi. */
async function sendToDevices(userId: string, build: (token: string) => unknown): Promise<void> {
  try {
    const sa = account();
    if (!sa) return;
    const tokens = await pushDeviceRepository.tokensForUser(userId);
    if (tokens.length === 0) return;
    const bearer = await accessToken(sa);
    await Promise.all(
      tokens.map(async (token) => {
        const res = await fetchOnceMore(
          `https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`,
          {
            method: "POST",
            headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
            body: JSON.stringify(build(token)),
          },
        );
        if (res.ok) return;
        const body = await res.json().catch(() => null);
        if (isDeadToken(res.status, body)) {
          await pushDeviceRepository.forget(token);
          logger.info({ userId }, "[push] dropped a dead device token");
        } else {
          logger.warn({ status: res.status, userId }, "[push] FCM send failed");
        }
      }),
    );
  } catch (err) {
    logger.warn({ err: (err as Error).message, userId }, "[push] send skipped");
  }
}

export const pushService = {
  async sendToUser(n: PushableNotification): Promise<void> {
    await sendToDevices(n.userId, (token) => buildMessage(token, n));
  },

  /** Cú nhắc realtime không có dòng trong bảng notifications (xem RawPush). */
  async sendRaw(p: RawPush): Promise<void> {
    await sendToDevices(p.userId, (token) => buildRawMessage(token, p));
  },
};
