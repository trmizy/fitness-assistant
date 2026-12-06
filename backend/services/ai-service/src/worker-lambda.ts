/**
 * Entrypoint Lambda worker: consumer SQS cho hàng đợi "ai-tasks" (sinh workout plan / nutrition
 * plan). Là bản thay thế kiểu Lambda cho Worker BullMQ của ai.worker.ts (cần kết nối Redis sống lâu,
 * không hợp mô hình thực thi của Lambda; xem audit triển khai AWS mục 7).
 *
 * Phía producer: enqueueAiTask() trong src/workers/queue-provider.ts gửi message JSON `{name, data}`
 * vào AI_TASKS_QUEUE_URL khi QUEUE_PROVIDER=sqs. Handler này tiêu thụ đúng các message đó, cùng
 * envelope và cùng hàm xử lý (processAiTaskJob / processNutritionPlanJob) như đường BullMQ. Các hàm
 * đó chỉ đọc `.name`, `.data`, `.id`, `.attemptsMade` của object job (đã kiểm tra trước khi tách
 * processAiTaskJob khỏi ai.worker.ts), nên object shim dựng cho mỗi record SQS thay được Job BullMQ thật.
 *
 * Handler: dist/worker-lambda.handler
 * Trigger: SQS, batch size đề xuất là 1 (sinh plan nặng CPU/LLM, có thể 45-120s theo ước lượng timeout
 * estimatePlanTimeoutMs trong ai.worker.ts; xử lý nhiều message một lần dễ làm cả batch vượt timeout
 * của Lambda). Nên bật "Report batch item failures" (functionResponseTypes: ReportBatchItemFailures)
 * trên event source mapping để một message lỗi không buộc SQS giao lại cả batch; handler đã trả
 * `batchItemFailures` cho mục đích này.
 *
 * Timeout Lambda đề xuất: >= 130s (trần 120000ms của planTimeoutMs cộng dư cho các lời gọi fetch/DB
 * xung quanh); xem estimatePlanTimeoutMs / estimatePlanRetryTimeoutMs trong ai.worker.ts và timeout
 * LLM cố định 180000ms của nutrition.processor.ts, tuỳ loại job mà queue này mang.
 */
import type { Job } from "bullmq";
import type { SQSEvent, SQSBatchResponse, SQSBatchItemFailure } from "aws-lambda";
import { logger } from "@gym-coach/shared";
import { ensureDatabaseUrlConfigured } from "./config/lambda-runtime";

interface QueueMessage {
  name: "generate-plan" | "generate-nutrition-plan";
  data: unknown;
}

// Kiểu union của TS chỉ có tác dụng lúc biên dịch, JSON.parse không đảm bảo message thật sự mang một
// trong hai giá trị này. Thiếu bước kiểm tra, mọi `name` khác (lỗi producer, loại task mới thêm vào
// AiTaskName của queue-provider.ts mà chưa cập nhật handler, hay dữ liệu hỏng) sẽ rơi vào nhánh `else`
// bên dưới, tức processor workout plan, và chỉ lộ ra nhờ Zod trong processAiTaskJob vô tình không khớp.
// Hai giá trị này lấy từ AiTaskName của queue-provider.ts và phép kiểm tra tên nội bộ của ai.worker.ts.
const KNOWN_TASK_NAMES = new Set(["generate-plan", "generate-nutrition-plan"]);

// Dựng object giống Job BullMQ từ record SQS. attemptsMade = ApproximateReceiveCount - 1
// (lần nhận đầu tiên = 0 lần đã thử).
function buildJobShim(
  messageId: string,
  approximateReceiveCount: string | undefined,
  message: QueueMessage,
): Job {
  const attemptsMade = Math.max(0, Number(approximateReceiveCount ?? "1") - 1);
  return {
    id: messageId,
    name: message.name,
    data: message.data,
    attemptsMade,
  } as unknown as Job;
}

// Mỗi record xử lý độc lập; record lỗi được báo qua batchItemFailures để SQS giao lại đúng message đó.
export const handler = async (event: SQSEvent): Promise<SQSBatchResponse> => {
  const batchItemFailures: SQSBatchItemFailure[] = [];

  // Giải DATABASE_URL trước khi import các processor, vì chúng kéo theo Prisma và cần DATABASE_URL
  // có sẵn lúc khởi tạo (xem lambda.ts).
  await ensureDatabaseUrlConfigured();
  const { processAiTaskJob } = await import("./workers/ai.worker");

  for (const record of event.Records) {
    try {
      const message = JSON.parse(record.body) as QueueMessage;
      if (!KNOWN_TASK_NAMES.has(message.name)) {
        throw new Error(
          `Unknown ai-tasks message name "${message.name}" — refusing to guess a processor`,
        );
      }
      const job = buildJobShim(
        record.messageId,
        record.attributes?.ApproximateReceiveCount,
        message,
      );

      if (message.name === "generate-nutrition-plan") {
        const { processNutritionPlanJob } = await import(
          "./services/nutrition.processor"
        );
        await processNutritionPlanJob(job);
      } else {
        await processAiTaskJob(job);
      }
    } catch (err) {
      logger.error(
        { err, messageId: record.messageId },
        "ai-tasks SQS record failed — reporting as batch item failure for redelivery",
      );
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }

  return { batchItemFailures };
};
