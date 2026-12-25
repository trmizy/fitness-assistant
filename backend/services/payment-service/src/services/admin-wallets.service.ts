/**
 * Trình khám phá ví cho admin (danh sách + chi tiết ví, `kind` của dòng sổ) - CHỈ ĐỌC.
 *
 * Mọi dòng rời file này đều qua một mapper whitelist tường minh; không bao giờ spread một dòng Prisma. `WalletLedgerEntry.description` KHÔNG BAO GIỜ được trả: nó là chuỗi tiếng Anh nội bộ tự do
 * ("... - refund (contract could not be activated)") có thể mang id. `kind` ổn định dưới đây thay cho nó.
 *
 * Tiền là chuỗi thập phân đúng như đã lưu (Decimal.toFixed(2): mọi cột ví / sổ cái là Decimal(14,2)). Ví nền tảng giữ ownerId nội bộ cố định ("ESCROW" / "REVENUE") trong API; app web tự gắn nhãn.
 */
import { z } from 'zod';
import { Prisma, WalletOwnerType } from '../generated/prisma';
import { prisma } from '../repositories/prisma';
import { isUuid } from './admin-transactions.service';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

const isoDate = z
  .string()
  .refine((s) => ISO_DATE_RE.test(s) && !Number.isNaN(Date.parse(s)), 'ngày không hợp lệ')
  .transform((s) => new Date(s));

const intInRange = (min: number, max: number, fallback: number) =>
  z
    .string()
    .regex(/^\d+$/)
    .transform((s) => Number(s))
    .refine((n) => Number.isSafeInteger(n) && n >= min && n <= max)
    .optional()
    .transform((n) => n ?? fallback);

export const adminWalletsQuerySchema = z
  .object({
    ownerType: z.nativeEnum(WalletOwnerType).optional(),
    /** Khớp chính xác (không bao giờ quét LIKE). Ví nền tảng: "ESCROW" / "REVENUE". */
    ownerId: z.string().trim().min(1).max(128).optional(),
    limit: intInRange(1, 100, 25),
    offset: intInRange(0, 100000, 0),
  })
  .strict();
export type AdminWalletsQuery = z.output<typeof adminWalletsQuerySchema>;

export const adminWalletDetailQuerySchema = z
  .object({
    entriesLimit: intInRange(1, 200, 50),
    entriesOffset: intInRange(0, 100000, 0),
    from: isoDate.optional(),
    to: isoDate.optional(),
  })
  .strict()
  .refine((v) => !v.from || !v.to || v.from < v.to, { message: 'from phải trước to', path: ['from'] });
export type AdminWalletDetailQuery = z.output<typeof adminWalletDetailQuerySchema>;

export { isUuid };

// ---------------------------------------------------------------------------------------------------------------------
// Loại dòng sổ (kind)
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Phân loại ổn định của một dòng sổ cái, suy ra KHÔNG đổi schema từ PaymentTransaction mà nó liên kết (`WalletLedgerEntry.transactionId` là khoá ngoại cứng):
 *
 *   transaction.refundOfTransactionId != null   -> "REFUND"   (một dòng hoàn tiền, bất kể purpose ghi gì)
 *   transaction.purpose = REFUND                -> "REFUND"
 *   transaction.purpose = GYM_MEMBERSHIP        -> "GYM_MEMBERSHIP"
 *   transaction.purpose = PT_CONTRACT           -> "PT_CONTRACT"
 *   transaction.purpose = GYM_PT_COMBO          -> "GYM_PT_COMBO"
 *   transaction.purpose = WALLET_TOPUP          -> "WALLET_TOPUP"
 *   transaction.purpose = TRAINING_PACKAGE_PURCHASE      -> "TRAINING_PACKAGE_PURCHASE"
 *   transaction.purpose = PERSONALIZED_SERVICE_PURCHASE  -> "PERSONALIZED_SERVICE_PURCHASE"
 *   transaction.purpose = AI_SUBSCRIPTION                -> "AI_SUBSCRIPTION"
 *   transaction.purpose = WITHDRAWAL            -> "WITHDRAWAL"
 *   bất cứ thứ gì khác (purpose thêm sau)       -> "OTHER"
 *
 * Nó nói luồng nghiệp vụ NÀO sinh ra dòng sổ, không nói chuyện gì xảy ra bên trong luồng (release, holdback, clawback...): cặp `entryType` + `bucket` đã cho biết tiền di chuyển thế nào. Chỉ là dữ liệu trình bày; không gì đọc nó.
 */
export type WalletEntryKind =
  | 'REFUND'
  | 'GYM_MEMBERSHIP'
  | 'PT_CONTRACT'
  | 'GYM_PT_COMBO'
  | 'WALLET_TOPUP'
  | 'TRAINING_PACKAGE_PURCHASE'
  | 'PERSONALIZED_SERVICE_PURCHASE'
  | 'AI_SUBSCRIPTION'
  | 'WITHDRAWAL'
  | 'OTHER';

const PURPOSE_KIND: Record<string, WalletEntryKind> = {
  REFUND: 'REFUND',
  GYM_MEMBERSHIP: 'GYM_MEMBERSHIP',
  PT_CONTRACT: 'PT_CONTRACT',
  GYM_PT_COMBO: 'GYM_PT_COMBO',
  WALLET_TOPUP: 'WALLET_TOPUP',
  TRAINING_PACKAGE_PURCHASE: 'TRAINING_PACKAGE_PURCHASE',
  PERSONALIZED_SERVICE_PURCHASE: 'PERSONALIZED_SERVICE_PURCHASE',
  AI_SUBSCRIPTION: 'AI_SUBSCRIPTION',
  WITHDRAWAL: 'WITHDRAWAL',
};

export function walletEntryKind(txn: { purpose: string; refundOfTransactionId: string | null } | null | undefined): WalletEntryKind {
  if (!txn) return 'OTHER';
  if (txn.refundOfTransactionId) return 'REFUND';
  return Object.prototype.hasOwnProperty.call(PURPOSE_KIND, txn.purpose) ? PURPOSE_KIND[txn.purpose] : 'OTHER';
}

// ---------------------------------------------------------------------------------------------------------------------
// DTO
// ---------------------------------------------------------------------------------------------------------------------

const money = (d: Prisma.Decimal): string => d.toFixed(2);

export interface WalletDto {
  id: string;
  ownerType: string;
  ownerId: string;
  availableBalance: string;
  pendingBalance: string;
  lockedBalance: string;
  holdbackBalance: string;
  status: string;
  createdAt: string;
  updatedAt: string;
}

export function toWalletDto(r: Prisma.WalletGetPayload<object>): WalletDto {
  return {
    id: r.id,
    ownerType: r.ownerType as string,
    ownerId: r.ownerId,
    availableBalance: money(r.availableBalance),
    pendingBalance: money(r.pendingBalance),
    lockedBalance: money(r.lockedBalance),
    holdbackBalance: money(r.holdbackBalance),
    status: r.status as string,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

type EntryRow = Prisma.WalletLedgerEntryGetPayload<{ include: { transaction: { select: { purpose: true; refundOfTransactionId: true } } } }>;

export function toWalletEntryDto(r: EntryRow) {
  return {
    id: r.id,
    transactionId: r.transactionId,
    entryType: r.entryType as string,
    bucket: r.bucket as string,
    amount: money(r.amount),
    balanceBefore: money(r.balanceBefore),
    balanceAfter: money(r.balanceAfter),
    kind: walletEntryKind(r.transaction),
    createdAt: r.createdAt.toISOString(),
  };
}

export interface AdminWalletDetail {
  wallet: WalletDto;
  entries: {
    total: number;
    limit: number;
    offset: number;
    hasMore: boolean;
    items: ReturnType<typeof toWalletEntryDto>[];
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Các truy vấn đọc
// ---------------------------------------------------------------------------------------------------------------------

async function list(q: AdminWalletsQuery) {
  const where: Prisma.WalletWhereInput = {
    ...(q.ownerType ? { ownerType: q.ownerType } : {}),
    ...(q.ownerId !== undefined ? { ownerId: q.ownerId } : {}),
  };
  const [total, rows] = await prisma.$transaction([
    prisma.wallet.count({ where }),
    prisma.wallet.findMany({ where, orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }], skip: q.offset, take: q.limit }),
  ]);
  return {
    total,
    limit: q.limit,
    offset: q.offset,
    hasMore: q.offset + rows.length < total,
    items: rows.map(toWalletDto),
  };
}

/** `null` khi ví không tồn tại. */
async function detail(id: string, q: AdminWalletDetailQuery): Promise<AdminWalletDetail | null> {
  const wallet = await prisma.wallet.findUnique({ where: { id } });
  if (!wallet) return null;
  const where: Prisma.WalletLedgerEntryWhereInput = {
    walletId: id,
    ...(q.from || q.to ? { createdAt: { ...(q.from ? { gte: q.from } : {}), ...(q.to ? { lt: q.to } : {}) } } : {}),
  };
  const [total, rows] = await prisma.$transaction([
    prisma.walletLedgerEntry.count({ where }),
    prisma.walletLedgerEntry.findMany({
      where,
      include: { transaction: { select: { purpose: true, refundOfTransactionId: true } } },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      skip: q.entriesOffset,
      take: q.entriesLimit,
    }),
  ]);
  return {
    wallet: toWalletDto(wallet),
    entries: {
      total,
      limit: q.entriesLimit,
      offset: q.entriesOffset,
      hasMore: q.entriesOffset + rows.length < total,
      items: rows.map(toWalletEntryDto),
    },
  };
}

/** Là object (không phải các hàm rời) để test route thay được một method mà không đụng database. */
export const adminWalletsService = { list, detail };
