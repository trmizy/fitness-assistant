import os from 'os';
import { randomUUID } from 'crypto';
import { logger } from '@gym-coach/shared';
import { prisma } from '../repositories/prisma';
import { COMPAT_WRITER_VERSION } from '../repositories/compat-writer';

/**
 * Listing Management B1 (plan 12.15 mục 3) — `compat_writer_heartbeats`: mỗi instance gym-service đang chạy ghi rằng nó
 * còn sống VÀ nói đúng giao thức compat-writer hiện tại ('v1'), một lần lúc khởi động rồi mỗi 10 phút. Báo cáo quyết
 * định suy ra `firstWriterAt = min(seen_at) WHERE writer_version = 'v1'` và phát hiện các khoảng trống từ đó.
 *
 * Chặt chẽ là cố-gắng-hết-sức: insert lỗi thì được log và nuốt — không bao giờ làm sập service hay một request.
 */

const DEFAULT_INTERVAL_MS = 10 * 60 * 1000;

/** Ổn định trong vòng đời của process này: host + pid + một uuid sinh lúc nạp module (khởi động lại là instance MỚI). */
export const COMPAT_INSTANCE_ID = `${os.hostname()}:${process.pid}:${randomUUID()}`;

export function heartbeatIntervalMs(): number {
  const raw = Number(process.env.COMPAT_WRITER_HEARTBEAT_INTERVAL_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_INTERVAL_MS;
}

/** Chèn một dòng heartbeat (seen_at = now() của database). Resolve true khi đã ghi, false khi bị nuốt. */
export async function recordCompatWriterHeartbeat(): Promise<boolean> {
  try {
    await prisma.compatWriterHeartbeat.create({
      data: {
        instanceId: COMPAT_INSTANCE_ID,
        gitSha: process.env.GIT_SHA?.trim() || 'unknown',
        writerVersion: COMPAT_WRITER_VERSION,
      },
    });
    return true;
  } catch (e) {
    logger.warn({ message: (e as Error)?.message }, '[CompatWriterHeartbeat] could not record a heartbeat');
    return false;
  }
}

let timer: NodeJS.Timeout | null = null;

/** Ghi heartbeat khởi động ngay, rồi mỗi chu kỳ một lần. Trả hàm dừng (cũng là `stopCompatWriterHeartbeat`). */
export function startCompatWriterHeartbeat(): () => void {
  stopCompatWriterHeartbeat();
  const interval = heartbeatIntervalMs();
  logger.info(`Compat writer heartbeat started (interval: ${Math.round(interval / 1000)} s)`);
  void recordCompatWriterHeartbeat();
  timer = setInterval(() => {
    void recordCompatWriterHeartbeat();
  }, interval);
  timer.unref?.();
  return stopCompatWriterHeartbeat;
}

export function stopCompatWriterHeartbeat(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
