import { PrismaClient, PlanStatus, Prisma } from "../generated/prisma";
import type { PlanContent } from "../schemas/plan.schemas";
import { runFenced, expectOneRowInWorker } from "../services/generation-lease-context";
import { workoutPlanName } from "../services/workout-plan-name";

export { PlanStatus };
export const prisma = new PrismaClient();

/**
 * Marker revision chỉnh sửa (không đổi schema, nằm trong JSON của plan): `plan._metadata.revision.previousPlanId` là plan mà dòng này là phiên bản đã chỉnh của nó. Có trên bản nháp đang chạy, plan đã hoàn tất và (sau lỗi) bản nháp lỗi bị ẩn.
 */
export function readRevisionPreviousPlanId(plan: unknown): string | null {
  const id = (plan as { _metadata?: { revision?: { previousPlanId?: unknown } } } | null | undefined)?._metadata?.revision?.previousPlanId;
  return typeof id === "string" && id.length > 0 ? id : null;
}

/** Kết quả của việc áp (hoặc hoàn tác) một revision tại chỗ. Không ghi gì với mọi kết quả trừ "applied". */
export type PlanRevisionOutcome =
  | { kind: "applied"; resultVersion: number }
  | { kind: "already_applied"; resultVersion: number }
  | { kind: "version_conflict"; currentVersion: number | null }
  | { kind: "plan_missing" }
  | { kind: "plan_archived" }
  | { kind: "plan_not_ready" }
  | { kind: "plan_published" };

/** Chạy `fn` nguyên tử: trong transaction có rào của worker thì `db` đã là một transaction; không thì mở một cái. */
async function atomically<T>(db: any, fn: (tx: any) => Promise<T>): Promise<T> {
  return typeof db.$transaction === "function" ? db.$transaction(fn) : fn(db);
}

// Review PT kiểu cũ (status, ghi chú, thời gian) là một phần của cái revision thay thế: được giữ trong dòng lịch sử nên không bao giờ mất.
const planSnapshot = (p: { name: string; description: string | null; goal: string; duration: number; daysPerWeek: number; plan: unknown; ptUserId?: string | null; ptReviewStatus?: unknown; ptNote?: string | null; ptReviewedAt?: Date | null }) => ({
  name: p.name, description: p.description, goal: p.goal, duration: p.duration, daysPerWeek: p.daysPerWeek, plan: p.plan,
  ptUserId: p.ptUserId ?? null, ptReviewStatus: (p.ptReviewStatus as string | null | undefined) ?? null, ptNote: p.ptNote ?? null, ptReviewedAt: p.ptReviewedAt ?? null,
});

// Hội thoại

export type CreateConversationInput = {
  structuredBlocks?: import("../generated/prisma").Prisma.InputJsonValue;
  userId?: string;
  sessionId?: string;
  question: string;
  answer: string;
  modelUsed: string;
  responseTime: number;
  relevance?: string | null;
  relevanceExplanation?: string | null;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cost?: number;
  // Các trường quan sát
  traceId?: string;
  usedFallback?: boolean;
  usedDeterministicFallback?: boolean;
  responseLanguage?: string;
  routeIntent?: string;
  warningCount?: number;
  clientRequestId?: string | null;
};

// Kiểu quan sát cho admin

export type AdminRequestsFilter =
  | "all"
  | "fallback"
  | "slow"
  | "warnings"
  | "failed";

export type AdminRequestsQuery = {
  filter?: AdminRequestsFilter;
  intent?: string;
  page?: number;
  limit?: number;
};

export const conversationRepository = {
  create(data: CreateConversationInput) {
    return prisma.conversation.create({ data });
  },

  /** Lượt đã lưu của một hành động cố ý của người dùng (duy nhất theo người dùng); null khi chưa có. */
  findByClientRequestId(userId: string, clientRequestId: string) {
    return prisma.conversation.findUnique({ where: { userId_clientRequestId: { userId, clientRequestId } } });
  },

  findMany(
    where: {
      userId?: string;
      sessionId?: string;
      usedFallback?: boolean;
      /**
       * Loại các lượt bị thumbs-down (feedback === -1) để câu trả lời bị từ chối không được đưa lại vào ngữ cảnh sau y như câu được chấp nhận.
       */
      excludeThumbsDown?: boolean;
    },
    limit = 10,
  ) {
    const { excludeThumbsDown, ...rest } = where;
    return prisma.conversation.findMany({
      where: {
        ...rest,
        // Chỉ `feedback: { not: -1 }` cũng loại các dòng chưa từng được đánh giá (NULL) theo ngữ nghĩa so sánh NULL của Postgres: chỉ lượt chưa đánh giá hoặc thumbs-up mới ở lại trong cửa sổ lịch sử.
        ...(excludeThumbsDown
          ? { OR: [{ feedback: null }, { feedback: { not: -1 } }] }
          : {}),
      },
      orderBy: { createdAt: "desc" },
      take: limit,
    });
  },

  /**
   * Ghi feedback cho hội thoại CỦA `userId`, atomically (một câu UPDATE có điều kiện `id` + `userId`). Trả `count`:
   * 0 nghĩa là không có dòng nào khớp (không tồn tại, của người khác, hoặc hội thoại cũ userId NULL), nơi gọi không phân biệt
   * các trường hợp đó. `userId` rỗng bị chặn ở đây: Prisma coi `userId: undefined` là "không lọc" nên nếu để lọt
   * sẽ cập nhật hội thoại của bất kỳ ai.
   */
  async updateFeedback(id: string, userId: string, feedback: number): Promise<{ count: number }> {
    if (typeof userId !== "string" || userId.length === 0) return { count: 0 };
    return prisma.conversation.updateMany({
      where: { id, userId },
      data: { feedback, feedbackTimestamp: new Date() },
    });
  },

  count(where?: { feedback?: number }) {
    return prisma.conversation.count({ where });
  },

  // Session chat

  createSession(data: { userId: string; title: string }) {
    return prisma.chatSession.create({
      data: { ...data, lastMessageAt: new Date() },
    });
  },

  findSessionById(sessionId: string) {
    return prisma.chatSession.findUnique({ where: { id: sessionId } });
  },

  /** Xoá một session CHỈ khi nó không có lượt nào (phần còn lại của một lần thử thua cuộc đua cùng hành động). Best effort, không bao giờ ném. */
  async deleteSessionIfEmpty(sessionId: string): Promise<void> {
    try {
      const turns = await prisma.conversation.count({ where: { sessionId } });
      if (turns === 0) await prisma.chatSession.deleteMany({ where: { id: sessionId } });
    } catch {
      // session rỗng mồ côi vô hại
    }
  },

  findSessionsByUser(userId: string, limit = 50) {
    return prisma.chatSession.findMany({
      where: { userId, archivedAt: null },
      orderBy: { lastMessageAt: "desc" },
      take: limit,
    });
  },

  renameSession(sessionId: string, title: string) {
    return prisma.chatSession.update({
      where: { id: sessionId },
      data: { title },
    });
  },

  archiveSession(sessionId: string) {
    return prisma.chatSession.update({
      where: { id: sessionId },
      data: { archivedAt: new Date() },
    });
  },

  touchSessionLastMessage(sessionId: string) {
    return prisma.chatSession.update({
      where: { id: sessionId },
      data: { lastMessageAt: new Date() },
    });
  },

  findSessionMessages(userId: string, sessionId: string, limit = 200) {
    return prisma.conversation.findMany({
      where: { userId, sessionId },
      orderBy: { createdAt: "asc" },
      take: limit,
    });
  },

  // Bộ nhớ người dùng (Phase 3: cá nhân hoá xuyên session)

  createUserMemory(data: { userId: string; content: string; category?: string }) {
    return prisma.userMemory.create({ data });
  },

  findMemoriesByUser(userId: string, limit = 20) {
    return prisma.userMemory.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
      take: limit,
    });
  },

  findMemoryById(memoryId: string) {
    return prisma.userMemory.findUnique({ where: { id: memoryId } });
  },

  deleteUserMemory(memoryId: string) {
    return prisma.userMemory.delete({ where: { id: memoryId } });
  },

  /** Chỉ giữ `keepCount` memory mới nhất của một người dùng để khối prompt luôn có giới hạn. */
  async pruneOldestMemories(userId: string, keepCount = 20) {
    const excess = await prisma.userMemory.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
      skip: keepCount,
      select: { id: true },
    });
    if (excess.length === 0) return;
    await prisma.userMemory.deleteMany({
      where: { id: { in: excess.map((m) => m.id) } },
    });
  },

  // Truy vấn quan sát cho admin

  /**
   * Thống kê tổng hợp cho thẻ tổng quan: tổng, trung bình, phân bố. Chỉ dùng SQL thô (đếm, AVG/p95, phân bố, trạng thái plan): danh sách loại trừ tài khoản test có thể hàng chục nghìn id và phải tới Postgres như một tham số mảng, không bao giờ một biến bind cho mỗi id.
   */
  async adminGetOverviewStats(excludeUserIds: string[] | null = null) {
    const now = new Date();
    // Tài khoản test/seed/eval bị loại trên server (2026-11-08). Dòng ẩn danh (user_id NULL) được giữ.
    const ex = excludeUserIds ?? [];
    // Danh sách loại trừ có thể chứa hàng chục nghìn id (dữ liệu cỡ seed). `notIn` của Prisma bind MỘT biến cho mỗi id và Postgres giới hạn một câu lệnh ở 32767, nên mọi truy vấn trong hàm này là SQL thô với cả danh sách là một tham số text[] (`= ANY($n)`).
    // Đừng đưa lại `notIn: ex` vào đây (GET /admin/ai/overview từng trả 500, 2026-11-27).
    const rawNot = ex.length ? Prisma.sql` AND ("user_id" IS NULL OR NOT ("user_id" = ANY(${ex})))` : Prisma.empty;
    const since24h = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const since7d = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

    const [countRows, avgResult, intentRows, langRows, planStats] = await Promise.all([
      prisma.$queryRaw<
        Array<{
          total: bigint;
          last24h: bigint;
          fallback: bigint;
          deterministic_fallback: bigint;
          warning: bigint;
          slow: bigint;
        }>
      >`
        SELECT
          COUNT(*)                                                                    AS total,
          COUNT(*) FILTER (WHERE "created_at" >= ${since24h})                         AS last24h,
          COUNT(*) FILTER (WHERE "used_fallback" = true)                              AS fallback,
          COUNT(*) FILTER (WHERE "used_deterministic_fallback" = true)                AS deterministic_fallback,
          COUNT(*) FILTER (WHERE "warning_count" > 0)                                 AS warning,
          COUNT(*) FILTER (WHERE "response_time" > 10 AND "created_at" >= ${since7d}) AS slow
        FROM "conversations"
        WHERE TRUE${rawNot}
      `,
      prisma.$queryRaw<Array<{ avg: number | null; p95: number | null }>>`
        SELECT
          AVG("response_time")                                                                   AS avg,
          PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY "response_time")                         AS p95
        FROM "conversations"
        WHERE "created_at" >= ${since7d}${rawNot}
      `,
      prisma.$queryRaw<Array<{ route_intent: string | null; cnt: bigint }>>`
        SELECT "route_intent", COUNT(*) AS cnt
        FROM "conversations"
        WHERE "created_at" >= ${since7d} AND "route_intent" IS NOT NULL${rawNot}
        GROUP BY "route_intent"
        ORDER BY cnt DESC
        LIMIT 10
      `,
      prisma.$queryRaw<
        Array<{ response_language: string | null; cnt: bigint }>
      >`
        SELECT "response_language", COUNT(*) AS cnt
        FROM "conversations"
        WHERE "created_at" >= ${since7d} AND "response_language" IS NOT NULL${rawNot}
        GROUP BY "response_language"
      `,
      prisma.$queryRaw<Array<{ status: string; cnt: bigint }>>`
        SELECT "status"::text AS status, COUNT(*) AS cnt
        FROM "workout_plans"
        WHERE TRUE${rawNot}
        GROUP BY "status"
      `,
    ]);

    const counts = countRows[0];
    const total = Number(counts?.total ?? 0);
    const total24h = Number(counts?.last24h ?? 0);
    const fallbackCount = Number(counts?.fallback ?? 0);
    const deterministicFallbackCount = Number(counts?.deterministic_fallback ?? 0);
    const warningCount = Number(counts?.warning ?? 0);
    const slowCount = Number(counts?.slow ?? 0);

    const avgLatency = avgResult[0]?.avg ?? null;
    const p95Latency = avgResult[0]?.p95 ?? null;

    const intentDistribution = intentRows.map((r) => ({
      intent: r.route_intent ?? "unknown",
      count: Number(r.cnt),
    }));

    const languageDistribution = langRows.map((r) => ({
      language: r.response_language ?? "unknown",
      count: Number(r.cnt),
    }));

    const planStatusMap: Record<string, number> = {};
    for (const row of planStats) {
      planStatusMap[row.status] = Number(row.cnt);
    }

    return {
      conversations: {
        total,
        last24h: total24h,
        fallbackRate:
          total > 0 ? Number(((fallbackCount / total) * 100).toFixed(1)) : 0,
        deterministicFallbackRate:
          total > 0
            ? Number(((deterministicFallbackCount / total) * 100).toFixed(1))
            : 0,
        warningRate:
          total > 0 ? Number(((warningCount / total) * 100).toFixed(1)) : 0,
        avgLatencySeconds:
          avgLatency !== null ? Number(Number(avgLatency).toFixed(3)) : null,
        p95LatencySeconds:
          p95Latency !== null ? Number(Number(p95Latency).toFixed(3)) : null,
        slowCount,
      },
      /** số tài khoản test bị loại (null = không lọc: stack local, hoặc không đọc được auth-service) */
      excludedTestAccounts: excludeUserIds ? excludeUserIds.length : null,
      intents: intentDistribution,
      languages: languageDistribution,
      plans: {
        queued: planStatusMap["QUEUED"] ?? 0,
        processing: planStatusMap["PROCESSING"] ?? 0,
        completed: planStatusMap["COMPLETED"] ?? 0,
        failed: planStatusMap["FAILED"] ?? 0,
      },
    };
  },

  /**
   * Danh sách hội thoại có phân trang cho bảng request của admin.
   */
  async adminListRequests(query: AdminRequestsQuery) {
    const { filter = "all", intent, page = 1, limit = 20 } = query;
    const skip = (page - 1) * limit;

    const where: any = {};
    if (filter === "fallback") where.usedFallback = true;
    if (filter === "slow") where.responseTime = { gt: 10 };
    if (filter === "warnings") where.warningCount = { gt: 0 };
    if (intent) where.routeIntent = intent;

    const [items, total] = await Promise.all([
      prisma.conversation.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip,
        take: limit,
        select: {
          id: true,
          userId: true,
          question: true,
          modelUsed: true,
          responseTime: true,
          responseLanguage: true,
          routeIntent: true,
          usedFallback: true,
          usedDeterministicFallback: true,
          warningCount: true,
          traceId: true,
          totalTokens: true,
          feedback: true,
          relevance: true,
          createdAt: true,
        },
      }),
      prisma.conversation.count({ where }),
    ]);

    return { items, total, page, limit, pages: Math.ceil(total / limit) };
  },

  /**
   * Chi tiết đầy đủ của một hội thoại cho ngăn trace. Select bên dưới CÓ lấy userId, question và answer (comment gốc ghi "BR-34A: question, answer, userId excluded from admin response", không khớp với select này; admin.controller.getRequest cũng ghi là trả cả câu hỏi và câu trả lời).
   */
  adminGetRequest(id: string) {
    return prisma.conversation.findUnique({
      where: { id },
      select: {
        id: true,
        userId: true,
        question: true,
        answer: true,
        modelUsed: true,
        responseTime: true,
        responseLanguage: true,
        routeIntent: true,
        usedFallback: true,
        usedDeterministicFallback: true,
        warningCount: true,
        traceId: true,
        totalTokens: true,
        promptTokens: true,
        completionTokens: true,
        cost: true,
        feedback: true,
        feedbackTimestamp: true,
        relevance: true,
        relevanceExplanation: true,
        createdAt: true,
      },
    });
  },

  /** BR-34B: xoá mọi hội thoại + session chat + memory của một người dùng (cascade khi xoá tài khoản) */
  deleteByUserId: async (userId: string) => {
    await prisma.chatSession.deleteMany({ where: { userId } });
    await prisma.userMemory.deleteMany({ where: { userId } });
    return prisma.conversation.deleteMany({ where: { userId } });
  },

  /**
   * Các workout plan gần đây cho bảng hàng đợi.
   */
  async adminListPlans(limit = 30) {
    return prisma.workoutPlan.findMany({
      orderBy: { createdAt: "desc" },
      take: limit,
      select: {
        id: true,
        userId: true,
        name: true,
        goal: true,
        status: true,
        version: true,
        jobId: true,
        failReason: true,
        archivedAt: true,
        createdAt: true,
        updatedAt: true,
        duration: true,
        daysPerWeek: true,
      },
    });
  },

  /**
   * Lỗi gần đây: plan thất bại + hội thoại có nhiều cảnh báo.
   */
  async adminGetErrors() {
    const since7d = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

    const [failedPlans, highWarnConversations] = await Promise.all([
      prisma.workoutPlan.findMany({
        where: { status: PlanStatus.FAILED },
        orderBy: { updatedAt: "desc" },
        take: 20,
        select: {
          id: true,
          userId: true,
          name: true,
          goal: true,
          failReason: true,
          updatedAt: true,
          jobId: true,
          version: true,
        },
      }),
      prisma.conversation.findMany({
        where: { warningCount: { gt: 0 }, createdAt: { gte: since7d } },
        orderBy: { createdAt: "desc" },
        take: 20,
        select: {
          id: true,
          userId: true,
          question: true,
          routeIntent: true,
          warningCount: true,
          responseTime: true,
          createdAt: true,
          traceId: true,
        },
      }),
    ]);

    return { failedPlans, highWarnConversations };
  },

  // WorkoutPlan

  createWorkoutPlan(data: {
    id?: string;
    jobId?: string;
    userId: string;
    name: string;
    description: string;
    goal: string;
    duration: number;
    daysPerWeek: number;
    ptUserId?: string | null;
    clientName?: string | null;
  }) {
    return prisma.workoutPlan.create({
      data: {
        ...data,
        plan: {},
        status: PlanStatus.QUEUED,
        version: 1,
        archivedAt: null,
      },
    });
  },

  /** Lưu jobId BullMQ vào dòng plan ngay sau khi xếp hàng. */
  updatePlanJob(planId: string, jobId: string) {
    return prisma.workoutPlan.updateMany({
      where: { id: planId },
      data: { jobId },
    });
  },

  // Sáu hàm ghi plan phía worker bên dưới chạy qua runFenced: trong một lần claim sinh, mỗi hàm là MỘT transaction ngắn lấy khoá dòng operation với điều kiện sở hữu trước (xem generation-lease-context.ts), nên một lần thử cũ không thể qua kiểm tra rồi ghi sau, cũng không ghi đè kết quả đã commit của lần thử mới hơn. Ngoài worker thì chúng hành xử như trước.
  updatePlanStatus(planId: string, status: PlanStatus) {
    return runFenced(prisma, planId, async (db) => {
      const r = await db.workoutPlan.updateMany({
        where: { id: planId },
        data: {
          status,
          ...(status !== PlanStatus.FAILED ? { failReason: null } : {}),
        },
      });
      expectOneRowInWorker(r.count, "workout status");
      return r;
    });
  },

  updatePlanCompletion(planId: string, content: PlanContent) {
    return runFenced(prisma, planId, async (db) => {
      // Đọc ptUserId trước: worker đọc từ DB, không từ dữ liệu job, để chống giả mạo dữ liệu job.
      const existing = await db.workoutPlan.findUnique({
        where: { id: planId },
        select: { ptUserId: true, userId: true, plan: true },
      });
      // Bản nháp chỉnh sửa mang marker revision của nó tới nội dung cuối và thay thế plan mà nó đã chỉnh.
      const previousId = readRevisionPreviousPlanId(existing?.plan);
      if (previousId) {
        const meta = ((content as any)._metadata ??= {});
        meta.revision = {
          ...(((existing?.plan as any)?._metadata?.revision) ?? {}),
          previousPlanId: previousId,
          adjustedAt: new Date().toISOString(),
        };
      }
      const updated = await db.workoutPlan.update({
        where: { id: planId },
        data: {
          status: PlanStatus.COMPLETED,
          failReason: null,
          // PlanContent là object JS thường: ép kiểu qua unknown để thoả JsonValue của Prisma
          plan: content as unknown as Parameters<
            (typeof prisma.workoutPlan)["update"]
          >[0]["data"]["plan"],
          ...(existing?.ptUserId ? { ptReviewStatus: "PENDING_PT_REVIEW" } : {}),
        },
      });
      if (previousId && existing?.userId) {
        // Cùng transaction với việc hoàn tất; idempotent khi thử lại. Plan trước được archive (khôi phục được), không xoá.
        await db.workoutPlan.updateMany({
          where: { id: previousId, userId: existing.userId, archivedAt: null },
          data: { archivedAt: new Date() },
        });
      }
      return updated;
    });
  },

  updatePlanFailed(planId: string, reason: string) {
    return runFenced(prisma, planId, async (db) => {
      // Bản nháp chỉnh sửa lỗi không được làm rác danh sách như một "plan lỗi": ẩn nó, plan trước không bị đụng.
      const existing = await db.workoutPlan.findUnique({ where: { id: planId }, select: { plan: true } });
      const isAdjustmentDraft = Boolean(readRevisionPreviousPlanId(existing?.plan));
      const r = await db.workoutPlan.updateMany({
        where: { id: planId },
        data: {
          status: PlanStatus.FAILED,
          failReason: reason,
          ...(isAdjustmentDraft ? { archivedAt: new Date() } : {}),
        },
      });
      expectOneRowInWorker(r.count, "workout failed");
      return r;
    });
  },

  findPlansByUser(userId: string, status?: PlanStatus, limit = 10) {
    return prisma.workoutPlan.findMany({
      where: {
        userId,
        ...(status !== undefined ? { status } : {}),
        archivedAt: null,
      },
      orderBy: { createdAt: "desc" },
      take: limit,
    });
  },

  findPlansByUserIncludingArchived(
    userId: string,
    status?: PlanStatus,
    limit = 10,
  ) {
    return prisma.workoutPlan.findMany({
      where: { userId, ...(status !== undefined ? { status } : {}) },
      orderBy: { createdAt: "desc" },
      take: limit,
    });
  },

  findPlanById(planId: string) {
    return prisma.workoutPlan.findUnique({ where: { id: planId } });
  },

  archivePlan(planId: string) {
    return prisma.workoutPlan.update({
      where: { id: planId },
      data: { archivedAt: new Date() },
    });
  },

  findPlanByJobId(jobId: string) {
    return prisma.workoutPlan.findFirst({ where: { jobId }, orderBy: { createdAt: "desc" } });
  },

  /** Tạo plan v2+ cho luồng chỉnh sửa. */
  createAdjustedPlan(data: {
    id?: string;
    jobId?: string;
    userId: string;
    originalPlanId: string;
    goal: string;
    duration: number;
    daysPerWeek: number;
    adjustments: string;
    version: number;
    /** Plan đã chỉnh giữ tên mà người dùng đã biết (không hậu tố "(v2)", không enum mục tiêu thô). */
    name?: string;
  }) {
    return prisma.workoutPlan.create({
      data: {
        ...(data.id ? { id: data.id } : {}),
        ...(data.jobId ? { jobId: data.jobId } : {}),
        userId: data.userId,
        name: data.name?.trim() || workoutPlanName(data.goal),
        description: `Đã điều chỉnh theo yêu cầu: ${String(data.adjustments ?? "").slice(0, 300)}`,
        goal: data.goal,
        duration: data.duration,
        daysPerWeek: data.daysPerWeek,
        // Marker revision: dòng này là BẢN NHÁP của `previousPlanId`. Khi thành công nó thay thế plan đó (được archive, khôi phục được qua revertToPreviousVersion); khi thất bại nó tự archive và plan trước không bị đụng.
        plan: {
          _metadata: {
            revision: {
              previousPlanId: data.originalPlanId,
              adjustments: String(data.adjustments ?? "").slice(0, 300),
            },
          },
        },
        status: PlanStatus.QUEUED,
        version: data.version,
      },
    });
  },

  /**
   * Áp một revision AI TẠI CHỖ: WorkoutPlan giữ id; version đi baseVersion -> baseVersion+1 đúng một lần. Nguyên tử (một transaction; trong worker đó là transaction có rào lease) và lạc quan: chỉ ghi khi plan vẫn COMPLETED, không bị archive và vẫn ở `expectedVersion`; mọi trường hợp khác trả một kết quả và KHÔNG ghi gì.
   * Idempotent theo operation: workout_plan_revisions.operation_id là UNIQUE, nên thử lại/giao lại cùng operation báo "already_applied" và không bao giờ áp hay ghi revision thứ hai. Review PT kiểu cũ đã ghi (ptReviewStatus) được đặt lại: một lần duyệt không bao giờ mang sang nội dung mới.
   */
  async commitPlanRevision(input: {
    planId: string;
    userId: string;
    operationId: string | null;
    expectedVersion: number;
    content: unknown;
    daysPerWeek: number;
    adjustments?: string | null;
    kind?: "ADJUST" | "REVERT";
  }): Promise<PlanRevisionOutcome> {
    const run = () => runFenced(prisma, input.planId, (db) => atomically(db, async (tx): Promise<PlanRevisionOutcome> => {
      if (input.operationId) {
        const done = await tx.workoutPlanRevision.findUnique({ where: { operationId: input.operationId } });
        if (done) return { kind: "already_applied", resultVersion: done.resultVersion };
      }
      const plan = await tx.workoutPlan.findUnique({ where: { id: input.planId } });
      if (!plan || plan.userId !== input.userId) return { kind: "plan_missing" };
      if (plan.archivedAt) return { kind: "plan_archived" };
      if (plan.status !== PlanStatus.COMPLETED) return { kind: "plan_not_ready" };
      if (plan.version !== input.expectedVersion) return { kind: "version_conflict", currentVersion: plan.version };
      // Plan có listing marketplace SUBMITTED/APPROVED là sản phẩm đã kiểm duyệt mà người mua đọc trực tiếp nội dung của dòng NÀY: không bao giờ sửa tại chỗ.
      if (await tx.publishedPlan.count({ where: { sourcePlanId: plan.id, moderationStatus: { in: ["SUBMITTED", "APPROVED"] } } })) return { kind: "plan_published" };
      const content: any = input.content;
      // `revision.previousPlanId` is the flag existing clients (web: the "Quay lại bản trước" button) read; in an in-place revision the plan is its own predecessor.
      content._metadata = { ...(content._metadata ?? {}), revision: { previousPlanId: plan.id, inPlace: true, adjustedAt: new Date().toISOString() }, lastRevision: { operationId: input.operationId, baseVersion: plan.version, resultVersion: plan.version + 1, at: new Date().toISOString() } };
      const updated = await tx.workoutPlan.updateMany({
        where: { id: plan.id, version: plan.version, status: PlanStatus.COMPLETED, archivedAt: null },
        data: {
          plan: content as Prisma.InputJsonValue,
          daysPerWeek: input.daysPerWeek,
          version: { increment: 1 },
          ...(plan.ptUserId ? { ptReviewStatus: null, ptNote: null, ptReviewedAt: null } : {}),
        },
      });
      if (updated.count !== 1) return { kind: "version_conflict", currentVersion: null };
      await tx.workoutPlanRevision.create({
        data: {
          planId: plan.id, userId: plan.userId, operationId: input.operationId, kind: input.kind ?? "ADJUST",
          baseVersion: plan.version, resultVersion: plan.version + 1,
          adjustments: input.adjustments ? String(input.adjustments).slice(0, 500) : null,
          previous: planSnapshot(plan) as unknown as Prisma.InputJsonValue,
        },
      });
      return { kind: "applied", resultVersion: plan.version + 1 };
    }));
    try {
      return await run();
    } catch (err) {
      // Hai lần giao CÙNG operation đua nhau: bên thua chạm chỉ mục UNIQUE operation_id / (plan, version).
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002" && input.operationId) {
        const done = await prisma.workoutPlanRevision.findUnique({ where: { operationId: input.operationId } });
        if (done) return { kind: "already_applied", resultVersion: done.resultVersion };
        return { kind: "version_conflict", currentVersion: null };
      }
      throw err;
    }
  },

  /** Các listing marketplace (SUBMITTED/APPROVED) đang đọc trực tiếp nội dung plan này. */
  countActiveListings(planId: string) {
    return prisma.publishedPlan.count({ where: { sourcePlanId: planId, moderationStatus: { in: ["SUBMITTED", "APPROVED"] } } });
  },

  /** Revision của operation này đã được commit chưa? (sự thật bền vững của "thành công" với một job revision) */
  findRevisionByOperation(operationId: string) {
    return prisma.workoutPlanRevision.findUnique({ where: { operationId } });
  },

  /** Lịch sử revision của một plan mà người gọi sở hữu, mới nhất trước (không trả snapshot nội dung ở đây). */
  async listPlanRevisions(planId: string, userId: string, take = 50) {
    const rows = await prisma.workoutPlanRevision.findMany({
      where: { planId, userId },
      orderBy: { resultVersion: "desc" },
      take,
      select: { id: true, kind: true, baseVersion: true, resultVersion: true, adjustments: true, operationId: true, createdAt: true, previous: true },
    });
    // Review PT áp cho phiên bản BỊ THAY (baseVersion): chỉ là lịch sử, không bao giờ là sự duyệt nội dung mới hơn.
    return rows.map(({ previous, ...r }) => {
      const prev = (previous ?? {}) as { ptUserId?: string | null; ptReviewStatus?: string | null; ptNote?: string | null; ptReviewedAt?: string | null };
      const ptReview = prev.ptReviewStatus || prev.ptNote
        ? { version: r.baseVersion, ptUserId: prev.ptUserId ?? null, status: prev.ptReviewStatus ?? null, note: prev.ptNote ?? null, reviewedAt: prev.ptReviewedAt ?? null }
        : null;
      return { ...r, ptReview };
    });
  },

  /**
   * Hoàn tác revision đã áp mới nhất TẠI CHỖ: plan trở về nội dung trước đó, nhưng version vẫn đi TIẾN (đơn điệu: số version cũ không bao giờ dùng lại), và chính việc hoàn tác được ghi thành một revision REVERT.
   */
  async revertPlanRevisionInPlace(planId: string, userId: string, expectedVersion?: number): Promise<
    | { kind: "ok"; resultVersion: number }
    | { kind: "not_found" }
    | { kind: "no_previous" }
    | { kind: "plan_published" }
    | { kind: "version_conflict"; currentVersion: number }
  > {
    return atomically(prisma, async (tx) => {
      const plan = await tx.workoutPlan.findUnique({ where: { id: planId } });
      if (!plan || plan.userId !== userId) return { kind: "not_found" } as const;
      if (expectedVersion !== undefined && plan.version !== expectedVersion) return { kind: "version_conflict", currentVersion: plan.version } as const;
      const last = await tx.workoutPlanRevision.findUnique({ where: { planId_resultVersion: { planId, resultVersion: plan.version } } });
      // Hoàn tác là hoàn tác một lần CHỈNH. Nếu dòng lịch sử mới nhất là REVERT thì việc hoàn tác đã xảy ra (client thử lại / bấm đúp): làm lại sẽ lặng lẽ đưa nội dung đã chỉnh trở lại (review độc lập R2).
      if (!last || last.kind === "REVERT") return { kind: "no_previous" } as const;
      // Cùng quy tắc với commitPlanRevision: người mua listing SUBMITTED/APPROVED đọc trực tiếp dòng này, nên không bao giờ ghi lại tại chỗ (review R1).
      if (await tx.publishedPlan.count({ where: { sourcePlanId: plan.id, moderationStatus: { in: ["SUBMITTED", "APPROVED"] } } })) return { kind: "plan_published" } as const;
      const prev: any = last.previous;
      const updated = await tx.workoutPlan.updateMany({
        where: { id: planId, version: plan.version, archivedAt: null },
        data: {
          name: prev.name, description: prev.description ?? null, goal: prev.goal, duration: prev.duration, daysPerWeek: prev.daysPerWeek,
          plan: prev.plan as Prisma.InputJsonValue, version: { increment: 1 },
          ...(plan.ptUserId ? { ptReviewStatus: null, ptNote: null, ptReviewedAt: null } : {}),
        },
      });
      if (updated.count !== 1) return { kind: "version_conflict", currentVersion: plan.version } as const;
      await tx.workoutPlanRevision.create({
        data: { planId, userId, operationId: null, kind: "REVERT", baseVersion: plan.version, resultVersion: plan.version + 1, adjustments: null, previous: planSnapshot(plan) as unknown as Prisma.InputJsonValue },
      });
      return { kind: "ok", resultVersion: plan.version + 1 } as const;
    });
  },

  /** Hoàn tác một lần chỉnh: khôi phục plan mà plan (đã chỉnh) đã thay thế và archive plan đã chỉnh. */
  async revertToPreviousVersion(
    planId: string,
    userId: string,
  ): Promise<
    | { kind: "ok"; restoredPlanId: string }
    | { kind: "not_found" }
    | { kind: "no_previous" }
  > {
    return prisma.$transaction(async (db) => {
      const current = await db.workoutPlan.findUnique({ where: { id: planId } });
      if (!current || current.userId !== userId) return { kind: "not_found" } as const;
      const previousId = readRevisionPreviousPlanId(current.plan);
      if (!previousId || previousId === planId) return { kind: "no_previous" } as const; // in-place revisions have their own undo
      const previous = await db.workoutPlan.findUnique({ where: { id: previousId } });
      if (!previous || previous.userId !== userId || previous.status !== PlanStatus.COMPLETED) {
        return { kind: "no_previous" } as const;
      }
      await db.workoutPlan.update({ where: { id: previousId }, data: { archivedAt: null } });
      await db.workoutPlan.update({ where: { id: planId }, data: { archivedAt: new Date() } });
      return { kind: "ok", restoredPlanId: previousId } as const;
    });
  },

  // NutritionPlan

  createNutritionPlan(data: {
    id?: string;
    jobId?: string;
    userId: string;
    name: string;
    goal: string;
    durationWeeks: number;
    mealsPerDay: number;
  }) {
    return prisma.nutritionPlan.create({
      data: { ...data, plan: {}, status: PlanStatus.QUEUED },
    });
  },

  updateNutritionPlanJob(planId: string, jobId: string) {
    return prisma.nutritionPlan.updateMany({
      where: { id: planId },
      data: { jobId },
    });
  },

  updateNutritionPlanStatus(planId: string, status: PlanStatus) {
    return runFenced(prisma, planId, async (db) => {
      const r = await db.nutritionPlan.updateMany({
        where: { id: planId },
        data: { status },
      });
      expectOneRowInWorker(r.count, "nutrition status");
      return r;
    });
  },

  updateNutritionPlanCompletion(planId: string, content: unknown) {
    return runFenced(prisma, planId, (db) =>
      db.nutritionPlan.update({
        where: { id: planId },
        data: {
          status: PlanStatus.COMPLETED,
          plan: content as Parameters<
            (typeof prisma.nutritionPlan)["update"]
          >[0]["data"]["plan"],
        },
      }),
    );
  },

  updateNutritionPlanFailed(planId: string, reason: string) {
    return runFenced(prisma, planId, async (db) => {
      const r = await db.nutritionPlan.updateMany({
        where: { id: planId },
        data: { status: PlanStatus.FAILED, failReason: reason },
      });
      expectOneRowInWorker(r.count, "nutrition failed");
      return r;
    });
  },

  findNutritionPlansByUser(userId: string, status?: PlanStatus, limit = 10) {
    return prisma.nutritionPlan.findMany({
      where: {
        userId,
        ...(status !== undefined ? { status } : {}),
        archivedAt: null,
      },
      orderBy: { createdAt: "desc" },
      take: limit,
    });
  },

  findNutritionPlanById(planId: string) {
    return prisma.nutritionPlan.findUnique({ where: { id: planId } });
  },

  archiveNutritionPlan(planId: string) {
    return prisma.nutritionPlan.update({
      where: { id: planId },
      data: { archivedAt: new Date() },
    });
  },

  findNutritionPlanByJobId(jobId: string) {
    return prisma.nutritionPlan.findFirst({ where: { jobId }, orderBy: { createdAt: "desc" } });
  },
};
