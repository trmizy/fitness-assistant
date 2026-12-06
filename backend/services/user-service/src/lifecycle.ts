import type { Server } from "node:http";
import { logger } from "@gym-coach/shared";

/**
 * Tắt máy êm (graceful shutdown).
 *
 * `SIGTERM` trước đây là `prisma.$disconnect(); process.exit(0)`: mỗi lần rolling deploy là một cú giết cứng giữa lúc một bước tiền
 * đang chạy. Giờ tín hiệu tắt sẽ:
 *   1. dừng các job định kỳ (không tick mới nào bắt đầu),
 *   2. ngừng nhận kết nối và để các request đang phục vụ chạy xong (kết nối keep-alive rảnh bị đóng, kết nối đang bận nhận
 *      `Connection: close` trên response),
 *   3. chờ các sweep / job đang chạy,
 *   4. tất cả bị chặn bởi SHUTDOWN_GRACE_MS (mặc định 30 giây: lời gọi payment-service bị giới hạn 10-20 giây), rồi mới đóng pool DB và thoát
 *      (mã 0; mã 1 khi hết hạn mà còn việc bị cắt ngang).
 * Mọi thứ một tiến trình bị dừng để lại là các dòng ý định bền mà sweep của instance kế tiếp lặp lại với cùng khoá (xem contract-payout.service.ts):
 * tắt máy êm chỉ thu hẹp khoảng hở, không phải thứ làm việc khôi phục đúng.
 *
 * Hạ tầng vẫn phải cho container `terminationGracePeriodSeconds` >= SHUTDOWN_GRACE_MS cộng thêm vài giây.
 */

const inflightJobs = new Set<Promise<unknown>>();
let shuttingDown = false;

export function isShuttingDown(): boolean {
  return shuttingDown;
}

/** Đăng ký một job / sweep đang chạy để lúc tắt máy chờ nó. Trả lại chính promise đó. */
export function trackJob<T>(job: Promise<T>): Promise<T> {
  inflightJobs.add(job);
  const done = () => {
    inflightJobs.delete(job);
  };
  job.then(done, done);
  return job;
}

export function inflightJobCount(): number {
  return inflightJobs.size;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Chờ cho tới khi mọi job được theo dõi chạy xong, hoặc hết `ms`. Trả true khi không còn job nào. */
export async function waitForJobs(ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (inflightJobs.size > 0 && Date.now() < until) {
    await Promise.race([Promise.allSettled([...inflightJobs]), sleep(Math.min(250, Math.max(0, until - Date.now())))]);
  }
  return inflightJobs.size === 0;
}

export interface ShutdownOptions {
  /** The HTTP server (omit for a process that only runs jobs). */
  server?: Server;
  /** Clears the interval timers of the periodic jobs. */
  stopJobs: () => void;
  /** Closes the database pool. */
  disconnect: () => Promise<unknown>;
  graceMs?: number;
  /** Test seam. */
  exit?: (code: number) => void;
}

export interface ShutdownResult {
  drained: boolean;
  pendingJobs: number;
}

/** The shutdown sequence itself (separate from signal wiring so it can be tested). */
export async function gracefulShutdown(signal: string, opts: ShutdownOptions): Promise<ShutdownResult> {
  shuttingDown = true;
  const graceMs = opts.graceMs ?? Math.max(0, Number(process.env.SHUTDOWN_GRACE_MS ?? 30_000));
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  logger.info(`${signal} received - shutting down gracefully (grace ${Math.round(graceMs / 1000)} s)`);

  opts.stopJobs();

  let serverClosed: Promise<void> = Promise.resolve();
  let idleTimer: NodeJS.Timeout | undefined;
  if (opts.server) {
    const server = opts.server;
    serverClosed = new Promise<void>((resolve) => server.close(() => resolve()));
    // Idle keep-alive connections would keep close() waiting for ever; busy ones are closed after their response.
    server.closeIdleConnections?.();
    idleTimer = setInterval(() => server.closeIdleConnections?.(), 250);
  }

  const startedAt = Date.now();
  let timedOut = false;
  const timeout = sleep(graceMs).then(() => {
    timedOut = true;
  });
  await Promise.race([Promise.all([serverClosed, waitForJobs(graceMs)]), timeout]);
  if (idleTimer) clearInterval(idleTimer);

  const pendingJobs = inflightJobs.size;
  if (timedOut || pendingJobs > 0) {
    logger.error(
      `Shutdown deadline reached after ${Date.now() - startedAt} ms with ${pendingJobs} job(s) still running - forcing the connections closed; ` +
        "whatever they left unfinished is a durable intent that the next instance repeats",
    );
    opts.server?.closeAllConnections?.();
  }

  try {
    await opts.disconnect();
  } catch (e) {
    logger.error(`prisma disconnect failed: ${(e as Error).message}`);
  }
  const drained = !timedOut && pendingJobs === 0;
  exit(drained ? 0 : 1);
  return { drained, pendingJobs };
}

/** Wires SIGTERM / SIGINT to {@link gracefulShutdown}; runs it at most once. */
export function installGracefulShutdown(opts: ShutdownOptions): void {
  let started = false;
  const handler = (signal: string) => {
    if (started) return;
    started = true;
    void gracefulShutdown(signal, opts);
  };
  process.on("SIGTERM", () => handler("SIGTERM"));
  process.on("SIGINT", () => handler("SIGINT"));
  // Requests that arrive on an already-open connection while shutting down are answered, then the connection is closed.
  opts.server?.on("request", (_req, res) => {
    if (shuttingDown) res.setHeader("Connection", "close");
  });
}
