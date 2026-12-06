import { logger } from '@gym-coach/shared';
import { Prisma } from '../generated/prisma';
import { prisma } from '../repositories/prisma';
import { computeFingerprint } from '../utils/idempotency';
import { IdempotencyKeyConflictError, ledgerFingerprintEnforced, type LedgerOpMeta } from './ledger-idempotency';
import type { RateTable } from './contract-money';

/**
 * Những gì payment-service kiểm tra về một request tiền hợp đồng TRƯỚC KHI tin nó:
 *
 *  1. Một fingerprint của các field BẤT BIẾN của request, lưu cùng khoá idempotency (ledger-idempotency.ts) để cùng một khoá không phát lại được cho một request khác.
 *  2. Gắn với chính giao dịch thanh toán: giá, tỷ lệ và các bên được đóng băng vào giao dịch lúc checkout (`amount`, `metadata.rates`, `metadata.parties`), nên request nào mâu thuẫn với
 *     chúng bị từ chối (422) thay vì di chuyển tiền vào sai ví.
 *
 * Cố ý KHÔNG đưa vào fingerprint: mọi thứ hợp lệ thay đổi giữa một lời gọi và lần retry của nó: usedSessions / compensatedSessions / unresolvedSessions / alreadyReleased của terminate
 * (một buổi đang giữ được phân xử làm chúng đổi), nhãn, tỷ lệ holdback (caller gửi 0 khi holdback đã được nhả vì không hoạt động).
 */

export class RequestDoesNotMatchTransactionError extends Error {
  readonly code = 'REQUEST_DOES_NOT_MATCH_TRANSACTION';
  constructor(message: string) {
    super(message);
  }
}

/**
 * Việc chỉ dùng tiền riêng là bất biến tài chính chứ không phải tính năng: mọi thao tác sổ cái của hợp đồng / personalized-service / membership chỉ được tài trợ từ tiền pending của chính giao dịch.
 * Phần thiếu thành nghĩa vụ OPEN; nền tảng không bao giờ ứng tiền, không tạo PartnerReceivable, không rút AVAILABLE gộp. Công tắc cũ `LEDGER_STRICT_OWN_FUNDS` không còn: không gì đọc nó, nên đặt nó
 * (thành gì) cũng không đổi gì. Hàm này chỉ cảnh báo, một lần, khi ai đó còn đặt nó.
 */
export function warnIfRemovedOwnFundsFlagSet(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.LEDGER_STRICT_OWN_FUNDS === undefined) return false;
  logger.warn(
    `[ContractLedger] LEDGER_STRICT_OWN_FUNDS is set ("${String(env.LEDGER_STRICT_OWN_FUNDS).slice(0, 20)}") but the flag was removed (D48 invariant): it is ignored and the strict own-funds behaviour always applies. Remove it from the environment.`,
  );
  return true;
}
warnIfRemovedOwnFundsFlagSet();

export type ContractOpKind =
  | 'RELEASE_SESSION'
  | 'NO_SHOW'
  | 'LATE_ARRIVAL'
  | 'TERMINATE'
  | 'RESOLVE_UNRESOLVED'
  | 'RELEASE_HOLDBACK'
  | 'HOLDBACK_REVIEW'
  | 'UNACTIVATED_REFUND';

interface PartiesLike {
  ptUserId: string;
  gymId?: string | null;
  clientUserId: string;
}

const normGym = (g: string | null | undefined) => (g ? g : null);

export function contractOpMeta(
  kind: ContractOpKind,
  p: {
    transactionId: string;
    price?: Prisma.Decimal;
    totalSessions?: number;
    rates?: RateTable;
    parties?: PartiesLike;
    /** lý do chấm dứt hoặc kết quả phân xử */
    reason?: string;
  },
): LedgerOpMeta {
  return {
    kind,
    transactionId: p.transactionId,
    fingerprint: computeFingerprint({
      kind,
      transactionId: p.transactionId,
      price: p.price ? p.price.toFixed(2) : null,
      totalSessions: p.totalSessions ?? null,
      rates: p.rates
        ? {
            platformRate: p.rates.platformRate.toString(),
            ptRate: p.rates.ptRate.toString(),
            gymRate: p.rates.gymRate.toString(),
          }
        : null,
      parties: p.parties
        ? { ptUserId: p.parties.ptUserId, gymId: normGym(p.parties.gymId), clientUserId: p.parties.clientUserId }
        : null,
      reason: p.reason ?? null,
    }),
  };
}

/**
 * Từ chối request có giá / tỷ lệ / các bên mâu thuẫn với giao dịch thanh toán mà nó nêu tên.
 *
 * Chỉ chạy với khoá CHƯA được dùng: phát lại một khoá đã có trả kết quả đã lưu (và fingerprint quyết định đó có phải cùng request không), và khoá cũ phải tiếp tục phát lại bất kể caller giờ gửi gì.
 * Giao dịch không mang snapshot (tạo trước khi checkout đóng băng) được cho qua và ghi log vì không có gì để so. Chỉ đọc, ngoài các khoá ví: các field được so không bao giờ bị viết lại sau checkout.
 */
export async function assertRequestMatchesTransaction(p: {
  idempotencyKey: string;
  transactionId: string;
  price?: Prisma.Decimal;
  rates?: RateTable;
  parties?: PartiesLike;
  /** Fingerprint của thao tác: cho phép từ chối việc dùng lại khoá xung đột trước khi kịp xác định ví nào. */
  meta?: LedgerOpMeta;
}): Promise<void> {
  const used = await prisma.ledgerOperation.findUnique({
    where: { key: p.idempotencyKey },
    select: { requestFingerprint: true },
  });
  if (used) {
    // Cùng khoá, field bất biến khác: từ chối ở đây, trước khi resolveWallets kịp tạo ví cho một bên không nên tồn tại. Kiểm tra có thẩm quyền là cái mà withIdempotentLedgerOp lặp lại dưới các khoá ví.
    if (p.meta && used.requestFingerprint && used.requestFingerprint !== p.meta.fingerprint && ledgerFingerprintEnforced()) {
      throw new IdempotencyKeyConflictError(p.idempotencyKey);
    }
    return;
  }

  const txn = await prisma.paymentTransaction.findUnique({
    where: { id: p.transactionId },
    select: { amount: true, metadata: true },
  });
  if (!txn) return; // the FK on the ledger rows turns an unknown transaction into a failed op, as before

  if (p.price && !new Prisma.Decimal(txn.amount).equals(p.price)) {
    throw new RequestDoesNotMatchTransactionError(
      `price ${p.price.toFixed(2)} does not match transaction ${p.transactionId} amount ${new Prisma.Decimal(txn.amount).toFixed(2)}`,
    );
  }

  const meta = (txn.metadata ?? {}) as Record<string, unknown>;

  if (p.rates) {
    const r = meta.rates as Record<string, string> | undefined;
    if (!r) {
      logger.warn(`[ContractRequestGuard] transaction ${p.transactionId} carries no rate snapshot — rates not checked`);
    } else {
      const same =
        new Prisma.Decimal(r.platformRate ?? NaN).equals(p.rates.platformRate) &&
        new Prisma.Decimal(r.ptRate ?? NaN).equals(p.rates.ptRate) &&
        new Prisma.Decimal(r.gymRate ?? NaN).equals(p.rates.gymRate);
      if (!same) {
        throw new RequestDoesNotMatchTransactionError(`rates do not match the snapshot frozen on transaction ${p.transactionId}`);
      }
    }
  }

  if (p.parties) {
    const t = meta.parties as { ptUserId?: string; gymId?: string | null; clientUserId?: string } | undefined;
    if (!t) {
      logger.warn(`[ContractRequestGuard] transaction ${p.transactionId} carries no party snapshot — parties not checked`);
    } else if (
      t.ptUserId !== p.parties.ptUserId ||
      t.clientUserId !== p.parties.clientUserId ||
      normGym(t.gymId) !== normGym(p.parties.gymId)
    ) {
      throw new RequestDoesNotMatchTransactionError(`parties do not match the snapshot frozen on transaction ${p.transactionId}`);
    }
  }
}
