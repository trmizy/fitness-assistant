/**
 * Đưa job "ai-tasks" (sinh workout plan / nutrition plan) vào hàng đợi của backend mà deployment đang chạy:
 *
 *   - Mặc định (container/local, docker-compose.dev.yml, EC2 đơn của docker-compose.prod.yml): BullMQ trên Redis, giữ
 *     nguyên như trước khi có file này; `aiQueue` vẫn cần REDIS_HOST/REDIS_PORT truy cập được.
 *   - QUEUE_PROVIDER=sqs (triển khai AWS Lambda, xem audit triển khai AWS mục 7): gửi vào SQS có URL ở
 *     AI_TASKS_QUEUE_URL. worker-lambda.ts là phía consumer; xem comment đầu file đó về dạng message.
 *
 * Đây là điểm nối thêm vào, tương thích ngược: không deployment nào hiện có thay đổi trừ khi đặt tường minh
 * QUEUE_PROVIDER=sqs (hiện chưa file docker-compose/.env nào đặt).
 */
import {
  SQSClient,
  SendMessageCommand,
  GetQueueAttributesCommand,
} from "@aws-sdk/client-sqs";
import { aiQueue } from "./ai.queue";

export type AiTaskName = "generate-plan" | "generate-nutrition-plan";

export interface EnqueuedAiTask {
  /** id job BullMQ, hoặc MessageId của SQS khi QUEUE_PROVIDER=sqs. */
  id: string;
}

let sqsClient: SQSClient | undefined;
function getSqsClient(): SQSClient {
  if (!sqsClient) {
    // Region/credentials lấy từ môi trường thực thi của Lambda, không cần cấu hình tường minh, giống mọi client AWS SDK v3 khác
    // dùng theo cách này trong Lambda.
    sqsClient = new SQSClient({});
  }
  return sqsClient;
}

// Điểm chèn cho test, cùng kiểu với `bedrockRuntimeDeps.send` trong services/bedrock.client.ts: test thay bằng recorder/stub
// thay vì gọi SQS thật hay mock module SDK.
export const sqsDeps = {
  sendMessage: (command: SendMessageCommand) => getSqsClient().send(command),
  getQueueAttributes: (command: GetQueueAttributesCommand) =>
    getSqsClient().send(command),
};

// Điểm chèn cho đường lấy số liệu BullMQ: test chạy được các nhánh thành công/lỗi/timeout mà không đụng `aiQueue` thật
// (nó mở kết nối Redis lười ở lần dùng đầu).
export const bullmqStatsDeps = {
  getStats: async (): Promise<AiQueueStats> => {
    const [waiting, active, completed, failed, delayed] = await Promise.all([
      aiQueue.getWaitingCount(),
      aiQueue.getActiveCount(),
      aiQueue.getCompletedCount(),
      aiQueue.getFailedCount(),
      aiQueue.getDelayedCount(),
    ]);
    return { waiting, active, completed, failed, delayed };
  },
};

/** Điểm chèn cho việc publish BullMQ (test kiểm tra đúng các option mà không cần kết nối Redis). */
export const bullmqPublishDeps = {
  add: async (name: string, data: Record<string, unknown>, opts?: { jobId?: string }) => {
    // BullMQ bỏ qua add() với id còn tồn tại. Publish lại một execution mà job trước chỉ còn được GIỮ LẠI (failed hoặc completed,
    // do chính sách retention của queue) thì phải thay thế job đó, nếu không việc khôi phục lặng lẽ không làm gì. Job đang
    // waiting/active/delayed được để nguyên (đó chính là bản trùng cần hấp thụ); phần còn lại do worker claim bền vững chống trùng.
    if (opts?.jobId) {
      const existing = await aiQueue.getJob(opts.jobId);
      if (existing) {
        const state = await existing.getState();
        if (state === "failed" || state === "completed") await existing.remove();
      }
    }
    return aiQueue.add(name, data, opts);
  },
};

// Hàm enqueue chung: chọn SQS hoặc BullMQ theo QUEUE_PROVIDER. Với SQS mà thiếu AI_TASKS_QUEUE_URL thì ném lỗi, không âm thầm bỏ job.
export async function enqueueAiTask(
  name: AiTaskName,
  data: Record<string, unknown>,
  opts: { jobId?: string } = {},
): Promise<EnqueuedAiTask> {
  if (process.env.QUEUE_PROVIDER === "sqs") {
    const queueUrl = process.env.AI_TASKS_QUEUE_URL;
    if (!queueUrl) {
      throw new Error(
        "QUEUE_PROVIDER=sqs but AI_TASKS_QUEUE_URL is not set — cannot enqueue ai-tasks job",
      );
    }
    // Dạng message giống hệt cái `aiQueue.add(name, data)` của BullMQ vốn mang (job.name + job.data): worker-lambda.ts và
    // processAiTaskJob/processNutritionPlanJob đọc `.name`/`.data` như nhau bất kể backend nào tạo job.
    const result = await sqsDeps.sendMessage(
      new SendMessageCommand({
        QueueUrl: queueUrl,
        MessageBody: JSON.stringify({ name, data }),
      }),
    );
    if (!result.MessageId) {
      throw new Error("SQS SendMessage succeeded but returned no MessageId");
    }
    return { id: result.MessageId };
  }

  // opts.jobId làm cho add của BullMQ idempotent theo execution (cùng id => không có job trùng). SQS không có tương đương ở đây;
  // message SQS trùng được hấp thụ bởi worker claim bền vững.
  const job = await bullmqPublishDeps.add(name, data, opts.jobId ? { jobId: opts.jobId } : undefined);
  return { id: job.id! };
}

export interface AiQueueStats {
  waiting: number | null;
  active: number | null;
  completed: number | null;
  failed: number | null;
  delayed: number | null;
}

const EMPTY_STATS: AiQueueStats = {
  waiting: null,
  active: null,
  completed: null,
  failed: null,
  delayed: null,
};

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

/**
 * Số liệu hàng đợi cho dashboard admin (GET /admin/ai/overview, /admin/ai/queue).
 *
 * Lỗi từng gặp trên AWS DEV (2026-09-30): chỗ gọi cũ đọc 5 số đếm thẳng từ `aiQueue` (BullMQ) vô điều kiện, kể cả khi
 * QUEUE_PROVIDER=sqs. `aiQueue` kết nối Redis lười (REDIS_HOST mặc định "localhost") ở lần truy cập thuộc tính đầu tiên;
 * Lambda HTTP của AI trên AWS không có Redis nào để tới, và chiến lược retry mặc định của ioredis không từ chối nhanh, nên lần
 * kết nối chạy quá timeout 30 s của Lambda thay vì rơi vào `.catch(() => null)` có sẵn. Cả hai endpoint luôn trả 503. Cách sửa:
 * khi QUEUE_PROVIDER=sqs thì không bao giờ đụng `aiQueue`/BullMQ, đọc `GetQueueAttributes` của SQS, và giới hạn cả hai đường
 * bằng timeout cứng 2 s để nguồn số liệu chậm/không tới được chỉ cho ra số đếm `null` chứ không treo cả request.
 */
export async function getAiQueueStats(): Promise<AiQueueStats> {
  if (process.env.QUEUE_PROVIDER === "sqs") {
    const queueUrl = process.env.AI_TASKS_QUEUE_URL;
    if (!queueUrl) return EMPTY_STATS;

    return withTimeout(
      (async (): Promise<AiQueueStats> => {
        const result = await sqsDeps.getQueueAttributes(
          new GetQueueAttributesCommand({
            QueueUrl: queueUrl,
            AttributeNames: [
              "ApproximateNumberOfMessages",
              "ApproximateNumberOfMessagesNotVisible",
              "ApproximateNumberOfMessagesDelayed",
            ],
          }),
        );
        const attrs = result.Attributes || {};
        const num = (v: string | undefined) => (v != null ? Number(v) : null);
        return {
          waiting: num(attrs.ApproximateNumberOfMessages),
          active: num(attrs.ApproximateNumberOfMessagesNotVisible),
          delayed: num(attrs.ApproximateNumberOfMessagesDelayed),
          // SQS không có tương đương completed/failed của BullMQ (message bị xoá khi thành công và chuyển sang DLQ sau maxReceiveCount,
          // không đếm tại chỗ): báo là không có thay vì bịa ra một con số.
          completed: null,
          failed: null,
        };
      })(),
      2000,
      EMPTY_STATS,
    );
  }

  return withTimeout(bullmqStatsDeps.getStats(), 2000, EMPTY_STATS);
}
