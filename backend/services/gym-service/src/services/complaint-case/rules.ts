/**
 * HỒ SƠ KHIẾU NẠI GYM (Slice 3) — các quy tắc THUẦN (không database, không mạng). docs/DISPUTE_CASE_DESIGN_V2_1.md
 * §1.2, §1.3.4, §1.4, §1.5.
 * Mọi thứ quyết định điều gì đều nằm ở đây để unit test ghim được; service chỉ nối nó với các dòng dữ liệu.
 */

// ── Phân loại, kết luận (finding) và cách DUY NHẤT ánh xạ ra kết quả (§1.4.1 mục 8: suy ra bằng quy tắc, không bao giờ
// do người gõ) ──

export type CaseClass = 'MEM_TXN' | 'MEM_CLOSED' | 'MEM_VIOLATION' | 'MEM_ACCESS' | 'GYM_GENERAL';
export const CASE_CLASSES: readonly CaseClass[] = ['MEM_TXN', 'MEM_CLOSED', 'MEM_VIOLATION', 'MEM_ACCESS', 'GYM_GENERAL'];
export type FindingKind = 'ESTABLISHED' | 'NOT_ESTABLISHED';
export type Outcome =
  | 'REFUND_TRANSACTION_ERROR'
  | 'REFUND_GYM_CLOSED'
  | 'REFUND_GYM_VIOLATION'
  | 'RESOLVE_UPHELD'
  | 'RESOLVE_INSUFFICIENT_EVIDENCE'
  | 'REFUND_APPEAL_SUPPLEMENT';
export type RefundReason = 'TRANSACTION_ERROR' | 'GYM_CLOSED' | 'GYM_VIOLATION_SUSPENDED';

/** Chỉ ba loại này có lối ra bằng tiền (design §1.3.4). MEM_ACCESS và mọi loại GYM_* đều không có. */
export const MONEY_CLASSES: readonly CaseClass[] = ['MEM_TXN', 'MEM_CLOSED', 'MEM_VIOLATION'];
export const hasMoneyExit = (c: CaseClass) => MONEY_CLASSES.includes(c);

export function outcomeFor(caseClass: CaseClass, finding: FindingKind): Outcome {
  if (finding === 'NOT_ESTABLISHED') return 'RESOLVE_INSUFFICIENT_EVIDENCE'; // "chưa đủ căn cứ": RESOLVED, never a refund
  switch (caseClass) {
    case 'MEM_TXN':
      return 'REFUND_TRANSACTION_ERROR';
    case 'MEM_CLOSED':
      return 'REFUND_GYM_CLOSED';
    case 'MEM_VIOLATION':
      return 'REFUND_GYM_VIOLATION';
    default:
      return 'RESOLVE_UPHELD'; // MEM_ACCESS / GYM_GENERAL: established, but no money exit
  }
}

export const isRefundOutcome = (o: Outcome) => o === 'REFUND_TRANSACTION_ERROR' || o === 'REFUND_GYM_CLOSED' || o === 'REFUND_GYM_VIOLATION';

// ── Q5 (chủ dự án duyệt 14/11/2026): kháng nghị của case mà khoản hoàn ĐÃ được thực thi ──
// Membership đã CANCELLED và tiền đã được giải phóng, nên các kết quả hoàn tiền thông thường không chạy lại được (sẽ bị
// từ chối: MEMBERSHIP_NOT_REFUNDABLE) và case từng bị kẹt. Nay người xét kháng nghị độc lập kết thúc nó bằng đúng một
// trong ba kết quả; mỗi kết quả ánh xạ sang một outcome và case sau đó ĐÓNG (không bao giờ kẹt):
//   UPHOLD           finding ESTABLISHED, không còn gì phải trả thêm      -> RESOLVE_UPHELD                 (khoản hoàn trước đó giữ nguyên; không có tiền)
//   OVERTURN_MEMBER  finding ESTABLISHED, hội viên được thêm              -> REFUND_APPEAL_SUPPLEMENT       (CHỈ phần chênh lệch, làm tròn XUỐNG 1.000, không quá phần còn hoàn được)
//   OVERTURN_GYM     finding NOT_ESTABLISHED (khoản hoàn không có cơ sở)  -> RESOLVE_INSUFFICIENT_EVIDENCE  (ghi quyết định + một bản ghi xử lý thủ công; ví hội viên KHÔNG BAO GIỜ bị trừ)
export type AppealResult = 'UPHOLD' | 'OVERTURN_MEMBER' | 'OVERTURN_GYM';
export const APPEAL_RESULTS: readonly AppealResult[] = ['UPHOLD', 'OVERTURN_MEMBER', 'OVERTURN_GYM'];
export const isSupplementOutcome = (o: Outcome) => o === 'REFUND_APPEAL_SUPPLEMENT';
/** Các outcome có trục tiền suy ra từ câu trả lời của payment-service (hoàn tiền hoặc hoàn bù). */
export const hasPaymentStep = (o: Outcome) => isRefundOutcome(o) || isSupplementOutcome(o);

/** Outcome của kháng nghị sau-hoàn-tiền, hoặc lời từ chối có mã khi kết quả người xét chọn mâu thuẫn với finding. */
export function appealOutcomeAfterRefund(finding: FindingKind, result?: AppealResult): { ok: true; outcome: Outcome; result: AppealResult } | { ok: false; code: string; message: string } {
  if (finding === 'NOT_ESTABLISHED') {
    if (result === undefined || result === 'OVERTURN_GYM') return { ok: true, outcome: 'RESOLVE_INSUFFICIENT_EVIDENCE', result: 'OVERTURN_GYM' };
    return { ok: false, code: 'APPEAL_RESULT_MISMATCH', message: 'Kết luận "chưa đủ căn cứ" chỉ đi cùng kết quả kháng nghị có lợi cho phòng tập' };
  }
  if (result === undefined || result === 'UPHOLD') return { ok: true, outcome: 'RESOLVE_UPHELD', result: 'UPHOLD' };
  if (result === 'OVERTURN_MEMBER') return { ok: true, outcome: 'REFUND_APPEAL_SUPPLEMENT', result: 'OVERTURN_MEMBER' };
  return { ok: false, code: 'APPEAL_RESULT_MISMATCH', message: 'Kết quả có lợi cho phòng tập cần kết luận "chưa đủ căn cứ"' };
}
/** Kiểm lại lúc thực thi: outcome đã lưu có phải là thứ finding cho phép với kháng nghị sau-hoàn-tiền không? */
export function appealOutcomeAllowed(finding: FindingKind, outcome: Outcome): boolean {
  return finding === 'NOT_ESTABLISHED' ? outcome === 'RESOLVE_INSUFFICIENT_EVIDENCE' : outcome === 'RESOLVE_UPHELD' || outcome === 'REFUND_APPEAL_SUPPLEMENT';
}
/**
 * Hoàn bù: CHỈ phần còn hoàn được (giá đã trả trừ mọi khoản đã hoàn), làm tròn XUỐNG 1.000 VND như mọi khoản hoàn theo
 * tỷ lệ (proratedRefundAmount, be8ba560), không bao giờ vượt phần còn lại và không âm. Hàm thuần.
 * Ví dụ: giá 700.000 đã hoàn 699.000 -> 1.000; giá 700.000 đã hoàn 700.000 -> 0; giá 299.999,84 đã hoàn 299.000 -> 0
 * (0,84 + 999 < mức sàn 1.000).
 */
export function supplementaryRefundAmount(pricePaid: number, alreadyRefunded: number): number {
  const remaining = Math.round((pricePaid - alreadyRefunded) * 100) / 100;
  if (!(remaining > 0)) return 0;
  return Math.min(remaining, Math.floor(remaining / 1000) * 1000);
}

/** Lý do của refundByAdmin ứng với một outcome hoàn tiền (membership.service ADMIN_REFUND_REASONS). */
export function refundReasonFor(o: Outcome): RefundReason | null {
  switch (o) {
    case 'REFUND_TRANSACTION_ERROR':
      return 'TRANSACTION_ERROR';
    case 'REFUND_GYM_CLOSED':
      return 'GYM_CLOSED';
    case 'REFUND_GYM_VIOLATION':
      return 'GYM_VIOLATION_SUSPENDED';
    default:
      return null;
  }
}

/** Nhãn tiếng Việt dễ hiểu của một outcome cho màn admin (enum nội bộ không bao giờ tới người dùng thường). */
export function outcomeLabelVi(o: Outcome): string {
  switch (o) {
    case 'REFUND_TRANSACTION_ERROR':
      return 'Hoàn tiền gói: giao dịch bị lỗi';
    case 'REFUND_GYM_CLOSED':
      return 'Hoàn tiền gói: phòng tập đã đóng cửa';
    case 'REFUND_GYM_VIOLATION':
      return 'Hoàn tiền gói: phòng tập vi phạm';
    case 'RESOLVE_UPHELD':
      return 'Ghi nhận khiếu nại là đúng, không phát sinh tiền';
    case 'REFUND_APPEAL_SUPPLEMENT':
      return 'Kháng nghị được chấp nhận: hoàn thêm phần chênh lệch';
    default:
      return 'Chưa đủ căn cứ, không hoàn tiền';
  }
}

// ── Máy trạng thái ──

export type CaseStatus =
  | 'INTAKE'
  | 'COLLECTING'
  | 'AWAITING_PARTIES'
  | 'ASSESSING'
  | 'FINDING_RECORDED'
  | 'AWAITING_APPROVAL'
  | 'DECISION_APPROVED'
  | 'REJECTED_INTAKE'
  | 'APPEAL_REVIEW';
export const CASE_STATUSES: readonly CaseStatus[] = [
  'INTAKE',
  'COLLECTING',
  'AWAITING_PARTIES',
  'ASSESSING',
  'FINDING_RECORDED',
  'AWAITING_APPROVAL',
  'DECISION_APPROVED',
  'REJECTED_INTAKE',
  'APPEAL_REVIEW',
];
export const TERMINAL_STATUSES: readonly CaseStatus[] = ['DECISION_APPROVED', 'REJECTED_INTAKE'];

export const TRANSITIONS: Readonly<Record<CaseStatus, readonly CaseStatus[]>> = {
  INTAKE: ['COLLECTING', 'REJECTED_INTAKE'],
  COLLECTING: ['AWAITING_PARTIES', 'ASSESSING'],
  AWAITING_PARTIES: ['COLLECTING', 'ASSESSING'],
  ASSESSING: ['COLLECTING', 'AWAITING_PARTIES', 'FINDING_RECORDED'],
  FINDING_RECORDED: ['AWAITING_APPROVAL', 'ASSESSING'],
  AWAITING_APPROVAL: ['DECISION_APPROVED', 'ASSESSING'],
  // A1 / E3: chỉ có hai lối ra khỏi DECISION_APPROVED: kháng nghị duy nhất của hội viên (APPEAL_REVIEW,
  // appeal.service.fileAppeal) và E3 (thay quyết định đã duyệt mà CHƯA có tác động đưa case về FINDING_RECORDED).
  // Endpoint chuyển tay không bao giờ nhắm tới APPEAL_REVIEW.
  DECISION_APPROVED: ['APPEAL_REVIEW', 'FINDING_RECORDED'],
  REJECTED_INTAKE: [],
  APPEAL_REVIEW: ['ASSESSING'],
};
export const canTransition = (from: CaseStatus, to: CaseStatus) => TRANSITIONS[from].includes(to);

/** Các đích mà endpoint chuyển trạng thái chung nhận. Các đích khác phải do một hành động mà có (finding, đề xuất, quyết định bốn mắt). */
export const MANUAL_TARGETS: readonly CaseStatus[] = ['COLLECTING', 'AWAITING_PARTIES', 'ASSESSING', 'REJECTED_INTAKE'];
export const MANUAL_FROM_BLOCKED: readonly CaseStatus[] = ['AWAITING_APPROVAL'];
export const canTransitionManually = (from: CaseStatus, to: CaseStatus) =>
  MANUAL_TARGETS.includes(to) && !MANUAL_FROM_BLOCKED.includes(from) && canTransition(from, to);

/** Các trạng thái hội viên được thêm lời khai / bản ghi bằng chứng. */
export const PARTY_SUBMIT_STATUSES: readonly CaseStatus[] = ['COLLECTING', 'AWAITING_PARTIES', 'ASSESSING', 'APPEAL_REVIEW'];
/** Các trạng thái người điều tra được ghi claim, chia sẻ và mục thay mặt. */
export const INVESTIGATION_STATUSES: readonly CaseStatus[] = ['COLLECTING', 'AWAITING_PARTIES', 'ASSESSING'];

// ── Bốn mắt + xung đột lợi ích ──

export interface ApproverCheckInput {
  approverId: string;
  approverRole: string;
  proposerId: string;
  investigatorId: string | null;
  /** hội viên đã gửi khiếu nại */
  reporterUserId: string;
  /** chủ của gym (một bên của đối tượng khiếu nại): admin CHÍNH LÀ chủ thì không quyết định được */
  gymOwnerId: string | null;
  /** Q31: mọi người có quan hệ nhân viên / chủ thật với gym hoặc brand của nó (chủ, chủ brand, mọi GymPartnerAccount chưa bị thu hồi của partner). */
  linkedUserIds?: readonly string[];
  conflictOfInterestDeclaredNone: boolean;
}
export type ApproverVerdict = { ok: true } | { ok: false; status: number; code: string; message: string };

export function checkApprover(i: ApproverCheckInput): ApproverVerdict {
  if (i.approverRole !== 'ADMIN') return { ok: false, status: 403, code: 'ADMIN_ONLY', message: 'Chỉ quản trị viên được duyệt đề xuất' };
  if (i.approverId === i.proposerId) {
    return { ok: false, status: 403, code: 'SELF_APPROVAL_FORBIDDEN', message: 'Người đề xuất không được tự duyệt đề xuất của mình' };
  }
  if (i.investigatorId && i.approverId === i.investigatorId) {
    return { ok: false, status: 403, code: 'SELF_APPROVAL_FORBIDDEN', message: 'Điều tra viên của hồ sơ không được duyệt đề xuất của chính hồ sơ đó' };
  }
  if (i.approverId === i.reporterUserId || (i.gymOwnerId && i.approverId === i.gymOwnerId) || (i.linkedUserIds ?? []).includes(i.approverId)) {
    return { ok: false, status: 403, code: 'CONFLICT_OF_INTEREST', message: 'Người duyệt là một bên của vụ việc nên không được duyệt' };
  }
  if (i.conflictOfInterestDeclaredNone !== true) {
    return { ok: false, status: 403, code: 'CONFLICT_OF_INTEREST', message: 'Người duyệt phải khai báo không có xung đột lợi ích' };
  }
  return { ok: true };
}

// ── Vai trò, chi nhánh và bên GYM bị khóa ──

/**
 * C10 (chủ dự án duyệt): vai trò của Gym trong một Gym Case là CUNG CẤP BẰNG CHỨNG VÀ GIẢI TRÌNH trong PHẠM VI CHI
 * NHÁNH CỦA NÓ, không gì khác. Hai hằng số này là nơi duy nhất biểu đạt quy tắc trong code (không đọc từ môi trường):
 * Gym giải trình được, KHÔNG BAO GIỜ quyết định (đánh giá / finding / đề xuất / duyệt / thực thi), không kháng nghị, và
 * không thấy danh tính, tiền hay phần điều tra của hội viên. Database từ chối một CLAIM của Gym; lời khai và chia sẻ
 * thì được mang vai trò GYM.
 */
export const GYM_EXPLAINER_ENABLED = true;
export const GYM_CAN_DECIDE = false;

export interface Viewer {
  userId: string;
  role: string; // ADMIN | CUSTOMER | PT | GYM_OWNER | ...
  /** các chi nhánh mà người xem bị giới hạn (chủ / nhân viên). Chưa dùng cho tới khi GYM_PARTY_ENABLED. */
  gymIds?: readonly string[];
}
export type ViewerKind = 'ADMIN' | 'MEMBER' | 'GYM' | 'NONE';

export function viewerKind(v: Viewer, c: { reporterUserId: string; gymId: string }): ViewerKind {
  if (v.role === 'ADMIN') return 'ADMIN';
  if (v.userId === c.reporterUserId) return 'MEMBER';
  // Người của Gym (chủ / quản lý của CHÍNH chi nhánh này, caller phân giải từ ngữ cảnh partner) là người giải trình,
  // không bao giờ là người quyết định.
  if (GYM_EXPLAINER_ENABLED && v.gymIds?.includes(c.gymId)) return 'GYM';
  return 'NONE';
}

/** Nguồn bằng chứng mà hội viên luôn xem được về khiếu nại của chính mình (họ cung cấp hoặc sở hữu dữ liệu). */
export const MEMBER_OWN_SOURCES: readonly string[] = ['COMPLAINT_RECORD', 'COMPLAINT_PHOTO', 'MEMBERSHIP_RECORD'];

export interface EvidenceLike {
  id: string;
  source: string;
  submittedBy: string | null;
  sensitivity: string;
  scopeGymId: string;
}
export interface ShareLike {
  evidenceId: string | null;
  statementId: string | null;
  sharedWithRole: string;
}

export function evidenceVisibleTo(e: EvidenceLike, kind: ViewerKind, viewerId: string, caseGymId: string, shares: readonly ShareLike[]): boolean {
  if (kind === 'ADMIN') return true;
  if (e.scopeGymId !== caseGymId) return false; // branch scope: evidence of another branch is never shown through this case
  if (kind === 'MEMBER') {
    if (e.submittedBy === viewerId) return true;
    if (shares.some((s) => s.evidenceId === e.id && s.sharedWithRole === 'MEMBER')) return true;
    return e.sensitivity !== 'SENSITIVE' && MEMBER_OWN_SOURCES.includes(e.source);
  }
  if (kind === 'GYM') {
    if (e.submittedBy === viewerId) return true;
    if (shares.some((s) => s.evidenceId === e.id && s.sharedWithRole === 'GYM')) return true;
    return e.sensitivity !== 'SENSITIVE' && GYM_OWN_SOURCES.includes(e.source); // the branch's own data + the complaint text it must answer; never the member's documents
  }
  return false;
}

/** Nguồn bằng chứng mà Gym xem được về chi nhánh của chính nó (C10). */
export const GYM_OWN_SOURCES: readonly string[] = ['COMPLAINT_RECORD', 'GYM_RECORD', 'MEMBERSHIP_RECORD', 'CHECKIN_SUMMARY'];

/** Gym không bao giờ biết hội viên là ai: trường danh tính bị bỏ khỏi mọi payload nó được xem. */
export function gymSafePayload(payload: unknown): unknown {
  if (!payload || typeof payload !== 'object') return payload;
  const drop = new Set(['reporterUserId', 'clientId', 'paymentTxnId', 'declaredSha256']);
  return Object.fromEntries(Object.entries(payload as Record<string, unknown>).filter(([k]) => !drop.has(k)));
}

export interface StatementLike {
  id: string;
  partyRole: string;
  authorUserId: string;
}
export function statementVisibleTo(s: StatementLike, kind: ViewerKind, viewerId: string, shares: readonly ShareLike[]): boolean {
  if (kind === 'ADMIN') return true;
  if (kind === 'MEMBER') return s.authorUserId === viewerId || s.partyRole === 'MEMBER' || shares.some((x) => x.statementId === s.id && x.sharedWithRole === 'MEMBER');
  if (kind === 'GYM') return s.authorUserId === viewerId || s.partyRole === 'GYM' || shares.some((x) => x.statementId === s.id && x.sharedWithRole === 'GYM');
  return false;
}

// ── Ảnh chụp bằng chứng và chốt chặn thay đổi (§1.6.4) ──

export interface SnapshotEntry {
  id: string;
  hash: string;
  version: number;
}

export interface ChangeCheckInput {
  snapshot: readonly SnapshotEntry[];
  current: ReadonlyArray<{ id: string; hash: string; createdAt: Date }>;
  /** các ô (nguồn, đối tượng) mà nguồn sống không còn băm ra bằng dòng đã lưu mới nhất và chưa ai thu thập lại */
  staleLive: readonly string[];
}
export interface ChangeCheckResult {
  changed: boolean;
  newIds: string[];
  mutatedIds: string[];
  lastChangeAt: Date | null;
  staleLive: string[];
}

export function diffAgainstSnapshot(i: ChangeCheckInput): ChangeCheckResult {
  const was = new Map(i.snapshot.map((s) => [s.id, s.hash]));
  const newIds: string[] = [];
  const mutatedIds: string[] = [];
  let last: Date | null = null;
  for (const c of i.current) {
    const h = was.get(c.id);
    if (h === undefined) {
      newIds.push(c.id);
      if (!last || c.createdAt > last) last = c.createdAt;
    } else if (h !== c.hash) mutatedIds.push(c.id);
  }
  return { changed: newIds.length > 0 || mutatedIds.length > 0 || i.staleLive.length > 0, newIds, mutatedIds, lastChangeAt: last, staleLive: [...i.staleLive] };
}

/**
 * Một thay đổi chỉ chấp nhận được nếu người điều tra đã xác nhận NÓ SAU lần thay đổi cuối và người duyệt đã tick ô. Dữ
 * liệu sống không còn khớp với bằng chứng đã lưu (staleLive) thì không bao giờ chấp nhận được: phải có người thu thập
 * lại trước.
 */
export function changeAcknowledged(g: ChangeCheckResult, approverTicked: boolean, ackTimes: readonly Date[]): boolean {
  if (!g.changed) return true;
  if (g.staleLive.length > 0 || g.mutatedIds.length > 0) return false;
  if (!approverTicked) return false;
  if (!g.lastChangeAt) return true;
  return ackTimes.some((t) => t.getTime() >= g.lastChangeAt!.getTime());
}

// ── E1: số tiền hoàn được cố định theo ngày khiếu nại ──

/**
 * MỘT quy tắc làm tròn khoản hoàn theo tỷ lệ (chủ dự án, 09/11/2026): khoản hoàn làm tròn XUỐNG 1.000 VND gần nhất.
 * raw = giá x tỷ lệ trước tiên được làm tròn 2 chữ số thập phân (để sai số dấu phẩy động như 199999.99999 không làm rớt
 * cả một nghìn), rồi mới cắt xuống nghìn. Không bao giờ vượt giá. Khi cả kỳ chưa dùng (tỷ lệ 1) thì hội viên nhận lại
 * đủ giá, kể cả khi giá không chia hết cho 1.000.
 * Ví dụ: 299.999,84 -> 299.000; 200.000,00 -> 200.000; 166.666,67 -> 166.000. Hàm thuần. Cả unusedValueAt và
 * membershipService.quoteRefund đều dùng nó.
 */
export function proratedRefundAmount(price: number, fraction: number): number {
  if (!(price > 0) || !(fraction > 0)) return 0;
  if (fraction >= 1) return price;
  const raw = Math.round(price * fraction * 100) / 100;
  return Math.min(price, Math.floor(raw / 1000) * 1000);
}

/**
 * Giá trị CHƯA DÙNG theo tỷ lệ của một membership vào một ngày: giá x (số ngày còn lại hôm đó / tổng số ngày), làm tròn
 * XUỐNG 1.000 VND (xem proratedRefundAmount), không bao giờ vượt giá. Hàm thuần. Đây là CÙNG công thức
 * membershipService.quoteRefund dùng (truyền "bây giờ"); case thì truyền ngày hội viên gửi khiếu nại (E1).
 * Ví dụ tay: giá 300.000, gói 30 ngày, khiếu nại khi còn 20 ngày -> 300.000 x 20/30 = 200.000 (và vẫn là 200.000 khi
 * case được thực thi sau khi gói đã hết hạn).
 */
export function unusedValueAt(price: number, durationDays: number, endDate: Date | null, at: Date): number {
  const dayMs = 24 * 60 * 60 * 1000;
  const totalMs = durationDays * dayMs;
  const end = endDate ? endDate.getTime() : at.getTime();
  const remainingMs = Math.max(0, end - at.getTime());
  const fraction = totalMs > 0 ? Math.min(1, remainingMs / totalMs) : 0;
  return proratedRefundAmount(price, fraction);
}

// ── Trục tiền (§1.2.3), SUY RA từ những gì payment-service trả về ──

export type FinancialState =
  | 'NO_MONEY_EFFECT'
  | 'NOT_EXECUTED'
  | 'LEDGER_PENDING'
  | 'REFUND_BLOCKED'
  | 'NO_REFUNDABLE_AMOUNT'
  | 'LEDGER_POSTED_FULL'
  | 'LEDGER_POSTED_PARTIAL'
  | 'NEEDS_RECONCILIATION';
export type FinancialGroup = 'F1' | 'F2' | 'F3' | 'NONE_YET';

/** Thứ bên thực thi đã lưu từ câu trả lời của payment-service (trường `response` của dòng thực thi). Số tiền là chuỗi thập phân. */
export interface PaymentObservation {
  refundAmount?: string | null; // what the quote asked payment-service to refund
  refundedToClient?: string | null; // release.refundedToClient as returned
  releaseShortfall?: string | null; // release.shortfall as returned
  clawbackObserved?: boolean; // false when the clawback answer was not seen (e.g. replay after a crash)
  clawbackRecovered?: string | null;
  clawbackShortfall?: string | null;
  /** Q1: chỉ với hoàn bù — phần của gym mà ví của gym không đủ chi (nền tảng ứng trước; payment-service giữ nghĩa vụ GYM_DEBT). Hội viên vẫn được trả đủ. */
  gymShortfall?: string | null;
  gymDebtObligationId?: string | null;
  observedAt?: string | null;
}
const num = (v: unknown) => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

export interface FinancialView {
  derived: true;
  state: FinancialState;
  group: FinancialGroup;
  label: string;
  /** số tiền payment-service báo đã cộng vào ví hội viên (sổ cái nội bộ, KHÔNG phải chuyển khoản ngân hàng) */
  postedToMemberWallet: string | null;
  /** số tiền còn nợ hội viên */
  memberShortfall: string | null;
  /** phần clawback hoa hồng giới thiệu chưa thu hồi được: thiếu hụt phía nền tảng, không bao giờ của hội viên */
  referralClawbackShortfall: string | null;
  observedAt: string | null;
}

/** Số tiền trong một câu cho người đọc, dạng VND tiếng Việt: "200000.00" -> "200.000 ₫", "1234.50" -> "1.234,50 ₫". Chỉ để hiển thị; trường số tiền trong JSON vẫn là chuỗi thập phân. */
export function formatVnd(v: string | number | null | undefined): string {
  const n = Number(v ?? 0);
  const x = Number.isFinite(n) ? n : 0;
  const cents = Math.round(Math.abs(x) * 100);
  const whole = Math.floor(cents / 100);
  const frac = cents % 100;
  const w = String(whole).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${x < 0 && cents > 0 ? '-' : ''}${w}${frac ? ',' + String(frac).padStart(2, '0') : ''} ₫`;
}

/**
 * VERIFY5: nhãn tiền của một lần thực thi bị chặn do admin (và thẻ trên mobile) đọc, nên không bao giờ được mang lý do
 * máy đã lưu ("SUPPLEMENT_REFUSED:PLATFORM_FUNDS_INSUFFICIENT"). Lý do thô vẫn nằm trong lịch sử thực thi
 * (blockedReason) để audit; chỉ nhãn được dịch. Thứ gì không biết nhưng có dạng mã thì rơi về câu chung.
 */
export function blockedReasonText(reason: string | null | undefined): string {
  const r = (reason ?? '').trim();
  if (!r) return 'đang chờ xử lý';
  if (r.startsWith('SUPPLEMENT_REFUSED:PLATFORM_FUNDS_INSUFFICIENT')) return 'ví doanh thu của nền tảng chưa đủ để ứng phần hoàn thêm';
  if (r.startsWith('SUPPLEMENT_REFUSED')) return 'chưa hoàn thêm được phần chênh lệch (cổng thanh toán từ chối hoặc chưa hỗ trợ)';
  if (r.startsWith('REFUND_REFUSED') || r === 'MEMBERSHIP_NOT_REFUNDABLE' || r === 'MEMBERSHIP_PENDING_NOT_RELEASED') return 'gói hội viên không còn ở trạng thái hoàn được';
  if (r === 'PRIOR_REFUND_SHORTFALL') return 'lần hoàn trước còn khoản chưa trả được, cần đối soát';
  // Câu thường (viết cho người) được giữ; mã UPPER_SNAKE, có hoặc không kèm ":chi tiết", thì không hiển thị.
  return /^[A-Z0-9_]{3,}(:.*)?$/.test(r) ? 'đang chờ xử lý' : r;
}

export function deriveFinancialView(i: {
  outcome: Outcome | null;
  execStatus: string;
  observation: PaymentObservation | null;
  blockedReason?: string | null;
  caseClass?: CaseClass | null;
}): FinancialView {
  const base = { derived: true as const, postedToMemberWallet: null, memberShortfall: null, referralClawbackShortfall: null, observedAt: i.observation?.observedAt ?? null };
  if (!i.outcome || !hasPaymentStep(i.outcome)) {
    return {
      ...base,
      state: 'NO_MONEY_EFFECT',
      group: i.outcome ? 'F2' : 'NONE_YET',
      label: i.outcome ? 'Không phát sinh tiền' : i.caseClass && hasMoneyExit(i.caseClass) ? 'Chưa có quyết định về tiền' : i.caseClass ? 'Không phát sinh tiền' : 'Chưa có quyết định',
    };
  }
  if (i.execStatus === 'NOT_STARTED') return { ...base, state: 'NOT_EXECUTED', group: 'NONE_YET', label: 'Chưa thực hiện hoàn tiền' };
  if (i.execStatus === 'EXECUTING') return { ...base, state: 'LEDGER_PENDING', group: 'F3', label: 'Đang xử lý hoàn tiền, chưa có xác nhận ghi sổ' };
  if (i.execStatus === 'EXEC_BLOCKED') {
    return { ...base, state: 'REFUND_BLOCKED', group: 'F3', label: `Chưa hoàn tiền: ${blockedReasonText(i.blockedReason)}` };
  }
  if (i.execStatus === 'NEEDS_HUMAN' || !i.observation) {
    return { ...base, state: 'NEEDS_RECONCILIATION', group: 'F3', label: 'Cần đối soát, chưa xác nhận khoản hoàn' };
  }
  const o = i.observation;
  const refunded = num(o.refundedToClient);
  const releaseShort = num(o.releaseShortfall);
  const clawShort = num(o.clawbackShortfall);
  const withMoney = {
    ...base,
    postedToMemberWallet: refunded > 0 ? refunded.toFixed(2) : null,
    memberShortfall: releaseShort > 0 ? releaseShort.toFixed(2) : null,
    referralClawbackShortfall: clawShort > 0 ? clawShort.toFixed(2) : null,
  };
  if (refunded <= 0 && releaseShort > 0) {
    // E1: số tiền đã cố định nhưng tiền đang giữ cho membership này đã mất (giải phóng trước đó): chưa trả gì và không
    // trả từ nơi khác.
    return { ...withMoney, state: 'NEEDS_RECONCILIATION', group: 'F3', label: `Chưa trả được khoản hoàn ${formatVnd(releaseShort)}: tiền giữ của gói này không còn, cần đối soát (không lấy từ nơi khác)` };
  }
  if (releaseShort > 0) {
    return { ...withMoney, state: 'LEDGER_POSTED_PARTIAL', group: 'F3', label: `Đã ghi vào ví Gymini ${formatVnd(refunded)}, còn thiếu ${formatVnd(releaseShort)} (chưa trả)` };
  }
  if (refunded <= 0) {
    return { ...withMoney, state: 'NO_REFUNDABLE_AMOUNT', group: 'F2', label: 'Không có khoản nào để hoàn (phần chưa dùng bằng 0)' };
  }
  if (clawShort > 0 || o.clawbackObserved === false) {
    return {
      ...withMoney,
      state: 'NEEDS_RECONCILIATION',
      group: 'F3',
      label: `Đã ghi vào ví Gymini ${formatVnd(refunded)}; phần thu hồi hoa hồng giới thiệu cần đối soát`,
    };
  }
  return { ...withMoney, state: 'LEDGER_POSTED_FULL', group: 'F1', label: `Đã ghi vào ví Gymini: ${formatVnd(refunded)}` };
}

/** Thứ hội viên được đọc: không bao giờ là nhóm nội bộ, không bao giờ là thiếu hụt clawback phía nền tảng; khoản hoàn CHỈ được khẳng định khi payment xác nhận. */
export function memberFinancialView(v: FinancialView): { label: string; postedToWallet: string | null; stillOwed: string | null } {
  const posted = v.postedToMemberWallet;
  if (v.state === 'LEDGER_POSTED_FULL' || (v.state === 'NEEDS_RECONCILIATION' && posted && v.memberShortfall === null)) {
    return { label: `Khoản hoàn ${formatVnd(posted)} đã được ghi vào ví Gymini của bạn`, postedToWallet: posted, stillOwed: null };
  }
  if (v.state === 'LEDGER_POSTED_PARTIAL') {
    return { label: `Đã ghi vào ví Gymini của bạn ${formatVnd(posted)}; phần còn lại ${formatVnd(v.memberShortfall)} đang được xử lý, chưa trả`, postedToWallet: posted, stillOwed: v.memberShortfall };
  }
  if (v.state === 'NO_MONEY_EFFECT') return { label: 'Khiếu nại này không phát sinh khoản tiền', postedToWallet: null, stillOwed: null };
  if (v.state === 'NO_REFUNDABLE_AMOUNT') return { label: 'Không có khoản nào để hoàn', postedToWallet: null, stillOwed: null };
  if (v.state === 'NOT_EXECUTED') return { label: 'Chưa có khoản hoàn nào', postedToWallet: null, stillOwed: null };
  return { label: 'Khoản hoàn đang được xử lý, chưa có xác nhận', postedToWallet: null, stillOwed: null };
}

export type ClosureState = 'OPEN' | 'CLOSED' | 'CLOSED_FINANCIAL_OPEN';
/** CLOSED = xét xong + nghiệp vụ xong + tiền ở F1/F2; CLOSED_FINANCIAL_OPEN = xong nhưng tiền còn ở F3. Đóng không bao giờ hàm ý tiền đã chuyển. */
export function closureOf(status: CaseStatus, execStatus: string, v: FinancialView): ClosureState {
  if (status === 'REJECTED_INTAKE') return 'CLOSED';
  if (status !== 'DECISION_APPROVED' || execStatus !== 'BUSINESS_DONE') return 'OPEN';
  return v.group === 'F3' ? 'CLOSED_FINANCIAL_OPEN' : 'CLOSED';
}

// ── Thông điệp tới hội viên (không enum nội bộ, không bao giờ "đã trả" nếu chưa xác nhận) ──

export function memberResolutionText(outcome: Outcome, v: FinancialView, ctx: { afterRefundAppeal?: boolean } = {}): string {
  if (isSupplementOutcome(outcome)) {
    const m = memberFinancialView(v);
    return `Kháng nghị của bạn đã được người xem xét độc lập chấp nhận. Phần chênh lệch được hoàn thêm: ${m.label}.`;
  }
  if (ctx.afterRefundAppeal && outcome === 'RESOLVE_UPHELD') {
    return 'Kháng nghị của bạn đã được người xem xét độc lập xem xét: giữ nguyên kết quả trước đó. Khoản hoàn bạn đã nhận không thay đổi.';
  }
  if (ctx.afterRefundAppeal && outcome === 'RESOLVE_INSUFFICIENT_EVIDENCE') {
    return 'Kháng nghị của bạn đã được người xem xét độc lập xem xét. Khoản hoàn bạn đã nhận không bị trừ lại; Gymini ghi nhận kết quả và xử lý các bước tiếp theo, bạn không cần làm gì thêm.';
  }
  if (isRefundOutcome(outcome)) {
    const m = memberFinancialView(v);
    return `Báo cáo vấn đề của bạn đã được xem xét và chấp nhận. ${m.label}.`;
  }
  if (outcome === 'RESOLVE_UPHELD') return 'Báo cáo vấn đề của bạn đã được xem xét và ghi nhận. Khiếu nại này không phát sinh khoản tiền nào.';
  return 'Báo cáo vấn đề của bạn đã được xem xét nhưng hiện chưa đủ căn cứ để xử lý thêm. Không có khoản tiền nào được hoàn cho khiếu nại này.';
}

/** Tiến độ thô hội viên thấy (không bao giờ là tên trạng thái nội bộ). */
export function memberProgressLabel(status: CaseStatus, execStatus: string): string {
  switch (status) {
    case 'INTAKE':
      return 'Đã tiếp nhận';
    case 'AWAITING_PARTIES':
      return 'Cần bạn bổ sung thông tin';
    case 'REJECTED_INTAKE':
      return 'Không tiếp nhận';
    case 'APPEAL_REVIEW':
      return 'Đang xem xét kháng nghị';
    case 'DECISION_APPROVED':
      return execStatus === 'BUSINESS_DONE' ? 'Đã xử lý' : 'Đang xem xét';
    default:
      return 'Đang xem xét';
  }
}

// ── A1: SLA, hạn phản hồi, cửa sổ kháng nghị (thuần) ──

export const SLA_WARN_DAYS = 10;
export const SLA_OVERDUE_DAYS = 14;
export const FIRST_RESPONSE_HOURS = 72;
export const SUPPLEMENT_ROUND_HOURS = 48;
export const APPEAL_WINDOW_DAYS = 14;
const DAY_MS = 24 * 3600 * 1000;

export type SlaState = 'OK' | 'WARNING' | 'OVERDUE';
/** Kiểu D61: ngày LỊCH tính từ lần báo cáo đầu. Quá hạn chỉ leo thang và thông báo; không bao giờ phán quyết, giải phóng hay hoàn tiền. */
export function slaOf(startedAt: Date, now: Date): { ageDays: number; state: SlaState } {
  const ageDays = Math.max(0, Math.floor((now.getTime() - startedAt.getTime()) / DAY_MS));
  return { ageDays, state: ageDays >= SLA_OVERDUE_DAYS ? 'OVERDUE' : ageDays >= SLA_WARN_DAYS ? 'WARNING' : 'OK' };
}

export type DeadlineKind = 'FIRST_RESPONSE' | 'SUPPLEMENT_ROUND';
/** Đồng hồ bắt đầu từ thông báo ĐÃ GIAO (không phải lần thử gửi) và chạy theo giờ liên tục. */
export function deadlineDueAt(noticeAt: Date, kind: DeadlineKind): Date {
  return new Date(noticeAt.getTime() + (kind === 'FIRST_RESPONSE' ? FIRST_RESPONSE_HOURS : SUPPLEMENT_ROUND_HOURS) * 3600 * 1000);
}

/** 14 ngày kể từ thông báo kết luận HỢP LỆ (đã giao). Không có thông báo hợp lệ = cửa sổ chưa bắt đầu, nên chưa đóng. */
export function appealWindow(noticeAt: Date | null, now: Date): { open: boolean; closesAt: Date | null } {
  if (!noticeAt) return { open: true, closesAt: null };
  const closesAt = new Date(noticeAt.getTime() + APPEAL_WINDOW_DAYS * DAY_MS);
  return { open: now.getTime() <= closesAt.getTime(), closesAt };
}

// ── C9: nhãn xác minh trung thực của một dòng bằng chứng (không bao giờ "SERVER_VERIFIED") ──

export type VerificationStatus = 'SERVER_OBSERVED' | 'RECORD_HASH_ONLY' | 'DECLARED_NOT_VERIFIED';
/**
 * SERVER_OBSERVED = hệ thống tự đọc giá trị. RECORD_HASH_ONLY = hash phủ BẢN GHI đã lưu (vd token ảnh), KHÔNG phủ byte
 * của tệp. DECLARED_NOT_VERIFIED = một bên khai hash của tệp mà không ai kiểm. Không dòng nào của lớp này là
 * "SERVER_VERIFIED".
 */
export function verificationOf(source: string): VerificationStatus {
  if (source === 'COMPLAINT_PHOTO') return 'RECORD_HASH_ONLY';
  if (source === 'PARTY_DOCUMENT') return 'DECLARED_NOT_VERIFIED';
  return 'SERVER_OBSERVED';
}
export function verificationLabelVi(v: VerificationStatus): string {
  return v === 'RECORD_HASH_ONLY' ? 'Chỉ băm bản ghi của ảnh, chưa kiểm chứng nội dung tệp' : v === 'DECLARED_NOT_VERIFIED' ? 'Mã băm do người nộp tự khai, chưa kiểm chứng' : 'Hệ thống tự ghi nhận';
}
