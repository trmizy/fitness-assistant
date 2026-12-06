// Điểm vào của một lượt chat: xử lý idempotency (gửi lại cùng clientRequestId thì trả lại lượt đã lưu), xác định phiên chat, gọi orchestrator, lưu hội thoại và trả kết quả.
// Danh tính người dùng (userId) đến từ token đã xác thực do controller truyền vào, không lấy từ nội dung tin nhắn.
import { LLM_MODEL, llmService } from "./llm.service";
import { conversationRepository } from "../repositories/conversation.repository";
import type { RelevanceEval } from "../models/ai.models";
import { llmOrchestrator } from "../llm/orchestrator.service";
import type { ProgressCallback } from "../llm/orchestrator.service";
import { logger } from "@gym-coach/shared";
import { ApiError, LlmError } from "../errors/api-error";
import { currentClientRequestId } from "./request-identity";

type PersistedTurn = NonNullable<Awaited<ReturnType<typeof conversationRepository.findByClientRequestId>>>;

/**
 * Phát lại một lượt đã lưu cho thao tác được gửi lại. Phản hồi có cùng hình dạng như lượt mới (conversationId, sessionId, answer,
 * structuredBlocks...) nên client chỉ việc dùng lại phiên gốc; `replayed: true` đánh dấu đây là bản phát lại. KHÔNG gọi model lần nữa.
 */
function replayOfPersistedTurn(turn: PersistedTurn) {
  return {
    conversationId: turn.id,
    ...(turn.structuredBlocks ? { structuredBlocks: turn.structuredBlocks as any } : {}),
    sessionId: turn.sessionId ?? undefined,
    question: turn.question,
    answer: turn.answer,
    modelUsed: turn.modelUsed,
    responseTime: turn.responseTime,
    promptTokens: turn.promptTokens,
    completionTokens: turn.completionTokens,
    totalTokens: turn.totalTokens,
    traceId: turn.traceId ?? undefined,
    responseLanguage: turn.responseLanguage ?? undefined,
    usedFallback: turn.usedFallback,
    missingFields: [] as string[],
    validationNotes: [] as string[],
    recommendation: undefined,
    // Có mặt nhưng rỗng để bản phát lại có cùng các trường tuỳ chọn như lượt mới (caller đọc mà không cần rẽ nhánh).
    evidenceUsed: undefined as any,
    adjustmentReasons: undefined as any,
    safetyNotes: undefined as any,
    timing: undefined as any,
    fallbackReason: undefined as any,
    workoutSchedule: undefined as any,
    nutritionSchedule: undefined as any,
    replayed: true as const,
  };
}

/**
 * Cùng một clientRequestId chỉ được mang nghĩa cùng một thao tác: cùng người dùng (tra cứu theo từng user), cùng câu hỏi và, khi lần gửi lại
 * có nêu phiên, cùng phiên. Trường hợp khác là lỗi client hoặc va chạm key nên bị từ chối (409), không được trả lời bằng lượt khác.
 */
function assertSameAction(turn: PersistedTurn, question: string, sessionId?: string): void {
  if (turn.question.trim() !== question.trim() || (sessionId && turn.sessionId && sessionId !== turn.sessionId)) {
    throw new ApiError("IDEMPOTENCY_KEY_CONFLICT", "This request id was already used for a different message.", 409);
  }
}

// P2002 là mã lỗi vi phạm ràng buộc unique của Prisma.
const isUniqueViolation = (e: unknown) => (e as { code?: string })?.code === "P2002";

/**
 * LLM tự đánh giá (self-evaluation) MẶC ĐỊNH TẮT.
 *
 * Nó gọi LLM lần thứ hai sau mỗi /ai/ask để chấm độ liên quan của câu trả lời. Việc này tăng độ trễ
 * và chi phí mà không đem lại lợi ích đo được cho người dùng ở production. Chỉ bật cho QA / đánh giá offline:
 *
 *   ENABLE_LLM_SELF_EVAL=true
 */
const SELF_EVAL_ENABLED = process.env.ENABLE_LLM_SELF_EVAL === "true";

const EVALUATION_PROMPT = `
You are an expert evaluator for a RAG system.
Your task is to analyze the relevance of the generated answer to the given question.
Based on the relevance of the generated answer, you will classify it
as "NON_RELEVANT", "PARTLY_RELEVANT", or "RELEVANT".

Question: {question}
Generated Answer: {answer}

Respond ONLY with valid JSON — no markdown:
{"Relevance": "NON_RELEVANT" | "PARTLY_RELEVANT" | "RELEVANT", "Explanation": "..."}
`.trim();

// Chấm độ liên quan của câu trả lời bằng LLM (chỉ khi SELF_EVAL_ENABLED). Lỗi thì trả "UNKNOWN", không ảnh hưởng câu trả lời.
async function evaluateRelevance(
  question: string,
  answer: string,
): Promise<RelevanceEval> {
  try {
    const prompt = EVALUATION_PROMPT.replace("{question}", question).replace(
      "{answer}",
      answer.slice(0, 1500),
    ); // cắt 1500 ký tự để prompt không quá lớn
    const result = await llmService.callLLM(prompt);
    const jsonMatch = result.answer.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]) as Partial<RelevanceEval>;
      if (parsed.Relevance && parsed.Explanation) {
        return parsed as RelevanceEval;
      }
    }
  } catch (err) {
    // Lỗi self-eval không được lan ra ngoài - chỉ ghi log rồi đi tiếp.
    logger.warn(
      { err },
      "Self-evaluation failed, continuing without relevance score",
    );
  }
  return { Relevance: "UNKNOWN", Explanation: "Evaluation skipped or failed" };
}

export const ragService = {
  async rag(
    question: string,
    userId?: string,
    authHeader?: string,
    sessionId?: string,
    onProgress?: ProgressCallback,
  ) {
    const startTime = Date.now();

    // Gửi lại một thao tác đã tạo ra lượt hội thoại được lưu (mất phản hồi, refresh, gửi lại sau 401 mà cả hai lần cùng tới nơi): trả lời từ
    // lượt đã lưu. Không gọi model lần hai, không tạo phiên thứ hai, không nhân đôi tin nhắn trong lịch sử. userId đã xác thực giới hạn
    // phạm vi tra cứu nên tài khoản khác không bao giờ đọc được hoặc va chạm với lượt này.
    const clientRequestId = userId ? currentClientRequestId() : null;
    if (userId && clientRequestId) {
      const prior = await conversationRepository.findByClientRequestId(userId, clientRequestId);
      if (prior) {
        assertSameAction(prior, question, sessionId);
        logger.info({ userId, conversationId: prior.id }, "[chat] retried action answered from the stored turn");
        return replayOfPersistedTurn(prior);
      }
    }

    // Xác định phiên TRƯỚC khi chạy orchestrator để bước lấy lịch sử chat của nó luôn có sessionId thật để giới hạn phạm vi -
    // phiên mới tinh tự nhiên trả về 0 dòng cũ (chưa ghi gì vào đó) mà không cần rẽ nhánh riêng cho trường hợp "không có phiên".
    let effectiveSessionId: string | undefined;
    let createdSessionId: string | undefined; // chỉ đặt khi CHÍNH lần này tạo phiên (để nếu thua cuộc đua thì dọn được)
    if (sessionId) {
      const session = await conversationRepository.findSessionById(sessionId);
      // Phiên phải thuộc đúng người dùng đã xác thực và chưa lưu trữ; phiên của người khác trả 404 như không tồn tại.
      if (!session || session.userId !== userId || session.archivedAt) {
        throw new ApiError(
          "SESSION_NOT_FOUND",
          `Session ${sessionId} not found`,
          404,
        );
      }
      effectiveSessionId = session.id;
    } else if (userId) {
      const title = question.trim().slice(0, 60);
      const created = await conversationRepository.createSession({
        userId,
        title,
      });
      effectiveSessionId = created.id;
      createdSessionId = created.id;
    }

    // Có thể ném LlmError nếu nhà cung cấp LLM sập - lỗi lan lên controller.
    const orchestrated = await llmOrchestrator.run(
      question,
      userId,
      authHeader,
      effectiveSessionId,
      onProgress,
    );
    const responseTime = (Date.now() - startTime) / 1000;

    // Self-evaluation: lời gọi LLM thứ hai, chỉ chạy khi bật cờ env.
    let relevanceEval: RelevanceEval = {
      Relevance: null as unknown as RelevanceEval["Relevance"],
      Explanation: null as unknown as string,
    };
    if (SELF_EVAL_ENABLED) {
      relevanceEval = await evaluateRelevance(question, orchestrated.answer);
    }

    // KHÔNG lưu thông báo lỗi hạ tầng làm nội dung hội thoại.
    // Nếu answer là thông báo LlmError thì nó đã ném lỗi ở trên rồi.
    let conversation;
    try {
      conversation = await conversationRepository.create({
        userId,
        sessionId: effectiveSessionId,
        clientRequestId,
        question,
        answer: orchestrated.answer,
        structuredBlocks: orchestrated.structuredBlocks as any,
        modelUsed: LLM_MODEL,
        responseTime,
        relevance: SELF_EVAL_ENABLED ? relevanceEval.Relevance : null,
        relevanceExplanation: SELF_EVAL_ENABLED
          ? relevanceEval.Explanation
          : null,
        promptTokens: orchestrated.promptTokens,
        completionTokens: orchestrated.completionTokens,
        totalTokens: orchestrated.totalTokens,
        cost: 0,
        // ── Observability fields ────────────────────────────────────────────────
        traceId: orchestrated.traceId,
        usedFallback: orchestrated.usedFallback,
        usedDeterministicFallback:
          orchestrated.usedDeterministicFallbackBecauseOfValidation,
        responseLanguage: orchestrated.responseLanguage,
        routeIntent: orchestrated.routeIntent,
      warningCount: orchestrated.warningCount,
      });
    } catch (err) {
      // Hai lần gửi của CÙNG một thao tác chạy đua để lưu: index unique (user, clientRequestId) chỉ giữ đúng một lượt. Lần này
      // trả lời bằng lượt thắng cuộc để người dùng thấy một lượt nhất quán (cái giá duy nhất của cuộc đua là một lời gọi model thừa).
      if (!(isUniqueViolation(err) && userId && clientRequestId)) throw err;
      const winner = await conversationRepository.findByClientRequestId(userId, clientRequestId);
      if (!winner) throw err;
      assertSameAction(winner, question, sessionId);
      if (createdSessionId && createdSessionId !== winner.sessionId) await conversationRepository.deleteSessionIfEmpty(createdSessionId);
      return replayOfPersistedTurn(winner);
    }

    if (effectiveSessionId) {
      conversationRepository
        .touchSessionLastMessage(effectiveSessionId)
        .catch((err) =>
          logger.warn(
            { err, sessionId: effectiveSessionId },
            "Failed to touch chat session lastMessageAt",
          ),
        );
    }

    return {
      conversationId: conversation.id,
      ...(orchestrated.structuredBlocks ? { structuredBlocks: orchestrated.structuredBlocks } : {}),
      sessionId: effectiveSessionId,
      question,
      answer: orchestrated.answer,
      modelUsed: LLM_MODEL,
      responseTime,
      ...(SELF_EVAL_ENABLED
        ? {
            relevance: relevanceEval.Relevance,
            relevanceExplanation: relevanceEval.Explanation,
          }
        : {}),
      promptTokens: orchestrated.promptTokens,
      completionTokens: orchestrated.completionTokens,
      totalTokens: orchestrated.totalTokens,
      traceId: orchestrated.traceId,
      responseLanguage: orchestrated.responseLanguage,
      usedFallback: orchestrated.usedFallback,
      missingFields: orchestrated.missingFields,
      validationNotes: orchestrated.validationNotes,
      recommendation: orchestrated.recommendation,
      ...(orchestrated.fallbackReason
        ? { fallbackReason: orchestrated.fallbackReason }
        : {}),
      ...(orchestrated.timing ? { timing: orchestrated.timing } : {}),
      ...(orchestrated.adjustmentReasons
        ? { adjustmentReasons: orchestrated.adjustmentReasons }
        : {}),
      ...(orchestrated.evidenceUsed
        ? { evidenceUsed: orchestrated.evidenceUsed }
        : {}),
      ...(orchestrated.safetyNotes
        ? { safetyNotes: orchestrated.safetyNotes }
        : {}),
      ...(orchestrated.workoutSchedule
        ? { workoutSchedule: orchestrated.workoutSchedule }
        : {}),
      ...(orchestrated.nutritionSchedule
        ? { nutritionSchedule: orchestrated.nutritionSchedule }
        : {}),
    };
  },
};

// Xuất lại để caller phân biệt được lỗi LLM.
export { LlmError };
