import { createHash, randomUUID } from "node:crypto";
import { logger } from "@gym-coach/shared";
import { ApiError } from "../errors/api-error";
import { enqueueAiTask, type AiTaskName } from "../workers/queue-provider";
import { prisma, conversationRepository } from "../repositories/conversation.repository";
import { admitBillableGeneration } from "./generation-admission";
import { positiveIntEnv } from "../utils/env-int";
import { leaseStorage, registerFencedRunner, StaleLeaseError, type LeaseContext } from "./generation-lease-context";

/**
 * Điều phối idempotent bền vững cho việc sinh AI tính phí (V-T012.2 / V-T012.2.1).
 *
 * Danh tính: một dòng cho mỗi request logic (UNIQUE actor+key). `epoch` là danh tính bất biến của một lần THỰC THI ĐÃ TÍNH PHÍ của request đó; mở lại một dòng FAILED bắt đầu epoch+1 với plan đích mới. Message hàng đợi mang {operationId, epoch, planId, kind, actorUserId}; việc claim của worker từ chối mọi message không khớp
 * với lần thực thi chuẩn đã lưu, nên message trễ của lần thực thi cũ không bao giờ tác động lên lần mới. Tham chiếu hiển thị cho người dùng là operationId (lưu thành Plan.jobId lúc tạo plan); nó KHÔNG phải id message của transport, nên không có bước gắn job-id nào có thể lỗi.
 *
 * Thứ tự submit (mọi bước chạy lại được từ dòng bền vững):
 *   1 createReserving  unique (actor,key) + token đặt chỗ, TRƯỚC mọi khoản tính phí
 *   2 admit quota      ai-expensive; bị từ chối => đặt chỗ (khớp token) bị xoá, không có gì thực thi được
 *   3 markAdmitted     CAS trên (epoch, token đặt chỗ): lưu id plan đích + payload outbox
 *   4 ensure plan row  tạo-nếu-chưa-có theo id cấp sẵn, jobId = operationId
 *   5 publish          message mang ràng buộc thực thi; recordPublish lưu id transport (mọi status)
 * Quota (DynamoDB/memory) và Postgres không commit nguyên tử cùng nhau: crash giữa 2 và 3 có thể mất một đơn vị hạn mức cho mỗi lần admit được thử (fail-closed). Thử lại một lần thực thi đã ADMITTED trở đi không bao giờ tính phí lại.
 */

export type OperationKind = "WORKOUT_PLAN" | "NUTRITION_PLAN" | "PLAN_ADJUSTMENT";

/**
 * Một operation PLAN_ADJUSTMENT KHÔNG tạo dòng plan: đích của nó là WorkoutPlan HIỆN CÓ (id ổn định) và chính dòng operation là job revision. Plan vẫn COMPLETED và dùng được đầy đủ trong lúc revision chạy; thành công = có một dòng workout_plan_revisions đã commit cho operation này, thất bại = operation FAILED với plan không đụng (cùng nội dung, cùng version).
 */
export const REVISION_TARGET = "WORKOUT_PLAN_REVISION";
export const isRevisionTarget = (targetType: string | null | undefined) => targetType === REVISION_TARGET;
export type OperationStatus = "RESERVING" | "ADMITTED" | "PUBLISHED" | "RUNNING" | "COMPLETED" | "FAILED";

export interface OperationRow {
  id: string;
  actorUserId: string;
  subjectUserId: string | null;
  kind: string;
  idempotencyKey: string;
  fingerprint: string;
  status: OperationStatus;
  epoch: number;
  reservationToken: string | null;
  publishCount: number;
  targetType: string | null;
  targetId: string | null;
  payload: any;
  messageId: string | null;
  attempt: number;
  leaseOwner: string | null;
  leaseExpiresAt: Date | null;
  lastError: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** Ràng buộc mà mọi message hàng đợi mang; được kiểm với lần thực thi chuẩn đã lưu lúc claim. */
export interface ExecutionBinding { operationId: string; epoch: number; planId: string; kind: string; actorUserId: string }

export type ClaimResult =
  | { kind: "CLAIMED"; row: OperationRow }
  | { kind: "TERMINAL"; row: OperationRow }
  | { kind: "IN_FLIGHT"; row: OperationRow }
  | { kind: "EXHAUSTED"; row: OperationRow }
  | { kind: "STALE_MESSAGE"; row: OperationRow }
  | { kind: "MISMATCH"; row: OperationRow }
  | { kind: "MISSING" };

export interface RecoveryCutoffs { reservingBefore: Date; admittedBefore: Date; publishedBefore: Date }

/**
 * Mỗi method là MỘT lần ghi có điều kiện nguyên tử (compare-and-set), hoặc, với runFenced, một transaction ngắn lấy khoá dòng operation dưới điều kiện sở hữu trước. Store Prisma ánh xạ chúng sang create/updateMany/$transaction.
 */
export interface OperationStore {
  createReserving(input: { actorUserId: string; subjectUserId: string | null; kind: string; idempotencyKey: string; fingerprint: string; reservationToken: string; now: Date }): Promise<{ row: OperationRow; created: boolean }>;
  get(id: string): Promise<OperationRow | null>;
  deleteIfReserving(id: string, epoch: number, reservationToken: string): Promise<boolean>;
  /** CAS trên (RESERVING, updatedAt không đổi): cài một token đặt chỗ mới. */
  takeOverReserving(id: string, seenUpdatedAt: Date, newToken: string, now: Date): Promise<boolean>;
  /** FAILED -> RESERVING, epoch+1, xoá target/payload/lease/attempt/publishCount. Trả dòng đã mở lại. */
  reopenFailed(id: string, newToken: string, fingerprint: string, now: Date): Promise<OperationRow | null>;
  markAdmitted(id: string, epoch: number, reservationToken: string, data: { targetType: string; targetId: string; payload: unknown }, now: Date): Promise<boolean>;
  /** Ghi id transport (người ghi đầu thắng) và chuyển ADMITTED->PUBLISHED; hợp lệ ở mọi status sau đặt chỗ. Không bao giờ tính vào ngân sách. */
  recordPublish(id: string, epoch: number, messageId: string, now: Date): Promise<void>;
  /**
   * NGÂN SÁCH publish bền vững, một hợp đồng cho mọi trạng thái (ADMITTED lần đầu/thử lại, PUBLISHED và RUNNING khôi phục): một compare-and-set trên publish_count mà người gọi đã quan sát, chỉ hợp lệ khi còn dưới `max`, thực hiện TRƯỚC khi message được gửi. Đúng một trong nhiều bên claim đồng thời thắng mỗi lần tăng, nên giới hạn đúng dưới đồng thời.
   * Một lần thử đã claim không bao giờ được hoàn lại (kết quả hàng đợi mơ hồ vẫn tính).
   */
  claimPublish(id: string, epoch: number, expectedCount: number, max: number, now: Date): Promise<boolean>;
  claim(binding: ExecutionBinding, token: string, leaseMs: number, maxAttempts: number, now: Date): Promise<ClaimResult>;
  /** Nguyên tử: lấy khoá dòng dưới điều kiện sở hữu (gia hạn lease), rồi chạy `fn` trong cùng transaction. */
  runFenced<T>(ctx: LeaseContext, planId: string, leaseMs: number, now: Date, fn: (db: any) => Promise<T>): Promise<T>;
  renew(ctx: LeaseContext, leaseMs: number, now: Date): Promise<boolean>;
  finish(ctx: LeaseContext, status: "COMPLETED" | "FAILED", error: string | null, now: Date): Promise<boolean>;
  release(ctx: LeaseContext, error: string | null, now: Date): Promise<boolean>;
  /**
   * Chuyển trạng thái kết thúc NGUYÊN TỬ cho một lần thực thi bị kẹt (ADMITTED/PUBLISHED, hoặc RUNNING với lease đã hết hạn), dưới khoá dòng operation: plan COMPLETED -> operation COMPLETED; không thì plan đích được đặt FAILED và operation FAILED trong CÙNG transaction (cả hai hoặc không cái nào).
   * Lần ghi plan lỗi làm operation rollback, nên nó vẫn khôi phục được. Trả null khi lần thực thi không (hoặc không còn) đủ điều kiện cho epoch này.
   */
  settleStranded(id: string, epoch: number, reason: string, now: Date): Promise<"COMPLETED" | "FAILED" | null>;
  /**
   * Đối soát các dòng bị lần ghi một phần trong quá khứ để lại không nhất quán: operation FAILED mà plan đích vẫn QUEUED/PROCESSING. Kiểm lại dưới khoá dòng và đặt plan FAILED. Có giới hạn: dòng đã sửa không khớp lại.
   */
  repairFailedTarget(id: string, epoch: number): Promise<boolean>;
  listInconsistentTerminal(limit: number, since: Date): Promise<Array<{ id: string; epoch: number }>>;
  listRecoverable(cutoffs: RecoveryCutoffs, now: Date, limit: number): Promise<OperationRow[]>;
  /**
   * Ý định auto-save bền vững (R222-04). Ý định được suy ra, không nhân đôi: một operation NUTRITION_PLAN COMPLETED mà job yêu cầu autoSaveOnComplete và chưa có xác nhận. Xác nhận và bộ đếm lần thử nằm trong payload operation (không đổi schema).
   * ackAutoSave: idempotent; hợp lệ cho epoch này khi RUNNING (worker đang thực thi) hoặc COMPLETED (khôi phục).
   */
  ackAutoSave(id: string, epoch: number, now: Date): Promise<boolean>;
  /** Claim nguyên tử có giới hạn cho một lần phát lại: chỉ khi COMPLETED, chưa xác nhận và số lần thử < max. */
  claimAutoSaveAttempt(id: string, epoch: number, maxAttempts: number, now: Date): Promise<boolean>;
  listPendingAutoSave(since: Date, maxAttempts: number, limit: number): Promise<OperationRow[]>;
}

const isUniqueViolation = (e: unknown) => (e as { code?: string })?.code === "P2002";

/** CHƯA kiểm chứng với database thật trong môi trường này (không có Postgres cô lập). Phản chiếu store in-memory dùng cho test. */
export const prismaOperationStore: OperationStore = {
  async createReserving({ actorUserId, subjectUserId, kind, idempotencyKey, fingerprint, reservationToken, now }) {
    try {
      const row = await prisma.aiGenerationOperation.create({
        data: { actorUserId, subjectUserId, kind, idempotencyKey, fingerprint, status: "RESERVING", reservationToken, createdAt: now },
      });
      return { row: row as unknown as OperationRow, created: true };
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      const row = await prisma.aiGenerationOperation.findUnique({ where: { actorUserId_idempotencyKey: { actorUserId, idempotencyKey } } });
      if (!row) throw e;
      return { row: row as unknown as OperationRow, created: false };
    }
  },
  async get(id) {
    return (await prisma.aiGenerationOperation.findUnique({ where: { id } })) as unknown as OperationRow | null;
  },
  async deleteIfReserving(id, epoch, reservationToken) {
    const r = await prisma.aiGenerationOperation.deleteMany({ where: { id, epoch, reservationToken, status: "RESERVING" } });
    return r.count === 1;
  },
  async takeOverReserving(id, seenUpdatedAt, newToken, now) {
    const r = await prisma.aiGenerationOperation.updateMany({ where: { id, status: "RESERVING", updatedAt: seenUpdatedAt }, data: { reservationToken: newToken, updatedAt: now } });
    return r.count === 1;
  },
  async reopenFailed(id, newToken, fingerprint, now) {
    const r = await prisma.aiGenerationOperation.updateMany({
      where: { id, status: "FAILED" },
      data: { status: "RESERVING", epoch: { increment: 1 }, reservationToken: newToken, fingerprint, targetType: null, targetId: null, messageId: null, attempt: 0, publishCount: 0, leaseOwner: null, leaseExpiresAt: null, lastError: null, completedAt: null, publishedAt: null, updatedAt: now },
    });
    if (r.count !== 1) return null;
    return (await prisma.aiGenerationOperation.findUnique({ where: { id } })) as unknown as OperationRow | null;
  },
  async markAdmitted(id, epoch, reservationToken, data, now) {
    const r = await prisma.aiGenerationOperation.updateMany({
      where: { id, epoch, reservationToken, status: "RESERVING" },
      data: { status: "ADMITTED", targetType: data.targetType, targetId: data.targetId, payload: data.payload as any, updatedAt: now },
    });
    return r.count === 1;
  },
  async recordPublish(id, epoch, messageId, now) {
    const live = ["ADMITTED", "PUBLISHED", "RUNNING", "COMPLETED"];
    await prisma.aiGenerationOperation.updateMany({ where: { id, epoch, messageId: null, status: { in: live } }, data: { messageId, publishedAt: now } });
    await prisma.aiGenerationOperation.updateMany({ where: { id, epoch, status: "ADMITTED" }, data: { status: "PUBLISHED", updatedAt: now } });
  },
  async claimPublish(id, epoch, expectedCount, max, now) {
    const r = await prisma.aiGenerationOperation.updateMany({
      where: { id, epoch, status: { in: ["ADMITTED", "PUBLISHED", "RUNNING"] }, publishCount: { equals: expectedCount, lt: max } },
      data: { publishCount: { increment: 1 }, updatedAt: now },
    });
    return r.count === 1;
  },
  async claim(b, token, leaseMs, maxAttempts, now) {
    const won = await prisma.aiGenerationOperation.updateMany({
      where: {
        id: b.operationId, epoch: b.epoch, kind: b.kind, actorUserId: b.actorUserId, targetId: b.planId,
        attempt: { lt: maxAttempts },
        OR: [{ status: { in: ["ADMITTED", "PUBLISHED"] } }, { status: "RUNNING", leaseExpiresAt: { lt: now } }],
      },
      data: { status: "RUNNING", leaseOwner: token, leaseExpiresAt: new Date(now.getTime() + leaseMs), attempt: { increment: 1 }, updatedAt: now },
    });
    const row = (await prisma.aiGenerationOperation.findUnique({ where: { id: b.operationId } })) as unknown as OperationRow | null;
    if (!row) return { kind: "MISSING" };
    if (won.count === 1) return { kind: "CLAIMED", row };
    if (row.epoch !== b.epoch) return { kind: "STALE_MESSAGE", row };
    if (row.kind !== b.kind || row.actorUserId !== b.actorUserId || row.targetId !== b.planId) return { kind: "MISMATCH", row };
    if (row.status === "COMPLETED" || row.status === "FAILED") return { kind: "TERMINAL", row };
    const expiredRunning = row.status === "RUNNING" && !!row.leaseExpiresAt && row.leaseExpiresAt < now;
    if (row.attempt >= maxAttempts && (row.status === "ADMITTED" || row.status === "PUBLISHED" || expiredRunning)) {
      return { kind: "EXHAUSTED", row }; // settled atomically with the plan by the caller (settleStranded)
    }
    return { kind: "IN_FLIGHT", row };
  },
  async runFenced(ctx, planId, leaseMs, now, fn) {
    // Một transaction ngắn: UPDATE bên dưới lấy khoá dòng dưới điều kiện sở hữu (gồm cả việc plan đang ghi là đích của CHÍNH lần thực thi này) và giữ tới commit, nên claim/takeover/settle đồng thời của operation này bị chặn, rồi đánh giá lại điều kiện với lease đã gia hạn và thua. Không bao giờ bọc suy luận model trong `fn`.
    return prisma.$transaction(
      async (tx) => {
        const r = await tx.aiGenerationOperation.updateMany({
          where: { id: ctx.operationId, epoch: ctx.epoch, leaseOwner: ctx.token, status: "RUNNING", targetId: planId, leaseExpiresAt: { gt: now } },
          data: { leaseExpiresAt: new Date(now.getTime() + leaseMs) },
        });
        if (r.count !== 1) throw new StaleLeaseError(ctx.operationId);
        return fn(tx);
      },
      { timeout: 15_000, maxWait: 5_000 },
    );
  },
  async renew(ctx, leaseMs, now) {
    const r = await prisma.aiGenerationOperation.updateMany({
      where: { id: ctx.operationId, epoch: ctx.epoch, leaseOwner: ctx.token, status: "RUNNING", leaseExpiresAt: { gt: now } },
      data: { leaseExpiresAt: new Date(now.getTime() + leaseMs) },
    });
    return r.count === 1;
  },
  async finish(ctx, status, error, now) {
    const r = await prisma.aiGenerationOperation.updateMany({
      where: { id: ctx.operationId, epoch: ctx.epoch, leaseOwner: ctx.token, status: "RUNNING", leaseExpiresAt: { gt: now } },
      data: { status, lastError: error, leaseExpiresAt: null, completedAt: now, updatedAt: now },
    });
    return r.count === 1;
  },
  async release(ctx, error, now) {
    const r = await prisma.aiGenerationOperation.updateMany({
      where: { id: ctx.operationId, epoch: ctx.epoch, leaseOwner: ctx.token, status: "RUNNING" },
      data: { status: "PUBLISHED", leaseOwner: null, leaseExpiresAt: null, lastError: error, updatedAt: now },
    });
    return r.count === 1;
  },
  async settleStranded(id, epoch, reason, now) {
    return prisma.$transaction(
      async (tx) => {
        // SELECT ... FOR UPDATE: cùng khoá dòng mà mọi lần ghi có rào của worker và mọi claim cạnh tranh.
        const locked = await tx.$queryRaw<Array<{ status: string; targetType: string | null; targetId: string | null; leaseExpiresAt: Date | null }>>`
          SELECT "status", "target_type" AS "targetType", "target_id" AS "targetId", "lease_expires_at" AS "leaseExpiresAt"
          FROM "ai_generation_operations" WHERE "id" = ${id} AND "epoch" = ${epoch} FOR UPDATE`;
        const op = locked[0];
        if (!op) return null;
        const eligible = op.status === "ADMITTED" || op.status === "PUBLISHED" || (op.status === "RUNNING" && !!op.leaseExpiresAt && op.leaseExpiresAt < now);
        if (!eligible) return null;
        const done = { leaseOwner: null, leaseExpiresAt: null, completedAt: now, updatedAt: now };
        if (isRevisionTarget(op.targetType)) {
          // Job revision: dòng plan không bao giờ bị đụng. Revision đã áp => COMPLETED, không thì FAILED (plan giữ nội dung và version).
          const applied = await tx.workoutPlanRevision.findUnique({ where: { operationId: id }, select: { id: true } });
          if (applied) { await tx.aiGenerationOperation.update({ where: { id }, data: { status: "COMPLETED", lastError: null, ...done } }); return "COMPLETED" as const; }
          await tx.aiGenerationOperation.update({ where: { id }, data: { status: "FAILED", lastError: reason, ...done } });
          return "FAILED" as const;
        }
        const table = op.targetType === "NUTRITION_PLAN" ? tx.nutritionPlan : tx.workoutPlan;
        const plan = op.targetId ? await (table as any).findUnique({ where: { id: op.targetId }, select: { status: true } }) : null;
        if (plan?.status === "COMPLETED") {
          await tx.aiGenerationOperation.update({ where: { id }, data: { status: "COMPLETED", lastError: null, ...done } });
          return "COMPLETED" as const;
        }
        if (plan) {
          const r = await (table as any).updateMany({ where: { id: op.targetId, status: { not: "COMPLETED" } }, data: { status: "FAILED", failReason: reason } });
          if (r.count !== 1) throw new Error(`settleStranded: plan transition affected ${r.count} rows`); // rolls back the whole transaction
        }
        await tx.aiGenerationOperation.update({ where: { id }, data: { status: "FAILED", lastError: plan ? reason : "target plan missing", ...done } });
        return "FAILED" as const;
      },
      { timeout: 15_000, maxWait: 5_000 },
    );
  },
  async repairFailedTarget(id, epoch) {
    return prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ status: string; targetType: string | null; targetId: string | null; lastError: string | null }>>`
        SELECT "status", "target_type" AS "targetType", "target_id" AS "targetId", "last_error" AS "lastError"
        FROM "ai_generation_operations" WHERE "id" = ${id} AND "epoch" = ${epoch} FOR UPDATE`;
      const op = locked[0];
      if (!op || op.status !== "FAILED" || !op.targetId) return false;
      if (isRevisionTarget(op.targetType)) return false; // a failed revision never left the plan QUEUED/PROCESSING: nothing to repair
      const table = op.targetType === "NUTRITION_PLAN" ? tx.nutritionPlan : tx.workoutPlan;
      const r = await (table as any).updateMany({ where: { id: op.targetId, status: { in: ["QUEUED", "PROCESSING"] } }, data: { status: "FAILED", failReason: op.lastError ?? "generation failed" } });
      return r.count === 1;
    });
  },
  async listInconsistentTerminal(limit, since) {
    return prisma.$queryRaw<Array<{ id: string; epoch: number }>>`
      SELECT o."id", o."epoch" FROM "ai_generation_operations" o
      LEFT JOIN "workout_plans" w ON o."target_type" = 'WORKOUT_PLAN' AND w."id" = o."target_id"
      LEFT JOIN "nutrition_plans" n ON o."target_type" = 'NUTRITION_PLAN' AND n."id" = o."target_id"
      WHERE o."status" = 'FAILED' AND o."completed_at" > ${since}
        AND (w."status" IN ('QUEUED','PROCESSING') OR n."status" IN ('QUEUED','PROCESSING'))
      ORDER BY o."completed_at" ASC LIMIT ${limit}`;
  },
  async ackAutoSave(id, epoch, now) {
    const n = await prisma.$executeRaw`
      UPDATE "ai_generation_operations"
      SET "payload" = jsonb_set(COALESCE("payload", '{}'::jsonb), '{autoSaveAckedAt}', to_jsonb(${now.toISOString()}::text))
      WHERE "id" = ${id} AND "epoch" = ${epoch} AND "status" IN ('RUNNING','COMPLETED')
        AND "kind" = 'NUTRITION_PLAN' AND "payload"->>'autoSaveAckedAt' IS NULL`;
    return n === 1;
  },
  async claimAutoSaveAttempt(id, epoch, maxAttempts, now) {
    const n = await prisma.$executeRaw`
      UPDATE "ai_generation_operations"
      SET "payload" = jsonb_set(COALESCE("payload", '{}'::jsonb), '{autoSaveAttempts}',
                                to_jsonb(COALESCE(("payload"->>'autoSaveAttempts')::int, 0) + 1)),
          "updated_at" = ${now}
      WHERE "id" = ${id} AND "epoch" = ${epoch} AND "status" = 'COMPLETED' AND "kind" = 'NUTRITION_PLAN'
        AND "payload"->'job'->>'autoSaveOnComplete' = 'true'
        AND "payload"->>'autoSaveAckedAt' IS NULL
        AND COALESCE(("payload"->>'autoSaveAttempts')::int, 0) < ${maxAttempts}`;
    return n === 1;
  },
  async listPendingAutoSave(since, maxAttempts, limit) {
    return prisma.$queryRaw<OperationRow[]>`
      SELECT "id", "actor_user_id" AS "actorUserId", "epoch", "target_id" AS "targetId",
             "completed_at" AS "completedAt", "updated_at" AS "updatedAt", "status", "kind"
      FROM "ai_generation_operations"
      WHERE "status" = 'COMPLETED' AND "kind" = 'NUTRITION_PLAN'
        AND "payload"->'job'->>'autoSaveOnComplete' = 'true'
        AND "payload"->>'autoSaveAckedAt' IS NULL
        AND COALESCE(("payload"->>'autoSaveAttempts')::int, 0) < ${maxAttempts}
        AND "completed_at" > ${since}
      ORDER BY "completed_at" ASC LIMIT ${limit}`;
  },
  async listRecoverable(c, now, limit) {
    return (await prisma.aiGenerationOperation.findMany({
      where: {
        OR: [
          { status: "RESERVING", updatedAt: { lt: c.reservingBefore } },
          { status: "ADMITTED", updatedAt: { lt: c.admittedBefore } },
          { status: "PUBLISHED", updatedAt: { lt: c.publishedBefore } },
          { status: "RUNNING", leaseExpiresAt: { lt: now } },
        ],
      },
      orderBy: { updatedAt: "asc" },
      take: limit,
    })) as unknown as OperationRow[];
  },
};

const intEnv = (name: string, fallback: number, opts: { allowZero?: boolean } = {}) => positiveIntEnv(name, fallback, opts);

/** Điểm chèn phụ thuộc: test đưa vào OperationStore in-memory, đồng hồ giả và publisher giả. */
export const generationOpsDeps = {
  store: prismaOperationStore as OperationStore,
  now: () => new Date(),
  enqueue: enqueueAiTask as (name: AiTaskName, data: Record<string, unknown>, opts?: { jobId?: string }) => Promise<{ id?: string }>,
  admit: admitBillableGeneration as (verifiedUserId: string) => Promise<void>,
  leaseMs: () => intEnv("AI_GENERATION_LEASE_SECONDS", 900) * 1000,
  maxAttempts: () => intEnv("AI_GENERATION_MAX_ATTEMPTS", 3),
  maxPublishes: () => intEnv("AI_GENERATION_MAX_PUBLISHES", 3),
  reservingTimeoutMs: () => intEnv("AI_GENERATION_RESERVING_TIMEOUT_SECONDS", 60) * 1000,
  admittedStaleMs: () => intEnv("AI_GENERATION_ADMITTED_STALE_SECONDS", 60) * 1000,
  publishedStaleMs: () => intEnv("AI_GENERATION_PUBLISHED_STALE_SECONDS", 900) * 1000,
  /** Phát lại một auto-save bị lỡ của lần thực thi nutrition COMPLETED; true = đã lưu/xác nhận ở phía sau (idempotent). */
  autoSave: (async (op: OperationRow) => {
    const { replayCompletedNutritionAutoSave } = await import("./nutrition.processor"); // lazy: the processor imports this module
    return replayCompletedNutritionAutoSave(op);
  }) as (op: OperationRow) => Promise<boolean>,
  autoSaveMaxAttempts: () => intEnv("AI_AUTOSAVE_MAX_ATTEMPTS", 5, { allowZero: true }),
  autoSaveWindowMs: () => intEnv("AI_AUTOSAVE_REPLAY_WINDOW_HOURS", 72) * 3600_000,
  /** Thời gian chờ tối thiểu kể từ lần thử đã claim trước tới lần publish kế (luỹ thừa, trần 5 phút). */
  publishBackoffMs: (attemptsSoFar: number) => (attemptsSoFar <= 0 ? 0 : Math.min(5_000 * 2 ** (attemptsSoFar - 1), 300_000)),
};

export class OperationInFlightError extends Error {
  constructor(operationId: string) {
    super(`Generation operation ${operationId} is being processed by another attempt`);
    this.name = "OperationInFlightError";
  }
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}
export const fingerprintOf = (input: unknown) => createHash("sha256").update(canonical(input)).digest("hex");

const TASK_BY_KIND: Record<OperationKind, AiTaskName> = {
  WORKOUT_PLAN: "generate-plan",
  PLAN_ADJUSTMENT: "generate-plan",
  NUTRITION_PLAN: "generate-nutrition-plan",
};

export interface SubmitGenerationInput {
  /** Actor đã xác thực và xác minh (chủ quota). Không bao giờ lấy từ body request. */
  actorUserId: string;
  /** Chủ tài nguyên khi khác actor (ví dụ PT thao tác cho client); được fingerprint và lưu. */
  subjectUserId?: string | null;
  kind: OperationKind;
  /** Danh tính ổn định của request logic; cùng key của cùng actor là cùng operation. */
  idempotencyKey: string;
  /** Tham số tạo dòng plan (theo kind, JSON-serialisable; lưu để khôi phục sau crash). */
  planCreate: Record<string, unknown>;
  /** Dữ liệu job KHÔNG gồm planId/operationId/epoch (được thêm lúc publish). */
  job: Record<string, unknown>;
}
/** `jobId` là tham chiếu operation ổn định (== Plan.jobId), không bao giờ là id message của transport. */
export interface SubmitGenerationResult { operationId: string; planId: string; jobId: string; epoch: number; reused: boolean }

async function ensurePlanRow(row: OperationRow): Promise<void> {
  const planId = row.targetId!;
  if (isRevisionTarget(row.targetType)) return; // the stable plan already exists; a revision never creates a plan row
  const create = row.payload?.planCreate ?? {};
  if (row.kind === "NUTRITION_PLAN") {
    const existing = await conversationRepository.findNutritionPlanById(planId);
    if (existing) {
      if (!(existing as any).jobId) await conversationRepository.updateNutritionPlanJob(planId, row.id);
      return;
    }
    try { await conversationRepository.createNutritionPlan({ ...(create as any), id: planId, jobId: row.id }); } catch (e) { if (!isUniqueViolation(e)) throw e; }
    return;
  }
  const existing = await conversationRepository.findPlanById(planId);
  if (existing) {
    if (!(existing as any).jobId) await conversationRepository.updatePlanJob(planId, row.id);
    return;
  }
  try {
    if (row.kind === "PLAN_ADJUSTMENT") await conversationRepository.createAdjustedPlan({ ...(create as any), id: planId, jobId: row.id });
    else await conversationRepository.createWorkoutPlan({ ...(create as any), id: planId, jobId: row.id });
  } catch (e) { if (!isUniqueViolation(e)) throw e; }
}

function bindingOf(row: OperationRow): ExecutionBinding {
  return { operationId: row.id, epoch: row.epoch, planId: row.targetId!, kind: row.kind, actorUserId: row.actorUserId };
}

/**
 * Job id tuỳ biến của BullMQ cho một lần thực thi. BullMQ 5.66.5 từ chối ':' (và số nguyên thuần) trong id tuỳ biến; id operation UUID cộng "-e<epoch>" được chấp nhận, xác định qua các lần thử lại, khác nhau theo epoch và không mơ hồ (UUID có độ dài cố định nên "<uuid>-e<n>" không thể trùng operation khác). Chỉ là chi tiết transport: status không bao giờ parse nó.
 */
export const transportJobId = (operationId: string, epoch: number) => `${operationId}-e${epoch}`;

async function publish(row: OperationRow): Promise<string> {
  const d = generationOpsDeps;
  try {
    const msg = await d.enqueue(
      TASK_BY_KIND[row.kind as OperationKind],
      { ...(row.payload?.job ?? {}), ...bindingOf(row) },
      { jobId: transportJobId(row.id, row.epoch) },
    );
    return String(msg.id);
  } catch (err) {
    logger.error({ err: (err as Error).message, operationId: row.id, epoch: row.epoch }, "[generation] publish failed; operation stays recoverable");
    throw new ApiError("SERVICE_UNAVAILABLE", "Plan generation could not be queued right now. Retry the same request shortly.", 503);
  }
}

/** Chạy các bước còn lại của một lần thực thi, hoặc báo lần thực thi đã tiến xa. An toàn khi gọi lặp. */
async function advance(row: OperationRow, reused: boolean): Promise<SubmitGenerationResult> {
  const d = generationOpsDeps;
  const result = (): SubmitGenerationResult => ({ operationId: row.id, planId: row.targetId!, jobId: row.id, epoch: row.epoch, reused });
  if (row.status === "RESERVING" || row.status === "FAILED") return result();
  // Dòng plan + tham chiếu ổn định được khẳng định (lại) ở mọi trạng thái đã tiến: idempotent và rẻ.
  await ensurePlanRow(row).catch((err) => { if (row.status === "ADMITTED") throw err; logger.warn({ err: (err as Error).message, operationId: row.id }, "[generation] plan reference repair failed"); });
  if (row.status !== "ADMITTED") return result();
  // Ngân sách trước, rồi mới gửi: mọi lần thử (đầu tiên, thử lại sau gửi lỗi hoặc mơ hồ, khôi phục) được đếm bền vững TRƯỚC lời gọi bên ngoài và không bao giờ hoàn lại.
  const attempt = await claimAndPublish(row, "ADMITTED");
  if (attempt === "ADVANCED") {
    const fresh = await d.store.get(row.id);
    if (fresh) return { operationId: fresh.id, planId: fresh.targetId!, jobId: fresh.id, epoch: fresh.epoch, reused };
  }
  return result();
}

/**
 * Claim nguyên tử một lần thử publish, rồi publish. Trả "PUBLISHED" sau khi gửi, "ADVANCED" khi bên runner khác thắng claim hoặc dòng đã tiến, hoặc ném 503 khi lần thử bị backoff hoặc ngân sách cạn (một lần thực thi ADMITTED/PUBLISHED đã cạn được chuyển FAILED cùng plan của nó: khôi phục bằng cách thử lại cùng request, bắt đầu một epoch tính phí mới, hoặc bằng một request mới tường minh).
 */
async function claimAndPublish(row: OperationRow, from: "ADMITTED" | "PUBLISHED" | "RUNNING"): Promise<"PUBLISHED" | "ADVANCED"> {
  const d = generationOpsDeps;
  const now = d.now();
  if (row.publishCount >= d.maxPublishes()) {
    await d.store.settleStranded(row.id, row.epoch, "publication budget exhausted", now);
    throw new ApiError("SERVICE_UNAVAILABLE", "Plan generation could not be queued. Please send the request again.", 503);
  }
  if (row.publishCount > 0 && now.getTime() - row.updatedAt.getTime() < d.publishBackoffMs(row.publishCount)) {
    throw new ApiError("SERVICE_UNAVAILABLE", "Plan generation could not be queued right now. Retry the same request shortly.", 503);
  }
  if (!(await d.store.claimPublish(row.id, row.epoch, row.publishCount, d.maxPublishes(), now))) return "ADVANCED";
  const messageId = await publish(row);
  try { await d.store.recordPublish(row.id, row.epoch, messageId, d.now()); } catch (err) { logger.warn({ err: (err as Error).message, operationId: row.id, from }, "[generation] recordPublish failed; a duplicate publish is absorbed by the worker claim"); }
  return "PUBLISHED";
}

async function resolveExisting(id: string, fingerprint: string): Promise<SubmitGenerationResult> {
  const row = await generationOpsDeps.store.get(id);
  if (!row) throw new ApiError("OPERATION_IN_PROGRESS", "The same request is already being processed.", 409);
  if (row.fingerprint !== fingerprint) throw new ApiError("IDEMPOTENCY_KEY_CONFLICT", "This idempotency key was already used with different input.", 409);
  if (row.status === "RESERVING" || row.status === "FAILED") throw new ApiError("OPERATION_IN_PROGRESS", "The same request is already being processed.", 409);
  return advance(row, true);
}

/** Một revision không tiến triển chừng này thời gian (mất message, worker chết, khôi phục không chạy) không còn chặn plan. */
const revisionStaleMs = () => intEnv("AI_REVISION_STALE_SECONDS", 900) * 1000;

/**
 * ADMIT NGUYÊN TỬ một revision tại chỗ: chỉ mục unique một phần `ai_generation_operations_one_active_revision_per_plan` cho phép MỘT operation ở ADMITTED/PUBLISHED/RUNNING cho mỗi plan, nên trong hai request đồng thời (khác key, cùng plan) đúng một cái tới `markAdmitted` thành công; cái kia gặp vi phạm unique Ở ĐÂY
 * (trước khi publish gì, nên không có message hàng đợi hay lời gọi model nào cho nó) và dòng đặt chỗ của chính nó bị xoá. Bên chặn bị kẹt (không tiến triển trong `revisionStaleMs`) được chuyển FAILED trước để plan không bao giờ bị khoá vĩnh viễn.
 * (Request bị từ chối đã qua cổng quota: một đơn vị rate limit bị tiêu cho request bị từ chối trong cuộc đua hiếm này.)
 */
async function admitRevision(row: OperationRow, token: string, admission: { targetType: string; targetId: string; payload: unknown }): Promise<boolean> {
  const d = generationOpsDeps;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await d.store.markAdmitted(row.id, row.epoch, token, admission, d.now());
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      const blocker = await findActiveRevisionOperation(admission.targetId, 365 * 24 * 3600_000);
      if (blocker && attempt === 0 && d.now().getTime() - blocker.updatedAt.getTime() > revisionStaleMs()) {
        await d.store.settleStranded(blocker.id, blocker.epoch, "superseded: revision made no progress", d.now()).catch(() => undefined);
        continue; // the slot may be free now: one more try
      }
      await d.store.deleteIfReserving(row.id, row.epoch, token).catch(() => undefined);
      throw new ApiError("REVISION_IN_PROGRESS", "Kế hoạch này đang được AI điều chỉnh. Hãy đợi bản điều chỉnh hiện tại hoàn tất rồi thử lại.", 409);
    }
  }
  await d.store.deleteIfReserving(row.id, row.epoch, token).catch(() => undefined);
  throw new ApiError("REVISION_IN_PROGRESS", "Kế hoạch này đang được AI điều chỉnh. Hãy đợi bản điều chỉnh hiện tại hoàn tất rồi thử lại.", 409);
}

export async function submitGeneration(input: SubmitGenerationInput): Promise<SubmitGenerationResult> {
  const d = generationOpsDeps;
  const fingerprint = fingerprintOf({ kind: input.kind, subject: input.subjectUserId ?? null, planCreate: input.planCreate, job: input.job });
  let token = randomUUID();
  const created0 = await d.store.createReserving({
    actorUserId: input.actorUserId, subjectUserId: input.subjectUserId ?? null, kind: input.kind,
    idempotencyKey: input.idempotencyKey, fingerprint, reservationToken: token, now: d.now(),
  });
  let row = created0.row;

  if (!created0.created) {
    // Key được gắn bất biến với actor GỐC (tra dòng theo actor), kind, subject và fingerprint payload, và được kiểm ở MỌI trạng thái, kể cả FAILED, trước mọi quyết định mở lại. Ý định đã đổi cần key mới.
    if (row.fingerprint !== fingerprint || row.kind !== input.kind || (row.subjectUserId ?? null) !== (input.subjectUserId ?? null)) {
      throw new ApiError("IDEMPOTENCY_KEY_CONFLICT", "This idempotency key was already used with different input.", 409);
    }
    if (row.status === "FAILED") {
      // Một lần thực thi lỗi được thử lại dưới CÙNG key VÀ CÙNG payload là một lần thực thi MỚI bị tính phí (chính sách đã tài liệu hoá, không phải exactly-once billing): epoch+1 và đích mới; kind/subject/quyền sở hữu giữ như đã gắn lúc đầu. Mọi message trễ của epoch cũ bị từ chối lúc claim.
      const reopened = await d.store.reopenFailed(row.id, token, fingerprint, d.now());
      if (!reopened) return resolveExisting(row.id, fingerprint);
      row = reopened;
    } else if (row.status === "RESERVING") {
      const age = d.now().getTime() - row.updatedAt.getTime();
      if (age < d.reservingTimeoutMs()) throw new ApiError("OPERATION_IN_PROGRESS", "The same request is already being processed.", 409);
      if (!(await d.store.takeOverReserving(row.id, row.updatedAt, token, d.now()))) return resolveExisting(row.id, fingerprint);
    } else {
      return advance(row, true);
    }
  }

  try {
    await d.admit(input.actorUserId);
  } catch (err) {
    await d.store.deleteIfReserving(row.id, row.epoch, token).catch(() => undefined);
    throw err;
  }
  const isRevision = input.kind === "PLAN_ADJUSTMENT";
  // Revision nhắm vào id plan HIỆN CÓ (danh tính ổn định); mọi kind khác nhận một id plan mới cấp sẵn.
  const planId = isRevision ? String((input.planCreate as any)?.originalPlanId ?? "") : randomUUID();
  if (isRevision && !planId) { await d.store.deleteIfReserving(row.id, row.epoch, token).catch(() => undefined); throw new ApiError("VALIDATION_ERROR", "A revision needs the id of the plan to revise.", 400); }
  const admission = { targetType: isRevision ? REVISION_TARGET : input.kind === "NUTRITION_PLAN" ? "NUTRITION_PLAN" : "WORKOUT_PLAN", targetId: planId, payload: { planCreate: input.planCreate, job: input.job } };
  const ok = isRevision
    ? await admitRevision(row, token, admission)
    : await d.store.markAdmitted(row.id, row.epoch, token, admission, d.now());
  if (!ok) return resolveExisting(row.id, fingerprint); // lost the reservation to a takeover: never act on a successor's row
  return advance((await d.store.get(row.id))!, false);
}

// Khôi phục

async function planStatusOf(row: OperationRow): Promise<string | null> {
  if (!row.targetId) return null;
  if (isRevisionTarget(row.targetType)) {
    // Sự thật bền vững của thành công với một revision là dòng lịch sử đã commit của nó (idempotent theo operation).
    if (await conversationRepository.findRevisionByOperation(row.id)) return "COMPLETED";
    return (await conversationRepository.findPlanById(row.targetId)) ? "PROCESSING" : null;
  }
  const plan = row.targetType === "NUTRITION_PLAN"
    ? await conversationRepository.findNutritionPlanById(row.targetId)
    : await conversationRepository.findPlanById(row.targetId);
  return plan ? String((plan as any).status) : null;
}

export interface RecoverySummary { reservationsCleared: number; republished: number; completedOrphans: number; failed: number; reconciled: number; autoSaved: number; errors: number }

/**
 * Khôi phục có giới hạn, idempotent cho các lần thực thi bị kẹt. An toàn khi chạy đồng thời với lưu lượng thật và với chính nó: mọi hành động là compare-and-set trên (operation, epoch, status/lease). Luật:
 *   RESERVING cũ            -> xoá (CAS token); không bao giờ bị tính phí tới đây, không có gì thực thi được
 *   ADMITTED cũ             -> bảo đảm plan + publish lại CÙNG lần thực thi
 *   PUBLISHED cũ / RUNNING lease hết hạn:
 *       plan COMPLETED       -> chốt operation COMPLETED mà không gọi model
 *       publish < max        -> publish lại CÙNG lần thực thi (claim chống trùng)
 *       còn lại              -> operation FAILED và plan đánh dấu FAILED (quan sát được)
 * Nối vào bộ lập lịch (jobs-lambda "ai-generation-recovery"); thay đổi này không tạo lịch nào.
 */
export async function recoverPendingGenerations(opts: { limit?: number } = {}): Promise<RecoverySummary> {
  const d = generationOpsDeps;
  const now = d.now();
  const rows = await d.store.listRecoverable(
    { reservingBefore: new Date(now.getTime() - d.reservingTimeoutMs() * 5), admittedBefore: new Date(now.getTime() - d.admittedStaleMs()), publishedBefore: new Date(now.getTime() - d.publishedStaleMs()) },
    now,
    opts.limit ?? 25,
  );
  const s: RecoverySummary = { reservationsCleared: 0, republished: 0, completedOrphans: 0, failed: 0, reconciled: 0, autoSaved: 0, errors: 0 };
  for (const row of rows) {
    try {
      if (row.status === "RESERVING") {
        if (row.reservationToken && (await d.store.deleteIfReserving(row.id, row.epoch, row.reservationToken))) s.reservationsCleared++;
      } else if (row.status === "ADMITTED") {
        await advance(row, true);
        // chỉ đếm lần publish mà runner NÀY thật sự làm (claim thua thì không publish gì)
        if (((await d.store.get(row.id))?.publishCount ?? row.publishCount) > row.publishCount) s.republished++;
      } else if (row.status === "PUBLISHED" || row.status === "RUNNING") {
        const finished = (await planStatusOf(row)) === "COMPLETED";
        if (!finished && row.attempt < d.maxAttempts() && row.publishCount < d.maxPublishes()) {
          // Giới hạn chặt: ngân sách publish được claim nguyên tử TRƯỚC khi gửi, nên các runner đồng thời không vượt được.
          if ((await claimAndPublish(row, row.status)) === "PUBLISHED") s.republished++;
        } else {
          const outcome = await d.store.settleStranded(row.id, row.epoch, finished ? "finalized" : "recovery exhausted", now);
          if (outcome === "COMPLETED") s.completedOrphans++;
          else if (outcome === "FAILED") s.failed++;
        }
      }
    } catch (err) {
      // Ngân sách publish cạn thì chuyển dòng FAILED rồi ném 503: đó là kết quả kết thúc, không phải lỗi của bước.
      if ((err as { statusCode?: number })?.statusCode === 503 && (await d.store.get(row.id).catch(() => null))?.status === "FAILED") {
        s.failed++;
        continue;
      }
      s.errors++;
      logger.warn({ err: (err as Error).message, operationId: row.id }, "[generation] recovery step failed; will be retried on the next run");
    }
  }
  // Ý định auto-save bền vững (R222-04): các lần thực thi nutrition COMPLETED mà lần lưu bootstrap chưa bao giờ được xác nhận (worker chết hoặc mất lease giữa lúc plan xong và lúc lưu, hoặc fitness-service không khả dụng). Giới hạn bởi bộ đếm lần thử claim nguyên tử trước lời gọi, cửa sổ phát lại và giới hạn lô; lần lưu phía sau là idempotent.
  try {
    const pending = await d.store.listPendingAutoSave(new Date(now.getTime() - d.autoSaveWindowMs()), d.autoSaveMaxAttempts(), opts.limit ?? 25);
    for (const row of pending) {
      try {
        if (!(await d.store.claimAutoSaveAttempt(row.id, row.epoch, d.autoSaveMaxAttempts(), d.now()))) continue;
        if (await d.autoSave(row)) {
          await d.store.ackAutoSave(row.id, row.epoch, d.now());
          s.autoSaved++;
        }
      } catch (err) {
        s.errors++;
        logger.warn({ err: (err as Error).message, operationId: row.id }, "[generation] auto-save replay failed; retried on a later run (bounded)");
      }
    }
  } catch (err) {
    s.errors++;
    logger.warn({ err: (err as Error).message }, "[generation] auto-save replay scan failed");
  }
  // Đối soát các dòng kết thúc mà một lần ghi một phần trong quá khứ để lại không nhất quán (operation FAILED, plan vẫn đang hoạt động). Có giới hạn bởi cửa sổ 30 ngày và theo cấu trúc: dòng đã sửa không khớp nữa.
  try {
    const bad = await d.store.listInconsistentTerminal(opts.limit ?? 25, new Date(now.getTime() - 30 * 24 * 3600_000));
    for (const b of bad) {
      try { if (await d.store.repairFailedTarget(b.id, b.epoch)) s.reconciled++; } catch (err) { s.errors++; logger.warn({ err: (err as Error).message, operationId: b.id }, "[generation] terminal reconciliation failed; retried next run"); }
    }
  } catch (err) {
    s.errors++;
    logger.warn({ err: (err as Error).message }, "[generation] terminal reconciliation scan failed");
  }
  return s;
}

// Phía worker

registerFencedRunner(
  (ctx, planId, fn) => generationOpsDeps.store.runFenced(ctx, planId, generationOpsDeps.leaseMs(), generationOpsDeps.now(), fn),
  (ctx: LeaseContext) => generationOpsDeps.store.renew(ctx, generationOpsDeps.leaseMs(), generationOpsDeps.now()),
);

function bindingFromJob(data: any): ExecutionBinding | null {
  if (!data?.operationId || typeof data.epoch !== "number" || !data.planId || !data.kind || !data.actorUserId) return null;
  return { operationId: data.operationId, epoch: data.epoch, planId: data.planId, kind: data.kind, actorUserId: data.actorUserId };
}

/**
 * Bọc một bộ xử lý hàng đợi.
 *  - Message không có operationId là message trước thay đổi (legacy): chạy không bọc, an toàn vì dòng plan của chúng không bao giờ là đích của operation. Đặt AI_GENERATION_REQUIRE_OPERATION=true khi hàng đợi đã cạn để từ chối chúng (cutoff).
 *  - Message có operationId phải mang đủ ràng buộc thực thi và khớp lần thực thi chuẩn đã lưu.
 *  - Claim nguyên tử trước mọi lời gọi model; lần thực thi đã xong được ack mà không làm gì; lease còn sống là lỗi thử lại được; plan đã COMPLETED đi tắt tới bước chốt (khôi phục sau crash-sau-khi-hoàn-tất).
 *  - Các lần ghi plan trong `run` được rào nguyên tử (generation-lease-context.runFenced).
 */
export async function withGenerationOperation(job: { id?: string; data: any }, run: () => Promise<void>): Promise<void> {
  const operationId: string | undefined = job.data?.operationId;
  if (!operationId) {
    if (process.env.AI_GENERATION_REQUIRE_OPERATION === "true") throw new Error("Generation message without operationId rejected (AI_GENERATION_REQUIRE_OPERATION=true)");
    return run();
  }
  // processAiTaskJob giao job nutrition cho processNutritionPlanJob; cả hai đều được bọc, chỉ cái ngoài claim.
  if (leaseStorage.getStore()?.operationId === operationId) return run();
  const binding = bindingFromJob(job.data);
  if (!binding) {
    logger.error({ operationId }, "[generation] message has an operationId but an incomplete execution binding; refused");
    return;
  }
  const d = generationOpsDeps;
  const token = randomUUID();
  const claim = await d.store.claim(binding, token, d.leaseMs(), d.maxAttempts(), d.now());
  switch (claim.kind) {
    case "MISSING":
      throw new Error(`Unknown generation operation ${operationId}`);
    case "STALE_MESSAGE":
      logger.warn({ operationId, messageEpoch: binding.epoch, currentEpoch: claim.row.epoch }, "[generation] message of an older execution acknowledged without effect");
      return;
    case "MISMATCH":
      logger.error({ operationId }, "[generation] message does not match the stored execution (actor/kind/target); refused");
      return;
    case "TERMINAL":
      logger.info({ operationId, status: claim.row.status }, "[generation] redelivery of a finished execution acknowledged without regenerating");
      return;
    case "IN_FLIGHT":
      throw new OperationInFlightError(operationId);
    case "EXHAUSTED":
      {
        const outcome = await d.store.settleStranded(claim.row.id, claim.row.epoch, "max attempts exhausted", d.now());
        logger.error({ operationId, outcome }, "[generation] attempts exhausted; execution settled atomically with its plan");
      }
      return;
    case "CLAIMED":
      break;
  }
  const row = claim.row;
  const ctx: LeaseContext = { operationId, epoch: row.epoch, token, targetId: row.targetId! };
  await leaseStorage.run(ctx, async () => {
    try {
      if ((await planStatusOf(row)) !== "COMPLETED") await run();
    } catch (err) {
      if (err instanceof StaleLeaseError) {
        logger.warn({ operationId }, "[generation] stale attempt abandoned; a newer claim owns this execution");
        return;
      }
      await d.store.release(ctx, (ctx.failReason ?? (err as Error).message)?.slice(0, 500) ?? "error", d.now()).catch(() => undefined);
      throw err;
    }
    const status = await planStatusOf(row);
    const outcome = status === "COMPLETED" ? "COMPLETED" : "FAILED";
    const finished = await d.store.finish(ctx, outcome, outcome === "FAILED" ? (ctx.failReason ?? "plan finished FAILED") : null, d.now());
    if (!finished) logger.warn({ operationId }, "[generation] finish refused; lease no longer held");
  });
}

/** Ghi nhận, cho lần thực thi mà worker hiện tại đang giữ, rằng auto-save bootstrap của nó đã tới fitness-service. Best effort. */
export async function acknowledgeAutoSave(): Promise<void> {
  const ctx = leaseStorage.getStore();
  if (!ctx) return; // legacy/unwrapped execution: no operation to record against
  const d = generationOpsDeps;
  await d.store.ackAutoSave(ctx.operationId, ctx.epoch, d.now()).catch((err) => {
    logger.warn({ err: (err as Error).message, operationId: ctx.operationId }, "[generation] auto-save acknowledgement not recorded; recovery will replay idempotently");
  });
}

// Trạng thái job chuẩn (poll công khai)

/** Điểm chèn: trạng thái BullMQ trực tiếp cho một transport job id (không bao giờ đụng tới khi QUEUE_PROVIDER=sqs). */
export const jobStatusDeps = {
  bullState: async (transportId: string): Promise<{ state: string; failedReason?: string } | null> => {
    const { aiQueue } = await import("../workers/ai.queue");
    const job = await aiQueue.getJob(transportId);
    if (!job) return null;
    return { state: await job.getState(), failedReason: job.failedReason };
  },
};

const FRIENDLY_REVISION_FAILURE = "AI chưa điều chỉnh được kế hoạch lần này. Kế hoạch cũ vẫn giữ nguyên — bạn bấm “Điều chỉnh” lại sau vài giây nhé.";
const TECHNICAL_FAILURES = /^(max attempts exhausted|publication budget exhausted|target plan missing|plan finished FAILED|plan record missing|superseded: revision made no progress)$/i;

/**
 * Trạng thái công khai của job REVISION, suy ra từ operation (không bao giờ từ dòng plan, vốn luôn COMPLETED): RESERVING/ADMITTED/PUBLISHED -> QUEUED, RUNNING -> PROCESSING, COMPLETED -> COMPLETED (CÙNG planId, nay ở version mới), FAILED -> FAILED.
 * Response giữ các trường mà poller hiện có đọc (jobId, planId, status, plan, failReason, createdAt, updatedAt, kind) và thêm dữ kiện revision.
 */
async function describeRevisionJob(op: OperationRow): Promise<JobStatusResult> {
  const planId = op.targetId!;
  const plan: any = await conversationRepository.findPlanById(planId);
  const revision = await conversationRepository.findRevisionByOperation(op.id);
  let status: string;
  let failReason: string | null = null;
  if (revision) status = "COMPLETED";
  // Một operation được đánh dấu COMPLETED KHÔNG có revision đã commit chỉ có thể đến từ worker không biết revision tại chỗ (lệch phiên bản trong lần deploy một phần): không bao giờ được hiện cho người dùng như một lần chỉnh thành công.
  else if (op.status === "COMPLETED") { status = "FAILED"; failReason = FRIENDLY_REVISION_FAILURE; }
  else if (op.status === "FAILED") { status = "FAILED"; const e = op.lastError ?? ""; failReason = !e || TECHNICAL_FAILURES.test(e) ? FRIENDLY_REVISION_FAILURE : e; }
  else if (op.status === "RUNNING") status = "PROCESSING";
  else status = "QUEUED";
  if (status === "QUEUED" && process.env.QUEUE_PROVIDER !== "sqs" && op.status !== "RESERVING") {
    const bull = await jobStatusDeps.bullState(transportJobId(op.id, op.epoch)).catch(() => null);
    if (bull?.state === "failed") { status = "FAILED"; failReason = bull.failedReason || FRIENDLY_REVISION_FAILURE; }
  }
  const baseVersion = Number((op.payload?.job as any)?.baseVersion ?? NaN);
  return {
    kind: "OK",
    body: {
      jobId: op.id, revisionJobId: op.id, planId,
      status,
      plan: status === "COMPLETED" && plan ? plan.plan : null,
      version: plan?.version ?? null,
      expectedVersion: Number.isFinite(baseVersion) ? baseVersion : null,
      resultVersion: revision?.resultVersion ?? null,
      revision: true,
      failReason,
      createdAt: op.createdAt ?? null, updatedAt: op.updatedAt ?? null,
      operationId: op.id, epoch: op.epoch, kind: "WORKOUT_PLAN",
    },
  };
}

/** Operation revision (nếu có) mà actor này đã tạo trước đó với idempotency key này: một lần thử lại phải được trả lời từ nó, không được đánh giá lại. */
export async function findRevisionOperationByKey(actorUserId: string, idempotencyKey: string): Promise<OperationRow | null> {
  const row = await prisma.aiGenerationOperation.findFirst({ where: { actorUserId, idempotencyKey, kind: "PLAN_ADJUSTMENT" } });
  return (row as unknown as OperationRow) ?? null;
}

/** Một revision của plan này vẫn đang chạy (chưa kết thúc và chưa bị bỏ): dùng để từ chối revision thứ hai đồng thời. */
export async function findActiveRevisionOperation(planId: string, maxAgeMs = 15 * 60_000): Promise<OperationRow | null> {
  const rows = await prisma.aiGenerationOperation.findMany({
    where: { targetType: REVISION_TARGET, targetId: planId, status: { in: ["RESERVING", "ADMITTED", "PUBLISHED", "RUNNING"] }, updatedAt: { gt: new Date(Date.now() - maxAgeMs) } },
    orderBy: { createdAt: "desc" }, take: 1,
  });
  return (rows[0] as unknown as OperationRow) ?? null;
}

export type JobStatusResult = { kind: "NOT_OPERATION" } | { kind: "FORBIDDEN" } | { kind: "OK"; body: Record<string, unknown> };

/**
 * Resolve tham chiếu job công khai như một id OPERATION (giá trị trả về là `jobId` bởi mọi lệnh sinh, cũng lưu thành Plan.jobId). Danh tính đến từ người gọi đã xác minh + operation đã lưu: quyền sở hữu là actor đã xác minh của operation, đích lấy từ (targetType, targetId) của chính operation cho epoch HIỆN TẠI
 * (không bao giờ đoán từ timestamp plan), và việc bổ sung BullMQ dùng id transport xác định suy ra từ (operationId, epoch), không bao giờ theo chiều ngược lại. Dùng cho cả workout và nutrition. Trả NOT_OPERATION với id không phải operation để tra cứu Plan.jobId / BullMQ cũ tiếp tục phục vụ các job trước thời operation, không đổi.
 */
export async function describeOperationJob(userId: string, jobId: string): Promise<JobStatusResult> {
  const d = generationOpsDeps;
  const op = await d.store.get(jobId).catch(() => null);
  if (!op) return { kind: "NOT_OPERATION" };
  if (op.actorUserId !== userId) return { kind: "FORBIDDEN" };

  if (isRevisionTarget(op.targetType)) return describeRevisionJob(op);

  const plan: any = op.targetId
    ? await (op.targetType === "NUTRITION_PLAN" ? conversationRepository.findNutritionPlanById(op.targetId) : conversationRepository.findPlanById(op.targetId))
    : null;
  let status: string;
  let failReason: string | null = null;
  if (!plan) {
    const terminal = op.status === "COMPLETED" || op.status === "FAILED";
    status = terminal ? "FAILED" : "QUEUED";
    failReason = terminal ? "plan record missing" : null;
  } else {
    status = String(plan.status);
    failReason = plan.failReason ?? null;
    // operation đã FAILED kết thúc trong khi dòng plan vẫn hiện đang hoạt động: báo sự thật (đối soát sẽ sửa dòng)
    if (op.status === "FAILED" && (status === "QUEUED" || status === "PROCESSING")) {
      status = "FAILED";
      failReason = op.lastError ?? "generation failed";
    }
  }
  if ((status === "QUEUED" || status === "PROCESSING") && process.env.QUEUE_PROVIDER !== "sqs" && op.status !== "RESERVING") {
    const bull = await jobStatusDeps.bullState(transportJobId(op.id, op.epoch)).catch(() => null);
    if (bull?.state === "failed") {
      status = "FAILED";
      failReason = bull.failedReason || failReason || "AI plan generation job failed before completion";
    }
  }
  return {
    kind: "OK",
    body: {
      jobId: op.id,
      planId: plan?.id ?? op.targetId ?? null,
      status,
      plan: plan && plan.status === "COMPLETED" ? plan.plan : null,
      failReason,
      createdAt: plan?.createdAt ?? op.createdAt ?? null,
      updatedAt: plan?.updatedAt ?? op.updatedAt ?? null,
      operationId: op.id,
      epoch: op.epoch,
      kind: op.targetType === "NUTRITION_PLAN" ? "NUTRITION_PLAN" : "WORKOUT_PLAN",
    },
  };
}
