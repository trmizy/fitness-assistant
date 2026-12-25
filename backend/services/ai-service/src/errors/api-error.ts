export type ApiErrorCode =
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "IDEMPOTENCY_KEY_CONFLICT"
  | "OPERATION_IN_PROGRESS"
  | "VERSION_CONFLICT"
  | "REVISION_IN_PROGRESS"
  | "NEEDS_CLARIFICATION"
  | "VALIDATION_ERROR"
  | "NOT_FOUND"
  | "LLM_UNAVAILABLE"
  | "LLM_GENERATION_FAILED"
  | "PLAN_NOT_FOUND"
  | "PLAN_NOT_COMPLETED"
  | "SESSION_NOT_FOUND"
  | "MEMORY_NOT_FOUND"
  | "PLAN_GENERATION_FAILED"
  | "RETRIEVAL_UNAVAILABLE"
  | "PUBLISHED_PLAN_NOT_FOUND"
  | "PUBLISHED_PLAN_FORBIDDEN"
  | "PUBLISHED_PLAN_INVALID_STATE"
  | "TRAINING_PACKAGE_NOT_FOUND"
  | "TRAINING_PACKAGE_FORBIDDEN"
  | "TRAINING_PACKAGE_INVALID_STATE"
  | "TRAINING_PACKAGE_PURCHASE_NOT_FOUND"
  | "TRAINING_PACKAGE_ACTIVATION_FAILED"
  | "PAYMENT_REQUIRED"
  | "PAYMENT_FAILED"
  | "PERSONALIZED_SERVICE_NOT_FOUND"
  | "PERSONALIZED_SERVICE_FORBIDDEN"
  | "PERSONALIZED_SERVICE_ORDER_NOT_FOUND"
  | "PERSONALIZED_SERVICE_ORDER_FORBIDDEN"
  | "PERSONALIZED_SERVICE_ORDER_INVALID_STATE"
  | "PERSONALIZED_SERVICE_REVISION_LIMIT_REACHED"
  | "PERSONALIZED_SERVICE_REVIEW_NOT_ELIGIBLE"
  | "PERSONALIZED_SERVICE_REVIEW_ALREADY_EXISTS"
  | "PERSONALIZED_SERVICE_REFUND_INVALID_AMOUNT"
  | "PERSONALIZED_SERVICE_REFUND_INVALID_STATE"
  | "PERSONALIZED_SERVICE_REFUND_FAILED"
  | "PERSONALIZED_SERVICE_ADMIN_ONLY"
  | "PERSONALIZED_SERVICE_CHECKIN_INVALID_STATE"
  | "PERSONALIZED_SERVICE_ACTIVATION_FAILED"
  | "PERSONALIZED_SERVICE_PT_CONTRACT_EXISTS"
  | "PERSONALIZED_SERVICE_CONTRACT_CHECK_UNAVAILABLE"
  | "AI_SUBSCRIPTION_NOT_ELIGIBLE"
  | "AI_SUBSCRIPTION_DOWNGRADE_NOT_ALLOWED"
  | "AI_SUBSCRIPTION_ORDER_NOT_FOUND"
  | "AI_SUBSCRIPTION_ACTIVATION_FAILED"
  | "AI_QUOTA_EXCEEDED"
  | "RATE_LIMITED"
  | "RATE_LIMIT_UNAVAILABLE"
  | "SERVICE_UNAVAILABLE"
  | "INTERNAL_ERROR";

export class ApiError extends Error {
  readonly code: ApiErrorCode;
  readonly statusCode: number;

  constructor(code: ApiErrorCode, message: string, statusCode: number) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.statusCode = statusCode;
    Object.setPrototypeOf(this, ApiError.prototype);
  }

  toJSON() {
    return {
      success: false,
      error: {
        code: this.code,
        message: this.message,
      },
    };
  }
}

/** Thrown when the LLM provider fails to respond */
export class LlmError extends ApiError {
  constructor(
    message: string,
    public readonly cause?: Error,
  ) {
    super("LLM_UNAVAILABLE", message, 503);
    this.name = "LlmError";
    Object.setPrototypeOf(this, LlmError.prototype);
  }
}

/**
 * Thrown when a per-user rate limit (see services/rate-limit/) has been
 * exceeded. `retryAfterSeconds` is surfaced as the Retry-After header by
 * middleware/rate-limit.middleware.ts, not by toJSON() — callers that only
 * read the JSON body still get a stable {code, message} shape.
 */
export class RateLimitedError extends ApiError {
  constructor(
    message: string,
    public readonly retryAfterSeconds: number,
  ) {
    super("RATE_LIMITED", message, 429);
    this.name = "RateLimitedError";
    Object.setPrototypeOf(this, RateLimitedError.prototype);
  }
}

/**
 * Thrown when the rate limiter itself cannot be evaluated (e.g. DynamoDB
 * unreachable) for a route that calls a billed AI provider. Fail-closed by
 * design — see rate-limit.middleware.ts's doc comment for why an unlimited
 * Bedrock call is worse than a temporary 503.
 */
export class RateLimitUnavailableError extends ApiError {
  constructor() {
    super(
      "RATE_LIMIT_UNAVAILABLE",
      "AI service is temporarily unavailable. Please try again shortly.",
      503,
    );
    this.name = "RateLimitUnavailableError";
    Object.setPrototypeOf(this, RateLimitUnavailableError.prototype);
  }
}

/**
 * The caller has used their AI allowance (FREE / VIP / PT Pro — see subscription/ai-quota.ts). 402, not 429:
 * waiting a few seconds does not help, the day/period has to roll over or the plan be upgraded. `details`
 * tells the client which allowance ran out and when it comes back, so it can offer the upgrade.
 */
export class AiQuotaExceededError extends ApiError {
  constructor(
    public readonly details: { kind: "chat" | "heavy"; scope: "day" | "period"; tier: string; limit: number; resetsAt: string },
  ) {
    super(
      "AI_QUOTA_EXCEEDED",
      details.kind === "chat"
        ? details.scope === "day"
          ? "Bạn đã dùng hết lượt hỏi AI Coach hôm nay."
          : "Bạn đã dùng hết lượt hỏi AI Coach của kỳ này."
        : "Bạn đã dùng hết lượt tạo giáo án / phân tích bằng AI của kỳ này.",
      402,
    );
    this.name = "AiQuotaExceededError";
    Object.setPrototypeOf(this, AiQuotaExceededError.prototype);
  }

  toJSON() {
    return { success: false, error: { code: this.code, message: this.message, details: this.details } };
  }
}

/** Thrown when LLM returns unparseable structured output */
export class LlmGenerationError extends ApiError {
  constructor(message: string) {
    super("LLM_GENERATION_FAILED", message, 500);
    this.name = "LlmGenerationError";
    Object.setPrototypeOf(this, LlmGenerationError.prototype);
  }
}

export function formatErrorResponse(code: ApiErrorCode, message: string) {
  return { success: false, error: { code, message } };
}

export function formatSuccessResponse<T>(data: T) {
  return { success: true, data };
}
