import { describeOperationJob, findActiveRevisionOperation } from "../services/generation-operations";
import { Request, Response, NextFunction } from "express";
import { logger, aiPlanGenerationsTotal } from "@gym-coach/shared";
import { aiQueue } from "../workers/ai.queue";
import { requestService } from "../clients/service-lambda.client";
import { upstreamHttpError } from "../clients/upstream-http-error";
import { conversationService } from "../services/conversation.service";
import {
  conversationRepository,
  prisma,
  PlanStatus,
} from "../repositories/conversation.repository";
import { llmService } from "../services/llm.service";
import { ExplainUnavailableError, EXPLAIN_UNAVAILABLE_MESSAGE_VI, generateAiExplanation, nutritionExplanationRequest, workoutExplanationRequest } from "../services/plan-explanation";
import { extractNutritionConstraints, unsupportedRestrictionMessage, isKnownExclusionKey } from "../services/nutrition-food-constraints";
import { getActiveNutritionGoal } from "../services/enterprise-data/nutrition.reader";
import { parseSubstituteSavedExerciseRequest } from "../services/revision/substitute-saved-exercise";
import { fitnessAgentTools } from "../services/fitness-agent-tools";
import { normalizeAgentText } from "../services/fitness-agent-intent";
import { parseWorkoutAdjustment } from "../services/revision/workout-adjustment-constraints";

export interface ExerciseSwap { fromNames: string[]; toExerciseId?: string; toName?: string }

const tokensOf = (s: string) => normalizeAgentText(s).split(/[^a-z0-9]+/).filter(Boolean).map((t) => t.replace(/s$/, ""));
/** "một bài khác", "bài khác cho ngực": no specific target — the model chooses the replacement. */
const GENERIC_TARGET = /^(?:mot\s+)?(?:bai\s+)?(?:khac|tuong tu|phu hop|de hon|nhe hon)\b|^bai khac\b/;

/**
 * Resolve "đổi X thành Y" theo plan đang chỉnh (X) và catalog thật (Y). Trả "none" khi câu không phải yêu cầu đổi có đích danh; trả lỗi rõ ràng khi X không có trong plan, mơ hồ, hoặc Y không tồn tại: không bao giờ đoán.
 */
export async function resolveExerciseSwap(
  adjustments: string,
  planContent: unknown,
  identity: { userId: string; authorizationHeader?: string },
  search: (identity: { userId: string; authorizationHeader?: string }, name: string) => Promise<{ id: string; exerciseName: string } | null> = (i, n) => fitnessAgentTools.searchExerciseByName(i, n),
): Promise<{ kind: "none" } | { kind: "swap"; swap: ExerciseSwap } | { kind: "error"; message: string }> {
  let parsed = parseSubstituteSavedExerciseRequest(adjustments);
  if (!parsed) {
    // "Tôi không thích bài X, đổi sang Y nhé" — X comes BEFORE the swap verb.
    const m = /\b(?:khong thich|bo|ngan)\s+(?:bai\s+(?:tap\s+)?)?(.+?)[,.;]?\s+(?:doi|thay)\s+(?:sang|thanh|bang)\s+(?:bai\s+(?:tap\s+)?)?(.+)$/.exec(normalizeAgentText(adjustments));
    if (m && m[1].split(" ").length <= 6) parsed = { oldKeyword: m[1].trim(), newKeyword: m[2].trim() };
  }
  if (!parsed) return { kind: "none" };
  const names = [...new Set(((planContent as any)?.weeklySchedule ?? []).flatMap((d: any) => (d?.exercises ?? []).map((e: any) => String(e?.name ?? ""))))].filter(Boolean) as string[];
  const want = tokensOf(parsed.oldKeyword);
  if (!want.length) return { kind: "none" };
  const exact = names.filter((n) => normalizeAgentText(n) === normalizeAgentText(parsed.oldKeyword));
  const partial = names.filter((n) => { const have = new Set(tokensOf(n)); return want.every((t) => have.has(t)); });
  const fromNames = exact.length ? exact : partial;
  if (!fromNames.length) return { kind: "error", message: `Mình không thấy bài "${parsed.oldKeyword}" trong kế hoạch này nên chưa đổi gì. Bạn kiểm tra lại tên bài giúp mình nhé.` };
  if (fromNames.length > 1) return { kind: "error", message: `Có nhiều bài khớp với "${parsed.oldKeyword}": ${fromNames.join(", ")}. Bạn ghi đúng tên đầy đủ của bài muốn đổi giúp mình nhé.` };
  const target = parsed.newKeyword.replace(/\s*(?:nhe|nha|di|giup toi|giup minh|duoc khong)\s*$/, "").trim();
  if (!target || GENERIC_TARGET.test(target)) return { kind: "swap", swap: { fromNames } };
  const found = await search(identity, target).catch(() => null);
  if (!found) return { kind: "error", message: `Mình không tìm thấy bài "${target}" trong thư viện bài tập nên chưa đổi gì. Bạn thử tên khác (tên tiếng Anh của bài) nhé.` };
  return { kind: "swap", swap: { fromNames, toExerciseId: found.id, toName: found.exerciseName } };
}

/**
 * Sửa P1 (2026-11-11, eval adjust): nutrition plan sinh ra không kèm mục tiêu calo tường minh từng dùng 2200 kcal cứng của processor thay vì NutritionGoal của người dùng: ô calo của form web là tuỳ chọn và để trống mặc định, và
 * "Điều chỉnh" không bao giờ gửi mục tiêu, nên người 52 tuổi có mục tiêu 1253 kcal nhận thực đơn "giảm cân" 2200 kcal. NutritionGoal là đơn thuốc có thẩm quyền: khi người gọi không đưa mục tiêu calo thì dùng calo + macro của goal
 * ACTIVE (chỉ đọc). Số người dùng tự gõ được giữ. `fallback` (mục tiêu của chính plan gốc, khi điều chỉnh) chỉ dùng khi không có goal đang hoạt động.
 */
export async function resolveNutritionTargets(
  userId: string,
  authorizationHeader: string | undefined,
  supplied: { dailyCaloriesTarget?: unknown },
  fallback?: { dailyCaloriesTarget?: number; proteinTargetG?: number; carbTargetG?: number; fatTargetG?: number },
): Promise<{ dailyCaloriesTarget?: number; proteinTargetG?: number; carbTargetG?: number; fatTargetG?: number; source: "user" | "nutrition_goal" | "original_plan" | "none" }> {
  if (typeof supplied.dailyCaloriesTarget === "number" && supplied.dailyCaloriesTarget > 0) return { source: "user" };
  const goal = await getActiveNutritionGoal({ userId, authorizationHeader }).catch(() => null);
  if (goal && goal.status === "ok" && goal.value) {
    const g = goal.value;
    return { dailyCaloriesTarget: Math.round(g.calories), proteinTargetG: Math.round(g.protein), carbTargetG: Math.round(g.carbs), fatTargetG: Math.round(g.fat), source: "nutrition_goal" };
  }
  if (fallback?.dailyCaloriesTarget) return { ...fallback, source: "original_plan" };
  return { source: "none" };
}
import {
  ApiError,
  RateLimitedError,
  formatSuccessResponse,
  formatErrorResponse,
} from "../errors/api-error";
import type {
  GeneratePlanRequest,
  ExplainPlanRequest,
  AdjustPlanRequest,
  SavePlanToWorkoutLogRequest,
} from "../schemas/plan.schemas";
import type { PlanContent } from "../schemas/plan.schemas";

const INTERNAL_SERVICE_SECRET =
  process.env.INTERNAL_SERVICE_SECRET ||
  "dev_internal_service_secret_change_in_production";

type ExplainSource = "llm" | "fallback";

type ExplainPlanResponse = {
  planId: string;
  explanation: string;
  source: ExplainSource;
  warnings: string[];
};

async function ensureLlmAvailable(res: Response): Promise<boolean> {
  const health = await llmService.getHealthStatus();
  if (health.llmAvailable) return true;

  res
    .status(503)
    .json(
      formatErrorResponse(
        "LLM_UNAVAILABLE",
        "AI model chưa sẵn sàng. Vui lòng bật Ollama hoặc thử lại sau.",
      ),
    );
  return false;
}

/**
 * `_metadata.aiWarnings` trộn câu thường với các bản ghi nội bộ có cấu trúc (kết quả validate, sửa, ánh xạ tên). Chỉ các câu mới dành cho người dùng: hộp giải thích từng hiện các bản ghi dưới dạng
 * "type: coach_plan_validation | errors: [] | warnings: [...]". Trang tự dịch các cảnh báo validate có cấu trúc (frontend planWarnings.ts).
 */
function extractPlanWarnings(planContent: PlanContent): string[] {
  const metadata = (planContent as PlanContent & { _metadata?: unknown })
    ._metadata;
  if (!metadata || typeof metadata !== "object") return [];
  const warnings = (metadata as Record<string, unknown>).aiWarnings;
  if (!Array.isArray(warnings)) return [];
  return warnings
    .filter((warning): warning is string => typeof warning === "string")
    .map((warning) => warning.trim())
    .filter((warning) => warning.length > 0 && !warning.startsWith("{") && !warning.startsWith("["));
}

/**
 * Header `Idempotency-Key` (tuỳ chọn) -> danh tính thao tác ổn định. Key chỉ đặt tên cho một request logic TRONG không gian tên của chính người gọi đã xác minh (dòng operation là duy nhất theo actor+key); nó không cấp quyền gì
 * và không bao giờ dùng để tính quota. Key sai dạng bị bỏ qua (coi như không có key).
 */
function idempotencyKeyFrom(req: Request, scope: string): string | undefined {
  const raw = req.header("idempotency-key");
  if (!raw || !/^[A-Za-z0-9._:-]{8,128}$/.test(raw)) return undefined;
  return `rest:${scope}:${raw}`;
}


/**
 * "Đổi bài thứ N của buổi <nhóm cơ>" -> đúng bài cần thay, lấy từ chính plan. Null khi câu không phải loại yêu cầu đó. Ngày không rõ, nhiều ngày khớp hoặc thiếu bài thứ N thì trả lỗi kèm câu hỏi, nên không có gì bị đổi bằng cách đoán.
 */
function resolveOrdinalReplacement(
  text: string,
  planContent: unknown,
): null | { kind: "swap"; swap: { fromNames: string[] } } | { kind: "error"; message: string } {
  const parsed = parseWorkoutAdjustment(text);
  if (!parsed.replaceOrdinal) return null;
  const { ordinal, dayHint } = parsed.replaceOrdinal;
  const days: Array<{ goal?: string; exercises?: Array<{ name?: string }> }> = (planContent as any)?.weeklySchedule ?? [];
  const hint = normalizeAgentText(dayHint);
  const matches = days.map((d, i) => ({ d, i })).filter(({ d }) => normalizeAgentText(String(d.goal ?? "")).includes(hint.split(" ")[0]));
  if (matches.length === 0) return { kind: "error", message: `Mình không thấy buổi nào có “${dayHint}” trong kế hoạch này. Bạn nói số buổi (ví dụ “đổi bài thứ 2 của buổi 1”) nhé.` };
  if (matches.length > 1) return { kind: "error", message: `Có ${matches.length} buổi liên quan đến “${dayHint}” (buổi ${matches.map((m) => m.i + 1).join(", ")}). Bạn muốn đổi ở buổi nào?` };
  const name = matches[0].d.exercises?.[ordinal - 1]?.name;
  if (!name) return { kind: "error", message: `Buổi ${matches[0].i + 1} không có bài thứ ${ordinal}.` };
  return { kind: "swap", swap: { fromNames: [String(name)] } };
}

export const planController = {
  async getLlmHealth(
    _req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const health = await llmService.getHealthStatus();
      res
        .status(health.llmAvailable ? 200 : 503)
        .json(formatSuccessResponse(health));
    } catch (err) {
      next(err);
    }
  },

  async generatePlan(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const { userId } = req.context;
    const {
      goal,
      durationWeeks,
      daysPerWeek,
      exercisesPerDay,
      trainingLocation,
      equipmentPreference,
      contractId,
    } = req.body as GeneratePlanRequest & { contractId?: string };

    try {
      if (!(await ensureLlmAvailable(res))) return;

      let ptUserId: string | null = null;
      let clientName: string | null = null;

      // Kiểm contractId qua user-service (fail closed: gửi contractId mà không hợp lệ -> 400)
      if (contractId) {
        const verifyRes = await requestService({
          service: "user",
          method: "GET",
          path: "/internal/contracts/active-pt",
          params: { clientId: userId, contractId },
          headers: { "x-service-secret": INTERNAL_SERVICE_SECRET },
          timeoutMs: 3000,
        });
        ptUserId = verifyRes.data?.ptUserId ?? null;
        if (!ptUserId) {
          res.status(400).json({
            error: "contractId không hợp lệ hoặc không còn ACTIVE",
          });
          return;
        }
      }

      // Lấy clientName từ auth-service (fail-safe: tên rỗng cũng không sao)
      try {
        const authRes = await requestService({
          service: "auth",
          method: "GET",
          path: `/auth/internal/users/${userId}`,
          headers: { "x-service-secret": INTERNAL_SERVICE_SECRET },
          timeoutMs: 3000,
        });
        const u = authRes.data?.user ?? authRes.data;
        clientName =
          [u?.firstName, u?.lastName].filter(Boolean).join(" ") ||
          u?.email ||
          null;
      } catch {
        // fail-safe: clientName giữ null
      }

      const result = await conversationService.queuePlanGeneration({
        userId,
        idempotencyKey: idempotencyKeyFrom(req, "workout"),
        goal,
        durationWeeks,
        daysPerWeek,
        exercisesPerDay,
        trainingLocation: trainingLocation ?? "GYM",
        equipmentPreference: equipmentPreference ?? "MIXED_GYM",
        ptUserId,
        clientName,
      });
      aiPlanGenerationsTotal.inc({ status: "queued" });
      // 202 Accepted: plan đã được xếp hàng, chưa xong.
      res.status(202).json(formatSuccessResponse(result));
    } catch (err) {
      aiPlanGenerationsTotal.inc({ status: "failure" });
      logger.error({ err, userId }, "Error queuing plan generation");
      next(err);
    }
  },

  async generateNutritionPlan(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const { userId } = req.context;

    try {
      if (!(await ensureLlmAvailable(res))) return;

      // NutritionGoal ACTIVE của người dùng chỉ điền mục tiêu khi họ không gõ gì; số họ đã gõ luôn thắng (body đặt sau).
      const { source: targetSource, ...goalTargets } = await resolveNutritionTargets(userId, req.headers.authorization, req.body ?? {});
      logger.info({ userId, targetSource }, "Nutrition plan target resolved");
      const result = await conversationService.queueNutritionPlanGeneration({
        userId,
        ...goalTargets,
        ...req.body,
        idempotencyKey: idempotencyKeyFrom(req, "nutrition"),
      });
      aiPlanGenerationsTotal.inc({ status: "queued" });
      // 202 Accepted: plan đã được xếp hàng, chưa xong.
      res.status(202).json(formatSuccessResponse(result));
    } catch (err) {
      aiPlanGenerationsTotal.inc({ status: "failure" });
      next(err);
    }
  },

  /**
   * GET /plans/current: tối đa 10 plan COMPLETED gần nhất của người dùng, kể cả plan đang chờ PT review. Mỗi plan có `displayStatus` tính sẵn và trường `approvedBy` cho UI client.
   */
  async getCurrentPlans(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const { userId } = req.context;
    const includeArchived =
      String(req.query.includeArchived).toLowerCase() === "true";

    try {
      const rawPlans = includeArchived
        ? await conversationRepository.findPlansByUserIncludingArchived(
            userId,
            undefined,
            10,
          )
        : await conversationRepository.findPlansByUser(userId, undefined, 10);

      const plans = rawPlans.map((p) => ({
        ...p,
        displayStatus: !p.ptUserId
          ? p.status === PlanStatus.FAILED
            ? "failed"
            : "active"
          : p.ptReviewStatus === "PENDING_PT_REVIEW"
            ? "pending_review"
            : p.ptReviewStatus === "PT_APPROVED"
              ? "active"
              : p.ptReviewStatus === "PT_REJECTED"
                ? "rejected"
                : "active",
        approvedBy: !p.ptUserId
          ? "AI Engine"
          : p.ptReviewStatus === "PENDING_PT_REVIEW"
            ? null
            : p.ptReviewStatus === "PT_APPROVED"
              ? (p.ptName ?? "PT")
              : p.ptReviewStatus === "PT_REJECTED"
                ? (p.ptName ?? "PT")
                : "AI Engine",
      }));

      res.json(formatSuccessResponse({ plans }));
    } catch (err) {
      logger.error({ err, userId }, "Error fetching current plans");
      next(err);
    }
  },

  /**
   * GET /plans/nutrition/current: tối đa 10 nutrition plan gần nhất của người dùng.
   */
  async getCurrentNutritionPlans(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const { userId } = req.context;

    try {
      const rawPlans = await conversationRepository.findNutritionPlansByUser(
        userId,
        undefined,
        10,
      );
      res.status(200).json(formatSuccessResponse(rawPlans));
    } catch (err) {
      next(err);
    }
  },

  /**
   * GET /plans/:planId: một plan (mọi trạng thái) thuộc về người dùng đã xác thực.
   */
  async getPlanById(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const { userId } = req.context;
    const { planId } = req.params;

    try {
      const plan = await conversationRepository.findPlanById(planId);
      if (!plan) {
        res
          .status(404)
          .json(
            formatErrorResponse("PLAN_NOT_FOUND", `Plan ${planId} not found`),
          );
        return;
      }
      if (plan.userId !== userId) {
        res
          .status(403)
          .json(
            formatErrorResponse(
              "FORBIDDEN",
              "You do not have access to this plan",
            ),
          );
        return;
      }
      res.json(formatSuccessResponse({ plan }));
    } catch (err) {
      logger.error({ err, planId }, "Error fetching plan by ID");
      next(err);
    }
  },

  /**
   * GET /plans/job/:jobId: hỏi trạng thái job, trả kèm bản ghi plan nếu có. Dùng sau POST /plans/workout/generate để biết khi nào plan sẵn sàng.
   */
  async getJobStatus(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const { userId } = req.context;
    const { jobId } = req.params;

    try {
      // Đường chuẩn: tham chiếu job công khai là id của OPERATION (cả workout VÀ nutrition). Job có trước khi có operation rơi xuống tra cứu Plan.jobId / BullMQ cũ bên dưới, hành vi không đổi (chỉ workout plan).
      const canonical = await describeOperationJob(userId, jobId);
      if (canonical.kind === "FORBIDDEN") {
        res.status(403).json(formatErrorResponse("FORBIDDEN", "You do not have access to this job"));
        return;
      }
      if (canonical.kind === "OK") {
        res.json(formatSuccessResponse(canonical.body));
        return;
      }

      // Kiểm DB trước: bản ghi plan được tạo trước khi job được xếp hàng.
      const dbPlan = await conversationRepository.findPlanByJobId(jobId);
      if (dbPlan && dbPlan.userId !== userId) {
        res
          .status(403)
          .json(
            formatErrorResponse(
              "FORBIDDEN",
              "You do not have access to this job",
            ),
          );
        return;
      }

      // Bổ sung trạng thái BullMQ trực tiếp khi có.
      //
      // LỖI (tìm thấy trên AWS DEV, 2026-09-30, đúng nguyên nhân khiến trạng thái plan đang xếp hàng của frontend dường như kẹt mãi ở "Đang tạo kế hoạch AI..."): lời gọi này từng vô điều kiện, nhưng `aiQueue`
      // (workers/ai.queue.ts) mở kết nối ioredis thật tới REDIS_HOST (mặc định "localhost") ở lần truy cập thuộc tính đầu tiên. Trên triển khai AWS (QUEUE_PROVIDER=sqs) Lambda này không có Redis nào để tới, nên MỌI lời gọi
      // endpoint này (đúng cái frontend poll liên tục khi plan đang sinh) treo/timeout thay vì trả trạng thái thật của plan, vốn DB (dbPlan.status/failReason, do worker-lambda.ts/ai.worker.ts ghi bất kể backend hàng đợi)
      // đã có đúng. Cùng loại lỗi với BUG-A1 (/admin/ai/overview, /admin/ai/queue), cùng cách sửa: khi QUEUE_PROVIDER=sqs không bao giờ đụng BullMQ/Redis, chỉ DB là có thẩm quyền.
      let bullJob: Awaited<ReturnType<typeof aiQueue.getJob>> | null = null;
      let bullState: string | null = null;
      if (process.env.QUEUE_PROVIDER !== "sqs") {
        bullJob = await aiQueue.getJob(jobId);
        if (bullJob) {
          bullState = await bullJob.getState();
        }
      }

      if (!dbPlan && !bullJob) {
        res
          .status(404)
          .json(formatErrorResponse("NOT_FOUND", `Job ${jobId} not found`));
        return;
      }

      let status = dbPlan?.status ?? bullState ?? "UNKNOWN";
      let failReason = dbPlan?.failReason ?? null;

      if (
        dbPlan &&
        bullState === "failed" &&
        (dbPlan.status === PlanStatus.QUEUED ||
          dbPlan.status === PlanStatus.PROCESSING)
      ) {
        status = PlanStatus.FAILED;
        failReason =
          bullJob?.failedReason ||
          dbPlan.failReason ||
          "AI plan generation job failed before completion";
        await conversationRepository.updatePlanFailed(dbPlan.id, failReason);
      }

      res.json(
        formatSuccessResponse({
          jobId,
          planId: dbPlan?.id ?? null,
          status,
          plan: dbPlan?.status === PlanStatus.COMPLETED ? dbPlan.plan : null,
          failReason,
          createdAt: dbPlan?.createdAt ?? null,
          updatedAt: dbPlan?.updatedAt ?? null,
        }),
      );
    } catch (err) {
      logger.error({ err, jobId }, "Error fetching job status");
      next(err);
    }
  },

  /**
   * POST /plans/explain: sinh lời giải thích tự nhiên cho một plan COMPLETED.
   */
  async explainPlan(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const { userId } = req.context;
    const { planId } = req.body as ExplainPlanRequest;
    // Nhận gợi ý ngôn ngữ tuỳ chọn từ query: ?lang=vi | en
    const lang = (req.query["lang"] as string) === "en" ? "en" : "vi";

    try {
      const plan = await conversationRepository.findPlanById(planId);
      if (!plan) {
        res
          .status(404)
          .json(
            formatErrorResponse("PLAN_NOT_FOUND", `Plan ${planId} not found`),
          );
        return;
      }
      if (plan.userId !== userId) {
        res
          .status(403)
          .json(
            formatErrorResponse(
              "FORBIDDEN",
              "You do not have access to this plan",
            ),
          );
        return;
      }
      if (plan.status !== PlanStatus.COMPLETED) {
        res
          .status(409)
          .json(
            formatErrorResponse(
              "PLAN_NOT_COMPLETED",
              `Plan is ${plan.status} — only COMPLETED plans can be explained`,
            ),
          );
        return;
      }
      if ((plan as any).archivedAt) {
        res
          .status(409)
          .json(
            formatErrorResponse(
              "VALIDATION_ERROR",
              "Kế hoạch này đã được ẩn và không thể giải thích",
            ),
          );
        return;
      }

      const planContent = plan.plan as unknown as PlanContent;
      const warnings = extractPlanWarnings(planContent);

      if (!(await ensureLlmAvailable(res))) return;

      try {
        const explanation = await generateAiExplanation(
          (p, o) => llmService.callLLM(p, o),
          workoutExplanationRequest(planContent as any, lang),
        );
        res.json(formatSuccessResponse<ExplainPlanResponse>({ planId, explanation, source: "llm", warnings }));
        return;
      } catch (err) {
        // Lời giải thích phải do AI viết cho đúng plan NÀY. Không dùng văn bản soạn sẵn: nói rõ và để người dùng thử lại.
        const reason = err instanceof ExplainUnavailableError ? err.reason : "LLM_ERROR";
        logger.warn({ err, planId, userId, reason }, "Explain plan: AI did not produce an explanation");
        res.status(503).json(formatErrorResponse("LLM_GENERATION_FAILED", EXPLAIN_UNAVAILABLE_MESSAGE_VI));
        return;
      }
    } catch (err) {
      if (err instanceof ApiError) {
        res.status(err.statusCode).json(err.toJSON());
        return;
      }
      logger.error({ err, planId }, "Error explaining plan");
      next(err);
    }
  },

  /**
   * GET /plans/pt/pending-review: mọi plan COMPLETED được giao cho PT này đang chờ review. Cần role=PT (ép ở route bằng requireRole).
   */
  async getPTPendingReviews(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const { userId: ptUserId } = req.context;

    try {
      const plans = await prisma.workoutPlan.findMany({
        where: {
          ptUserId,
          status: PlanStatus.COMPLETED,
          ptReviewStatus: "PENDING_PT_REVIEW",
        },
        orderBy: { updatedAt: "desc" },
      });
      res.json(formatSuccessResponse({ plans }));
    } catch (err) {
      logger.error({ err, ptUserId }, "Error fetching PT pending reviews");
      next(err);
    }
  },

  /**
   * POST /plans/:planId/pt-review: PT duyệt hoặc từ chối một plan. Action: 'APPROVE' | 'REJECT'. Ghi chú tối đa 1000 ký tự. Cần role=PT và quyền sở hữu plan.
   */
  async submitPTReview(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const { userId: ptUserId } = req.context;
    const { planId } = req.params;
    const { action, note } = req.body;

    try {
      if (!["APPROVE", "REJECT"].includes(action)) {
        res
          .status(400)
          .json({ error: "action phải là APPROVE hoặc REJECT" });
        return;
      }

      const trimmedNote = note ? String(note).trim() : null;
      if (trimmedNote && trimmedNote.length > 1000) {
        res.status(400).json({ error: "note tối đa 1000 ký tự" });
        return;
      }

      const plan = await prisma.workoutPlan.findUnique({
        where: { id: planId },
      });

      if (!plan || plan.ptUserId !== ptUserId) {
        res.status(403).json({ error: "Không có quyền review plan này" });
        return;
      }
      if (plan.status !== PlanStatus.COMPLETED) {
        res.status(409).json({ error: "Plan chưa hoàn thành generate" });
        return;
      }
      if (plan.ptReviewStatus !== "PENDING_PT_REVIEW") {
        res.status(409).json({ error: "Plan này đã được review rồi" });
        return;
      }

      // Lấy tên PT từ auth-service (fail-safe)
      let ptName: string | null = null;
      try {
        const authRes = await requestService({
          service: "auth",
          method: "GET",
          path: `/auth/internal/users/${ptUserId}`,
          headers: { "x-service-secret": INTERNAL_SERVICE_SECRET },
          timeoutMs: 3000,
        });
        const u = authRes.data?.user ?? authRes.data;
        ptName = [u?.firstName, u?.lastName].filter(Boolean).join(" ") || null;
      } catch {
        // fail-safe: ptName giữ null
      }

      const newStatus = action === "APPROVE" ? "PT_APPROVED" : "PT_REJECTED";
      const updated = await prisma.workoutPlan.update({
        where: { id: planId },
        data: {
          ptReviewStatus: newStatus as any,
          ptNote: trimmedNote || null,
          ptName,
          ptReviewedAt: new Date(),
        },
      });
      res.json(formatSuccessResponse({ plan: updated }));
    } catch (err) {
      logger.error({ err, planId, ptUserId }, "Error submitting PT review");
      next(err);
    }
  },

  /**
   * POST /plans/adjust: xếp hàng một phiên bản mới của plan theo các chỉnh sửa đã cho. Trả ngay planId và jobId mới để poll.
   */
  async adjustPlan(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const { userId } = req.context;
    const { planId, adjustments, daysPerWeek, exercisesPerDay, expectedVersion } =
      req.body as AdjustPlanRequest;

    try {
      const plan = await conversationRepository.findPlanById(planId);
      if (!plan) {
        res
          .status(404)
          .json(
            formatErrorResponse("PLAN_NOT_FOUND", `Plan ${planId} not found`),
          );
        return;
      }
      if (plan.userId !== userId) {
        res
          .status(403)
          .json(
            formatErrorResponse(
              "FORBIDDEN",
              "You do not have access to this plan",
            ),
          );
        return;
      }
      // Một lần THỬ LẠI của request mà server đã nhận được trả lời từ operation của nó TRƯỚC, trước các kiểm tra bên dưới, vốn đều nhìn plan HIỆN TẠI (đã bị request đầu thay đổi) hoặc sức khoẻ của LLM: một yêu cầu đổi mà "X" đã
      // biến mất, một cú giật của LLM hay một version đã chuyển không được biến một request đã thành công thành lỗi.
      const idempotencyKey = idempotencyKeyFrom(req, `adjust:${planId}`);
      const replay = await conversationService.findAdjustmentReplay({
        userId, planId, currentVersion: plan.version, idempotencyKey, adjustments, expectedVersion, daysPerWeek, exercisesPerDay,
      });
      if (replay) {
        res.status(202).json(formatSuccessResponse(replay));
        return;
      }
      if (plan.status === PlanStatus.PROCESSING) {
        res
          .status(409)
          .json(
            formatErrorResponse(
              "VALIDATION_ERROR",
              "Không thể điều chỉnh kế hoạch đang xử lý",
            ),
          );
        return;
      }
      if ((plan as any).archivedAt) {
        res
          .status(409)
          .json(
            formatErrorResponse(
              "VALIDATION_ERROR",
              "Kế hoạch này đã được ẩn và không thể điều chỉnh",
            ),
          );
        return;
      }

      if (!(await ensureLlmAvailable(res))) return;

      // "Đổi bài X thành Y" / "Thay X bằng Y": X must be one exercise of THIS plan and Y a real catalog exercise.
      const swapResolution = await resolveExerciseSwap(adjustments, plan.plan, { userId, authorizationHeader: req.headers.authorization });
      if (swapResolution.kind === "error") {
        res.status(422).json(formatErrorResponse("VALIDATION_ERROR", swapResolution.message));
        return;
      }
      // "Đổi bài thứ 2 của buổi ngực": resolved against THIS plan; several matching days or a missing slot is a question back, never a guess.
      const ordinal = swapResolution.kind === "none" ? resolveOrdinalReplacement(adjustments, plan.plan) : null;
      if (ordinal && ordinal.kind === "error") {
        res.status(422).json(formatErrorResponse("NEEDS_CLARIFICATION", ordinal.message));
        return;
      }

      const result = await conversationService.queuePlanAdjustment({
        originalPlanId: planId,
        userId,
        idempotencyKey,
        adjustments,
        daysPerWeek,
        exercisesPerDay,
        swap: swapResolution.kind === "swap" ? swapResolution.swap : ordinal?.kind === "swap" ? ordinal.swap : undefined,
        expectedVersion,
      });
      aiPlanGenerationsTotal.inc({ status: "queued" });
      res.status(202).json(formatSuccessResponse(result));
    } catch (err) {
      aiPlanGenerationsTotal.inc({ status: "failure" });
      if (err instanceof ApiError) {
        if (err instanceof RateLimitedError) res.setHeader("Retry-After", String(err.retryAfterSeconds));
        res.status(err.statusCode).json(err.toJSON());
        return;
      }
      logger.error({ err, planId, userId }, "Error adjusting plan");
      next(err);
    }
  },

  /**
   * POST /plans/:planId/revert: hoàn tác một lần chỉnh: plan đã chỉnh bị lưu trữ và plan mà nó thay thế được khôi phục (kiểm quyền sở hữu cả hai).
   */
  async revertPlanAdjustment(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const { userId } = req.context;
    const { planId } = req.params;
    try {
      const plan = await conversationRepository.findPlanById(planId);
      if (!plan || plan.userId !== userId) {
        res.status(404).json(formatErrorResponse("PLAN_NOT_FOUND", `Plan ${planId} not found`));
        return;
      }
      if (plan.status === PlanStatus.PROCESSING || plan.status === PlanStatus.QUEUED) {
        res.status(409).json(formatErrorResponse("VALIDATION_ERROR", "Không thể quay lại khi kế hoạch đang được xử lý"));
        return;
      }
      // Một lần chỉnh vẫn đang chạy cho plan này sẽ commit lên đúng version mà lần hoàn tác này sắp dời đi (nó chỉ có thể thất bại, sau một lần gọi model tính phí).
      if (await findActiveRevisionOperation(planId)) {
        res.status(409).json(formatErrorResponse("REVISION_IN_PROGRESS", "Kế hoạch này đang được AI điều chỉnh. Hãy đợi bản điều chỉnh hoàn tất rồi quay lại."));
        return;
      }
      // Các lần revision nay diễn ra tại chỗ: hoàn tác khôi phục NỘI DUNG trước vào cùng plan này (version vẫn tăng tiến).
      const inPlace = await conversationRepository.revertPlanRevisionInPlace(planId, userId);
      if (inPlace.kind === "plan_published") {
        res.status(409).json(formatErrorResponse("VALIDATION_ERROR", "Kế hoạch này đang được đăng trên chợ nên không thể quay lại phiên bản trước tại chỗ."));
        return;
      }
      if (inPlace.kind === "ok") {
        logger.info({ planId, resultVersion: inPlace.resultVersion, userId }, "Plan revision reverted in place");
        res.json(formatSuccessResponse({ planId, revertedFrom: planId, version: inPlace.resultVersion }));
        return;
      }
      if (inPlace.kind === "version_conflict") {
        res.status(409).json(formatErrorResponse("VERSION_CONFLICT", "Kế hoạch vừa được cập nhật, hãy tải lại."));
        return;
      }
      // Plan được chỉnh trước khi có revision tại chỗ (mô hình thay-bằng-dòng-mới) giữ cách hoàn tác cũ.
      const result = await conversationRepository.revertToPreviousVersion(planId, userId);
      if (result.kind === "not_found") {
        res.status(404).json(formatErrorResponse("PLAN_NOT_FOUND", `Plan ${planId} not found`));
        return;
      }
      if (result.kind === "no_previous") {
        res.status(409).json(formatErrorResponse("VALIDATION_ERROR", "Kế hoạch này không có phiên bản trước để quay lại"));
        return;
      }
      logger.info({ planId, restoredPlanId: result.restoredPlanId, userId }, "Plan adjustment reverted");
      res.json(formatSuccessResponse({ planId: result.restoredPlanId, revertedFrom: planId }));
    } catch (err) {
      logger.error({ err, planId, userId }, "Error reverting plan adjustment");
      next(err);
    }
  },

  /**
   * DELETE /plans/:planId: lưu trữ mềm một plan, không xoá lịch sử tập.
   */
  async archivePlan(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const { userId } = req.context;
    const { planId } = req.params;

    try {
      const plan = await conversationRepository.findPlanById(planId);
      if (!plan) {
        res
          .status(404)
          .json(
            formatErrorResponse("PLAN_NOT_FOUND", `Plan ${planId} not found`),
          );
        return;
      }
      if (plan.userId !== userId) {
        res
          .status(403)
          .json(
            formatErrorResponse(
              "FORBIDDEN",
              "You do not have access to this plan",
            ),
          );
        return;
      }
      if (plan.status === PlanStatus.PROCESSING) {
        res
          .status(409)
          .json(
            formatErrorResponse(
              "VALIDATION_ERROR",
              "Không thể xoá kế hoạch đang xử lý",
            ),
          );
        return;
      }
      if ((plan as any).archivedAt) {
        res.json(
          formatSuccessResponse({
            planId,
            archived: true,
            archivedAt: (plan as any).archivedAt,
          }),
        );
        return;
      }

      const archivedPlan = await conversationRepository.archivePlan(planId);
      res.json(
        formatSuccessResponse({
          planId,
          archived: true,
          archivedAt: (archivedPlan as any).archivedAt,
        }),
      );
    } catch (err) {
      logger.error({ err, planId, userId }, "Error archiving plan");
      next(err);
    }
  },

  /**
   * POST /plans/:planId/save-to-workout-log: lưu một plan AI đã hoàn tất vào lịch tập của người dùng đã xác thực.
   */
  async savePlanToWorkoutLog(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const { userId } = req.context;
    const { planId } = req.params;
    const { startDate, repeatWeeks, selectedWeekdays, replaceExisting } =
      req.body as SavePlanToWorkoutLogRequest;

    try {
      const plan = await conversationRepository.findPlanById(planId);
      if (!plan) {
        res
          .status(404)
          .json(
            formatErrorResponse("PLAN_NOT_FOUND", `Plan ${planId} not found`),
          );
        return;
      }

      if (plan.userId !== userId) {
        res
          .status(403)
          .json(
            formatErrorResponse(
              "FORBIDDEN",
              "You do not have access to this plan",
            ),
          );
        return;
      }

      if (plan.status !== PlanStatus.COMPLETED) {
        res
          .status(409)
          .json(
            formatErrorResponse(
              "PLAN_NOT_COMPLETED",
              `Plan is ${plan.status} — only COMPLETED plans can be saved`,
            ),
          );
        return;
      }

      if ((plan as any).archivedAt) {
        res
          .status(409)
          .json(
            formatErrorResponse(
              "VALIDATION_ERROR",
              "Kế hoạch này đã được ẩn và không thể lưu vào lịch tập",
            ),
          );
        return;
      }

      const planContent = plan.plan as unknown as PlanContent;
      if (
        !Array.isArray(planContent.weeklySchedule) ||
        planContent.weeklySchedule.length === 0
      ) {
        res
          .status(422)
          .json(
            formatErrorResponse(
              "VALIDATION_ERROR",
              "Plan weeklySchedule is empty or invalid",
            ),
          );
        return;
      }
      const internalSecret = process.env.INTERNAL_SERVICE_SECRET;

      const response = await requestService({
        service: "fitness",
        method: "POST",
        path: "/workouts/from-ai-plan",
        body: {
          sourcePlanId: plan.id,
          sourcePlanVersion: plan.version,
          sourcePlanName: plan.name,
          goal: plan.goal,
          durationWeeks: plan.duration,
          daysPerWeek: plan.daysPerWeek,
          startDate,
          repeatWeeks: repeatWeeks ?? plan.duration,
          selectedWeekdays,
          weeklySchedule: planContent.weeklySchedule,
          replaceExisting: replaceExisting !== false, // default true
        },
        timeoutMs: 20000,
        headers: {
          "x-user-id": userId,
          // Role lấy từ req.context (JWT đã xác minh, hoặc caller đã chứng minh INTERNAL_SERVICE_SECRET), không bao giờ thẳng từ header x-user-role của client: nếu không sẽ chuyển tiếp một khẳng định chưa xác minh xuống service sau.
          // Xem mô hình tin cậy trong auth.middleware.ts.
          "x-user-role": req.context.role,
          ...(internalSecret ? { "x-internal-token": internalSecret } : {}),
        },
      });

      const fitnessPayload = response.data?.success
        ? (response.data.data ?? response.data)
        : response.data;

      res
        .status(
          response.status >= 400
            ? response.status
            : fitnessPayload.alreadyExists
              ? 200
              : 201,
        )
        .json(
          formatSuccessResponse({
            sourcePlanId: plan.id,
            createdProgramId: fitnessPayload.createdProgramId,
            createdScheduleCount: fitnessPayload.createdScheduleCount ?? 0,
            // Số buổi đã hứa vs đã tạo + khoảng ngày thật: để client hiện đúng con số thay vì tự suy ra (QA 2026-12-22).
            requestedScheduleCount: fitnessPayload.requestedScheduleCount ?? fitnessPayload.createdScheduleCount ?? 0,
            firstSessionDate: fitnessPayload.firstSessionDate ?? null,
            lastSessionDate: fitnessPayload.lastSessionDate ?? null,
            cancelledScheduleCount: fitnessPayload.cancelledScheduleCount,
            skippedDuplicateCount: fitnessPayload.skippedDuplicateCount ?? 0,
            alreadyExists: Boolean(fitnessPayload.alreadyExists),
            // Hiển thị cho client khi revision tại chỗ: việc lưu plan (đã sửa) này có làm đổi chương trình đang tập không?
            ...(fitnessPayload.contentSynced !== undefined ? { contentSynced: Boolean(fitnessPayload.contentSynced), previousAiPlanVersion: fitnessPayload.previousAiPlanVersion ?? null, programVersion: fitnessPayload.programVersion ?? null } : {}),
            ...(fitnessPayload.daysChange ? { daysChange: fitnessPayload.daysChange } : {}),
            selectedWeekdays: fitnessPayload.selectedWeekdays,
            schedulePreview: fitnessPayload.schedulePreview,
            message:
              fitnessPayload.message || "AI plan imported to workout schedule",
          }),
        );
    } catch (err) {
      const upstream = upstreamHttpError(err);
      if (upstream) {
        const { status, data } = upstream;
        // Xung đột cần CLIENT quyết định (ví dụ bỏ các ngày còn buổi tập tương lai) giữ nguyên mã đọc được bằng máy + chi tiết.
        if (typeof data?.code === "string" && data?.error) {
          res.status(status).json({ success: false, error: { code: data.code, message: String(data.error), ...(data.details ? { details: data.details } : {}) } });
          return;
        }
        res
          .status(status)
          .json(
            data?.success === false && data?.error
              ? data
              : formatErrorResponse(
                  "INTERNAL_ERROR",
                  data?.error || data?.message || "Failed to save AI plan",
                ),
          );
        return;
      }

      if (err instanceof ApiError) {
        res.status(err.statusCode).json(err.toJSON());
        return;
      }

      logger.error({ err, planId, userId }, "Error saving plan to workout log");
      next(err);
    }
  },

  /**
   * POST /plans/nutrition/:planId/explain: sinh lời giải thích tự nhiên cho một nutrition plan đã hoàn tất.
   */
  async explainNutritionPlan(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const { userId } = req.context;
    const { planId } = req.params;

    try {
      const plan = await conversationRepository.findNutritionPlanById(planId);
      if (!plan) {
        res
          .status(404)
          .json(
            formatErrorResponse("PLAN_NOT_FOUND", `Plan ${planId} not found`),
          );
        return;
      }
      if (plan.userId !== userId) {
        res
          .status(403)
          .json(
            formatErrorResponse(
              "FORBIDDEN",
              "You do not have access to this plan",
            ),
          );
        return;
      }
      if (plan.status !== PlanStatus.COMPLETED) {
        res
          .status(409)
          .json(
            formatErrorResponse(
              "PLAN_NOT_COMPLETED",
              `Plan is ${plan.status} — only COMPLETED plans can be explained`,
            ),
          );
        return;
      }
      if ((plan as any).archivedAt) {
        res
          .status(409)
          .json(
            formatErrorResponse(
              "VALIDATION_ERROR",
              "Kế hoạch này đã được ẩn và không thể giải thích",
            ),
          );
        return;
      }

      const planContent = plan.plan as any;

      try {
        const health = await llmService.getHealthStatus();
        if (!health.llmAvailable) throw new ExplainUnavailableError("LLM_ERROR");
        const explanation = await generateAiExplanation(
          (p, o) => llmService.callLLM(p, o),
          nutritionExplanationRequest({
            goal: plan.goal, durationWeeks: plan.durationWeeks, mealsPerDay: plan.mealsPerDay,
            dailyCaloriesTarget: planContent.dailyCaloriesTarget, proteinTargetGrams: planContent.proteinTargetGrams,
            carbTargetGrams: planContent.carbTargetGrams, fatTargetGrams: planContent.fatTargetGrams,
            days: planContent.nutritionDays ?? planContent.weeklySchedule ?? [],
          }),
        );
        res.json(formatSuccessResponse({ planId, explanation, source: "llm" as const }));
        return;
      } catch (err) {
        // Chỉ AI: không bao giờ một đoạn soạn sẵn mạo danh lời giải thích (xem services/plan-explanation.ts).
        const reason = err instanceof ExplainUnavailableError ? err.reason : "LLM_ERROR";
        logger.warn({ err, planId, userId, reason }, "Explain nutrition plan: AI did not produce an explanation");
        res.status(503).json(formatErrorResponse("LLM_GENERATION_FAILED", EXPLAIN_UNAVAILABLE_MESSAGE_VI));
        return;
      }
    } catch (err) {
      logger.error({ err, planId, userId }, "Error explaining nutrition plan");
      next(err);
    }
  },

  /**
   * POST /plans/nutrition/:planId/adjust: xếp hàng một phiên bản đã chỉnh của nutrition plan.
   */
  async adjustNutritionPlan(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const { userId } = req.context;
    const { planId } = req.params;
    const { adjustments, mealsPerDay } = req.body as {
      adjustments: string;
      mealsPerDay?: number;
    };

    if (!adjustments || adjustments.trim().length < 5) {
      res
        .status(400)
        .json(
          formatErrorResponse(
            "VALIDATION_ERROR",
            "adjustments phải có ít nhất 5 ký tự",
          ),
        );
      return;
    }

    try {
      const plan = await conversationRepository.findNutritionPlanById(planId);
      if (!plan) {
        res
          .status(404)
          .json(
            formatErrorResponse("PLAN_NOT_FOUND", `Plan ${planId} not found`),
          );
        return;
      }
      if (plan.userId !== userId) {
        res
          .status(403)
          .json(
            formatErrorResponse(
              "FORBIDDEN",
              "You do not have access to this plan",
            ),
          );
        return;
      }
      if (plan.status !== PlanStatus.COMPLETED) {
        res
          .status(409)
          .json(
            formatErrorResponse(
              "VALIDATION_ERROR",
              "Chỉ có thể điều chỉnh kế hoạch đã hoàn thành",
            ),
          );
        return;
      }
      if ((plan as any).archivedAt) {
        res
          .status(409)
          .json(
            formatErrorResponse(
              "VALIDATION_ERROR",
              "Kế hoạch này đã được ẩn và không thể điều chỉnh",
            ),
          );
        return;
      }

      // Loại trừ thực phẩm trong chữ chỉnh sửa ("tôi dị ứng với bò") phải được ÉP, không chỉ chuyển tiếp như ghi chú prompt mà model có thể bỏ qua (người dùng test 2026-11-08: plan đã chỉnh vẫn có thịt bò). Các loại trừ của
      // plan trước được mang sang; một hạn chế không ép được thì bị từ chối trung thực thay vì giả vờ (cùng chính sách với workflow chat).
      const constraints = extractNutritionConstraints(adjustments);
      if (constraints.unsupported.length > 0) {
        res.status(422).json(formatErrorResponse("VALIDATION_ERROR", unsupportedRestrictionMessage(constraints.unsupported)));
        return;
      }
      const priorKeys = Array.isArray((plan.plan as any)?.excludedFoodKeys) ? ((plan.plan as any).excludedFoodKeys as string[]) : [];
      const excludedFoodKeys = [...new Set([...priorKeys, ...constraints.exclusions.map((e) => e.key)])].filter(isKnownExclusionKey).slice(0, 20);

      if (!(await ensureLlmAvailable(res))) return;

      // Chỉnh sửa giữ plan theo NutritionGoal HIỆN TẠI của người dùng; mục tiêu của chính plan gốc chỉ là dự phòng.
      const prior = (plan.plan ?? {}) as any;
      const { source: targetSource, ...goalTargets } = await resolveNutritionTargets(userId, req.headers.authorization, {}, {
        dailyCaloriesTarget: Number(prior.dailyCaloriesTarget) || undefined,
        proteinTargetG: Number(prior.proteinTargetGrams) || undefined,
        carbTargetG: Number(prior.carbTargetGrams) || undefined,
        fatTargetG: Number(prior.fatTargetGrams) || undefined,
      });
      logger.info({ userId, planId, targetSource }, "Nutrition adjustment target resolved");

      // A meal count typed in the request ("chia thành 4 bữa", "5 bữa nhỏ") wins: the web adjust panel always sends the generate
      // form's mealsPerDay (default 3) even when the user never touched it, so the field alone cannot express the change (eval N06).
      const typedMeals = /(?:^|\D)([1-6])\s*b(?:ữ|ư|u)a\b/i.exec(adjustments);
      const result = await conversationService.queueNutritionPlanGeneration({
        userId,
        ...goalTargets,
        goal: plan.goal || "General Health",
        durationWeeks: 1,
        mealsPerDay: (typedMeals ? Number(typedMeals[1]) : undefined) || mealsPerDay || plan.mealsPerDay || 3,
        notes: `Điều chỉnh từ kế hoạch trước: ${adjustments}`,
        excludedFoodKeys,
        idempotencyKey: idempotencyKeyFrom(req, `nutrition-adjust:${planId}`),
      });

      aiPlanGenerationsTotal.inc({ status: "queued" });
      res.status(202).json(formatSuccessResponse(result));
    } catch (err) {
      logger.error({ err, planId, userId }, "Error adjusting nutrition plan");
      next(err);
    }
  },

  /**
   * DELETE /plans/nutrition/:planId: lưu trữ mềm một nutrition plan.
   */
  async archiveNutritionPlan(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const { userId } = req.context;
    const { planId } = req.params;

    try {
      const plan = await conversationRepository.findNutritionPlanById(planId);
      if (!plan) {
        res
          .status(404)
          .json(
            formatErrorResponse("PLAN_NOT_FOUND", `Plan ${planId} not found`),
          );
        return;
      }
      if (plan.userId !== userId) {
        res
          .status(403)
          .json(
            formatErrorResponse(
              "FORBIDDEN",
              "You do not have access to this plan",
            ),
          );
        return;
      }
      if (plan.status === PlanStatus.PROCESSING) {
        res
          .status(409)
          .json(
            formatErrorResponse(
              "VALIDATION_ERROR",
              "Không thể ẩn kế hoạch đang xử lý",
            ),
          );
        return;
      }
      if ((plan as any).archivedAt) {
        res.json(
          formatSuccessResponse({
            planId,
            archived: true,
            archivedAt: (plan as any).archivedAt,
          }),
        );
        return;
      }

      const archived =
        await conversationRepository.archiveNutritionPlan(planId);
      res.json(
        formatSuccessResponse({
          planId,
          archived: true,
          archivedAt: (archived as any).archivedAt,
        }),
      );
    } catch (err) {
      logger.error({ err, planId, userId }, "Error archiving nutrition plan");
      next(err);
    }
  },

  /**
   * POST /plans/:planId/save-to-nutrition: lưu một plan AI đã hoàn tất vào lịch dinh dưỡng của người dùng đã xác thực.
   */
  async saveNutritionPlan(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const { userId } = req.context;
    const { planId } = req.params;
    const { startDate, endDate, repeatEnabled, forceArchive } = req.body;

    try {
      const plan = await conversationRepository.findNutritionPlanById(planId);
      if (!plan) {
        res
          .status(404)
          .json(
            formatErrorResponse("PLAN_NOT_FOUND", `Plan ${planId} not found`),
          );
        return;
      }

      if (plan.userId !== userId) {
        res
          .status(403)
          .json(
            formatErrorResponse(
              "FORBIDDEN",
              "You do not have access to this plan",
            ),
          );
        return;
      }

      if (plan.status !== PlanStatus.COMPLETED) {
        res
          .status(409)
          .json(
            formatErrorResponse(
              "PLAN_NOT_COMPLETED",
              `Plan is ${plan.status} — only COMPLETED plans can be saved`,
            ),
          );
        return;
      }

      if ((plan as any).archivedAt) {
        res
          .status(409)
          .json(
            formatErrorResponse(
              "VALIDATION_ERROR",
              "Kế hoạch này đã được ẩn và không thể lưu vào lịch dinh dưỡng",
            ),
          );
        return;
      }

      const planContent = plan.plan as unknown as any;
      if (
        !Array.isArray(planContent.weeklySchedule) ||
        planContent.weeklySchedule.length === 0
      ) {
        res
          .status(422)
          .json(
            formatErrorResponse(
              "VALIDATION_ERROR",
              "Plan weeklySchedule is empty or invalid",
            ),
          );
        return;
      }
      if (
        plan.durationWeeks !== 1 ||
        planContent.durationWeeks !== 1 ||
        planContent.weeklySchedule.length !== 7
      ) {
        res
          .status(400)
          .json(
            formatErrorResponse(
              "VALIDATION_ERROR",
              "Kế hoạch dinh dưỡng AI hiện chỉ hỗ trợ tối đa 1 tuần.",
            ),
          );
        return;
      }

      const internalSecret = process.env.INTERNAL_SERVICE_SECRET;

      const response = await requestService({
        service: "fitness",
        method: "POST",
        path: "/nutrition/from-ai-plan",
        body: {
          sourcePlanId: plan.id,
          sourcePlanName: plan.name,
          goal: plan.goal,
          durationWeeks: plan.durationWeeks,
          mealsPerDay: plan.mealsPerDay,
          startDate,
          endDate,
          repeatEnabled: repeatEnabled ?? false,
          forceArchive,
          weeklySchedule: planContent.weeklySchedule,
          dailyCaloriesTarget: planContent.dailyCaloriesTarget,
          proteinTargetGrams: planContent.proteinTargetGrams,
          carbTargetGrams: planContent.carbTargetGrams,
          fatTargetGrams: planContent.fatTargetGrams,
        },
        timeoutMs: 20000,
        headers: {
          "x-user-id": userId,
          // Role đã xác minh, không phải header thô của client: xem ghi chú giống hệt ở savePlanToWorkoutLog phía trên.
          "x-user-role": req.context.role,
          ...(internalSecret ? { "x-internal-token": internalSecret } : {}),
        },
      });

      const fitnessPayload = response.data?.success
        ? (response.data.data ?? response.data)
        : response.data;

      res
        .status(
          response.status >= 400
            ? response.status
            : fitnessPayload.alreadyExists
              ? 200
              : 201,
        )
        .json(
          formatSuccessResponse({
            sourcePlanId: plan.id,
            createdNutritionPlanId:
              fitnessPayload.createdNutritionPlanId ??
              fitnessPayload.createdProgramId,
            createdProgramId: fitnessPayload.createdProgramId,
            existingNutritionPlanId: fitnessPayload.existingNutritionPlanId,
            createdDayCount: fitnessPayload.createdDayCount,
            createdMealCount: fitnessPayload.createdMealCount,
            createdItemCount: fitnessPayload.createdItemCount,
            alreadyExists: Boolean(fitnessPayload.alreadyExists),
            message:
              fitnessPayload.message ||
              "Đã lưu kế hoạch AI vào lịch dinh dưỡng",
          }),
        );
    } catch (err) {
      const upstream = upstreamHttpError(err);
      if (upstream) {
        const { status, data } = upstream;
        res
          .status(status)
          .json(
            data?.success === false && data?.error
              ? data
              : formatErrorResponse(
                  "INTERNAL_ERROR",
                  data?.error ||
                    data?.message ||
                    "Failed to save AI nutrition plan",
                ),
          );
        return;
      }
      logger.error(
        { err, planId, userId },
        "Error saving nutrition plan to fitness-service",
      );
      next(err);
    }
  },
};
