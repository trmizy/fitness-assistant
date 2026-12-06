import { Prisma } from "../../generated/prisma";
import { executionEnabled, t0Enabled } from "./flags";
import { d77Key, phaseOf, type D77Read } from "./d77-key";

/**
 * Điều lõi phán quyết (resolveDisputeCore của booking.service) hỏi một CaseDecision, DƯỚI KHOÁ HỢP ĐỒNG, TRƯỚC compare-and-set của nó. Tách khỏi booking.service để file đó chỉ import các hàm nhỏ này.
 *
 * Khoá hợp đồng là MỘT khoá: withContractLock / withRunningContract (contract-lock.ts) đều lấy `pg_advisory_xact_lock(hashtext(contractId))`. Ý định đến muộn D77 được recordLateArrivalIntent ghi bên trong withRunningContract
 * (room-close-resolution.service.ts), CAS của phán quyết chạy trong withContractLock (claimRuling / deductQuotaOnce). Cùng khoá => hai bên được tuần tự hoá: chốt chặn đọc session_settlements trong transaction của phán quyết
 * thấy mọi ý định D77 đã commit trước nó và làm mọi ý định D77 sau phải chờ phán quyết commit. Nên chốt chặn + CAS là một bước nguyên tử đối với người ghi D77, và không cần khoá thứ hai.
 */

type Tx = Prisma.TransactionClient;

export const D77_COMBINATION_UNRESOLVED = "D77_COMBINATION_UNRESOLVED";
export const POLICY_ELIGIBILITY_UNVERIFIED = "POLICY_ELIGIBILITY_UNVERIFIED";
export const POLICY_EXCEPTION_APPLIES = "POLICY_EXCEPTION_APPLIES";
export const CASE_REQUIRED = "CASE_REQUIRED";
export const CASE_CONTEXT_INVALID = "CASE_CONTEXT_INVALID";
export const EXECUTION_DISABLED = "EXECUTION_DISABLED";
export const CASE_EXISTS = "CASE_EXISTS";

/**
 * Các tổ hợp D77 chủ sản phẩm đã duyệt (duyệt có điều kiện): đúng BỐN khoá, đều với L được sổ cái trả đủ bằng TIỀN MẶT (không nghĩa vụ, không còn gì chưa trả), mỗi cái được chứng minh bởi
 * cross-service-money-b1-key.e2e.test.ts qua danh sách production này (không có điểm chèn test) với sổ cái và hạn mức tính tay. Khoá = outcome | L:<trạng thái> | C:<giai đoạn> (d77-key.ts).
 * MỌI thứ khác vẫn EXEC_BLOCKED: L OPEN / PENDING / SETTLED_PARTIAL_OPEN / CLOSED_OTHER / UNKNOWN, mọi CANCELLED (assertCancelNotOverD77 độc lập với danh sách này), và mọi trạng thái đổi giữa lúc executor đọc
 * và lúc phán quyết (được xác minh lại dưới khoá hợp đồng trong assertNoD77Combination).
 */
export const OPENED_D77_COMBINATIONS: ReadonlyArray<string> = [
  "COMPLETED|L:SETTLED_CASH|C:ACTIVE",
  "COMPLETED|L:SETTLED_CASH|C:ENDED",
  "PT_NO_SHOW_CONFIRMED|L:SETTLED_CASH|C:ACTIVE",
  "PT_NO_SHOW_CONFIRMED|L:SETTLED_CASH|C:ENDED",
];

/** What the executor hands to the ruling core. `caseDecisionId` = dispute_case_approvals.id of the APPROVED decision. */
export interface CaseDecisionCtx {
  caseDecisionId: string;
  /**
   * ĐIỂM CHÈN CHO TEST (code production không bao giờ đặt): được await ngay sau khi quyết định (CAS trạng thái + ý định) commit và trước bước tiền. Test làm nó ném lỗi để mô hình hoá một tiến trình chết giữa hai bước.
   */
  afterDecisionCommitted?: () => Promise<void>;
  /**
   * CHỈ ĐIỂM CHÈN CHO TEST: các tổ hợp D77 x kết quả mà một TEST của executor được mở để tạo bằng chứng chủ sản phẩm yêu cầu. Chỉ đặt từ ExecDeps, vốn chỉ test dựng; code production không bao giờ đặt nó,
   * và OPENED_D77_COMBINATIONS (hằng số ở trên) vẫn rỗng. Nó không mở được CANCELLED (assertCancelNotOverD77 độc lập với nó).
   */
  openedD77Combinations?: ReadonlyArray<string>;
  /**
   * Trạng thái của L và của hợp đồng mà EXECUTOR đã đọc trước khi lấy khoá (dòng tất toán + sổ cái). Lõi kiểm lại các phần nó thấy được dưới khoá (tình trạng SETTLED của dòng và giai đoạn hợp đồng) và coi mọi sự bất đồng là "trạng thái đã đổi" = bị chặn.
   * Vắng = không dựng được khoá = bị chặn, trừ khi một test mở mục cũ chỉ-theo-kết-quả.
   */
  d77Read?: D77Read;
}

export type ExecError = Error & { status: number; code: string; execBlocked?: boolean; details?: unknown };
function execError(status: number, code: string, message: string, extra: { execBlocked?: boolean; details?: unknown } = {}): ExecError {
  return Object.assign(new Error(message), { status, code, ...extra });
}

/** T0 is on and a caller reached the ruling core without a CaseDecision. */
export const caseRequiredError = () =>
  execError(409, CASE_REQUIRED, "Buổi khiếu nại chỉ được phán quyết thông qua hồ sơ khiếu nại (Case): quyết định được duyệt bốn mắt mới được thực thi");

/**
 * Bất kỳ dấu vết nào của khoản đền đến muộn của buổi này: dòng session_settlements ở TRẠNG THÁI BẤT KỲ dưới PT_LATE_ARRIVAL:<sessionId>, hoặc bất kỳ dòng PT_LATE_ARRIVAL_COMPENSATION của buổi. (Nghĩa vụ / thao tác sổ cái của khoá đó chỉ có thể
 * tồn tại sau một dòng như vậy: bước tiền luôn bắt đầu từ dòng ý định. Bước kiểm trước khoá trong executor cũng hỏi sổ cái, cho các dòng cũ hơn các ý định.)
 */
export async function hasD77Trace(tx: Tx, sessionId: string): Promise<boolean> {
  const row = await tx.sessionSettlement.findFirst({
    where: { OR: [{ idempotencyKey: `PT_LATE_ARRIVAL:${sessionId}` }, { sessionId, kind: "PT_LATE_ARRIVAL_COMPENSATION" }] },
    select: { id: true },
  });
  return !!row;
}

export const CANCELLED_BLOCKED_BY_D77 = "CANCELLED_BLOCKED_BY_D77";

/**
 * Buổi có khoản đền đến muộn D77 (bất kỳ dấu vết, trạng thái nào) KHÔNG được phán CANCELLED. Áp dụng cho MỌI cửa của lõi phán quyết (kể cả route admin cũ), không chỉ executor của Case. Không ghi gì: không trạng thái, không tiền, không hạn mức.
 * Nó cũng không biến phán quyết thành COMPLETED hay PT_NO_SHOW_CONFIRMED: một người quyết định điều đó. Gọi dưới khoá hợp đồng, trước compare-and-set.
 */
export async function assertCancelNotOverD77(tx: Tx, sessionId: string, resolution: string): Promise<void> {
  if (resolution !== "CANCELLED") return;
  if (!(await hasD77Trace(tx, sessionId))) return;
  throw execError(
    409,
    CANCELLED_BLOCKED_BY_D77,
    "Buổi này đã có khoản đền đến muộn (D77) nên không thể phán quyết HUỶ. Chưa ghi gì vào buổi, quyền buổi hay tiền. Cần xác minh khoản đền đến muộn và chọn kết quả khác",
    { details: { outcome: resolution } },
  );
}

/**
 * Chốt chặn phát hành B-1. Một phán quyết tranh chấp chỉ được đưa ra trên hợp đồng mà review điều kiện chính sách ĐÃ DUYỆT MỚI NHẤT nói ELIGIBLE_CURRENT_POLICY. Fail-closed và vô điều kiện: không có review, review chưa ai duyệt,
 * hoặc EXCEPTION_APPLIES -> 409 và KHÔNG ghi gì. Không có quy tắc ngày, không quy tắc "thiếu thông báo", không công tắc: áp dụng cho MỌI hợp đồng, kể cả hợp đồng mới tinh, vì không tồn tại ngày hiệu lực của chính sách.
 * Gọi dưới khoá hợp đồng, trước compare-and-set.
 */
export async function assertPolicyEligibility(tx: Tx, contractId: string): Promise<void> {
  const latest = await tx.disputeCasePolicyEligibilityReview.findFirst({
    where: { contractId, approvedAt: { not: null } },
    orderBy: [{ approvedAt: "desc" }, { id: "desc" }],
    select: { id: true, result: true },
  });
  if (!latest) {
    throw execError(409, POLICY_ELIGIBILITY_UNVERIFIED, "Hợp đồng này chưa có kết luận đã duyệt về việc áp dụng chính sách hiện hành (D-NEW-12). Chưa phán quyết được. Chưa ghi gì vào buổi, quyền buổi hay tiền", {
      details: { contractId },
    });
  }
  if (latest.result !== "ELIGIBLE_CURRENT_POLICY") {
    throw execError(409, POLICY_EXCEPTION_APPLIES, "Hợp đồng này thuộc một ngoại lệ lịch sử (D-NEW-12) cần xử lý riêng. Chưa phán quyết được. Chưa ghi gì vào buổi, quyền buổi hay tiền", {
      details: { contractId, reviewId: latest.id },
    });
  }
}

/**
 * EXEC_BLOCKED khi buổi có một bước D77 ở trạng thái bất kỳ và TỔ HỢP của nó chưa được mở. Tổ hợp là khoá kết quả + trạng thái của L + giai đoạn hợp đồng (d77-key.ts), không chỉ kết quả. Một tổ hợp chỉ mở nếu khoá đầy đủ nằm trong
 * OPENED_D77_COMBINATIONS (RỖNG ở production) hoặc trong điểm chèn CHỈ-TEST của executor. Chỉ với điểm chèn, một mục chỉ-theo-kết-quả (dạng trước khi có khoá, dùng bởi các bộ test cũ) vẫn mở kết quả đó bất kể trạng thái.
 * Gọi dưới khoá hợp đồng, trước CAS.
 */
export async function assertNoD77Combination(tx: Tx, sessionId: string, outcome: string, testOpened: ReadonlyArray<string> = [], read?: D77Read): Promise<void> {
  if (!(await hasD77Trace(tx, sessionId))) return;
  let key: string | null = null;
  let stateNote: Record<string, unknown> = {};
  if (read) {
    // điều transaction này tự xác minh được: tình trạng SETTLED của dòng và giai đoạn của hợp đồng phải khớp với điều executor đã đọc
    const row = await tx.sessionSettlement.findUnique({ where: { idempotencyKey: `PT_LATE_ARRIVAL:${sessionId}` }, select: { status: true } });
    const sess = await tx.session.findUnique({ where: { id: sessionId }, select: { contractId: true } });
    const phase = sess ? await phaseOf(tx, sess.contractId) : null;
    const rowSettled = row?.status === "SETTLED";
    const consistent = phase === read.phase && (read.lState === "PENDING" ? !rowSettled : rowSettled);
    stateNote = { lState: read.lState, phase: read.phase, ...(consistent ? {} : { stateChanged: true, rowSettled, phaseNow: phase }) };
    if (consistent) key = d77Key(outcome, read.lState, read.phase);
  }
  if (key !== null && (OPENED_D77_COMBINATIONS.includes(key) || testOpened.includes(key))) return;
  if (testOpened.includes(outcome)) return; // legacy outcome-only entry of the TEST seam
  throw execError(
    409,
    D77_COMBINATION_UNRESOLVED,
    "Buổi này đã có khoản đền đến muộn (D77). Tổ hợp với phán quyết này chưa được duyệt đối soát nên chưa thực thi được. Chưa ghi gì vào buổi, quyền buổi hay tiền",
    { execBlocked: true, details: { outcome, ...stateNote } },
  );
}

/**
 * Ngữ cảnh được đọc lại từ DB (không tin bên gọi): quyết định tồn tại và APPROVED, thuộc hồ sơ của buổi NÀY, kết quả của nó là phán quyết đang được đưa ra, và executor đang giữ hồ sơ ở EXECUTING đúng cho quyết định này.
 */
export async function assertCaseDecisionContext(tx: Tx, ctx: CaseDecisionCtx, sessionId: string, resolution: string): Promise<void> {
  if (!executionEnabled()) {
    throw execError(409, EXECUTION_DISABLED, "Bộ thực thi quyết định hồ sơ đang tắt");
  }
  const bad = (why: string) => execError(409, CASE_CONTEXT_INVALID, "Quyết định hồ sơ không hợp lệ để thực thi buổi này", { details: { why } });
  const approval = await tx.disputeCaseApproval.findUnique({ where: { id: ctx.caseDecisionId }, include: { proposal: true } });
  if (!approval || approval.result !== "APPROVED") throw bad("DECISION_NOT_APPROVED");
  const c = await tx.disputeCase.findUnique({ where: { id: approval.proposal.caseId } });
  if (!c) throw bad("CASE_MISSING");
  if (c.sessionId !== sessionId) throw bad("WRONG_SESSION");
  if (c.status !== "DECISION_APPROVED") throw bad("CASE_NOT_APPROVED");
  if (c.type === "LEGACY_UNCLASSIFIED") throw bad("LEGACY_UNCLASSIFIED");
  if (approval.proposal.outcome !== resolution) throw bad("OUTCOME_MISMATCH");
  if (c.execStatus !== "EXECUTING" || c.execDecisionId !== ctx.caseDecisionId) throw bad("NOT_EXECUTING_THIS_DECISION");
}

/**
 * Kiểm tra DUY NHẤT lõi làm trước compare-and-set, dưới khoá hợp đồng: ngữ cảnh (khi có) và chốt chặn D77 (khi có). Các quy tắc T0 (ép ở điểm vào) được {@link assertEntryAllowed} áp trước khi lấy bất kỳ khoá nào.
 */
export async function assertBeforeRulingClaim(tx: Tx, ctx: CaseDecisionCtx | undefined, sessionId: string, resolution: string): Promise<void> {
  if (!ctx) return;
  await assertCaseDecisionContext(tx, ctx, sessionId, resolution);
  await assertNoD77Combination(tx, sessionId, resolution, ctx.openedD77Combinations, ctx.d77Read);
}

/** T0: khi cờ bật, lời gọi không có CaseDecision bị từ chối (409 CASE_REQUIRED). Khi cờ tắt, hành vi cũ không đổi. */
export function assertEntryAllowed(ctx: CaseDecisionCtx | undefined): void {
  if (!ctx && t0Enabled()) throw caseRequiredError();
}

/**
 * Cửa CŨ (không CaseDecision) không được phán độc lập với một Case. Nếu buổi có Case ở BẤT KỲ trạng thái chưa cuối nào (mọi trạng thái trừ REJECTED_INTAKE, kể cả DECISION_APPROVED: quyết định đã duyệt được executor của Case thực thi,
 * không phải một phán quyết thứ hai), cửa cũ bị từ chối 409 CASE_EXISTS và KHÔNG ghi gì. Chạy được cả khi T0 tắt. Buổi không có Case giữ hành vi cũ tới khi có T0.
 * Executor của Case truyền ctx và được miễn. Gọi dưới khoá hợp đồng, trước compare-and-set, ở biên của lõi phán quyết, nên mọi cửa (route, scripts, bất kỳ bên gọi nào sau này) đều được che.
 */
export async function assertNoCaseForOldDoor(tx: Tx, ctx: CaseDecisionCtx | undefined, sessionId: string): Promise<void> {
  if (ctx) return;
  // Hồ sơ ĐÓNG với NOT_A_DISPUTE để buổi vẫn DISPUTED; buổi đó được MỘT hồ sơ mới, nhưng cửa cũ một-admin vẫn bị từ chối cho nó (CASE_EXISTS).
  const open = await tx.disputeCase.findFirst({
    where: { sessionId, OR: [{ status: { notIn: ["REJECTED_INTAKE", "CLOSED"] } }, { status: "CLOSED", closeReason: "NOT_A_DISPUTE" }] },
    select: { id: true, status: true },
  });
  if (!open) return;
  throw execError(
    409,
    CASE_EXISTS,
    "Buổi này đã có hồ sơ khiếu nại (Case): chỉ phán quyết được qua hồ sơ, bốn mắt. Chưa ghi gì vào buổi, quyền buổi hay tiền",
    { details: { caseId: open.id, caseStatus: open.status } },
  );
}
