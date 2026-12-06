import { logger } from "@gym-coach/shared";
import { z } from "zod";
import { llmService, type LlmCallPurpose } from "../services/llm.service";

/** Trích đối tượng {...} cấp cao nhất, cân bằng, đầu tiên, tôn trọng chuỗi
 * literal để dấu ngoặc trong chuỗi không làm lệch bộ đếm độ sâu. Cần thiết
 * vì model cục bộ nhỏ ở chế độ JSON đôi khi sinh tiếp sau một đối tượng đã hoàn chỉnh
 * (vd lần thử thứ hai hoặc lời nói thêm ở cuối) - regex tham lam kiểu
 * `/{[sS]*}/` kéo tới dấu `}` CUỐI CÙNG của cả phản hồi và nuốt luôn phần thừa đó,
 * làm JSON.parse hỏng. */
export function extractFirstJsonObject(text: string): string | null {
  const start = text.indexOf("{");
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

function errorForLog(err: unknown, redact?: boolean): string | undefined {
  return redact ? `redacted:${(err as Error)?.name ?? "Error"}` : (err as Error)?.message;
}

/** Gọi LLM ở chế độ JSON, trích + kiểm bằng Zod, thử lại khi lỗi,
 * và trả null (không bao giờ ném lỗi) khi hết lượt thử để
 * caller rơi về template tất định. Dùng chung bởi
 * cycle-analysis.service.ts và cycle-assessment.service.ts - đây là
 * mẫu "gọi LLM chế độ JSON + thử lại + fallback" duy nhất trong ai-service mà
 * các luồng có cấu trúc dựa trên bằng chứng nên dùng, thay vì mỗi nơi tự viết
 * vòng thử lại/parse riêng. */
/**
 * R1.1 - phần kể lại chỉ là TRÌNH BÀY: nó chọn id claim trong danh mục của chính ứng viên. Khuyến nghị có cấu trúc,
 * id ứng viên, thứ tự, điểm và hành động do tầng trên quyết định và không bao giờ do model. Ngân sách cố ý nhỏ: một lần thử
 * và timeout ngắn. Khi lỗi, bộ render tất định vốn đã tạo ra phần giải thích. Ghi đè bằng
 * RECOMMENDATION_NARRATION_TIMEOUT_MS (mặc định 20 giây).
 */
export const NARRATION_BUDGET = {
  timeoutMs: Number(process.env.RECOMMENDATION_NARRATION_TIMEOUT_MS ?? 20000),
  attempts: 1,
} as const;

export async function callLlmJson<T>(
  prompt: string,
  schema: z.ZodType<T, z.ZodTypeDef, any>,
  opts: { userId: string; phase: string; numPredict: number; attempts?: number; logPrefix?: string; /** log only the error KIND, never its message (zod/JSON.parse messages quote the untrusted model output) */ redactErrorDetail?: boolean; /** Phase 3 R1: an explicit per-call budget. Callers that do not pass it keep the historical CYCLE_ANALYSIS_LLM_TIMEOUT_MS default, so no other flow changes. */ timeoutMs?: number; /** Phase 3 R1: why this call is made (telemetry only; never changes the request). */ purpose?: LlmCallPurpose; /** V2.3A.7: forwarded verbatim to llmService.callLLM's LlmCallOpts.systemPrompt — see its own doc comment. Omitted by every pre-existing caller, so their behavior is unchanged. */ systemPrompt?: string },
): Promise<T | null> {
  const attempts = opts.attempts ?? 2;
  const prefix = opts.logPrefix ?? "[llm-json-call]";
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const result = await llmService.callLLM(prompt, {
        responseFormat: "json",
        temperature: 0.2,
        numPredict: opts.numPredict,
        timeoutMs: opts.timeoutMs ?? Number(process.env.CYCLE_ANALYSIS_LLM_TIMEOUT_MS ?? 80_000),
        purpose: opts.purpose,
        systemPrompt: opts.systemPrompt,
      });
      const jsonText = extractFirstJsonObject(result.answer);
      if (!jsonText) throw new Error("No JSON object found in LLM response");
      const parsed = JSON.parse(jsonText);
      return schema.parse(parsed);
    } catch (err) {
      lastError = err;
      logger.warn(
        { err: errorForLog(err, opts.redactErrorDetail), attempt, userId: opts.userId, phase: opts.phase },
        `${prefix} LLM output validation failed, retrying`,
      );
    }
  }
  logger.error(
    { err: errorForLog(lastError, opts.redactErrorDetail), userId: opts.userId, phase: opts.phase },
    `${prefix} phase failed after retries, using fallback for this phase`,
  );
  return null;
}
