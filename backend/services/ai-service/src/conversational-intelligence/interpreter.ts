import { logger } from "@gym-coach/shared";
import { z } from "zod";
import { callLlmJson } from "../llm/json_llm_call.util";
import { parseFitnessAgentIntent, normalizeAgentText } from "../services/fitness-agent-intent";
import { extractEntities } from "./entity-extractor";
import {
  SemanticEntitySchema,
  SemanticInterpretationSchema,
  type InterpretContext,
  type PrimaryIntent,
  type SemanticEntity,
  type SemanticInterpretation,
  type WorkflowIntent,
} from "./schema";
import { detectCorrections, detectGoalSignals, detectNegations, detectRecommendationRequest, detectReferences, detectWhy, hasCorrectionCue, isQuestionForm } from "./signals";
import { groundReferences } from "./reference-grounding-guard";

/**
 * InterpretConversationTurn: xác định trước, LLM chỉ khi cách đọc xác định chưa chắc. Kết quả là một cách đọc ứng viên cho tầng policy; không bao giờ là trạng thái có thẩm quyền.
 */

const WORKFLOW_BY_INTENT_KIND: Record<string, WorkflowIntent> = {
  CREATE_PLAN_BUNDLE: "CREATE_ROADMAP",
  CREATE_WORKOUT_PLAN: "CREATE_WORKOUT_PLAN",
  CREATE_NUTRITION_PLAN: "CREATE_NUTRITION_PLAN",
  PT: "FIND_PT",
  PROGRAM: "FIND_TRAINING_PROGRAM",
};

/**
 * Các dải độ tin cậy (xem docs/conversational-intelligence-v2.md §Confidence policy).
 */
export const CONFIDENCE_HIGH = 0.85; // use as-is (still unit/range validated)
export const CONFIDENCE_LOW = 0.55; // below → clarify, never guess

export function interpretDeterministic(text: string, ctx: InterpretContext = {}): SemanticInterpretation {
  const s = normalizeAgentText(text);
  const extracted = extractEntities(text, { expectedSlot: ctx.expectedSlot, currentWeightKg: ctx.persisted?.currentWeightKg });
  const goalSignals = detectGoalSignals(s);
  const corrections = detectCorrections(s, extracted.entities, goalSignals, ctx.expectedSlot);
  const negations = detectNegations(s, extracted.entities);
  // V2.3A.7 phase 5 (điểm chèn đã đóng băng, V2.3A.6): việc neo chạy ngay sau khi phát hiện, trước khi primaryIntent/confidence bên dưới đọc `references.length`: nên một tham chiếu THIS_ITEM/PREVIOUS_STATE không neo được (ví dụ "PT đó" mà không PT nào được nêu trong tin nhắn) không bao giờ lặng lẽ đổi primaryIntent sang PROVIDE_INFORMATION hay nâng độ tin cậy
  // (dòng ~76) trên đường ra. `detectReferences()` vẫn chạy vô điều kiện và không đổi; guard chỉ quyết định các khớp theo bề mặt của nó có thật sự an toàn để giữ không.
  const grounding = groundReferences(detectReferences(s), text);
  const references = grounding.references;
  const asksRecommendation = detectRecommendationRequest(s);
  const asksWhy = detectWhy(s);

  const entities = extracted.entities;
  const asserted = entities.filter((e) => !e.negated);
  const intent = parseFitnessAgentIntent(text);
  const workflowIntent = WORKFLOW_BY_INTENT_KIND[intent.kind as string] ?? (intent.kind === "SELECT" && /(thue|hire)/.test(s) ? "HIRE_PT" : undefined);

  let primaryIntent: PrimaryIntent;
  if (corrections.length > 0) primaryIntent = "CORRECT_INFORMATION";
  // a workflow COMMAND ("Gợi ý chương trình tập cho tôi", "Tìm PT") is a command even though it contains "gợi ý"
  else if (workflowIntent && !asksWhy && asserted.length === 0) primaryIntent = "START_WORKFLOW";
  else if (asksRecommendation && asserted.length === 0) primaryIntent = "ASK_RECOMMENDATION";
  else if (workflowIntent && !asksWhy) primaryIntent = "START_WORKFLOW";
  else if (asserted.length === 0 && isQuestionForm(s, text) && !references.length) primaryIntent = "ANSWER_QUESTION";
  else if (asserted.length > 0 || goalSignals.length > 0) primaryIntent = "PROVIDE_INFORMATION";
  else if (/^\s*(xac nhan|dong y|ok luu|luu (di|nhe)|chot|oke?)\b/.test(s)) primaryIntent = "CONFIRM";
  else if (/^\s*(bo qua|huy|khong luu|thoi khong)\b/.test(s)) primaryIntent = "DISMISS";
  else primaryIntent = "UNKNOWN";
  // a pure reference ("mức đó", "lấy mức thấp hơn") answering a proposal is information, not "unknown".
  if (primaryIntent === "UNKNOWN" && references.length > 0) primaryIntent = "PROVIDE_INFORMATION";

  let requestedAction: SemanticInterpretation["requestedAction"];
  if (asksRecommendation && primaryIntent !== "START_WORKFLOW") requestedAction = "SUGGEST";
  else if (corrections.some((c) => c.field === "GOAL")) requestedAction = "PROPOSE_CHANGE";
  else if (corrections.length > 0) requestedAction = "REVISE";
  else if (primaryIntent === "CONFIRM") requestedAction = "CONFIRM";
  else if (primaryIntent === "ANSWER_QUESTION") requestedAction = "ASK";

  // "explain + act": "tại sao bạn nghĩ tôi nên giảm mỡ? nếu hợp lý thì đổi mục tiêu giúp tôi" — still only a PROPOSED change.
  if (asksWhy && /(doi|cap nhat|sua) (muc tieu|goal)/.test(s)) requestedAction = "PROPOSE_CHANGE";

  const ambiguities = [...extracted.ambiguities];
  // V2.3A.7 phase 5: mục mơ hồ duy nhất mà guard thêm khi vô hiệu hoá một tham chiếu: chỉnh sửa có giới hạn, không đụng gì khác.
  if (grounding.activated && grounding.ambiguityEntry && !ambiguities.some((a) => a.field === "reference")) {
    ambiguities.push(grounding.ambiguityEntry);
  }
  const lowestEntity = asserted.length ? Math.min(...asserted.map((e) => e.confidence)) : 1;
  let confidence =
    primaryIntent === "UNKNOWN" ? 0.3 : ambiguities.length ? Math.min(0.5, lowestEntity) : asserted.length ? Math.min(0.97, lowestEntity) : corrections.length || goalSignals.length || references.length || asksRecommendation ? 0.85 : 0.75;
  if (grounding.activated && typeof grounding.confidenceFloor === "number") {
    confidence = Math.min(confidence, grounding.confidenceFloor);
  }

  return {
    primaryIntent,
    workflowIntent,
    entities,
    corrections,
    references,
    goalSignals,
    negations,
    ambiguities,
    requestedAction,
    asksWhy: asksWhy || undefined,
    // grounding.activated được OR vào CÙNG công thức đã đóng băng, không phải đường ghi đè riêng: lỗi neo xác định chỉ có thể nâng cái này lên true, không bao giờ bị cái gì phía sau lật lại (quy tắc của chính task: "đừng để đầu ra model ghi đè một lỗi neo xác định").
    clarificationRequired: ambiguities.length > 0 || confidence < CONFIDENCE_LOW || grounding.activated,
    confidence,
    source: "DETERMINISTIC",
  };
}

/** True khi cách đọc xác định quá chưa chắc để hành động và một ý kiến thứ hai của LLM đáng độ trễ của nó. */
export function needsSemanticLlm(i: SemanticInterpretation, text: string): boolean {
  if (text.trim().length < 12) return false;
  if (i.primaryIntent === "UNKNOWN") return true;
  return i.confidence < CONFIDENCE_LOW && i.entities.length === 0;
}

const LlmOutputSchema = z.object({
  primaryIntent: SemanticInterpretationSchema.shape.primaryIntent,
  entities: z.array(SemanticEntitySchema.pick({ type: true, value: true, sourceText: true, negated: true })).default([]),
  goalSignals: SemanticInterpretationSchema.shape.goalSignals.default([]),
  asksRecommendation: z.boolean().default(false),
  isCorrection: z.boolean().default(false),
});

/**
 * V2.3A.7 phase 1: tách thành cặp system/user tường minh thay vì một chuỗi gộp: xem docs/ai-training/qwen4b-v2-3a7-production-semantic-contract-alignment-implementation.md. Trước đây là một chuỗi `buildPrompt()` không có dấu vai trò, mà `buildOllamaMessages()`/`buildAnthropicRequest()` lặng lẽ làm phẳng thành một tin nhắn vai user trên mọi provider thật (đã xác nhận ở V2.3A.6).
 * Tuỳ chọn `systemPrompt` mới của `callLlmJson` (llm.service.ts) nay mang đầu ra của `buildSystemInstructions()` như một lượt/khối system thật trên mọi nhánh provider, bỏ qua hoàn toàn việc đoán chuỗi đó cho lần gọi này.
 */
function buildSystemInstructions(): string {
  return [
    "Bạn là bộ phân tích ngữ nghĩa cho một trợ lý thể hình tiếng Việt. CHỈ trả về một JSON object, không giải thích.",
    "Nhiệm vụ: đọc MỘT tin nhắn của người dùng và trích xuất ý định + dữ kiện. Không tự bịa số; mọi giá trị phải xuất hiện trong tin nhắn.",
    "Quy tắc đơn vị: '1m73' hoặc '173cm' là HEIGHT_CM=173 (KHÔNG BAO GIỜ là cân nặng). '80kg' là WEIGHT_KG (cân hiện tại) trừ khi câu nói đó là mục tiêu, khi đó là TARGET_WEIGHT_KG.",
    "primaryIntent ∈ ANSWER_QUESTION|START_WORKFLOW|PROVIDE_INFORMATION|CORRECT_INFORMATION|ASK_RECOMMENDATION|CONFIRM|DISMISS|UNKNOWN. ASK_RECOMMENDATION = người dùng nhờ trợ lý tự đề xuất/chọn giúp.",
    // V2.3A.6 thấy danh sách này chỉ quảng bá 8 trong 10 ENTITY_TYPES thật (schema.ts): WEIGHT_UNLABELED và GENDER nay được thêm để văn bản prompt khớp sự thật của schema (chỉ dẫn alignment của chính task; Zod schema vốn đã chấp nhận cả hai, chỉ là chưa bao giờ nói cho model biết).
    "entities: mảng {type,value,sourceText,negated?}; type ∈ HEIGHT_CM|WEIGHT_KG|TARGET_WEIGHT_KG|WEIGHT_UNLABELED|AGE|GENDER|SESSIONS_PER_WEEK|SESSION_MINUTES|MEALS_PER_DAY|BUDGET_VND. negated=true nếu người dùng PHỦ ĐỊNH giá trị đó.",
    "goalSignals: mảng {goal,strength,negatesGoal?,sourceText}; goal ∈ WEIGHT_LOSS|MUSCLE_GAIN|MAINTENANCE|ATHLETIC_PERFORMANCE|RECOMPOSITION (muốn cả giảm mỡ lẫn tăng cơ); strength ∈ EXPLICIT|IMPLICIT.",
    'Ví dụ đầu ra: {"primaryIntent":"PROVIDE_INFORMATION","entities":[{"type":"HEIGHT_CM","value":173,"sourceText":"1m73"}],"goalSignals":[],"asksRecommendation":false,"isCorrection":false}',
  ].join("\n");
}

function buildUserTurn(text: string, ctx: InterpretContext): string {
  return [
    ctx.expectedSlot ? `Trợ lý vừa hỏi về ô: ${ctx.expectedSlot}.` : "",
    `Tin nhắn: """${text.slice(0, 500)}"""`,
  ].filter(Boolean).join("\n");
}

/** Kiểm chéo một khẳng định của LLM với văn bản và với khoảng vật lý; cái nào không qua bị bỏ, không bao giờ được sửa. */
export function validateLlmEntities(text: string, entities: Array<Pick<SemanticEntity, "type" | "value" | "sourceText" | "negated">>): SemanticEntity[] {
  const s = normalizeAgentText(text);
  const out: SemanticEntity[] = [];
  const RANGE: Partial<Record<SemanticEntity["type"], [number, number]>> = {
    HEIGHT_CM: [100, 250], WEIGHT_KG: [25, 300], TARGET_WEIGHT_KG: [25, 300], AGE: [10, 100], SESSIONS_PER_WEEK: [1, 7],
    SESSION_MINUTES: [10, 240], MEALS_PER_DAY: [2, 8], BUDGET_VND: [100_000, 100_000_000],
  };
  for (const e of entities) {
    if (typeof e.value !== "number") continue;
    const range = RANGE[e.type];
    if (range && (e.value < range[0] || e.value > range[1])) continue;
    // các chữ số (hoặc dạng mét của chúng) phải thật sự có trong tin nhắn
    const digits = String(e.value);
    const metreForms = [...s.matchAll(/(?<![\d.,])(\d)\s*m\s*(\d{2})(?!\d)|(?<![\d])(\d)[.,](\d{1,2})\s*m(?![a-z])/g)].map((m) => (m[1] !== undefined ? Number(m[1]) * 100 + Number(m[2]) : Math.round(Number(`${m[3]}.${m[4]}`) * 100)));
    const inText = s.includes(digits) || (e.type === "HEIGHT_CM" && metreForms.includes(e.value));
    if (!inText && e.type !== "BUDGET_VND") continue;
    // luật đơn vị cứng: chiều cao dạng mét ("1m73") không bao giờ có thể là gì khác ngoài chiều cao
    if (e.type !== "HEIGHT_CM") {
      const metre = /(?<![\d.,])(\d)\s*m\s*(\d{2})(?!\d)/.exec(s);
      if (metre && e.value === Number(metre[2])) continue;
    }
    out.push({ type: e.type, value: e.value, sourceText: e.sourceText, explicit: false, confidence: 0.7, negated: e.negated });
  }
  return out;
}

export async function interpretWithLlm(text: string, ctx: InterpretContext, userId: string, base?: SemanticInterpretation): Promise<SemanticInterpretation | null> {
  const started = Date.now();
  const raw = await callLlmJson(buildUserTurn(text, ctx), LlmOutputSchema, { userId, phase: "conversation-interpretation", numPredict: 400, attempts: 1, logPrefix: "[ci-v2]", systemPrompt: buildSystemInstructions() });
  if (!raw) return null;
  const det = base ?? interpretDeterministic(text, ctx);
  const entities = validateLlmEntities(text, raw.entities);
  logger.info({ latencyMs: Date.now() - started, intent: raw.primaryIntent, entityCount: entities.length }, "ci_v2_llm_interpretation");
  // V2.3A.7 phase 5: một lỗi neo xác định (guard đã vô hiệu hoá một tham chiếu và đánh dấu nó trong det.ambiguities) không được lặng lẽ bị ghi đè bởi chính phép reset clarificationRequired/confidence của lần gộp này bên dưới: quy tắc của chính task "đừng để đầu ra model ghi đè một lỗi neo xác định". Mọi nguồn mơ hồ khác giữ hành vi có sẵn (gộp đặt lại clarificationRequired thành false, độ tin cậy sàn 0.6) y như trước task này.
  const hasGroundingFailure = det.ambiguities.some((a) => a.field === "reference");
  const merged: SemanticInterpretation = {
    ...det,
    // entity xác định luôn thắng khi xung đột (đơn vị được kiểm chéo ở đó); LLM chỉ THÊM các kiểu mà parser bỏ sót.
    entities: [...det.entities, ...entities.filter((e) => !det.entities.some((d) => d.type === e.type))],
    goalSignals: det.goalSignals.length ? det.goalSignals : raw.goalSignals,
    primaryIntent: det.primaryIntent === "UNKNOWN" ? raw.primaryIntent : det.primaryIntent,
    requestedAction: det.requestedAction ?? (raw.asksRecommendation ? "SUGGEST" : undefined),
    confidence: hasGroundingFailure ? det.confidence : Math.max(det.confidence, 0.6),
    clarificationRequired: hasGroundingFailure ? true : false,
    source: "MERGED",
  };
  if (raw.asksRecommendation && merged.primaryIntent === "UNKNOWN") merged.primaryIntent = "ASK_RECOMMENDATION";
  if (raw.isCorrection && hasCorrectionCue(normalizeAgentText(text)) === false && merged.corrections.length === 0) merged.clarificationRequired = true;
  return merged;
}

/** Xác định trước; LLM làm ý kiến thứ hai chỉ khi thật sự cần và tính năng cho phép. */
export async function interpretTurn(text: string, ctx: InterpretContext, opts: { userId: string; allowLlm: boolean }): Promise<SemanticInterpretation> {
  const det = interpretDeterministic(text, ctx);
  if (!opts.allowLlm || !needsSemanticLlm(det, text)) return det;
  try {
    return (await interpretWithLlm(text, ctx, opts.userId, det)) ?? det;
  } catch (err) {
    logger.warn({ err: (err as Error)?.message }, "ci_v2_llm_failed_fallback_to_deterministic");
    return det;
  }
}

/** Cách đọc có kiểu của LLM MỘT MÌNH (không gộp xác định): dùng để đo model trên corpus và hiện cái mà bộ kiểm bắt được. */
export async function llmOnlyReading(text: string, ctx: InterpretContext, userId: string) {
  const raw = await callLlmJson(buildUserTurn(text, ctx), LlmOutputSchema, { userId, phase: "conversation-interpretation-eval", numPredict: 400, attempts: 1, logPrefix: "[ci-v2-eval]", systemPrompt: buildSystemInstructions() });
  if (!raw) return null;
  return { raw, validatedEntities: validateLlmEntities(text, raw.entities) };
}
