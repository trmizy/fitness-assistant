import { Prisma } from '../generated/prisma';
import { prisma } from '../repositories/prisma';

/**
 * PHÁT HIỆN chỉ đọc các dòng mà bug cũ đã làm hỏng.
 *
 * Trước đây, client huỷ đơn personalized-service hoặc membership gym khi đang ở trang ngân hàng rồi vẫn trả, để lại một giao dịch mà service sở hữu trả lời "ok" và payment-service
 * đánh dấu ACTIVATED, trong khi đích đã CANCELLED và tiền của client nằm trong bucket PENDING của các đối tác. Các dòng này KHÔNG được tự sửa (quyết định của chủ dự án: xử lý theo
 * từng nhóm sau khi kiểm kê production); hàm này chỉ liệt kê chúng cho báo cáo đối soát của admin.
 *
 * payment-service không sở hữu trạng thái đơn/membership nào, nên caller cung cấp `lookupTargetStatus` (báo cáo nối nó với các route nội bộ chỉ đọc của gym-service / ai-service:
 * target-status.client.ts).
 *
 * Kết quả cho mỗi khoản thanh toán sản phẩm PAID + ACTIVATED:
 *   - service sở hữu nói đích còn sống (ACTIVE, EXPIRED, ...)               -> đếm vào `activeValid`, không liệt kê;
 *   - service sở hữu nói CANCELLED/REFUNDED, tiền còn giữ, client chưa hoàn -> `cancelled` (cảnh báo);
 *   - service sở hữu nói CANCELLED/REFUNDED và client đã được hoàn           -> `refundCompleted` (hoàn >= kỳ vọng) hoặc
 *                                                                              `refundShort` (nối với sổ cái và mọi nghĩa vụ OPEN);
 *   - tra cứu lỗi / timeout / service sở hữu không có dòng đó / không có tra cứu -> `unverified` (chờ xác minh, trung tính).
 *
 * Quy tắc chính xác: tiền còn nằm trong PENDING không nói GÌ về trạng thái đích (membership hay đơn ACTIVE bình thường giữ tiền trong PENDING cho đến khi release), nên CANCELLED không
 * bao giờ được suy ra từ sổ cái. Một dòng chỉ được xếp CANCELLED khi `lookupTargetStatus` trả CANCELLED (hoặc REFUNDED với đơn); tra cứu trả null / ném lỗi là "unverified"; trạng thái
 * khác là "còn sống". Không truyền tra cứu thì mọi dòng được liệt kê là unverified.
 *
 * Việc huỷ-sau-kích-hoạt hợp lệ (hoàn hoặc mất tiền qua thao tác sổ cái riêng) không bị nhầm với lỗi: giao dịch bản thân là REFUND, mang dấu `unactivatedRefund`, hoặc (chỉ nhóm unverified)
 * đã có giao dịch con REFUND thì bị bỏ qua.
 */
export type TargetRef = { id: string; relatedEntityType: string; relatedEntityId: string };

/**
 * `prime` (tuỳ chọn) cho tra cứu lấy mọi ứng viên bằng vài lời gọi theo lô trước vòng lặp từng dòng;
 * `ownerRefundedAmount` (tuỳ chọn) lộ ra số mà service sở hữu nói đã hoàn (chỉ với đơn personalized).
 */
export type TargetStatusLookup = ((txn: TargetRef) => Promise<string | null>) & {
  prime?: (txns: TargetRef[]) => Promise<void>;
  ownerRefundedAmount?: (txn: TargetRef) => number | null;
};

export type ProductPaymentOutcome = 'CANCELLED_PAID' | 'UNVERIFIED' | 'REFUND_COMPLETED' | 'REFUND_SHORT';

export interface ActivatedButCancelledRow {
  transactionId: string;
  relatedEntityType: string;
  relatedEntityId: string;
  payerId: string;
  amount: string;
  targetStatus: string;
  outcome: ProductPaymentOutcome;
  /** Vẫn đang được giữ trong bucket PENDING của đối tác thay cho giao dịch này. */
  partnerPendingRemaining: string;
  /** Các khoản hoàn mà client đã nhận cho giao dịch này (sổ cái; 0.00 với nhóm cảnh báo). */
  clientRefundCredited: string;
  /** Số mà service sở hữu nói đã hoàn (chỉ đơn personalized), không thì null. */
  ownerRefundedAmount: string | null;
  /** Số client lẽ ra được trả lại trừ số sổ cái cho thấy (dòng refund-short), không thì 0.00. */
  refundShortBy: string;
  /** Các nghĩa vụ chưa trả OPEN ghi trên giao dịch này. */
  openObligationUnpaid: string;
}

const PRODUCTS = ['PERSONALIZED_SERVICE_PURCHASE', 'GYM_MEMBERSHIP'] as const;
/** Trạng thái của service sở hữu nghĩa là "đích này không còn tồn tại như một sản phẩm đang sống". */
const TERMINATED = new Set(['CANCELLED', 'REFUNDED']);
const CENT = new Prisma.Decimal('0.01');

interface Scan {
  found: Array<{ outcome: ProductPaymentOutcome; row: ActivatedButCancelledRow }>;
  /** Ứng viên mà service sở hữu xác nhận còn sống: không phải vấn đề, chỉ đếm. */
  activeValid: number;
}

async function scanCandidates(lookupTargetStatus: TargetStatusLookup | null, opts: { limit?: number }): Promise<Scan> {
  const candidates = await prisma.paymentTransaction.findMany({
    where: {
      status: 'PAID',
      activationStatus: 'ACTIVATED',
      purpose: { not: 'REFUND' },
      relatedEntityType: { in: [...PRODUCTS] },
      relatedEntityId: { not: null },
    },
    orderBy: { createdAt: 'asc' },
    take: opts.limit ?? 1000,
  });

  const usable = candidates.filter((t) => !(t.metadata as Record<string, unknown> | null)?.unactivatedRefund);
  const ref = (t: (typeof usable)[number]): TargetRef => ({
    id: t.id,
    relatedEntityType: String(t.relatedEntityType),
    relatedEntityId: t.relatedEntityId as string,
  });
  if (lookupTargetStatus?.prime) {
    try {
      await lookupTargetStatus.prime(usable.map(ref));
    } catch {
      // prime lỗi để mọi dòng chưa được giải quyết -> chờ xác minh ở dưới
    }
  }

  const found: Scan['found'] = [];
  let activeValid = 0;
  for (const txn of usable) {
    let targetStatus: string | null = null;
    if (lookupTargetStatus) {
      try {
        targetStatus = await lookupTargetStatus(ref(txn));
      } catch {
        targetStatus = null;
      }
    }
    const known = targetStatus !== null && targetStatus !== undefined;
    const terminated = known && TERMINATED.has(targetStatus as string);
    // Service sở hữu trả lời một trạng thái còn sống (ACTIVE, EXPIRED, ...): không phải vấn đề, chỉ đếm.
    if (known && !terminated) {
      activeValid += 1;
      continue;
    }

    const children = await prisma.paymentTransaction.findMany({ where: { refundOfTransactionId: txn.id }, select: { id: true } });
    if (!terminated && children.length > 0) continue; // unverified: a legitimate refund path, as before
    const ids = [txn.id, ...children.map((c) => c.id)];

    const entries = await prisma.walletLedgerEntry.findMany({
      where: { transactionId: { in: ids } },
      include: { wallet: { select: { ownerType: true } } },
    });
    let partnerPending = new Prisma.Decimal(0);
    let clientRefund = new Prisma.Decimal(0);
    for (const e of entries) {
      const amt = new Prisma.Decimal(e.amount);
      if (e.wallet.ownerType !== 'CLIENT' && e.bucket === 'PENDING') {
        partnerPending = e.entryType === 'CREDIT' ? partnerPending.plus(amt) : partnerPending.minus(amt);
      } else if (e.wallet.ownerType === 'CLIENT' && e.bucket === 'AVAILABLE' && e.entryType === 'CREDIT' && /refund/i.test(e.description ?? '')) {
        clientRefund = clientRefund.plus(amt);
      }
    }

    const amount = new Prisma.Decimal(txn.amount);
    let outcome: ProductPaymentOutcome;
    let shortBy = new Prisma.Decimal(0);
    let ownerRefunded: number | null = null;
    if (terminated) {
      ownerRefunded = lookupTargetStatus?.ownerRefundedAmount?.(ref(txn)) ?? null;
      if (clientRefund.lessThanOrEqualTo(0)) {
        if (partnerPending.lessThanOrEqualTo(0)) continue; // released to the partners with no refund: a self-cancel, not this defect
        outcome = 'CANCELLED_PAID';
      } else {
        // Số hoàn client lẽ ra nhận: số mà chủ nói đã hoàn (đơn), không thì toàn bộ khoản thanh toán.
        const expected = ownerRefunded !== null && ownerRefunded > 0 ? new Prisma.Decimal(ownerRefunded) : amount;
        if (clientRefund.plus(CENT).greaterThanOrEqualTo(expected)) {
          outcome = 'REFUND_COMPLETED';
        } else {
          outcome = 'REFUND_SHORT';
          shortBy = expected.minus(clientRefund);
        }
      }
    } else {
      if (partnerPending.lessThanOrEqualTo(0) || clientRefund.greaterThan(0)) continue;
      outcome = 'UNVERIFIED';
    }

    const open = await prisma.contractUnpaidObligation.findMany({
      // vẫn còn nợ client: mở, đang xem, hoặc khoản thanh toán đã duyệt / ghi nhận nhưng chưa được XÁC MINH
      where: { transactionId: { in: ids }, status: { in: ['OPEN', 'UNDER_REVIEW', 'APPROVED_FOR_PAYMENT', 'AWAITING_EVIDENCE'] } },
      select: { unpaid: true },
    });
    const openUnpaid = open.reduce((a, o) => a.plus(new Prisma.Decimal(o.unpaid)), new Prisma.Decimal(0));

    found.push({
      outcome,
      row: {
        transactionId: txn.id,
        relatedEntityType: String(txn.relatedEntityType),
        relatedEntityId: txn.relatedEntityId as string,
        payerId: txn.payerId,
        amount: amount.toFixed(2),
        targetStatus: terminated ? (targetStatus as string) : 'UNVERIFIED',
        outcome,
        partnerPendingRemaining: partnerPending.toFixed(2),
        clientRefundCredited: clientRefund.toFixed(2),
        ownerRefundedAmount: ownerRefunded === null ? null : new Prisma.Decimal(ownerRefunded).toFixed(2),
        refundShortBy: shortBy.toFixed(2),
        openObligationUnpaid: openUnpaid.toFixed(2),
      },
    });
  }
  return { found, activeValid };
}

/** Các dòng mà service sở hữu báo đích CANCELLED (và tiền vẫn đang giữ, client chưa được hoàn). */
export async function findActivatedButCancelledTargets(
  lookupTargetStatus: TargetStatusLookup,
  opts: { limit?: number } = {},
): Promise<ActivatedButCancelledRow[]> {
  return (await scanCandidates(lookupTargetStatus, opts)).found.filter((x) => x.outcome === 'CANCELLED_PAID').map((x) => x.row);
}

export interface ProductPaymentClassification {
  /** Chủ xác nhận đã huỷ, tiền còn giữ, client chưa hoàn: cảnh báo. */
  cancelled: ActivatedButCancelledRow[];
  /** Không xác định được trạng thái (tra cứu lỗi / timeout / không có): "chờ xác minh" trung tính. */
  unverified: ActivatedButCancelledRow[];
  /** Chủ xác nhận đã huỷ và client đã được hoàn đúng kỳ vọng. */
  refundCompleted: ActivatedButCancelledRow[];
  /** Chủ xác nhận đã huỷ và client được hoàn ít hơn kỳ vọng. */
  refundShort: ActivatedButCancelledRow[];
  /** Chủ xác nhận đích còn sống: chỉ đếm, không liệt kê. */
  activeValid: number;
}

export async function classifyActivatedProductPayments(
  lookupTargetStatus: TargetStatusLookup | null,
  opts: { limit?: number } = {},
): Promise<ProductPaymentClassification> {
  const { found, activeValid } = await scanCandidates(lookupTargetStatus, opts);
  const pick = (o: ProductPaymentOutcome) => found.filter((x) => x.outcome === o).map((x) => x.row);
  return {
    cancelled: pick('CANCELLED_PAID'),
    unverified: pick('UNVERIFIED'),
    refundCompleted: pick('REFUND_COMPLETED'),
    refundShort: pick('REFUND_SHORT'),
    activeValid,
  };
}
