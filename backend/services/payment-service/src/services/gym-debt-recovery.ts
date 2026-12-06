import { Prisma } from '../generated/prisma';
import type { LedgerOps } from './wallet.service';

/**
 * Tự động thu hồi một GYM_DEBT đang mở từ thu nhập TIẾP THEO của gym (quyết định của chủ dự án 15/11/2026).
 *
 * Nghĩa vụ GYM_DEBT (membership-appeal-supplement.service.ts) là phần mà NỀN TẢNG đã ứng từ REVENUE khi AVAILABLE của ví gym không tài trợ nổi phần của nó trong một khoản hoàn bổ sung. Từ đó,
 * MỌI khoản ghi có vào bucket AVAILABLE của ví gym trước hết trả nền tảng, trong CÙNG DB transaction với khoản ghi có đó:
 *
 *   recovered = min(khoản ghi có vừa vào, số còn chưa trả), nghĩa vụ cũ nhất trước
 *   ví gym AVAILABLE   -recovered      (không bao giờ hơn khoản ghi có, nên ví không bao giờ âm vì việc này)
 *   ví REVENUE AVAILABLE +recovered    (nền tảng nhận lại số đã ứng; escrow không đổi nên assertInvariant vẫn chính xác)
 *   obligation.paid += recovered, unpaid -= recovered; unpaid = 0 thì đóng thành RESOLVED_OTHER (cùng trạng thái mà holdback-review.service.ts dùng khi một đường sổ cái settle nghĩa vụ;
 *     trạng thái "đã trả cho CLIENT bởi lần settle buổi" vẫn chỉ một nơi ghi, do fh-d77 kiểm toán)
 *   một sự kiện RECOVER_FROM_INCOME chỉ-thêm cho mỗi nghĩa vụ mỗi khoản ghi có (dòng thời gian admin đọc)
 *
 * Idempotency: sự kiện ghi có CHÍNH LÀ một dòng sổ cái ví (id duy nhất, tạo đúng một lần trong một thao tác sổ cái idempotent). Dòng sự kiện có khoá `GYM_DEBT_RECOVERY:<obligationId>:<creditEntryId>`
 * (duy nhất), nên thao tác phát lại không di chuyển gì và kể cả chạy lại hàm này cũng không thu hồi hai lần cho một khoản ghi có.
 *
 * Chỉ nghĩa vụ OPEN / UNDER_REVIEW bị đụng tới. APPROVED_FOR_PAYMENT / AWAITING_EVIDENCE nghĩa là có người đang thu thủ công ngoài sổ cái: tiền được để yên (vẫn bị giữ ngoài số rút được của gym,
 * xem withdrawal.service.ts) để hai đường thu không bao giờ cùng lấy.
 */

export const GYM_DEBT_RECOVERY_ACTOR = 'SYSTEM:GYM_DEBT_AUTO_RECOVERY';
/** Mảnh mô tả dòng sổ cái (wallet-entry-category.ts đọc nó): cả hai chân đều mang nó. */
export const GYM_DEBT_RECOVERED_FRAGMENT = '— gym debt recovered from income';

/** 9000 -> "9.000đ" (admin đọc các ghi chú này). */
const vnd = (v: Prisma.Decimal) => `${v.toFixed(0).replace(/\B(?=(\d{3})+(?!\d))/g, '.')}đ`;

interface DebtRow {
  id: string;
  status: string;
  owed: unknown;
  paid: unknown;
  unpaid: unknown;
}

/** Các nghĩa vụ của gym thu hồi được, cũ nhất trước, khoá dòng (vòng đời admin lấy cùng khoá). */
export async function lockRecoverableGymDebts(tx: Prisma.TransactionClient, gymId: string): Promise<DebtRow[]> {
  return tx.$queryRaw<DebtRow[]>(Prisma.sql`
    SELECT o.id, o.status::text AS status, o.owed, o.paid, o.unpaid
      FROM contract_unpaid_obligations o
      JOIN payment_transactions t ON t.id = o.transaction_id
     WHERE o.kind::text = 'GYM_DEBT'
       AND o.status::text IN ('OPEN', 'UNDER_REVIEW')
       AND o.unpaid > 0
       AND (t.metadata -> 'parties' ->> 'gymId') = ${gymId}
     ORDER BY o.created_at ASC, o.id ASC
       FOR UPDATE OF o`);
}

/**
 * Ví gọi ngay sau khi `credit` vào bucket AVAILABLE của ví GYM. Cả hai ví đã bị `ops` khoá. Trả số đã thu hồi (0 khi gym không có nợ thu hồi được).
 */
export async function recoverGymDebtFromCredit(
  ops: LedgerOps,
  p: { gymWalletId: string; gymId: string; revenueWalletId: string; creditEntryId: string; creditAmount: Prisma.Decimal; creditDescription: string },
): Promise<Prisma.Decimal> {
  const zero = new Prisma.Decimal(0);
  if (p.creditAmount.lessThanOrEqualTo(0)) return zero;
  const debts = await lockRecoverableGymDebts(ops.tx, p.gymId);
  if (debts.length === 0) return zero;

  let room = p.creditAmount; // never more than what this credit just made available
  let total = zero;
  for (const d of debts) {
    if (room.lessThanOrEqualTo(0)) break;
    const unpaid = new Prisma.Decimal(String(d.unpaid));
    const paid = new Prisma.Decimal(String(d.paid));
    const take = Prisma.Decimal.min(room, unpaid);
    if (take.lessThanOrEqualTo(0)) continue;
    const remaining = unpaid.minus(take);
    const closing = remaining.lessThanOrEqualTo(0);
    const note = `${p.creditDescription} ${GYM_DEBT_RECOVERED_FRAGMENT} (obligation ${d.id.slice(0, 8)})`;

    await ops.debit(p.gymWalletId, take, note, 'AVAILABLE');
    await ops.credit(p.revenueWalletId, take, `${note} - platform repaid`, 'AVAILABLE');

    await ops.tx.contractUnpaidObligation.update({
      where: { id: d.id },
      data: {
        paid: paid.plus(take),
        unpaid: remaining,
        ...(closing
          ? { status: 'RESOLVED_OTHER', resolvedAt: new Date(), resolvedBy: GYM_DEBT_RECOVERY_ACTOR, resolvedNote: 'Đã thu hồi đủ từ thu nhập mới của phòng gym (tự động)' }
          : {}),
      },
    });
    await ops.tx.contractUnpaidObligationEvent.create({
      data: {
        obligationId: d.id,
        action: 'RECOVER_FROM_INCOME',
        note: `Tự động thu hồi ${vnd(take)} từ khoản thu nhập mới của phòng gym; ${closing ? 'khoản nợ đã được trả đủ' : `còn nợ ${vnd(remaining)}`}`,
        actor: GYM_DEBT_RECOVERY_ACTOR,
        approvalRef: p.creditEntryId,
        idempotencyKey: `GYM_DEBT_RECOVERY:${d.id}:${p.creditEntryId}`,
        fromStatus: d.status as any,
        toStatus: (closing ? 'RESOLVED_OTHER' : d.status) as any,
        unpaid,
        paidAmount: take,
        unpaidAfter: remaining,
      },
    });
    room = room.minus(take);
    total = total.plus(take);
  }
  return total;
}

/** Gym còn nợ nền tảng bao nhiêu qua các nghĩa vụ GYM_DEBT đang mở chưa đóng (mọi trạng thái chưa cuối). */
export async function gymDebtUnpaid(client: Prisma.TransactionClient | { $queryRaw: Prisma.TransactionClient['$queryRaw'] }, gymId: string): Promise<Prisma.Decimal> {
  const rows = await client.$queryRaw<Array<{ total: unknown }>>(Prisma.sql`
    SELECT COALESCE(SUM(o.unpaid), 0) AS total
      FROM contract_unpaid_obligations o
      JOIN payment_transactions t ON t.id = o.transaction_id
     WHERE o.kind::text = 'GYM_DEBT'
       AND o.status::text IN ('OPEN', 'UNDER_REVIEW', 'APPROVED_FOR_PAYMENT', 'AWAITING_EVIDENCE')
       AND (t.metadata -> 'parties' ->> 'gymId') = ${gymId}`);
  return new Prisma.Decimal(String(rows[0]?.total ?? 0));
}

export interface GymDebtSummary {
  /** Còn nợ nền tảng (GYM_DEBT đang mở, mọi trạng thái chưa cuối). */
  openUnpaid: string;
  /** Tổng đã tự động thu hồi từ thu nhập của gym. */
  recoveredTotal: string;
  /** Mới nhất trước, tối đa 10: một dòng cho mỗi lần tự động thu hồi (view ví chủ gym hiển thị chúng là "Đã trừ nợ nền tảng"). */
  recent: Array<{ at: string; amount: string; unpaidAfter: string }>;
}

/** Tóm tắt chỉ đọc cho view ví chủ gym (GET /internal/wallets/GYM/:gymId thêm nó, bổ sung). */
export async function gymDebtSummary(client: { $queryRaw: Prisma.TransactionClient['$queryRaw'] }, gymId: string): Promise<GymDebtSummary> {
  const openUnpaid = await gymDebtUnpaid(client, gymId);
  const rows = await client.$queryRaw<Array<{ at: Date; amount: unknown; unpaid_after: unknown }>>(Prisma.sql`
    SELECT e.created_at AS at, e.paid_amount AS amount, e.unpaid_after
      FROM contract_unpaid_obligation_events e
      JOIN contract_unpaid_obligations o ON o.id = e.obligation_id
      JOIN payment_transactions t ON t.id = o.transaction_id
     WHERE e.action::text = 'RECOVER_FROM_INCOME'
       AND (t.metadata -> 'parties' ->> 'gymId') = ${gymId}
     ORDER BY e.created_at DESC, e.id DESC`);
  const recoveredTotal = rows.reduce((s, r) => s.plus(new Prisma.Decimal(String(r.amount ?? 0))), new Prisma.Decimal(0));
  return {
    openUnpaid: openUnpaid.toFixed(2),
    recoveredTotal: recoveredTotal.toFixed(2),
    recent: rows.slice(0, 10).map((r) => ({ at: new Date(r.at).toISOString(), amount: new Prisma.Decimal(String(r.amount ?? 0)).toFixed(2), unpaidAfter: new Prisma.Decimal(String(r.unpaid_after ?? 0)).toFixed(2) })),
  };
}
