/**
 * Các thao tác điều chỉnh có kiểm toán, idempotent (không có route HTTP; chỉ chạy qua scripts/fh8-adjust.ts).
 *
 *   PartnerReceivable:            suspend | resume | waive (một phần hoặc toàn bộ số còn nợ)
 *   ContractUnpaidObligation:     review | release-review | pay-external (kèm bằng chứng) | waive | resolve (cũ)
 *                                 (đổi trạng thái + sự kiện; KHÔNG có tiền di chuyển, không ghi có ví, không có nợ PT)
 *
 * Bất biến (mỗi cái được kiểm bởi fh8-adjustments.integration.test.ts):
 *  - lịch sử không bao giờ bị xoá hay viết lại: mỗi thay đổi thêm một dòng vào bảng sự kiện chỉ-thêm (trigger DB cũng từ chối UPDATE/DELETE trên các bảng đó);
 *    `recovered` không bao giờ bị đụng; không có gì được đánh dấu đã trả;
 *  - compare-and-set: người vận hành truyền số tiền và id giao dịch thanh toán mà họ đã được xem/duyệt. Nếu dòng hiện tại khác thì thao tác bị từ chối
 *    (CAS_MISMATCH) và không ghi gì;
 *  - idempotent theo khoá nghiệp vụ `<OP>:<row id>:<approvalRef>`: chạy cùng một lần duyệt hai lần thì áp một lần và lần hai phát lại (REPLAYED); một lần duyệt khác trên dòng đã
 *    được điều chỉnh bị từ chối bởi luật trạng thái;
 *  - không ghi dòng wallet / ledger_entries / ledger_operations nào, nên bất biến escrow không bị đụng.
 *
 * Waive: `waived` là phần của `amount` mà nền tảng chịu. Khi recovered + waived >= amount thì dòng đóng (`settledAt` được đặt) giống hệt dòng đã thu hồi đủ, nhưng `waived` (và sự kiện) ghi
 * rằng đối tác không trả. Lưu ý: không còn bộ thu nào nữa. Chủ dự án đã quyết (cuối cùng) rằng nợ cũ của đối tác không bao giờ bị trừ vào thu nhập sau, nên không đường tiền nào đọc các dòng này;
 * suspend / waive ở đây chỉ ghi nhận quyết định (báo cáo, vòng đời FH-8).
 */
import { Prisma } from '../generated/prisma';
import { prisma } from '../repositories/prisma';

export type AdjustmentOutcome = 'APPLIED' | 'REPLAYED' | 'DRY_RUN';

export class AdjustmentError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'AdjustmentError';
  }
}

export interface AdjustmentResult {
  outcome: AdjustmentOutcome;
  /** Khoá idempotency của thao tác. */
  key: string;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  eventId?: string;
}

const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);
const money = (v: Prisma.Decimal.Value) => D(v).toFixed(2);

/** Giá trị compare-and-set do người vận hành cung cấp. `expectedTransactionId` là chữ NONE với dòng không có giao dịch. */
export interface ReceivableCas {
  receivableId: string;
  expectedAmount: string;
  expectedTransactionId: string;
}

interface CommonAudit {
  reason: string;
  approvedBy: string;
  approvalRef: string;
}

type ReceivableRow = {
  id: string;
  partnerType: string;
  amount: Prisma.Decimal;
  recovered: Prisma.Decimal;
  waived: Prisma.Decimal;
  transactionId: string | null;
  settledAt: Date | null;
  suspendedAt: Date | null;
};

export function requireText(name: string, v: string, min: number): string {
  const t = (v ?? '').trim();
  if (t.length < min) throw new AdjustmentError('INVALID_INPUT', `${name} is required (at least ${min} characters).`);
  return t;
}

function receivableSnapshot(r: ReceivableRow): Record<string, unknown> {
  return {
    amount: money(r.amount),
    recovered: money(r.recovered),
    waived: money(r.waived),
    outstanding: money(r.amount.minus(r.recovered).minus(r.waived)),
    transactionId: r.transactionId,
    settled: r.settledAt !== null,
    suspended: r.suspendedAt !== null,
  };
}

function assertReceivableCas(r: ReceivableRow, cas: ReceivableCas): void {
  let expected: Prisma.Decimal;
  try {
    expected = D(cas.expectedAmount);
  } catch {
    throw new AdjustmentError('INVALID_INPUT', 'expectedAmount is not a number.');
  }
  if (!r.amount.equals(expected)) {
    throw new AdjustmentError('CAS_MISMATCH', `Receivable amount is ${money(r.amount)}, expected ${money(expected)}. Nothing changed.`);
  }
  const live = r.transactionId ?? 'NONE';
  if (live !== cas.expectedTransactionId) {
    throw new AdjustmentError('CAS_MISMATCH', 'Receivable transaction id does not match the approved one. Nothing changed.');
  }
}

type ReceivableAction = 'SUSPEND' | 'RESUME' | 'WAIVE';

interface ReceivablePlan {
  data: Prisma.PartnerReceivableUpdateManyMutationInput;
  eventAmount: Prisma.Decimal;
  after: Record<string, unknown>;
}

/** Quyết định thuần: dòng sẽ thành gì, hoặc lý do không làm được. */
export function planReceivableChange(
  row: ReceivableRow,
  action: ReceivableAction,
  audit: CommonAudit,
  waiveAmount?: string,
  now: Date = new Date(),
): ReceivablePlan {
  if (row.settledAt) throw new AdjustmentError('ALREADY_SETTLED', 'This receivable is already closed; nothing to adjust.');
  const outstanding = row.amount.minus(row.recovered).minus(row.waived);
  if (action === 'SUSPEND') {
    if (row.suspendedAt) throw new AdjustmentError('ALREADY_SUSPENDED', 'This receivable is already suspended.');
    return {
      data: { suspendedAt: now, suspendedBy: audit.approvedBy, suspensionReason: audit.reason, suspensionRef: audit.approvalRef },
      eventAmount: outstanding,
      after: { ...receivableSnapshot(row), suspended: true },
    };
  }
  if (action === 'RESUME') {
    if (!row.suspendedAt) throw new AdjustmentError('NOT_SUSPENDED', 'This receivable is not suspended.');
    return {
      data: { suspendedAt: null, suspendedBy: null, suspensionReason: null, suspensionRef: null },
      eventAmount: outstanding,
      after: { ...receivableSnapshot(row), suspended: false },
    };
  }
  let w: Prisma.Decimal;
  try {
    w = D(waiveAmount ?? '');
  } catch {
    throw new AdjustmentError('INVALID_INPUT', 'waive amount is not a number.');
  }
  if (w.lessThanOrEqualTo(0)) throw new AdjustmentError('INVALID_INPUT', 'waive amount must be greater than 0.');
  if (w.greaterThan(outstanding)) {
    throw new AdjustmentError('WAIVE_EXCEEDS_OUTSTANDING', `Waive ${money(w)} exceeds the outstanding ${money(outstanding)}.`);
  }
  const newWaived = row.waived.plus(w);
  const closes = row.recovered.plus(newWaived).greaterThanOrEqualTo(row.amount);
  return {
    data: {
      waived: newWaived,
      waivedAt: now,
      waivedBy: audit.approvedBy,
      waiveReason: audit.reason,
      waiveRef: audit.approvalRef,
      ...(closes ? { settledAt: now } : {}),
    },
    eventAmount: w,
    after: {
      ...receivableSnapshot({ ...row, waived: newWaived, settledAt: closes ? now : null }),
    },
  };
}

const KEY_PREFIX: Record<ReceivableAction, string> = {
  SUSPEND: 'RECEIVABLE_SUSPEND',
  RESUME: 'RECEIVABLE_RESUME',
  WAIVE: 'RECEIVABLE_WAIVE',
};

export interface ReceivableAdjustInput extends ReceivableCas, CommonAudit {
  action: ReceivableAction;
  /** Chỉ WAIVE: số tiền được bỏ qua (0 < amount <= còn nợ). */
  waiveAmount?: string;
  dryRun: boolean;
}

export async function adjustReceivable(input: ReceivableAdjustInput): Promise<AdjustmentResult> {
  const reason = requireText('reason', input.reason, 5);
  const approvedBy = requireText('approvedBy', input.approvedBy, 2);
  const approvalRef = requireText('approvalRef', input.approvalRef, 2);
  const audit = { reason, approvedBy, approvalRef };
  const key = `${KEY_PREFIX[input.action]}:${input.receivableId}:${approvalRef}`;

  const read = async (db: Pick<typeof prisma, 'partnerReceivable'>): Promise<ReceivableRow> => {
    const r = await db.partnerReceivable.findUnique({ where: { id: input.receivableId } });
    if (!r) throw new AdjustmentError('NOT_FOUND', 'No such receivable.');
    return {
      id: r.id,
      partnerType: r.partnerType,
      amount: D(r.amount),
      recovered: D(r.recovered),
      waived: D(r.waived),
      transactionId: r.transactionId,
      settledAt: r.settledAt,
      suspendedAt: r.suspendedAt,
    };
  };

  const replay = async (db: Pick<typeof prisma, 'partnerReceivableEvent'>): Promise<AdjustmentResult | null> => {
    const ev = await db.partnerReceivableEvent.findUnique({ where: { idempotencyKey: key } });
    if (!ev) return null;
    return {
      outcome: 'REPLAYED',
      key,
      before: ev.beforeJson as Record<string, unknown>,
      after: ev.afterJson as Record<string, unknown>,
      eventId: ev.id,
    };
  };

  if (input.dryRun) {
    const done = await replay(prisma);
    if (done) return { ...done, outcome: 'REPLAYED' };
    const row = await read(prisma);
    assertReceivableCas(row, input);
    const plan = planReceivableChange(row, input.action, audit, input.waiveAmount);
    return { outcome: 'DRY_RUN', key, before: receivableSnapshot(row), after: plan.after };
  }

  try {
    return await prisma.$transaction(
      async (tx) => {
        // Tuần tự hoá các bên điều chỉnh đồng thời (và lần ghi của bộ thu) trên đúng dòng này.
        await tx.$queryRaw`SELECT id FROM partner_receivables WHERE id = ${input.receivableId} FOR UPDATE`;
        const done = await replay(tx);
        if (done) return done;
        const row = await read(tx);
        assertReceivableCas(row, input);
        const plan = planReceivableChange(row, input.action, audit, input.waiveAmount);
        const before = receivableSnapshot(row);

        const moved = await tx.partnerReceivable.updateMany({
          where: {
            id: row.id,
            amount: row.amount,
            recovered: row.recovered,
            waived: row.waived,
            settledAt: null,
            ...(row.suspendedAt ? { suspendedAt: { not: null } } : { suspendedAt: null }),
          },
          data: plan.data,
        });
        if (moved.count !== 1) throw new AdjustmentError('CONCURRENT_CHANGE', 'The receivable changed while adjusting. Nothing changed.');

        const ev = await tx.partnerReceivableEvent.create({
          data: {
            receivableId: row.id,
            action: input.action,
            amount: plan.eventAmount,
            reason,
            approvedBy,
            approvalRef,
            idempotencyKey: key,
            beforeJson: before as Prisma.InputJsonValue,
            afterJson: plan.after as Prisma.InputJsonValue,
          },
        });
        return { outcome: 'APPLIED' as const, key, before, after: plan.after, eventId: ev.id };
      },
      { timeout: 20_000, maxWait: 10_000 },
    );
  } catch (e) {
    // Hai tiến trình cùng một lần duyệt đua qua bước kiểm phát lại: khoá duy nhất biến bên thua thành một lần phát lại.
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
      const done = await replay(prisma);
      if (done) return done;
    }
    throw e;
  }
}

// ───────────────────────────────────────────────────────────── nghĩa vụ chưa trả ──
//
// Trạng thái (ContractUnpaidObligationStatus):
//   OPEN             đã ghi nhận, chưa ai xem
//   UNDER_REVIEW     một người vận hành/chủ đang xem (REVIEW / RELEASE_REVIEW chuyển qua lại; không cần bằng chứng)
//   APPROVED_FOR_PAYMENT / AWAITING_EVIDENCE / PAID_VERIFIED  vòng đời trả thủ công có xác minh (obligation-payment-lifecycle.service.ts)
//   RESOLVED_OTHER   được giải quyết bằng cách khác; bắt buộc có lý do
//   WAIVED           chủ quyết định không truy đòi; client KHÔNG được trả
//   PAID_EXTERNALLY  CŨ (bản đầu): "đã ghi bằng chứng, CHƯA xác minh". Không thao tác nào ghi nó nữa; không bao giờ được nâng cấp.
//   RESOLVED         CŨ "đã xử lý ở chỗ khác" (giữ để dòng cũ và lệnh cũ còn chạy; nên dùng RESOLVED_OTHER)
// Không thao tác nào trong số này ghi có ví, ghi dòng sổ cái, hay tạo nợ PT / PartnerReceivable.

export type ObligationAction = 'RESOLVE' | 'RESOLVE_OTHER' | 'WAIVE' | 'REVIEW' | 'RELEASE_REVIEW';

export interface ObligationAdjustInput {
  obligationId: string;
  /** CAS: số `unpaid` đã hiện cho / được chủ duyệt. */
  expectedUnpaid: string;
  /** CAS: id giao dịch thanh toán của nghĩa vụ. */
  expectedTransactionId: string;
  /**
   * RESOLVE_OTHER = được giải quyết bằng cách khác, lý do (note, ít nhất 10 ký tự) là bắt buộc; RESOLVE = CŨ "xử lý ngoài công cụ này" (status RESOLVED, giữ cho caller cũ);
   * WAIVE = chủ quyết định không truy đòi; REVIEW = OPEN -> UNDER_REVIEW; RELEASE_REVIEW = UNDER_REVIEW -> OPEN.
   */
  action: ObligationAction;
  note: string;
  actor: string;
  approvalRef: string;
  dryRun: boolean;
}

// Chỉ các dòng OPEN / UNDER_REVIEW được quyết ở đây: dòng đang có khoản thanh toán chạy (APPROVED_FOR_PAYMENT / AWAITING_EVIDENCE) trước hết phải được xác minh hoặc
// huỷ (obligation-payment-lifecycle.service.ts), để không bao giờ bị waive hay đóng ngay dưới chân khoản đó.
const ACTION_RULES: Record<
  ObligationAction,
  { from: Array<'OPEN' | 'UNDER_REVIEW'>; to: 'RESOLVED' | 'RESOLVED_OTHER' | 'WAIVED' | 'UNDER_REVIEW' | 'OPEN'; terminal: boolean; minNote: number }
> = {
  RESOLVE: { from: ['OPEN', 'UNDER_REVIEW'], to: 'RESOLVED', terminal: true, minNote: 5 },
  RESOLVE_OTHER: { from: ['OPEN', 'UNDER_REVIEW'], to: 'RESOLVED_OTHER', terminal: true, minNote: 10 },
  WAIVE: { from: ['OPEN', 'UNDER_REVIEW'], to: 'WAIVED', terminal: true, minNote: 5 },
  REVIEW: { from: ['OPEN'], to: 'UNDER_REVIEW', terminal: false, minNote: 5 },
  RELEASE_REVIEW: { from: ['UNDER_REVIEW'], to: 'OPEN', terminal: false, minNote: 5 },
};

type ObligationReadDb = Pick<typeof prisma, 'contractUnpaidObligation'>;

export async function readObligationForCas(db: ObligationReadDb, obligationId: string, expectedUnpaid: string, expectedTransactionId: string) {
  const o = await db.contractUnpaidObligation.findUnique({ where: { id: obligationId } });
  if (!o) throw new AdjustmentError('NOT_FOUND', 'No such obligation.');
  let expected: Prisma.Decimal;
  try {
    expected = D(expectedUnpaid);
  } catch {
    throw new AdjustmentError('INVALID_INPUT', 'expectedUnpaid is not a number.');
  }
  if (!D(o.unpaid).equals(expected) || o.transactionId !== expectedTransactionId) {
    throw new AdjustmentError('CAS_MISMATCH', 'Obligation unpaid amount / transaction id do not match the approved values. Nothing changed.');
  }
  return o;
}

export async function adjustObligation(input: ObligationAdjustInput): Promise<AdjustmentResult> {
  const rule = ACTION_RULES[input.action];
  if (!rule) throw new AdjustmentError('INVALID_INPUT', `Unknown obligation action ${String(input.action)}.`);
  const note = requireText(input.action === 'RESOLVE_OTHER' ? 'reason' : 'note', input.note, rule.minNote);
  const actor = requireText('actor', input.actor, 2);
  const approvalRef = requireText('approvalRef', input.approvalRef, 2);
  const key = `OBLIGATION_${input.action}:${input.obligationId}:${approvalRef}`;
  const toStatus = rule.to;

  const replay = async (db: Pick<typeof prisma, 'contractUnpaidObligationEvent'>): Promise<AdjustmentResult | null> => {
    const ev = await db.contractUnpaidObligationEvent.findUnique({ where: { idempotencyKey: key } });
    if (!ev) return null;
    return {
      outcome: 'REPLAYED',
      key,
      before: { status: ev.fromStatus, unpaid: money(ev.unpaid) },
      after: { status: ev.toStatus, unpaid: money(ev.unpaid) },
      eventId: ev.id,
    };
  };

  const check = async (db: ObligationReadDb) => {
    const o = await readObligationForCas(db, input.obligationId, input.expectedUnpaid, input.expectedTransactionId);
    if (!(rule.from as string[]).includes(o.status)) {
      throw new AdjustmentError('NOT_OPEN', `Obligation is already ${o.status}; ${input.action} needs ${rule.from.join(' or ')}. Nothing to do.`);
    }
    return o;
  };

  if (input.dryRun) {
    const done = await replay(prisma);
    if (done) return done;
    const o = await check(prisma);
    return {
      outcome: 'DRY_RUN',
      key,
      before: { status: o.status, unpaid: money(o.unpaid) },
      after: { status: toStatus, unpaid: money(o.unpaid) },
    };
  }

  try {
    return await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM contract_unpaid_obligations WHERE id = ${input.obligationId} FOR UPDATE`;
        const done = await replay(tx);
        if (done) return done;
        const o = await check(tx);
        const moved = await tx.contractUnpaidObligation.updateMany({
          where: { id: o.id, status: o.status, unpaid: o.unpaid },
          data: rule.terminal
            ? { status: toStatus, resolvedAt: new Date(), resolvedBy: actor, resolvedNote: note }
            : { status: toStatus },
        });
        if (moved.count !== 1) throw new AdjustmentError('CONCURRENT_CHANGE', 'The obligation changed while adjusting. Nothing changed.');
        const ev = await tx.contractUnpaidObligationEvent.create({
          data: {
            obligationId: o.id,
            action: input.action,
            note,
            actor,
            approvalRef,
            idempotencyKey: key,
            fromStatus: o.status,
            toStatus,
            unpaid: o.unpaid,
          },
        });
        return {
          outcome: 'APPLIED' as const,
          key,
          before: { status: o.status, unpaid: money(o.unpaid) },
          after: { status: toStatus, unpaid: money(o.unpaid) },
          eventId: ev.id,
        };
      },
      { timeout: 20_000, maxWait: 10_000 },
    );
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
      const done = await replay(prisma);
      if (done) return done;
    }
    throw e;
  }
}

// ───────────────────────────────────────────────────────────── đã trả ngoài sổ cái ──
//
// "Đã trả" không còn là trạng thái mà người vận hành đặt được bằng một mã tham chiếu gõ tay. Bản đầu (`payObligationExternally`, status PAID_EXTERNALLY) đã BỊ GỠ: vòng đời
// duyệt -> nộp bằng chứng -> xác minh (bốn mắt) nằm ở obligation-payment-lifecycle.service.ts. Các dòng bản đầu đã ghi vẫn là PAID_EXTERNALLY = "đã ghi bằng chứng, CHƯA xác minh"
// và không bao giờ được nâng cấp.

export const MAX_FUTURE_PAID_ON_MS = 24 * 3600_000;
