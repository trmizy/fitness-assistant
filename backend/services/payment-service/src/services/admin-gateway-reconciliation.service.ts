/**
 * Đối chiếu cổng <-> Gymini, mức L2, CHỈ ĐỌC.
 *
 * PHẠM VI (L2): chỉ so các giao dịch của chính Gymini với những gì cổng GỬI LẠI và Gymini ĐÃ LƯU (payment_webhook_events: bản ghi IPN / return trên trình duyệt / poll chủ động).
 * Ở đây không có file đối soát hay API settlement của cổng, nên đây KHÔNG phải đối soát độc lập với sổ sách của chính cổng.
 *
 * Không bao giờ trả ra: PaymentWebhookEvent.payload (chỉ có hai giá trị đơn được SUY RA từ nó trong SQL, cờ thành công và số tiền VNĐ nguyên, còn payload hay bí mật nào cũng không rời DB),
 * metadata giao dịch, id ví. Tiền trả về là chuỗi thập phân với hai chữ số lẻ (số đã lưu qua Decimal.toFixed(2); số VNĐ nguyên cổng báo được nối thêm ".00" bằng nối chuỗi, không qua số thực).
 *
 * Cách lưu event của từng cổng (đọc từ webhook.routes.ts, vnpay-callback.service.ts, webhook.service.ts và verifyWebhookSignature của các provider đang chạy):
 *   - dòng được upsert bởi handleEvent() với payload = normalized.raw, providerTransactionId = mã tham chiếu MÌNH đưa cho cổng;
 *   - VNPAY    payload = các tham số vnp_*. Đã trả <=> vnp_ResponseCode = '00' VÀ vnp_TransactionStatus = '00'.
 *              Số tiền = vnp_Amount, con số x100 (vnpayMinorToVnd). providerEventId 'vnpay_ipn:...' / 'vnpay_return:...'.
 *              Callback bị từ chối vì số tiền (RspCode 04) KHÔNG được lưu như event, chỉ nằm ở metadata.gatewayDiscrepancy.
 *   - ZALOPAY  payload = `data` đã giải mã. ZaloPay chỉ gọi callback khi thu thành công nên mọi callback đã lưu đều là thành công. Số tiền = `amount`, VNĐ thường.
 *   - PAYOS    (ĐÃ NGỪNG 2026-11-11, chỉ còn lịch sử, không có dòng mới; vẫn được đọc để dòng cũ hiển thị) payload = `data` của webhook (code/success của phong bì KHÔNG được lưu).
 *              Thành công đọc từ data.code = '00'; code nói thông báo đã trả cần cả phong bì VÀ data đều '00', nên payload mâu thuẫn với phong bì của nó sẽ bị đọc sai, nhưng đó không phải dạng PayOS tạo ra.
 *              Số tiền = `amount`, VNĐ thường.
 *   - MOMO     (ĐÃ NGỪNG 2026-11-11, chỉ còn lịch sử, không có dòng mới; vẫn được đọc để dòng cũ hiển thị) payload = toàn bộ IPN. Đã trả <=> resultCode = 0. Số tiền = `amount`, VNĐ thường.
 *   - poll chủ động (pollAndSettle) CŨNG lưu một dòng (providerEventId 'poll_<txn>_<ms>') có payload là response QUERY của cổng, mỗi provider một dạng: dòng poll không bao giờ được parse
 *     (thành công/số tiền để NULL) và không tính là callback của cổng.
 *   - MOCK không có event (provider đã gỡ); STRIPE / MANUAL_BANK_TRANSFER không có bộ xác minh nên ngoài phạm vi.
 * "Giao dịch khớp" luôn nghĩa là payment_transactions có CÙNG provider VÀ providerTransactionId (đúng luật handleEvent dùng; không bao giờ khớp chéo provider).
 *
 * Các nhóm và luật chính xác (cửa sổ = [from, to); mỗi nhóm tối đa 100 dòng, `truncated` khi còn nữa):
 *   WEBHOOK_UNPROCESSED       event.createdAt trong cửa sổ, processedAt IS NULL, createdAt cũ hơn 10 phút trước generatedAt, và có giao dịch khớp. (Event không có giao dịch khớp chỉ hiện ở
 *                             WEBHOOK_ORPHAN, để một event không bị đếm hai lần vì cùng lý do.)
 *   WEBHOOK_ORPHAN            event.createdAt trong cửa sổ và KHÔNG có giao dịch khớp (kể cả mã tham chiếu null).
 *   GATEWAY_SUCCESS_NOT_PAID  event không phải poll có createdAt trong cửa sổ, cờ thành công TRUE, cũ hơn 10 phút, giao dịch khớp có status KHÔNG thuộc (PAID, REFUNDED), và giao dịch KHÔNG mang
 *                             metadata.gatewayDiscrepancy (những giao dịch đó đã có ở GET /admin/payments/gateway-discrepancies).
 *   REPORTED_AMOUNT_MISMATCH  event không phải poll có createdAt trong cửa sổ, cờ thành công TRUE, số tiền VNĐ nguyên parse được đáng tin và khác transaction.amount, và giao dịch KHÔNG mang
 *                             metadata.gatewayDiscrepancy (cùng lý do). Giao dịch bị bỏ vì lý do đó được đếm ở counts.coveredByGatewayDiscrepancies.
 *   PAID_WITHOUT_GATEWAY_EVENT giao dịch PAID, provider thuộc (VNPAY, ZALOPAY, cộng PAYOS, MOMO đã ngừng cho dòng cũ), purpose là loại mà cổng trả (cùng tập mà vnpay-callback.service.ts settle),
 *                             COALESCE(paidAt, createdAt) trong cửa sổ, và KHÔNG có event không phải poll cùng provider + providerTransactionId. Mức độ info: việc xác nhận có thể hợp lệ đến từ poll chủ động
 *                             (pollAndSettle); ghi chú của mục nói có bản ghi poll hay không.
 */
import { z } from 'zod';
import { Prisma } from '../generated/prisma';
import { prisma } from '../repositories/prisma';

export const GATEWAY_RECONCILIATION_ITEM_CAP = 100;
const DEFAULT_WINDOW_DAYS = 30;
const MAX_WINDOW_DAYS = 92;
const UNPROCESSED_GRACE_MS = 10 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
export const gatewayIsoDate = z
  .string()
  .refine((s) => ISO_DATE_RE.test(s) && !Number.isNaN(Date.parse(s)), 'ngày không hợp lệ')
  .transform((s) => new Date(s));

export const gatewayReconciliationQuerySchema = z
  .object({ from: gatewayIsoDate.optional(), to: gatewayIsoDate.optional() })
  .strict();

export type GatewayReconciliationQuery = z.output<typeof gatewayReconciliationQuerySchema>;

export type GatewayReconciliationSeverity = 'danger' | 'warning' | 'info';

export interface GatewayReconciliationItem {
  transactionId: string | null;
  webhookEventId: string | null;
  provider: string;
  providerTransactionId: string | null;
  transactionStatus: string | null;
  /** Số tiền đã lưu của giao dịch, "123456.00"; null khi mục không có giao dịch. */
  amount: string | null;
  /** Số cổng báo, VNĐ nguyên kèm ".00"; null khi vắng hoặc không đọc chắc được. */
  reportedAmount: string | null;
  /** createdAt của dòng chủ thể: event với các nhóm theo event, giao dịch với PAID_WITHOUT_GATEWAY_EVENT. */
  createdAt: string;
  note: string;
}

export interface GatewayReconciliationCategory {
  code: GatewayReconciliationCategoryCode;
  label: string;
  severity: GatewayReconciliationSeverity;
  items: GatewayReconciliationItem[];
  truncated: boolean;
}

export type GatewayReconciliationCategoryCode =
  | 'WEBHOOK_UNPROCESSED'
  | 'WEBHOOK_ORPHAN'
  | 'GATEWAY_SUCCESS_NOT_PAID'
  | 'REPORTED_AMOUNT_MISMATCH'
  | 'PAID_WITHOUT_GATEWAY_EVENT';

export interface GatewayReconciliationReport {
  scope: 'L2';
  from: string;
  to: string;
  generatedAt: string;
  counts: {
    webhookEventsInRange: number;
    paidGatewayTransactionsInRange: number;
    webhookUnprocessed: number;
    webhookOrphan: number;
    gatewaySuccessNotPaid: number;
    reportedAmountMismatch: number;
    paidWithoutGatewayEvent: number;
    /** Giao dịch có event lệch giá/trạng thái nhưng đã được liệt kê ở gateway-discrepancies. */
    coveredByGatewayDiscrepancies: number;
  };
  categories: GatewayReconciliationCategory[];
}

export class GatewayWindowError extends Error {}

/** Xác định cửa sổ: from bao gồm, to không bao gồm, mặc định 30 ngày gần nhất kết thúc lúc này, tối đa 92 ngày. */
export function resolveGatewayWindow(q: GatewayReconciliationQuery, now: Date): { from: Date; to: Date } {
  const to = q.to ?? now;
  const from = q.from ?? new Date(to.getTime() - DEFAULT_WINDOW_DAYS * DAY_MS);
  if (!(from < to)) throw new GatewayWindowError('from phải trước to');
  if (to.getTime() - from.getTime() > MAX_WINDOW_DAYS * DAY_MS) throw new GatewayWindowError(`khoảng thời gian tối đa ${MAX_WINDOW_DAYS} ngày`);
  return { from, to };
}

const PROVIDER_NAME: Record<string, string> = { VNPAY: 'VNPay', ZALOPAY: 'ZaloPay', PAYOS: 'PayOS', MOMO: 'MoMo' };
const STATUS_VI: Record<string, string> = {
  PENDING: 'đang chờ thanh toán',
  PROCESSING: 'đang xử lý',
  FAILED: 'thất bại',
  CANCELLED: 'đã hủy',
  PAID: 'đã thanh toán',
  REFUNDED: 'đã hoàn tiền',
};
const providerVi = (p: string) => PROVIDER_NAME[p] ?? 'cổng thanh toán';
const statusVi = (s: string | null) => (s ? STATUS_VI[s] ?? 'không rõ' : 'không rõ');
const money = (d: Prisma.Decimal | string | null): string | null => (d === null ? null : new Prisma.Decimal(d).toFixed(2));
const reported = (digits: string | null): string | null => (digits === null ? null : `${digits}.00`);

// Các cổng có đường lưu event: hai cổng đang chạy cộng PAYOS/MOMO đã ngừng, giữ để dòng cũ còn hiển thị (xem comment đầu file).
const GATEWAYS_SQL = Prisma.sql`('VNPAY', 'ZALOPAY', 'PAYOS', 'MOMO')`;
// Các purpose mà một checkout cổng trả: cùng tập GATEWAY_PURPOSES mà vnpay-callback.service.ts settle.
const GATEWAY_PURPOSES_SQL = Prisma.sql`('WALLET_TOPUP', 'PT_CONTRACT', 'GYM_MEMBERSHIP', 'TRAINING_PACKAGE_PURCHASE', 'PERSONALIZED_SERVICE_PURCHASE', 'AI_SUBSCRIPTION')`;

interface EventRow {
  id: string;
  provider: string;
  provider_transaction_id: string | null;
  processed_at: Date | null;
  retry_count: number;
  created_at: Date;
  gw_success: boolean | null;
  gw_amount_vnd: string | null;
  txn_id: string | null;
  txn_status: string | null;
  txn_amount: Prisma.Decimal | null;
  total: bigint;
}

interface PaidRow {
  id: string;
  provider: string;
  provider_transaction_id: string | null;
  status: string;
  amount: Prisma.Decimal;
  created_at: Date;
  has_poll: boolean;
  total: bigint;
}

/**
 * Các event cổng trong cửa sổ cùng hai giá trị đơn SUY RA (xem comment đầu file cho cách đọc của từng provider) và giao dịch khớp. Cố ý dùng CASE lồng nhau: SQL không đảm bảo thứ tự
 * đánh giá trái-sang-phải của AND, nên rào regex và phép ép kiểu số phụ thuộc vào nó phải nằm ở các tầng CASE khác nhau.
 */
function eventsCte(from: Date, to: Date): Prisma.Sql {
  return Prisma.sql`
    WITH evt AS (
      SELECT e.id, e.provider::text AS provider, e.provider_transaction_id, e.processed_at, e.retry_count, e.created_at,
        (left(e.provider_event_id, 5) = 'poll_') AS is_poll,
        CASE
          WHEN left(e.provider_event_id, 5) = 'poll_' THEN NULL
          WHEN e.provider::text = 'VNPAY' THEN
            CASE WHEN e.payload->>'vnp_ResponseCode' IS NULL THEN NULL
                 ELSE (e.payload->>'vnp_ResponseCode' = '00' AND COALESCE(e.payload->>'vnp_TransactionStatus', '') = '00') END
          WHEN e.provider::text = 'ZALOPAY' THEN CASE WHEN e.payload->>'app_trans_id' IS NULL THEN NULL ELSE TRUE END
          WHEN e.provider::text = 'PAYOS' THEN CASE WHEN e.payload->>'code' IS NULL THEN NULL ELSE (e.payload->>'code' = '00') END
          WHEN e.provider::text = 'MOMO' THEN CASE WHEN e.payload->>'resultCode' IS NULL THEN NULL ELSE (e.payload->>'resultCode' = '0') END
        END AS gw_success,
        CASE
          WHEN left(e.provider_event_id, 5) = 'poll_' THEN NULL
          WHEN e.provider::text = 'VNPAY' THEN
            CASE WHEN e.payload->>'vnp_Amount' ~ '^[0-9]{1,18}$' THEN
              CASE WHEN (e.payload->>'vnp_Amount')::numeric % 100 = 0 THEN ((e.payload->>'vnp_Amount')::numeric / 100)::bigint::text END
            END
          ELSE
            CASE WHEN e.payload->>'amount' ~ '^[0-9]{1,18}$' THEN ((e.payload->>'amount')::numeric)::bigint::text END
        END AS gw_amount_vnd
      FROM payment_webhook_events e
      WHERE e.provider::text IN ${GATEWAYS_SQL}
        AND e.created_at >= ${from} AND e.created_at < ${to}
    ), j AS (
      SELECT evt.*, t.id AS txn_id, t.status::text AS txn_status, t.amount AS txn_amount,
             COALESCE(t.has_discrepancy, FALSE) AS txn_flagged
      FROM evt
      LEFT JOIN LATERAL (
        SELECT pt.id, pt.status, pt.amount, (pt.metadata->'gatewayDiscrepancy' IS NOT NULL) AS has_discrepancy
        FROM payment_transactions pt
        WHERE pt.provider::text = evt.provider AND pt.provider_transaction_id = evt.provider_transaction_id
        ORDER BY pt.created_at ASC, pt.id ASC
        LIMIT 1
      ) t ON TRUE
    )`;
}

type EventCategoryDef = {
  code: GatewayReconciliationCategoryCode;
  label: string;
  severity: GatewayReconciliationSeverity;
  where: (cutoff: Date) => Prisma.Sql;
  note: (r: EventRow) => string;
};

const EVENT_CATEGORIES: EventCategoryDef[] = [
  {
    code: 'WEBHOOK_UNPROCESSED',
    label: 'Sự kiện cổng chưa được xử lý',
    severity: 'danger',
    where: (cutoff) => Prisma.sql`processed_at IS NULL AND created_at < ${cutoff} AND txn_id IS NOT NULL`,
    note: (r) =>
      `Gymini đã nhận sự kiện từ ${providerVi(r.provider)} nhưng chưa xử lý xong sau hơn 10 phút (đã thử lại ${r.retry_count} lần). Giao dịch đang ở trạng thái "${statusVi(r.txn_status)}".`,
  },
  {
    code: 'WEBHOOK_ORPHAN',
    label: 'Sự kiện cổng không khớp giao dịch nào',
    severity: 'warning',
    where: () => Prisma.sql`txn_id IS NULL`,
    note: (r) =>
      `Sự kiện từ ${providerVi(r.provider)} không khớp với giao dịch nào của Gymini${r.provider_transaction_id ? '' : ' (không có mã tham chiếu)'}${r.gw_success === true ? '; cổng báo đã thu tiền thành công' : ''}.`,
  },
  {
    code: 'GATEWAY_SUCCESS_NOT_PAID',
    label: 'Cổng báo thành công nhưng giao dịch chưa thanh toán',
    severity: 'danger',
    where: (cutoff) =>
      Prisma.sql`gw_success IS TRUE AND created_at < ${cutoff} AND txn_id IS NOT NULL AND txn_status NOT IN ('PAID', 'REFUNDED') AND NOT txn_flagged`,
    note: (r) =>
      `${providerVi(r.provider)} báo thanh toán thành công nhưng giao dịch của Gymini đang ở trạng thái "${statusVi(r.txn_status)}"${r.processed_at ? '' : ' và sự kiện chưa được xử lý'}.`,
  },
  {
    code: 'REPORTED_AMOUNT_MISMATCH',
    label: 'Số tiền cổng báo khác số tiền giao dịch',
    severity: 'danger',
    where: () =>
      Prisma.sql`gw_success IS TRUE AND txn_id IS NOT NULL AND gw_amount_vnd IS NOT NULL AND gw_amount_vnd::numeric <> txn_amount AND NOT txn_flagged`,
    note: (r) =>
      `Số tiền ${providerVi(r.provider)} báo về khác số tiền của giao dịch (trạng thái "${statusVi(r.txn_status)}"). Giao dịch này chưa nằm trong danh sách lệch số tiền của cổng.`,
  },
];

type Built = { category: GatewayReconciliationCategory; total: number };

async function eventCategory(def: EventCategoryDef, from: Date, to: Date, cutoff: Date): Promise<Built> {
  const rows = await prisma.$queryRaw<EventRow[]>(Prisma.sql`
    ${eventsCte(from, to)}
    SELECT j.id, j.provider, j.provider_transaction_id, j.processed_at, j.retry_count, j.created_at, j.gw_success, j.gw_amount_vnd,
           j.txn_id, j.txn_status, j.txn_amount, count(*) OVER() AS total
    FROM j
    WHERE ${def.where(cutoff)}
    ORDER BY j.created_at DESC, j.id ASC
    LIMIT ${GATEWAY_RECONCILIATION_ITEM_CAP + 1}`);
  const total = rows.length ? Number(rows[0].total) : 0;
  const category: GatewayReconciliationCategory = {
    code: def.code,
    label: def.label,
    severity: def.severity,
    truncated: total > GATEWAY_RECONCILIATION_ITEM_CAP,
    items: rows.slice(0, GATEWAY_RECONCILIATION_ITEM_CAP).map((r) => ({
      transactionId: r.txn_id,
      webhookEventId: r.id,
      provider: r.provider,
      providerTransactionId: r.provider_transaction_id,
      transactionStatus: r.txn_status,
      amount: money(r.txn_amount),
      reportedAmount: reported(r.gw_amount_vnd),
      createdAt: r.created_at.toISOString(),
      note: def.note(r),
    })),
  };
  return { category, total };
}

async function paidWithoutEventCategory(from: Date, to: Date): Promise<Built> {
  const rows = await prisma.$queryRaw<PaidRow[]>(Prisma.sql`
    SELECT t.id, t.provider::text AS provider, t.provider_transaction_id, t.status::text AS status, t.amount, t.created_at,
           EXISTS (
             SELECT 1 FROM payment_webhook_events p
             WHERE p.provider = t.provider AND p.provider_transaction_id = t.provider_transaction_id AND left(p.provider_event_id, 5) = 'poll_'
           ) AS has_poll,
           count(*) OVER() AS total
    FROM payment_transactions t
    WHERE t.status = 'PAID'
      AND t.provider::text IN ${GATEWAYS_SQL}
      AND t.purpose::text IN ${GATEWAY_PURPOSES_SQL}
      AND COALESCE(t.paid_at, t.created_at) >= ${from} AND COALESCE(t.paid_at, t.created_at) < ${to}
      AND NOT EXISTS (
        SELECT 1 FROM payment_webhook_events e
        WHERE e.provider = t.provider AND e.provider_transaction_id = t.provider_transaction_id AND left(e.provider_event_id, 5) <> 'poll_'
      )
    ORDER BY t.created_at DESC, t.id ASC
    LIMIT ${GATEWAY_RECONCILIATION_ITEM_CAP + 1}`);
  const total = rows.length ? Number(rows[0].total) : 0;
  const category: GatewayReconciliationCategory = {
    code: 'PAID_WITHOUT_GATEWAY_EVENT',
    label: 'Đã thanh toán nhưng chưa có sự kiện cổng gửi về',
    severity: 'info',
    truncated: total > GATEWAY_RECONCILIATION_ITEM_CAP,
    items: rows.slice(0, GATEWAY_RECONCILIATION_ITEM_CAP).map((r) => ({
      transactionId: r.id,
      webhookEventId: null,
      provider: r.provider,
      providerTransactionId: r.provider_transaction_id,
      transactionStatus: r.status,
      amount: money(r.amount),
      reportedAmount: null,
      createdAt: r.created_at.toISOString(),
      note: r.has_poll
        ? `Giao dịch được xác nhận qua truy vấn chủ động tới ${providerVi(r.provider)}, chưa có thông báo (IPN/chuyển hướng) do cổng gửi về. Có thể hợp lệ.`
        : `Chưa có bất kỳ sự kiện nào của ${providerVi(r.provider)} được lưu cho giao dịch này. Cần kiểm tra thủ công với cổng.`,
    })),
  };
  return { category, total };
}

export const adminGatewayReconciliationService = {
  async report(q: GatewayReconciliationQuery, now: Date = new Date()): Promise<GatewayReconciliationReport> {
    const { from, to } = resolveGatewayWindow(q, now);
    const cutoff = new Date(now.getTime() - UNPROCESSED_GRACE_MS);

    const [built, paidMissing, totals, covered] = await Promise.all([
      Promise.all(EVENT_CATEGORIES.map((def) => eventCategory(def, from, to, cutoff))),
      paidWithoutEventCategory(from, to),
      prisma.$queryRaw<Array<{ events: bigint; paid: bigint }>>(Prisma.sql`
        SELECT
          (SELECT count(*) FROM payment_webhook_events e
            WHERE e.provider::text IN ${GATEWAYS_SQL} AND e.created_at >= ${from} AND e.created_at < ${to}) AS events,
          (SELECT count(*) FROM payment_transactions t
            WHERE t.status = 'PAID' AND t.provider::text IN ${GATEWAYS_SQL} AND t.purpose::text IN ${GATEWAY_PURPOSES_SQL}
              AND COALESCE(t.paid_at, t.created_at) >= ${from} AND COALESCE(t.paid_at, t.created_at) < ${to}) AS paid`),
      // Các giao dịch riêng biệt SẼ là GATEWAY_SUCCESS_NOT_PAID / REPORTED_AMOUNT_MISMATCH nhưng đã mang metadata.gatewayDiscrepancy (được liệt kê ở GET /admin/payments/gateway-discrepancies).
      prisma.$queryRaw<Array<{ n: bigint }>>(Prisma.sql`
        ${eventsCte(from, to)}
        SELECT count(DISTINCT txn_id) AS n FROM j
        WHERE gw_success IS TRUE AND txn_id IS NOT NULL AND txn_flagged
          AND ((created_at < ${cutoff} AND txn_status NOT IN ('PAID', 'REFUNDED'))
               OR (gw_amount_vnd IS NOT NULL AND gw_amount_vnd::numeric <> txn_amount))`),
    ]);

    const [unprocessed, orphan, successNotPaid, amountMismatch] = built;
    return {
      scope: 'L2',
      from: from.toISOString(),
      to: to.toISOString(),
      generatedAt: now.toISOString(),
      counts: {
        webhookEventsInRange: Number(totals[0]?.events ?? 0),
        paidGatewayTransactionsInRange: Number(totals[0]?.paid ?? 0),
        webhookUnprocessed: unprocessed.total,
        webhookOrphan: orphan.total,
        gatewaySuccessNotPaid: successNotPaid.total,
        reportedAmountMismatch: amountMismatch.total,
        paidWithoutGatewayEvent: paidMissing.total,
        coveredByGatewayDiscrepancies: Number(covered[0]?.n ?? 0),
      },
      categories: [...built, paidMissing].map((b) => b.category),
    };
  },
};
