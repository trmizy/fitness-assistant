/**
 * Hàm embedding dùng chung cho các script seed/ingest.
 *
 * 2026-10-26: lần ingest Bedrock (Cohere) đầu tiên gửi song song 20 request một-văn-bản và bị throttle
 * (HTTP 429 ThrottlingException) sau ~240 dòng, làm hỏng cả lượt chạy. Cohere Embed trên Bedrock nhận tối đa 96 văn bản mỗi
 * request, nên trên Bedrock cả một lô được gửi trong MỘT request, và mọi lần bị throttle đều được thử lại với back-off luỹ thừa.
 * Ollama / mock giữ nguyên đường đi từng văn bản.
 */
import { EMBEDDING_PROVIDER, assertEmbeddingDimension } from "../../services/embedding-config";
import { embedTextsWithCohere } from "../../services/bedrock.client";
import { llmService } from "../../services/llm.service";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Nhận diện lỗi bị giới hạn tốc độ (HTTP 429 hoặc nội dung throttle/too many requests), kể cả khi nằm trong `cause` lồng nhau.
export function isThrottleError(err: unknown): boolean {
  const e = err as { name?: string; message?: string; status?: number; $metadata?: { httpStatusCode?: number }; cause?: unknown } | null;
  if (!e) return false;
  if (e.$metadata?.httpStatusCode === 429 || e.status === 429) return true;
  if (/throttl|too many requests|rate exceeded/i.test(`${e.name ?? ""} ${e.message ?? ""}`)) return true;
  return e.cause ? isThrottleError(e.cause) : false;
}

/**
 * Chỉ thử lại lỗi throttle (lỗi khác là lỗi thật và ném ngay). Tối đa 8 lần; thời gian chờ nhân đôi mỗi lần,
 * bắt đầu 1.5 giây và trần 60 giây.
 */
export async function withThrottleBackoff<T>(fn: () => Promise<T>, maxAttempts = 8): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      if (!isThrottleError(err) || attempt >= maxAttempts) throw err;
      const waitMs = Math.min(60_000, 1500 * 2 ** (attempt - 1));
      console.warn(`  throttled by the embedding service - waiting ${Math.round(waitMs / 1000)}s (attempt ${attempt}/${maxAttempts})`);
      await sleep(waitMs);
    }
  }
}

/** Số dòng mỗi lô: một request Cohere mang cả lô (tối đa 96, dùng 64 để có biên); Ollama giữ 20 như ban đầu. */
export const EMBED_BATCH_SIZE = EMBEDDING_PROVIDER === "bedrock" ? 64 : 20;

/** Embed các document sẽ được lưu (inputType "search_document", khác với "search_query" lúc truy vấn). Thứ tự kết quả khớp với `texts`. */
export async function embedDocuments(texts: string[]): Promise<number[][]> {
  if (EMBEDDING_PROVIDER === "bedrock") {
    const vectors = await withThrottleBackoff(() => embedTextsWithCohere(texts, "search_document", { timeoutMs: 60_000 }));
    vectors.forEach((v) => assertEmbeddingDimension(v));
    return vectors;
  }
  return Promise.all(
    texts.map((text) =>
      withThrottleBackoff(() => llmService.generateEmbedding(text, { inputType: "search_document", timeoutMs: 30_000 })),
    ),
  );
}

/** Biến thể một văn bản cho các script embed từng chunk một. */
export async function embedDocument(text: string): Promise<number[]> {
  return withThrottleBackoff(() => llmService.generateEmbedding(text, { inputType: "search_document", timeoutMs: 30_000 }));
}
