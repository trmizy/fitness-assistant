/**
 * Các quy tắc THUẦN của hồ sơ tranh chấp (không DB, không mạng). docs/DISPUTE_CASE_DESIGN_V2_1.md. Mọi thứ quyết định điều gì đó nằm ở đây để một unit test cố định được; service chỉ nối nó với các dòng dữ liệu.
 */

// ── Finding -> outcome (§1.4.1 item 8: derived by a rule, never typed by a person) ────────────────────────────────

export type FindingKind =
  | "VERIFIED_DELIVERED"
  | "VERIFIED_CLIENT_ABSENT"
  | "VERIFIED_PT_ABSENT"
  | "VERIFIED_NOT_DELIVERED_NO_FAULT"
  | "INSUFFICIENT_EVIDENCE"
  | "NOT_A_DISPUTE";
export type Outcome = "COMPLETED" | "CANCELLED" | "PT_NO_SHOW_CONFIRMED";

/**
 * Ánh xạ DUY NHẤT từ một phát hiện sang kết quả phán quyết. `null` = phát hiện KHÔNG sinh đề xuất:
 *  - INSUFFICIENT_EVIDENCE: hồ sơ sang POLICY_PENDING và không gì được tự quyết;
 *  - NOT_A_DISPUTE: DESIGN_REQUIRED (không kết quả nào trong ba loại khớp; chủ sản phẩm chưa quyết điều gì xảy ra với buổi như vậy).
 */
export function outcomeForFinding(finding: FindingKind): Outcome | null {
  switch (finding) {
    case "VERIFIED_DELIVERED":
    case "VERIFIED_CLIENT_ABSENT":
      return "COMPLETED";
    case "VERIFIED_PT_ABSENT":
      return "PT_NO_SHOW_CONFIRMED";
    case "VERIFIED_NOT_DELIVERED_NO_FAULT":
      return "CANCELLED";
    default:
      return null;
  }
}

// ── Case status machine (§1.2.1) ──────────────────────────────────────────────────────────────────────────────────

export type CaseStatus =
  | "INTAKE"
  | "COLLECTING"
  | "AWAITING_PARTIES"
  | "ASSESSING"
  | "TECH_RECONCILIATION"
  | "FINDING_RECORDED"
  | "POLICY_PENDING"
  | "PROPOSED"
  | "AWAITING_APPROVAL"
  | "DECISION_APPROVED"
  | "REJECTED_INTAKE"
  /** A5: a real end (closeReason + audit). Never releases money, never changes the session, never reopens. */
  | "CLOSED";

/** A5: closeReason values of a CLOSED case. */
export const CLOSE_REASONS = ["ORPHAN_SESSION_LEFT_DISPUTE", "NOT_A_DISPUTE", "EXECUTED", "APPEAL_CONCLUDED"] as const;
export const TERMINAL_STATUSES: readonly CaseStatus[] = ["DECISION_APPROVED", "REJECTED_INTAKE", "CLOSED"];
export const isTerminal = (s: CaseStatus) => TERMINAL_STATUSES.includes(s);

/** Every transition the code can ever perform. Anything else is refused. */
export const TRANSITIONS: Readonly<Record<CaseStatus, readonly CaseStatus[]>> = {
  INTAKE: ["COLLECTING", "REJECTED_INTAKE"],
  COLLECTING: ["AWAITING_PARTIES", "ASSESSING", "TECH_RECONCILIATION"],
  AWAITING_PARTIES: ["COLLECTING", "ASSESSING"],
  ASSESSING: ["COLLECTING", "AWAITING_PARTIES", "TECH_RECONCILIATION", "FINDING_RECORDED"],
  TECH_RECONCILIATION: ["COLLECTING", "ASSESSING"],
  FINDING_RECORDED: ["PROPOSED", "POLICY_PENDING", "TECH_RECONCILIATION"],
  POLICY_PENDING: ["COLLECTING", "ASSESSING"],
  PROPOSED: ["AWAITING_APPROVAL"],
  AWAITING_APPROVAL: ["DECISION_APPROVED", "ASSESSING"],
  DECISION_APPROVED: [],
  REJECTED_INTAKE: [],
  CLOSED: [],
};

export function canTransition(from: CaseStatus, to: CaseStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

/**
 * Các đích mà endpoint `transition` chung chấp nhận. Các đích khác chỉ tới được bằng hành động tạo ra nó: FINDING_RECORDED / POLICY_PENDING bằng ghi một phát hiện, PROPOSED / AWAITING_APPROVAL bằng một đề xuất,
 * DECISION_APPROVED và việc quay từ AWAITING_APPROVAL về ASSESSING bằng một lần duyệt hoặc từ chối bốn mắt.
 */
export const MANUAL_TARGETS: readonly CaseStatus[] = ["COLLECTING", "AWAITING_PARTIES", "ASSESSING", "TECH_RECONCILIATION", "REJECTED_INTAKE"];
export const MANUAL_FROM_BLOCKED: readonly CaseStatus[] = ["PROPOSED", "AWAITING_APPROVAL"];

export function canTransitionManually(from: CaseStatus, to: CaseStatus): boolean {
  return MANUAL_TARGETS.includes(to) && !MANUAL_FROM_BLOCKED.includes(from) && canTransition(from, to);
}

/** Các trạng thái mà một bên (client / PT) được thêm lời khai hoặc bản ghi bằng chứng (cửa sổ thu thập). */
/** cửa sổ kháng cáo (yêu cầu xét lại), từ thông báo KẾT LUẬN đã ghi cho bên đó */
export const APPEAL_WINDOW_DAYS = 14;
export const PARTY_SUBMIT_STATUSES: readonly CaseStatus[] = ["COLLECTING", "AWAITING_PARTIES", "ASSESSING", "POLICY_PENDING"];
/** States in which the investigator may record claims / issues / shares. */
export const INVESTIGATION_STATUSES: readonly CaseStatus[] = ["COLLECTING", "AWAITING_PARTIES", "ASSESSING", "TECH_RECONCILIATION", "POLICY_PENDING"];

// ── Case type from the session (§intake) ──────────────────────────────────────────────────────────────────────────

export type CaseType = "PT_DELIVERY" | "PT_CLIENT_NO_SHOW_CLAIM" | "PT_NO_SHOW_CLAIM" | "LEGACY_UNCLASSIFIED";
/** The types an investigator may classify a LEGACY_UNCLASSIFIED case into. */
export const CLASSIFIABLE_TYPES: readonly CaseType[] = ["PT_DELIVERY", "PT_CLIENT_NO_SHOW_CLAIM", "PT_NO_SHOW_CLAIM"];

/**
 * PT_NO_SHOW_REPORTED -> PT_NO_SHOW_CLAIM. DISPUTED theo Session.disputeType. Buổi DISPUTED KHÔNG có disputeType (dòng từ trước khi có cột) không suy ra được loại: nó thành LEGACY_UNCLASSIFIED TẠM THỜI (không bao giờ đoán một loại thật);
 * điều tra viên phân loại sau và tới đó chưa có phát hiện / đề xuất nào. Trạng thái buổi khác trả null (tiếp nhận từ chối).
 */
export function deriveCaseType(sessionStatus: string, disputeType: string | null | undefined): CaseType | null {
  if (sessionStatus === "PT_NO_SHOW_REPORTED") return "PT_NO_SHOW_CLAIM";
  if (sessionStatus !== "DISPUTED") return null;
  switch (disputeType) {
    case "DELIVERY_DISPUTE":
      return "PT_DELIVERY";
    case "PT_NO_SHOW_CLAIM":
      return "PT_NO_SHOW_CLAIM";
    case "CLIENT_NO_SHOW_CLAIM":
      return "PT_CLIENT_NO_SHOW_CLAIM";
    case null:
    case undefined:
      return "LEGACY_UNCLASSIFIED";
    default:
      return null;
  }
}

// ── Financial view (§1.2.3), derived and read-only ────────────────────────────────────────────────────────────────

export type FinancialState =
  | "LEDGER_POSTED_FULL"
  | "OBLIGATION_PAID_VERIFIED"
  /** Nghĩa vụ đã được trả cho client bằng một bút toán sổ cái thật trong chính tất toán của buổi (PAID_VIA_LEDGER). Nhóm F1. KHÔNG phải chuyển khoản ngân hàng. */
  | "OBLIGATION_PAID_VIA_LEDGER"
  | "NO_MONEY_EFFECT"
  | "OBLIGATION_WAIVED"
  | "OBLIGATION_RESOLVED_OTHER"
  | "LEDGER_PENDING"
  | "LEDGER_POSTED_PARTIAL"
  | "OBLIGATION_IN_PAYMENT"
  | "NEEDS_RECONCILIATION"
  /** A historical obligation status (RESOLVED / PAID_EXTERNALLY / an unknown one): neither an open debt nor verified as paid. */
  | "LEGACY_NEEDS_VERIFICATION"
  | "UNAVAILABLE";
export type FinancialGroup = "F1" | "F2" | "F3" | "UNAVAILABLE";
/** NO_RECORDED_SETTLEMENT = buổi không có dòng tất toán nào cho bốn bước tiền. KHÔNG BAO GIỜ là NO_MONEY_EFFECT (cần một quyết định không có bước tiền). */
export type CaseFinancialGroup = FinancialGroup | "NO_RECORDED_SETTLEMENT";
/** Trong hàng đợi F3: khoản nợ / bước đang chạy thật (OUTSTANDING) so với bản ghi lịch sử chỉ cần một người xác minh (VERIFICATION_REQUIRED). */
export type F3Kind = "OUTSTANDING" | "VERIFICATION_REQUIRED";

const F1: readonly FinancialState[] = ["LEDGER_POSTED_FULL", "OBLIGATION_PAID_VERIFIED", "OBLIGATION_PAID_VIA_LEDGER"];

/** Cách diễn đạt cho người dùng với các trạng thái cần cách nói riêng ngoài mã. PAID_VIA_LEDGER là "đã trả vào ví Gymini", không bao giờ nói ngân hàng đã chuyển. */
export const FINANCIAL_STATE_LABEL_VI: Partial<Record<FinancialState, string>> = {
  OBLIGATION_PAID_VIA_LEDGER: "Đã trả vào ví Gymini",
};
const F2: readonly FinancialState[] = ["NO_MONEY_EFFECT", "OBLIGATION_WAIVED", "OBLIGATION_RESOLVED_OTHER"];
const F3: readonly FinancialState[] = ["LEDGER_PENDING", "LEDGER_POSTED_PARTIAL", "OBLIGATION_IN_PAYMENT", "NEEDS_RECONCILIATION", "LEGACY_NEEDS_VERIFICATION"];

/** Only meaningful for an F3 state; undefined otherwise. */
export function f3KindOf(state: FinancialState): F3Kind | undefined {
  if (groupOf(state) !== "F3") return undefined;
  return state === "LEGACY_NEEDS_VERIFICATION" ? "VERIFICATION_REQUIRED" : "OUTSTANDING";
}

export function groupOf(state: FinancialState): FinancialGroup {
  if (F1.includes(state)) return "F1";
  if (F2.includes(state)) return "F2";
  if (F3.includes(state)) return "F3";
  return "UNAVAILABLE";
}

/** Điều tra cứu sổ cái của payment-service nói về một khoá. `obligation.status` là trạng thái sống của nghĩa vụ chưa trả, nếu có. */
export type LedgerLookup =
  | { status: "UNAVAILABLE" }
  | { status: "ABSENT" }
  | { status: "FOUND"; obligation?: { status: string } | null };

/**
 * Một bước tiền (một dòng session_settlements + điều sổ cái biết về khoá của nó) -> một FinancialState. Dòng tất toán một mình quyết định mọi trạng thái mà bước chưa xong; chỉ dòng SETTLED mới cần sổ cái (để xem nghĩa vụ).
 * Trạng thái nghĩa vụ mà bảng này không biết (RESOLVED / PAID_EXTERNALLY lịch sử, hoặc cái mới) là LEGACY_NEEDS_VERIFICATION: nó ở lại hàng đợi F3 là VERIFICATION_REQUIRED (không phải khoản nợ đang mở, cũng không được xác minh là đã trả) và view không bao giờ gọi nó là đã trả.
 */
export function classifyFinancialItem(settlementStatus: string, ledger: LedgerLookup): FinancialState {
  switch (settlementStatus) {
    case "PENDING":
    case "PROCESSING":
    case "FAILED":
      return "LEDGER_PENDING";
    case "NEEDS_HUMAN":
    case "CONFLICT":
    case "UNCONFIRMED":
      return "NEEDS_RECONCILIATION";
    case "SETTLED":
      break;
    default:
      return "NEEDS_RECONCILIATION";
  }
  if (ledger.status === "UNAVAILABLE") return "UNAVAILABLE";
  if (ledger.status === "ABSENT") return "NEEDS_RECONCILIATION"; // settled here, yet the ledger has no record of the key
  const ob = ledger.obligation;
  if (!ob) return "LEDGER_POSTED_FULL";
  switch (ob.status) {
    case "OPEN":
    case "UNDER_REVIEW":
      return "LEDGER_POSTED_PARTIAL";
    case "APPROVED_FOR_PAYMENT":
    case "AWAITING_EVIDENCE":
      return "OBLIGATION_IN_PAYMENT";
    case "PAID_VERIFIED":
      return "OBLIGATION_PAID_VERIFIED";
    case "PAID_VIA_LEDGER":
      return "OBLIGATION_PAID_VIA_LEDGER";
    case "WAIVED":
      return "OBLIGATION_WAIVED";
    case "RESOLVED_OTHER":
      return "OBLIGATION_RESOLVED_OTHER";
    default:
      return "LEGACY_NEEDS_VERIFICATION";
  }
}

/**
 * Nhóm của hồ sơ = nhóm TỆ NHẤT trong MỌI mục. F3 (còn nợ / cần đối soát) cao hơn mọi thứ, kể cả UNAVAILABLE: F3 đã là mức tệ nhất mà một mục đã biết có thể đạt. UNAVAILABLE (sổ cái không đọc được, không bao giờ "0") cao hơn F2 và F1, vì một mục không đọc được
 * có thể là bất cứ gì. Không có mục nào -> NO_RECORDED_SETTLEMENT (buổi không có tất toán nào), không bao giờ là một nhóm và không bao giờ NO_MONEY_EFFECT.
 */
export function worstGroup(states: readonly FinancialState[]): CaseFinancialGroup {
  if (states.length === 0) return "NO_RECORDED_SETTLEMENT";
  const groups = states.map(groupOf);
  if (groups.includes("F3")) return "F3";
  if (groups.includes("UNAVAILABLE")) return "UNAVAILABLE";
  if (groups.includes("F2")) return "F2";
  return "F1";
}

/** The only money fact a party sees: a label. */
export const GROUP_LABEL_VI: Readonly<Record<CaseFinancialGroup, string>> = {
  F1: "Đã ghi sổ đủ",
  F2: "Đã giải quyết, không chi trả",
  F3: "Còn phải thanh toán hoặc đối soát",
  UNAVAILABLE: "Chưa xác định được (không đọc được sổ cái)",
  NO_RECORDED_SETTLEMENT: "Chưa có bước quyết toán được ghi nhận",
};

/** Label of an item / of an F3 queue that holds ONLY historical records to verify. */
export const VERIFICATION_REQUIRED_LABEL_VI = "Cần xác minh — không phải nợ đang mở, cũng chưa xác minh đã trả";

/** F3 cấp hồ sơ: OUTSTANDING khi có mục nào là bước / khoản nợ thật, VERIFICATION_REQUIRED khi hàng đợi F3 chỉ chứa bản ghi lịch sử. */
export function caseF3Kind(states: readonly FinancialState[]): F3Kind | undefined {
  const kinds = states.map(f3KindOf).filter((k): k is F3Kind => !!k);
  if (kinds.length === 0) return undefined;
  return kinds.includes("OUTSTANDING") ? "OUTSTANDING" : "VERIFICATION_REQUIRED";
}

// ── Four eyes (§1.5.2) ────────────────────────────────────────────────────────────────────────────────────────────

export interface ApproverCheckInput {
  approverId: string;
  approverRole: string;
  proposerId: string;
  investigatorId: string | null;
  clientUserId: string;
  ptUserId: string;
  conflictOfInterestDeclaredNone: boolean;
}

export type ApproverVerdict = { ok: true } | { ok: false; status: 403; code: "ADMIN_ONLY" | "SELF_APPROVAL_FORBIDDEN" | "CONFLICT_OF_INTEREST"; message: string };

export function checkApprover(i: ApproverCheckInput): ApproverVerdict {
  if (i.approverRole !== "ADMIN") return { ok: false, status: 403, code: "ADMIN_ONLY", message: "Chỉ quản trị viên được duyệt đề xuất" };
  if (i.approverId === i.proposerId) {
    return { ok: false, status: 403, code: "SELF_APPROVAL_FORBIDDEN", message: "Người đề xuất không được tự duyệt đề xuất của mình" };
  }
  if (i.investigatorId && i.approverId === i.investigatorId) {
    return { ok: false, status: 403, code: "SELF_APPROVAL_FORBIDDEN", message: "Điều tra viên của hồ sơ không được duyệt đề xuất của chính hồ sơ đó" };
  }
  if (i.approverId === i.clientUserId || i.approverId === i.ptUserId) {
    return { ok: false, status: 403, code: "CONFLICT_OF_INTEREST", message: "Người duyệt là một bên của vụ việc nên không được duyệt" };
  }
  if (i.conflictOfInterestDeclaredNone !== true) {
    return { ok: false, status: 403, code: "CONFLICT_OF_INTEREST", message: "Người duyệt phải khai báo không có xung đột lợi ích" };
  }
  return { ok: true };
}

// ── Evidence snapshot & change guard (§1.6.4) ─────────────────────────────────────────────────────────────────────

export interface SnapshotEntry {
  id: string;
  hash: string;
  version: number;
}

export interface ChangeCheckInput {
  snapshot: readonly SnapshotEntry[];
  /** every evidence row and statement of the case now, with the moment each was written */
  current: ReadonlyArray<{ id: string; hash: string; createdAt: Date }>;
  /** (source, subject) slots whose live source no longer hashes to the latest stored row and that nobody has re-collected yet */
  staleLive: readonly string[];
  /**
   * Các slot (nguồn, chủ đề) mà nguồn SỐNG không đọc được lúc này dù đầu đã lưu có dữ liệu thật. Đó không phải "không đổi" cũng không phải "đã đổi": là không biết, nên việc duyệt/thực thi bị từ chối (fail-closed) kèm mã có thể thử lại
   * và không gì cần xác nhận; nó hết khi nguồn trả lời lại.
   */
  unreadableLive?: readonly string[];
}

export interface ChangeCheckResult {
  changed: boolean;
  /** rows written after the snapshot */
  newIds: string[];
  /** hash differs for an id that was in the snapshot (a stored row cannot change; reported defensively) */
  mutatedIds: string[];
  /** latest write time among the new rows (null if none) */
  lastChangeAt: Date | null;
  staleLive: string[];
  /** see ChangeCheckInput.unreadableLive; NOT part of `changed` */
  unreadableLive: string[];
}

export function diffAgainstSnapshot(i: ChangeCheckInput): ChangeCheckResult {
  const snap = new Map(i.snapshot.map((s) => [s.id, s.hash]));
  const newRows = i.current.filter((r) => !snap.has(r.id));
  const mutatedIds = i.current.filter((r) => snap.has(r.id) && snap.get(r.id) !== r.hash).map((r) => r.id);
  const lastChangeAt = newRows.length ? new Date(Math.max(...newRows.map((r) => r.createdAt.getTime()))) : null;
  return {
    changed: newRows.length > 0 || mutatedIds.length > 0 || i.staleLive.length > 0,
    newIds: newRows.map((r) => r.id),
    mutatedIds,
    lastChangeAt,
    staleLive: [...i.staleLive],
    unreadableLive: [...(i.unreadableLive ?? [])],
  };
}

/**
 * Một thay đổi đã ghi có được xác nhận chưa? Cần cờ của người duyệt VÀ một event ACK của điều tra viên ghi tại / sau lần đổi cuối. Một thay đổi nguồn sống chưa được lưu (staleLive) không bao giờ xác nhận được:
 * phải thu thập lại trước để có thời điểm ghi.
 */
export function changeAcknowledged(
  r: ChangeCheckResult,
  approverAcknowledged: boolean,
  ackEventTimes: readonly Date[],
): boolean {
  if (!r.changed) return true;
  if (!approverAcknowledged) return false;
  if (r.staleLive.length > 0) return false;
  if (!r.lastChangeAt) return false; // a change with no write time cannot be shown to precede an ACK
  const last = r.lastChangeAt.getTime();
  return ackEventTimes.some((t) => t.getTime() >= last);
}

// ── Party redaction (§1.5.4) ──────────────────────────────────────────────────────────────────────────────────────

export type PartyRole = "CLIENT" | "PT";

/** The party role of a user in a case, or null when the user is neither the client nor the PT of it. */
export function partyRoleOf(userId: string, c: { clientUserId: string; ptUserId: string }): PartyRole | null {
  if (userId === c.clientUserId) return "CLIENT";
  if (userId === c.ptUserId) return "PT";
  return null;
}

export interface EvidenceVisibilityRow {
  id: string;
  sensitivity: string;
  submittedBy: string | null;
  submittedRole: string | null;
  /** absent on a row written before the column existed */
  verificationStatus?: string | null;
}

const PARTY_ROLES = ["CLIENT", "PT"] as const;
/** Điều admin đọc bên cạnh một dòng bằng chứng về việc hệ thống giữ nó bằng cách nào (không bao giờ nói "đã quan sát" cho thứ server không chứng kiến). */
export const PROVENANCE_LABEL_VI: Readonly<Record<string, string>> = {
  SERVER_OBSERVED: "Máy chủ chứng kiến / đọc trực tiếp từ hệ thống",
  SELF_REPORTED_SERVER_RECORDED: "Người dùng tự quét/khai, máy chủ chỉ ghi lại — check-in gym không chứng minh buổi dạy PT đã diễn ra",
  STAFF_ATTESTED_SERVER_RECORDED: "Nhân viên phòng tập check-in hộ và tự xác nhận danh tính — check-in gym không chứng minh buổi dạy PT đã diễn ra",
  USER_REPORTED_STORED: "Bên liên quan tự khai, máy chủ lưu lại",
  DERIVED: "Dữ liệu dẫn xuất (không phải nguồn độc lập)",
  EXTERNAL_DOCUMENT: "Tài liệu ngoài hệ thống do bên liên quan nộp",
  TECH_GAP: "Không đọc được nguồn (không phải bằng chứng vắng mặt)",
  NOT_APPLICABLE: "Không áp dụng",
  ADMIN_RECEIVED_ON_BEHALF: "Quản trị viên nhận hộ",
  LEGACY_FIELD: "Trường cũ của buổi tập",
};
export const provenanceLabelVi = (p: string): string => PROVENANCE_LABEL_VI[p] ?? p;

/** Dòng là một FILE bằng chứng mà evidence-storage đã ghi và băm (cột SERVER_VERIFIED VÀ dấu storedFile mà service ghi). */
export function isServerStoredFile(row: { verificationStatus?: string | null; payload?: unknown }): boolean {
  const f = (row.payload as { storedFile?: { serverVerified?: unknown; scope?: unknown; sha256?: unknown } } | null | undefined)?.storedFile;
  return row.verificationStatus === "SERVER_VERIFIED" && !!f && f.serverVerified === true && f.scope === "FILE_BYTES_ONLY" && typeof f.sha256 === "string";
}
export const isPartySubmitted = (row: { submittedRole: string | null }) => !!row.submittedRole && (PARTY_ROLES as readonly string[]).includes(row.submittedRole);

/**
 * Trạng thái xác minh mà một dòng thật sự có: bất cứ thứ gì Client/PT nộp là CLIENT_CLAIMED_UNVERIFIED kể cả khi cột (mặc định trên dòng cũ) nói khác; hash họ khai là lời khẳng định của chính họ, không file nào tới server.
 */
export function effectiveVerificationStatus(row: { submittedRole: string | null; verificationStatus?: string | null; payload?: unknown }): string {
  // File do SERVER lưu và băm là SERVER_VERIFIED, chỉ cho các BYTE của FILE (payload.storedFile.scope), không bao giờ cho điều bên đó nói về nó.
  if (isPartySubmitted(row)) return isServerStoredFile(row) ? "SERVER_VERIFIED" : "CLIENT_CLAIMED_UNVERIFIED";
  return row.verificationStatus ?? "NOT_APPLICABLE";
}

/**
 * Điều tra viên có được giao dòng bằng chứng này cho bên kia không. KHÔNG BAO GIỜ khi do Client/PT nộp, khi chưa được server xác minh (CLIENT_CLAIMED_UNVERIFIED), hoặc khi độ nhạy không phải NORMAL.
 * Trả lý do từ chối, hoặc null khi được chia sẻ.
 */
export function shareRefusalReason(row: EvidenceVisibilityRow): "PARTY_SUBMITTED" | "UNVERIFIED" | "NOT_NORMAL_SENSITIVITY" | null {
  if (isPartySubmitted(row)) return "PARTY_SUBMITTED";
  const v = effectiveVerificationStatus(row);
  if (v !== "SERVER_VERIFIED" && v !== "NOT_APPLICABLE") return "UNVERIFIED";
  if (row.sensitivity !== "NORMAL") return "NOT_NORMAL_SENSITIVITY";
  return null;
}
export interface StatementVisibilityRow {
  id: string;
  authorUserId: string;
  partyRole: string;
}
export interface ShareRow {
  evidenceId: string | null;
  statementId: string | null;
  sharedWithRole: string;
}

/**
 * Điều một bên được đọc về một dòng bằng chứng:
 *  - bài nộp của CHÍNH họ, và chỉ chúng: dòng do Client/PT nộp không bao giờ hiển thị cho bên kia (không payload, không metadata, không hash) và một dòng chia sẻ trỏ tới nó, từ lúc nào cũng vậy, không đổi gì;
 *  - bằng chứng do hệ thống thu thập được đánh dấu NORMAL;
 *  - dòng khác chỉ khi chia sẻ được (shareRefusalReason null) VÀ đã được chia sẻ với vai trò của người xem.
 * Không bao giờ bằng chứng hệ thống SENSITIVE / RESTRICTED (phần chia tài chính, tất toán, audit trail).
 */
export function evidenceVisibleToParty(row: EvidenceVisibilityRow, viewer: { userId: string; role: PartyRole }, shares: readonly ShareRow[]): boolean {
  if (isPartySubmitted(row)) return row.submittedBy === viewer.userId || row.submittedRole === viewer.role;
  if (row.submittedBy === viewer.userId) return true;
  if (shareRefusalReason(row) !== null) return false;
  if (row.submittedBy === null && row.submittedRole === null) return true; // system-collected, NORMAL, not unverified
  return shares.some((s) => s.evidenceId === row.id && s.sharedWithRole === viewer.role);
}

export function statementVisibleToParty(row: StatementVisibilityRow, viewer: { userId: string; role: PartyRole }, shares: readonly ShareRow[]): boolean {
  if (row.authorUserId === viewer.userId) return true;
  if (row.partyRole === viewer.role) return true;
  return shares.some((s) => s.statementId === row.id && s.sharedWithRole === viewer.role);
}

// ── Misc ──────────────────────────────────────────────────────────────────────────────────────────────────────────

/** B-1 (§1.3.3): the reason every proposal of a session that has (had) a PT_LATE_ARRIVAL step carries for its execution step. */
export const D77_BLOCK_REASON = "D77_COMBINATION_UNRESOLVED";
/** @deprecated Hằng số giai đoạn 1. Không câu trả lời đọc hay ghi nào còn dùng nó; trục thực thi thật (execStatus / lịch sử) được trả thay. Giữ lại chỉ để import cũ còn biên dịch được. */
export const EXECUTION_BLOCKED_SLICE1 = "BLOCKED: SLICE_2_NOT_ENABLED";
/** Cross-service evidence sources that Slice 1 does not read. */
export const SOURCE_NOT_INTEGRATED = "SOURCE_NOT_INTEGRATED — DESIGN_REQUIRED (Slice 2)";

export const CLAIM_MOVES = ["MONEY", "QUOTA", "PT_AT_FAULT"] as const;

/** The four idempotency keys of the session-level money steps the financial view reads (§1.2.3). */
export function financialKeysFor(sessionId: string): string[] {
  return [`PT_NO_SHOW:${sessionId}`, `SESSION_RELEASE:${sessionId}`, `PT_LATE_ARRIVAL:${sessionId}`, `UNRESOLVED_SESSION:${sessionId}`];
}
