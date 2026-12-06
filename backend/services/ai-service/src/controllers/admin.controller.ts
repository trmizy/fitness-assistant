/**
 * Controller quan sát (observability) cho admin. Mọi handler đọc trạng thái DB + BullMQ thật, không có payload tĩnh hay dữ liệu demo.
 *
 * Các route (đều qua requireAuth + requireRole(["ADMIN"]) ở routes/admin.routes.ts; gateway cũng ép role ADMIN trước khi chuyển tiếp):
 *   GET /admin/ai/overview, /requests, /requests/:id, /queue, /errors, /knowledge ... (xem routes/admin.routes.ts)
 */
import { Request, Response, NextFunction } from "express";
import { logger, testAccountsBlocked } from "@gym-coach/shared";
import { fetchTestAccountIds } from "../clients/test-accounts.client";
import { conversationRepository } from "../repositories/conversation.repository";
import { getAiQueueStats } from "../workers/queue-provider";
import {
  enqueueLocalEvidenceRefresh,
  enqueuePubMedRefresh,
  enqueueRssRefresh,
  enqueueWebRefresh,
  getKnowledgePipelineQueue,
  removeKnowledgeRefreshSchedules,
  scheduleKnowledgeRefreshes,
  updateKnowledgeQueueDepthMetrics,
} from "../knowledge-pipeline/queue";
import { knowledgeRepository } from "../knowledge-pipeline/repository";
import { embedAndUpsertDocument } from "../knowledge-pipeline/qdrant-writer";
import {
  formatSuccessResponse,
  formatErrorResponse,
} from "../errors/api-error";
import type { AdminRequestsQuery } from "../repositories/conversation.repository";

type KnowledgeJobKind = "local" | "pubmed" | "rss" | "web";

function readParam(req: Request, name: string): unknown {
  const body = req.body as Record<string, unknown> | undefined;
  if (body && Object.prototype.hasOwnProperty.call(body, name))
    return body[name];
  return req.query[name];
}

function readBoolean(
  req: Request,
  name: string,
  defaultValue: boolean,
): boolean {
  const value = readParam(req, name);
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    if (value.toLowerCase() === "true") return true;
    if (value.toLowerCase() === "false") return false;
  }
  return defaultValue;
}

function readString(req: Request, name: string): string | undefined {
  const value = readParam(req, name);
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function readLimit(
  req: Request,
  defaultValue: number,
  maxValue: number,
): number {
  const raw = Number(readParam(req, "limit"));
  if (!Number.isFinite(raw)) return defaultValue;
  return Math.min(maxValue, Math.max(1, Math.floor(raw)));
}

function isKnowledgeJobKind(kind: string): kind is KnowledgeJobKind {
  return (
    kind === "local" || kind === "pubmed" || kind === "rss" || kind === "web"
  );
}

export const adminController = {
  /**
   * GET /admin/ai/overview: thống kê tổng hợp (tổng số, độ trễ trung bình, tỷ lệ fallback, phân bố intent, tách ngôn ngữ, số job plan), kèm số đếm hàng đợi trực tiếp.
   */
  async getOverview(
    _req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const [dbStats, queue] = await Promise.all([
        // tài khoản test/seed/eval chỉ bị loại trên server đã deploy (2026-11-08)
        (async () => conversationRepository.adminGetOverviewStats(testAccountsBlocked() ? await fetchTestAccountIds() : null))(),
        getAiQueueStats(),
      ]);

      res.json(
        formatSuccessResponse({
          generatedAt: new Date().toISOString(),
          conversations: dbStats.conversations,
          excludedTestAccounts: dbStats.excludedTestAccounts,
          intents: dbStats.intents,
          languages: dbStats.languages,
          plans: {
            ...dbStats.plans,
            // Số đếm hàng đợi trực tiếp (BullMQ hoặc SQS tuỳ QUEUE_PROVIDER): từng trường là null khi backend đó không có số này hoặc không tới được.
            queue,
          },
        }),
      );
    } catch (err) {
      logger.error({ err }, "Admin overview query failed");
      next(err);
    }
  },

  /**
   * GET /admin/ai/requests?filter=all|fallback|slow|warnings&intent=...&page=1&limit=20: danh sách hội thoại có phân trang kèm metadata quan sát; không trả nội dung câu trả lời thô, chỉ metadata cho bảng.
   */
  async listRequests(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const query: AdminRequestsQuery = {
      filter: (req.query["filter"] as AdminRequestsQuery["filter"]) ?? "all",
      intent: (req.query["intent"] as string) || undefined,
      page: Math.max(1, Number(req.query["page"]) || 1),
      limit: Math.min(100, Math.max(1, Number(req.query["limit"]) || 20)),
    };

    try {
      const result = await conversationRepository.adminListRequests(query);
      res.json(formatSuccessResponse(result));
    } catch (err) {
      logger.error({ err, query }, "Admin list requests failed");
      next(err);
    }
  },

  /**
   * GET /admin/ai/requests/:id: chi tiết đầy đủ của hội thoại cho ngăn trace: câu hỏi + câu trả lời + mọi trường quan sát.
   */
  async getRequest(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const { id } = req.params;

    try {
      const conversation = await conversationRepository.adminGetRequest(id);
      if (!conversation) {
        res
          .status(404)
          .json(
            formatErrorResponse("NOT_FOUND", `Conversation ${id} not found`),
          );
        return;
      }
      res.json(formatSuccessResponse({ conversation }));
    } catch (err) {
      logger.error({ err, id }, "Admin get request detail failed");
      next(err);
    }
  },

  /**
   * GET /admin/ai/queue: các bản ghi WorkoutPlan gần nhất (30) cùng số đếm hàng đợi trực tiếp.
   */
  async getQueue(
    _req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const [plans, queue] = await Promise.all([
        conversationRepository.adminListPlans(30),
        getAiQueueStats(),
      ]);

      res.json(
        formatSuccessResponse({
          generatedAt: new Date().toISOString(),
          queue,
          plans,
        }),
      );
    } catch (err) {
      logger.error({ err }, "Admin queue query failed");
      next(err);
    }
  },

  /**
   * GET /admin/ai/errors: plan thất bại (mọi thời điểm) + hội thoại có cảnh báo validation (7 ngày gần nhất).
   */
  async getErrors(
    _req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const errors = await conversationRepository.adminGetErrors();
      res.json(
        formatSuccessResponse({
          generatedAt: new Date().toISOString(),
          ...errors,
        }),
      );
    } catch (err) {
      logger.error({ err }, "Admin errors query failed");
      next(err);
    }
  },

  /**
   * GET /admin/ai/knowledge: dữ liệu dashboard pipeline cập nhật kiến thức: các lần chạy gần đây, hàng đợi review, số đếm BullMQ trực tiếp và các job lặp đã lên lịch.
   */
  async getKnowledgePipeline(
    _req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      // Sự cố thật 2026-10-25: trên AWS (QUEUE_PROVIDER=sqs) không có Redis, và BullMQ trỏ vào localhost:6379 mặc định không bao giờ trả lời: handler này treo tới timeout 30 s của Lambda,
      // làm cả trang AI Observability lỗi ("timeout of 10000ms exceeded"). Bỏ qua hẳn BullMQ khi provider là SQS, và giới hạn thời gian mọi lời gọi hàng đợi ở trường hợp còn lại để Redis chết
      // chỉ thành "không khả dụng" chứ không treo.
      const bullmqAvailable = process.env.QUEUE_PROVIDER !== "sqs";
      const bounded = <T,>(p: Promise<T>, fallback: T): Promise<T> =>
        Promise.race([
          p.catch(() => fallback),
          new Promise<T>((resolve) => setTimeout(() => resolve(fallback), 2000)),
        ]);
      const queue = bullmqAvailable ? getKnowledgePipelineQueue() : null;
      const [runs, reviewItems, queueCounts, repeatable] = await Promise.all([
        knowledgeRepository.listPipelineRuns(10),
        knowledgeRepository.listReviewQueue(20),
        queue ? bounded(updateKnowledgeQueueDepthMetrics(), null) : Promise.resolve(null),
        queue ? bounded(queue.getRepeatableJobs(), [] as unknown[]) : Promise.resolve([] as unknown[]),
      ]);

      res.json(
        formatSuccessResponse({
          generatedAt: new Date().toISOString(),
          runs,
          reviewItems,
          queue: {
            name: queue?.name ?? "knowledge-pipeline (SQS mode: BullMQ queue not used)",
            ...(queueCounts ?? {
              waiting: null,
              active: null,
              completed: null,
              failed: null,
              delayed: null,
            }),
            repeatable,
          },
        }),
      );
    } catch (err) {
      logger.error({ err }, "Admin knowledge pipeline query failed");
      next(err);
    }
  },

  /**
   * POST /admin/ai/knowledge/jobs/:kind: xếp hàng một lần làm mới pipeline thủ công. kind là một trong: local, pubmed, rss, web.
   */
  async enqueueKnowledgePipeline(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const { kind } = req.params;
    if (!isKnowledgeJobKind(kind)) {
      res
        .status(400)
        .json(
          formatErrorResponse("VALIDATION_ERROR", "Unknown knowledge job kind"),
        );
      return;
    }

    const embed = readBoolean(req, "embed", true);
    const force = readBoolean(req, "force", false);

    try {
      const job =
        kind === "local"
          ? await enqueueLocalEvidenceRefresh({
              embed,
              force,
              limit: readLimit(req, 25, 250),
            })
          : kind === "pubmed"
            ? await enqueuePubMedRefresh({
                embed,
                force,
                limit: readLimit(req, 10, 50),
                query: readString(req, "query"),
              })
            : kind === "rss"
              ? await enqueueRssRefresh({
                  embed,
                  force,
                  limit: readLimit(req, 10, 50),
                  sourceId: readString(req, "sourceId"),
                })
              : await enqueueWebRefresh({
                  embed,
                  force,
                  sourceId: readString(req, "sourceId"),
                });

      res.status(202).json(
        formatSuccessResponse({
          queued: true,
          kind,
          jobId: job.id,
          queue: job.queueName,
        }),
      );
    } catch (err) {
      logger.error({ err, kind }, "Admin enqueue knowledge pipeline failed");
      next(err);
    }
  },

  /**
   * POST /admin/ai/knowledge/review/:reviewId/approve: duyệt một mục review và (tuỳ chọn) embed ngay.
   */
  async approveKnowledgeReviewItem(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const { reviewId } = req.params;

    try {
      const review = await knowledgeRepository.getReviewDocument(reviewId);
      if (!review) {
        res
          .status(404)
          .json(
            formatErrorResponse(
              "NOT_FOUND",
              `Knowledge review item ${reviewId} not found`,
            ),
          );
        return;
      }

      await knowledgeRepository.approveReviewItem(
        review.reviewId,
        req.context?.userId ?? null,
      );

      let embeddedChunks = 0;
      if (readBoolean(req, "embed", true)) {
        embeddedChunks = await embedAndUpsertDocument(
          review.documentId,
          review.document,
          review.source,
        );
      }

      res.json(
        formatSuccessResponse({
          approved: true,
          reviewId: review.reviewId,
          documentId: review.documentId,
          embeddedChunks,
        }),
      );
    } catch (err) {
      logger.error(
        { err, reviewId },
        "Admin approve knowledge review item failed",
      );
      next(err);
    }
  },

  /**
   * POST /admin/ai/knowledge/review/:reviewId/reject: từ chối một mục review đang chờ.
   */
  async rejectKnowledgeReviewItem(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const { reviewId } = req.params;

    try {
      const review = await knowledgeRepository.getReviewDocument(reviewId);
      if (!review) {
        res
          .status(404)
          .json(
            formatErrorResponse(
              "NOT_FOUND",
              `Knowledge review item ${reviewId} not found`,
            ),
          );
        return;
      }

      await knowledgeRepository.rejectReviewItem(
        review.reviewId,
        req.context?.userId ?? null,
        readString(req, "reason") ?? "rejected_by_admin",
      );

      res.json(
        formatSuccessResponse({
          rejected: true,
          reviewId: review.reviewId,
          documentId: review.documentId,
        }),
      );
    } catch (err) {
      logger.error(
        { err, reviewId },
        "Admin reject knowledge review item failed",
      );
      next(err);
    }
  },

  /**
   * POST /admin/ai/knowledge/schedule: đăng ký các job BullMQ lặp cho pipeline kiến thức.
   */
  async scheduleKnowledgePipeline(
    _req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const jobs = await scheduleKnowledgeRefreshes();
      res.status(202).json(formatSuccessResponse({ scheduled: true, jobs }));
    } catch (err) {
      logger.error({ err }, "Admin schedule knowledge pipeline failed");
      next(err);
    }
  },

  /**
   * DELETE /admin/ai/knowledge/schedule: gỡ các job BullMQ lặp của pipeline kiến thức.
   */
  async clearKnowledgeSchedule(
    _req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const removed = await removeKnowledgeRefreshSchedules();
      res.json(formatSuccessResponse({ cleared: true, removed }));
    } catch (err) {
      logger.error({ err }, "Admin clear knowledge schedule failed");
      next(err);
    }
  },
};
