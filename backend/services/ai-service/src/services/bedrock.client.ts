/**
 * Truy cập Amazon Bedrock Runtime cho ai-service: chat Nova (Converse), vision Nova với tool bắt buộc (Converse), và Cohere Embed (InvokeModel).
 *
 * Credential: chuỗi provider mặc định của AWS SDK (trên Lambda là role thực thi của function), TRỪ KHI đặt `BEDROCK_CROSS_ACCOUNT_ROLE_ARN`: khi đó mọi lời gọi Bedrock dùng credential tạm lấy bằng cách assume role đó (xem `getCrossAccountCredentials` bên dưới). Lý do: quota Bedrock on-demand của tài khoản DEV
 * chính cho Nova Pro / Cohere Embed là 0 ở cấp tài khoản và `Adjustable: false` (xác nhận qua `service-quotas list-service-quotas`, 2026-10-18): không phải vấn đề IAM hay phân quyền, mà là trần throughput cứng theo tài khoản, không có đường tăng tự phục vụ. Role nằm ở tài khoản AWS khác có quota thật;
 * không có chỗ nào ở đây đọc access key tĩnh.
 *
 * IAM: Converse và InvokeModel đều được cấp quyền bởi `bedrock:InvokeModel`. Không API streaming nào (ConverseStream / InvokeModelWithResponseStream) được gọi, nên không cần `bedrock:InvokeModelWithResponseStream`.
 *
 * Các hàm dựng request và parse response được export dạng hàm thuần, và lời gọi mạng đi qua `bedrockRuntimeDeps.send`, nên việc tuần tự hoá, parse và hành vi timeout test được mà không cần tài khoản AWS.
 */
import {
  BedrockRuntimeClient,
  ConverseCommand,
  InvokeModelCommand,
  type ConverseCommandInput,
  type ConverseCommandOutput,
  type InvokeModelCommandInput,
  type ToolInputSchema,
} from "@aws-sdk/client-bedrock-runtime";
import { STSClient, AssumeRoleCommand } from "@aws-sdk/client-sts";
import { logger } from "@gym-coach/shared";
import { currentClientRequestId } from "./request-identity";
import {
  resolveBedrockEmbeddingModel,
  type EmbeddingInputType,
} from "./embedding-config";

export const BEDROCK_REGION =
  process.env.BEDROCK_REGION || process.env.AWS_REGION || "ap-southeast-1";
export const BEDROCK_CHAT_MODEL =
  process.env.BEDROCK_CHAT_MODEL || "amazon.nova-pro-v1:0";
export const BEDROCK_VISION_MODEL =
  process.env.BEDROCK_VISION_MODEL || BEDROCK_CHAT_MODEL;
export const BEDROCK_EMBEDDING_MODEL = resolveBedrockEmbeddingModel();

/** Cohere Embed v3 trên Bedrock nhận tối đa 96 văn bản mỗi request. */
export const COHERE_MAX_TEXTS_PER_CALL = 96;
/**
 * Giới hạn ký tự cho mỗi văn bản, áp trước khi gửi. Cohere Embed v3 trên Bedrock từ chối đầu vào dài hơn; chunk của ai-service (≤1200 ký tự + title + tags) và các truy vấn nằm xa dưới mức này, nên chỉ cắt với đầu vào dài bất thường, nơi model dù sao cũng cắt ở ~512 token (`truncate: "END"`).
 */
export const COHERE_MAX_TEXT_CHARS = 2048;

function readPositiveInt(raw: string | undefined, fallback: number): number {
  const value = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * Số lần thử của SDK (1 = không retry) cho chat và embedding. Vision luôn dùng 1, khớp `maxRetries: 0` của đường vision Anthropic trực tiếp.
 */
const DEFAULT_MAX_ATTEMPTS = readPositiveInt(process.env.BEDROCK_MAX_ATTEMPTS, 3);

export class BedrockTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`Bedrock request timed out after ${timeoutMs}ms`);
    this.name = "BedrockTimeoutError";
  }
}

export class BedrockRefusalError extends Error {
  constructor(readonly stopReason: string) {
    super(`Bedrock model stopped without an answer (stopReason: ${stopReason})`);
    this.name = "BedrockRefusalError";
  }
}

export type BedrockCommand = ConverseCommand | InvokeModelCommand;
export type BedrockSendOptions = { abortSignal: AbortSignal; maxAttempts: number };

/**
 * Đọc lúc gọi, không cache thành const cấp module: trên Lambda nó chỉ được đặt một lần cho mỗi môi trường thực thi, và đọc lười tránh phụ thuộc việc biến env đã có trước khi module này nạp lần đầu (liên quan tới test, vốn đặt chúng theo từng case).
 */
function crossAccountRoleArn(): string | undefined {
  return process.env.BEDROCK_CROSS_ACCOUNT_ROLE_ARN || undefined;
}
function crossAccountExternalId(): string | undefined {
  return process.env.BEDROCK_CROSS_ACCOUNT_EXTERNAL_ID || undefined;
}
/** Assume lại trước khi session thật sự hết hạn chừng này, không bao giờ giữa chừng một request. */
const CREDENTIAL_REFRESH_SKEW_MS = 5 * 60 * 1000;

export interface CachedCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  expiration: Date;
}

let cachedCrossAccountCredentials: CachedCredentials | undefined;
const stsClient = new STSClient({ region: BEDROCK_REGION });

/**
 * Điểm chèn transport, cùng mẫu `bedrockRuntimeDeps.send`: test thay `send` để thử logic cache/refresh mà không cần lời gọi STS thật.
 */
export const stsDeps = {
  send(command: AssumeRoleCommand) {
    return stsClient.send(command);
  },
};

/** Cho test ép lần gọi kế assume lại thay vì dùng session đã cache. */
export function resetCrossAccountCredentialsCacheForTests(): void {
  cachedCrossAccountCredentials = undefined;
}

/**
 * Assume `BEDROCK_CROSS_ACCOUNT_ROLE_ARN` và cache kết quả cho tới `CREDENTIAL_REFRESH_SKEW_MS` trước khi hết hạn, để luồng lời gọi Bedrock liên tục không assume lại ở từng request. Cache cấp module: đúng với môi trường thực thi Lambda, được tái sử dụng giữa các lần invoke cho tới khi AWS thu hồi (cold start chỉ assume lại một lần).
 */
export async function getCrossAccountCredentials(): Promise<CachedCredentials> {
  const now = Date.now();
  if (
    cachedCrossAccountCredentials &&
    cachedCrossAccountCredentials.expiration.getTime() - now > CREDENTIAL_REFRESH_SKEW_MS
  ) {
    return cachedCrossAccountCredentials;
  }

  const externalId = crossAccountExternalId();
  const { Credentials } = await stsDeps.send(
    new AssumeRoleCommand({
      RoleArn: crossAccountRoleArn(),
      RoleSessionName: "gymini-ai-service-bedrock",
      ...(externalId ? { ExternalId: externalId } : {}),
    }),
  );
  if (
    !Credentials?.AccessKeyId ||
    !Credentials.SecretAccessKey ||
    !Credentials.SessionToken ||
    !Credentials.Expiration
  ) {
    throw new Error("AssumeRole for BEDROCK_CROSS_ACCOUNT_ROLE_ARN returned incomplete credentials");
  }

  cachedCrossAccountCredentials = {
    accessKeyId: Credentials.AccessKeyId,
    secretAccessKey: Credentials.SecretAccessKey,
    sessionToken: Credentials.SessionToken,
    expiration: Credentials.Expiration,
  };
  return cachedCrossAccountCredentials;
}

const clients = new Map<number, BedrockRuntimeClient>();

function getClient(maxAttempts: number): BedrockRuntimeClient {
  let client = clients.get(maxAttempts);
  if (!client) {
    client = new BedrockRuntimeClient({
      region: BEDROCK_REGION,
      maxAttempts,
      ...(crossAccountRoleArn() ? { credentials: getCrossAccountCredentials } : {}),
    });
    clients.set(maxAttempts, client);
  }
  return client;
}

/** Điểm chèn transport. Test thay `send` để bắt request offline. */
export const bedrockRuntimeDeps = {
  send(command: BedrockCommand, options: BedrockSendOptions): Promise<unknown> {
    return getClient(options.maxAttempts).send(
      command as never,
      { abortSignal: options.abortSignal } as never,
    );
  },
};

/**
 * Ép `timeoutMs` thành hạn chót cứng dù request bên dưới không phản ứng với abort signal, và luôn reject bằng BedrockTimeoutError để nơi gọi phân loại được (ai.worker.ts rơi về plan xác định khi gặp LlmError "timed out").
 */
async function sendWithDeadline<T>(
  command: BedrockCommand,
  timeoutMs: number,
  maxAttempts: number,
): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new BedrockTimeoutError(timeoutMs));
    }, timeoutMs);
  });

  const request = bedrockRuntimeDeps.send(command, {
    abortSignal: controller.signal,
    maxAttempts,
  });
  // Bên thua của cuộc đua không được thành unhandled rejection.
  request.catch(() => undefined);

  try {
    return (await Promise.race([request, deadline])) as T;
  } catch (err) {
    if (controller.signal.aborted && !(err instanceof BedrockTimeoutError)) {
      throw new BedrockTimeoutError(timeoutMs);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

const NO_ANSWER_STOP_REASONS = new Set([
  "content_filtered",
  "guardrail_intervened",
  "refusal",
]);

function assertAnswered(output: ConverseCommandOutput): string {
  const stopReason = String(output.stopReason ?? "");
  if (NO_ANSWER_STOP_REASONS.has(stopReason)) {
    throw new BedrockRefusalError(stopReason);
  }
  return stopReason;
}

// Chat

export interface ConverseTextRequest {
  system?: string;
  userText: string;
  maxTokens: number;
  temperature?: number;
  timeoutMs: number;
  modelId?: string;
}

export interface ConverseTextResult {
  text: string;
  inputTokens: number;
  outputTokens: number;
  stopReason: string;
}

export function buildConverseTextInput(
  req: Omit<ConverseTextRequest, "timeoutMs">,
): ConverseCommandInput {
  const inferenceConfig: NonNullable<ConverseCommandInput["inferenceConfig"]> = {
    maxTokens: req.maxTokens,
  };
  if (typeof req.temperature === "number") {
    inferenceConfig.temperature = req.temperature;
  }

  return {
    modelId: req.modelId ?? BEDROCK_CHAT_MODEL,
    ...(req.system ? { system: [{ text: req.system }] } : {}),
    messages: [{ role: "user", content: [{ text: req.userText }] }],
    inferenceConfig,
  };
}

export function parseConverseText(output: ConverseCommandOutput): ConverseTextResult {
  const stopReason = assertAnswered(output);
  const text = (output.output?.message?.content ?? [])
    .map((block) => (block as { text?: unknown }).text)
    .filter((value): value is string => typeof value === "string")
    .join("");
  return {
    text,
    inputTokens: output.usage?.inputTokens ?? 0,
    outputTokens: output.usage?.outputTokens ?? 0,
    stopReason,
  };
}

export async function converseText(req: ConverseTextRequest): Promise<ConverseTextResult> {
  const output = await sendWithDeadline<ConverseCommandOutput>(
    new ConverseCommand(buildConverseTextInput(req)),
    req.timeoutMs,
    DEFAULT_MAX_ATTEMPTS,
  );
  return parseConverseText(output);
}

// Vision (bắt buộc dùng tool)

export interface ConverseVisionToolRequest {
  image: { mediaType: "image/jpeg" | "image/png"; base64: string };
  text: string;
  toolName: string;
  toolDescription: string;
  inputSchema: Record<string, unknown>;
  maxTokens: number;
  timeoutMs: number;
  modelId?: string;
}

export function buildConverseVisionToolInput(
  req: Omit<ConverseVisionToolRequest, "timeoutMs">,
): ConverseCommandInput {
  return {
    modelId: req.modelId ?? BEDROCK_VISION_MODEL,
    messages: [
      {
        role: "user",
        content: [
          {
            image: {
              format: req.image.mediaType === "image/png" ? "png" : "jpeg",
              source: { bytes: Buffer.from(req.image.base64, "base64") },
            },
          },
          { text: req.text },
        ],
      },
    ],
    toolConfig: {
      tools: [
        {
          toolSpec: {
            name: req.toolName,
            description: req.toolDescription,
            inputSchema: { json: req.inputSchema } as unknown as ToolInputSchema,
          },
        },
      ],
      toolChoice: { tool: { name: req.toolName } },
    },
    inferenceConfig: { maxTokens: req.maxTokens },
  };
}

/** Trả input của tool bắt buộc, hoặc undefined khi model không trả cái nào. */
export function parseConverseToolUse(
  output: ConverseCommandOutput,
  toolName: string,
): unknown {
  assertAnswered(output);
  for (const block of output.output?.message?.content ?? []) {
    const toolUse = (block as { toolUse?: { name?: string; input?: unknown } }).toolUse;
    if (toolUse && toolUse.name === toolName) return toolUse.input;
  }
  return undefined;
}

export async function converseVisionTool(req: ConverseVisionToolRequest): Promise<unknown> {
  const output = await sendWithDeadline<ConverseCommandOutput>(
    new ConverseCommand(buildConverseVisionToolInput(req)),
    req.timeoutMs,
    1,
  );
  return parseConverseToolUse(output, req.toolName);
}

// Embeddings (Cohere Embed v3)

export function buildCohereEmbedBody(
  texts: readonly string[],
  inputType: EmbeddingInputType,
): { texts: string[]; input_type: EmbeddingInputType; truncate: "END" } {
  return {
    texts: texts.map((text) => text.slice(0, COHERE_MAX_TEXT_CHARS)),
    input_type: inputType,
    truncate: "END",
  };
}

/**
 * Chấp nhận cả hai dạng response đã được tài liệu hoá: `embeddings: number[][]` (`response_type: "embeddings_floats"`, mặc định) và `embeddings: { float: number[][] }` (`"embeddings_by_type"`).
 */
export function parseCohereEmbedResponse(raw: unknown, expectedCount: number): number[][] {
  const embeddings = (raw as { embeddings?: unknown } | null)?.embeddings;
  const floats = Array.isArray(embeddings)
    ? embeddings
    : (embeddings as { float?: unknown } | undefined)?.float;

  if (!Array.isArray(floats) || floats.length !== expectedCount) {
    throw new Error(
      `Invalid Cohere embedding response: expected ${expectedCount} vector(s)`,
    );
  }

  return floats.map((vector, index) => {
    if (
      !Array.isArray(vector) ||
      vector.length === 0 ||
      !vector.every((n) => typeof n === "number" && Number.isFinite(n))
    ) {
      throw new Error(
        `Invalid Cohere embedding response: vector ${index} is not a numeric array`,
      );
    }
    return vector as number[];
  });
}

export function decodeInvokeModelBody(body: unknown): unknown {
  if (body instanceof Uint8Array) {
    return JSON.parse(new TextDecoder().decode(body));
  }
  if (typeof body === "string") return JSON.parse(body);
  throw new Error("Bedrock InvokeModel returned no body");
}

export async function embedTextsWithCohere(
  texts: readonly string[],
  inputType: EmbeddingInputType,
  opts: { timeoutMs: number; modelId?: string },
): Promise<number[][]> {
  if (texts.length === 0) return [];
  if (texts.length > COHERE_MAX_TEXTS_PER_CALL) {
    throw new Error(
      `Cohere Embed accepts at most ${COHERE_MAX_TEXTS_PER_CALL} texts per request, got ${texts.length}`,
    );
  }

  const input: InvokeModelCommandInput = {
    modelId: opts.modelId ?? BEDROCK_EMBEDDING_MODEL,
    contentType: "application/json",
    accept: "application/json",
    body: new TextEncoder().encode(JSON.stringify(buildCohereEmbedBody(texts, inputType))),
  };

  const started = Date.now();
  const modelId = input.modelId as string;
  try {
    const output = await sendWithDeadline<{ body?: unknown }>(
      new InvokeModelCommand(input),
      opts.timeoutMs,
      DEFAULT_MAX_ATTEMPTS,
    );
    const vectors = parseCohereEmbedResponse(decodeInvokeModelBody(output.body), texts.length);
    logger.info(embeddingTelemetry(texts, modelId, Date.now() - started, "ok"), "embedding_call");
    return vectors;
  } catch (err) {
    logger.warn(embeddingTelemetry(texts, modelId, Date.now() - started, "error"), "embedding_call");
    throw err;
  }
}

/**
 * Một dòng telemetry cho mỗi lời gọi Cohere để tính chi phí (test/ai-quality-eval/cost-ledger.mjs): số văn bản và số ký tự (Cohere tính theo token; sổ cái ước lượng), không bao giờ ghi chính văn bản. Tương ứng `llm_call` của llm.service.ts.
 */
export function embeddingTelemetry(texts: readonly string[], model: string, latencyMs: number, outcome: "ok" | "error") {
  return { model, texts: texts.length, inputChars: texts.reduce((n, t) => n + t.length, 0), latencyMs, outcome, clientRequestId: currentClientRequestId() };
}
