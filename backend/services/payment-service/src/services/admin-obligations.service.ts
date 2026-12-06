/**
 * Báo cáo nghĩa vụ / đối soát CHỈ ĐỌC cho tab đối soát của admin.
 *
 * `GET /admin/payments/obligations` được dựng ở đây. Mọi thứ chạy trong MỘT transaction `READ ONLY` (snapshot repeatable-read), nên các danh sách và số đếm khớp nhau
 * và một bug trong file này không thể ghi. Danh sách bị giới hạn (`limit`) và báo rõ (`truncated`); số đếm luôn chính xác. Không có dữ liệu cá nhân: id đối tác / chủ bị cắt còn 8
 * ký tự, lý do tự do bị cắt còn 120. Id đầy đủ chỉ trả cho các dòng nội bộ mà người vận hành cần để tìm lại dòng đó (id receivable, id nghĩa vụ, id giao dịch thanh toán).
 */
import { Prisma } from '../generated/prisma';
import { prisma } from '../repositories/prisma';
import {
  findNegativeSubledgers,
  findNegativeWallets,
  findWalletLedgerMismatches,
  type NegativeSubledgerRow,
  type NegativeWalletRow,
  type WalletLedgerMismatchRow,
} from './ledger-state-checks';
import {
  classifyActivatedProductPayments,
  type ActivatedButCancelledRow,
  type ProductPaymentOutcome,
  type TargetStatusLookup,
} from './activated-but-cancelled-target.query';
import { createTargetStatusLookup } from '../clients/target-status.client';

export const OBLIGATIONS_DEFAULT_LIMIT = 50;
export const OBLIGATIONS_MAX_LIMIT = 200;
export const OBLIGATIONS_DEFAULT_STALE_MINUTES = 30;

export interface ReceivableRow {
  id: string;
  partnerType: string;
  partner: string;
  /** ACTIVE = vẫn đang thu từ thu nhập sau này của đối tác; SUSPENDED = tạm dừng thu. */
  state: 'ACTIVE' | 'SUSPENDED';
  amount: string;
  recovered: string;
  waived: string;
  outstanding: string;
  reason: string;
  transactionId: string | null;
  contract: string | null;
  createdAt: string;
  suspendedAt: string | null;
  suspensionRef: string | null;
}

/** Một mục trong lịch sử chỉ-thêm của nghĩa vụ (ai làm gì, kèm duyệt / bằng chứng nào). Tên là của người vận hành, không bao giờ của client. */
export interface ObligationEventRow {
  at: string;
  action: string;
  fromStatus: string;
  toStatus: string;
  actor: string;
  approvedBy: string | null;
  approvalRef: string;
  note: string;
  /** Bằng chứng thanh toán (PAY_EXTERNALLY cũ, APPROVE_PAYMENT .. VERIFY_PAYMENT); null với các action khác. */
  paidAmount: string | null;
  transferReference: string | null;
  paidOn: string | null;
  unpaidAfter: string | null;
  /** Nguồn trả thủ công (MANUAL_BANK_TRANSFER ...), người nhận (party + 8 ký tự đầu của id client), con trỏ chứng từ, người xác minh. */
  paymentSource: string | null;
  recipient: string | null;
  evidenceRef: string | null;
  /** 12 ký tự hex đầu của sha256. */
  evidenceHash: string | null;
  bankStatementId: string | null;
  verifiedBy: string | null;
}

/** MỘT khoản thanh toán đang chạy trên một nghĩa vụ (APPROVED_FOR_PAYMENT hoặc AWAITING_EVIDENCE). */
export interface PendingPaymentRow {
  approvalRef: string;
  /** APPROVED = đã duyệt, chưa trả/ghi nhận; EVIDENCE_SUBMITTED = đã ghi bằng chứng, CHƯA xác minh. */
  status: string;
  approvedAmount: string;
  paymentSource: string;
  recipientParty: string;
  recipient: string | null;
  approvedBy: string;
  approvedAt: string;
  recordedBy: string | null;
  recordedAt: string | null;
  recordedAmount: string | null;
  transferReference: string | null;
  paidOn: string | null;
  evidenceRef: string | null;
  evidenceHash: string | null;
  bankStatementId: string | null;
}

export interface UnpaidObligationRow {
  id: string;
  kind: string;
  party: string;
  status: string;
  owed: string;
  paid: string;
  unpaid: string;
  transactionId: string;
  /** 8 ký tự đầu của `contractId` (giữ cho cột gọn của danh sách). */
  contract: string | null;
  /** Id hợp đồng THẬT: hợp đồng PT liên quan của giao dịch thanh toán (có cấu trúc), không bao giờ parse từ nhãn văn bản tự do. null với khoản thanh toán không phải hợp đồng. */
  contractId: string | null;
  /** Buổi mà nghĩa vụ nói tới (PT no-show / đi trễ): lấy từ khoá thao tác `PT_NO_SHOW:<id>` / `PT_LATE_ARRIVAL:<id>`. null nếu không. */
  sessionId: string | null;
  /** Vì sao nghĩa vụ tồn tại, bằng lời (cơ chế đi trễ ghi nó; null với các dòng cũ). Cắt còn 120 ký tự. */
  reason: string | null;
  /**
   * Chỉ đọc, chỉ với nghĩa vụ LATE_ARRIVAL: tiền CỦA CHÍNH BUỔI ĐÓ đã được settle thế nào: thao tác (khoá) đã settle nó và nó chuyển gì cho từng bên. `releasedBeforeL` = buổi đã được trả đủ
   * khi việc đi trễ tới sổ cái: nghĩa vụ giữ OPEN và một người phải quyết ai xác minh và tiền trả từ đâu (không có khoản trả tự động cho nó). `reviewer` = ai đã đặt nó UNDER_REVIEW (người phụ trách).
   */
  sessionSettlement: { opKey: string; kind: string; moved: { pt: string; gym: string; platform: string; client: string | null }; lateArrivalDeducted: { pt: string; gym: string; platform: string } | null; releasedBeforeL: boolean } | null;
  reviewer: string | null;
  /**
   * Con số cũ ban đầu: ghi là đã trả ngoài sổ cái KHÔNG xác minh. Không còn được ghi nữa; các dòng PAID_EXTERNALLY cũ giữ nó và không được nâng cấp.
   */
  externallyPaid: string;
  /** Đã trả ngoài sổ cái VÀ được người thứ hai xác minh (tổng các khoản VERIFIED); đây là phần đã làm giảm `unpaid`. */
  verifiedPaid: string;
  /** Khoản thanh toán đang chạy (APPROVED_FOR_PAYMENT / AWAITING_EVIDENCE), không thì null. */
  pendingPayment: PendingPaymentRow | null;
  /** Dấu vết kiểm toán chỉ-thêm, cũ nhất trước (10 mục cuối). */
  history: ObligationEventRow[];
  createdAt: string;
  resolvedAt: string | null;
}

export interface PaidNotActivatedRow {
  transactionId: string;
  purpose: string;
  activationStatus: string;
  amount: string;
  paidAt: string | null;
  ageMinutes: number;
  retryCount: number;
}

export interface TargetUnverifiedCandidate {
  transactionId: string;
  targetType: string;
  amount: string;
  partnerPendingRemaining: string;
}

/**
 * Khoản thanh toán sản phẩm (membership gym / đơn personalized) mà service sở hữu XÁC NHẬN đích đã bị huỷ (kết quả cảnh báo hoặc hoàn tiền). Không có id người trả, không có tên.
 */
export interface ProductPaymentRow {
  transactionId: string;
  targetType: string;
  targetId: string;
  /** Điều service sở hữu báo (CANCELLED / REFUNDED). */
  targetStatus: string;
  outcome: ProductPaymentOutcome;
  amount: string;
  partnerPendingRemaining: string;
  refundedToClient: string;
  ownerRefundedAmount: string | null;
  refundShortBy: string;
  openObligationUnpaid: string;
}

/** NOT_CHECKED: chưa cấu hình tra cứu. OK: mọi ứng viên đều trả lời. PARTIAL: một số không. UNAVAILABLE: không ai trả lời. */
export type ProductLookupState = 'OK' | 'PARTIAL' | 'UNAVAILABLE' | 'NOT_CHECKED';

/** Một hợp đồng có tiền bị giữ cho PT (suy từ sổ cái; không có id cá nhân ngoài 8 ký tự đầu). */
export interface PtHoldbackRow {
  transactionId: string;
  contract: string | null;
  contractId: string | null;
  pt: string;
  held: string;
  /** Lần kết thúc của hợp đồng đã được ghi trong sổ cái. */
  ended: boolean;
  /** Số chưa trả của các nghĩa vụ OPEN của hợp đồng này (thứ giữ phần liên quan lại). */
  openObligations: string;
  undecidedSessions: number;
  /** RUNNING: chưa kết thúc (bình thường). WAITING_RECONCILIATION: đã kết thúc, một khoản dự trữ của hợp đồng chờ nguyên nhân hết hoặc quyết định của admin. STUCK: đã kết thúc, không còn dự trữ chờ, vẫn đang giữ (sweep lẽ ra phải release nó). */
  state: 'RUNNING' | 'WAITING_RECONCILIATION' | 'STUCK';
  /** Số được dự trữ bởi các mục xem xét đang mở, và hạn xem xét sớm nhất. OVERDUE = quá hạn đó: cần admin quyết ngay. */
  reserved: string;
  reviewBy: string | null;
  overdue: boolean;
  /** Các loại dự trữ đang mở (OPEN_OBLIGATION / UNSECURED_DISPUTE / UNCOMPUTABLE). */
  reviewKinds: string[];
  lastMovementAt: string | null;
}

export interface ObligationsReport {
  generatedAt: string;
  params: { limit: number; staleMinutes: number };
  summary: {
    /** Tiền PT bị giữ theo từng hợp đồng. `stuck` phải bằng 0: đã kết thúc, đã đối soát mà vẫn giữ nghĩa là sweep release chưa chạy. */
    ptHoldback: { totalHeld: string; contractsHolding: number; waitingReconciliation: { count: number; held: string }; stuck: { count: number; held: string }; overdue: { count: number; reserved: string } };
    negativeWallets: number;
    negativeSubledgers: { count: number; unbackedTotal: string };
    walletMismatches: { count: number; nonEscrowCount: number };
    receivables: {
      active: { count: number; outstanding: string };
      suspended: { count: number; outstanding: string };
    };
    unpaidObligations: {
      open: { count: number; unpaid: string };
      /** Có người đang xem xét (vẫn chưa trả). */
      underReview: { count: number; unpaid: string };
      /** Đã duyệt chi (số tiền đã thoả thuận, chưa ghi nhận trả gì). `unpaid` vẫn còn nợ. */
      approvedForPayment: { count: number; unpaid: string };
      /** Đã trả ngoài và đã ghi bằng chứng, chờ MỘT NGƯỜI KHÁC xác minh. `unpaid` vẫn còn nợ cho đến khi xác minh. */
      awaitingEvidence: { count: number; unpaid: string };
      /** Đã trả đủ và ĐÃ XÁC MINH. `amount` = mọi thứ đã xác minh đến giờ, kể cả các khoản xác minh một phần trên dòng đã quay về OPEN. */
      paidVerified: { count: number; amount: string };
      /** Đã trả cho client bằng một dòng sổ cái nằm trong lần settle riêng của buổi (không phải khoản trả ngoài sổ cái). */
      paidViaLedger: { count: number };
      /**
       * Cũ: bằng chứng được ghi KHÔNG xác minh (bản đầu). KHÔNG phải bằng chứng đã trả; không bao giờ được nâng cấp. `amount` = mọi thứ ghi theo cách đó, kể cả các lần ghi một phần trên dòng còn mở.
       */
      paidExternally: { count: number; amount: string };
      /** Được giải quyết bằng cách khác (lý do ở sự kiện). Không phải "đã trả". */
      resolvedOther: { count: number };
      /** Chủ quyết định không truy đòi; `unpaid` là số được bỏ qua. Client KHÔNG được trả. */
      waived: { count: number; unpaid: string };
      /** Cũ: "đã xử lý ở chỗ khác" không có bằng chứng. */
      resolved: { count: number };
    };
    paidNotActivated: number;
    /** Trung tính, KHÔNG phải cảnh báo và không tính vào cần chú ý: xem `targetUnverified`. */
    targetUnverified: { status: 'TARGET_STATUS_UNVERIFIED'; candidates: number };
    /**
     * Các service sở hữu đã nói gì về mọi khoản thanh toán sản phẩm PAID + ACTIVATED. activeValid = xác nhận còn sống (không bao giờ là vấn đề); cancelledPaid = xác nhận đã huỷ, tiền còn
     * giữ, chưa hoàn (cảnh báo); pendingVerification = không xác minh được (trung tính); refundCompleted / refundShort = xác nhận đã huỷ và đã hoàn.
     */
    productPayments: {
      lookup: ProductLookupState;
      activeValid: number;
      cancelledPaid: number;
      pendingVerification: number;
      refundCompleted: number;
      refundShort: number;
    };
  };
  negativeWallets: NegativeWalletRow[];
  negativeSubledgers: NegativeSubledgerRow[];
  walletMismatches: WalletLedgerMismatchRow[];
  /** Các hợp đồng đang giữ tiền cho PT (lớn nhất trước). */
  ptHoldbacks: PtHoldbackRow[];
  receivables: ReceivableRow[];
  /** Còn phải trả: các dòng OPEN và UNDER_REVIEW (dòng đã trả một phần vẫn ở đây với `unpaid` đã giảm). */
  unpaidObligations: UnpaidObligationRow[];
  /** Đang có khoản thanh toán chạy: APPROVED_FOR_PAYMENT / AWAITING_EVIDENCE (vẫn chưa trả cho đến khi xác minh), mỗi dòng kèm khoản đang chạy và lịch sử. */
  inFlightObligations: UnpaidObligationRow[];
  /** Các dòng đã đóng, mới nhất trước: PAID_VERIFIED / PAID_VIA_LEDGER / PAID_EXTERNALLY (cũ, chưa xác minh) / WAIVED / RESOLVED_OTHER / RESOLVED (cũ), mỗi dòng kèm lịch sử. */
  closedObligations: UnpaidObligationRow[];
  paidNotActivated: PaidNotActivatedRow[];
  /**
   * "Chưa xác minh trạng thái": các khoản thanh toán sản phẩm PAID + ACTIVATED (membership gym / đơn personalized-service) mà tiền vẫn nằm trong PENDING của đối tác và client chưa từng được hoàn.
   * Với membership hay đơn ACTIVE bình thường đó CHÍNH LÀ trạng thái mong đợi, nên nhóm này KHÔNG BAO GIỜ là cảnh báo huỷ: payment-service không sở hữu trạng thái đơn / membership nào,
   * nên CANCELLED không (và không được) suy ra từ sổ cái. Các service sở hữu được hỏi (route trạng thái chỉ đọc); dòng chỉ rơi vào đây khi tra cứu lỗi / timeout / service sở hữu không có dòng đó
   * ("chờ xác minh"). Dòng đã xác nhận còn sống chỉ được đếm (`summary.productPayments.activeValid`).
   */
  targetUnverified: { status: 'TARGET_STATUS_UNVERIFIED'; candidates: TargetUnverifiedCandidate[] };
  /** Được service sở hữu xác nhận đã huỷ, tiền vẫn giữ, client chưa được hoàn. */
  cancelledPaid: ProductPaymentRow[];
  /** Xác nhận đã huỷ và đã hoàn: `outcome` là REFUND_COMPLETED hoặc REFUND_SHORT. */
  refundOutcomes: ProductPaymentRow[];
  truncated: {
    ptHoldbacks: boolean;
    negativeWallets: boolean;
    negativeSubledgers: boolean;
    walletMismatches: boolean;
    receivables: boolean;
    unpaidObligations: boolean;
    inFlightObligations: boolean;
    closedObligations: boolean;
    paidNotActivated: boolean;
    targetUnverified: boolean;
    cancelledPaid: boolean;
    refundOutcomes: boolean;
  };
}

/** `PT_NO_SHOW:<sessionId>` / `PT_LATE_ARRIVAL:<sessionId>` (dòng OVER_RELEASED thêm `#...`): buổi mà bước đó nói tới. */
export function sessionIdOfKey(key: string | null | undefined): string | null {
  const m = /^(?:PT_NO_SHOW|PT_LATE_ARRIVAL):([^#]+)/.exec(key ?? '');
  return m ? m[1] : null;
}

export function clampLimit(raw: unknown): number {
  const n = Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(n) || n < 1) return OBLIGATIONS_DEFAULT_LIMIT;
  return Math.min(n, OBLIGATIONS_MAX_LIMIT);
}

export function clampStaleMinutes(raw: unknown): number {
  const n = Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(n) || n < 1) return OBLIGATIONS_DEFAULT_STALE_MINUTES;
  return Math.min(n, 60 * 24 * 30);
}

const money = (v: unknown) => new Prisma.Decimal(String(v ?? 0)).toFixed(2);
const short = (v: string | null | undefined) => (v ? v.slice(0, 8) : null);
const hash12 = (v: string | null | undefined) => (v ? v.slice(0, 12) : null);
const cut = (v: string | null | undefined, n = 120) => (v ? (v.length > n ? `${v.slice(0, n)}...` : v) : '');
const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v ? String(v) : null);

const toProductRow = (c: ActivatedButCancelledRow): ProductPaymentRow => ({
  transactionId: c.transactionId,
  targetType: c.relatedEntityType,
  targetId: c.relatedEntityId,
  targetStatus: c.targetStatus,
  outcome: c.outcome,
  amount: c.amount,
  partnerPendingRemaining: c.partnerPendingRemaining,
  refundedToClient: c.clientRefundCredited,
  ownerRefundedAmount: c.ownerRefundedAmount,
  refundShortBy: c.refundShortBy,
  openObligationUnpaid: c.openObligationUnpaid,
});

export async function buildObligationsReport(
  opts: { limit?: number; staleMinutes?: number; lookupTargetStatus?: TargetStatusLookup | null } = {},
): Promise<ObligationsReport> {
  const limit = opts.limit ?? OBLIGATIONS_DEFAULT_LIMIT;
  const staleMinutes = opts.staleMinutes ?? OBLIGATIONS_DEFAULT_STALE_MINUTES;
  const now = new Date();

  const core = await prisma.$transaction(
    async (tx) => {
      // Phải chạy trước mọi câu lệnh khác của transaction (chỉ có SET mức cô lập của chính Prisma đứng trước nó).
      await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');

      const negWallets = await findNegativeWallets(tx, limit);
      const negSub = await findNegativeSubledgers(tx, limit);
      const mism = await findWalletLedgerMismatches(tx, limit);

      const recSummary = await tx.$queryRawUnsafe<{ state: string; c: number; outstanding: string }[]>(
        `SELECT CASE WHEN suspended_at IS NULL THEN 'ACTIVE' ELSE 'SUSPENDED' END AS state, count(*)::int AS c,
                coalesce(sum(amount-recovered-waived),0)::text AS outstanding
           FROM partner_receivables WHERE settled_at IS NULL GROUP BY 1`,
      );
      const recRows = await tx.$queryRawUnsafe<any[]>(
        `SELECT id, partner_type::text AS partner_type, left(partner_id,8) AS partner,
                CASE WHEN suspended_at IS NULL THEN 'ACTIVE' ELSE 'SUSPENDED' END AS state,
                amount::text AS amount, recovered::text AS recovered, waived::text AS waived,
                (amount-recovered-waived)::text AS outstanding,
                reason, transaction_id, contract_id, created_at, suspended_at, suspension_ref
           FROM partner_receivables WHERE settled_at IS NULL
          ORDER BY (suspended_at IS NOT NULL), (amount-recovered-waived) DESC, created_at ASC, id
          LIMIT $1`,
        limit,
      );

      const obSummary = await tx.$queryRawUnsafe<{ status: string; c: number; unpaid: string; ext: string; ver: string }[]>(
        `SELECT status::text AS status, count(*)::int AS c, coalesce(sum(unpaid),0)::text AS unpaid,
                coalesce(sum(externally_paid),0)::text AS ext, coalesce(sum(verified_paid),0)::text AS ver
           FROM contract_unpaid_obligations GROUP BY 1`,
      );
      const OB_COLS = `o.id, o.key, o.kind::text AS kind, o.party, o.status::text AS status, o.owed::text AS owed, o.paid::text AS paid,
                o.unpaid::text AS unpaid, o.externally_paid::text AS externally_paid, o.verified_paid::text AS verified_paid, o.transaction_id, o.reason, o.created_at, o.resolved_at,
                CASE WHEN t.related_entity_type::text = 'PT_CONTRACT' THEN t.related_entity_id END AS contract_id`;
      const obRows = await tx.$queryRawUnsafe<any[]>(
        `SELECT ${OB_COLS}
           FROM contract_unpaid_obligations o
           LEFT JOIN payment_transactions t ON t.id = o.transaction_id
          WHERE o.status IN ('OPEN','UNDER_REVIEW')
          ORDER BY o.created_at ASC, o.id LIMIT $1`,
        limit,
      );
      const inFlightRows = await tx.$queryRawUnsafe<any[]>(
        `SELECT ${OB_COLS}
           FROM contract_unpaid_obligations o
           LEFT JOIN payment_transactions t ON t.id = o.transaction_id
          WHERE o.status IN ('APPROVED_FOR_PAYMENT','AWAITING_EVIDENCE')
          ORDER BY o.created_at ASC, o.id LIMIT $1`,
        limit,
      );
      const closedRows = await tx.$queryRawUnsafe<any[]>(
        `SELECT ${OB_COLS}
           FROM contract_unpaid_obligations o
           LEFT JOIN payment_transactions t ON t.id = o.transaction_id
          WHERE o.status IN ('PAID_VERIFIED','PAID_VIA_LEDGER','PAID_EXTERNALLY','WAIVED','RESOLVED','RESOLVED_OTHER')
          ORDER BY o.resolved_at DESC NULLS LAST, o.id LIMIT $1`,
        limit,
      );
      const obIds = [...obRows, ...inFlightRows, ...closedRows].map((r) => r.id as string);
      const pendingRows = inFlightRows.length
        ? await tx.$queryRawUnsafe<any[]>(
            `SELECT obligation_id, approval_ref, status::text AS status, amount::text AS amount, payment_source, recipient_party, recipient_id,
                    approved_by, approved_at, recorded_by, recorded_at, paid_amount::text AS paid_amount, transfer_reference, paid_on,
                    evidence_ref, evidence_hash, bank_statement_id
               FROM contract_unpaid_obligation_payments
              WHERE status IN ('APPROVED','EVIDENCE_SUBMITTED') AND obligation_id = ANY($1::text[])`,
            inFlightRows.map((r) => r.id as string),
          )
        : [];
      // Thao tác đã settle buổi của từng nghĩa vụ LATE_ARRIVAL (chỉ đọc).
      const lateSessionIds = [...obRows, ...inFlightRows, ...closedRows]
        .filter((r) => r.kind === 'LATE_ARRIVAL')
        .map((r) => sessionIdOfKey(r.key))
        .filter((v): v is string => !!v);
      const settleKeys = lateSessionIds.flatMap((id) => [`SESSION_RELEASE:${id}`, `UNRESOLVED_SESSION:${id}`, `PT_NO_SHOW:${id}`]);
      const settleOpRows = settleKeys.length
        ? await tx.$queryRawUnsafe<any[]>(`SELECT key, kind, result, created_at FROM ledger_operations WHERE key = ANY($1::text[])`, settleKeys)
        : [];
      const eventRows = obIds.length
        ? await tx.$queryRawUnsafe<any[]>(
            `SELECT obligation_id, created_at, action::text AS action, from_status::text AS from_status, to_status::text AS to_status,
                    actor, approved_by, approval_ref, note, paid_amount::text AS paid_amount, transfer_reference, paid_on,
                    unpaid_after::text AS unpaid_after, payment_source, recipient, evidence_ref, evidence_hash, bank_statement_id, verified_by
               FROM contract_unpaid_obligation_events WHERE obligation_id = ANY($1::text[])
              ORDER BY created_at ASC, id`,
            obIds,
          )
        : [];

      const staleCount =
        (
          await tx.$queryRawUnsafe<{ c: number }[]>(
            `SELECT count(*)::int AS c FROM payment_transactions
              WHERE status='PAID' AND activation_status IN ('PENDING','ACTIVATION_FAILED')
                AND paid_at < now() - ($1::int * interval '1 minute')`,
            staleMinutes,
          )
        )[0]?.c ?? 0;
      const staleRows = await tx.$queryRawUnsafe<any[]>(
        `SELECT id, purpose::text AS purpose, activation_status::text AS activation_status, amount::text AS amount,
                paid_at, activation_retry_count
           FROM payment_transactions
          WHERE status='PAID' AND activation_status IN ('PENDING','ACTIVATION_FAILED')
            AND paid_at < now() - ($1::int * interval '1 minute')
          ORDER BY paid_at ASC, id LIMIT $2`,
        staleMinutes,
        limit,
      );

      // Các hợp đồng đang giữ tiền cho PT, kèm thứ giữ nó lại. Chỉ đọc, chỉ từ sổ cái.
      const holdRows = await tx.$queryRawUnsafe<any[]>(
        `SELECT e.transaction_id, left(w.owner_id,8) AS pt, t.related_entity_id AS contract_id,
                sum(CASE WHEN e.entry_type='CREDIT' THEN e.amount ELSE -e.amount END) AS held,
                max(e.created_at) AS last_at,
                EXISTS (SELECT 1 FROM ledger_operations o WHERE o.kind='TERMINATE' AND o.transaction_id = e.transaction_id) AS ended,
                coalesce((SELECT sum(r.reserve) FROM pt_holdback_reviews r WHERE r.transaction_id = e.transaction_id AND r.status = 'OPEN'),0)::text AS reserved,
                (SELECT min(r.review_by) FROM pt_holdback_reviews r WHERE r.transaction_id = e.transaction_id AND r.status = 'OPEN') AS review_by,
                coalesce((SELECT array_agg(DISTINCT r.kind::text) FROM pt_holdback_reviews r WHERE r.transaction_id = e.transaction_id AND r.status = 'OPEN'),'{}') AS review_kinds,
                coalesce((SELECT sum(c.unpaid) FROM contract_unpaid_obligations c
                           WHERE c.transaction_id = e.transaction_id AND c.unpaid > 0
                             AND c.status IN ('OPEN','UNDER_REVIEW','APPROVED_FOR_PAYMENT','AWAITING_EVIDENCE','PAID_EXTERNALLY')),0)::text AS open_ob,
                coalesce((SELECT max(substring(l.description from 'unresolved sessions held: ([0-9]+)')::int)
                            FROM wallet_ledger_entries l JOIN wallets rw ON rw.id = l.wallet_id
                           WHERE rw.owner_type='PLATFORM' AND rw.owner_id='REVENUE' AND l.bucket='PENDING' AND l.transaction_id = e.transaction_id
                             AND l.description LIKE '%unresolved sessions held: %'),0)
                - (SELECT count(*) FROM wallet_ledger_entries l JOIN wallets rw ON rw.id = l.wallet_id
                    WHERE rw.owner_type='PLATFORM' AND rw.owner_id='REVENUE' AND l.bucket='PENDING' AND l.transaction_id = e.transaction_id
                      AND l.description LIKE '%unresolved session resolved: %') AS undecided
           FROM wallet_ledger_entries e
           JOIN wallets w ON w.id = e.wallet_id
           LEFT JOIN payment_transactions t ON t.id = e.transaction_id
          WHERE e.bucket = 'HOLDBACK'
          GROUP BY e.transaction_id, w.owner_id, t.related_entity_id
         HAVING sum(CASE WHEN e.entry_type='CREDIT' THEN e.amount ELSE -e.amount END) > 0
          ORDER BY sum(CASE WHEN e.entry_type='CREDIT' THEN e.amount ELSE -e.amount END) DESC, e.transaction_id`,
      );

      return { holdRows, negWallets, negSub, mism, recSummary, recRows, obSummary, obRows, inFlightRows, pendingRows, closedRows, eventRows, settleOpRows, staleCount, staleRows };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 30_000, maxWait: 10_000 },
  );

  // Các service sở hữu (gym-service / ai-service) trả lời các câu hỏi trạng thái chỉ đọc (target-status.client.ts). Tra cứu lỗi hoặc timeout thì các dòng của nó ở lại "chờ xác minh";
  // CANCELLED không bao giờ được suy ra từ tiền còn trong PENDING. `opts.lookupTargetStatus === null` bỏ hẳn tra cứu (khi đó mọi dòng là unverified / NOT_CHECKED). Chỉ SELECT.
  const lookup = opts.lookupTargetStatus === undefined ? createTargetStatusLookup() : opts.lookupTargetStatus;
  const cls = await classifyActivatedProductPayments(lookup, { limit: 500 });
  const candidatesAll = cls.unverified;
  const candidates: TargetUnverifiedCandidate[] = candidatesAll.slice(0, limit).map((c) => ({
    transactionId: c.transactionId,
    targetType: c.relatedEntityType,
    amount: c.amount,
    partnerPendingRemaining: c.partnerPendingRemaining,
  }));
  const cancelledAll = cls.cancelled.map(toProductRow);
  const refundsAll = [...cls.refundShort, ...cls.refundCompleted].map(toProductRow);
  const resolved = cls.activeValid + cls.cancelled.length + cls.refundCompleted.length + cls.refundShort.length;
  // `unverified` bỏ các dòng không cần chú ý (ví dụ không giữ gì), nên trạng thái này là tín hiệu tốt nhất chứ không phải số đếm lỗi.
  const lookupState: ProductLookupState = !lookup
    ? 'NOT_CHECKED'
    : candidatesAll.length === 0
      ? 'OK'
      : resolved === 0
        ? 'UNAVAILABLE'
        : 'PARTIAL';

  const holdAll: PtHoldbackRow[] = core.holdRows.map((r) => {
    const openOb = new Prisma.Decimal(r.open_ob ?? 0);
    const undecided = Math.max(0, Number(r.undecided ?? 0));
    const ended = r.ended === true;
    return {
      transactionId: r.transaction_id,
      contract: short(r.contract_id),
      contractId: r.contract_id ?? null,
      pt: r.pt,
      held: money(r.held),
      ended,
      openObligations: openOb.toFixed(2),
      undecidedSessions: undecided,
      state: !ended ? 'RUNNING' : (r.review_kinds as string[]).length > 0 ? 'WAITING_RECONCILIATION' : 'STUCK',
      reserved: money(r.reserved),
      reviewBy: iso(r.review_by),
      overdue: r.review_by ? new Date(r.review_by).getTime() < Date.now() : false,
      reviewKinds: r.review_kinds as string[],
      lastMovementAt: iso(r.last_at),
    } as PtHoldbackRow;
  });
  const sumHeld = (rows: PtHoldbackRow[]) => rows.reduce((a, r) => a.plus(r.held), new Prisma.Decimal(0)).toFixed(2);
  const holdSummary = {
    totalHeld: sumHeld(holdAll),
    contractsHolding: holdAll.length,
    waitingReconciliation: { count: holdAll.filter((r) => r.state === 'WAITING_RECONCILIATION').length, held: sumHeld(holdAll.filter((r) => r.state === 'WAITING_RECONCILIATION')) },
    stuck: { count: holdAll.filter((r) => r.state === 'STUCK').length, held: sumHeld(holdAll.filter((r) => r.state === 'STUCK')) },
    overdue: { count: holdAll.filter((r) => r.overdue).length, reserved: holdAll.filter((r) => r.overdue).reduce((a, r) => a.plus(r.reserved), new Prisma.Decimal(0)).toFixed(2) },
  };
  const rec = (state: string) => core.recSummary.find((r) => r.state === state);
  const ob = (status: string) => core.obSummary.find((r) => r.status === status);
  const recCount = (rec('ACTIVE')?.c ?? 0) + (rec('SUSPENDED')?.c ?? 0);
  const obOpen = ob('OPEN')?.c ?? 0;
  const obClosedCount =
    (ob('PAID_VERIFIED')?.c ?? 0) + (ob('PAID_VIA_LEDGER')?.c ?? 0) + (ob('PAID_EXTERNALLY')?.c ?? 0) + (ob('WAIVED')?.c ?? 0) + (ob('RESOLVED')?.c ?? 0) + (ob('RESOLVED_OTHER')?.c ?? 0);
  const obOpenListCount = obOpen + (ob('UNDER_REVIEW')?.c ?? 0);
  const obInFlightCount = (ob('APPROVED_FOR_PAYMENT')?.c ?? 0) + (ob('AWAITING_EVIDENCE')?.c ?? 0);
  const totalExternallyPaid = core.obSummary.reduce((a, r) => a.plus(new Prisma.Decimal(r.ext ?? 0)), new Prisma.Decimal(0));
  const totalVerifiedPaid = core.obSummary.reduce((a, r) => a.plus(new Prisma.Decimal(r.ver ?? 0)), new Prisma.Decimal(0));
  const pendingByObligation = new Map<string, PendingPaymentRow>();
  for (const p of core.pendingRows) {
    pendingByObligation.set(p.obligation_id, {
      approvalRef: cut(p.approval_ref, 40),
      status: p.status,
      approvedAmount: money(p.amount),
      paymentSource: p.payment_source,
      recipientParty: p.recipient_party,
      recipient: short(p.recipient_id),
      approvedBy: cut(p.approved_by, 40),
      approvedAt: iso(p.approved_at) as string,
      recordedBy: p.recorded_by ? cut(p.recorded_by, 40) : null,
      recordedAt: iso(p.recorded_at),
      recordedAmount: p.paid_amount === null || p.paid_amount === undefined ? null : money(p.paid_amount),
      transferReference: p.transfer_reference ? cut(p.transfer_reference, 80) : null,
      paidOn: iso(p.paid_on),
      evidenceRef: p.evidence_ref ? cut(p.evidence_ref, 120) : null,
      evidenceHash: hash12(p.evidence_hash),
      bankStatementId: p.bank_statement_id ? cut(p.bank_statement_id, 80) : null,
    });
  }
  /** `CLIENT:<id>` -> `CLIENT:<8 ký tự đầu>`: báo cáo không bao giờ mang id cá nhân đầy đủ. */
  const shortRecipient = (v: unknown): string | null => {
    if (!v) return null;
    const [party, id] = String(v).split(':');
    return id ? `${party}:${short(id)}` : party;
  };
  const historyByObligation = new Map<string, ObligationEventRow[]>();
  for (const e of core.eventRows) {
    const list = historyByObligation.get(e.obligation_id) ?? [];
    list.push({
      at: iso(e.created_at) as string,
      action: e.action,
      fromStatus: e.from_status,
      toStatus: e.to_status,
      actor: cut(e.actor, 40),
      approvedBy: e.approved_by ? cut(e.approved_by, 40) : null,
      approvalRef: cut(e.approval_ref, 40),
      note: cut(e.note),
      paidAmount: e.paid_amount === null || e.paid_amount === undefined ? null : money(e.paid_amount),
      transferReference: e.transfer_reference ? cut(e.transfer_reference, 80) : null,
      paidOn: iso(e.paid_on),
      unpaidAfter: e.unpaid_after === null || e.unpaid_after === undefined ? null : money(e.unpaid_after),
      paymentSource: e.payment_source ?? null,
      recipient: shortRecipient(e.recipient),
      evidenceRef: e.evidence_ref ? cut(e.evidence_ref, 120) : null,
      evidenceHash: hash12(e.evidence_hash),
      bankStatementId: e.bank_statement_id ? cut(e.bank_statement_id, 80) : null,
      verifiedBy: e.verified_by ? cut(e.verified_by, 40) : null,
    });
    historyByObligation.set(e.obligation_id, list);
  }
  const settleOps = new Map<string, any>(core.settleOpRows.map((o: any) => [o.key as string, o]));
  const sessionSettlementOf = (r: any): UnpaidObligationRow['sessionSettlement'] => {
    if (r.kind !== 'LATE_ARRIVAL') return null;
    const sid = sessionIdOfKey(r.key);
    if (!sid) return null;
    const op = settleOps.get(`SESSION_RELEASE:${sid}`) ?? settleOps.get(`UNRESOLVED_SESSION:${sid}`) ?? settleOps.get(`PT_NO_SHOW:${sid}`);
    if (!op) return null;
    const res = (op.result ?? {}) as any;
    const moved = res.released ?? res.moved ?? { pt: '0', gym: '0', platform: '0' };
    const deducted = res.lateArrivalDeducted ?? null;
    return {
      opKey: op.key,
      kind: op.kind,
      moved: { pt: money(moved.pt ?? 0), gym: money(moved.gym ?? 0), platform: money(moved.platform ?? 0), client: res.moved?.client != null ? money(res.moved.client) : null },
      lateArrivalDeducted: deducted ? { pt: money(deducted.pt ?? 0), gym: money(deducted.gym ?? 0), platform: money(deducted.platform ?? 0) } : null,
      // buổi đã được settle TRƯỚC khi nghĩa vụ này tồn tại (lần settle của nó không mang khoản trừ và cũ hơn nghĩa vụ)
      releasedBeforeL: !deducted && op.kind !== 'NO_SHOW' && new Date(op.created_at).getTime() <= new Date(r.created_at).getTime(),
    };
  };
  const reviewerOf = (r: any): string | null => {
    if (r.status !== 'UNDER_REVIEW') return null;
    const evs = (historyByObligation.get(r.id) ?? []).filter((e) => e.action === 'REVIEW');
    return evs.length ? evs[evs.length - 1].actor : null;
  };
  const toObligation = (r: any): UnpaidObligationRow => ({
    id: r.id,
    kind: r.kind,
    party: r.party,
    status: r.status,
    owed: money(r.owed),
    paid: money(r.paid),
    unpaid: money(r.unpaid),
    transactionId: r.transaction_id,
    contract: short(r.contract_id),
    contractId: r.contract_id ?? null,
    sessionId: sessionIdOfKey(r.key),
    reason: r.reason ? cut(r.reason) : null,
    sessionSettlement: sessionSettlementOf(r),
    reviewer: reviewerOf(r),
    externallyPaid: money(r.externally_paid),
    verifiedPaid: money(r.verified_paid),
    pendingPayment: pendingByObligation.get(r.id) ?? null,
    history: (historyByObligation.get(r.id) ?? []).slice(-10),
    createdAt: iso(r.created_at) as string,
    resolvedAt: iso(r.resolved_at),
  });

  return {
    generatedAt: now.toISOString(),
    params: { limit, staleMinutes },
    summary: {
      ptHoldback: holdSummary,
      negativeWallets: core.negWallets.total,
      negativeSubledgers: { count: core.negSub.total, unbackedTotal: core.negSub.unbackedTotal },
      walletMismatches: { count: core.mism.total, nonEscrowCount: core.mism.nonEscrowTotal },
      receivables: {
        active: { count: rec('ACTIVE')?.c ?? 0, outstanding: money(rec('ACTIVE')?.outstanding) },
        suspended: { count: rec('SUSPENDED')?.c ?? 0, outstanding: money(rec('SUSPENDED')?.outstanding) },
      },
      unpaidObligations: {
        open: { count: obOpen, unpaid: money(ob('OPEN')?.unpaid) },
        underReview: { count: ob('UNDER_REVIEW')?.c ?? 0, unpaid: money(ob('UNDER_REVIEW')?.unpaid) },
        approvedForPayment: { count: ob('APPROVED_FOR_PAYMENT')?.c ?? 0, unpaid: money(ob('APPROVED_FOR_PAYMENT')?.unpaid) },
        awaitingEvidence: { count: ob('AWAITING_EVIDENCE')?.c ?? 0, unpaid: money(ob('AWAITING_EVIDENCE')?.unpaid) },
        paidVerified: { count: ob('PAID_VERIFIED')?.c ?? 0, amount: totalVerifiedPaid.toFixed(2) },
        /** Đã trả cho client bằng một dòng sổ cái trong lần settle riêng của buổi (không phải khoản trả ngoài sổ cái). */
        paidViaLedger: { count: ob('PAID_VIA_LEDGER')?.c ?? 0 },
        paidExternally: { count: ob('PAID_EXTERNALLY')?.c ?? 0, amount: totalExternallyPaid.toFixed(2) },
        resolvedOther: { count: ob('RESOLVED_OTHER')?.c ?? 0 },
        waived: { count: ob('WAIVED')?.c ?? 0, unpaid: money(ob('WAIVED')?.unpaid) },
        resolved: { count: ob('RESOLVED')?.c ?? 0 },
      },
      paidNotActivated: core.staleCount,
      targetUnverified: { status: 'TARGET_STATUS_UNVERIFIED', candidates: candidatesAll.length },
      productPayments: {
        lookup: lookupState,
        activeValid: cls.activeValid,
        cancelledPaid: cancelledAll.length,
        pendingVerification: candidatesAll.length,
        refundCompleted: cls.refundCompleted.length,
        refundShort: cls.refundShort.length,
      },
    },
    negativeWallets: core.negWallets.rows,
    negativeSubledgers: core.negSub.rows,
    walletMismatches: core.mism.rows,
    ptHoldbacks: holdAll.slice(0, limit),
    receivables: core.recRows.map((r) => ({
      id: r.id,
      partnerType: r.partner_type,
      partner: r.partner,
      state: r.state,
      amount: money(r.amount),
      recovered: money(r.recovered),
      waived: money(r.waived),
      outstanding: money(r.outstanding),
      reason: cut(r.reason),
      transactionId: r.transaction_id ?? null,
      contract: short(r.contract_id),
      createdAt: iso(r.created_at) as string,
      suspendedAt: iso(r.suspended_at),
      suspensionRef: r.suspension_ref ?? null,
    })),
    unpaidObligations: core.obRows.map(toObligation),
    inFlightObligations: core.inFlightRows.map(toObligation),
    closedObligations: core.closedRows.map(toObligation),
    paidNotActivated: core.staleRows.map((r) => ({
      transactionId: r.id,
      purpose: r.purpose,
      activationStatus: r.activation_status,
      amount: money(r.amount),
      paidAt: iso(r.paid_at),
      ageMinutes: r.paid_at ? Math.max(0, Math.floor((now.getTime() - new Date(r.paid_at).getTime()) / 60000)) : 0,
      retryCount: Number(r.activation_retry_count ?? 0),
    })),
    targetUnverified: { status: 'TARGET_STATUS_UNVERIFIED', candidates },
    cancelledPaid: cancelledAll.slice(0, limit),
    refundOutcomes: refundsAll.slice(0, limit),
    truncated: {
      ptHoldbacks: holdAll.length > limit,
      negativeWallets: core.negWallets.total > core.negWallets.rows.length,
      negativeSubledgers: core.negSub.total > core.negSub.rows.length,
      walletMismatches: core.mism.total > core.mism.rows.length,
      receivables: recCount > core.recRows.length,
      unpaidObligations: obOpenListCount > core.obRows.length,
      inFlightObligations: obInFlightCount > core.inFlightRows.length,
      closedObligations: obClosedCount > core.closedRows.length,
      paidNotActivated: core.staleCount > core.staleRows.length,
      targetUnverified: candidatesAll.length > candidates.length,
      cancelledPaid: cancelledAll.length > limit,
      refundOutcomes: refundsAll.length > limit,
    },
  };
}
