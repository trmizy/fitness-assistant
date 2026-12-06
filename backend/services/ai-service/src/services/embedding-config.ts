/**
 * Nguồn duy nhất quyết định ai-service dùng backend embedding nào và vector có bao nhiêu chiều.
 *
 * Mọi thao tác đọc, ghi và tạo collection của vector store đều lấy số chiều từ EMBEDDING_VECTOR_SIZE
 * bên dưới - không hard-code 768. Trộn hai kích thước vector trong một collection thì vector store
 * từ chối ghi, và collection lỡ tạo sai kích thước sẽ chặn mọi lần ghi sau đó, nên kích thước
 * phải được quyết định ở đúng một chỗ.
 *
 * EMBEDDING_PROVIDER
 *   bedrock -> Amazon Bedrock Cohere Embed (production trên AWS)
 *   ollama  -> Ollama /api/embeddings tại LLM_BASE_URL (phát triển local)
 *   mock    -> vector băm tất định (dùng cho test)
 *   không đặt -> "mock" nếu LLM_PROVIDER=mock, ngược lại "ollama" - đúng như hành vi
 *             trước khi có biến này.
 *
 * KNOWLEDGE_VECTOR_SIZE ghi đè số chiều mặc định theo provider.
 */

export type EmbeddingProvider = "bedrock" | "ollama" | "mock";
export type EmbeddingInputType = "search_document" | "search_query";

const SUPPORTED_PROVIDERS: readonly EmbeddingProvider[] = ["bedrock", "ollama", "mock"];

/** Các model Cohere Embed v3 trên Bedrock luôn trả vector 1024 chiều. */
const FIXED_DIMENSION_BY_BEDROCK_MODEL: Record<string, number> = {
  "cohere.embed-multilingual-v3": 1024,
  "cohere.embed-english-v3": 1024,
};

const DEFAULT_DIMENSION_BY_PROVIDER: Record<EmbeddingProvider, number> = {
  bedrock: 1024,
  // nomic-embed-text: model Ollama mà mọi collection local đã được dựng bằng.
  ollama: 768,
  mock: 768,
};

// Chọn provider từ env; giá trị lạ thì ném lỗi ngay lúc khởi động thay vì âm thầm rơi về provider khác.
export function resolveEmbeddingProvider(
  env: NodeJS.ProcessEnv = process.env,
): EmbeddingProvider {
  const raw = (env.EMBEDDING_PROVIDER ?? "").trim().toLowerCase();
  if (!raw) return env.LLM_PROVIDER === "mock" ? "mock" : "ollama";
  if ((SUPPORTED_PROVIDERS as readonly string[]).includes(raw)) {
    return raw as EmbeddingProvider;
  }
  throw new Error(
    `Unsupported EMBEDDING_PROVIDER "${raw}". Expected one of: ${SUPPORTED_PROVIDERS.join(", ")}.`,
  );
}

export function resolveBedrockEmbeddingModel(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return env.BEDROCK_EMBEDDING_MODEL || "cohere.embed-multilingual-v3";
}

// Số chiều = KNOWLEDGE_VECTOR_SIZE nếu có, không thì mặc định theo provider. Với Bedrock, nếu model có số chiều cố định
// mà cấu hình lệch thì lỗi ngay lúc khởi động (kiểm tra sớm hơn là để vector bị từ chối lúc ghi).
export function resolveEmbeddingVectorSize(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const provider = resolveEmbeddingProvider(env);
  const raw = env.KNOWLEDGE_VECTOR_SIZE;
  const size =
    raw === undefined || raw.trim() === ""
      ? DEFAULT_DIMENSION_BY_PROVIDER[provider]
      : Number.parseInt(raw, 10);

  if (!Number.isInteger(size) || size <= 0) {
    throw new Error(
      `KNOWLEDGE_VECTOR_SIZE must be a positive integer, got "${raw}".`,
    );
  }

  if (provider === "bedrock") {
    const model = resolveBedrockEmbeddingModel(env);
    const fixed = FIXED_DIMENSION_BY_BEDROCK_MODEL[model];
    if (fixed !== undefined && fixed !== size) {
      // Lệch kích thước ở đây không thể chạy được: mọi vector model trả về đều
      // bị collection dựng theo giá trị cấu hình từ chối.
      throw new Error(
        `KNOWLEDGE_VECTOR_SIZE=${size} does not match ${model}, which always returns ${fixed} dimensions.`,
      );
    }
  }

  return size;
}

export const EMBEDDING_PROVIDER: EmbeddingProvider = resolveEmbeddingProvider();
export const EMBEDDING_VECTOR_SIZE: number = resolveEmbeddingVectorSize();

// Lỗi khi vector nhận được có số chiều khác với số chiều đã cấu hình.
export class EmbeddingDimensionError extends Error {
  constructor(
    readonly actual: number,
    readonly expected: number,
  ) {
    super(
      `Embedding has ${actual} dimensions but ${expected} are configured (KNOWLEDGE_VECTOR_SIZE). Refusing to use it so vectors of different sizes never reach the same Qdrant collection.`,
    );
    this.name = "EmbeddingDimensionError";
  }
}

// Chặn vector sai kích thước trước khi chạm vector store (mặc định so với EMBEDDING_VECTOR_SIZE).
export function assertEmbeddingDimension(
  vector: readonly number[],
  expected: number = EMBEDDING_VECTOR_SIZE,
): void {
  if (vector.length !== expected) {
    throw new EmbeddingDimensionError(vector.length, expected);
  }
}
