import crypto from 'crypto';
import { transactionRepository } from '../repositories/transaction.repository';
import type { PaymentTransaction } from '../generated/prisma';

export function computeFingerprint(fields: Record<string, unknown>): string {
  const sorted = Object.keys(fields)
    .sort()
    .reduce<Record<string, unknown>>((acc, key) => {
      acc[key] = fields[key] ?? null;
      return acc;
    }, {});
  return crypto.createHash('sha256').update(JSON.stringify(sorted)).digest('hex');
}

export type IdempotencyCheckResult =
  | { kind: 'NEW' }
  | { kind: 'REPLAY'; transaction: PaymentTransaction }
  | { kind: 'CONFLICT' };

/**
 * Tra một idempotencyKey. Nếu đã tồn tại, fingerprint của payload request phải khớp với cái lưu lúc ghi lần đầu; nếu không thì cùng khoá đã bị dùng lại với dữ liệu khác, và bị từ chối thay vì lặng lẽ phát lại payload nào.
 */
export async function checkIdempotency(
  idempotencyKey: string,
  fingerprint: string,
): Promise<IdempotencyCheckResult> {
  const existing = await transactionRepository.findByIdempotencyKey(idempotencyKey);
  if (!existing) return { kind: 'NEW' };
  if (existing.requestFingerprint !== fingerprint) return { kind: 'CONFLICT' };
  return { kind: 'REPLAY', transaction: existing };
}
