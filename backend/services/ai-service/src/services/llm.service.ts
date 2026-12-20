import Anthropic from "@anthropic-ai/sdk";
import axios, { AxiosError } from "axios";
import { logger } from "@gym-coach/shared";
import type { LLMResponse } from "../models/ai.models";
import { LlmError } from "../errors/api-error";
import { currentClientRequestId } from "./request-identity";
import { emptyPiiCounts, piiRedactionEnabled, redactPii, totalPii } from "../llm/pii-redaction";
import {
  BEDROCK_CHAT_MODEL,
  BEDROCK_EMBEDDING_MODEL,
  BEDROCK_REGION,
  BedrockRefusalError,
  BedrockTimeoutError,
  converseText,
  embedTextsWithCohere,
} from "./bedrock.client";
import {
  EMBEDDING_PROVIDER,
  EMBEDDING_VECTOR_SIZE,
  assertEmbeddingDimension,
  type EmbeddingInputType,
} from "./embedding-config";

// ollama (mặc định) | anthropic | bedrock | mock | giá trị khác -> API tương thích OpenAI /v1/chat/completions tại LLM_BASE_URL.
/**
 * R1: vì sao gọi model. SEMANTIC_ROUTING = xếp một lượt mà router xác định để UNKNOWN; RECOMMENDATION_NARRATION = diễn đạt một đề xuất xác định đã chọn; GENERAL_QA = trả lời câu hỏi chung; GENERATION = sinh có cấu trúc khác; OTHER = chưa phân loại.
 */
export type LlmCallPurpose = "SEMANTIC_ROUTING" | "RECOMMENDATION_NARRATION" | "GENERAL_QA" | "GENERATION" | "OTHER";
export interface LlmCallOpts {
  responseFormat?: "json" | "text";
  timeoutMs?: number;
  temperature?: number;
  numPredict?: number;
  purpose?: LlmCallPurpose;
  /**
   * V2.3A.7: tách tường minh vai system/user. Khi đặt, `prompt` được gửi nguyên làm lượt user và `systemPrompt` thành lượt/khối system cho mọi nhánh provider, bỏ qua hoàn toàn việc đoán chuỗi con "Câu hỏi của user:" mong manh của buildOllamaMessages() cho lần gọi này. Nơi gọi bỏ qua nó giữ đúng hành vi đoán chuỗi cũ
   * (tương thích ngược theo cấu trúc: xem docs/ai-training/qwen4b-v2-3a7-production-semantic-contract-alignment-implementation.md).
   */
  systemPrompt?: string;
}

export const LLM_PROVIDER = process.env.LLM_PROVIDER || "ollama";
const LLM_BASE_URL = process.env.LLM_BASE_URL || "http://localhost:11434";
const DEFAULT_LLM_MODEL_BY_PROVIDER: Record<string, string> = {
  ollama: "qwen3:4b-instruct-2507-q4_K_M",
  anthropic: "claude-sonnet-5",
};
/**
 * Id model thực sự gửi cho provider. Trên Bedrock luôn là BEDROCK_CHAT_MODEL và LLM_MODEL bị bỏ qua, nên thẻ Ollama còn trong file .env/compose dùng chung (ví dụ "qwen3:4b-instruct-2507-q4_K_M") không bao giờ tới Bedrock làm model id.
 */
export const LLM_MODEL =
  LLM_PROVIDER === "bedrock"
    ? BEDROCK_CHAT_MODEL
    : process.env.LLM_MODEL ||
      DEFAULT_LLM_MODEL_BY_PROVIDER[LLM_PROVIDER] ||
      "qwen3:4b-instruct-2507-q4_K_M";

// Embedding được chọn độc lập với chat bằng EMBEDDING_PROVIDER (xem embedding-config.ts): Bedrock Cohere Embed trên AWS, Ollama /api/embeddings tại LLM_BASE_URL khi dev local. Với LLM_PROVIDER=bedrock và EMBEDDING_PROVIDER=bedrock, không có gì trong file này liên hệ LLM_BASE_URL.
let anthropicClient: Anthropic | undefined;
function getAnthropicClient(): Anthropic {
  if (!anthropicClient) {
    anthropicClient = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  }
  return anthropicClient;
}

function buildAnthropicRequest(
  prompt: string,
  responseFormat?: "json" | "text",
  explicitSystemPrompt?: string,
): { system?: string; messages: Anthropic.MessageParam[] } {
  // V2.3A.7: systemPrompt tường minh (LlmCallOpts.systemPrompt) luôn thắng và bỏ qua việc đoán chuỗi của buildOllamaMessages(): xem doc của nó. Prompt không có (mọi nơi gọi trước task này) giữ đúng hành vi cũ.
  let system: string | undefined;
  let userContent: string;
  if (typeof explicitSystemPrompt === "string") {
    system = explicitSystemPrompt;
    userContent = prompt;
  } else {
    const split = buildOllamaMessages(prompt);
    const systemMessage = split.find((m) => m.role === "system");
    const userMessage = split.find((m) => m.role === "user") ?? split[0];
    system = systemMessage?.content;
    userContent = userMessage.content;
  }
  if (responseFormat === "json") {
    const jsonInstruction =
      "Respond with valid JSON only — no prose, no markdown code fences, no explanation.";
    system = system ? `${system}\n\n${jsonInstruction}` : jsonInstruction;
  }

  return {
    system,
    messages: [{ role: "user", content: userContent }],
  };
}
export const EMBEDDING_MODEL =
  EMBEDDING_PROVIDER === "bedrock"
    ? BEDROCK_EMBEDDING_MODEL
    : process.env.EMBEDDING_MODEL || "nomic-embed-text";
// Vector giả theo kích thước đã cấu hình, để test chạy cùng guard kích thước như production.
const MOCK_EMBEDDING_DIM = EMBEDDING_VECTOR_SIZE;
const DEFAULT_EMBEDDING_TIMEOUT_MS = readPositiveIntEnv(
  "EMBEDDING_TIMEOUT_MS",
  8000,
);
const DEFAULT_LLM_TIMEOUT_MS = readPositiveIntEnv("LLM_TIMEOUT_MS", 60000);

function readPositiveIntEnv(name: string, fallback: number): number {
  const value = Number.parseInt(process.env[name] || "", 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function sanitizeLlmError(err: unknown): Record<string, unknown> {
  if (err instanceof AxiosError) {
    const data = err.response?.data;
    const responseBody =
      typeof data === "string"
        ? data.slice(0, 500)
        : data
          ? JSON.stringify(data).slice(0, 500)
          : undefined;
    return {
      name: err.name,
      message: err.message,
      code: err.code,
      status: err.response?.status,
      method: err.config?.method,
      url: err.config?.url,
      timeout: err.config?.timeout,
      responseBody,
    };
  }

  if (err instanceof Error) {
    // Lỗi AWS SDK (Bedrock) mang HTTP status và request id trong $metadata: cần để chẩn đoán AccessDenied/Throttling, không bao giờ là bí mật.
    const metadata = (
      err as { $metadata?: { httpStatusCode?: number; requestId?: string } }
    ).$metadata;
    return {
      name: err.name,
      message: err.message,
      ...(metadata
        ? { status: metadata.httpStatusCode, requestId: metadata.requestId }
        : {}),
    };
  }

  return { message: String(err) };
}

function safeLlmUrl(): string {
  try {
    const url = new URL(LLM_BASE_URL);
    url.username = "";
    url.password = "";
    return url.toString().replace(/\/$/, "");
  } catch {
    return LLM_BASE_URL.replace(/\/\/[^/@]+@/, "//***@");
  }
}

function isAxiosTimeout(err: unknown): boolean {
  return (
    err instanceof AxiosError &&
    (err.code === "ECONNABORTED" || /timeout/i.test(err.message))
  );
}

function normalizeModelName(value: unknown): string {
  return String(value || "").trim();
}

function modelNameMatches(actual: unknown, expected: string): boolean {
  const actualName = normalizeModelName(actual);
  const expectedName = normalizeModelName(expected);
  if (!actualName || !expectedName) return false;
  return (
    actualName === expectedName ||
    actualName === `${expectedName}:latest` ||
    `${actualName}:latest` === expectedName
  );
}

export function buildOllamaMessages(
  prompt: string,
): Array<{ role: string; content: string }> {
  const systemEnd = prompt.indexOf("Câu hỏi của user:");
  const hasSystemSplit = systemEnd > 0;

  return hasSystemSplit
    ? [
        { role: "system", content: prompt.slice(0, systemEnd).trim() },
        { role: "user", content: prompt.slice(systemEnd).trim() },
      ]
    : [{ role: "user", content: prompt }];
}

async function emitTextInChunks(
  text: string,
  onToken: (token: string) => void | Promise<void>,
  chunkSize = 6,
) {
  for (let i = 0; i < text.length; i += chunkSize) {
    await onToken(text.slice(i, i + chunkSize));
  }
}

function mockEmbedding(text: string): number[] {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }

  return Array.from({ length: MOCK_EMBEDDING_DIM }, (_, index) => {
    hash ^= index + 0x9e3779b9;
    hash = Math.imul(hash, 16777619);
    return ((hash >>> 0) % 2000) / 1000 - 1;
  });
}

function mockCompletion(
  prompt: string,
  responseFormat?: "json" | "text",
): string {
  if (responseFormat === "json") {
    return JSON.stringify({
      goal: "test plan",
      durationWeeks: 4,
      daysPerWeek: 3,
      weeklySchedule: [],
      progressionNotes: ["Use conservative progression in test mode."],
      recoveryNotes: ["Prioritize sleep and recovery."],
      nutritionSummary: "Use adequate protein and hydration.",
    });
  }

  if (/workout|exercise|tap|lich/i.test(prompt)) {
    return "Mock AI response: use a conservative training plan with clear sets, reps, rest, and recovery notes.";
  }

  return "Mock AI response: use retrieved context when relevant and keep the answer concise.";
}

export type LlmHealthStatus = {
  llmAvailable: boolean;
  llmProvider: string;
  llmUrl: string;
  model: string;
  embeddingModel: string;
  checkedAt: string;
  error?: string;
};

export type ChatToolCall = {
  id?: string;
  function: { name: string; arguments: Record<string, unknown> };
};

export type ChatMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_calls?: ChatToolCall[];
};

export type ChatToolDefinition = {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
};

export type ChatCompletionResult = {
  message: ChatMessage;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
};

export const llmService = {
  async getHealthStatus(timeoutMs = 3000): Promise<LlmHealthStatus> {
    const base = safeLlmUrl();
    const checkedAt = new Date().toISOString();

    try {
      if (LLM_PROVIDER === "mock") {
        return {
          llmAvailable: true,
          llmProvider: LLM_PROVIDER,
          llmUrl: "mock://local",
          model: LLM_MODEL,
          embeddingModel: EMBEDDING_MODEL,
          checkedAt,
        };
      }

      if (LLM_PROVIDER === "anthropic") {
        // Cố ý không gọi Anthropic thật: health check này chạy theo chu kỳ ngắn (Docker healthcheck) và lời gọi thật sẽ đốt token tính phí liên tục. Chỉ cần có cấu hình là tín hiệu thực tế.
        const hasKey = Boolean(process.env.ANTHROPIC_API_KEY);
        return {
          llmAvailable: hasKey,
          llmProvider: LLM_PROVIDER,
          llmUrl: "https://api.anthropic.com",
          model: LLM_MODEL,
          embeddingModel: EMBEDDING_MODEL,
          checkedAt,
          ...(hasKey ? {} : { error: "ANTHROPIC_API_KEY is not set" }),
        };
      }

      if (LLM_PROVIDER === "bedrock") {
        // Cùng lý do với nhánh anthropic: không gọi live tính phí theo chu kỳ health-check. Cũng không có key để tìm: credential là role thực thi Lambda, nên có model và region đã cấu hình là tín hiệu thực tế.
        return {
          llmAvailable: Boolean(BEDROCK_CHAT_MODEL && BEDROCK_REGION),
          llmProvider: LLM_PROVIDER,
          llmUrl: `bedrock://${BEDROCK_REGION}`,
          model: LLM_MODEL,
          embeddingModel: EMBEDDING_MODEL,
          checkedAt,
        };
      }

      if (LLM_PROVIDER === "ollama") {
        const response = await axios.get(`${LLM_BASE_URL}/api/tags`, {
          timeout: timeoutMs,
        });
        const models = Array.isArray(response.data?.models)
          ? response.data.models
          : [];
        const hasChatModel = models.some((item: any) =>
          [item?.name, item?.model].some((name) =>
            modelNameMatches(name, LLM_MODEL),
          ),
        );
        // Chỉ đòi model embedding của Ollama khi Ollama thật sự là provider embedding (nó có thể là Bedrock trong khi chat vẫn ở Ollama).
        const hasEmbeddingModel = EMBEDDING_PROVIDER !== "ollama" || models.some((item: any) =>
          [item?.name, item?.model].some((name) =>
            modelNameMatches(name, EMBEDDING_MODEL),
          ),
        );

        return {
          llmAvailable: hasChatModel && hasEmbeddingModel,
          llmProvider: LLM_PROVIDER,
          llmUrl: base,
          model: LLM_MODEL,
          embeddingModel: EMBEDDING_MODEL,
          checkedAt,
          ...(!hasChatModel || !hasEmbeddingModel
            ? {
                error: `Missing model(s): ${[!hasChatModel ? LLM_MODEL : null, !hasEmbeddingModel ? EMBEDDING_MODEL : null].filter(Boolean).join(", ")}`,
              }
            : {}),
        };
      }

      await axios.get(`${LLM_BASE_URL}/v1/models`, { timeout: timeoutMs });
      return {
        llmAvailable: true,
        llmProvider: LLM_PROVIDER,
        llmUrl: base,
        model: LLM_MODEL,
        embeddingModel: EMBEDDING_MODEL,
        checkedAt,
      };
    } catch (err) {
      const detail = err instanceof AxiosError ? err.message : String(err);
      return {
        llmAvailable: false,
        llmProvider: LLM_PROVIDER,
        llmUrl: base,
        model: LLM_MODEL,
        embeddingModel: EMBEDDING_MODEL,
        checkedAt,
        error: detail,
      };
    }
  },

  async generateEmbedding(
    text: string,
    opts?: {
      timeoutMs?: number;
      /**
       * Vector dùng để làm gì. Cohere Embed mã hoá tài liệu lưu và câu truy vấn khác nhau, và chất lượng truy xuất phụ thuộc việc dùng đúng phía: "search_document" cho mọi thứ ghi vào Qdrant, "search_query" cho mọi thứ dùng để tìm trong Qdrant. Ollama và mock bỏ qua. Mặc định "search_document".
       */
      inputType?: EmbeddingInputType;
    },
  ): Promise<number[]> {
    if (EMBEDDING_PROVIDER === "mock") {
      return mockEmbedding(text);
    }

    if (EMBEDDING_PROVIDER === "bedrock") {
      try {
        // A search query is the user's own text leaving for Bedrock: strip direct identifiers.
        // Stored documents (search_document) are left exactly as ingested so vectors stay stable.
        const inputType = opts?.inputType ?? "search_document";
        const outgoing =
          inputType === "search_query" && piiRedactionEnabled() ? redactPii(text).text : text;
        const [vector] = await embedTextsWithCohere(
          [outgoing],
          inputType,
          { timeoutMs: opts?.timeoutMs ?? DEFAULT_EMBEDDING_TIMEOUT_MS },
        );
        assertEmbeddingDimension(vector);
        return vector;
      } catch (err) {
        logger.error(
          {
            err: sanitizeLlmError(err),
            embeddingProvider: EMBEDDING_PROVIDER,
            embeddingModel: EMBEDDING_MODEL,
            region: BEDROCK_REGION,
          },
          "Embedding generation failed",
        );
        throw new LlmError(
          err instanceof BedrockTimeoutError
            ? `Embedding generation timed out (Bedrock ${EMBEDDING_MODEL})`
            : `Embedding generation failed: ${err instanceof Error ? err.message : String(err)}`,
          err instanceof Error ? err : undefined,
        );
      }
    }

    try {
      const model = EMBEDDING_MODEL;

      try {
        const response = await axios.post(
          `${LLM_BASE_URL}/api/embeddings`,
          {
            model,
            prompt: text,
          },
          { timeout: opts?.timeoutMs ?? DEFAULT_EMBEDDING_TIMEOUT_MS },
        );
        return response.data.embedding as number[];
      } catch (err) {
        // Bản Ollama mới dùng /api/embed thay cho /api/embeddings.
        const is404 = err instanceof AxiosError && err.response?.status === 404;
        if (!is404) throw err;

        const response = await axios.post(
          `${LLM_BASE_URL}/api/embed`,
          {
            model,
            input: text,
          },
          { timeout: opts?.timeoutMs ?? DEFAULT_EMBEDDING_TIMEOUT_MS },
        );

        const embeddings = response.data?.embeddings as number[][] | undefined;
        const embedding = response.data?.embedding as number[] | undefined;
        const vector = embeddings?.[0] ?? embedding;

        if (!vector || !Array.isArray(vector)) {
          throw new Error("Invalid embedding response from LLM provider");
        }
        return vector;
      }
    } catch (err) {
      const msg = err instanceof AxiosError ? err.message : String(err);
      throw new LlmError(
        `Embedding generation failed: ${msg}`,
        err instanceof Error ? err : undefined,
      );
    }
  },

  /**
   * Gọi provider LLM đã cấu hình.
   * @throws {LlmError} khi provider không tới được hoặc trả lỗi. Nơi gọi KHÔNG được lộ hay lưu LlmError.message làm nội dung hội thoại hiển thị cho người dùng.
   */
  /**
   * Wrapper telemetry R1: một dòng có cấu trúc cho mỗi lần gọi model. Ghi MỤC ĐÍCH lời gọi, provider, model, timeout, độ trễ và kết quả. Không bao giờ log prompt, câu trả lời hay text của người dùng. Hành vi giống hệt callLLMCore.
   */
  async callLLM(prompt: string, opts?: LlmCallOpts): Promise<LLMResponse> {
    const started = Date.now();
    const purpose: LlmCallPurpose = opts?.purpose ?? "OTHER";
    const timeoutMs = opts?.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS;
    try {
      const r = await this.callLLMCore(prompt, opts);
      logger.info({ callPurpose: purpose, provider: LLM_PROVIDER, model: LLM_MODEL, timeoutMs, latencyMs: Date.now() - started, outcome: "ok", promptTokens: r.promptTokens, completionTokens: r.completionTokens, clientRequestId: currentClientRequestId() }, "llm_call");
      return r;
    } catch (err) {
      const name = (err as { name?: string })?.name ?? "Error";
      const message = (err as Error)?.message ?? "";
      const outcome = /timeout|timedout|aborted|ETIMEDOUT/i.test(`${name} ${message}`) ? "timeout" : "error";
      logger.warn({ callPurpose: purpose, provider: LLM_PROVIDER, model: LLM_MODEL, timeoutMs, latencyMs: Date.now() - started, outcome, errorName: name, clientRequestId: currentClientRequestId() }, "llm_call");
      throw err;
    }
  },

  async callLLMCore(
    prompt: string,
    opts?: LlmCallOpts,
  ): Promise<LLMResponse> {
    try {
      if (LLM_PROVIDER === "mock") {
        const answer = mockCompletion(prompt, opts?.responseFormat);
        const promptTokens = Math.ceil(prompt.length / 4);
        const completionTokens = Math.ceil(answer.length / 4);
        return {
          answer,
          promptTokens,
          completionTokens,
          totalTokens: promptTokens + completionTokens,
        };
      }

      // Cloud providers only (Ollama runs on our own host): remove direct identifiers (email,
      // phone, ID-card and bank-card numbers) from everything sent — the user's text is embedded
      // in `prompt`, and some callers also put it in `systemPrompt`. Only counts are logged.
      if ((LLM_PROVIDER === "anthropic" || LLM_PROVIDER === "bedrock") && piiRedactionEnabled()) {
        const counts = emptyPiiCounts();
        prompt = redactPii(prompt, counts).text;
        if (typeof opts?.systemPrompt === "string") {
          opts = { ...opts, systemPrompt: redactPii(opts.systemPrompt, counts).text };
        }
        if (totalPii(counts) > 0) {
          logger.info({ piiRedacted: counts, provider: LLM_PROVIDER, clientRequestId: currentClientRequestId() }, "llm_pii_redacted");
        }
      }

      if (LLM_PROVIDER === "anthropic") {
        const { system, messages } = buildAnthropicRequest(
          prompt,
          opts?.responseFormat,
          opts?.systemPrompt,
        );
        // Lỗi thật tìm thấy trực tiếp: một số nơi gọi (ví dụ callLlmJson với numPredict: 900 của roadmap-draft.service.ts) chỉnh ngân sách token cho model Ollama nhỏ cục bộ, nơi con số đó dư dả. Truyền thẳng làm max_tokens của Anthropic, cùng ngân sách đó lặng lẽ cắt cụt Claude giữa chừng sinh: đã xác nhận
        // trực tiếp là "No JSON object found in LLM response" (câu trả lời rỗng/cụt dù completionTokens có thật). numPredict tường minh của nơi gọi chỉ được tôn trọng làm SÀN ở đây, không bao giờ là trần có thể thấp hơn nhu cầu thực của việc sinh JSON/text trên provider này: nơi gọi Ollama không bị ảnh hưởng (nhánh này chỉ chạy khi LLM_PROVIDER === "anthropic").
        const anthropicFloor = opts?.responseFormat === "json" ? 2048 : 1024;
        const response = await getAnthropicClient().messages.create({
          model: LLM_MODEL,
          max_tokens: Math.max(opts?.numPredict ?? 0, anthropicFloor),
          // Tham số lấy mẫu (temperature/top_p) không được model Claude hiện tại chấp nhận: điều khiển đầu ra bằng prompt.
          system,
          messages,
        });

        // Định nghĩa kiểu của SDK đã ghim có trước lý do dừng "refusal"; ép kiểu để vẫn kiểm, để việc từ chối vì an toàn hiện thành lỗi thay vì lặng lẽ trả nội dung rỗng/dở.
        if ((response.stop_reason as string) === "refusal") {
          throw new LlmError(
            "Anthropic declined to answer this request (safety refusal).",
          );
        }

        const textBlock = response.content.find((b) => b.type === "text");
        const answer =
          textBlock && textBlock.type === "text" ? textBlock.text : "";

        return {
          answer,
          promptTokens: response.usage.input_tokens,
          completionTokens: response.usage.output_tokens,
          totalTokens:
            response.usage.input_tokens + response.usage.output_tokens,
        };
      }

      if (LLM_PROVIDER === "bedrock") {
        const { system, messages } = buildAnthropicRequest(
          prompt,
          opts?.responseFormat,
          opts?.systemPrompt,
        );
        const userContent = messages[0]?.content;
        // Cùng quy tắc ngân sách token như nhánh anthropic ở trên: numPredict của nơi gọi là sàn, không bao giờ là trần cắt Bedrock/Nova giữa JSON. Temperature được chuyển tiếp khi nơi gọi cung cấp.
        const bedrockFloor = opts?.responseFormat === "json" ? 2048 : 1024;
        const result = await converseText({
          system,
          userText: typeof userContent === "string" ? userContent : prompt,
          maxTokens: Math.max(opts?.numPredict ?? 0, bedrockFloor),
          temperature: opts?.temperature,
          timeoutMs: opts?.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS,
        });
        return {
          answer: result.text,
          promptTokens: result.inputTokens,
          completionTokens: result.outputTokens,
          totalTokens: result.inputTokens + result.outputTokens,
        };
      }

      if (LLM_PROVIDER === "ollama") {
        // Dùng /api/chat (dạng chat) để làm theo chỉ dẫn tốt hơn. Prompt được tách thành tin nhắn system (luật) và tin nhắn user (câu hỏi + ngữ cảnh).
        const payload: any = {
          model: LLM_MODEL,
          // V2.3A.7: an explicit systemPrompt always wins over the brittle
          // "Câu hỏi của user:" substring-sniffing in buildOllamaMessages().
          messages:
            typeof opts?.systemPrompt === "string"
              ? [
                  { role: "system", content: opts.systemPrompt },
                  { role: "user", content: prompt },
                ]
              : buildOllamaMessages(prompt),
          stream: false,
          options: {
            num_ctx:
              opts?.responseFormat === "json"
                ? readPositiveIntEnv("LLM_JSON_NUM_CTX", 8192)
                : readPositiveIntEnv("LLM_NUM_CTX", 8192),
            num_predict:
              opts?.numPredict ??
              (opts?.responseFormat === "json" ? 2048 : 1024),
          },
        };

        // Thêm tuỳ chọn temperature nếu có (nên thấp cho JSON có cấu trúc)
        if (typeof opts?.temperature === "number") {
          // Giữ trong options; provider dùng cho việc lấy mẫu.
          payload.options.temperature = opts.temperature;
        }

        // Nếu nơi gọi yêu cầu tường minh chế độ JSON/format cho Ollama thì đặt `format` cấp trên cùng.
        if (opts?.responseFormat === "json") {
          // Dùng `format` cấp trên cùng vì Ollama mong đợi đầu ra có cấu trúc ở đó.
          payload.format = "json";
        }

        const response = await axios.post(`${LLM_BASE_URL}/api/chat`, payload, {
          timeout: opts?.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS,
        });
        return {
          answer: (response.data.message?.content as string) || "",
          promptTokens: (response.data.prompt_eval_count as number) || 0,
          completionTokens: (response.data.eval_count as number) || 0,
          totalTokens:
            ((response.data.prompt_eval_count as number) || 0) +
            ((response.data.eval_count as number) || 0),
        };
      }

      // API tương thích OpenAI (LM Studio, vllm, OpenAI, ...)
      const response = await axios.post(
        `${LLM_BASE_URL}/v1/chat/completions`,
        { model: LLM_MODEL, messages: [{ role: "user", content: prompt }] },
        {
          headers: { "Content-Type": "application/json" },
          timeout: opts?.timeoutMs ?? 300000,
        },
      );
      const usage = (response.data.usage || {}) as Record<string, number>;
      return {
        answer: (response.data.choices[0]?.message?.content as string) || "",
        promptTokens: usage.prompt_tokens || 0,
        completionTokens: usage.completion_tokens || 0,
        totalTokens: usage.total_tokens || 0,
      };
    } catch (err) {
      const cause = err instanceof Error ? err : undefined;

      if (LLM_PROVIDER === "bedrock") {
        logger.error(
          {
            err: sanitizeLlmError(err),
            llmProvider: LLM_PROVIDER,
            model: LLM_MODEL,
            region: BEDROCK_REGION,
          },
          "LLM call failed",
        );
        // Chữ "timed out" là then chốt: isRecoverablePlanLlmTimeout của ai.worker.ts khớp /timed out|timeout/ để khôi phục bằng plan catalog xác định.
        throw new LlmError(
          err instanceof BedrockTimeoutError
            ? `LLM provider timed out (Bedrock ${LLM_MODEL} in ${BEDROCK_REGION}). The model may be overloaded or the prompt is too large.`
            : err instanceof BedrockRefusalError
              ? `Bedrock declined to answer this request (${err.stopReason}).`
              : `LLM call failed: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`,
          cause,
        );
      }

      const isConnection =
        err instanceof AxiosError && !err.response && !isAxiosTimeout(err);
      const isTimeout = isAxiosTimeout(err);
      const detail = err instanceof AxiosError ? err.message : String(err);

      logger.error(
        {
          err: sanitizeLlmError(err),
          llmProvider: LLM_PROVIDER,
          llmBaseUrl: safeLlmUrl(),
        },
        "LLM call failed",
      );

      throw new LlmError(
        isConnection
          ? `LLM provider unreachable at ${LLM_BASE_URL}. Is ${LLM_PROVIDER} running?`
          : isTimeout
            ? `LLM provider timed out at ${LLM_BASE_URL}. The model may be overloaded or the prompt is too large.`
            : `LLM call failed: ${detail}`,
        cause,
      );
    }
  },

  /**
   * Lời gọi chat mức thấp cho vòng tool-calling: gửi mảng `messages` tường minh (thay vì tách một chuỗi prompt) và tuỳ chọn quảng bá `tools`. Trả tin nhắn assistant thô, có thể mang `tool_calls` với `content` rỗng thay vì câu trả lời text.
   * Chỉ Ollama; không nối vào provider mock/OpenAI-compatible vì tool-calling là tuỳ chọn và chỉ được dùng với model thật.
   */
  async callLLMChat(
    messages: ChatMessage[],
    opts?: {
      tools?: ChatToolDefinition[];
      timeoutMs?: number;
      temperature?: number;
      numPredict?: number;
    },
  ): Promise<ChatCompletionResult> {
    if (LLM_PROVIDER !== "ollama") {
      throw new LlmError(
        `callLLMChat (tool-calling) is only supported for LLM_PROVIDER=ollama, got "${LLM_PROVIDER}"`,
      );
    }

    try {
      const payload: any = {
        model: LLM_MODEL,
        messages,
        stream: false,
        options: {
          num_ctx: readPositiveIntEnv("LLM_NUM_CTX", 8192),
          num_predict: opts?.numPredict ?? 1024,
        },
      };
      if (opts?.tools?.length) payload.tools = opts.tools;
      if (typeof opts?.temperature === "number") {
        payload.options.temperature = opts.temperature;
      }

      const response = await axios.post(`${LLM_BASE_URL}/api/chat`, payload, {
        timeout: opts?.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS,
      });
      const msg = response.data.message || {};
      return {
        message: {
          role: "assistant",
          content: typeof msg.content === "string" ? msg.content : "",
          tool_calls: Array.isArray(msg.tool_calls)
            ? msg.tool_calls
            : undefined,
        },
        promptTokens: (response.data.prompt_eval_count as number) || 0,
        completionTokens: (response.data.eval_count as number) || 0,
        totalTokens:
          ((response.data.prompt_eval_count as number) || 0) +
          ((response.data.eval_count as number) || 0),
      };
    } catch (err) {
      const cause = err instanceof Error ? err : undefined;
      const detail = err instanceof AxiosError ? err.message : String(err);
      logger.error(
        { err: sanitizeLlmError(err), llmProvider: LLM_PROVIDER },
        "LLM tool-call chat failed",
      );
      throw new LlmError(`LLM tool-call chat failed: ${detail}`, cause);
    }
  },

  async callLLMStream(
    prompt: string,
    opts: {
      responseFormat?: "json" | "text";
      timeoutMs?: number;
      temperature?: number;
      numPredict?: number;
      messages?: ChatMessage[];
      tools?: ChatToolDefinition[];
      onToken: (token: string) => void | Promise<void>;
    },
  ): Promise<LLMResponse & { toolCalls?: ChatToolCall[] }> {
    if (LLM_PROVIDER !== "ollama") {
      const response = await this.callLLM(prompt, opts);
      await emitTextInChunks(response.answer, opts.onToken);
      return response;
    }

    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      opts.timeoutMs ?? 120000,
    );
    let answer = "";
    let promptTokens = 0;
    let completionTokens = 0;
    let toolCalls: ChatToolCall[] | undefined;

    try {
      const payload: any = {
        model: LLM_MODEL,
        messages: opts.messages ?? buildOllamaMessages(prompt),
        stream: true,
        options: {
          num_ctx:
            opts.responseFormat === "json"
              ? readPositiveIntEnv("LLM_JSON_NUM_CTX", 8192)
              : readPositiveIntEnv("LLM_NUM_CTX", 8192),
          num_predict:
            opts.numPredict ?? (opts.responseFormat === "json" ? 2048 : 1024),
        },
      };
      if (opts.tools?.length) payload.tools = opts.tools;
      if (typeof opts.temperature === "number") {
        payload.options.temperature = opts.temperature;
      }
      if (opts.responseFormat === "json") {
        payload.format = "json";
      }

      const response = await fetch(`${LLM_BASE_URL}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      if (!response.ok || !response.body) {
        throw new Error(`LLM stream failed with status ${response.status}`);
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;

          let event: any;
          try {
            event = JSON.parse(trimmed);
          } catch {
            continue;
          }

          const token =
            typeof event?.message?.content === "string"
              ? event.message.content
              : typeof event?.response === "string"
                ? event.response
                : "";
          if (token) {
            answer += token;
            await opts.onToken(token);
          }

          if (typeof event?.prompt_eval_count === "number")
            promptTokens = event.prompt_eval_count;
          if (typeof event?.eval_count === "number")
            completionTokens = event.eval_count;
          if (Array.isArray(event?.message?.tool_calls))
            toolCalls = event.message.tool_calls;
        }
      }

      const trailing = buffer.trim();
      if (trailing) {
        try {
          const event = JSON.parse(trailing);
          const token =
            typeof event?.message?.content === "string"
              ? event.message.content
              : typeof event?.response === "string"
                ? event.response
                : "";
          if (token) {
            answer += token;
            await opts.onToken(token);
          }
          if (typeof event?.prompt_eval_count === "number")
            promptTokens = event.prompt_eval_count;
          if (typeof event?.eval_count === "number")
            completionTokens = event.eval_count;
          if (Array.isArray(event?.message?.tool_calls))
            toolCalls = event.message.tool_calls;
        } catch {
          // Bỏ qua các chunk cuối sai dạng.
        }
      }

      return {
        answer,
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
        toolCalls,
      };
    } catch (err) {
      const cause = err instanceof Error ? err : undefined;
      const isAbort = cause?.name === "AbortError";
      const detail = err instanceof Error ? err.message : String(err);

      logger.error(
        { err, llmProvider: LLM_PROVIDER, llmBaseUrl: LLM_BASE_URL },
        "LLM stream failed",
      );

      throw new LlmError(
        isAbort
          ? `LLM provider timed out at ${LLM_BASE_URL}. The model may be overloaded or the prompt is too large.`
          : `LLM stream failed: ${detail}`,
        cause,
      );
    } finally {
      clearTimeout(timeout);
    }
  },
};
