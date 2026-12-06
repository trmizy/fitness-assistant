/**
 * Bộ đếm cửa sổ cố định phân tán cho Lambda, nơi các môi trường thực thi đồng thời không chia sẻ bộ nhớ. Mỗi request chỉ một `UpdateItem`
 * nguyên tử của DynamoDB thực hiện tăng-và-đọc trong một lượt; không có chuỗi "đọc count, cộng một, ghi count" nào trong file này, đó
 * chính là race mà một bộ đếm ngây thơ sẽ gặp giữa các lần gọi đồng thời (hai instance Lambda A và B cùng đọc count=19 rồi cùng ghi 20,
 * lặng lẽ cho qua request thứ 21 và 22).
 *
 * Dạng item (bảng AI_RATE_LIMIT_TABLE, partition key `key`, không sort key, PAY_PER_REQUEST):
 *   key       — "<tên bucket>:<userId>:<windowStart>", xem buildRateLimitKey()
 *   count     — Number, số request của cửa sổ này
 *   expiresAt — Number, epoch giây, thuộc tính TTL của DynamoDB
 *
 * Chỉ lưu tối thiểu để đếm request: không JWT, không prompt hay câu trả lời, không email/tên, không dữ liệu fitness; `key` chỉ chứa userId.
 *
 * TTL và tính đúng đắn: expiresAt có đệm (TTL_BUFFER_SECONDS) vượt xa hết cửa sổ, chỉ để dọn dữ liệu. Tính đúng KHÔNG BAO GIỜ phụ thuộc
 * việc DynamoDB xoá item lúc nào: cửa sổ mới luôn có `windowStart` mới nên là item key mới, nên dù item của cửa sổ trước còn trong bảng
 * (TTL có thể trễ hàng phút) nó không bao giờ được đọc hay tăng lại.
 */
import {
  DynamoDBClient,
  type DynamoDBClientConfig,
} from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  UpdateCommand,
  type UpdateCommandInput,
} from "@aws-sdk/lib-dynamodb";
import type { RateLimiter, RateLimitParams, RateLimitResult } from "./types";
import { RateLimitInfrastructureError } from "./types";

/**
 * Số giây thêm sau khi hết cửa sổ rồi item mới được TTL của DynamoDB thu hồi. TTL là tiến trình nền best-effort (AWS ghi thường trong
 * 48 giờ, đôi khi chậm hơn); tính đúng của rate limit không dựa vào nó.
 */
const TTL_BUFFER_SECONDS = 300;

// Tên bảng từ env AI_RATE_LIMIT_TABLE (mặc định bảng dev).
export function resolveRateLimitTableName(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return env.AI_RATE_LIMIT_TABLE || "fitness-assistant-dev-ai-rate-limit";
}

function resolveRegion(env: NodeJS.ProcessEnv = process.env): string {
  return env.AWS_REGION || env.AWS_DEFAULT_REGION || "ap-southeast-1";
}

let documentClient: DynamoDBDocumentClient | undefined;
function getDocumentClient(): DynamoDBDocumentClient {
  if (!documentClient) {
    // Credential: chỉ dùng chuỗi provider mặc định của SDK (role thực thi Lambda ở production), không bao giờ access key tĩnh.
    const config: DynamoDBClientConfig = { region: resolveRegion() };
    documentClient = DynamoDBDocumentClient.from(new DynamoDBClient(config));
  }
  return documentClient;
}

/** Điểm chèn transport: test thay `send` để chạy hoàn toàn offline. */
export const dynamoRateLimiterDeps = {
  send(command: UpdateCommand): Promise<{ Attributes?: Record<string, unknown> }> {
    return getDocumentClient().send(command) as never;
  },
};

export function buildRateLimitKey(
  key: string,
  windowStart: number,
): string {
  return `${key}:${windowStart}`;
}

// Kiểm tra một request: gộp tạo-nếu-chưa-có, tăng và đặt TTL trong một UpdateItem. Lỗi DynamoDB hoặc kết quả không có count dùng được
// đều ném RateLimitInfrastructureError (để middleware fail closed), còn vượt giới hạn chỉ là allowed=false.
export class DynamoDbRateLimiter implements RateLimiter {
  constructor(private readonly tableName: string = resolveRateLimitTableName()) {}

  async consume({ key, max, windowSeconds }: RateLimitParams): Promise<RateLimitResult> {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const windowStart = Math.floor(nowSeconds / windowSeconds) * windowSeconds;
    const itemKey = buildRateLimitKey(key, windowStart);
    const expiresAt = windowStart + windowSeconds + TTL_BUFFER_SECONDS;

    const input: UpdateCommandInput = {
      TableName: this.tableName,
      Key: { key: itemKey },
      // Một lượt nguyên tử: tạo-nếu-chưa-có, tăng, và tạo-nếu-chưa-có TTL, tất cả trong một UpdateItem; không bao giờ GetItem trước.
      UpdateExpression:
        "SET #count = if_not_exists(#count, :zero) + :one, expiresAt = if_not_exists(expiresAt, :expiresAt)",
      ExpressionAttributeNames: { "#count": "count" },
      ExpressionAttributeValues: { ":zero": 0, ":one": 1, ":expiresAt": expiresAt },
      ReturnValues: "UPDATED_NEW",
    };

    let result: { Attributes?: Record<string, unknown> };
    try {
      result = await dynamoRateLimiterDeps.send(new UpdateCommand(input));
    } catch (err) {
      throw new RateLimitInfrastructureError(
        `DynamoDB rate limit UpdateItem failed for table "${this.tableName}": ${
          err instanceof Error ? err.message : String(err)
        }`,
        err,
      );
    }

    const count = Number(result.Attributes?.count);
    if (!Number.isFinite(count) || count < 1) {
      throw new RateLimitInfrastructureError(
        `DynamoDB rate limit UpdateItem for table "${this.tableName}" returned no usable count`,
      );
    }

    return {
      allowed: count <= max,
      count,
      max,
      retryAfterSeconds: windowStart + windowSeconds - nowSeconds,
    };
  }
}
