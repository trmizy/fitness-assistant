/**
 * Entrypoint Lambda cho job định kỳ: một function, được các lịch EventBridge Scheduler/Rule gọi
 * riêng, mỗi lịch truyền JSON cố định `{"job": "<tên>"}` để chọn job cần chạy. Thay cho hai cơ chế
 * không dùng được trên Lambda (không có tiến trình sống lâu):
 *
 *   1. `setInterval` quét auto-accept của personalized-service trong server.ts
 *      (personalized-service-autoaccept-sweep.service.ts). runAutoAcceptSweep() là hàm async độc
 *      lập, không phụ thuộc setInterval nên được gọi nguyên trạng ở đây.
 *   2. Job lặp của BullMQ trong knowledge-pipeline/queue.ts (scheduleKnowledgeRefreshes()). Các job
 *      đó cần Worker BullMQ chạy liên tục mới thực thi được (cùng vấn đề với ai.worker.ts). Các runner
 *      pipeline (runLocalEvidencePipeline/runPubMedPipeline/runRssPipeline/runWebPipeline, trong
 *      knowledge-pipeline/service.ts) là hàm thường, không phụ thuộc BullMQ (các endpoint admin đồng
 *      bộ trong internal.routes.ts cũng gọi trực tiếp), nên ở đường chạy theo lịch AWS ta gọi thẳng,
 *      bỏ qua BullMQ/Redis.
 *
 * Handler: dist/jobs-lambda.handler
 *
 * Lịch EventBridge đề xuất (lấy theo giá trị mặc định của scheduleKnowledgeRefreshes() trong
 * knowledge-pipeline/queue.ts, không tự đặt; xem audit triển khai AWS mục 16):
 *   {"job":"local-evidence-refresh"}  cron(0 2 * * ? *)   — KNOWLEDGE_LOCAL_CRON mặc định "0 2 * * *"
 *   {"job":"pubmed-refresh"}          cron(30 2 * * ? *)  — KNOWLEDGE_PUBMED_CRON mặc định "30 2 * * *"
 *   {"job":"rss-refresh"}             cron(0 3 * * ? *)   — KNOWLEDGE_RSS_CRON mặc định "0 3 * * *"
 *   {"job":"web-refresh"}             cron(30 3 * * ? *)  — KNOWLEDGE_WEB_CRON mặc định "30 3 * * *"
 *   {"job":"personalized-service-autoaccept-sweep"} rate(15 minutes) —
 *     PERSONALIZED_SERVICE_AUTOACCEPT_INTERVAL_MS mặc định 900000ms (15 phút)
 *
 * Mỗi job có thể chạy lâu hơn hẳn mốc 30s của API Gateway (crawl RSS/web/PubMed và embedding nặng I/O
 * và LLM). Không sao vì Lambda này do EventBridge gọi trực tiếp, không qua API Gateway; hãy đặt
 * timeout cho chính Lambda này đủ rộng (đề xuất 5-10 phút).
 */
import { logger } from "@gym-coach/shared";
import { ensureDatabaseUrlConfigured } from "./config/lambda-runtime";

export type JobsLambdaEvent = {
  job:
    | "local-evidence-refresh"
    | "pubmed-refresh"
    | "rss-refresh"
    | "web-refresh"
    | "personalized-service-autoaccept-sweep"
    | "ai-generation-recovery";
  // Truyền thẳng vào hàm pipeline của local-evidence/rss, để một rule EventBridge ghi đè mặc định
  // mà không cần sửa code.
  limit?: number;
  sourceId?: string;
  force?: boolean;
};

export const handler = async (event: JobsLambdaEvent): Promise<unknown> => {
  logger.info({ job: event.job }, "jobs-lambda invocation started");

  // Import trễ cùng thứ tự với lambda.ts / worker-lambda.ts: knowledge pipeline và sweep
  // auto-accept đều dùng Prisma nên DATABASE_URL phải có trước khi các module này được nạp.
  await ensureDatabaseUrlConfigured();
  const {
    runLocalEvidencePipeline,
    runPubMedPipeline,
    runRssPipeline,
    runWebPipeline,
  } = await import("./knowledge-pipeline/service");
  const { runAutoAcceptSweep } = await import(
    "./services/personalized-service-autoaccept-sweep.service"
  );

  switch (event.job) {
    case "local-evidence-refresh":
      return runLocalEvidencePipeline({
        limit: event.limit,
        force: event.force ?? false,
        embed: true,
      });
    case "pubmed-refresh":
      return runPubMedPipeline({
        limit: event.limit ?? Number.parseInt(process.env.KNOWLEDGE_PUBMED_LIMIT || "10", 10),
        force: event.force ?? false,
        embed: true,
      });
    case "rss-refresh":
      return runRssPipeline({
        sourceId: event.sourceId ?? process.env.KNOWLEDGE_RSS_SOURCE_ID,
        limit: event.limit ?? Number.parseInt(process.env.KNOWLEDGE_RSS_LIMIT || "10", 10),
        force: event.force ?? false,
        embed: true,
      });
    case "web-refresh":
      return runWebPipeline({
        sourceId: event.sourceId ?? process.env.KNOWLEDGE_WEB_SOURCE_ID,
        force: event.force ?? false,
        embed: true,
      });
    case "personalized-service-autoaccept-sweep":
      return runAutoAcceptSweep();
    case "ai-generation-recovery": {
      // Khôi phục có giới hạn và idempotent cho các lần chạy sinh plan AI bị kẹt (V-T012.2.1). Lịch đề xuất
      // rate(5 minutes). Repo này CHƯA tạo lịch; tạo rule EventBridge là bước triển khai riêng.
      const { recoverPendingGenerations } = await import("./services/generation-operations");
      return recoverPendingGenerations({ limit: event.limit });
    }
    default:
      throw new Error(`jobs-lambda: unknown job "${(event as { job?: string }).job}"`);
  }
};
