/**
 * NGHĨA VỤ CHÍNH THỨC sau một kháng cáo THẮNG.
 *
 * user-service chỉ tạo nó khi phán quyết kháng cáo đã duyệt xác lập được CẢ số tiền lẫn bên chịu trách nhiệm (được kiểm ở đó theo phán quyết, không bao giờ là văn bản tự do); nếu không thì hệ quả vẫn ở NEEDS_RECONCILIATION
 * và ở đây không tạo gì. Module này:
 *   - làm việc từ chính bối cảnh của hợp đồng ĐÓ: giao dịch thanh toán phải là khoản PT_CONTRACT mà entity liên quan CHÍNH LÀ hợp đồng mà request nêu tên, phải PAID, và số tiền không được vượt quá số hợp đồng đã trả;
 *   - ghi MỘT nghĩa vụ (kind APPEAL_AWARD, nợ CLIENT, owed = amount, paid 0, status OPEN, responsible_party, source_ref = hệ quả) và MỘT sự kiện chỉ-thêm, trong một transaction;
 *   - IDEMPOTENT theo APPEAL_OBLIGATION:<consequenceId>: cùng request phát lại nghĩa vụ đã lưu, cùng khoá với body khác bị từ chối 409 (không bao giờ có nghĩa vụ thứ hai, không bao giờ bị ghi đè);
 *   - KHÔNG di chuyển tiền: không đụng ví, dòng sổ cái, thao tác sổ cái, PartnerReceivable hay holdback. Module này không trả nó được; nó được settle bởi vòng đời sẵn có (trả ngoài có xác minh) hoặc bởi quyết định của một người,
 *     đúng như mọi nghĩa vụ chưa trả khác.
 */
import { Prisma } from '../generated/prisma';
import { prisma } from '../repositories/prisma';

export class AppealObligationError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface AppealObligationParams {
  transactionId: string;
  contractId: string;
  consequenceId: string;
  caseId: string;
  appealId: string;
  amount: string;
  responsibleParty: 'PT' | 'GYM' | 'PLATFORM';
  decidedBy: string;
  reason: string;
}

const keyOf = (consequenceId: string) => `APPEAL_OBLIGATION:${consequenceId}`;
const view = (o: { id: string; key: string; status: string; owed: Prisma.Decimal; paid: Prisma.Decimal; unpaid: Prisma.Decimal; transactionId: string; responsibleParty: string | null; sourceRef: string | null }) => ({
  obligationId: o.id,
  key: o.key,
  status: o.status,
  owed: o.owed.toFixed(2),
  paid: o.paid.toFixed(2),
  unpaid: o.unpaid.toFixed(2),
  transactionId: o.transactionId,
  responsibleParty: o.responsibleParty,
  consequenceId: o.sourceRef,
});

export async function createAppealAwardObligation(p: AppealObligationParams) {
  const key = keyOf(p.consequenceId);
  const amount = new Prisma.Decimal(p.amount);
  const existing = await prisma.contractUnpaidObligation.findUnique({ where: { key } });
  const sameAs = (o: NonNullable<typeof existing>) => o.transactionId === p.transactionId && o.owed.equals(amount) && o.responsibleParty === p.responsibleParty && o.kind === 'APPEAL_AWARD';
  if (existing) {
    if (!sameAs(existing)) throw new AppealObligationError(409, 'IDEMPOTENCY_KEY_CONFLICT', 'An obligation for this consequence already exists with different terms; nothing was changed.');
    return { created: false, ...view(existing) };
  }
  const txn = await prisma.paymentTransaction.findUnique({ where: { id: p.transactionId }, select: { id: true, status: true, amount: true, relatedEntityType: true, relatedEntityId: true } });
  if (!txn || txn.relatedEntityType !== 'PT_CONTRACT' || txn.relatedEntityId !== p.contractId) {
    throw new AppealObligationError(422, 'CONTRACT_MISMATCH', 'The payment transaction is not the PT-contract payment of the contract named in the request; nothing was created.');
  }
  if (txn.status !== 'PAID' && txn.status !== 'REFUNDED') {
    throw new AppealObligationError(409, 'PAYMENT_NOT_PAID', 'The contract payment was never paid; there is nothing to owe back. Nothing was created.');
  }
  if (amount.greaterThan(txn.amount)) {
    throw new AppealObligationError(422, 'AMOUNT_EXCEEDS_PAYMENT', 'The established amount is greater than what the contract was paid; nothing was created.');
  }
  try {
    return await prisma.$transaction(async (tx) => {
      const row = await tx.contractUnpaidObligation.create({
        data: {
          key,
          transactionId: p.transactionId,
          contractRef: p.contractId,
          kind: 'APPEAL_AWARD',
          party: 'CLIENT',
          owed: amount,
          paid: new Prisma.Decimal(0),
          unpaid: amount,
          reason: p.reason,
          responsibleParty: p.responsibleParty,
          sourceRef: p.consequenceId,
        },
      });
      await tx.contractUnpaidObligationEvent.create({
        data: {
          obligationId: row.id,
          action: 'CREATE_FROM_APPEAL',
          note: `appeal ${p.appealId} of case ${p.caseId}: ${p.reason}`.slice(0, 2000),
          actor: p.decidedBy,
          approvalRef: p.consequenceId,
          idempotencyKey: `APPEAL_OBLIGATION_EVENT:${p.consequenceId}`,
          fromStatus: 'OPEN',
          toStatus: 'OPEN',
          unpaid: amount,
        },
      });
      return { created: true, ...view(row) };
    });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
      const again = await prisma.contractUnpaidObligation.findUnique({ where: { key } });
      if (again && sameAs(again)) return { created: false, ...view(again) };
      throw new AppealObligationError(409, 'IDEMPOTENCY_KEY_CONFLICT', 'An obligation for this consequence already exists with different terms; nothing was changed.');
    }
    throw e;
  }
}

/** CHỈ ĐỌC: nghĩa vụ sống của một hệ quả, hoặc {found:false}. */
export async function readAppealAwardObligation(consequenceId: string) {
  const o = await prisma.contractUnpaidObligation.findUnique({ where: { key: keyOf(consequenceId) } });
  return o ? { found: true as const, ...view(o) } : { found: false as const };
}
