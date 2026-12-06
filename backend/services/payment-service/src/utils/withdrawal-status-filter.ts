import type { WithdrawalRequestStatus } from '../generated/prisma';

const VALID: WithdrawalRequestStatus[] = ['PENDING', 'APPROVED', 'PAID', 'REJECTED'];

/** `?status=` của GET /admin/payments/withdrawals: vắng => không lọc; lạ => không ok (400). */
export function parseWithdrawalStatusFilter(
  value: unknown,
): { ok: true; status?: WithdrawalRequestStatus } | { ok: false } {
  if (value === undefined) return { ok: true };
  if (typeof value === 'string' && (VALID as string[]).includes(value)) {
    return { ok: true, status: value as WithdrawalRequestStatus };
  }
  return { ok: false };
}
