import type { Socket } from "socket.io";
import { logger } from "@gym-coach/shared";
import { verifyToken as defaultVerifyToken } from "../clients/auth-service.client";

/**
 * Giữ access token của từng socket.
 *
 * Socket chỉ xác thực một lần lúc handshake, với access token client đang có khi đó (sống ~15 phút). Đường gọi
 * (call) chuyển token này sang user-service (check-relationship / sessions), nơi xác thực lại ở mỗi lần gọi; nên
 * socket cũ hơn ~15 phút làm mọi cuộc gọi chat lỗi "Session expired" dù user vẫn đăng nhập (client đã refresh token
 * qua REST nhưng socket không biết token mới).
 *
 * Token nay có thể THAY ĐỔI và được làm mới theo hai cách, cả hai đều được auth-service xác thực lại:
 *  - đẩy: client emit `auth:refresh` {token} sau mỗi lần /auth/refresh (và khi tiếp tục lại mà không reconnect);
 *  - kéo: khi một cuộc gọi cần token mà nó đã (sắp) hết hạn, server hỏi client token mới bằng `auth:request_token`
 *    (ack mang {token}); cùng cách kéo đó cũng chạy khi token hết hạn, nên socket không thể sống quá phiên mà không ai hay.
 *
 * Bảo mật: token mà auth-service từ chối (hết hạn, user không còn, tài khoản bị khoá, SESSION_REPLACED) sẽ NGẮT
 * socket; token của user khác cũng bị từ chối và ngắt. Auth-service không liên lạc được thì giữ socket (đó
 * không phải phán quyết) nhưng token cũ không bao giờ được dùng cho cuộc gọi. Client không trả lời lệnh kéo
 * (bản cũ) vẫn nối bằng token cũ cho chat như trước; cuộc gọi lúc đó vẫn báo "expired".
 */

// Token còn dưới 20 giây là coi như đã cũ (cần làm mới). Chờ client trả token mới tối đa 8 giây (đổi bằng SOCKET_TOKEN_PULL_TIMEOUT_MS).
export const TOKEN_SAFETY_MS = 20_000;
export const PULL_TIMEOUT_MS = Number(process.env.SOCKET_TOKEN_PULL_TIMEOUT_MS) || 8_000;

type VerifyFn = (token: string) => Promise<any>;

export interface SocketAuthDeps {
  verify?: VerifyFn;
  now?: () => number;
  pullTimeoutMs?: number;
  /** Chờ một chút trước khi ngắt socket bị từ chối, để ack của `auth:refresh` mang lý do kịp tới client. */
  disconnectDelayMs?: number;
}

/** `exp` của JWT tính bằng ms, chỉ đọc không xác thực (nơi gọi đã xác thực). null nếu không đọc được. */
export function tokenExpiryMs(token: string | null | undefined): number | null {
  if (!token) return null;
  const part = token.split(".")[1];
  if (!part) return null;
  try {
    const json = JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
    return typeof json?.exp === "number" ? json.exp * 1000 : null;
  } catch {
    return null;
  }
}

function statusOf(err: unknown): number | undefined {
  const status = Number((err as any)?.response?.status ?? (err as any)?.status ?? (err as any)?.statusCode);
  return Number.isFinite(status) ? status : undefined;
}

/** Phán quyết của auth-service về token: 4xx nghĩa là token (hoặc tài khoản) bị từ chối. Lỗi khác không phải phán quyết. */
function isRefusal(err: unknown): boolean {
  const status = statusOf(err);
  return typeof status === "number" && status >= 400 && status < 500;
}

export type RefreshResult = { ok: true } | { ok: false; fatal: boolean; reason: string };

export class SocketAuth {
  private token: string;
  private expiresAt: number | null;
  private timer: NodeJS.Timeout | null = null;
  private inflight: Promise<RefreshResult> | null = null;
  private closed = false;
  private readonly verify: VerifyFn;
  private readonly now: () => number;
  private readonly pullTimeoutMs: number;
  private readonly disconnectDelayMs: number;

  constructor(
    private readonly socket: Pick<Socket, "emit" | "disconnect"> & Partial<Pick<Socket, "timeout" | "id">>,
    private readonly userId: string,
    initialToken: string,
    deps: SocketAuthDeps = {},
  ) {
    this.token = initialToken;
    this.verify = deps.verify ?? defaultVerifyToken;
    this.now = deps.now ?? Date.now;
    this.pullTimeoutMs = deps.pullTimeoutMs ?? PULL_TIMEOUT_MS;
    this.disconnectDelayMs = deps.disconnectDelayMs ?? 50;
    this.expiresAt = tokenExpiryMs(initialToken);
    this.schedule();
  }

  /** Token đang giữ (có thể đã hết hạn, hãy gọi ensureFresh() trước khi dựa vào nó). */
  current(): string {
    return this.token;
  }

  private isStale(): boolean {
    return this.expiresAt !== null && this.expiresAt - this.now() <= TOKEN_SAFETY_MS;
  }

  private schedule() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.closed || this.expiresAt === null) return;
    const wait = Math.max(this.expiresAt - this.now(), 1_000);
    // setTimeout không chứa được quá 2^31-1 ms.
    this.timer = setTimeout(() => void this.onExpiry(), Math.min(wait, 2_000_000_000));
    this.timer.unref?.();
  }

  private async onExpiry() {
    if (this.closed) return;
    const result = await this.pull();
    if (result.ok || result.fatal || this.closed) return;
    // Không có trả lời (client cũ) hoặc auth-service không liên lạc được: không phải phán quyết. Giữ socket và
    // thử lại sau (5 phút nếu client không trả lời, 30 giây nếu auth-service lỗi) để không lặp liên tục; token vẫn
    // cũ nên một cuộc gọi vẫn tự hỏi lại.
    this.timer = setTimeout(() => void this.onExpiry(), result.reason === "no-answer" ? 300_000 : 30_000);
    this.timer.unref?.();
  }

  /** Dừng timer hết hạn (socket đã đi). */
  close() {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Xác thực `token` với auth-service và, nếu đúng là của user của socket này, thì dùng nó. */
  async adopt(token: unknown): Promise<RefreshResult> {
    if (typeof token !== "string" || !token) return { ok: false, fatal: false, reason: "bad-token" };
    let data: any;
    try {
      data = await this.verify(token);
    } catch (err) {
      if (isRefusal(err)) return this.fail(true, "refused");
      logger.warn({ userId: this.userId }, "auth:refresh — auth-service could not verify the token right now");
      return { ok: false, fatal: false, reason: "unavailable" };
    }
    if (!data?.user?.id) return this.fail(true, "refused");
    if (data.user.id !== this.userId) return this.fail(true, "user-mismatch");
    const exp = tokenExpiryMs(token);
    // Không bao giờ lùi về token cũ hơn.
    if (exp !== null && this.expiresAt !== null && exp < this.expiresAt) return { ok: true };
    this.token = token;
    this.expiresAt = exp;
    this.schedule();
    return { ok: true };
  }

  private fail(fatal: boolean, reason: string): RefreshResult {
    if (fatal && !this.closed) {
      logger.info({ userId: this.userId, socketId: this.socket.id, reason }, "Socket token refused — disconnecting");
      if (this.disconnectDelayMs <= 0) this.socket.disconnect(true);
      else setTimeout(() => this.socket.disconnect(true), this.disconnectDelayMs).unref?.();
    }
    return { ok: false, fatal, reason };
  }

  /** Hỏi client token mới (`auth:request_token`) và dùng nó. Các lời gọi đồng thời dùng chung một lần hỏi. */
  pull(): Promise<RefreshResult> {
    if (this.inflight) return this.inflight;
    const run = new Promise<RefreshResult>((resolve) => {
      if (typeof this.socket.timeout !== "function") return resolve({ ok: false, fatal: false, reason: "no-answer" });
      this.socket.timeout(this.pullTimeoutMs).emit("auth:request_token", (err: unknown, res?: { token?: string }) => {
        if (err || !res?.token) return resolve({ ok: false, fatal: false, reason: "no-answer" });
        this.adopt(res.token).then(resolve, () => resolve({ ok: false, fatal: false, reason: "unavailable" }));
      });
    }).finally(() => {
      this.inflight = null;
    });
    this.inflight = run;
    return run;
  }

  /** Token còn dùng được trong vài giây tới, hoặc null nếu không lấy được. */
  async ensureFresh(): Promise<string | null> {
    if (!this.isStale()) return this.token;
    await this.pull();
    return this.isStale() ? null : this.token;
  }
}

/**
 * Đăng ký sự kiện `auth:refresh` do client đẩy lên. Ack: {ok:true} | {ok:false, code}. Token bị từ chối (kể cả
 * phiên đã bị thay thế) thì socket bị ngắt (SocketAuth.adopt).
 */
export function registerAuthRefreshHandler(
  socket: Pick<Socket, "on">,
  auth: SocketAuth,
) {
  socket.on("auth:refresh", async (payload: { token?: string } | undefined, ack?: (r: unknown) => void) => {
    const result = await auth.adopt(payload?.token);
    if (typeof ack === "function") ack(result.ok ? { ok: true } : { ok: false, code: result.reason });
  });
}
