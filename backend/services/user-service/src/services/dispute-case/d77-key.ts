/**
 * Cổng phát hành B-1: khoá của một tổ hợp D77 x phán quyết.
 *
 * Chốt chặn trước đây chỉ khoá theo KẾT QUẢ, nên mở "COMPLETED" sẽ mở cho mọi trạng thái của khoản đền đến muộn (L) và cho cả hợp đồng đang chạy lẫn đã kết thúc.
 * Khoá nay là   <outcome> | L:<trạng thái của L> | C:<ACTIVE|ENDED>   và trạng thái được ĐỌC từ dữ kiện thật (dòng tất toán PT_LATE_ARRIVAL của buổi và thao tác sổ cái / nghĩa vụ SỐNG lưu dưới cùng khoá), không bao giờ lấy từ request:
 *   SETTLED_CASH          dòng đã SETTLED và sổ cái trả đủ L (không có nghĩa vụ, hoặc không còn gì chưa trả)
 *   SETTLED_PARTIAL_OPEN  dòng đã SETTLED nhưng sổ cái chỉ trả được một phần L: vẫn còn nghĩa vụ với paid > 0 (KHÔNG phải SETTLED thường)
 *   OPEN                  dòng đã SETTLED (chỉ ghi nhận) và vẫn còn nghĩa vụ chưa trả đồng nào
 *   PENDING               dòng tồn tại và chưa SETTLED (đang chờ / thất bại / đặt chờ)
 *   CLOSED_OTHER          nghĩa vụ đã đóng bằng cách khác (sau đó đã trả qua sổ cái, miễn, giải quyết ngoài)
 *   UNKNOWN               không đọc được sổ cái hoặc nó trả lời mâu thuẫn
 * OPENED_D77_COMBINATIONS (execution-guard.ts) chứa đúng bốn khoá SETTLED_CASH mà chủ sản phẩm đã duyệt; mọi khoá khác vẫn đóng.
 */
import { paymentClient, type LedgerOperationRecord } from "../../clients/payment.client";
import type { Db } from "./collector";

export type LateState = "SETTLED_CASH" | "SETTLED_PARTIAL_OPEN" | "OPEN" | "PENDING" | "CLOSED_OTHER" | "UNKNOWN";
export type ContractPhase = "ACTIVE" | "ENDED";
export interface D77Read {
  lState: LateState;
  phase: ContractPhase;
}

/** Các trạng thái mà client CHƯA được xác minh là đã trả (cùng danh sách OBLIGATION_STILL_OWED của payment-service). */
const STILL_OWED = ["OPEN", "UNDER_REVIEW", "APPROVED_FOR_PAYMENT", "AWAITING_EVIDENCE", "PAID_EXTERNALLY"];

export const d77Key = (outcome: string, lState: LateState, phase: ContractPhase) => `${outcome}|L:${lState}|C:${phase}`;

/** THUẦN: trạng thái của L từ trạng thái dòng tất toán và bản ghi sổ cái (null = sổ cái không có, "unreadable" = tra cứu thất bại). */
export function classifyLate(row: { status: string } | null, rec: LedgerOperationRecord | null | "unreadable"): LateState | "NONE" {
  if (!row && rec === null) return "NONE";
  if (rec === "unreadable") return "UNKNOWN";
  if (row && row.status !== "SETTLED") return "PENDING";
  if (!rec) return "UNKNOWN"; // a SETTLED row whose ledger operation cannot be found: inconsistent
  const ob = rec.obligation;
  const res = (rec.result ?? {}) as { unpaid?: unknown; recordedOnly?: unknown };
  if (ob) {
    const unpaid = Number(ob.unpaid);
    const paid = Number(ob.paid);
    if (!Number.isFinite(unpaid) || !Number.isFinite(paid)) return "UNKNOWN";
    if (STILL_OWED.includes(ob.status) && unpaid > 0) return paid > 0 ? "SETTLED_PARTIAL_OPEN" : "OPEN";
    return "CLOSED_OTHER";
  }
  // không có nghĩa vụ: L là tiền mặt thường chỉ khi sổ cái nói không còn gì chưa trả và đó không phải bản ghi chỉ-ghi-nhận
  if (res.recordedOnly === true) return "UNKNOWN";
  if (res.unpaid !== undefined && Number(res.unpaid) > 0) return "UNKNOWN";
  return "SETTLED_CASH";
}

/** Đọc trạng thái thật của L (dòng tất toán + sổ cái) và giai đoạn của hợp đồng. {unknown} khi có gì không đọc được. */
export async function readLateState(db: Db, sessionId: string, contractId: string): Promise<D77Read | { none: true } | { unknown: true }> {
  const key = `PT_LATE_ARRIVAL:${sessionId}`;
  const row = await db.sessionSettlement.findUnique({ where: { idempotencyKey: key }, select: { status: true } });
  let rec: LedgerOperationRecord | null | "unreadable";
  try {
    rec = await paymentClient.lookupLedgerOperation(key);
  } catch {
    rec = "unreadable";
  }
  const lState = classifyLate(row, rec);
  if (lState === "NONE") return { none: true };
  const phase = await phaseOf(db, contractId);
  if (!phase) return { unknown: true };
  return { lState, phase };
}

export async function phaseOf(db: Db, contractId: string): Promise<ContractPhase | null> {
  const c = await db.contract.findUnique({ where: { id: contractId }, select: { status: true } });
  if (!c) return null;
  const { isContractEnded } = await import("../contract-payout.service"); // dynamic: contract-payout imports execution-guard
  return isContractEnded(c) ? "ENDED" : "ACTIVE";
}
