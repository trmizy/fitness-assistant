import { logger } from "@gym-coach/shared";
import {
  OPEN_STATUSES,
  buildProgramSnapshot,
  computeEffectiveState,
  fingerprintMatches,
  hashSnapshot,
  isOpenStatus,
  resolveTransition,
  toLegacyPtReviewStatus,
  TRANSITIONS,
  type CurrentFingerprint,
  type PlanReviewAction,
  type PlanReviewActorRole,
  type PlanReviewStatusValue,
  type ProgramSnapshotSource,
} from "./plan-review.engine";
import {
  PlanReviewSubjectChanged,
  PlanReviewUniqueViolation,
  type NewPlanReviewEvent,
  type PlanReviewRecord,
  type PlanReviewRepository,
} from "./plan-review.types";

/**
 * Workout Plan Review & Approval — client gửi WorkoutProgram HIỆN TẠI cho một PT; PT duyệt / yêu cầu sửa /
 * từ chối. Fitness-service sở hữu program nên review nằm ở đây: một DB, một transaction cho mỗi lần đổi trạng thái —
 * không nơi nào giả định có transaction xuyên DB (WorkoutPlan của ai-service chỉ là nguồn gốc, không bao giờ bị ghi).
 *
 * Lập trường bảo mật: danh tính người gọi CHỈ lấy từ session đã xác thực (không bao giờ từ body); quan hệ PT↔client
 * được suy lại từ hợp đồng ACTIVE chuẩn của user-service ở mỗi lần submit / xem / quyết định và FAIL CLOSED
 * (roster không đọc được là 503, không bao giờ là "cho phép" hay "đã thu hồi"); request không phải của bạn trả 404, không phải 403
 * (không cho dò IDOR); dữ liệu sức khỏe/cơ thể không bao giờ nằm trong snapshot.
 */

export interface PlanReviewError {
  status: number;
  code: string;
  message: string;
}
function fail(status: number, code: string, message: string): never {
  throw { status, code, message } satisfies PlanReviewError;
}

export interface PlanReviewDeps {
  repo: PlanReviewRepository;
  /** Program ACTIVE hiện tại của client, hoặc null. */
  loadCurrentProgram(clientUserId: string): Promise<ProgramSnapshotSource | null>;
  /** STRICT: danh sách id client ACTIVE chuẩn của PT. PHẢI throw khi bất kỳ lỗi nào (không bao giờ trả [] cho một sự cố). */
  fetchActiveClientIds(ptUserId: string): Promise<string[]>;
  /**
     * Giao hàng at-least-once: PHẢI throw khi lỗi (sự kiện khi đó còn pending và được thử lại) và PHẢI idempotent theo
     * `dedupeKey` (retry / crash giữa lúc giao và lúc đánh dấu không được thông báo hai lần). null => chưa nối kênh nào (sự kiện còn pending).
     */
  notify: ((n: PlanReviewNotification) => Promise<void>) | null;
  now(): Date;
}

/** Mang tính chung theo thiết kế: chỉ câu cố định — không bao giờ nội dung plan, ghi chú hay dữ liệu cơ thể/sức khỏe. */
export interface PlanReviewNotification {
  userId: string;
  text: string;
  /** REQUESTED => gửi tới PT; DECIDED => gửi tới client. */
  kind: "REQUESTED" | "DECIDED";
  requestId: string;
  /** Ổn định theo từng sự kiện outbox: user-service lưu một thông báo cho mỗi key. */
  dedupeKey: string;
  link: string;
}

export interface Actor {
  id: string;
  role?: string;
}

const NOTE_MAX = 1000;
const NOTE_MIN_FOR_NEGATIVE = 3;

function cleanNote(note: string | null | undefined, required: boolean): string | null {
  const trimmed = (note ?? "").trim();
  if (trimmed.length > NOTE_MAX) fail(400, "NOTE_TOO_LONG", `Ghi chú tối đa ${NOTE_MAX} ký tự`);
  if (required && trimmed.length < NOTE_MIN_FOR_NEGATIVE) fail(400, "NOTE_REQUIRED", "Cần ghi chú lý do/nội dung cần chỉnh sửa");
  return trimmed.length > 0 ? trimmed : null;
}

export function createPlanReviewService(deps: PlanReviewDeps) {

  async function roster(ptUserId: string): Promise<string[]> {
    try {
      return await deps.fetchActiveClientIds(ptUserId);
    } catch (err) {
      logger.warn({ err: (err as Error).message }, "[plan-review] contract roster unavailable — failing closed");
      fail(503, "AUTH_DEPENDENCY_UNAVAILABLE", "Không xác minh được hợp đồng PT lúc này. Vui lòng thử lại.");
    }
  }

  /** Chạy một thay đổi trạng thái dưới danh nghĩa SYSTEM, bỏ qua việc thua race (người khác đã chuyển nó rồi, không sao). */
  async function systemTransition(req: PlanReviewRecord, action: PlanReviewAction, note: string | null, notifyUserId: string | null) {
    const t = resolveTransition(req.status, action, "SYSTEM");
    return deps.repo.transition({
      id: req.id,
      fromStatuses: OPEN_STATUSES,
      expectedRevision: req.revision,
      toStatus: t.to,
      event: {
        type: t.event,
        actorUserId: null,
        actorRole: "SYSTEM",
        fromStatus: req.status,
        toStatus: t.to,
        contentHash: req.contentHash,
        note,
        notifyUserId,
      },
    });
  }

  /** Truy cập phía PT: 404 với request của người khác; kiểm lại hợp đồng ACTIVE; thu hồi request đang mở nếu hợp đồng đã kết thúc. */
  async function authorizePt(requestId: string, actor: Actor): Promise<PlanReviewRecord> {
    const req = await deps.repo.findById(requestId);
    if (!req || req.ptUserId !== actor.id) fail(404, "NOT_FOUND", "Không tìm thấy yêu cầu duyệt kế hoạch");
    const clients = await roster(actor.id);
    if (!clients.includes(req.clientUserId)) {
      if (isOpenStatus(req.status)) await systemTransition(req, "REVOKE_ACCESS", "Hợp đồng PT không còn hiệu lực", req.clientUserId);
      fail(403, "NO_ACTIVE_CONTRACT", "Bạn không còn hợp đồng hiệu lực với học viên này");
    }
    return req;
  }

  function authorizeClient(req: PlanReviewRecord | null, actor: Actor): PlanReviewRecord {
    if (!req || req.clientUserId !== actor.id) fail(404, "NOT_FOUND", "Không tìm thấy yêu cầu duyệt kế hoạch");
    return req;
  }

  function fingerprintOf(program: ProgramSnapshotSource): CurrentFingerprint {
    return { hash: hashSnapshot(buildProgramSnapshot(program)), version: program.version };
  }

  /** Plan như HIỆN TẠI (phiên bản đơn điệu + hash nội dung), hoặc null khi `subjectId` không còn là plan hiện tại của client. */
  async function currentFor(clientUserId: string, subjectId: string): Promise<CurrentFingerprint | null> {
    const program = await deps.loadCurrentProgram(clientUserId);
    if (!program || program.id !== subjectId) return null;
    return fingerprintOf(program);
  }

  /** Cho request VỪA được đọc/ghi (nên theo định nghĩa nó là như nó đang là): dùng ở nơi không cần so sánh trực tiếp. */
  const selfFingerprint = (req: PlanReviewRecord): CurrentFingerprint => ({ hash: req.contentHash, version: req.subjectVersion });

  function toView(req: PlanReviewRecord, current: CurrentFingerprint | null, opts: { includeSnapshot: boolean }) {
    const { snapshot, idempotencyKey: _ik, ...rest } = req;
    const effective = computeEffectiveState(req, current);
    return {
      ...rest,
      ...(opts.includeSnapshot ? { snapshot } : {}),
      effectiveState: effective,
      // F: "cảnh báo lệch phiên bản" — plan đã đổi sau khi request được gửi (phiên bản HOẶC nội dung).
      isOutdated: !fingerprintMatches(req, current),
      legacyPtReviewStatus: toLegacyPtReviewStatus(req.status),
    };
  }

  async function applyDecision(
    actor: Actor,
    id: string,
    action: Extract<PlanReviewAction, "APPROVE" | "REQUEST_CHANGES" | "REJECT">,
    input: { note?: string | null; expectedRevision?: number; expectedContentHash?: string },
  ) {
    if (actor.role !== "PT") fail(403, "ROLE_NOT_ALLOWED", "Chỉ PT mới được duyệt kế hoạch");
    const req = await authorizePt(id, actor);
    const note = cleanNote(input.note, action !== "APPROVE");

    // Phát lại idempotent: cùng PT lặp lại cùng quyết định (retry / bấm đúp) không phải lỗi.
    if (req.status === TRANSITIONS[action].to) {
      return { request: toView(req, await currentFor(req.clientUserId, req.subjectId), { includeSnapshot: true }), replayed: true };
    }
    const t = resolveTransitionOrFail(req.status, action, "PT", req);
    if (input.expectedContentHash && input.expectedContentHash !== req.contentHash) {
      fail(409, "STALE_REVISION", "Bạn đang xem một phiên bản kế hoạch đã cũ");
    }
    if (input.expectedRevision !== undefined && input.expectedRevision !== req.revision) {
      fail(409, "CONCURRENT_MODIFICATION", "Yêu cầu vừa được cập nhật, hãy tải lại");
    }

    // Client có thể đã sửa plan sau khi gửi: một quyết định trên nội dung không còn là plan thì không được tồn tại.
    // Kiểm tra nhanh trước (báo lỗi dễ hiểu + supersede gọn). Đây KHÔNG phải bảo đảm — repository kiểm lại phiên bản dưới khóa dòng
    // trong cùng transaction với việc đổi trạng thái (subjectGuard bên dưới), đóng cửa sổ check-rồi-làm.
    const current = await currentFor(req.clientUserId, req.subjectId);
    const supersedeAsOutdated = async (): Promise<never> => {
      await systemTransition(req, "SUPERSEDE", "Kế hoạch đã thay đổi sau khi gửi", req.ptUserId);
      return fail(409, "REVISION_OUTDATED", "Học viên đã chỉnh sửa kế hoạch sau khi gửi. Yêu cầu này đã được thay thế.");
    };
    if (!fingerprintMatches(req, current)) await supersedeAsOutdated();

    const decidedAt = deps.now();
    let updated: PlanReviewRecord | null;
    try {
      updated = await deps.repo.transition({
        id: req.id,
        fromStatuses: OPEN_STATUSES,
        expectedRevision: req.revision,
        toStatus: t.to,
        subjectGuard: { subjectId: req.subjectId, version: req.subjectVersion },
        patch: { decisionNote: note, decidedAt },
        event: {
          type: t.event,
          actorUserId: actor.id,
          actorRole: "PT",
          fromStatus: req.status,
          toStatus: t.to,
          contentHash: req.contentHash,
          note,
          notifyUserId: req.clientUserId,
        },
      });
    } catch (err) {
      // Plan đã đổi giữa lúc kiểm tra trước và lúc commit: guard nguyên tử từ chối quyết định và không ghi gì.
      if (err instanceof PlanReviewSubjectChanged) return supersedeAsOutdated();
      throw err;
    }
    if (!updated) {
      const latest = await deps.repo.findById(req.id);
      if (latest && latest.status === t.to) return { request: toView(latest, current, { includeSnapshot: true }), replayed: true };
      fail(409, "CONCURRENT_MODIFICATION", "Yêu cầu đã được xử lý bởi một thao tác khác");
    }
    return { request: toView(updated, current, { includeSnapshot: true }), replayed: false };
  }

  function resolveTransitionOrFail(from: PlanReviewStatusValue, action: PlanReviewAction, role: PlanReviewActorRole, req: PlanReviewRecord) {
    // Việc phát lại một quyết định đã áp dụng do caller xử lý; trạng thái cuối (hoặc bất hợp lệ khác) là 409.
    try {
      return resolveTransition(from, action, role);
    } catch {
      fail(409, "ILLEGAL_TRANSITION", `Không thể thực hiện thao tác này (trạng thái: ${req.status})`);
    }
  }

  return {
    /** Client gửi program HIỆN TẠI cho một PT mà họ có hợp đồng ACTIVE. */
    async submit(
      actor: Actor,
      input: { ptUserId: string; programId?: string; expectedVersion?: number; expectedContentHash?: string; idempotencyKey?: string; clientNote?: string | null },
    ) {
      if (input.ptUserId === actor.id) fail(400, "SELF_REVIEW", "Không thể tự gửi kế hoạch cho chính mình");
      const clients = await roster(input.ptUserId);
      if (!clients.includes(actor.id)) fail(403, "NO_ACTIVE_CONTRACT", "Bạn chưa có hợp đồng hiệu lực với PT này");
      const clientNote = cleanNote(input.clientNote, false);

      if (input.idempotencyKey) {
        const prior = await deps.repo.findByIdempotencyKey(actor.id, input.idempotencyKey);
        if (prior) {
          if (prior.ptUserId !== input.ptUserId || (input.programId && prior.subjectId !== input.programId)) {
            fail(409, "IDEMPOTENCY_KEY_REUSED", "Khóa idempotency đã được dùng cho một yêu cầu khác");
          }
          return { request: toView(prior, selfFingerprint(prior), { includeSnapshot: true }), replayed: true };
        }
      }

      const program = await deps.loadCurrentProgram(actor.id);
      if (!program) fail(404, "NO_CURRENT_PROGRAM", "Bạn chưa có kế hoạch tập luyện hiện tại để gửi");
      if (input.programId && input.programId !== program.id) fail(409, "PROGRAM_NOT_CURRENT", "Kế hoạch này không còn là kế hoạch hiện tại");
      if (input.expectedVersion !== undefined && input.expectedVersion !== program.version) {
        fail(409, "STALE_REVISION", "Kế hoạch đã thay đổi so với bản bạn đã xem để xác nhận");
      }

      const snapshot = buildProgramSnapshot(program);
      const contentHash = hashSnapshot(snapshot);
      const fp: CurrentFingerprint = { hash: contentHash, version: program.version };
      if (input.expectedContentHash && input.expectedContentHash !== contentHash) {
        fail(409, "STALE_REVISION", "Kế hoạch đã thay đổi so với bản bạn đang xem");
      }

      const subjectType = "WORKOUT_PROGRAM";
      const submittedEvent: NewPlanReviewEvent = {
        type: "SUBMITTED",
        actorUserId: actor.id,
        actorRole: "CLIENT",
        fromStatus: null,
        toStatus: "PENDING_REVIEW",
        contentHash,
        note: clientNote,
        notifyUserId: input.ptUserId,
      };
      const data = {
        clientUserId: actor.id,
        ptUserId: input.ptUserId,
        subjectId: program.id,
        subjectVersion: program.version,
        contentHash,
        sourcePlanId: program.sourcePlanId ?? null,
        aiPlanVersion: program.aiPlanVersion ?? null,
        snapshot,
        idempotencyKey: input.idempotencyKey ?? null,
        clientNote,
      };

      const attempt = async () => {
        const open = await deps.repo.findOpenForSubject(actor.id, subjectType, program.id);
        if (open) {
          if (open.ptUserId !== input.ptUserId) {
            fail(409, "OPEN_REQUEST_WITH_OTHER_PT", "Bạn đang có yêu cầu chờ duyệt với PT khác. Hãy huỷ yêu cầu đó trước.");
          }
          // Chỉ phát lại nếu là CÙNG trạng thái plan (phiên bản VÀ nội dung). A -> B -> A có cùng hash nhưng phiên bản mới hơn:
          // đó là một lần gửi mới (request cũ bị supersede bên dưới), không bao giờ lặng lẽ tái dùng cái cũ.
          if (fingerprintMatches(open, fp)) return { request: toView(open, fp, { includeSnapshot: true }), replayed: true };
          // Cùng PT, plan đã sửa: request cũ bị supersede trong cùng transaction với việc tạo request mới.
          const created = await deps.repo.createSubmission({
            data,
            submittedEvent,
            supersede: {
              id: open.id,
              expectedRevision: open.revision,
              event: {
                type: "SUPERSEDED",
                actorUserId: actor.id,
                actorRole: "CLIENT",
                fromStatus: open.status,
                toStatus: "SUPERSEDED",
                contentHash: open.contentHash,
                note: "Học viên đã gửi phiên bản kế hoạch mới",
                notifyUserId: null,
              },
            },
          });
          return { request: toView(created, fp, { includeSnapshot: true }), replayed: false };
        }
        const created = await deps.repo.createSubmission({ data, submittedEvent });
        return { request: toView(created, fp, { includeSnapshot: true }), replayed: false };
      };

      try {
        return await attempt();
      } catch (err) {
        if (err instanceof PlanReviewUniqueViolation) {
          // Thua race với một lần submit đồng thời (bấm đúp / hai thiết bị). Đọc lại; bên thắng quyết định cái nào đúng.
          if (err.target === "IDEMPOTENCY_KEY" && input.idempotencyKey) {
            const prior = await deps.repo.findByIdempotencyKey(actor.id, input.idempotencyKey);
            if (prior && prior.ptUserId === input.ptUserId) return { request: toView(prior, selfFingerprint(prior), { includeSnapshot: true }), replayed: true };
          }
          const open = await deps.repo.findOpenForSubject(actor.id, subjectType, program.id);
          if (open && open.ptUserId === input.ptUserId && fingerprintMatches(open, fp)) {
            return { request: toView(open, fp, { includeSnapshot: true }), replayed: true };
          }
          fail(409, "CONCURRENT_SUBMISSION", "Có một yêu cầu gửi khác đang được xử lý. Hãy tải lại.");
        }
        throw err;
      }
    },

    /** Client: các request của tôi (mới nhất trước). Danh sách không kèm snapshot. */
    async listMine(actor: Actor, opts: { subjectId?: string } = {}) {
      const rows = await deps.repo.listByClient(actor.id, opts);
      const program = await deps.loadCurrentProgram(actor.id);
      const fp = program ? fingerprintOf(program) : null;
      return rows.map((r) => toView(r, program && program.id === r.subjectId ? fp : null, { includeSnapshot: false }));
    },

    /** Hộp thư PT. Dòng từ client có hợp đồng không còn ACTIVE bị ẩn (và request đang mở của họ bị thu hồi). */
    async listInbox(actor: Actor, opts: { statuses?: readonly PlanReviewStatusValue[] } = {}) {
      if (actor.role !== "PT") fail(403, "ROLE_NOT_ALLOWED", "Chỉ PT mới có hộp thư duyệt kế hoạch");
      const clients = new Set(await roster(actor.id));
      const rows = await deps.repo.listByPt(actor.id, { statuses: opts.statuses ?? OPEN_STATUSES });
      const visible: PlanReviewRecord[] = [];
      for (const r of rows) {
        if (clients.has(r.clientUserId)) visible.push(r);
        else if (isOpenStatus(r.status)) await systemTransition(r, "REVOKE_ACCESS", "Hợp đồng PT không còn hiệu lực", r.clientUserId);
      }
      return visible.map((r) => toView(r, selfFingerprint(r), { includeSnapshot: false }));
    },

    async get(actor: Actor, id: string) {
      const req = actor.role === "PT" ? await authorizePt(id, actor) : authorizeClient(await deps.repo.findById(id), actor);
      return toView(req, await currentFor(req.clientUserId, req.subjectId), { includeSnapshot: true });
    },

    /** PT mở một request PENDING → IN_REVIEW. Idempotent khi đã IN_REVIEW. */
    async start(actor: Actor, id: string) {
      if (actor.role !== "PT") fail(403, "ROLE_NOT_ALLOWED", "Chỉ PT mới được mở yêu cầu duyệt");
      const req = await authorizePt(id, actor);
      if (req.status === "IN_REVIEW") return toView(req, selfFingerprint(req), { includeSnapshot: true });
      const t = resolveTransitionOrFail(req.status, "START", "PT", req);
      const updated = await deps.repo.transition({
        id: req.id,
        fromStatuses: ["PENDING_REVIEW"],
        expectedRevision: req.revision,
        toStatus: t.to,
        event: { type: t.event, actorUserId: actor.id, actorRole: "PT", fromStatus: req.status, toStatus: t.to, contentHash: req.contentHash },
      });
      if (!updated) {
        const latest = await deps.repo.findById(req.id);
        if (latest && latest.status === "IN_REVIEW") return toView(latest, selfFingerprint(latest), { includeSnapshot: true });
        fail(409, "CONCURRENT_MODIFICATION", "Yêu cầu đã được xử lý bởi một thao tác khác");
      }
      return toView(updated, selfFingerprint(updated), { includeSnapshot: true });
    },

    approve: (actor: Actor, id: string, input: { note?: string | null; expectedRevision?: number; expectedContentHash?: string } = {}) =>
      applyDecision(actor, id, "APPROVE", input),
    requestChanges: (actor: Actor, id: string, input: { note?: string | null; expectedRevision?: number; expectedContentHash?: string }) =>
      applyDecision(actor, id, "REQUEST_CHANGES", input),
    reject: (actor: Actor, id: string, input: { note?: string | null; expectedRevision?: number; expectedContentHash?: string }) =>
      applyDecision(actor, id, "REJECT", input),

    /** Client hủy request đang chờ của chính mình. Idempotent khi đã CANCELLED. */
    async cancel(actor: Actor, id: string) {
      const req = authorizeClient(await deps.repo.findById(id), actor);
      if (req.status === "CANCELLED") return { request: toView(req, null, { includeSnapshot: false }), replayed: true };
      const t = resolveTransitionOrFail(req.status, "CANCEL", "CLIENT", req);
      const updated = await deps.repo.transition({
        id: req.id,
        fromStatuses: OPEN_STATUSES,
        expectedRevision: req.revision,
        toStatus: t.to,
        event: {
          type: t.event, actorUserId: actor.id, actorRole: "CLIENT", fromStatus: req.status, toStatus: t.to,
          contentHash: req.contentHash, notifyUserId: req.ptUserId,
        },
      });
      if (!updated) {
        const latest = await deps.repo.findById(req.id);
        if (latest && latest.status === "CANCELLED") return { request: toView(latest, null, { includeSnapshot: false }), replayed: true };
        fail(409, "CONCURRENT_MODIFICATION", "Yêu cầu đã được PT xử lý, không thể huỷ");
      }
      return { request: toView(updated, null, { includeSnapshot: false }), replayed: false };
    },

    /** Audit trail. Cùng quy tắc truy cập với get(): PT có hợp đồng đã kết thúc nhận 403 và không có dữ liệu. */
    async events(actor: Actor, id: string) {
      if (actor.role === "PT") await authorizePt(id, actor);
      else authorizeClient(await deps.repo.findById(id), actor);
      const events = await deps.repo.listEvents(id);
      return events.map(({ notifyUserId: _n, ...e }) => e);
    },

    /** Số đếm cho badge. Client: request của mình + trạng thái review của plan hiện tại. PT: số request mở trong hộp thư (chỉ client đã xác minh). */
    async summary(actor: Actor) {
      if (actor.role === "PT") {
        const clients = new Set(await roster(actor.id));
        const rows = (await deps.repo.listByPt(actor.id, { statuses: OPEN_STATUSES })).filter((r) => clients.has(r.clientUserId));
        return {
          role: "PT" as const,
          pending: rows.filter((r) => r.status === "PENDING_REVIEW").length,
          inReview: rows.filter((r) => r.status === "IN_REVIEW").length,
        };
      }
      const rows = await deps.repo.listByClient(actor.id);
      const program = await deps.loadCurrentProgram(actor.id);
      const hash = program ? fingerprintOf(program) : null;
      const forCurrent = program ? rows.filter((r) => r.subjectId === program.id) : [];
      const latest = forCurrent[0] ?? null; // repo returns newest first
      const byStatus: Record<string, number> = {};
      for (const r of rows) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
      return {
        role: "CLIENT" as const,
        byStatus,
        currentPlan: program
          ? { programId: program.id, latestReview: latest ? toView(latest, hash, { includeSnapshot: false }) : null }
          : null,
      };
    },

    /** Outbox sweeper: at-least-once, idempotent theo từng sự kiện (notifiedAt). Không làm gì cho tới khi nối kênh giao. */
    async dispatchPendingNotifications(limit = 50) {
      if (!deps.notify) return { delivered: 0, skipped: 0, wired: false as const };
      const pending = await deps.repo.pendingNotifications(limit);
      let delivered = 0;
      for (const ev of pending) {
        if (!ev.notifyUserId) continue;
        try {
          // Chỉ văn bản chung: không bao giờ nội dung plan, ghi chú hay dữ liệu cơ thể trong một thông báo.
          const toPt = PT_BOUND_EVENTS.has(ev.type);
          await deps.notify({
            userId: ev.notifyUserId,
            text: notificationText(ev.type),
            kind: toPt ? "REQUESTED" : "DECIDED",
            requestId: ev.requestId,
            dedupeKey: `plan-review-event:${ev.id}`,
            link: toPt ? "/pt/plan-reviews" : "/client/training",
          });
          await deps.repo.markNotified(ev.id, deps.now());
          delivered += 1;
        } catch (err) {
          logger.warn({ err: (err as Error).message, eventId: ev.id }, "[plan-review] notification delivery failed — will retry");
        }
      }
      return { delivered, skipped: pending.length - delivered, wired: true as const };
    },
  };
}

/** Các sự kiện có người nhận là PT (việc mới/bị hủy/bị supersede); mọi sự kiện khác gửi cho client. */
const PT_BOUND_EVENTS = new Set(["SUBMITTED", "CANCELLED", "SUPERSEDED"]);

function notificationText(type: string): string {
  switch (type) {
    case "SUBMITTED": return "Có một kế hoạch tập luyện mới đang chờ bạn duyệt.";
    case "APPROVED": return "PT đã duyệt kế hoạch tập luyện của bạn.";
    case "CHANGES_REQUESTED": return "PT yêu cầu chỉnh sửa kế hoạch tập luyện của bạn.";
    case "REJECTED": return "PT đã từ chối kế hoạch tập luyện của bạn.";
    case "CANCELLED": return "Học viên đã huỷ yêu cầu duyệt kế hoạch.";
    case "ACCESS_REVOKED": return "Yêu cầu duyệt kế hoạch đã bị đóng vì hợp đồng PT không còn hiệu lực.";
    case "SUPERSEDED": return "Một yêu cầu duyệt kế hoạch đã được thay bằng phiên bản mới hơn.";
    default: return "Yêu cầu duyệt kế hoạch có cập nhật mới.";
  }
}

export type PlanReviewService = ReturnType<typeof createPlanReviewService>;
