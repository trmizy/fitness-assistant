/**
 * Quyết định của admin về một khoản dự trữ giữ trong HOLDBACK của hợp đồng (quyết định cuối cùng của chủ dự án).
 *
 * Khoản dự trữ là một mục xem xét bền vững (pt_holdback_reviews) do lần kết thúc của hợp đồng có giữ tiền cho PT ghi ra. Không bao giờ tự động trả gì cho client từ tiền giữ: dù PT
 * huỷ, bị cấm hay bị hạn chế, hay client khiếu nại. Một admin có thẩm quyền quyết ở đây, theo điều khoản đã duyệt:
 *
 *   VERIFIED      PT chịu trách nhiệm `verifiedAmount` (0 < verifiedAmount <= khoản dự trữ, chỉ phần PT gánh): đúng số đó được trả cho client từ HOLDBACK của CHÍNH hợp đồng này
 *                 (thao tác sổ cái `HOLDBACK_FAULT_COMP:<contractRef>:<approvalRef>`), phần còn lại của khoản dự trữ về AVAILABLE của PT. Với dự trữ OPEN_OBLIGATION, nghĩa vụ
 *                 được giảm cùng số đó trong cùng transaction (không bao giờ trả hai lần: một lần từ pending / bên ngoài, một lần từ tiền giữ).
 *   NOT_VERIFIED  PT không chịu trách nhiệm: toàn bộ khoản dự trữ về PT.
 *
 * Các chốt: mặc định chạy thử (CLI); compare-and-set trên khoản dự trữ và giao dịch mà người vận hành đã xem; bốn mắt (người quyết và người duyệt khác nhau); idempotent theo mã tham chiếu
 * duyệt (retry phát lại, mã khác trên review đã quyết bị từ chối); tiền chỉ di chuyển trong MỘT hợp đồng (giao dịch thanh toán của chính review): không đụng tiền giữ của hợp đồng khác,
 * không AVAILABLE, không tiền nền tảng, không PartnerReceivable; phần thiếu (tiền giữ ít hơn số đã xác minh) được ghi thành nghĩa vụ OPEN và không bao giờ bị ứng trước. Mỗi quyết định
 * thêm một sự kiện (bảng chỉ-thêm).
 */
import { Prisma } from '../generated/prisma';
import { prisma } from '../repositories/prisma';
import { walletService } from './wallet.service';
import { withIdempotentLedgerOp } from './ledger-idempotency';
import { contractOpMeta } from './contract-request-guard';
import { ptHeld, recordObligation, releaseHeldToAvailable, OBLIGATION_STILL_OWED } from './contract-ledger.service';
import { AdjustmentError, requireText } from './adjustment-operations.service';
import { getUserInternal } from '../clients/auth-service.client';
import { postServiceJson } from '../clients/service-lambda.client';

/**
 * Những gì quyết định holdback phải xác minh NGOÀI database này:
 *   verifyAdmin     người quyết và người duyệt là tài khoản ADMIN THẬT, đang hoạt động (auth-service), nhận diện theo user id chứ không phải tên tự do;
 *   assertNoOpenCase hợp đồng của review không có Case tranh chấp CHƯA XONG (user-service, chỉ đọc): khoản dự trữ không được quyết sau lưng một Case đang mở.
 * Cả hai đều fail CLOSED: service không liên lạc được thì từ chối quyết định. Là đối tượng mutable để test thay được hai lời gọi mạng; code production không bao giờ gán lại nó.
 */
export const holdbackGuards = {
  async verifyAdmin(userId: string, who: string): Promise<void> {
    let user: { id: string; role?: string; isActive?: boolean } | null;
    try {
      user = await getUserInternal(userId);
    } catch {
      throw new AdjustmentError('ACCOUNT_LOOKUP_UNAVAILABLE', `Cannot verify the account of the ${who} with auth-service right now; nothing was changed.`);
    }
    if (!user || user.role !== 'ADMIN' || user.isActive === false) {
      throw new AdjustmentError('NOT_AN_ADMIN', `The ${who} must be the user id of a real, active ADMIN account (auth-service says it is not).`);
    }
  },
  async assertNoOpenCase(contractId: string): Promise<void> {
    const headers = { 'x-service-secret': process.env.INTERNAL_SERVICE_SECRET || 'dev_internal_service_secret_change_in_production' };
    try {
      await postServiceJson({ service: 'user', path: `/internal/contracts/${encodeURIComponent(contractId)}/refund-guard`, body: { openOnly: true }, headers, timeoutMs: 5000 });
    } catch (e: any) {
      const code = e?.response?.data?.error?.code ?? e?.body?.error?.code;
      if ((e?.response?.status ?? e?.statusCode) === 409 && typeof code === 'string') {
        throw new AdjustmentError('OPEN_CASE', `The contract has an unfinished dispute Case (${code}); the reserve is not decided behind it. Nothing was changed.`);
      }
      throw new AdjustmentError('CASE_CHECK_UNAVAILABLE', 'Cannot ask user-service whether the contract has an open dispute Case right now; nothing was changed.');
    }
  },
};

const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);
const money = (v: Prisma.Decimal.Value) => D(v).toFixed(2);
const ZERO = D(0);

export type HoldbackDecision = 'VERIFIED' | 'NOT_VERIFIED';

export interface HoldbackReviewDecisionInput {
  reviewId: string;
  /** CAS: khoản dự trữ mà người vận hành đã xem. */
  expectedReserve: string;
  /** CAS: giao dịch thanh toán mà người vận hành đã xem. */
  expectedTransactionId: string;
  decision: HoldbackDecision;
  /** Chỉ VERIFIED: số mà PT chịu trách nhiệm (phần PT gánh), 0 < n <= khoản dự trữ. */
  verifiedAmount?: string;
  /** Lý do (ít nhất 10 ký tự): đã kiểm tra gì và thấy gì. */
  note: string;
  /** Ai quyết. */
  actor: string;
  /** Một người KHÁC duyệt (bốn mắt). */
  approvedBy: string;
  approvalRef: string;
  dryRun: boolean;
}

export interface HoldbackReviewDecisionResult {
  outcome: 'APPLIED' | 'REPLAYED' | 'DRY_RUN';
  key: string;
  reviewId: string;
  status: string;
  reserve: string;
  /** Số trả cho client từ tiền giữ. */
  paidToClient: string;
  /** Số trả lại AVAILABLE của PT. */
  releasedToPt: string;
  /** VERIFIED nhưng tiền giữ ít hơn số tiền: phần còn chưa trả (nghĩa vụ OPEN, không bao giờ bị ứng trước). */
  shortfall: string;
  obligationId?: string;
}

const opKeyOf = (contractRef: string, approvalRef: string) => `HOLDBACK_FAULT_COMP:${contractRef}:${approvalRef}`;

function parseAmount(raw: string | undefined): Prisma.Decimal {
  let v: Prisma.Decimal;
  try {
    v = D(raw ?? '');
  } catch {
    throw new AdjustmentError('INVALID_INPUT', 'verifiedAmount is not a number.');
  }
  if (v.lessThanOrEqualTo(0)) throw new AdjustmentError('INVALID_INPUT', 'verifiedAmount must be greater than 0.');
  if (v.decimalPlaces() > 0) throw new AdjustmentError('INVALID_INPUT', 'verifiedAmount must be a whole number of dong.');
  return v;
}

export async function decideHoldbackReview(input: HoldbackReviewDecisionInput): Promise<HoldbackReviewDecisionResult> {
  const note = requireText('note', input.note, 10);
  const actor = requireText('actor', input.actor, 2);
  const approvedBy = requireText('approvedBy', input.approvedBy, 2);
  const approvalRef = requireText('approvalRef', input.approvalRef, 2);
  if (actor.toLowerCase() === approvedBy.toLowerCase()) {
    throw new AdjustmentError('FOUR_EYES', 'The person who decides and the person who approves must be different.');
  }
  // Hai user id ADMIN khác nhau được xác minh với auth-service (fail-closed), trước khi đọc hay ghi bất cứ gì khác
  await holdbackGuards.verifyAdmin(actor, 'decider');
  await holdbackGuards.verifyAdmin(approvedBy, 'approver');
  if (input.decision !== 'VERIFIED' && input.decision !== 'NOT_VERIFIED') throw new AdjustmentError('INVALID_INPUT', 'decision must be VERIFIED or NOT_VERIFIED.');
  const verified = input.decision === 'VERIFIED' ? parseAmount(input.verifiedAmount) : ZERO;

  const review = await prisma.ptHoldbackReview.findUnique({ where: { id: input.reviewId }, include: { transaction: { select: { id: true, relatedEntityId: true, relatedEntityType: true, metadata: true } } } });
  if (!review) throw new AdjustmentError('NOT_FOUND', 'No such holdback review.');
  if (review.transaction.relatedEntityType === 'PT_CONTRACT' && review.transaction.relatedEntityId) await holdbackGuards.assertNoOpenCase(review.transaction.relatedEntityId);
  const contractRef = review.transaction.relatedEntityId ?? review.transactionId;
  const key = opKeyOf(contractRef, approvalRef);
  const eventKey = `HBR_EVENT:${review.id}:${approvalRef}`;

  const replayed = await prisma.ptHoldbackReviewEvent.findUnique({ where: { idempotencyKey: eventKey } });
  if (replayed) {
    const op = await prisma.ledgerOperation.findUnique({ where: { key } });
    const r = (op?.result ?? {}) as Partial<HoldbackReviewDecisionResult>;
    return {
      outcome: 'REPLAYED', key, reviewId: review.id, status: replayed.toStatus, reserve: money(replayed.reserve),
      paidToClient: r.paidToClient ?? money(replayed.verifiedAmount), releasedToPt: money(replayed.releasedToPt), shortfall: r.shortfall ?? '0.00',
      ...(r.obligationId ? { obligationId: r.obligationId } : {}),
    };
  }
  if (review.status !== 'OPEN') throw new AdjustmentError('ALREADY_DECIDED', `This review is already ${review.status}; nothing to decide.`);
  if (review.transactionId !== input.expectedTransactionId || !D(review.reserve).equals(D(input.expectedReserve))) {
    throw new AdjustmentError('CAS_MISMATCH', 'The reserve or the payment transaction differs from the one the operator was shown. Nothing changed.');
  }
  const reserve = D(review.reserve);
  if (verified.greaterThan(reserve)) {
    throw new AdjustmentError('VERIFIED_EXCEEDS_RESERVE', `verifiedAmount ${money(verified)} exceeds the reserve ${money(reserve)} (the PT-borne part kept for this cause).`);
  }
  const plannedPaid = verified;
  const plannedRelease = reserve.minus(verified);
  if (input.dryRun) {
    return { outcome: 'DRY_RUN', key, reviewId: review.id, status: input.decision === 'VERIFIED' ? (verified.equals(reserve) ? 'SETTLED_VERIFIED' : 'SETTLED_PARTIAL') : 'NOT_VERIFIED', reserve: money(reserve), paidToClient: money(plannedPaid), releasedToPt: money(plannedRelease), shortfall: '0.00' };
  }

  // Ví PT là ví giữ HOLDBACK của hợp đồng này (sổ cái là căn cứ); client là người trả của khoản thanh toán.
  const meta = (review.transaction.metadata ?? {}) as { parties?: { ptUserId?: string; clientUserId?: string } };
  const txn = await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: review.transactionId }, select: { payerId: true, ptId: true } });
  const holdRow = await prisma.walletLedgerEntry.findFirst({ where: { transactionId: review.transactionId, bucket: 'HOLDBACK' }, select: { walletId: true } });
  const clientUserId = meta.parties?.clientUserId ?? txn.payerId;
  let ptWalletId = holdRow?.walletId;
  if (!ptWalletId) {
    const ptUserId = meta.parties?.ptUserId ?? txn.ptId;
    if (!ptUserId) throw new AdjustmentError('NO_PARTIES', 'No PT wallet can be found for this contract; the decision cannot be applied.');
    ptWalletId = (await walletService.getOrCreateWallet('PT', ptUserId)).id;
  }
  const ptWallet = { id: ptWalletId };
  const clientWallet = await walletService.getOrCreateWallet('CLIENT', clientUserId);
  const opMeta = contractOpMeta('HOLDBACK_REVIEW', { transactionId: review.transactionId, reason: `${review.id}:${input.decision}:${money(verified)}` });

  try {
    return await walletService.withWallets([ptWallet.id, clientWallet.id], review.transactionId, (ops) =>
      withIdempotentLedgerOp(ops, key, opMeta, async () => {
        // Dưới các khoá ví: đọc lại review. Một quyết định đồng thời / sweep đã đóng nó thì không còn gì để làm.
        const cur = await ops.tx.ptHoldbackReview.findUniqueOrThrow({ where: { id: review.id } });
        if (cur.status !== 'OPEN') throw new AdjustmentError('ALREADY_DECIDED', `This review is already ${cur.status}; nothing to decide.`);
        const held = await ptHeld(ops, ptWallet.id, review.transactionId);

        let paid = ZERO;
        let obligationId: string | undefined;
        let shortfall = ZERO;
        if (verified.greaterThan(0)) {
          paid = Prisma.Decimal.min(verified, held);
          if (cur.kind === 'OPEN_OBLIGATION' && cur.relatedRef) {
            // Nghĩa vụ được giảm đúng bằng số trả từ tiền giữ, trong cùng transaction: không đếm đôi.
            const ob = await ops.tx.contractUnpaidObligation.findUnique({ where: { id: cur.relatedRef } });
            if (!ob || !(OBLIGATION_STILL_OWED as readonly string[]).includes(ob.status)) throw new AdjustmentError('OBLIGATION_NOT_OWED', 'The related obligation is no longer owed.');
            if (ob.status !== 'OPEN' && ob.status !== 'UNDER_REVIEW') throw new AdjustmentError('PAYMENT_IN_FLIGHT', 'A manual payment of the related obligation is in flight; it must be verified or cancelled first (never paid twice).');
            if (paid.greaterThan(D(ob.unpaid))) paid = D(ob.unpaid);
          }
          if (paid.greaterThan(0)) {
            await ops.debit(ptWallet.id, paid, `${contractRef} holdback review ${cur.kind} — PT holdback used for compensation`, 'HOLDBACK');
            await ops.credit(clientWallet.id, paid, `${contractRef} holdback review — compensation for the PT's responsibility (from the PT's held-back earnings)`);
          }
          if (cur.kind === 'OPEN_OBLIGATION' && cur.relatedRef && paid.greaterThan(0)) {
            const ob = await ops.tx.contractUnpaidObligation.findUniqueOrThrow({ where: { id: cur.relatedRef } });
            const nowUnpaid = D(ob.unpaid).minus(paid);
            const toStatus = nowUnpaid.lessThanOrEqualTo(0) ? 'RESOLVED_OTHER' : ob.status;
            await ops.tx.contractUnpaidObligation.update({
              where: { id: ob.id },
              data: { paid: D(ob.paid).plus(paid), unpaid: nowUnpaid, ...(nowUnpaid.lessThanOrEqualTo(0) ? { status: 'RESOLVED_OTHER', resolvedAt: new Date(), resolvedBy: actor, resolvedNote: `paid ${money(paid)} from the contract holdback (review ${cur.id}, ${approvalRef})` } : {}) },
            });
            await ops.tx.contractUnpaidObligationEvent.create({
              data: { obligationId: ob.id, action: 'RESOLVE', note: `paid ${money(paid)} from the contract holdback (review ${cur.id})`, actor, approvalRef, idempotencyKey: `HBR_OBL:${cur.id}:${approvalRef}`, fromStatus: ob.status, toStatus, unpaid: nowUnpaid },
            });
          }
          if (verified.greaterThan(paid)) {
            shortfall = verified.minus(paid);
            obligationId = await recordObligation(ops, { key: `${key}#SHORT`, transactionId: review.transactionId, contractRef, kind: 'REFUND_SHORT', party: 'CLIENT', owed: verified, paid, reason: `holdback review ${cur.id}: the contract's hold held less than the verified amount` });
          }
        }
        // Phần còn lại của khoản dự trữ về PT (không bao giờ nhiều hơn số còn đang giữ).
        const heldNow = await ptHeld(ops, ptWallet.id, review.transactionId);
        const released = await releaseHeldToAvailable(ops, ptWallet.id, review.transactionId, `${contractRef} holdback review`, Prisma.Decimal.min(reserve.minus(verified), heldNow));
        const status = input.decision === 'NOT_VERIFIED' ? 'NOT_VERIFIED' : paid.equals(reserve) ? 'SETTLED_VERIFIED' : 'SETTLED_PARTIAL';
        const moved = await ops.tx.ptHoldbackReview.updateMany({
          where: { id: cur.id, status: 'OPEN' },
          data: { status, decidedAt: new Date(), decidedBy: actor, approvedBy, approvalRef, verifiedAmount: verified, releasedToPt: released, note },
        });
        if (moved.count !== 1) throw new AdjustmentError('CONCURRENT_CHANGE', 'The review changed while deciding. Nothing changed.');
        await ops.tx.ptHoldbackReviewEvent.create({
          data: { reviewId: cur.id, action: input.decision, actor, approvedBy, approvalRef, idempotencyKey: eventKey, fromStatus: 'OPEN', toStatus: status, reserve, verifiedAmount: verified, releasedToPt: released, note },
        });
        return {
          outcome: 'APPLIED' as const, key, reviewId: cur.id, status, reserve: money(reserve), paidToClient: money(paid), releasedToPt: money(released), shortfall: money(shortfall),
          ...(obligationId ? { obligationId } : {}),
        };
      }),
    );
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
      const again = await prisma.ptHoldbackReviewEvent.findUnique({ where: { idempotencyKey: eventKey } });
      if (again) return decideHoldbackReview(input);
    }
    throw e;
  }
}

/** Các review hiển thị cho admin: còn OPEN, hạn gần nhất trước; `overdue` khi đã quá hạn. */
export async function listOpenHoldbackReviews(limit = 100): Promise<Array<{ id: string; transactionId: string; kind: string; reserve: string; reason: string; relatedRef: string | null; reviewBy: string; overdue: boolean; handler: string | null }>> {
  const rows = await prisma.ptHoldbackReview.findMany({ where: { status: 'OPEN' }, orderBy: [{ reviewBy: 'asc' }, { id: 'asc' }], take: limit });
  const now = Date.now();
  return rows.map((r) => ({ id: r.id, transactionId: r.transactionId, kind: r.kind, reserve: money(r.reserve), reason: r.reason, relatedRef: r.relatedRef, reviewBy: r.reviewBy.toISOString(), overdue: r.reviewBy.getTime() < now, handler: r.handler }));
}
