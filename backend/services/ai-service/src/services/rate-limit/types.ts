/**
 * Bộ giới hạn cửa sổ cố định theo từng key, hợp đồng chung cho mọi backend (memory, DynamoDB). "Cửa sổ cố định" nghĩa là ranh giới
 * cửa sổ suy từ đồng hồ (`floor(now / windowSeconds) * windowSeconds`), không phải từ lúc request đầu tiên của người gọi, nên một request
 * rơi vào cùng một cửa sổ bất kể backend nào trả lời.
 */
export interface RateLimitParams {
  /** Key theo người gọi, ví dụ `ai-ask:<userId>`; không bao giờ là header thô từ client. */
  key: string;
  max: number;
  windowSeconds: number;
}

export interface RateLimitResult {
  allowed: boolean;
  /**
   * Số đếm SAU KHI request này được ghi nhận (thứ tự của chính request trong cửa sổ: request thứ 21 trong cửa sổ max=20 báo 21).
   */
  count: number;
  max: number;
  /** Số giây cho tới khi cửa sổ cố định hiện tại kết thúc và cửa sổ mới bắt đầu. */
  retryAfterSeconds: number;
}

export interface RateLimiter {
  /**
   * Ghi nhận nguyên tử một request cho cửa sổ hiện tại của `key` và báo có nằm trong `max` hay không. Không bao giờ làm đọc-count →
   * tăng → ghi-count thành ba bước riêng: dễ race giữa các người gọi đồng thời (môi trường Lambda đồng thời, với backend DynamoDB). Ném
   * RateLimitInfrastructureError khi hoàn toàn không xác định được số đếm (khác kết quả "vượt giới hạn" bình thường, là giá trị trả về, không phải throw).
   */
  consume(params: RateLimitParams): Promise<RateLimitResult>;
}

/**
 * Kho lưu của chính limiter không tới được hoặc trả lời bất thường; khác "vượt giới hạn" (một câu trả lời "không" thành công). Middleware
 * quyết định xử lý (xem rate-limit.middleware.ts): các route AI fail closed thay vì để số lượng không giới hạn lời gọi Bedrock tính phí
 * lọt qua khi limiter bị mù.
 */
export class RateLimitInfrastructureError extends Error {
  constructor(
    message: string,
    public readonly cause?: unknown,
  ) {
    super(message);
    this.name = "RateLimitInfrastructureError";
  }
}
