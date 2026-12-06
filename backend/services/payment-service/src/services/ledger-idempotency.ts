import { logger } from '@gym-coach/shared';
import { Prisma } from '../generated/prisma';
import type { LedgerOps } from './wallet.service';

/**
 * Chạy `run` tối đa một lần cho một khoá nghiệp vụ, trong cùng DB transaction với các chuyển động ví mà nó bảo vệ.
 *
 * Mọi lời gọi tài chính giữa các service trong hệ thống này đều có thể được retry hợp lệ: caller (user-service, gym-service) có thể đã crash hay timeout *sau khi* payment-service commit việc di chuyển tiền nhưng
 * *trước khi* nó ghi nhận thành công ở phía mình. Không có khoá cấp nghiệp vụ, lần retry đó sẽ chạy lại cùng chuyển động lần thứ hai: `transactionId` mà các hàm này cũng nhận chỉ là mỏ neo FK cho các dòng
 * WalletLedgerEntry và một nhãn, không bao giờ là kiểm tra tính duy nhất.
 *
 * Kiểm-tra-rồi-ghi diễn ra trong CÙNG `prisma.$transaction` với các lần ghi ví của `run` (cùng dùng `ops.tx`), nên crash giữa "tiền đã di chuyển" và "dòng này đã commit" là không thể: hoặc cả transaction commit
 * (tiền đã di chuyển VÀ khoá đã bị chiếm) hoặc rollback hoàn toàn và retry bắt đầu sạch. Hai caller đồng thời đua nhau trên cùng khoá mà cũng chạm cùng các ví đã xếp hàng theo khoá ví FOR UPDATE mà `withWallets`
 * lấy trước khi tới đây, nên bên thua chỉ đơn giản thấy dòng mà bên thắng vừa commit và phát lại nó thay vì đua trên unique index của khoá.
 *
 * Caller cũng có thể đưa một fingerprint của các field BẤT BIẾN của request (kind, giao dịch, giá, số buổi, tỷ lệ, các bên, lý do/kết quả). Nó được lưu cùng khoá, và một lời gọi sau dưới cùng khoá với fingerprint
 * KHÁC bị từ chối (IdempotencyKeyConflictError, 409 phía trên) thay vì lặng lẽ phát lại kết quả của caller đầu. Các dòng không có fingerprint lưu (ghi trước khi có cột, hoặc bởi caller không lấy fingerprint) phát lại
 * như xưa nay; không có gì được điền ngược.
 */


/** Cùng khoá nghiệp vụ, field bất biến của request khác nhau. Map sang 409 IDEMPOTENCY_KEY_CONFLICT. */
export class IdempotencyKeyConflictError extends Error {
  readonly code = 'IDEMPOTENCY_KEY_CONFLICT';
  constructor(public readonly key: string) {
    super(`idempotency key ${key} was already used for a different request`);
  }
}

/** LEDGER_FINGERPRINT_ENFORCE (mặc định true). false: lệch chỉ được ghi log và kết quả cũ vẫn phát lại. */
export function ledgerFingerprintEnforced(): boolean {
  return (process.env.LEDGER_FINGERPRINT_ENFORCE ?? 'true').trim().toLowerCase() !== 'false';
}

export interface LedgerOpMeta {
  /** computeFingerprint(...) của các field bất biến của request. */
  fingerprint: string;
  transactionId: string;
  kind: string;
}

export async function withIdempotentLedgerOp<T>(ops: LedgerOps, key: string, run: () => Promise<T>): Promise<T>;
export async function withIdempotentLedgerOp<T>(ops: LedgerOps, key: string, meta: LedgerOpMeta, run: () => Promise<T>): Promise<T>;
export async function withIdempotentLedgerOp<T>(
  ops: LedgerOps,
  key: string,
  metaOrRun: LedgerOpMeta | (() => Promise<T>),
  maybeRun?: () => Promise<T>,
): Promise<T> {
  const meta = typeof metaOrRun === 'function' ? undefined : metaOrRun;
  const run = typeof metaOrRun === 'function' ? metaOrRun : maybeRun!;

  const existing = await ops.tx.ledgerOperation.findUnique({ where: { key } });
  if (existing) {
    if (meta && existing.requestFingerprint && existing.requestFingerprint !== meta.fingerprint) {
      if (ledgerFingerprintEnforced()) throw new IdempotencyKeyConflictError(key);
      logger.warn(`[LedgerIdempotency] key ${key} reused with different request fields — replaying the stored result (LEDGER_FINGERPRINT_ENFORCE=false)`);
    }
    return existing.result as T;
  }
  const result = await run();
  await ops.tx.ledgerOperation.create({
    data: {
      key,
      result: result as unknown as Prisma.InputJsonValue,
      requestFingerprint: meta?.fingerprint ?? null,
      transactionId: meta?.transactionId ?? null,
      kind: meta?.kind ?? null,
    },
  });
  return result;
}
