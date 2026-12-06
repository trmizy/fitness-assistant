/**
 * D65-B: ADMIN bốn mắt GIẢI QUYẾT số tiền đang GIỮ của MỘT buổi NO_SHOW.
 *
 * Tình huống: PT no-show mà sổ cái chưa từng trả khoản hoàn (payment-service sập / mất câu trả lời), rồi hợp đồng kết thúc trước khi trả được. Việc kết thúc GIỮ giá trị buổi trong pending của chính hợp đồng
 * (dòng tất toán PT_NO_SHOW_COMPENSATION thành UNCONFIRMED). Không gì trả được: phán quyết dispute chỉ nhận buổi DISPUTED, đường late-open cần một D77 và đang tắt cờ, và resolveUnconfirmedSessionMoney chưa có bên gọi.
 * Module này là bên gọi đó, cho đúng MỘT kết quả và MỘT buổi mỗi hành động.
 *
 * Nó là: đề xuất (admin A) -> duyệt (admin B, B != A, không ai là một bên của hợp đồng) -> resolveUnconfirmedSessionMoney(contractId, sessionId, "NOT_DELIVERED") SẴN CÓ, tức khoá UNRESOLVED_SESSION:<sessionId> sẵn có.
 * Tiền chỉ về client, chỉ từ pending đang giữ của chính hợp đồng đó; sổ cái tính.
 * Nó KHÔNG là: không nhận số tiền, kết quả, user id hay lô nào từ request (body controller strict); không nhánh DELIVERED; không hoàn tiền tự động; không dành cho buổi có dấu vết D77, có Case, có phán quyết hay tranh chấp;
 * không đụng compensatedSessions, no_show_quota_booked_at, ptAtFault hay usedSessions.
 *
 * Từ chối KHÔNG ghi gì (kể cả event): quyết định trước MỘT transaction ghi đề xuất / dấu duyệt. Thực thi tách khỏi duyệt và idempotent: duyệt lặp lại bởi người duyệt đã ghi TIẾP TỤC nó; sổ cái chống trùng theo khoá nên tiền
 * di chuyển một lần dù phát lại bao nhiêu lần. Sweep tất toán không bao giờ tự chạy dòng UNRESOLVED_SESSION của buổi D65-B (assessSettlementRow trong contract-payout chờ): một người tiếp tục nó.
 * Danh tính chỉ từ token. Cờ DISPUTE_CASE_D65B_RESOLUTION_ENABLED chặn mọi thao tác ghi (middleware route + ở đây).
 */
import { createHash } from "node:crypto";
import { logger } from "@gym-coach/shared";
import { Prisma, SessionSettlementKind, SessionSettlementStatus, SessionStatus } from "../generated/prisma";
import { prisma } from "../repositories/profile.repository";
import { sessionSettlementRepository } from "../repositories/session-settlement.repository";
import { contractRepository } from "../repositories/contract.repository";
import { withContractLock } from "./contract-lock";
import { checkApprover } from "./dispute-case/rules";
import { hasD77Trace } from "./dispute-case/execution-guard";
import { d65bResolutionEnabled } from "./dispute-case/flags";
import { isContractEnded, readLateOpenLedgerState, resolveUnconfirmedSessionMoney } from "./contract-payout.service";
import { paymentClient } from "../clients/payment.client";
import { authServiceClient } from "../clients/auth-service.client";
import { notificationService } from "./notification.service";
import { formatVnd } from "./pt-fault-session-wording";
import { assertNotSynthetic } from "./synthetic-guard.util";

export interface Actor {
  id: string;
  role: string;
}
type Tx = Prisma.TransactionClient;
type Db = Tx | typeof prisma;

const OUTCOME = "NOT_DELIVERED" as const; // the ONLY outcome of this path; not a parameter of anything
const unresolvedKey = (sessionId: string) => `UNRESOLVED_SESSION:${sessionId}`;

function err(status: number, code: string, message: string, details?: unknown): Error {
  return Object.assign(new Error(message), { status, code, ...(details === undefined ? {} : { details }) });
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const toJson = (v: unknown): Prisma.InputJsonValue => JSON.parse(JSON.stringify(v ?? null)) as Prisma.InputJsonValue;
const hashOf = (v: unknown) => createHash("sha256").update(JSON.stringify(v ?? {})).digest("hex");
const keyOf = (actor: Actor, action: string, scope: string, key?: string) => (key ? `${actor.id}:D65B:${action}:${scope}:${key}` : null);
const isUnique = (e: unknown, target: string) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002" && JSON.stringify(e.meta ?? {}).includes(target);

function assertEnabled() {
  if (!d65bResolutionEnabled()) throw err(409, "D65B_RESOLUTION_DISABLED", "Chức năng giải quyết khoản đang giữ của buổi PT vắng đang tắt");
}
function assertAdmin(a: Actor) {
  if (a.role !== "ADMIN") throw err(403, "ADMIN_ONLY", "Chỉ quản trị viên được thực hiện thao tác này");
}
/** Client và PT của hợp đồng không bao giờ được hành động trên nó, dù có vai ADMIN. Đọc từ DB, không bao giờ từ request. */
function assertNotParty(userId: string, c: { clientUserId: string; ptUserId: string }, who: string) {
  if (userId === c.clientUserId || userId === c.ptUserId) throw err(403, "CONFLICT_OF_INTEREST", `${who} là một bên của hợp đồng nên không được thực hiện thao tác này`);
}

// ── các lần đọc sổ cái (chỉ đọc; là QUAN SÁT lưu trong audit, không bao giờ là đầu vào của tiền) ──

export interface LedgerReading {
  readAt: string;
  contractEnded: boolean;
  price: string;
  totalSessions: number;
  /** one session's value = price / totalSessions */
  unit: string;
  ownPending: { pt: string; gym: string | null; platform: string };
  /** pt + gym + platform pending of THIS contract's transaction */
  pendingTotal: string;
  lateOperationExists: boolean;
  obligation: unknown;
}

async function readLedger(contractId: string, sessionId: string): Promise<LedgerReading> {
  let read: Awaited<ReturnType<typeof readLateOpenLedgerState>>;
  try {
    read = await readLateOpenLedgerState(contractId, sessionId);
  } catch (e) {
    throw err(503, "LEDGER_UNAVAILABLE", "Không đọc được sổ cái lúc này, hãy thử lại. Chưa ghi gì.", { cause: String((e as Error)?.message ?? e).slice(0, 200) });
  }
  if (!read) throw err(409, "CONTRACT_HAS_NO_PAYMENT", "Hợp đồng không có khoản thanh toán phía sau");
  const s = read.state;
  const pendingTotal = Number(s.ownPending.pt) + Number(s.ownPending.gym ?? 0) + Number(s.ownPending.platform);
  return {
    readAt: new Date().toISOString(),
    contractEnded: s.contractEnded,
    price: read.price,
    totalSessions: read.totalSessions,
    unit: (Number(read.price) / read.totalSessions).toFixed(2),
    ownPending: s.ownPending,
    pendingTotal: pendingTotal.toFixed(2),
    lateOperationExists: s.lateOperation.exists,
    obligation: s.obligation,
  };
}

/** Sổ cái phải đồng ý với hệ thống: việc kết thúc đã ghi, không có D77 của buổi này ở đó, và pending của chính hợp đồng giữ giá trị của một buổi. */
function assertLedgerAllows(l: LedgerReading) {
  if (!l.contractEnded) throw err(409, "LEDGER_NOT_ENDED", "Sổ cái chưa ghi nhận việc kết thúc hợp đồng, chưa giải quyết được");
  if (l.lateOperationExists || l.obligation) throw err(409, "SESSION_HAS_D77", "Sổ cái có khoản bồi thường đi muộn của buổi này: không dùng đường này");
  if (Number(l.pendingTotal) + 1 < Number(l.unit)) {
    throw err(409, "INSUFFICIENT_HELD_FUNDS", "Tiền đang giữ của hợp đồng không đủ một buổi: một người phải đối soát trước", { held: l.pendingTotal, needed: l.unit });
  }
}

// ── đánh giá: buổi này có phải thứ đường này được phép xử lý không? (chỉ DB user; gọi được trong transaction có khoá hợp đồng) ──

type SettlementRow = NonNullable<Awaited<ReturnType<typeof sessionSettlementRepository.findById>>>;
interface Assessed {
  sessionId: string;
  contractId: string;
  clientUserId: string;
  ptUserId: string;
  heldRow: SettlementRow;
  contract: { id: string; clientUserId: string; ptUserId: string; compensatedSessions: number; usedSessions: number };
  quota: { compensatedSessions: number; usedSessions: number; noShowQuotaBookedAt: string | null; ptAtFault: boolean };
}

async function assessDb(db: Db, sessionId: string, mode: "PROPOSE" | "EXECUTE"): Promise<Assessed> {
  const session = await db.session.findUnique({
    where: { id: sessionId },
    select: { id: true, status: true, contractId: true, resolvedBy: true, resolvedByCaseDecisionId: true, noShowQuotaBookedAt: true, ptAtFault: true },
  });
  if (!session) throw err(404, "SESSION_NOT_FOUND", "Không tìm thấy buổi tập");
  const contract = await contractRepository.findById(session.contractId, db as Tx);
  if (!contract) throw err(404, "CONTRACT_NOT_FOUND", "Không tìm thấy hợp đồng của buổi tập");
  if (!contract.paymentTransactionId) throw err(409, "CONTRACT_HAS_NO_PAYMENT", "Hợp đồng không có khoản thanh toán phía sau");
  if (!isContractEnded(contract)) throw err(409, "CONTRACT_NOT_ENDED", "Hợp đồng còn đang chạy: khoản tiền của buổi này chưa bị giữ");
  if (await sessionSettlementRepository.hasUnconfirmedTermination(contract.id, db as Tx)) {
    throw err(409, "CONTRACT_ENDING", "Việc kết thúc hợp đồng chưa được xác nhận xong, chưa giải quyết được");
  }
  if (session.status === SessionStatus.DISPUTED || session.status === SessionStatus.PT_NO_SHOW_REPORTED) {
    throw err(409, "SESSION_IN_DISPUTE", "Buổi tập đang bị khiếu nại: phải đi qua hồ sơ khiếu nại", { status: session.status });
  }
  if (session.status !== SessionStatus.NO_SHOW) throw err(409, "SESSION_NOT_NO_SHOW", "Chỉ áp dụng cho buổi PT vắng mặt (NO_SHOW)", { status: session.status });
  if (session.resolvedBy || session.resolvedByCaseDecisionId) throw err(409, "SESSION_WENT_THROUGH_DISPUTE", "Buổi tập đã được phán quyết: không dùng đường này");
  const anyCase = await db.disputeCase.findFirst({ where: { sessionId, status: { notIn: ["REJECTED_INTAKE", "CLOSED"] } }, select: { id: true, status: true } });
  if (anyCase) throw err(409, "CASE_EXISTS", "Buổi tập đã có hồ sơ khiếu nại: phải đi qua hồ sơ", { caseStatus: anyCase.status });
  if (await hasD77Trace(db as Tx, sessionId)) throw err(409, "SESSION_HAS_D77", "Buổi tập có khoản bồi thường đi muộn (D77): không dùng đường này");

  const heldRow = await db.sessionSettlement.findFirst({ where: { contractId: contract.id, sessionId, kind: SessionSettlementKind.PT_NO_SHOW_COMPENSATION } });
  if (!heldRow) throw err(409, "NO_HELD_ROW", "Buổi tập không có dòng bồi thường PT vắng mặt");
  if (heldRow.status !== SessionSettlementStatus.UNCONFIRMED) {
    throw err(409, "ROW_NOT_HELD", "Dòng bồi thường của buổi này không ở trạng thái đang giữ (UNCONFIRMED)", { status: heldRow.status });
  }
  const resolving = await db.sessionSettlement.findUnique({ where: { idempotencyKey: unresolvedKey(sessionId) } });
  if (resolving) {
    if (mode === "PROPOSE") throw err(409, "ALREADY_RESOLVING", "Buổi tập đã có bước giải quyết khoản giữ", { status: resolving.status });
    if (resolving.reason !== OUTCOME) throw err(409, "RESOLVED_OTHER_WAY", "Buổi tập đã được giải quyết theo hướng khác", { reason: resolving.reason });
    if (resolving.status === SessionSettlementStatus.SETTLED) throw err(409, "ROW_ALREADY_SETTLED", "Bước giải quyết đã hoàn tất");
  }
  return {
    sessionId,
    contractId: contract.id,
    clientUserId: contract.clientUserId,
    ptUserId: contract.ptUserId,
    heldRow,
    contract: { id: contract.id, clientUserId: contract.clientUserId, ptUserId: contract.ptUserId, compensatedSessions: contract.compensatedSessions, usedSessions: contract.usedSessions },
    quota: {
      compensatedSessions: contract.compensatedSessions,
      usedSessions: contract.usedSessions,
      noShowQuotaBookedAt: session.noShowQuotaBookedAt ? session.noShowQuotaBookedAt.toISOString() : null,
      ptAtFault: session.ptAtFault,
    },
  };
}

// ── event + helper ghi idempotent ──

interface EventInput {
  resolutionId: string;
  rowId: string;
  sessionId: string;
  contractId: string;
  action: string;
  actor: Actor;
  note?: string | null;
  payload?: unknown;
  idempotencyKey?: string | null;
}
const writeEvent = (db: Db, e: EventInput) =>
  db.d65bResolutionEvent.create({
    data: {
      resolutionId: e.resolutionId,
      settlementRowId: e.rowId,
      sessionId: e.sessionId,
      contractId: e.contractId,
      action: e.action,
      actorUserId: e.actor.id,
      actorRole: e.actor.role,
      note: e.note ?? null,
      payload: toJson(e.payload ?? null),
      idempotencyKey: e.idempotencyKey ?? null,
    },
  });

async function findReplay<T>(key: string | null, requestHash: string): Promise<(T & { replayed: true }) | null> {
  if (!key) return null;
  const prior = await prisma.d65bResolutionEvent.findUnique({ where: { idempotencyKey: key } });
  if (!prior) return null;
  const p = (prior.payload ?? {}) as { requestHash?: string; result?: T };
  if (p.requestHash !== requestHash) throw err(409, "IDEMPOTENCY_KEY_REUSED", "Khoá Idempotency-Key này đã được dùng cho một yêu cầu khác nội dung");
  return { ...(p.result as T), replayed: true };
}

// ── view ──

type Resolution = NonNullable<Awaited<ReturnType<typeof prisma.d65bResolution.findUnique>>>;
const statusOf = (r: Pick<Resolution, "approvedAt" | "outcome" | "rejectedAt">) => (r.rejectedAt ? "REJECTED" : r.outcome === "EXECUTED" ? "EXECUTED" : r.approvedAt ? "APPROVED_NOT_EXECUTED" : "PROPOSED");

const summaryOf = (r: Resolution) => ({
  id: r.id,
  sessionId: r.sessionId,
  contractId: r.contractId,
  status: statusOf(r),
  reason: r.reason,
  evidenceRefs: r.evidenceRefs,
  proposedBy: r.proposedBy,
  createdAt: r.createdAt,
  approvedBy: r.approvedBy,
  approvedAt: r.approvedAt,
  approvalReason: r.approvalReason,
  outcome: r.outcome,
  outcomeAt: r.outcomeAt,
  rejectedBy: r.rejectedBy,
  rejectedAt: r.rejectedAt,
  rejectionReason: r.rejectionReason,
});

/** The live (not rejected) proposal of a session, else the newest rejected one. */
const proposalOfSession = async (db: Db, sessionId: string) =>
  (await db.d65bResolution.findFirst({ where: { sessionId, rejectedAt: null } })) ?? (await db.d65bResolution.findFirst({ where: { sessionId }, orderBy: { createdAt: "desc" } }));

// ── bằng chứng: chỉ tham chiếu kiểm chứng được ──

export type EvidenceRef = { type: "EVIDENCE"; id: string; contentHash: string } | { type: "LEDGER_OP"; key: string };
interface VerifiedEvidence {
  canonical: string;
  type: EvidenceRef["type"];
  detail: Record<string, unknown>;
}
/**
 * Mọi tham chiếu phải trỏ tới thứ TỒN TẠI và thuộc buổi / hợp đồng NÀY: một dòng bằng chứng hồ sơ đã lưu (cùng buổi và hợp đồng, hash nội dung bằng hash được đưa) hoặc một thao tác sổ cái của giao dịch thanh toán của hợp đồng NÀY.
 * Văn bản tự do không được nhận. Ở đây không ghi gì; một tham chiếu không kiểm chứng được từ chối cả request (422, không ghi gì).
 */
async function verifyEvidence(refs: EvidenceRef[], sessionId: string, contractId: string, paymentTransactionId: string | null): Promise<VerifiedEvidence[]> {
  const out: VerifiedEvidence[] = [];
  const bad = (index: number, why: string): never => {
    throw err(422, "EVIDENCE_NOT_VERIFIABLE", `Tham chiếu bằng chứng thứ ${index + 1} không kiểm chứng được: ${why}`, { index, why });
  };
  for (const [i, ref] of refs.entries()) {
    if (ref.type === "EVIDENCE") {
      if (!UUID_RE.test(ref.id)) bad(i, "mã bằng chứng không hợp lệ");
      const ev = await prisma.disputeCaseEvidence.findUnique({ where: { id: ref.id }, select: { id: true, scopeSessionId: true, scopeContractId: true, contentHash: true, source: true, subject: true, capturedAt: true } });
      if (!ev || ev.scopeSessionId !== sessionId || ev.scopeContractId !== contractId) bad(i, "không có bằng chứng này cho buổi tập / hợp đồng này");
      if (ev!.contentHash !== ref.contentHash) bad(i, "mã băm nội dung không khớp với bằng chứng đã lưu");
      out.push({ canonical: `EVIDENCE:${ev!.id}:${ev!.contentHash}`, type: "EVIDENCE", detail: { id: ev!.id, contentHash: ev!.contentHash, source: ev!.source, subject: ev!.subject, capturedAt: ev!.capturedAt } });
    } else {
      let rec: Awaited<ReturnType<typeof paymentClient.lookupLedgerOperation>>;
      try {
        rec = await paymentClient.lookupLedgerOperation(ref.key);
      } catch {
        throw err(503, "LEDGER_UNAVAILABLE", "Không đọc được sổ cái để kiểm chứng tham chiếu. Chưa ghi gì.");
      }
      if (!rec) bad(i, "sổ cái không có thao tác với khoá này");
      if (!paymentTransactionId || rec!.transactionId !== paymentTransactionId) bad(i, "thao tác sổ cái không thuộc giao dịch thanh toán của hợp đồng này");
      out.push({ canonical: `LEDGER_OP:${ref.key}`, type: "LEDGER_OP", detail: { key: ref.key, kind: rec!.kind, createdAt: rec!.createdAt } });
    }
  }
  if (new Set(out.map((o) => o.canonical)).size !== out.length) throw err(422, "EVIDENCE_NOT_VERIFIABLE", "Tham chiếu bằng chứng bị lặp", { why: "duplicate" });
  return out;
}

export interface ExecutionResult {
  status: "EXECUTED" | "NOT_EXECUTED";
  code?: string;
  message?: string;
  creditedToClient?: string;
  replayed?: boolean;
}

/** Điều hệ thống biết về một buổi lúc này, chỉ đọc: đường này có được hành động trên nó không, và kết quả đọc sổ cái. Không ghi gì. */
async function previewSession(sessionId: string) {
  let assessment: { eligible: boolean; code?: string; message?: string } = { eligible: true };
  let ledger: LedgerReading | null = null;
  const resolution = await proposalOfSession(prisma, sessionId);
  try {
    await assessDb(prisma, sessionId, resolution && !resolution.rejectedAt ? "EXECUTE" : "PROPOSE");
  } catch (e: any) {
    assessment = { eligible: false, code: e?.code ?? "ASSESSMENT_FAILED", message: String(e?.message ?? e).slice(0, 300) };
  }
  const session = await prisma.session.findUnique({ where: { id: sessionId }, select: { contractId: true, status: true } });
  if (session) {
    try {
      ledger = await readLedger(session.contractId, sessionId);
      if (assessment.eligible) assertLedgerAllows(ledger);
    } catch (e: any) {
      if (assessment.eligible) assessment = { eligible: false, code: e?.code ?? "LEDGER_CHECK_FAILED", message: String(e?.message ?? e).slice(0, 300) };
    }
  }
  return { sessionId, sessionStatus: session?.status ?? null, assessment, ledger, resolution: resolution ? summaryOf(resolution) : null };
}

// ── service ──

export const d65bResolutionService = {
  // ── reads (open even when the flag is off) ──
  async list(actor: Actor, opts: { limit?: number } = {}) {
    assertAdmin(actor);
    const rows = await prisma.d65bResolution.findMany({ orderBy: { createdAt: "desc" }, take: Math.min(Math.max(opts.limit ?? 50, 1), 200) });
    return { items: rows.map(summaryOf) };
  },

  async get(actor: Actor, id: string) {
    assertAdmin(actor);
    if (!UUID_RE.test(id)) throw err(404, "RESOLUTION_NOT_FOUND", "Không tìm thấy đề xuất");
    const r = await prisma.d65bResolution.findUnique({ where: { id }, include: { events: { orderBy: { createdAt: "asc" } } } });
    if (!r) throw err(404, "RESOLUTION_NOT_FOUND", "Không tìm thấy đề xuất");
    const row = await prisma.sessionSettlement.findUnique({ where: { id: r.settlementRowId }, select: { status: true, lastError: true } });
    const resolving = await prisma.sessionSettlement.findUnique({ where: { idempotencyKey: unresolvedKey(r.sessionId) }, select: { status: true, reason: true, attempts: true, lastError: true } });
    return {
      ...summaryOf(r),
      clientUserId: r.clientUserId,
      ptUserId: r.ptUserId,
      /** ledger reading when the proposal was made, and after the execution (null until executed) */
      ledgerBefore: r.ledgerBefore,
      ledgerAfter: r.ledgerAfter,
      heldRowStatus: row?.status ?? null,
      resolutionRowStatus: resolving?.status ?? null,
      resolutionRowError: resolving?.lastError ? String(resolving.lastError).slice(0, 300) : null,
      history: r.events.map((e) => ({ at: e.createdAt, action: e.action, actor: e.actorUserId, role: e.actorRole, note: e.note, payload: (e.payload as { detail?: unknown } | null)?.detail ?? null })),
    };
  },

  /** Eligibility preview of ONE session + its proposal if any. Read-only. */
  async getBySession(actor: Actor, sessionId: string) {
    assertAdmin(actor);
    return previewSession(sessionId);
  },

  // ── propose ──
  async propose(actor: Actor, sessionId: string, b: { reason: string; evidenceRefs: EvidenceRef[] }, idempotencyKey?: string) {
    assertEnabled();
    assertAdmin(actor);
    const fk = keyOf(actor, "PROPOSED", sessionId, idempotencyKey);
    const requestHash = hashOf(b);
    const replay = await findReplay<ReturnType<typeof summaryOf>>(fk, requestHash);
    if (replay) return replay;

    // refusals first: nothing is written until every check passed
    const head = await prisma.session.findUnique({ where: { id: sessionId }, select: { contractId: true } });
    if (!head) throw err(404, "SESSION_NOT_FOUND", "Không tìm thấy buổi tập");
    const c0 = await contractRepository.findById(head.contractId);
    if (!c0) throw err(404, "CONTRACT_NOT_FOUND", "Không tìm thấy hợp đồng của buổi tập");
    assertNotSynthetic(c0);
    assertNotParty(actor.id, c0, "Người đề xuất");
    await assessDb(prisma, sessionId, "PROPOSE"); // the system's own facts first (specific codes), then the ledger
    const ledgerBefore = await readLedger(head.contractId, sessionId);
    assertLedgerAllows(ledgerBefore);
    const verified = await verifyEvidence(b.evidenceRefs, sessionId, head.contractId, c0.paymentTransactionId ?? null);

    try {
      return await withContractLock(head.contractId, async (tx) => {
        const a = await assessDb(tx, sessionId, "PROPOSE");
        assertNotParty(actor.id, a.contract, "Người đề xuất");
        const existing = await tx.d65bResolution.findFirst({ where: { sessionId, rejectedAt: null } });
        if (existing) throw err(409, "PROPOSAL_ALREADY_EXISTS", "Buổi tập này đã có đề xuất (mỗi buổi chỉ một lần)", { resolutionId: existing.id, status: statusOf(existing) });
        const created = await tx.d65bResolution.create({
          data: {
            sessionId,
            contractId: a.contractId,
            settlementRowId: a.heldRow.id,
            clientUserId: a.clientUserId,
            ptUserId: a.ptUserId,
            reason: b.reason,
            evidenceRefs: verified.map((v) => v.canonical),
            proposedBy: actor.id,
            ledgerBefore: toJson({ ledger: ledgerBefore, quota: a.quota, heldRowStatus: a.heldRow.status }),
          },
        });
        const result = summaryOf(created);
        await writeEvent(tx, {
          resolutionId: created.id,
          rowId: a.heldRow.id,
          sessionId,
          contractId: a.contractId,
          action: "PROPOSED",
          actor,
          note: b.reason,
          idempotencyKey: fk,
          payload: { requestHash, result, detail: { evidenceRefs: verified.map((v) => v.canonical), evidenceVerified: verified.map((v) => v.detail), ledgerBefore, quota: a.quota } },
        });
        return result;
      });
    } catch (e) {
      if (fk && isUnique(e, "idempotency_key")) {
        const again = await findReplay<ReturnType<typeof summaryOf>>(fk, requestHash);
        if (again) return again;
      }
      if (isUnique(e, "session_id") || isUnique(e, "settlement_row_id") || isUnique(e, "d65b_one_live")) throw err(409, "PROPOSAL_ALREADY_EXISTS", "Buổi tập này đã có đề xuất (mỗi buổi chỉ một lần)");
      throw e;
    }
  },

  // ── reject (four eyes; never moves money; never touches an approval) ──
  async reject(actor: Actor, id: string, b: { reason: string; conflictOfInterestDeclaredNone: boolean }, idempotencyKey?: string) {
    assertEnabled();
    assertAdmin(actor);
    if (!UUID_RE.test(id)) throw err(404, "RESOLUTION_NOT_FOUND", "Không tìm thấy đề xuất");
    const r0 = await prisma.d65bResolution.findUnique({ where: { id } });
    if (!r0) throw err(404, "RESOLUTION_NOT_FOUND", "Không tìm thấy đề xuất");
    const contract = await contractRepository.findById(r0.contractId);
    if (!contract) throw err(404, "CONTRACT_NOT_FOUND", "Không tìm thấy hợp đồng");
    assertNotSynthetic(contract);
    assertNotParty(actor.id, contract, "Người từ chối");
    if (actor.id === r0.proposedBy) throw err(403, "SELF_REJECT_FORBIDDEN", "Người đề xuất không được tự từ chối đề xuất của mình (cần người thứ hai)");
    if (b.conflictOfInterestDeclaredNone !== true) throw err(403, "CONFLICT_OF_INTEREST", "Người từ chối phải khai báo không có xung đột lợi ích");
    const fk = keyOf(actor, "REJECTED", id, idempotencyKey);
    const requestHash = hashOf(b);
    const prior = await findReplay<ReturnType<typeof summaryOf>>(fk, requestHash);
    if (prior) return prior;
    if (r0.rejectedAt) {
      if (r0.rejectedBy === actor.id) return { ...summaryOf(r0), replayed: true };
      throw err(409, "PROPOSAL_ALREADY_REJECTED", "Đề xuất này đã bị người khác từ chối");
    }
    try {
      return await withContractLock(r0.contractId, async (tx) => {
        const won = await tx.d65bResolution.updateMany({ where: { id, approvedAt: null, rejectedAt: null }, data: { rejectedBy: actor.id, rejectedAt: new Date(), rejectionReason: b.reason } });
        if (won.count !== 1) throw err(409, "PROPOSAL_NOT_REJECTABLE", "Đề xuất đã được duyệt hoặc đã đóng, không từ chối được");
        const result = summaryOf(await tx.d65bResolution.findUniqueOrThrow({ where: { id } }));
        await writeEvent(tx, {
          resolutionId: id,
          rowId: r0.settlementRowId,
          sessionId: r0.sessionId,
          contractId: r0.contractId,
          action: "REJECTED",
          actor,
          note: b.reason,
          idempotencyKey: fk,
          payload: { requestHash, result, detail: { proposedBy: r0.proposedBy, conflictOfInterestDeclaredNone: true, moneyMoved: false } },
        });
        return result;
      });
    } catch (e) {
      if (fk && isUnique(e, "idempotency_key")) {
        const again = await findReplay<ReturnType<typeof summaryOf>>(fk, requestHash);
        if (again) return again;
      }
      throw e;
    }
  },

  // ── handover: another non-party ADMIN finishes an APPROVED proposal when its approver is gone ──
  async handover(actor: Actor, id: string, b: { reason: string; conflictOfInterestDeclaredNone: boolean }) {
    assertEnabled();
    assertAdmin(actor);
    if (!UUID_RE.test(id)) throw err(404, "RESOLUTION_NOT_FOUND", "Không tìm thấy đề xuất");
    const r0 = await prisma.d65bResolution.findUnique({ where: { id } });
    if (!r0) throw err(404, "RESOLUTION_NOT_FOUND", "Không tìm thấy đề xuất");
    if (r0.rejectedAt) throw err(409, "PROPOSAL_REJECTED", "Đề xuất này đã bị từ chối");
    if (!r0.approvedAt || !r0.approvedBy) throw err(409, "NOT_APPROVED", "Đề xuất chưa được duyệt: không có gì để chạy tiếp");
    const contract = await contractRepository.findById(r0.contractId);
    if (!contract) throw err(404, "CONTRACT_NOT_FOUND", "Không tìm thấy hợp đồng");
    assertNotParty(actor.id, contract, "Người tiếp quản");
    if (actor.id === r0.proposedBy) throw err(403, "SELF_APPROVAL_FORBIDDEN", "Người đề xuất không được tiếp quản việc chạy tiếp (cần quản trị viên thứ ba)");
    if (b.conflictOfInterestDeclaredNone !== true) throw err(403, "CONFLICT_OF_INTEREST", "Người tiếp quản phải khai báo không có xung đột lợi ích");
    if (r0.outcome !== "EXECUTED" && actor.id !== r0.approvedBy) await assertApproverGone(r0.approvedBy);
    // audit (chỉ ghi thêm): ai tiếp quản từ ai và vì sao, một lần cho mỗi (đề xuất, người thực thi mới); chính dấu duyệt không bao giờ bị đổi
    await writeEvent(prisma, {
      resolutionId: id,
      rowId: r0.settlementRowId,
      sessionId: r0.sessionId,
      contractId: r0.contractId,
      action: "HANDED_OVER",
      actor,
      note: b.reason,
      idempotencyKey: `D65B:HANDOVER:${id}:${actor.id}`,
      payload: { detail: { previousApprover: r0.approvedBy, conflictOfInterestDeclaredNone: true } },
    }).catch((e) => {
      if (!isUnique(e, "idempotency_key")) throw e;
    });
    const execution = await execute(actor, id);
    return { ...summaryOf(await prisma.d65bResolution.findUniqueOrThrow({ where: { id } })), execution, handedOver: true };
  },

  // ── approve (+ resume) ──
  async approve(actor: Actor, id: string, b: { reason: string; conflictOfInterestDeclaredNone: boolean }, idempotencyKey?: string) {
    assertEnabled();
    assertAdmin(actor);
    if (!UUID_RE.test(id)) throw err(404, "RESOLUTION_NOT_FOUND", "Không tìm thấy đề xuất");
    const r0 = await prisma.d65bResolution.findUnique({ where: { id } });
    if (!r0) throw err(404, "RESOLUTION_NOT_FOUND", "Không tìm thấy đề xuất");
    const contract = await contractRepository.findById(r0.contractId);
    if (!contract) throw err(404, "CONTRACT_NOT_FOUND", "Không tìm thấy hợp đồng");
    assertNotSynthetic(contract);

    if (r0.rejectedAt) throw err(409, "PROPOSAL_REJECTED", "Đề xuất này đã bị từ chối");
    // duyệt lặp lại bởi người duyệt ĐÃ GHI là TIẾP TỤC việc thực thi (idempotent); người khác bị từ chối
    if (r0.approvedAt) {
      if (r0.approvedBy !== actor.id) throw err(409, "PROPOSAL_ALREADY_APPROVED", "Đề xuất này đã được người khác duyệt");
      assertNotParty(actor.id, contract, "Người duyệt");
      const execution = await execute(actor, r0.id);
      return { ...summaryOf((await prisma.d65bResolution.findUniqueOrThrow({ where: { id } }))), execution, resumed: true };
    }

    const verdict = checkApprover({
      approverId: actor.id,
      approverRole: actor.role,
      proposerId: r0.proposedBy,
      investigatorId: null,
      clientUserId: contract.clientUserId,
      ptUserId: contract.ptUserId,
      conflictOfInterestDeclaredNone: b.conflictOfInterestDeclaredNone,
    });
    if (!verdict.ok) throw err(verdict.status, verdict.code, verdict.message);
    // the system's facts and the ledger must still agree (re-checked now, not trusted from the proposal)
    await assessDb(prisma, r0.sessionId, "PROPOSE");
    const ledgerAtApproval = await readLedger(r0.contractId, r0.sessionId);
    assertLedgerAllows(ledgerAtApproval);

    const fk = keyOf(actor, "APPROVED", id, idempotencyKey);
    const requestHash = hashOf(b);
    const prior = await findReplay<ReturnType<typeof summaryOf>>(fk, requestHash);
    if (prior) return prior;

    try {
      await withContractLock(r0.contractId, async (tx) => {
        const a = await assessDb(tx, r0.sessionId, "PROPOSE"); // nothing has started: no UNRESOLVED row yet
        assertNotParty(actor.id, a.contract, "Người duyệt");
        const won = await tx.d65bResolution.updateMany({
          where: { id, approvedAt: null, outcome: null },
          data: { approvedBy: actor.id, approvedAt: new Date(), approvalReason: b.reason },
        });
        if (won.count !== 1) throw err(409, "PROPOSAL_ALREADY_APPROVED", "Đề xuất này đã được duyệt");
        await writeEvent(tx, {
          resolutionId: id,
          rowId: r0.settlementRowId,
          sessionId: r0.sessionId,
          contractId: r0.contractId,
          action: "APPROVED",
          actor,
          note: b.reason,
          idempotencyKey: fk,
          payload: { requestHash, result: { id, approved: true }, detail: { proposedBy: r0.proposedBy, conflictOfInterestDeclaredNone: true, ledgerAtApproval, quota: a.quota } },
        });
      });
    } catch (e: any) {
      // the SAME admin pressing twice: the second press resumes instead of failing
      if (e?.code === "PROPOSAL_ALREADY_APPROVED") {
        const cur = await prisma.d65bResolution.findUnique({ where: { id } });
        if (cur?.approvedBy === actor.id) {
          const execution = await execute(actor, id);
          return { ...summaryOf(await prisma.d65bResolution.findUniqueOrThrow({ where: { id } })), execution, resumed: true };
        }
      }
      if (fk && isUnique(e, "idempotency_key")) {
        const again = await findReplay<ReturnType<typeof summaryOf>>(fk, requestHash);
        if (again) return again;
      }
      throw e;
    }
    const execution = await execute(actor, id);
    return { ...summaryOf(await prisma.d65bResolution.findUniqueOrThrow({ where: { id } })), execution };
  },
};

/** Người duyệt phải CHẮC CHẮN đã mất tư cách: auth-service nói tài khoản không tồn tại, không phải ADMIN, hoặc không hoạt động. auth-service không tới được = từ chối (fail-closed). */
async function assertApproverGone(approverId: string): Promise<void> {
  let user: { role?: string; isActive?: boolean } | undefined;
  try {
    const { data } = await authServiceClient.internalGet(`/auth/internal/users/${encodeURIComponent(approverId)}`, { timeoutMs: 3000 });
    user = data?.user;
  } catch (e: any) {
    if (e?.response?.status === 404) return;
    throw err(503, "ACCOUNT_LOOKUP_UNAVAILABLE", "Không kiểm tra được tài khoản người duyệt lúc này, hãy thử lại. Chưa ghi gì.");
  }
  if (!user || user.role !== "ADMIN" || user.isActive === false) return;
  throw err(409, "APPROVER_STILL_ACTIVE", "Người duyệt vẫn là quản trị viên đang hoạt động: chính họ chạy tiếp");
}

// ── thực thi: sau dấu duyệt; ngoài mọi khoá và transaction quanh lời gọi HTTP ──

async function execute(actor: Actor, id: string): Promise<ExecutionResult> {
  const r = await prisma.d65bResolution.findUniqueOrThrow({ where: { id } });
  const base = { resolutionId: id, rowId: r.settlementRowId, sessionId: r.sessionId, contractId: r.contractId, actor };
  if (!r.approvedAt) throw err(409, "NOT_APPROVED", "Đề xuất chưa được duyệt");
  if (r.outcome === "EXECUTED") return { status: "EXECUTED", replayed: true, creditedToClient: (r.ledgerAfter as { creditedToClient?: string } | null)?.creditedToClient };

  const held = await prisma.sessionSettlement.findUnique({ where: { id: r.settlementRowId } });
  const resolving = await prisma.sessionSettlement.findUnique({ where: { idempotencyKey: unresolvedKey(r.sessionId) } });
  const alreadyDone = held?.status === SessionSettlementStatus.SETTLED && resolving?.status === SessionSettlementStatus.SETTLED && resolving.reason === OUTCOME;

  let ledgerBefore: LedgerReading | null = null;
  if (!alreadyDone) {
    // tiền đề được kiểm lại lúc thực thi (một Case có thể đã được mở từ lần duyệt): từ chối ở đây ghi một event BLOCKED (lần duyệt tồn tại)
    try {
      await withContractLock(r.contractId, (tx) => assessDb(tx, r.sessionId, "EXECUTE"));
      ledgerBefore = await readLedger(r.contractId, r.sessionId);
      // tiếp tục sau khi mất câu trả lời: sổ cái có thể đã làm rồi (pending đã giảm), khi đó khoá phát lại và không trả thêm gì
      const done = await paymentClient.lookupLedgerOperation(unresolvedKey(r.sessionId)).catch(() => undefined);
      if (!done) assertLedgerAllows(ledgerBefore);
    } catch (e: any) {
      // chỉ việc TỪ CHỐI tiền đề mới được audit (409); "không đọc được sổ cái" (503) không nói gì về tiền đề
      if (e?.status === 409) await writeEvent(prisma, { ...base, action: "EXECUTION_BLOCKED", note: String(e?.message ?? e).slice(0, 300), payload: { detail: { code: e?.code ?? null } } }).catch(() => {});
      throw e;
    }
    await writeEvent(prisma, { ...base, action: "EXECUTION_STARTED", payload: { detail: { ledgerBefore } } });
    let answer: Awaited<ReturnType<typeof resolveUnconfirmedSessionMoney>> | { state: "THREW"; error: string };
    try {
      answer = await resolveUnconfirmedSessionMoney(r.contractId, r.sessionId, OUTCOME);
    } catch (e) {
      answer = { state: "THREW", error: String((e as Error)?.message ?? e).slice(0, 300) };
    }
    const settled = answer.state === "SETTLED" || answer.state === "ALREADY_SETTLED";
    if (!settled) {
      const code = `LEDGER_${answer.state}`;
      await writeEvent(prisma, { ...base, action: "EXECUTION_FAILED", note: code, payload: { detail: { state: answer.state, error: (answer as { error?: string }).error ?? null } } });
      logger.warn({ message: "[D65B] execution did not confirm - the held row stays UNCONFIRMED, nothing is marked paid", resolutionId: id, state: answer.state });
      return { status: "NOT_EXECUTED", code, message: "Chưa xác nhận được khoản hoàn từ sổ cái. Khoản vẫn đang giữ, chưa ghi đã hoàn. Duyệt lại cùng đề xuất để chạy tiếp." };
    }
  }
  return finalize(actor, r, ledgerBefore);
}

/** Khoản ghi có ở sổ cái đã được XÁC NHẬN (thao tác đã lưu của khoá nói gì đã di chuyển): chỉ lúc này kết quả mới được đóng dấu và client được báo. */
async function finalize(actor: Actor, r: Resolution, ledgerBefore: LedgerReading | null): Promise<ExecutionResult> {
  const base = { resolutionId: r.id, rowId: r.settlementRowId, sessionId: r.sessionId, contractId: r.contractId, actor };
  const op = await paymentClient.lookupLedgerOperation(unresolvedKey(r.sessionId)).catch(() => null);
  const moved = (op?.result as { moved?: { client?: string; pt?: string; gym?: string; platform?: string } } | undefined)?.moved;
  const credited = moved?.client !== undefined ? Number(moved.client) : NaN;
  if (!op || !Number.isFinite(credited) || credited <= 0) {
    await writeEvent(prisma, { ...base, action: "EXECUTION_NO_CREDIT", note: "Sổ cái không xác nhận khoản hoàn cho khách", payload: { detail: { operationFound: !!op, moved: moved ?? null } } });
    return { status: "NOT_EXECUTED", code: "LEDGER_CREDIT_NOT_CONFIRMED", message: "Sổ cái chưa xác nhận khoản hoàn cho khách. Chưa ghi đã hoàn." };
  }
  let after: LedgerReading | null = null;
  try {
    after = await readLedger(r.contractId, r.sessionId);
  } catch {
    after = null;
  }
  const before = ledgerBefore ?? ((r.ledgerBefore as { ledger?: LedgerReading } | null)?.ledger ?? null);
  const ledgerAfter = {
    ledger: after,
    creditedToClient: credited.toFixed(2),
    moved,
    operationKey: unresolvedKey(r.sessionId),
    pendingBefore: before?.pendingTotal ?? null,
    pendingAfter: after?.pendingTotal ?? null,
  };
  const session = await prisma.session.findUnique({ where: { id: r.sessionId }, select: { noShowQuotaBookedAt: true, ptAtFault: true } });
  const c = await prisma.contract.findUnique({ where: { id: r.contractId }, select: { compensatedSessions: true, usedSessions: true } });
  const won = await prisma.d65bResolution.updateMany({
    where: { id: r.id, outcome: null, approvedAt: { not: null } },
    data: { outcome: "EXECUTED", outcomeAt: new Date(), ledgerAfter: toJson({ ...ledgerAfter, quotaAfter: { compensatedSessions: c?.compensatedSessions, usedSessions: c?.usedSessions, noShowQuotaBookedAt: session?.noShowQuotaBookedAt ?? null, ptAtFault: session?.ptAtFault } }) },
  });
  if (won.count === 1) {
    await writeEvent(prisma, { ...base, action: "EXECUTED", note: "Đã hoàn khoản đang giữ cho khách qua sổ cái", payload: { detail: ledgerAfter } });
    await notificationService
      .create({
        userId: r.clientUserId,
        text: `Đã hoàn ${formatVnd(credited.toFixed(2))}đ vào ví cho buổi tập huấn luyện viên vắng mặt (khoản đang giữ đã được quản trị viên đối soát).`,
        eventType: "SESSION_DISPUTE_RESOLVED",
        entityType: "SESSION",
        entityId: r.sessionId,
        link: "/client/wallet",
      })
      .catch(() => {});
  }
  return { status: "EXECUTED", creditedToClient: credited.toFixed(2) };
}
