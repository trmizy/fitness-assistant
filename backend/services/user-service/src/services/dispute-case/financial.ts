import { paymentClient, type LedgerOperationRecord } from "../../clients/payment.client";
import type { Db } from "./collector";
import {
  caseF3Kind,
  classifyFinancialItem,
  f3KindOf,
  financialKeysFor,
  groupOf,
  worstGroup,
  GROUP_LABEL_VI,
  VERIFICATION_REQUIRED_LABEL_VI,
  type CaseFinancialGroup,
  type F3Kind,
  type FinancialGroup,
  type FinancialState,
  type LedgerLookup,
} from "./rules";

/**
 * CÁI NHÌN TÀI CHÍNH: SUY RA và CHỈ ĐỌC, không bao giờ lưu làm nguồn sự thật. Đọc session_settlements và hỏi tra cứu chỉ đọc của payment-service cho từng khoá; số tiền được trả đúng như sổ cái báo (chuỗi),
 * ở đây không tính tiền, và sổ cái không tới được là UNAVAILABLE, không bao giờ "0".
 */
export interface FinancialItem {
  key: string;
  settlementId: string;
  settlementKind: string;
  settlementStatus: string;
  state: FinancialState;
  group: FinancialGroup;
  /** Chỉ đặt cho mục F3: OUTSTANDING (một bước / khoản nợ thật) hoặc VERIFICATION_REQUIRED (bản ghi lịch sử mà một người phải xác minh). */
  f3Kind?: F3Kind;
  /** Nhãn tiếng Việt, chỉ khi trạng thái cần cách nói riêng (một bản ghi lịch sử không phải khoản nợ đang mở và cũng không được xác minh là đã trả). */
  label?: string;
  ledger:
    | { status: "UNAVAILABLE"; error: string }
    | { status: "ABSENT" }
    | {
        status: "FOUND";
        kind: string | null;
        transactionId: string | null;
        createdAt: string;
        result: Record<string, unknown>;
        obligation: LedgerOperationRecord["obligation"] | null;
      };
  /** RESOLVED_OTHER là F2 nhưng phải cho thấy VÌ SAO nó được giải quyết ở nơi khác: lần tra cứu không mang lý do nên ở đây nói thế thay vì bịa. */
  resolutionReason?: { available: false; note: string } | { available: true; note: string; resolvedAt?: string | null };
}

export interface FinancialView {
  derived: true;
  observedAt: string;
  group: CaseFinancialGroup;
  groupLabel: string;
  /** Đặt khi nhóm là F3: OUTSTANDING nếu có mục nào là một bước / khoản nợ thật, VERIFICATION_REQUIRED nếu hàng đợi chỉ chứa bản ghi lịch sử. */
  f3Kind?: F3Kind;
  items: FinancialItem[];
}

/**
 * Vì sao một nghĩa vụ là RESOLVED_OTHER. Lý do được payment-service lưu (contract_unpaid_obligations.resolved_note) nhưng tra cứu nội bộ chỉ đọc của nó chưa trả trường này, nên hiện câu trả lời là `available:false`.
 * Khi tra cứu mang `obligation.resolvedNote` thì hàm này chuyển nguyên (không bao giờ bịa, không bao giờ sửa).
 */
function resolutionReasonOf(ledger: FinancialItem["ledger"]): NonNullable<FinancialItem["resolutionReason"]> {
  const ob = ledger.status === "FOUND" ? (ledger.obligation as { resolvedNote?: unknown; resolvedAt?: unknown } | null | undefined) : null;
  if (ob && typeof ob.resolvedNote === "string" && ob.resolvedNote.trim()) {
    return { available: true, note: ob.resolvedNote, resolvedAt: typeof ob.resolvedAt === "string" ? ob.resolvedAt : null };
  }
  return { available: false, note: "Sổ cái chưa trả lý do xử lý khác qua đường tra cứu này (cần payment-service mở trường resolvedNote ở tra cứu nội bộ)" };
}

export async function buildFinancialView(db: Db, sessionId: string): Promise<FinancialView> {
  const keys = financialKeysFor(sessionId);
  const rows = await db.sessionSettlement.findMany({ where: { sessionId, idempotencyKey: { in: keys } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });

  const items = await Promise.all(
    rows.map(async (row): Promise<FinancialItem> => {
      let lookup: LedgerLookup;
      let ledger: FinancialItem["ledger"];
      try {
        const rec = await paymentClient.lookupLedgerOperation(row.idempotencyKey);
        if (!rec) {
          lookup = { status: "ABSENT" };
          ledger = { status: "ABSENT" };
        } else {
          lookup = { status: "FOUND", obligation: rec.obligation ?? null };
          ledger = {
            status: "FOUND",
            kind: rec.kind,
            transactionId: rec.transactionId,
            createdAt: rec.createdAt,
            result: rec.result,
            obligation: rec.obligation ?? null,
          };
        }
      } catch (e: any) {
        lookup = { status: "UNAVAILABLE" };
        ledger = { status: "UNAVAILABLE", error: String(e?.code ?? e?.message ?? "LEDGER_LOOKUP_FAILED").slice(0, 120) };
      }
      const state = classifyFinancialItem(row.status, lookup);
      return {
        key: row.idempotencyKey,
        settlementId: row.id,
        settlementKind: row.kind,
        settlementStatus: row.status,
        state,
        group: groupOf(state),
        ...(f3KindOf(state) ? { f3Kind: f3KindOf(state) } : {}),
        ...(state === "LEGACY_NEEDS_VERIFICATION" ? { label: VERIFICATION_REQUIRED_LABEL_VI } : {}),
        ledger,
        ...(state === "OBLIGATION_RESOLVED_OTHER" ? { resolutionReason: resolutionReasonOf(ledger) } : {}),
      };
    }),
  );

  const states = items.map((i) => i.state);
  const group = worstGroup(states);
  const f3Kind = group === "F3" ? caseF3Kind(states) : undefined;
  // An F3 queue made only of historical records is not "still owed": say what it is.
  const groupLabel = group === "F3" && f3Kind === "VERIFICATION_REQUIRED" ? VERIFICATION_REQUIRED_LABEL_VI : GROUP_LABEL_VI[group];
  return { derived: true, observedAt: new Date().toISOString(), group, groupLabel, ...(f3Kind ? { f3Kind } : {}), items };
}

/** What a party gets: the group label only (no keys, no amounts, no split). */
export function partyFinancialView(view: FinancialView): { group: CaseFinancialGroup; groupLabel: string } {
  return { group: view.group, groupLabel: view.groupLabel };
}

/**
 * Có BẤT KỲ dấu vết nào của khoản đền đến muộn của buổi này không: một dòng tất toán ở trạng thái bất kỳ, hoặc một thao tác sổ cái dưới PT_LATE_ARRIVAL:<sessionId>? Sổ cái không đọc được mà không có dòng nào để dựa vào
 * KHÔNG phải "không": bên gọi từ chối.
 */
export async function hasLateArrivalStep(db: Db, sessionId: string): Promise<{ exists: boolean } | { unknown: true }> {
  const key = `PT_LATE_ARRIVAL:${sessionId}`;
  const row = await db.sessionSettlement.findUnique({ where: { idempotencyKey: key }, select: { id: true } });
  if (row) return { exists: true };
  try {
    const rec = await paymentClient.lookupLedgerOperation(key);
    return { exists: rec !== null };
  } catch {
    return { unknown: true };
  }
}
