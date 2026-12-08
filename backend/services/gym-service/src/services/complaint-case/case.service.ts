import { Prisma } from '../../generated/prisma';
import { prisma } from '../../repositories/prisma';
import { authClient } from '../../clients/auth.client';
import { userClient } from '../../clients/user.client';
import { contentHashOf } from './canonical';
import { caseError, forbiddenRole, notFoundCase, notInvestigator, versionConflict } from './errors';
import { gymCaseEnabled, replacementEnabled } from './flags';
import { replacedApprovalIds } from './decision-replacement.service';
import { assertNotSynthetic } from '../synthetic-guard';
import { isMembershipUsableAtGym, membershipUsableAtGymWhere } from '../membership-eligibility.service';
import { resolveDisplayNamesBatch } from '../display-name.service';
import {
  INVESTIGATION_STATUSES,
  PARTY_SUBMIT_STATUSES,
  TERMINAL_STATUSES,
  canTransition,
  canTransitionManually,
  changeAcknowledged,
  checkApprover,
  closureOf,
  deriveFinancialView,
  diffAgainstSnapshot,
  evidenceVisibleTo,
  hasMoneyExit,
  hasPaymentStep,
  isRefundOutcome,
  memberFinancialView,
  memberProgressLabel,
  appealOutcomeAfterRefund,
  outcomeFor,
  outcomeLabelVi,
  supplementaryRefundAmount,
  statementVisibleTo,
  viewerKind,
  appealWindow,
  unusedValueAt,
  slaOf,
  verificationLabelVi,
  verificationOf,
  type AppealResult,
  type CaseClass,
  type CaseStatus,
  type FindingKind,
  type Outcome,
  type PaymentObservation,
  type SnapshotEntry,
} from './rules';

/**
 * HỒ SƠ KHIẾU NẠI GYM (Dispute V2.1 Slice 3) — quy trình điều tra / quyết định đặt trên GymComplaint
 * (docs/DISPUTE_CASE_DESIGN_V2_1.md).
 *
 * File này GHI NHẬN và QUYẾT ĐỊNH; thứ duy nhất THỰC THI là execution.service.ts (cửa ra tiền vẫn là
 * membershipService.refundByAdmin).
 * Đồng thời: mọi thay đổi đều SELECT ... FOR UPDATE dòng case, vẫn đổi status qua compare-and-swap trên (id, version,
 * status) và ghi GymCaseEvent của nó trong CÙNG transaction. Danh tính là một tham số (`Actor`, token đã xác minh) —
 * không gì ở đây đọc user id từ body. Mọi lần GHI bị từ chối (409 GYM_CASE_DISABLED) trừ khi cờ fail-closed đang có
 * hiệu lực (flags.ts).
 */
export interface Actor {
  id: string;
  role: string;
}

export type Tx = Prisma.TransactionClient;
export type Db = Tx | typeof prisma;
export type CaseRow = Prisma.GymComplaintCaseGetPayload<{}>;

export const toJson = (v: unknown): Prisma.InputJsonValue => JSON.parse(JSON.stringify(v ?? null));
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const requireUuid = (id: string) => {
  if (!UUID_RE.test(id)) throw notFoundCase();
};
export const assertAdmin = (a: Actor) => {
  if (a.role !== 'ADMIN') throw forbiddenRole();
};
export const assertEnabled = () => {
  if (!gymCaseEnabled()) {
    throw caseError(409, 'GYM_CASE_DISABLED', 'Lớp hồ sơ khiếu nại phòng gym đang tắt (chỉ bật được trong môi trường kiểm thử cô lập)');
  }
};
export const assertInvestigator = (a: Actor, c: CaseRow) => {
  assertAdmin(a);
  if (!c.investigatorId || c.investigatorId !== a.id) throw notInvestigator();
};
export const stateNotAllowed = (c: { status: string }, allowed: readonly string[]) =>
  caseError(409, 'CASE_STATE_NOT_ALLOWED', 'Trạng thái hiện tại của hồ sơ không cho phép thao tác này', { status: c.status, allowed });

/** Kiểm bên liên quan cần chủ của gym: admin CHÍNH LÀ người báo cáo hoặc chủ của gym thì không được xử lý / quyết định case. */
/**
 * Q31: mọi user có quan hệ nhân viên / chủ THẬT với gym, đọc từ schema thật: Gym.ownerId, chủ brand của gym
 * (GymBrand.ownerId), và mọi GymPartnerAccount (OWNER / MANAGER / RECEPTIONIST / ACCOUNTANT, mọi status trừ REVOKED)
 * của partner sở hữu brand hoặc có tài khoản owner là chủ của gym. Cố ý ở cấp brand: một MANAGER được gán chi nhánh
 * khác của cùng brand vẫn là "có liên quan tới brand".
 */
export async function gymLinkedUserIds(db: Db, gymId: string): Promise<string[]> {
  const gym = await db.gym.findUnique({ where: { id: gymId }, select: { ownerId: true, brandId: true } });
  if (!gym) return [];
  const ids = new Set<string>();
  if (gym.ownerId) ids.add(gym.ownerId);
  if (gym.brandId) {
    const brand = await db.gymBrand.findUnique({ where: { id: gym.brandId }, select: { ownerId: true } });
    if (brand?.ownerId) ids.add(brand.ownerId);
  }
  const partnerIds = new Set<string>();
  if (gym.brandId) for (const p of await db.gymPartner.findMany({ where: { brandId: gym.brandId }, select: { id: true } })) partnerIds.add(p.id);
  for (const a of await db.gymPartnerAccount.findMany({ where: { userId: gym.ownerId }, select: { partnerId: true } })) partnerIds.add(a.partnerId);
  if (partnerIds.size) {
    const accounts = await db.gymPartnerAccount.findMany({ where: { partnerId: { in: [...partnerIds] }, status: { not: 'REVOKED' } }, select: { userId: true } });
    for (const a of accounts) ids.add(a.userId);
  }
  return [...ids];
}

async function partyIds(db: Db, c: { gymId: string; reporterUserId: string }) {
  const gym = await db.gym.findUnique({ where: { id: c.gymId }, select: { ownerId: true } });
  return { reporterUserId: c.reporterUserId, gymOwnerId: gym?.ownerId ?? null, linkedUserIds: await gymLinkedUserIds(db, c.gymId) };
}
export async function assertNotParty(db: Db, c: { gymId: string; reporterUserId: string }, userId: string) {
  const p = await partyIds(db, c);
  if (userId === p.reporterUserId || (p.gymOwnerId && userId === p.gymOwnerId) || p.linkedUserIds.includes(userId)) {
    throw caseError(403, 'CONFLICT_OF_INTEREST', 'Quản trị viên là một bên của vụ việc nên không được tham gia xử lý');
  }
}

/** F7 + quy tắc người điều tra: đích phải là admin THẬT, ACTIVE theo auth-service (fail closed: không liên lạc được = 503, không bao giờ "cứ cho là admin"). */
export async function assertRealAdmin(userId: string, selfActor?: Actor): Promise<void> {
  if (selfActor && selfActor.id === userId && selfActor.role === 'ADMIN') return; // the verified token already says so
  let user: { role: string; isActive: boolean } | null = null;
  try {
    user = await authClient.getUser(userId);
  } catch (e: any) {
    if (e?.response?.status === 404) throw caseError(400, 'ADMIN_NOT_FOUND', 'Không tìm thấy quản trị viên này');
    throw caseError(503, 'AUTH_UNAVAILABLE', 'Chưa kiểm tra được tài khoản quản trị viên (dịch vụ xác thực không phản hồi). Vui lòng thử lại sau');
  }
  if (!user) throw caseError(400, 'ADMIN_NOT_FOUND', 'Không tìm thấy quản trị viên này');
  if (user.role !== 'ADMIN' || user.isActive === false) throw caseError(400, 'NOT_AN_ADMIN', 'Người được chọn không phải là quản trị viên đang hoạt động');
}

function summary(c: CaseRow) {
  return {
    id: c.id,
    complaintId: c.complaintId,
    gymId: c.gymId,
    membershipId: c.membershipId,
    caseClass: c.caseClass,
    status: c.status,
    execStatus: c.execStatus,
    escalated: c.escalated,
    investigatorId: c.investigatorId,
    version: c.version,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  };
}

// ── Lớp bọc thay đổi: khóa, CAS, sự kiện, idempotency ──

export interface Ctx {
  tx: Tx;
  actor: Actor;
  transitions: Array<{ from: CaseStatus; to: CaseStatus; note?: string }>;
}
interface Outcome_<T> {
  caseId: string;
  result: T;
  note?: string;
  detail?: unknown;
}

export async function lockCase(tx: Tx, caseId: string): Promise<CaseRow> {
  requireUuid(caseId);
  await tx.$queryRaw`SELECT id FROM gym_complaint_cases WHERE id = ${caseId}::uuid FOR UPDATE`;
  const c = await tx.gymComplaintCase.findUnique({ where: { id: caseId } });
  if (!c) throw notFoundCase();
  return c;
}

async function casStatus(ctx: Ctx, c: CaseRow, to: CaseStatus, note?: string): Promise<void> {
  if (!canTransition(c.status as CaseStatus, to)) throw stateNotAllowed(c, []);
  const r = await ctx.tx.gymComplaintCase.updateMany({
    where: { id: c.id, version: c.version, status: c.status },
    data: { status: to, version: { increment: 1 } },
  });
  if (r.count !== 1) throw versionConflict();
  ctx.transitions.push({ from: c.status as CaseStatus, to, note });
  c.status = to;
  c.version += 1;
}

async function casData(ctx: Ctx, c: CaseRow, data: Prisma.GymComplaintCaseUpdateManyMutationInput): Promise<void> {
  const r = await ctx.tx.gymComplaintCase.updateMany({ where: { id: c.id, version: c.version, status: c.status }, data: { ...data, version: { increment: 1 } } });
  if (r.count !== 1) throw versionConflict();
  c.version += 1;
}

const fullKey = (actor: Actor, action: string, scope: string, key?: string) => (key ? `${actor.id}:${action}:${scope}:${key}` : null);

async function findReplay<T>(key: string | null, requestHash: string): Promise<{ result: T; replayed: true } | null> {
  if (!key) return null;
  const prior = await prisma.gymCaseEvent.findUnique({ where: { idempotencyKey: key } });
  if (!prior) return null;
  const p = (prior.payload ?? {}) as { requestHash?: string; result?: T };
  if (p.requestHash !== requestHash) {
    throw caseError(409, 'IDEMPOTENCY_KEY_REUSED', 'Khoá Idempotency-Key này đã được dùng cho một yêu cầu khác nội dung');
  }
  return { result: p.result as T, replayed: true };
}

const isUniqueViolation = (e: unknown, target?: string) =>
  e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002' && (!target || JSON.stringify(e.meta ?? {}).includes(target));

/** Export cho execution service (cùng kỷ luật khóa + CAS + sự kiện). */
export async function mutate<T>(o: {
  actor: Actor;
  action: string;
  scope: string;
  idempotencyKey?: string;
  body: unknown;
  run: (ctx: Ctx) => Promise<Outcome_<T>>;
}): Promise<{ result: T; replayed: boolean }> {
  assertEnabled();
  const key = fullKey(o.actor, o.action, o.scope, o.idempotencyKey);
  const requestHash = contentHashOf(o.body ?? {});
  const prior = await findReplay<T>(key, requestHash);
  if (prior) return prior;
  try {
    return await prisma.$transaction(
      async (tx) => {
        const ctx: Ctx = { tx, actor: o.actor, transitions: [] };
        const out = await o.run(ctx);
        if (ctx.transitions.length > 1) {
          for (const t of ctx.transitions) {
            await tx.gymCaseEvent.create({
              data: { caseId: out.caseId, actorUserId: o.actor.id, actorRole: o.actor.role, action: 'TRANSITION', fromStatus: t.from, toStatus: t.to, note: t.note ?? null },
            });
          }
        }
        const first = ctx.transitions[0];
        const last = ctx.transitions[ctx.transitions.length - 1];
        await tx.gymCaseEvent.create({
          data: {
            caseId: out.caseId,
            actorUserId: o.actor.id,
            actorRole: o.actor.role,
            action: o.action,
            fromStatus: first?.from ?? null,
            toStatus: last?.to ?? null,
            note: out.note ?? null,
            idempotencyKey: key,
            payload: toJson({ requestHash, result: out.result, detail: out.detail ?? null }),
          },
        });
        return { result: out.result, replayed: false };
      },
      { timeout: 30_000, maxWait: 10_000 },
    );
  } catch (e) {
    if (key && isUniqueViolation(e, 'idempotency_key')) {
      const again = await findReplay<T>(key, requestHash);
      if (again) return again;
    }
    throw e;
  }
}

// ── Thu thập bằng chứng (do server quan sát, có hash) ──

export interface EvidenceDraft {
  source: string;
  subject: string;
  provenanceType: 'SERVER_OBSERVED' | 'USER_REPORTED_STORED' | 'LEGACY_FIELD';
  eventAt: Date | null;
  sensitivity: 'NORMAL' | 'SENSITIVE';
  payload: unknown;
}
const draftHash = (d: EvidenceDraft) => contentHashOf(toJson(d.payload));
const slotKey = (source: string, subject: string) => `${source}\u0000${subject}`;

/** Mọi thứ hệ thống quan sát được về một khiếu nại. Chỉ đọc; bên ghi quyết định cái gì là mới. */
export async function collectSources(db: Db, c: { complaintId: string; gymId: string; membershipId: string | null }): Promise<EvidenceDraft[]> {
  const out: EvidenceDraft[] = [];
  const complaint = await db.gymComplaint.findUnique({ where: { id: c.complaintId } });
  if (complaint) {
    out.push({
      source: 'COMPLAINT_RECORD',
      subject: complaint.id,
      provenanceType: 'LEGACY_FIELD',
      eventAt: complaint.createdAt,
      sensitivity: 'NORMAL',
      payload: { complaintId: complaint.id, source: complaint.source, issueType: complaint.issueType, description: complaint.description, reporterUserId: complaint.reporterUserId, createdAt: complaint.createdAt },
    });
    for (const token of complaint.photoTokens) {
      // Hash phủ BẢN GHI token đã lưu (metadata). Byte của tệp riêng tư không được lớp này đọc.
      out.push({ source: 'COMPLAINT_PHOTO', subject: token, provenanceType: 'USER_REPORTED_STORED', eventAt: complaint.createdAt, sensitivity: 'NORMAL', payload: { token, complaintId: complaint.id, hashCovers: 'TOKEN_RECORD_NOT_FILE_BYTES' } });
    }
  }
  const gym = await db.gym.findUnique({ where: { id: c.gymId }, select: { id: true, status: true, operationalStatus: true, closedAt: true, closureReason: true } });
  if (gym) {
    out.push({ source: 'GYM_RECORD', subject: gym.id, provenanceType: 'SERVER_OBSERVED', eventAt: null, sensitivity: 'NORMAL', payload: { gymId: gym.id, status: gym.status, operationalStatus: gym.operationalStatus, closedAt: gym.closedAt, closureReason: gym.closureReason } });
  }
  if (c.membershipId) {
    const m = await db.gymMembershipContract.findUnique({ where: { id: c.membershipId } });
    if (m) {
      out.push({
        source: 'MEMBERSHIP_RECORD',
        subject: m.id,
        provenanceType: 'SERVER_OBSERVED',
        eventAt: null,
        sensitivity: 'NORMAL',
        payload: {
          membershipId: m.id,
          gymId: m.gymId,
          clientId: m.clientId,
          status: m.status,
          paymentTxnId: m.paymentTxnId,
          startDate: m.startDate,
          endDate: m.endDate,
          priceAtPurchase: m.priceAtPurchase.toString(),
          durationDaysSnapshot: m.durationDaysSnapshot,
          totalVisits: m.totalVisits,
          usedVisits: m.usedVisits,
          payoutReleasedAt: m.payoutReleasedAt,
        },
      });
      const agg = await db.gymCheckIn.aggregate({ where: { membershipId: m.id }, _count: { _all: true }, _min: { createdAt: true }, _max: { createdAt: true } });
      out.push({ source: 'CHECKIN_SUMMARY', subject: m.id, provenanceType: 'SERVER_OBSERVED', eventAt: null, sensitivity: 'NORMAL', payload: { membershipId: m.id, count: agg._count._all, firstAt: agg._min.createdAt, lastAt: agg._max.createdAt } });
    }
  }
  return out;
}

async function insertEvidence(
  tx: Tx,
  c: { id: string; gymId: string },
  d: EvidenceDraft | (Omit<EvidenceDraft, 'provenanceType'> & { provenanceType: 'EXTERNAL_DOCUMENT' | 'ADMIN_RECEIVED_ON_BEHALF' }),
  o: { snapshotVersion?: number; supersedesId?: string | null; submittedBy?: string | null; submittedRole?: string | null } = {},
) {
  const payload = toJson(d.payload);
  return tx.gymCaseEvidence.create({
    data: {
      caseId: c.id,
      provenanceType: d.provenanceType,
      source: d.source,
      subject: d.subject,
      scopeGymId: c.gymId,
      eventAt: d.eventAt,
      submittedBy: o.submittedBy ?? null,
      submittedRole: o.submittedRole ?? null,
      snapshotVersion: o.snapshotVersion ?? 1,
      contentHash: contentHashOf(payload),
      payload,
      sensitivity: d.sensitivity,
      supersedesId: o.supersedesId ?? null,
    },
  });
}

/**
 * N15A-06: các trường membership mà chính khoản hoàn làm đổi. Sau khi hoàn tiền đã thực thi, bằng chứng hệ thống của
 * membership (status / ngày kết thúc / giải phóng chi trả) dự kiến khác với lúc mở case; chỉ riêng sự khác biệt đó
 * KHÔNG phải lý do bỏ đánh giá trước đó.
 */
export const REFUND_EFFECT_MEMBERSHIP_FIELDS = ['status', 'endDate', 'payoutReleasedAt'] as const;

export interface AutoRecollectResult {
  changed: string[];
  /** true khi có gì đổi NGOÀI tác động của chính khoản hoàn (nguồn khác, hoặc trường membership khác): người xét nên đánh giá lại */
  material: boolean;
  materialSources: string[];
}

const stripRefundEffect = (payload: unknown): unknown => {
  if (!payload || typeof payload !== 'object') return payload;
  const copy: Record<string, unknown> = { ...(payload as Record<string, unknown>) };
  for (const f of REFUND_EFFECT_MEMBERSHIP_FIELDS) delete copy[f];
  return copy;
};

/** Thu thập lại bằng chứng hệ thống của một case (cùng ô/phiên bản với thu thập lại thủ công) và phân loại mỗi thay đổi là do khoản hoàn hay thật sự quan trọng. */
export async function recollectSystemEvidence(tx: Tx, c: CaseRow): Promise<AutoRecollectResult> {
  const heads = await systemHeads(tx, c.id);
  const changed: string[] = [];
  const materialSources: string[] = [];
  for (const d of await collectSources(tx, c)) {
    const head = heads.get(slotKey(d.source, d.subject));
    if (head && head.hash === draftHash(d)) continue;
    let material = true;
    if (head && d.source === 'MEMBERSHIP_RECORD') {
      const prev = await tx.gymCaseEvidence.findUnique({ where: { id: head.id }, select: { payload: true } });
      material = contentHashOf(toJson(stripRefundEffect(prev?.payload))) !== contentHashOf(toJson(stripRefundEffect(d.payload)));
    }
    await insertEvidence(tx, c, d, { snapshotVersion: (head?.version ?? 0) + 1, supersedesId: head?.id ?? null });
    changed.push(`${d.source}#${d.subject}`);
    if (material) materialSources.push(d.source);
  }
  return { changed, material: materialSources.length > 0, materialSources };
}

export async function buildSnapshot(db: Db, caseId: string): Promise<SnapshotEntry[]> {
  const [ev, st] = await Promise.all([
    db.gymCaseEvidence.findMany({ where: { caseId }, select: { id: true, contentHash: true, snapshotVersion: true } }),
    db.gymCaseStatement.findMany({ where: { caseId }, select: { id: true, contentHash: true, version: true } }),
  ]);
  return [...ev.map((e) => ({ id: e.id, hash: e.contentHash, version: e.snapshotVersion })), ...st.map((s) => ({ id: s.id, hash: s.contentHash, version: s.version }))].sort((a, b) => a.id.localeCompare(b.id));
}

const statementHash = (s: { partyRole: string; version: number; text: string; supplementReason?: string | null }) =>
  contentHashOf({ partyRole: s.partyRole, version: s.version, text: s.text, supplementReason: s.supplementReason ?? null });

async function systemHeads(db: Db, caseId: string) {
  const rows = await db.gymCaseEvidence.findMany({ where: { caseId, submittedBy: null }, select: { id: true, source: true, subject: true, contentHash: true, snapshotVersion: true } });
  const heads = new Map<string, { id: string; hash: string; version: number }>();
  for (const r of rows) {
    const k = slotKey(r.source, r.subject);
    const cur = heads.get(k);
    if (!cur || r.snapshotVersion > cur.version) heads.set(k, { id: r.id, hash: r.contentHash, version: r.snapshotVersion });
  }
  return heads;
}

/** Bằng chứng đã đổi kể từ một snapshot, hoặc dữ liệu sống không còn khớp thứ đã lưu (§1.6.4). Export: bên thực thi chạy lại nó. */
export async function evidenceGuard(tx: Db, c: CaseRow, snapshot: SnapshotEntry[]) {
  const [ev, st] = await Promise.all([
    tx.gymCaseEvidence.findMany({ where: { caseId: c.id }, select: { id: true, contentHash: true, createdAt: true } }),
    tx.gymCaseStatement.findMany({ where: { caseId: c.id }, select: { id: true, contentHash: true, createdAt: true } }),
  ]);
  const heads = await systemHeads(tx, c.id);
  const staleLive: string[] = [];
  for (const d of await collectSources(tx, c)) {
    const head = heads.get(slotKey(d.source, d.subject));
    if (!head || head.hash !== draftHash(d)) staleLive.push(`${d.source}#${d.subject}`);
  }
  return diffAgainstSnapshot({
    snapshot,
    current: [...ev.map((e) => ({ id: e.id, hash: e.contentHash, createdAt: e.createdAt })), ...st.map((s) => ({ id: s.id, hash: s.contentHash, createdAt: s.createdAt }))],
    staleLive,
  });
}

export async function ackTimesOf(tx: Db, c: CaseRow): Promise<Date[]> {
  if (!c.investigatorId) return [];
  const rows = await tx.gymCaseEvent.findMany({ where: { caseId: c.id, action: 'EVIDENCE_CHANGE_ACK', actorUserId: c.investigatorId }, select: { createdAt: true } });
  return rows.map((r) => r.createdAt);
}

async function logAccess(db: Db, rows: Array<{ caseId: string; viewer: Actor; action: 'VIEW_CASE' | 'VIEW_EVIDENCE'; evidenceId?: string }>): Promise<void> {
  if (rows.length === 0) return;
  await db.gymCaseAccessLog.createMany({ data: rows.map((r) => ({ caseId: r.caseId, viewerUserId: r.viewer.id, viewerRole: r.viewer.role, evidenceId: r.evidenceId ?? null, action: r.action })) });
}

/** Thông báo tới hội viên theo kiểu cố gắng hết sức (không bao giờ làm hỏng hành động). Tiếng Việt thường, không enum nội bộ, không khẳng định tiền trừ khi caller dựng câu từ một view đã xác nhận. */
export async function notifyParty(c: { id: string }, recipientUserId: string, role: 'MEMBER' | 'GYM', text: string, eventType: string, kind: string) {
  let delivered = false;
  try {
    delivered = await userClient.notifyUserChecked({ userId: recipientUserId, text, eventType, entityType: 'GYM_COMPLAINT_CASE', entityId: c.id });
  } catch {
    delivered = false;
  }
  try {
    // A1: dòng thông báo là bằng chứng để tính hạn / cửa sổ kháng nghị: delivered=false thì không bao giờ bắt đầu đồng
    // hồ.
    return await prisma.gymCaseNotice.create({ data: { caseId: c.id, kind, recipientUserId, recipientRole: role, delivered } });
  } catch {
    return null;
  }
}
export async function notifyMember(c: { id: string; reporterUserId: string }, text: string, eventType: string, kind = 'INFO') {
  return notifyParty(c, c.reporterUserId, 'MEMBER', text, eventType, kind);
}

// ── N15A-01/07: "yêu cầu thêm" của admin như mỗi bên (và màn admin) phải thấy ──

export type AskedParty = 'MEMBER' | 'GYM';
export interface MoreInfoState {
  askedAt: Date;
  note: string | null;
  askedParties: AskedParty[];
  pendingParties: AskedParty[];
  /** hạn hiệu lực của hạn MỞ của từng bên (bên chưa được giao thông báo thì không có) */
  dueAt: Partial<Record<AskedParty, Date>>;
}

/** null = case không chờ phần bổ sung của ai (hoặc không có yêu cầu nào được ghi: các chuyển trạng thái cũ giữ cách nói chung chung). */
export async function moreInfoOf(db: Db, c: { id: string; status: string }): Promise<MoreInfoState | null> {
  if (c.status !== 'AWAITING_PARTIES') return null;
  const events = await db.gymCaseEvent.findMany({ where: { caseId: c.id, action: 'MORE_INFO_REQUESTED' }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 5 });
  const ev = events.find((e) => {
    const d = (e.payload as { detail?: { to?: string } } | null)?.detail;
    return d?.to ? d.to === 'AWAITING_PARTIES' : e.toStatus === 'AWAITING_PARTIES' || e.toStatus === null;
  });
  if (!ev) return null;
  const detail = (ev.payload as { detail?: { parties?: AskedParty[] } } | null)?.detail;
  const deadlines = await db.gymCaseDeadline.findMany({ where: { caseId: c.id, createdAt: { gte: new Date(ev.createdAt.getTime() - 1000) } } });
  const askedParties: AskedParty[] = detail?.parties?.length ? detail.parties : deadlines.length ? [...new Set(deadlines.map((d) => d.partyRole as AskedParty))] : ['MEMBER'];
  const [statements, evidence] = await Promise.all([
    db.gymCaseStatement.findMany({ where: { caseId: c.id, createdAt: { gte: ev.createdAt }, partyRole: { in: ['MEMBER', 'GYM'] } }, select: { partyRole: true } }),
    db.gymCaseEvidence.findMany({ where: { caseId: c.id, createdAt: { gte: ev.createdAt }, submittedRole: { in: ['MEMBER', 'GYM'] } }, select: { submittedRole: true } }),
  ]);
  const answered = new Set<string>([...statements.map((s) => s.partyRole as string), ...evidence.map((e) => e.submittedRole as string)]);
  const pendingParties = askedParties.filter((p) => !answered.has(p));
  const dueAt: Partial<Record<AskedParty, Date>> = {};
  for (const d of deadlines) if (d.status === 'OPEN' && askedParties.includes(d.partyRole as AskedParty)) dueAt[d.partyRole as AskedParty] = new Date(d.dueAt.getTime() + d.pausedSeconds * 1000);
  return { askedAt: ev.createdAt, note: ev.note, askedParties, pendingParties, dueAt };
}

/** Điều mà một bên đọc là tiến độ của case: "Cần bạn bổ sung" chỉ khi CHÍNH bên đó đang được hỏi và chưa trả lời. */
export function partyProgressLabel(status: string, execStatus: string, party: AskedParty, mi: MoreInfoState | null): string {
  if (status !== 'AWAITING_PARTIES' || !mi) return memberProgressLabel(status as CaseStatus, execStatus);
  if (mi.pendingParties.includes(party)) return 'Cần bạn bổ sung thông tin';
  if (mi.askedParties.includes(party)) return 'Đã nhận phần bổ sung của bạn, Gymini đang xem xét';
  return 'Đang xem xét';
}

/** Yêu cầu như bên được hỏi thấy (null khi không có gì đang chờ nó). */
export function moreInfoViewFor(party: AskedParty, mi: MoreInfoState | null) {
  if (!mi || !mi.pendingParties.includes(party)) return null;
  return { note: mi.note, askedAt: mi.askedAt, askedParties: mi.askedParties, dueAt: mi.dueAt[party] ?? null };
}

// ── Service ──

export const complaintCaseService = {
  /**
   * Admin mở case của một khiếu nại. Idempotent theo khiếu nại (chỉ một case: UNIQUE complaint_id): case đã có thì trả
   * về. Các loại MEM_* cần membership mà khiếu nại nói tới; nó phải thuộc người báo cáo VÀ gym của khiếu nại. Bằng
   * chứng hệ thống được thu thập trong cùng transaction. Khiếu nại chuyển OPEN -> IN_PROGRESS.
   */
  async openCase(actor: Actor, complaintId: string, b: { caseClass: CaseClass; membershipId?: string }, idempotencyKey?: string) {
    assertAdmin(actor);
    assertEnabled();
    const complaint = await prisma.gymComplaint.findUnique({ where: { id: complaintId } });
    if (!complaint) throw caseError(404, 'COMPLAINT_NOT_FOUND', 'Không tìm thấy khiếu nại');
    const existing = await prisma.gymComplaintCase.findUnique({ where: { complaintId } });
    if (existing) return { result: { ...summary(existing), existing: true }, replayed: true };
    if (complaint.status === 'RESOLVED') throw caseError(409, 'COMPLAINT_ALREADY_RESOLVED', 'Khiếu nại này đã được xử lý xong');
    if (!complaint.reporterUserId) {
      throw caseError(409, 'REPORTER_REQUIRED', 'Khiếu nại chưa có người phản ánh nên chưa mở được hồ sơ. Hãy gắn người phản ánh trước');
    }
    await assertNotParty(prisma, { gymId: complaint.gymId, reporterUserId: complaint.reporterUserId }, actor.id);
    const gymOrigin = await prisma.gym.findUnique({ where: { id: complaint.gymId }, select: { id: true, brandId: true, dataOrigin: true } });
    assertNotSynthetic(gymOrigin);

    if (b.caseClass === 'GYM_GENERAL' && b.membershipId) throw caseError(400, 'MEMBERSHIP_NOT_ALLOWED', 'Loại hồ sơ này không gắn với gói hội viên');
    if (hasMoneyExit(b.caseClass) && !b.membershipId) throw caseError(400, 'MEMBERSHIP_REQUIRED', 'Loại hồ sơ này cần chọn gói hội viên liên quan');
    if (b.membershipId) {
      const m = await prisma.gymMembershipContract.findUnique({ where: { id: b.membershipId }, select: { gymId: true, clientId: true, dataOrigin: true, plan: { select: { brandId: true } } } });
      if (!m) throw caseError(404, 'MEMBERSHIP_NOT_FOUND', 'Không tìm thấy gói hội viên');
      assertNotSynthetic(m);
      // Membership cấp brand: gói mua ở chi nhánh nào của brand cũng gắn được vào khiếu nại về một chi nhánh của brand đó.
      // Đường tiền (số tiền chốt, hoàn tiền, ví) vẫn chạy theo chính membership (m.gymId), không theo chi nhánh khiếu nại.
      if (!gymOrigin || !isMembershipUsableAtGym(m, gymOrigin) || m.clientId !== complaint.reporterUserId) {
        throw caseError(409, 'MEMBERSHIP_MISMATCH', 'Gói hội viên không thuộc người phản ánh hoặc không dùng được tại chi nhánh của khiếu nại');
      }
    }

    return mutate({
      actor,
      action: 'CASE_OPENED',
      scope: complaintId,
      idempotencyKey,
      body: { complaintId, ...b },
      run: async (ctx) => {
        // B1: sweep chi trả quyết định "giữ hay giải phóng" dưới cùng khóa dòng, nên case không thể xuất hiện giữa lần
        // kiểm và lần giải phóng của nó.
        if (b.membershipId) await ctx.tx.$queryRaw`SELECT id FROM gym_membership_contracts WHERE id = ${b.membershipId} FOR UPDATE`;
        let created;
        try {
          created = await ctx.tx.gymComplaintCase.create({
            data: {
              complaintId,
              gymId: complaint.gymId,
              membershipId: b.membershipId ?? null,
              reporterUserId: complaint.reporterUserId!,
              caseClass: b.caseClass,
              createdBy: actor.id,
            },
          });
        } catch (e) {
          if (isUniqueViolation(e)) throw caseError(409, 'CASE_ALREADY_OPEN', 'Khiếu nại này đã có hồ sơ, hoặc gói hội viên này đang có hồ sơ khác chưa kết thúc');
          throw e;
        }
        for (const d of await collectSources(ctx.tx, created)) await insertEvidence(ctx.tx, created, d, { snapshotVersion: 1 });
        // E1: với loại có cửa ra bằng tiền, số tiền hoàn được CỐ ĐỊNH NGAY BÂY GIỜ theo ngày hội viên gửi khiếu nại, từ
        // dòng membership thật và khoản thanh toán của nó (không bao giờ từ request). Không ghi gì khi membership chưa
        // từng trả / không ACTIVE hoặc EXPIRED: outcome hoàn tiền sau đó sẽ bị từ chối.
        if (b.membershipId && hasMoneyExit(b.caseClass)) {
          const mem = await ctx.tx.gymMembershipContract.findUnique({ where: { id: b.membershipId } });
          if (mem && mem.paymentTxnId && (mem.status === 'ACTIVE' || mem.status === 'EXPIRED')) {
            const price = Number(mem.priceAtPurchase);
            await ctx.tx.gymCaseRefundQuote.create({
              data: {
                caseId: created.id,
                membershipId: mem.id,
                paymentTxnId: mem.paymentTxnId,
                quotedAt: complaint.createdAt,
                pricePaid: price,
                durationDays: mem.durationDaysSnapshot,
                startDate: mem.startDate,
                endDate: mem.endDate,
                amount: unusedValueAt(price, mem.durationDaysSnapshot, mem.endDate, complaint.createdAt),
                createdBy: actor.id,
              },
            });
          }
        }
        if (complaint.status === 'OPEN') await ctx.tx.gymComplaint.update({ where: { id: complaintId }, data: { status: 'IN_PROGRESS' } });
        return { caseId: created.id, result: { ...summary(created), existing: false }, note: `class ${b.caseClass}` };
      },
    }).then(async (r) => {
      if (!r.replayed) await notifyMember({ id: (r.result as any).id, reporterUserId: complaint.reporterUserId! }, 'Báo cáo vấn đề của bạn đã được tiếp nhận và đang được Gymini xem xét.', 'GYM_COMPLAINT_CASE_OPENED', 'OPENED');
      return r;
    });
  },

  /** Đọc lại các nguồn sống và thêm một phiên bản snapshot mới cho mọi ô có nội dung đổi. Không bao giờ sửa dòng đã lưu. */
  async recollect(actor: Actor, caseId: string, idempotencyKey?: string) {
    assertAdmin(actor);
    return mutate({
      actor,
      action: 'EVIDENCE_RECOLLECTED',
      scope: caseId,
      idempotencyKey,
      body: {},
      run: async (ctx) => {
        const c = await lockCase(ctx.tx, caseId);
        assertInvestigator(actor, c);
        if (TERMINAL_STATUSES.includes(c.status as CaseStatus)) throw stateNotAllowed(c, ['open']);
        const heads = await systemHeads(ctx.tx, c.id);
        const changed: string[] = [];
        for (const d of await collectSources(ctx.tx, c)) {
          const head = heads.get(slotKey(d.source, d.subject));
          if (head && head.hash === draftHash(d)) continue;
          await insertEvidence(ctx.tx, c, d, { snapshotVersion: (head?.version ?? 0) + 1, supersedesId: head?.id ?? null });
          changed.push(`${d.source}#${d.subject}`);
        }
        return { caseId: c.id, result: { changed }, note: changed.length ? `${changed.length} nguồn có thay đổi` : 'không có thay đổi' };
      },
    });
  },

  /** Gán người điều tra cho case (mặc định: người gọi) và chuyển INTAKE -> COLLECTING. Người điều tra phải là admin thật và không phải một bên liên quan. */
  async assign(actor: Actor, caseId: string, investigatorId: string | undefined, idempotencyKey?: string) {
    assertAdmin(actor);
    assertEnabled();
    const target = investigatorId ?? actor.id;
    await assertRealAdmin(target, actor);
    return mutate({
      actor,
      action: 'INVESTIGATOR_ASSIGNED',
      scope: caseId,
      idempotencyKey,
      body: { investigatorId: target },
      run: async (ctx) => {
        const c = await lockCase(ctx.tx, caseId);
        if (TERMINAL_STATUSES.includes(c.status as CaseStatus)) throw stateNotAllowed(c, ['open']);
        if (c.execStatus !== 'NOT_STARTED') throw stateNotAllowed(c, ['NOT_STARTED']);
        await assertNotParty(ctx.tx, c, target);
        await casData(ctx, c, { investigatorId: target });
        if (c.status === 'INTAKE') await casStatus(ctx, c, 'COLLECTING', 'giao điều tra viên');
        return { caseId: c.id, result: { investigatorId: target, status: c.status }, note: target };
      },
    });
  },

  async transition(actor: Actor, caseId: string, to: CaseStatus, o: { reason?: string }, idempotencyKey?: string) {
    assertAdmin(actor);
    return mutate({
      actor,
      action: 'STATUS_CHANGED',
      scope: caseId,
      idempotencyKey,
      body: { to, ...o },
      run: async (ctx) => {
        const c = await lockCase(ctx.tx, caseId);
        if (to === 'REJECTED_INTAKE' && c.status === 'INTAKE') {
          assertAdmin(actor);
          // C7: việc trả về luồng cũ không được là đường vòng qua quy tắc xung đột lợi ích: người có liên quan tới gym
          // / brand (hoặc hội viên) không được bác bỏ case.
          await assertNotParty(ctx.tx, c, actor.id);
          if (!o.reason) throw caseError(400, 'REASON_REQUIRED', 'Cần ghi lý do không tiếp nhận');
        } else {
          assertInvestigator(actor, c);
        }
        if (!canTransitionManually(c.status as CaseStatus, to)) throw stateNotAllowed(c, []);
        await casStatus(ctx, c, to, o.reason);
        if (to === 'REJECTED_INTAKE') {
          // Khiếu nại quay về luồng cũ (OPEN/IN_PROGRESS): ở đó một người sẽ xử lý.
        }
        return { caseId: c.id, result: { status: c.status }, note: o.reason };
      },
    });
  },

  async requestMore(actor: Actor, caseId: string, to: 'COLLECTING' | 'AWAITING_PARTIES', note: string, idempotencyKey?: string, parties: Array<'MEMBER' | 'GYM'> = ['MEMBER']) {
    assertAdmin(actor);
    const r = await mutate({
      actor,
      action: 'MORE_INFO_REQUESTED',
      scope: caseId,
      idempotencyKey,
      body: { to, note, parties },
      run: async (ctx) => {
        const c = await lockCase(ctx.tx, caseId);
        assertInvestigator(actor, c);
        if (!['COLLECTING', 'AWAITING_PARTIES', 'ASSESSING', 'FINDING_RECORDED'].includes(c.status)) throw stateNotAllowed(c, ['investigation']);
        if (c.status !== to) await casStatus(ctx, c, to, note);
        // N15A-01/07: bên nào được hỏi được ghi trên sự kiện, để mỗi bên (và câu trạng thái của admin) suy ra được sau
        // này.
        return { caseId: c.id, result: { status: c.status, reporterUserId: c.reporterUserId }, note, detail: { to, parties: to === 'AWAITING_PARTIES' ? [...new Set(parties)] : [] } };
      },
    });
    if (!r.replayed && to === 'AWAITING_PARTIES') {
      // A1: mỗi bên được hỏi nhận một thông báo; đồng hồ 72h / 48h chỉ bắt đầu từ thông báo ĐÃ GIAO
      // (deadlines.service.ts).
      const { startResponseDeadlines } = await import('./deadlines.service');
      await startResponseDeadlines(actor, caseId, parties);
    }
    return r;
  },

  async addClaim(actor: Actor, caseId: string, b: { claimantRole: 'MEMBER' | 'ADMIN_ON_BEHALF'; text: string }, idempotencyKey?: string) {
    assertAdmin(actor);
    return mutate({
      actor,
      action: 'CLAIM_RECORDED',
      scope: caseId,
      idempotencyKey,
      body: b,
      run: async (ctx) => {
        const c = await lockCase(ctx.tx, caseId);
        assertInvestigator(actor, c);
        if (!INVESTIGATION_STATUSES.includes(c.status as CaseStatus)) throw stateNotAllowed(c, INVESTIGATION_STATUSES);
        const row = await ctx.tx.gymCaseClaim.create({ data: { caseId: c.id, claimantRole: b.claimantRole, text: b.text, createdBy: actor.id } });
        return { caseId: c.id, result: { id: row.id } };
      },
    });
  },

  async addAssessment(
    actor: Actor,
    caseId: string,
    b: {
      claimId: string;
      directEvidenceIds: string[];
      indirectEvidenceIds: string[];
      rebuttalEvidenceIds: string[];
      relevanceNote: string;
      verifiabilityNote: string;
      consistencyNote: string;
      result: string;
      reasoning: string;
    },
    idempotencyKey?: string,
  ) {
    assertAdmin(actor);
    return mutate({
      actor,
      action: 'ASSESSMENT_RECORDED',
      scope: caseId,
      idempotencyKey,
      body: b,
      run: async (ctx) => {
        const c = await lockCase(ctx.tx, caseId);
        assertInvestigator(actor, c);
        if (c.status !== 'ASSESSING') throw stateNotAllowed(c, ['ASSESSING']);
        const claim = await ctx.tx.gymCaseClaim.findFirst({ where: { id: b.claimId, caseId: c.id }, select: { id: true } });
        if (!claim) throw caseError(404, 'CLAIM_NOT_FOUND', 'Không tìm thấy khẳng định trong hồ sơ này');
        const all = [...b.directEvidenceIds, ...b.indirectEvidenceIds, ...b.rebuttalEvidenceIds];
        if (new Set(all).size !== all.length) throw caseError(400, 'EVIDENCE_LISTED_TWICE', 'Một bằng chứng chỉ được xếp vào một nhóm (trực tiếp, gián tiếp hoặc phản bác)');
        if (all.length) {
          const [ev, st] = await Promise.all([
            ctx.tx.gymCaseEvidence.findMany({ where: { caseId: c.id, id: { in: all } }, select: { id: true } }),
            ctx.tx.gymCaseStatement.findMany({ where: { caseId: c.id, id: { in: all } }, select: { id: true } }),
          ]);
          if (ev.length + st.length !== all.length) throw caseError(404, 'EVIDENCE_NOT_FOUND', 'Có bằng chứng không thuộc hồ sơ này');
        }
        const row = await ctx.tx.gymCaseAssessment.create({
          data: {
            caseId: c.id,
            claimId: b.claimId,
            assessorId: actor.id,
            directEvidenceIds: b.directEvidenceIds,
            indirectEvidenceIds: b.indirectEvidenceIds,
            rebuttalEvidenceIds: b.rebuttalEvidenceIds,
            relevanceNote: b.relevanceNote,
            verifiabilityNote: b.verifiabilityNote,
            consistencyNote: b.consistencyNote,
            result: b.result as any,
            reasoning: b.reasoning,
            evidenceSnapshot: toJson(await buildSnapshot(ctx.tx, c.id)),
          },
        });
        return { caseId: c.id, result: { id: row.id } };
      },
    });
  },

  /** Điều tra xong = FINDING_RECORDED. Mỗi claim phải có một đánh giá. NOT_ESTABLISHED là một finding bình thường (dẫn tới "chưa đủ căn cứ"). */
  async recordFinding(actor: Actor, caseId: string, b: { finding: FindingKind; reasoning: string }, idempotencyKey?: string) {
    assertAdmin(actor);
    return mutate({
      actor,
      action: 'FINDING_RECORDED',
      scope: caseId,
      idempotencyKey,
      body: b,
      run: async (ctx) => {
        const c = await lockCase(ctx.tx, caseId);
        assertInvestigator(actor, c);
        if (c.status !== 'ASSESSING') throw stateNotAllowed(c, ['ASSESSING']);
        const claims = await ctx.tx.gymCaseClaim.findMany({ where: { caseId: c.id }, select: { id: true } });
        const assessed = new Set((await ctx.tx.gymCaseAssessment.findMany({ where: { caseId: c.id }, select: { claimId: true } })).map((a) => a.claimId));
        const appeal = await ctx.tx.gymCaseAppeal.findUnique({ where: { caseId: c.id } });
        if (appeal && appeal.status === 'REVIEWING') {
          const fresh = await ctx.tx.gymCaseAssessment.count({ where: { caseId: c.id, createdAt: { gte: appeal.assignedAt ?? appeal.filedAt } } });
          if (fresh === 0) throw caseError(409, 'APPEAL_ASSESSMENT_REQUIRED', 'Kháng nghị cần ít nhất một đánh giá mới của người xem xét lại trước khi ghi kết luận');
        }
        if (claims.length === 0 || claims.some((cl) => !assessed.has(cl.id))) {
          throw caseError(409, 'ASSESSMENT_REQUIRED', 'Cần có ít nhất một khẳng định và mỗi khẳng định phải được đánh giá trước khi ghi kết luận');
        }
        const previous = await ctx.tx.gymCaseFinding.findFirst({ where: { caseId: c.id }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { id: true } });
        const row = await ctx.tx.gymCaseFinding.create({ data: { caseId: c.id, finding: b.finding, reasoning: b.reasoning, recordedBy: actor.id, supersedesId: previous?.id ?? null } });
        await casStatus(ctx, c, 'FINDING_RECORDED', b.reasoning);
        return { caseId: c.id, result: { id: row.id, finding: b.finding, caseStatus: c.status, outcome: outcomeFor(c.caseClass as CaseClass, b.finding), outcomeLabel: outcomeLabelVi(outcomeFor(c.caseClass as CaseClass, b.finding)) }, note: b.reasoning };
      },
    });
  },

  /**
   * Dựng đề xuất. Outcome được tính ở đây từ (loại case, finding mới nhất) — không bao giờ đọc từ request, và không
   * nhận số tiền nào. Với outcome hoàn tiền, membership phải còn hoàn được (ACTIVE, thuộc người báo cáo và gym); nếu
   * không thì không tạo đề xuất.
   */
  async propose(actor: Actor, caseId: string, note: string | undefined, idempotencyKey?: string, appealResult?: AppealResult) {
    assertAdmin(actor);
    return mutate<Record<string, any>>({
      actor,
      action: 'PROPOSAL_CREATED',
      scope: caseId,
      idempotencyKey,
      body: { note: note ?? null, appealResult: appealResult ?? null },
      run: async (ctx) => {
        const c = await lockCase(ctx.tx, caseId);
        assertInvestigator(actor, c);
        await assertNotParty(ctx.tx, c, actor.id); // Q31: a link created after the assignment still bars the proposer
        if (c.status !== 'FINDING_RECORDED') throw stateNotAllowed(c, ['FINDING_RECORDED']);
        const finding = await ctx.tx.gymCaseFinding.findFirst({ where: { caseId: c.id }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
        if (!finding) throw caseError(409, 'FINDING_REQUIRED', 'Chưa có kết luận để đề xuất');
        // Q5: kháng nghị được xét SAU khi khoản hoàn đã thực thi không bao giờ chạy lại hoàn tiền thường được
        // (membership đã CANCELLED): người xét chọn một trong ba kết quả.
        const prior = await priorRefundFacts(ctx.tx, c.id);
        let outcome: Outcome;
        let supplement: number | undefined;
        if (prior) {
          const verdict = appealOutcomeAfterRefund(finding.finding as FindingKind, appealResult);
          if (!verdict.ok) throw caseError(409, verdict.code, verdict.message);
          outcome = verdict.outcome;
          if (outcome === 'REFUND_APPEAL_SUPPLEMENT') {
            if (prior.shortfall > 0) throw caseError(409, 'PRIOR_REFUND_SHORTFALL', 'Lần hoàn trước còn khoản chưa trả được (cần đối soát) nên chưa hoàn thêm được', { shortfall: String(prior.shortfall) });
            supplement = await supplementAvailable(ctx.tx, c, prior.refundedSoFar);
            if (supplement <= 0) throw caseError(409, 'NO_SUPPLEMENT_AVAILABLE', 'Không còn khoản nào có thể hoàn thêm cho gói này (đã hoàn gần hết hoặc hết số tiền đã thanh toán). Hãy chọn kết quả giữ nguyên', { refundedSoFar: String(prior.refundedSoFar) });
          }
        } else {
          if (appealResult !== undefined) throw caseError(409, 'APPEAL_RESULT_NOT_APPLICABLE', 'Hồ sơ này chưa có khoản hoàn nào đã thực hiện nên không chọn kết quả kháng nghị sau hoàn tiền');
          outcome = outcomeFor(c.caseClass as CaseClass, finding.finding as FindingKind);
          if (isRefundOutcome(outcome)) await assertRefundable(ctx.tx, c);
        }
        const proposal = await ctx.tx.gymCaseProposal.create({
          data: { caseId: c.id, findingId: finding.id, outcome, proposerId: actor.id, evidenceSnapshot: toJson(await buildSnapshot(ctx.tx, c.id)) },
        });
        await casStatus(ctx, c, 'AWAITING_APPROVAL', note);
        return {
          caseId: c.id,
          result: { id: proposal.id, outcome, outcomeLabel: outcomeLabelVi(outcome), caseStatus: c.status, ...(prior ? { afterRefundAppeal: true, ...(supplement !== undefined ? { supplementAmount: supplement.toFixed(2) } : {}) } : {}) },
          note,
        };
      },
    });
  },

  async acknowledgeEvidenceChange(actor: Actor, caseId: string, note: string, idempotencyKey?: string) {
    assertAdmin(actor);
    return mutate({
      actor,
      action: 'EVIDENCE_CHANGE_ACK',
      scope: caseId,
      idempotencyKey,
      body: { note },
      run: async (ctx) => {
        const c = await lockCase(ctx.tx, caseId);
        assertInvestigator(actor, c);
        if (TERMINAL_STATUSES.includes(c.status as CaseStatus)) throw stateNotAllowed(c, ['open']);
        return { caseId: c.id, result: { acknowledged: true }, note };
      },
    });
  },

  async share(actor: Actor, caseId: string, b: { evidenceId?: string; statementId?: string; reason: string; sharedWith?: 'MEMBER' | 'GYM' }, idempotencyKey?: string) {
    assertAdmin(actor);
    return mutate({
      actor,
      action: 'SHARED',
      scope: caseId,
      idempotencyKey,
      body: b,
      run: async (ctx) => {
        const c = await lockCase(ctx.tx, caseId);
        assertInvestigator(actor, c);
        if (!INVESTIGATION_STATUSES.includes(c.status as CaseStatus)) throw stateNotAllowed(c, INVESTIGATION_STATUSES);
        if (b.evidenceId) {
          const e = await ctx.tx.gymCaseEvidence.findFirst({ where: { id: b.evidenceId, caseId: c.id } });
          if (!e) throw caseError(404, 'EVIDENCE_NOT_FOUND', 'Không tìm thấy bằng chứng trong hồ sơ này');
        } else {
          const s = await ctx.tx.gymCaseStatement.findFirst({ where: { id: b.statementId!, caseId: c.id } });
          if (!s) throw caseError(404, 'STATEMENT_NOT_FOUND', 'Không tìm thấy lời khai trong hồ sơ này');
        }
        // Chỉ hội viên mới nhận được phần chia; bên Gym bị khóa (D-NEW-9 còn mở) và database cũng từ chối.
        const row = await ctx.tx.gymCaseShare.create({ data: { caseId: c.id, evidenceId: b.evidenceId ?? null, statementId: b.statementId ?? null, sharedWithRole: b.sharedWith ?? 'MEMBER', sharedBy: actor.id, reason: b.reason } });
        return { caseId: c.id, result: { id: row.id } };
      },
    });
  },

  /** Bốn mắt: người đề xuất không bao giờ duyệt; người duyệt không là người điều tra, hội viên hay chủ của gym; bắt buộc khai báo xung đột lợi ích. */
  async decide(
    actor: Actor,
    caseId: string,
    b: { result: 'APPROVED' | 'REJECTED'; reason: string; conflictOfInterestDeclaredNone: boolean; evidenceChangeAcknowledged: boolean },
    idempotencyKey?: string,
  ) {
    assertAdmin(actor);
    return mutate({
      actor,
      action: b.result === 'APPROVED' ? 'DECISION_APPROVED' : 'DECISION_REJECTED',
      scope: caseId,
      idempotencyKey,
      body: b,
      run: async (ctx) => {
        const c = await lockCase(ctx.tx, caseId);
        if (c.status !== 'AWAITING_APPROVAL') throw stateNotAllowed(c, ['AWAITING_APPROVAL']);
        const proposal = await ctx.tx.gymCaseProposal.findFirst({ where: { caseId: c.id }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
        if (!proposal) throw caseError(409, 'PROPOSAL_REQUIRED', 'Chưa có đề xuất để duyệt');
        const p = await partyIds(ctx.tx, c);
        const verdict = checkApprover({
          approverId: actor.id,
          approverRole: actor.role,
          proposerId: proposal.proposerId,
          investigatorId: c.investigatorId,
          reporterUserId: p.reporterUserId,
          gymOwnerId: p.gymOwnerId,
          linkedUserIds: p.linkedUserIds,
          conflictOfInterestDeclaredNone: b.conflictOfInterestDeclaredNone,
        });
        if (!verdict.ok) throw caseError(verdict.status, verdict.code, verdict.message);

        if (b.result === 'APPROVED') {
          // Chốt chặn thay đổi bằng chứng, trong CÙNG transaction với CAS sang DECISION_APPROVED (§1.6.4).
          const guard = await evidenceGuard(ctx.tx, c, proposal.evidenceSnapshot as unknown as SnapshotEntry[]);
          if (guard.changed) {
            const ack = await ackTimesOf(ctx.tx, c);
            if (!changeAcknowledged(guard, b.evidenceChangeAcknowledged, ack)) {
              throw caseError(409, 'EVIDENCE_CHANGED', 'Bằng chứng đã thay đổi sau khi đề xuất được lập. Điều tra viên cần thu thập lại/xác nhận thay đổi và người duyệt cần tích xác nhận trước khi duyệt', {
                changedIds: guard.newIds,
                staleLive: guard.staleLive,
                needsRecollect: guard.staleLive.length > 0,
              });
            }
          }
          await casStatus(ctx, c, 'DECISION_APPROVED', b.reason);
          // A1: quyết định của kháng nghị là một quyết định MỚI: trục thực thi bắt đầu lại cho nó (dòng BUSINESS_DONE
          // cũ vẫn nằm trong lịch sử chỉ-thêm). Vẫn không bao giờ tự động: execute là lời gọi tường minh.
          const ap = await ctx.tx.gymCaseAppeal.findUnique({ where: { caseId: c.id } });
          if (ap && ap.status === 'REVIEWING') {
            await ctx.tx.gymComplaintCase.updateMany({ where: { id: c.id }, data: { execStatus: 'NOT_STARTED', execDecisionId: null } });
            await ctx.tx.gymCaseAppeal.update({ where: { caseId: c.id }, data: { status: 'DECIDED' } });
          }
        } else {
          await casStatus(ctx, c, 'ASSESSING', b.reason);
        }
        const approval = await ctx.tx.gymCaseApproval.create({
          data: {
            proposalId: proposal.id,
            approverId: actor.id,
            result: b.result,
            reason: b.reason,
            conflictOfInterestDeclaredNone: b.conflictOfInterestDeclaredNone,
            evidenceChangeAcknowledged: b.evidenceChangeAcknowledged,
          },
        });
        return {
          caseId: c.id,
          result: {
            approvalId: approval.id,
            result: b.result,
            caseStatus: c.status,
            outcome: proposal.outcome,
            // Duyệt KHÔNG thực thi gì: tiền (nếu có) chỉ chuyển qua lời gọi execute tường minh, và chỉ khi cờ có hiệu
            // lực.
            ...(b.result === 'APPROVED' ? { execution: 'NOT_STARTED' } : {}),
          },
          note: b.reason,
        };
      },
    });
  },

  // ── Hội viên (người báo cáo) ──

  async submitStatement(actor: Actor, caseId: string, b: { text: string; supplementReason?: string }, idempotencyKey?: string) {
    return mutate({
      actor,
      action: 'STATEMENT_SUBMITTED',
      scope: caseId,
      idempotencyKey,
      body: b,
      run: async (ctx) => {
        const c = await lockCase(ctx.tx, caseId);
        if (c.reporterUserId !== actor.id) throw notFoundCase(); // a case the user is not the reporter of does not exist for them
        if (!PARTY_SUBMIT_STATUSES.includes(c.status as CaseStatus)) throw caseError(409, 'CASE_NOT_ACCEPTING', 'Hồ sơ hiện không nhận thêm thông tin', { status: c.status });
        const written = await writeStatement(ctx.tx, c, 'MEMBER', actor.id, 'SUBMITTED', b);
        await ctx.tx.gymCaseDeadline.updateMany({ where: { caseId: c.id, partyRole: 'MEMBER', status: 'OPEN' }, data: { status: 'MET', resolvedAt: new Date() } });
        return { caseId: c.id, result: written };
      },
    });
  },

  async submitEvidence(actor: Actor, caseId: string, b: { description: string; sha256: string; title?: string; fileName?: string }, idempotencyKey?: string) {
    return mutate({
      actor,
      action: 'EVIDENCE_SUBMITTED',
      scope: caseId,
      idempotencyKey,
      body: b,
      run: async (ctx) => {
        const c = await lockCase(ctx.tx, caseId);
        if (c.reporterUserId !== actor.id) throw notFoundCase();
        if (!PARTY_SUBMIT_STATUSES.includes(c.status as CaseStatus)) throw caseError(409, 'CASE_NOT_ACCEPTING', 'Hồ sơ hiện không nhận thêm thông tin', { status: c.status });
        const written = await writeEvidence(ctx.tx, c, actor, 'EXTERNAL_DOCUMENT', 'MEMBER', b);
        await ctx.tx.gymCaseDeadline.updateMany({ where: { caseId: c.id, partyRole: 'MEMBER', status: 'OPEN' }, data: { status: 'MET', resolvedAt: new Date() } });
        return { caseId: c.id, result: written };
      },
    });
  },

  // ── Admin thay mặt hội viên (nguồn gốc ADMIN_RECEIVED_ON_BEHALF) ──

  async statementOnBehalf(actor: Actor, caseId: string, b: { text: string; supplementReason?: string }, idempotencyKey?: string) {
    assertAdmin(actor);
    return mutate({
      actor,
      action: 'STATEMENT_ON_BEHALF',
      scope: caseId,
      idempotencyKey,
      body: b,
      run: async (ctx) => {
        const c = await lockCase(ctx.tx, caseId);
        assertInvestigator(actor, c);
        if (!INVESTIGATION_STATUSES.includes(c.status as CaseStatus)) throw stateNotAllowed(c, INVESTIGATION_STATUSES);
        return { caseId: c.id, result: await writeStatement(ctx.tx, c, 'ADMIN_ON_BEHALF', actor.id, 'ADMIN_RECEIVED_ON_BEHALF', b) };
      },
    });
  },

  async evidenceOnBehalf(actor: Actor, caseId: string, b: { description: string; sha256: string; title?: string; fileName?: string }, idempotencyKey?: string) {
    assertAdmin(actor);
    return mutate({
      actor,
      action: 'EVIDENCE_ON_BEHALF',
      scope: caseId,
      idempotencyKey,
      body: b,
      run: async (ctx) => {
        const c = await lockCase(ctx.tx, caseId);
        assertInvestigator(actor, c);
        if (!INVESTIGATION_STATUSES.includes(c.status as CaseStatus)) throw stateNotAllowed(c, INVESTIGATION_STATUSES);
        return { caseId: c.id, result: await writeEvidence(ctx.tx, c, actor, 'ADMIN_RECEIVED_ON_BEHALF', 'ADMIN', b) };
      },
    });
  },

  // ── Đọc ──

  /** INT-15 (chỉ đọc, admin): các membership của người báo cáo TẠI GYM CỦA KHIẾU NẠI, mới nhất trước, để admin chọn một cái thay vì gõ id. */
  async membershipOptions(actor: Actor, complaintId: string) {
    assertAdmin(actor);
    requireUuid(complaintId);
    const complaint = await prisma.gymComplaint.findUnique({ where: { id: complaintId }, select: { gymId: true, reporterUserId: true, gym: { select: { id: true, brandId: true } } } });
    if (!complaint) throw caseError(404, 'COMPLAINT_NOT_FOUND', 'Không tìm thấy khiếu nại');
    if (!complaint.reporterUserId) return { items: [] };
    const rows = await prisma.gymMembershipContract.findMany({
      // Cùng quy tắc với check-in: gói của brand, mua ở chi nhánh nào cũng chọn được (gym không brand: mua tại chính nó).
      where: { clientId: complaint.reporterUserId, ...membershipUsableAtGymWhere(complaint.gym) },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      include: { plan: { select: { name: true } } },
    });
    return {
      items: rows.map((m) => {
        const block = membershipRefundBlock(m);
        const reason = block === 'STATUS' ? 'STATUS_NOT_REFUNDABLE' : block === 'NO_PAYMENT' ? 'NO_PAYMENT' : m.payoutReleasedAt ? 'PAYOUT_ALREADY_RELEASED' : undefined;
        return {
          membershipId: m.id,
          purchaseGymId: m.gymId,
          planName: m.plan.name,
          status: m.status,
          startDate: m.startDate,
          endDate: m.endDate,
          price: m.priceAtPurchase.toString(),
          refundable: reason === undefined,
          ...(reason ? { reasonNotRefundable: reason } : {}),
        };
      }),
    };
  },

  async list(actor: Actor, q: { status?: string; limit: number; offset: number }) {
    assertAdmin(actor);
    const where = q.status ? { status: q.status as any } : {};
    const [rows, total] = await Promise.all([
      prisma.gymComplaintCase.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], take: q.limit, skip: q.offset, include: { complaint: { select: { issueType: true, source: true, status: true, description: true } } } }),
      prisma.gymComplaintCase.count({ where }),
    ]);
    await logAccess(prisma, rows.map((r) => ({ caseId: r.id, viewer: actor, action: 'VIEW_CASE' as const })));
    return {
      total,
      items: rows.map((r) => ({ ...summary(r), issueType: r.complaint.issueType, complaintStatus: r.complaint.status, descriptionPreview: r.complaint.description.slice(0, 160) })),
    };
  },

  async history(actor: Actor, caseId: string, q: { limit: number; offset: number }) {
    assertAdmin(actor);
    requireUuid(caseId);
    const c = await prisma.gymComplaintCase.findUnique({ where: { id: caseId }, select: { id: true } });
    if (!c) throw notFoundCase();
    const [items, total] = await Promise.all([
      prisma.gymCaseEvent.findMany({ where: { caseId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: q.limit, skip: q.offset }),
      prisma.gymCaseEvent.count({ where: { caseId } }),
    ]);
    return { total, items: items.map((e) => ({ id: e.id, action: e.action, actorUserId: e.actorUserId, actorRole: e.actorRole, fromStatus: e.fromStatus, toStatus: e.toStatus, note: e.note, createdAt: e.createdAt })) };
  },

  async getForAdmin(actor: Actor, caseId: string) {
    assertAdmin(actor);
    requireUuid(caseId);
    const c = await prisma.gymComplaintCase.findUnique({ where: { id: caseId }, include: { complaint: true } });
    if (!c) throw notFoundCase();
    const [claims, evidence, statements, shares, assessments, findings, proposals, executions, events, gym, membership] = await Promise.all([
      prisma.gymCaseClaim.findMany({ where: { caseId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
      prisma.gymCaseEvidence.findMany({ where: { caseId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
      prisma.gymCaseStatement.findMany({ where: { caseId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
      prisma.gymCaseShare.findMany({ where: { caseId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
      prisma.gymCaseAssessment.findMany({ where: { caseId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
      prisma.gymCaseFinding.findMany({ where: { caseId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
      prisma.gymCaseProposal.findMany({ where: { caseId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], include: { approvals: { orderBy: { createdAt: 'asc' } } } }),
      prisma.gymCaseExecution.findMany({ where: { caseId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
      prisma.gymCaseEvent.findMany({ where: { caseId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 200 }),
      prisma.gym.findUnique({ where: { id: c.gymId }, select: { id: true, name: true, ownerId: true, status: true, operationalStatus: true } }),
      c.membershipId ? prisma.gymMembershipContract.findUnique({ where: { id: c.membershipId } }) : Promise.resolve(null),
    ]);
    const replacedIds = await replacedApprovalIds(prisma, caseId);
    const approved = [...proposals].reverse().find((p) => p.approvals.some((a) => a.result === 'APPROVED' && !replacedIds.includes(a.id))) ?? null;
    const outcome = (approved?.outcome ?? null) as Outcome | null;
    const approvalId = approved?.approvals.find((a) => a.result === 'APPROVED')?.id ?? null;
    const financial = financialOf(c, outcome, executions, approvalId);
    const supplement = await supplementPreview(prisma, c, outcome, approvalId);
    await logAccess(prisma, [{ caseId, viewer: actor, action: 'VIEW_CASE' }, ...evidence.map((e) => ({ caseId, viewer: actor, action: 'VIEW_EVIDENCE' as const, evidenceId: e.id }))]);
    const reporterNames = await resolveDisplayNamesBatch(c.complaint.reporterUserId ? [c.complaint.reporterUserId] : []);
    const latestProposal = proposals[proposals.length - 1] ?? null;
    const unassessed = claims.filter((cl) => !assessments.some((a) => a.claimId === cl.id)).length;
    const allowedActions = computeAllowedActions(actor, c, {
      claims: claims.length,
      unassessed,
      hasFinding: findings.length > 0,
      hasProposal: !!latestProposal,
      latestProposerId: latestProposal?.proposerId ?? null,
      pendingReplacementProposer: (await prisma.gymCaseDecisionReplacement.findFirst({ where: { caseId, approvedAt: null, rejectedAt: null }, select: { proposedBy: true } }))?.proposedBy ?? null,
      approvedOutcomeIsKnown: !!approved,
      lastExecState: executions[executions.length - 1]?.state ?? null,
      gymOwnerId: gym?.ownerId ?? null,
      linkedUserIds: await gymLinkedUserIds(prisma, c.gymId),
    });
    return {
      case: summary(c),
      complaint: { id: c.complaint.id, status: c.complaint.status, source: c.complaint.source, issueType: c.complaint.issueType, description: c.complaint.description, photoTokens: c.complaint.photoTokens, reporterUserId: c.complaint.reporterUserId, reporterName: (c.complaint.reporterUserId ? reporterNames.get(c.complaint.reporterUserId) : undefined) ?? null, adminResponse: c.complaint.adminResponse, resolvedAt: c.complaint.resolvedAt },
      gym,
      membership: membership
        ? { id: membership.id, status: membership.status, startDate: membership.startDate, endDate: membership.endDate, priceAtPurchase: membership.priceAtPurchase.toString(), paymentTxnId: membership.paymentTxnId }
        : null,
      claims,
      evidence: evidence.map((e) => ({ ...e, partySubmitted: e.submittedBy !== null, provenanceLabel: provenanceLabelVi(e.provenanceType), verificationStatus: verificationOf(e.source), verificationLabel: verificationLabelVi(verificationOf(e.source)) })),
      refundQuote: await fixedRefundOf(prisma, caseId).then((q) => (q ? { amount: q.amount.toString(), pricePaid: q.pricePaid.toString(), quotedAt: q.quotedAt, durationDays: q.durationDays, startDate: q.startDate, endDate: q.endDate, paymentTxnId: q.paymentTxnId } : null)),
      replacement: await prisma.gymCaseDecisionReplacement.findFirst({ where: { caseId }, orderBy: { createdAt: 'desc' }, select: { id: true, oldApprovalId: true, proposedBy: true, reason: true, createdAt: true, approvedBy: true, approvedAt: true, rejectedBy: true, rejectedAt: true } }),
      sla: { ...slaOf(c.complaint.createdAt, new Date()), warnedAt: c.slaWarnedAt, overdueAt: c.slaOverdueAt },
      moreInfo: await moreInfoOf(prisma, c),
      deadlines: (await prisma.gymCaseDeadline.findMany({ where: { caseId }, orderBy: { createdAt: 'asc' } })).map((d) => ({ ...d, effectiveDueAt: new Date(d.dueAt.getTime() + d.pausedSeconds * 1000), paused: d.pausedAt !== null })),
      appeal: await adminAppealView(c),
      statements,
      shares,
      assessments,
      findings,
      proposals: proposals.map((p) => ({ ...p, outcomeLabel: outcomeLabelVi(p.outcome as Outcome) })),
      decision: approved ? { proposalId: approved.id, outcome: approved.outcome, outcomeLabel: outcomeLabelVi(approved.outcome as Outcome), approvalId: approved.approvals.find((a) => a.result === 'APPROVED')!.id } : null,
      execution: { status: c.execStatus, decisionId: c.execDecisionId, history: executions.map((x) => ({ id: x.id, decisionId: x.decisionId, outcome: x.outcome, state: x.state, attempt: x.attempt, blockedReason: x.blockedReason, note: x.note, createdAt: x.createdAt, actorUserId: x.actorUserId })) },
      financial,
      supplement,
      closure: closureOf(c.status as CaseStatus, c.execStatus, financial),
      allowedActions,
      events: events.map((e) => ({ id: e.id, action: e.action, actorUserId: e.actorUserId, actorRole: e.actorRole, fromStatus: e.fromStatus, toStatus: e.toStatus, note: e.note, createdAt: e.createdAt })),
    };
  },

  // ── Hội viên đọc ──

  async listForMember(actor: Actor) {
    const rows = await prisma.gymComplaintCase.findMany({ where: { reporterUserId: actor.id }, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], take: 100 });
    await logAccess(prisma, rows.map((r) => ({ caseId: r.id, viewer: actor, action: 'VIEW_CASE' as const })));
    const infos = new Map<string, MoreInfoState | null>();
    for (const r of rows) infos.set(r.id, await moreInfoOf(prisma, r));
    return { items: rows.map((r) => ({ id: r.id, complaintId: r.complaintId, progress: partyProgressLabel(r.status, r.execStatus, 'MEMBER', infos.get(r.id) ?? null), createdAt: r.createdAt, canSubmit: gymCaseEnabled() && PARTY_SUBMIT_STATUSES.includes(r.status as CaseStatus) })) };
  },

  /** Case mà user không gửi thì với họ không tồn tại (404, không phải 403). Người của Gym không thấy gì (bên bị khóa). */
  async getForMember(actor: Actor, caseId: string) {
    requireUuid(caseId);
    const c = await prisma.gymComplaintCase.findUnique({ where: { id: caseId }, include: { complaint: true } });
    const kind = c ? viewerKind({ userId: actor.id, role: actor.role }, c) : 'NONE';
    if (!c || kind !== 'MEMBER') throw notFoundCase();
    const [evidenceAll, statementsAll, shares, proposals, executions] = await Promise.all([
      prisma.gymCaseEvidence.findMany({ where: { caseId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
      prisma.gymCaseStatement.findMany({ where: { caseId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
      prisma.gymCaseShare.findMany({ where: { caseId } }),
      prisma.gymCaseProposal.findMany({ where: { caseId }, include: { approvals: true } }),
      prisma.gymCaseExecution.findMany({ where: { caseId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
    ]);
    const evidence = evidenceAll.filter((e) => evidenceVisibleTo(e, kind, actor.id, c.gymId, shares));
    const statements = statementsAll.filter((s) => statementVisibleTo(s, kind, actor.id, shares));
    const replacedIds = await replacedApprovalIds(prisma, caseId);
    const approved = [...proposals].reverse().find((p) => p.approvals.some((a) => a.result === 'APPROVED' && !replacedIds.includes(a.id))) ?? null;
    const financial = financialOf(c, (approved?.outcome ?? null) as Outcome | null, executions, approved?.approvals.find((a) => a.result === 'APPROVED')?.id ?? null);
    await logAccess(prisma, [{ caseId, viewer: actor, action: 'VIEW_CASE' }, ...evidence.map((e) => ({ caseId, viewer: actor, action: 'VIEW_EVIDENCE' as const, evidenceId: e.id }))]);
    const resolved = c.status === 'DECISION_APPROVED' && c.execStatus === 'BUSINESS_DONE';
    const mi = await moreInfoOf(prisma, c);
    return {
      case: { id: c.id, complaintId: c.complaintId, progress: partyProgressLabel(c.status, c.execStatus, 'MEMBER', mi), createdAt: c.createdAt, canSubmit: gymCaseEnabled() && PARTY_SUBMIT_STATUSES.includes(c.status as CaseStatus) },
      moreInfo: moreInfoViewFor('MEMBER', mi),
      complaint: { issueType: c.complaint.issueType, description: c.complaint.description },
      evidence: evidence.map((e) => ({ id: e.id, source: e.source, subject: e.subject, capturedAt: e.capturedAt, snapshotVersion: e.snapshotVersion, payload: e.payload, mine: e.submittedBy === actor.id })),
      statements: statements.map((s) => ({ id: s.id, partyRole: s.partyRole, version: s.version, text: s.text, supplementReason: s.supplementReason, createdAt: s.createdAt, mine: s.authorUserId === actor.id })),
      // Chỉ câu chữ về tiền an toàn cho hội viên: không nhóm nội bộ, không thiếu hụt phía nền tảng, "đã ghi vào ví" chỉ
      // khi payment xác nhận.
      appeal: await memberAppealView(c),
      money: resolved ? memberFinancialView(financial) : null,
      resolution: resolved && approved ? { text: c.complaint.adminResponse } : null,
    };
  },
};

/** A1: kháng nghị như màn admin cần. */
async function adminAppealView(c: { id: string; status: string; execStatus: string }) {
  const appeal = await prisma.gymCaseAppeal.findUnique({ where: { caseId: c.id } });
  if (!appeal) return null;
  const win = appealWindow(appeal.noticeAt, appeal.filedAt);
  return { id: appeal.id, status: appeal.status, filedBy: appeal.filedBy, reason: appeal.reason, filedAt: appeal.filedAt, noticeAt: appeal.noticeAt, windowClosedAt: win.closesAt, reviewerId: appeal.reviewerId, assignedAt: appeal.assignedAt, reviewedFindingId: appeal.reviewedFindingId };
}

/** A1: hội viên được làm gì về kháng nghị (không lộ danh tính người xét, không trạng thái nội bộ). */
async function memberAppealView(c: { id: string; status: string; execStatus: string }) {
  const appeal = await prisma.gymCaseAppeal.findUnique({ where: { caseId: c.id } });
  if (appeal) return { used: true, canFile: false, progress: appeal.status === 'DECIDED' ? 'Đã có kết quả kháng nghị' : 'Đang xem xét kháng nghị', filedAt: appeal.filedAt };
  const concluded = c.status === 'DECISION_APPROVED' && c.execStatus === 'BUSINESS_DONE';
  const notice = await prisma.gymCaseNotice.findFirst({ where: { caseId: c.id, kind: 'CONCLUSION', recipientRole: 'MEMBER', delivered: true }, orderBy: { createdAt: 'desc' } });
  const win = appealWindow(notice?.createdAt ?? null, new Date());
  return { used: false, canFile: concluded && win.open, closesAt: win.closesAt, progress: null as string | null, filedAt: null as Date | null };
}

function provenanceLabelVi(p: string): string {
  switch (p) {
    case 'SERVER_OBSERVED':
      return 'Hệ thống ghi nhận';
    case 'USER_REPORTED_STORED':
      return 'Người dùng cung cấp (chưa kiểm chứng)';
    case 'EXTERNAL_DOCUMENT':
      return 'Tài liệu bên ngoài (người dùng khai hash, chưa kiểm chứng)';
    case 'ADMIN_RECEIVED_ON_BEHALF':
      return 'Admin nhận hộ';
    default:
      return 'Trường cũ của khiếu nại';
  }
}

/**
 * MỘT điều kiện hoàn tiền cấp membership của đường case (E1): ACTIVE hoặc EXPIRED (kỳ có thể kết thúc khi case đang
 * chạy), có khoản thanh toán ghi nhận. assertRefundable ném lỗi từ nó; INT-15 membership-options đọc nó. Phép kiểm
 * "tiền đã giải phóng" phản chiếu nhánh số-tiền-cố-định của membershipService.refundByAdmin.
 */
export function membershipRefundBlock(m: { status: string; paymentTxnId: string | null }): 'STATUS' | 'NO_PAYMENT' | null {
  if (m.status !== 'ACTIVE' && m.status !== 'EXPIRED') return 'STATUS';
  if (!m.paymentTxnId) return 'NO_PAYMENT';
  return null;
}

/** Outcome hoàn tiền cần membership còn hoàn được NGAY BÂY GIỜ (bên thực thi hỏi lại refundByAdmin lúc thực thi). */
export async function assertRefundable(db: Db, c: { id: string; gymId: string; membershipId: string | null; reporterUserId: string }) {
  if (!c.membershipId) throw caseError(409, 'MEMBERSHIP_REQUIRED', 'Hồ sơ chưa gắn gói hội viên nên không đề xuất hoàn tiền được');
  const m = await db.gymMembershipContract.findUnique({ where: { id: c.membershipId }, include: { plan: { select: { brandId: true } } } });
  if (!m) throw caseError(404, 'MEMBERSHIP_NOT_FOUND', 'Không tìm thấy gói hội viên');
  const caseGym = await db.gym.findUnique({ where: { id: c.gymId }, select: { id: true, brandId: true } });
  if (!caseGym || !isMembershipUsableAtGym(m, caseGym) || m.clientId !== c.reporterUserId) throw caseError(409, 'MEMBERSHIP_MISMATCH', 'Gói hội viên không thuộc người phản ánh hoặc không dùng được tại chi nhánh của hồ sơ');
  const block = membershipRefundBlock(m);
  if (block === 'STATUS') throw caseError(409, 'MEMBERSHIP_NOT_REFUNDABLE', 'Gói hội viên không còn ở trạng thái hoàn được', { status: m.status });
  if (block === 'NO_PAYMENT') throw caseError(409, 'MEMBERSHIP_NOT_REFUNDABLE', 'Gói hội viên chưa có giao dịch thanh toán để hoàn');
  const quote = await db.gymCaseRefundQuote.findUnique({ where: { caseId: c.id } });
  if (!quote) throw caseError(409, 'REFUND_QUOTE_MISSING', 'Hồ sơ chưa chốt số tiền hoàn tại ngày khiếu nại nên không hoàn tiền được');
}

/**
 * Q5: các quyết định TRƯỚC của case đã chi bao nhiêu. Case "có một khoản hoàn phía sau" khi một outcome hoàn tiền đã
 * xong (BUSINESS_DONE) dưới một quyết định khác `exceptDecisionId`. refundedSoFar = mọi thứ payment-service đã xác nhận
 * cho hội viên qua các lần thực thi đó (khoản hoàn gốc và mọi khoản hoàn bù). Chỉ đọc.
 */
export async function priorRefundFacts(db: Db, caseId: string, exceptDecisionId?: string): Promise<{ refundedSoFar: number; shortfall: number; decisionIds: string[] } | null> {
  const rows = await db.gymCaseExecution.findMany({ where: { caseId, state: 'BUSINESS_DONE', ...(exceptDecisionId ? { decisionId: { not: exceptDecisionId } } : {}) }, select: { decisionId: true, outcome: true, response: true } });
  const refunds = rows.filter((r) => isRefundOutcome(r.outcome as Outcome));
  if (refunds.length === 0) return null;
  const refundedSoFar = rows.filter((r) => hasPaymentStep(r.outcome as Outcome)).reduce((sum, r) => sum + Number((r.response as { payment?: { refundedToClient?: string | null } } | null)?.payment?.refundedToClient ?? 0), 0);
  const shortfall = rows.reduce((sum, r) => sum + Number((r.response as { payment?: { releaseShortfall?: string | null } } | null)?.payment?.releaseShortfall ?? 0), 0);
  return { refundedSoFar: Math.round(refundedSoFar * 100) / 100, shortfall: Math.round(shortfall * 100) / 100, decisionIds: refunds.map((r) => r.decisionId) };
}

/** Q5: số hoàn bù còn hoàn được NGAY BÂY GIỜ: giá đã trả (báo giá của chính case, không bao giờ vượt giá membership) trừ mọi khoản đã hoàn, cắt xuống 1.000. */
export async function supplementAvailable(db: Db, c: { id: string; membershipId: string | null }, refundedSoFar: number): Promise<number> {
  const quote = await db.gymCaseRefundQuote.findUnique({ where: { caseId: c.id } });
  if (!quote) throw caseError(409, 'REFUND_QUOTE_MISSING', 'Hồ sơ chưa chốt số tiền hoàn tại ngày khiếu nại nên không tính được phần hoàn thêm');
  const m = c.membershipId ? await db.gymMembershipContract.findUnique({ where: { id: c.membershipId }, select: { priceAtPurchase: true } }) : null;
  const price = Math.min(Number(quote.pricePaid), m ? Number(m.priceAtPurchase) : Number(quote.pricePaid));
  return supplementaryRefundAmount(price, refundedSoFar);
}

/**
 * N15A-05: lần thực thi hoàn bù của kháng nghị SẼ hoàn bao nhiêu (chỉ phần chênh lệch), để admin xác nhận đúng con số.
 * Chỉ đọc; null với mọi outcome khác, sau khi quyết định đó đã thực thi, hoặc khi không suy ra được (chính lần thực thi
 * kiểm lại mọi thứ).
 */
async function supplementPreview(db: Db, c: { id: string; membershipId: string | null; execStatus: string }, outcome: Outcome | null, approvalId: string | null): Promise<{ amount: string; refundedSoFar: string } | null> {
  if (outcome !== 'REFUND_APPEAL_SUPPLEMENT' || c.execStatus === 'BUSINESS_DONE') return null;
  try {
    const prior = await priorRefundFacts(db, c.id, approvalId ?? undefined);
    if (!prior) return null;
    const amount = await supplementAvailable(db, c, prior.refundedSoFar);
    return { amount: amount.toFixed(2), refundedSoFar: prior.refundedSoFar.toFixed(2) };
  } catch {
    return null;
  }
}

/** E1: số tiền đã cố định cho case (ghi khi mở). */
export async function fixedRefundOf(db: Db, caseId: string) {
  return db.gymCaseRefundQuote.findUnique({ where: { caseId } });
}

async function writeStatement(tx: Tx, c: CaseRow, partyRole: 'MEMBER' | 'ADMIN_ON_BEHALF', authorId: string, source: string, b: { text: string; supplementReason?: string }) {
  const last = await tx.gymCaseStatement.findFirst({ where: { caseId: c.id, partyRole }, orderBy: { version: 'desc' } });
  const version = (last?.version ?? 0) + 1;
  if (version > 1 && !b.supplementReason) throw caseError(400, 'SUPPLEMENT_REASON_REQUIRED', 'Lời khai bổ sung cần ghi lý do bổ sung');
  const row = await tx.gymCaseStatement.create({
    data: { caseId: c.id, partyRole, authorUserId: authorId, version, source, text: b.text, supplementReason: version > 1 ? b.supplementReason! : null, supersedesId: last?.id ?? null, contentHash: statementHash({ partyRole, version, text: b.text, supplementReason: b.supplementReason }) },
  });
  return { id: row.id, version };
}

async function writeEvidence(tx: Tx, c: CaseRow, actor: Actor, provenance: 'EXTERNAL_DOCUMENT' | 'ADMIN_RECEIVED_ON_BEHALF', role: string, b: { description: string; sha256: string; title?: string; fileName?: string }) {
  const sha = b.sha256.toLowerCase();
  const dup = await tx.gymCaseEvidence.findFirst({ where: { caseId: c.id, source: 'PARTY_DOCUMENT', subject: sha } });
  if (dup) throw caseError(409, 'EVIDENCE_DUPLICATE', 'Tài liệu có cùng mã sha256 đã được nộp trong hồ sơ này');
  const row = await insertEvidence(
    tx,
    c,
    { source: 'PARTY_DOCUMENT', subject: sha, provenanceType: provenance, eventAt: null, sensitivity: 'NORMAL', payload: { description: b.description, declaredSha256: sha, title: b.title ?? null, fileName: b.fileName ?? null, verification: 'DECLARED_NOT_VERIFIED' } },
    { submittedBy: actor.id, submittedRole: role },
  );
  return { id: row.id };
}

export function financialOf(
  c: { execStatus: string; caseClass?: CaseClass | null },
  outcome: Outcome | null,
  allExecutions: Array<{ state: string; blockedReason: string | null; response: unknown; createdAt: Date; decisionId?: string }>,
  /** N15A-05: view tiền nói về quyết định HIỆN HÀNH: sau một kháng nghị, khoản hoàn của quyết định cũ không được hiện như tiền của quyết định này ("Đọc từ sổ cái" của khoản hoàn đầu). */
  decisionId?: string | null,
) {
  const own = decisionId ? allExecutions.filter((x) => x.decisionId === decisionId) : allExecutions;
  const executions = own.length === 0 && c.execStatus !== 'NOT_STARTED' ? allExecutions : own;
  const done = [...executions].reverse().find((x) => x.state === 'BUSINESS_DONE');
  const blocked = [...executions].reverse().find((x) => x.state === 'BLOCKED');
  const obs = (done?.response as { payment?: PaymentObservation } | null)?.payment ?? null;
  return deriveFinancialView({ outcome, execStatus: c.execStatus, observation: obs ? { ...obs, observedAt: obs.observedAt ?? done!.createdAt.toISOString() } : null, blockedReason: blocked?.blockedReason ?? null, caseClass: c.caseClass ?? null });
}

export interface AllowedAction {
  action: string;
  allowed: boolean;
  reason?: string;
}
function computeAllowedActions(
  actor: Actor,
  c: CaseRow,
  x: { claims: number; unassessed: number; hasFinding: boolean; hasProposal: boolean; latestProposerId: string | null; pendingReplacementProposer: string | null; linkedUserIds: string[]; approvedOutcomeIsKnown: boolean; lastExecState: string | null; gymOwnerId: string | null },
): AllowedAction[] {
  const isInv = c.investigatorId === actor.id;
  const open = !TERMINAL_STATUSES.includes(c.status as CaseStatus);
  const st = c.status as CaseStatus;
  const flag = gymCaseEnabled();
  const A = (action: string, ok: boolean, reason?: string): AllowedAction => ({ action, allowed: flag && ok, ...(!(flag && ok) ? { reason: !flag ? 'GYM_CASE_DISABLED' : reason } : {}) });
  const party = actor.id === c.reporterUserId || actor.id === x.gymOwnerId || x.linkedUserIds.includes(actor.id);
  const needInv = (ok: boolean, why: string) => (isInv ? (ok ? undefined : why) : 'NOT_INVESTIGATOR');
  const list: AllowedAction[] = [];
  const push = (action: string, reason: string | undefined) => list.push(A(action, reason === undefined, reason));
  push('ASSIGN', !open ? 'CASE_CLOSED' : c.execStatus !== 'NOT_STARTED' ? 'EXECUTION_STARTED' : party ? 'CONFLICT_OF_INTEREST' : undefined);
  push('RECOLLECT_EVIDENCE', needInv(open, 'CASE_CLOSED'));
  push('ADD_CLAIM', needInv(INVESTIGATION_STATUSES.includes(st), 'STATE_NOT_ALLOWED'));
  push('ADD_STATEMENT_ON_BEHALF', needInv(INVESTIGATION_STATUSES.includes(st), 'STATE_NOT_ALLOWED'));
  push('ADD_EVIDENCE_ON_BEHALF', needInv(INVESTIGATION_STATUSES.includes(st), 'STATE_NOT_ALLOWED'));
  push('SHARE', needInv(INVESTIGATION_STATUSES.includes(st), 'STATE_NOT_ALLOWED'));
  push('REQUEST_MORE_INFO', needInv(['COLLECTING', 'AWAITING_PARTIES', 'ASSESSING', 'FINDING_RECORDED'].includes(st), 'STATE_NOT_ALLOWED'));
  push('ADD_ASSESSMENT', needInv(st === 'ASSESSING' && x.claims > 0, x.claims === 0 ? 'CLAIM_REQUIRED' : 'STATE_NOT_ALLOWED'));
  push('RECORD_FINDING', needInv(st === 'ASSESSING' && x.claims > 0 && x.unassessed === 0, x.unassessed > 0 ? 'ASSESSMENT_REQUIRED' : 'STATE_NOT_ALLOWED'));
  push('PROPOSE', needInv(st === 'FINDING_RECORDED' && x.hasFinding, 'STATE_NOT_ALLOWED'));
  push('ACK_EVIDENCE_CHANGE', needInv(open, 'CASE_CLOSED'));
  const canApprove = st === 'AWAITING_APPROVAL' && actor.role === 'ADMIN' && !isInv && actor.id !== x.latestProposerId && !party;
  const approveReason = st !== 'AWAITING_APPROVAL' ? 'STATE_NOT_ALLOWED' : actor.id === x.latestProposerId ? 'SELF_APPROVAL_FORBIDDEN' : isInv ? 'SELF_APPROVAL_FORBIDDEN' : party ? 'CONFLICT_OF_INTEREST' : undefined;
  push('APPROVE', canApprove ? undefined : approveReason ?? 'NOT_ALLOWED');
  push('REJECT', canApprove ? undefined : approveReason ?? 'NOT_ALLOWED');
  const execOk = st === 'DECISION_APPROVED' && ['NOT_STARTED', 'EXEC_BLOCKED'].includes(c.execStatus) && !party;
  push('EXECUTE', execOk ? undefined : st !== 'DECISION_APPROVED' ? 'DECISION_NOT_APPROVED' : party ? 'CONFLICT_OF_INTEREST' : c.execStatus === 'BUSINESS_DONE' ? 'ALREADY_EXECUTED' : 'EXECUTION_' + c.execStatus);
  push('RECONCILE_EXECUTION', c.execStatus === 'EXECUTING' ? undefined : 'NOTHING_TO_RECONCILE');
  // E3: thay thế quyết định đã duyệt mà chưa có tác động (service chứng minh lại "chưa có tác động" bằng sổ cái khi
  // được gọi)
  const repOn = replacementEnabled();
  const pendingRep = x.pendingReplacementProposer;
  const canProposeRep = st === 'DECISION_APPROVED' && ['NOT_STARTED', 'EXEC_BLOCKED'].includes(c.execStatus) && pendingRep === null && !party && actor.role === 'ADMIN';
  list.push({ action: 'PROPOSE_DECISION_REPLACEMENT', allowed: flag && repOn && canProposeRep, ...(flag && repOn && canProposeRep ? {} : { reason: !flag ? 'GYM_CASE_DISABLED' : !repOn ? 'DECISION_REPLACEMENT_DISABLED' : st !== 'DECISION_APPROVED' ? 'DECISION_NOT_APPROVED' : !['NOT_STARTED', 'EXEC_BLOCKED'].includes(c.execStatus) ? 'DECISION_HAS_EFFECT' : pendingRep !== null ? 'REPLACEMENT_PENDING' : party ? 'CONFLICT_OF_INTEREST' : 'NOT_ALLOWED' }) });
  const canDecideRep = pendingRep !== null && pendingRep !== actor.id && !party && actor.role === 'ADMIN';
  for (const a of ['APPROVE_DECISION_REPLACEMENT', 'REJECT_DECISION_REPLACEMENT']) list.push({ action: a, allowed: flag && repOn && canDecideRep, ...(flag && repOn && canDecideRep ? {} : { reason: !flag ? 'GYM_CASE_DISABLED' : !repOn ? 'DECISION_REPLACEMENT_DISABLED' : pendingRep === null ? 'NO_PENDING_REPLACEMENT' : pendingRep === actor.id ? 'SELF_APPROVAL_FORBIDDEN' : 'CONFLICT_OF_INTEREST' }) });
  push('ASSIGN_APPEAL_REVIEWER', st !== 'APPEAL_REVIEW' ? 'NO_APPEAL_WAITING' : party ? 'CONFLICT_OF_INTEREST' : undefined);
  return list;
}

export { casStatus, casData, logAccess, insertEvidence, summary };
