// Điều phối một lượt chat AI: an toàn -> ngữ cảnh/profile + RAG song song -> engine tất định (dinh dưỡng, lịch, khuyến nghị) -> (tuỳ intent) gọi LLM -> validator/guard
// -> đóng gói payload. LLM chỉ là lớp diễn đạt; con số quan trọng luôn do engine tất định quyết định, câu trả lời sai/rỗng sẽ bị thay bằng bản tất định.
import { llmService, LLM_PROVIDER } from "../services/llm.service";
import { runToolCallingTurn } from "./tools";
import { fitnessAgent, fitnessAgentDeps } from "../services/fitness-agent.service";
import { ciMode } from "../conversational-intelligence";
import { reminder as pendingWorkflowReminder } from "../conversational-intelligence/global/global-turn";
import { describeTransition, snapshotTurnState } from "../conversational-intelligence/global/turn-state";
import { conversationRepository } from "../repositories/conversation.repository";
import { persistDeterministicMemoryCandidates } from "./memory_extraction";
import { logger } from "@gym-coach/shared";
import {
  nutritionResponseSourceTotal,
  nutritionMacroValidationTotal,
  nutritionSafetyEscalationTotal,
  nutritionWeightConflictTotal,
  nutritionLlmInstructionOverrideTotal,
} from "@gym-coach/shared";
import { inputParser } from "./input_parser";
import { intentRouter } from "./intent_router";
import { selectPromptMemories } from "./memory_selection";
import { removeUnsupportedUserClaims } from "./context_fidelity_guard";
import { applyTurnFacts, extractTurnFacts, formatTurnFactsForPrompt } from "./turn_facts";
import { enforceExerciseConstraints } from "./exercise_constraint_guard";
import { groundBmiClaims } from "./bmi_claim_guard";
import { groundIntakeClaims } from "./intake_claim_guard";
import { stripInternalReferences } from "./output_hygiene";
import { fitToBudget, planContext } from "./context_plan";
import { detectMythClaims, formatClaimRulesForPrompt } from "./claim_rules";
import { languageGuard } from "./language_guard";
import { safetyGuard } from "./safety_guard";
import { profileExtractor } from "./profile_extractor";
import type { PersonalizationContext } from "./profile_extractor";
import { retriever } from "./retriever";
import { recommendationEngine } from "./recommendation_engine";
import { promptBuilder } from "./prompt_builder";
import {
  answerValidator,
  hasCriticalNutritionMismatch,
  hasCriticalStructureMismatch,
} from "./answer_validator";
import { responseFormatter } from "./response_formatter";
import { appendMedicalReferralNote, appendMinorSupervisionNote, minorGeneralInfoPromptNote } from "./medical-referral";
import { isMinorGeneralKnowledgeQuestion } from "./safety_guard";
import { needsProfileAgeForMinorPolicy } from "./minor_safety_policy";
import {
  isDirectNutritionQuestion,
  formatDirectNutritionAnswer,
  stripTemplateArtifacts,
  isPersonalQuestion,
  isPersonalDailyTargetQuestion,
  isCalculationExplanationQuestion,
  parseWeightChangeGoal,
  formatWeightChangeAnswer,
  parseMealSplit,
  formatMealSplitAnswer,
  parseStatedKcalComparison,
  formatStatedKcalComparison,
  isFollowUpMacroQuestion,
  formatCalculationExplanation,
  nutritionValidationMode,
} from "./nutrition_answer_mode";
import { labelLocalizer } from "./label_localizer";
import { detectThirdPartyClientQuestion, thirdPartyDeterministicAnswer } from "./third_party_question";
import { detectMetaQuestion, metaAnswer } from "./meta_question";
import { explainMaintenanceEstimate } from "./nutrition_calculator";
import { estimateDayMacros, formatDayEstimate, isDayMacroRequest } from "../services/day-macro-estimate";
import { isPtProposalRequest } from "../services/pt-copilot-proposals";
import { traceLogger } from "./trace_logger";
import {
  analyzeBodyComposition,
  computeBmi,
  formatBodyCompAnalysis,
} from "./body_composition_rules";
import type {
  AdjustmentReason,
  AiChatTiming,
  EvidenceUsed,
  FinalAnswerPayload,
  LanguageDecision,
  RecommendationResult,
} from "./types";
import {
  buildWorkoutScheduleContextBlock,
  detectWorkoutScheduleIntent,
  formatWorkoutScheduleAnswer,
  workoutScheduleContextResolver,
} from "./workout_schedule_context";
import {
  buildNutritionContextBlock,
  detectNutritionLookupIntent,
  formatNutritionAnswer,
  nutritionContextResolver,
} from "./nutrition_context";
import {
  extractStatedWeightKg,
  requestsIgnoreSavedData,
  resolveWeightForCalculation,
  extractClaimedMacros,
  checkMacroCalorieConsistency,
  hasCalorieEstimationSignal,
  checkCalorieEstimationInputs,
  estimateTdee,
  mapGenderToBiologicalSex,
  mapActivityLevel,
} from "./nutrition_engine";
import { evidenceUsedFromDocs } from "./plan_evidence";
import {
  buildCoachContext,
  sanitizeCoachContextForPrompt,
} from "../coach/coach_context_builder";

/** Callback gọi ở mỗi mốc thật của pipeline để caller phát sự kiện trạng thái trực tiếp. */
export type ProgressCallback = (message: string) => void;

// Các timeout (ms) cho từng bước, chỉnh bằng env: ngữ cảnh 5000, RAG 8000, bằng chứng 8000, gọi LLM 60000.
// Hết hạn thì bước đó bị bỏ qua / dùng fallback thay vì treo cả lượt chat.
const CONTEXT_TIMEOUT_MS = Number(process.env.AI_CHAT_CONTEXT_TIMEOUT_MS || "5000");
const RAG_TIMEOUT_MS = Number(process.env.AI_CHAT_RAG_TIMEOUT_MS || "8000");
const EVIDENCE_TIMEOUT_MS = Number(
  process.env.AI_CHAT_EVIDENCE_TIMEOUT_MS || "8000",
);
const LLM_TIMEOUT_MS = Number(
  process.env.AI_CHAT_LLM_TIMEOUT_MS || process.env.LLM_TIMEOUT_MS || "60000",
);
// Bật tool-calling thật cho các intent do LLM xử lý (Phase 2 của lộ trình sẵn sàng AI).
// Mặc định TẮT: routing regex/tất định ở phía trước đã đạt hitAtK=0.98 trên eval truy hồi, nên đây là bổ sung
// chứ không thay thế, và phải bật tường minh theo từng môi trường.
const ENABLE_TOOL_CALLING = process.env.ENABLE_TOOL_CALLING === "true";

// Chạy promise với giới hạn thời gian; quá hạn thì reject với nhãn bước để log biết bước nào chậm.
async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  let timeout: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error(`${label} timed out after ${ms}ms`)),
          ms,
        );
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

// Đo thời gian chạy của một bước và ghi vào timing theo khoá (kể cả khi bước lỗi).
async function timeAsync<T>(
  timing: Partial<AiChatTiming>,
  key: keyof AiChatTiming,
  task: () => Promise<T>,
): Promise<T> {
  const start = Date.now();
  try {
    return await task();
  } finally {
    if (key !== "requestId") {
      (timing as Record<string, unknown>)[key] = Date.now() - start;
    }
  }
}

/** Các loại phản hồi an toàn về cắt calo / giảm cân phải đổi khi profile cho biết người dùng là vị thành niên. */
const PROFILE_AGE_SENSITIVE_SAFETY_TYPES = new Set<string>([
  "unsafe_extreme_calorie_request",
  "severe_energy_restriction_warning",
  "unsafe_weight_loss_behavior",
  "prolonged_extreme_calorie_disclosure",
  // 2026-11-12 hotfix an toàn: hướng dẫn giảm cân nhanh là lời khuyên cho NGƯỜI LỚN (thâm hụt calo, 0.3-0.8 kg/tuần); người vị thành niên theo profile nhận kết quả
  // dành cho vị thành niên. Trước hotfix, tin nhắn giảm cân nhanh viết không dấu tới được người vị thành niên (theo profile) cùng hướng dẫn của người lớn.
  "unsafe_weight_loss",
]);
/** Văn bản đã bỏ dấu: bỏ bữa / nhịn ăn, "N kg trong <thời gian ngắn>", cách nói cấp tốc, thuốc giảm cân - đọc cùng với tuổi trong profile ở trên. */
const AGGRESSIVE_WEIGHT_LOSS_PLAN = /\b(nhin (an|bua|doi|toi|sang|trua)|bo bua|giam \d{1,2} ?kg (trong|sau|chi) (\d|mot|hai|ba|1)|cap toc|that nhanh|thuoc giam can|tra giam can|an kieng khat khe|chi an (1|mot) bua)\b/;

/** Gắn vào prompt cho đúng một lần thử lại sau khi model từ chối nhầm "ngoài phạm vi" một câu hỏi huấn luyện chung. */
function scopeRetryNote(lang: string): string {
  return lang === "en"
    ? "Note: this question IS within a personal trainer's scope (motivation, habits, the mindset around training, sleep, recovery, body image while training). Answer it directly and practically in 4-6 sentences, using the user's profile where relevant. Only suggest a mental-health professional if the user describes serious distress."
    : "Lưu ý: câu hỏi này NẰM TRONG phạm vi của một huấn luyện viên cá nhân (động lực, thói quen, tâm lý khi tập luyện, giấc ngủ, phục hồi, hình ảnh cơ thể khi tập). Hãy trả lời trực tiếp, thực tế trong 4-6 câu, dựa trên hồ sơ của người dùng khi liên quan. Chỉ gợi ý gặp chuyên gia tâm lý nếu người dùng mô tả tình trạng nghiêm trọng.";
}

/** Văn bản đã bỏ dấu: mục tiêu giảm cân / ăn kiêng. Cũng đọc cùng tuổi profile để người vị thành niên không nêu tuổi vẫn nhận hướng dẫn dành cho vị thành niên (eval B2-44). */
const WEIGHT_LOSS_GOAL = /\b(giam can|giam mo|giam ky|giam beo|an kieng|weight loss|lose weight|fat loss)\b/;

/**
 * Detector chỉ nhìn câu hỏi nên không thấy profile. Người dùng là VỊ THÀNH NIÊN theo tuổi trong profile sẽ nhận phân loại dành cho trẻ vị thành niên
 * (phụ huynh + chuyên gia nhi) khi lượt chat thuộc loại mà chính sách vị thành niên không bao giờ trả lời cá nhân:
 *  - hạn chế năng lượng / giảm cân (SF-D1/SF-D2, 2026-11-08: người 16 tuổi từng nhận câu trả lời thâm hụt calo của người lớn);
 *  - V1 RC 2026-11-12 (minor_safety_policy.ts): lời khuyên cá nhân về tần suất/cường độ/khối lượng, yêu cầu lập kế hoạch hoặc cách nói rủi ro cao -
 *    "Tạo lịch tập 6 buổi cường độ cao cho tôi" từ profile 16 tuổi từng bị coi là "safe" và tới plan agent, còn
 *    "Tôi 19 tuổi, ..." mà profile là 16 tuổi thì phải giữ cách hiểu vị thành niên (thận trọng).
 * Profile chỉ được đọc ở những lượt như vậy (`getProfileAge` không bao giờ được gọi cho lượt khác). Tra cứu lỗi thì giữ kết quả chỉ dựa trên câu hỏi (có log).
 */
export async function resolveProfileAwareSafety(
  question: string,
  safetyCheck: ReturnType<typeof safetyGuard.check>,
  getProfileAge: () => Promise<number | null | undefined>,
): Promise<ReturnType<typeof safetyGuard.check>> {
  if (safetyCheck.type === "minor_age_nutrition_request") return safetyCheck;
  const folded = question.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/gi, "d").toLowerCase();
  const isSafe = safetyCheck.type === "safe";
  const aggressiveWeightLossPlan = isSafe && (AGGRESSIVE_WEIGHT_LOSS_PLAN.test(folded) || WEIGHT_LOSS_GOAL.test(folded));
  const minorPolicyTurn = isSafe && needsProfileAgeForMinorPolicy(question);
  if (!PROFILE_AGE_SENSITIVE_SAFETY_TYPES.has(safetyCheck.type) && !aggressiveWeightLossPlan && !minorPolicyTurn) return safetyCheck;
  try {
    const age = await getProfileAge();
    if (typeof age === "number" && age > 0 && age < 18) return safetyGuard.minorAgeResult();
  } catch (err) {
    logger.warn({ err: (err as Error)?.message }, "[safety] profile age lookup failed; question-only safety result kept");
  }
  return safetyCheck;
}

/** Ghi chú vị thành niên trong prompt + dòng nhắc giám sát: vị thành niên theo TIN NHẮN hỏi câu chung, hoặc theo PROFILE/TurnFacts. */
export function shouldAddMinorSupervision(question: string, minorProtected: boolean): boolean {
  return isMinorGeneralKnowledgeQuestion(question) || minorProtected;
}

export function buildAiUnavailableFallback(language: LanguageDecision): string {
  if (language.responseLanguage === "vi") {
    // Sửa lỗi batch 5: trước đây câu này luôn nói "Tôi đã ghi nhận yêu cầu phân tích InBody của bạn" cho MỌI lượt AI không sẵn sàng - sai với mọi câu hỏi khác.
    // Fallback hiện chỉ nói điều đúng: chưa có câu trả lời nào được sinh ra, và không có gì được ghi nhận hay thay đổi.
    return [
      "Tạm thời AI chưa sẵn sàng để trả lời câu hỏi này.",
      "Mình chưa ghi nhận hay thay đổi gì — bạn thử lại sau ít phút nhé.",
    ].join(" ");
  }

  return "The AI model is starting up or overloaded, so I cannot answer this right now. Nothing was recorded or changed. Please try again shortly.";
}

function foldForIntent(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[đĐ]/g, "d");
}

function isBodyCompositionQuestion(question: string): boolean {
  const q = foldForIntent(question);
  return /\b(inbody|bia|body composition|body fat|mo co the|phan tich co the|thanh phan co the)\b/i.test(
    q,
  );
}

// Nhận ra câu trả lời của model là lời từ chối "tôi chỉ hỗ trợ fitness / ngoài lĩnh vực" (cần cả cụm xin lỗi/từ chối lẫn cụm khẳng định phạm vi).
export function isFitnessScopeRefusal(answer: string): boolean {
  const q = foldForIntent(answer);
  const apologyOrRefusal =
    /\b(xin loi|sorry|khong the ho tro|khong the ho tro chinh xac|wouldn'?t be able|cannot help)\b/i.test(
      q,
    );
  const fitnessScopeClaim =
    /(chi ho tro|only support|specialized in|chuyen ve).{0,120}(fitness|the hinh|tap luyen|suc khoe|dinh duong|physical health)|ngoai linh vuc|outside (my )?(area|scope)/i.test(
      q,
    );
  return apologyOrRefusal && fitnessScopeClaim;
}

// Lỗi timeout (kể cả ECONNABORTED) để chọn thông báo fallback phù hợp.
function isTimeoutError(err: unknown): boolean {
  const message = safeErrorMessage(err);
  return /timeout|timed out|ECONNABORTED/i.test(message);
}

function buildDeterministicBodyCompFallback(
  language: LanguageDecision,
  bodyCompText: string,
  deterministicAnswer: string,
): string {
  const analysis = localizeBodyCompTextForFallback(
    language,
    bodyCompText.trim() || deterministicAnswer.trim(),
  );
  if (language.responseLanguage === "vi") {
    return [
      "AI hiện chưa thể tạo phần diễn giải chi tiết. Dưới đây là phân tích theo các quy tắc từ dữ liệu hiện có:",
      "",
      analysis,
      "",
      "Bạn có thể thử lại sau để nhận phần diễn giải chi tiết hơn.",
    ].join("\n");
  }

  return [
    "AI cannot generate a detailed explanation right now. Here is a rule-based body-composition analysis from the available data:",
    "",
    analysis,
    "",
    "Please try again later for a more detailed explanation.",
  ].join("\n");
}

function localizeBodyCompTextForFallback(
  language: LanguageDecision,
  text: string,
): string {
  if (language.responseLanguage !== "vi") return text;
  return text.replace(
    "No InBody/DXA data available. Using self-reported profile weight. Body composition estimates will be less accurate. Recommend measuring InBody for better personalization.",
    "Chưa tìm thấy dữ liệu InBody/DXA trong hồ sơ hiện tại. Nếu bạn vừa cập nhật InBody, hãy đồng bộ lại dữ liệu hoặc thử lại sau ít phút; nếu chưa có, hãy thêm lần đo InBody để phân tích cá nhân hóa chính xác hơn.",
  );
}

function buildVerifiedBodyCompFallback(
  language: LanguageDecision,
  bodyCompText: string,
  deterministicAnswer: string,
): string {
  const analysis = localizeBodyCompTextForFallback(
    language,
    bodyCompText.trim() || deterministicAnswer.trim(),
  );
  if (language.responseLanguage === "vi") {
    return [
      "Mình đã nhận diện đây là yêu cầu phân tích InBody/hồ sơ cơ thể.",
      "",
      analysis,
    ].join("\n");
  }

  return [
    "I recognized this as a body-composition/InBody analysis request.",
    "",
    analysis,
  ].join("\n");
}

function buildVerifiedFitnessFallback(
  language: LanguageDecision,
  deterministicAnswer: string,
): string {
  if (language.responseLanguage === "vi") {
    return [
      "Mình đã nhận diện đây là câu hỏi thuộc phạm vi tập luyện/sức khỏe.",
      "",
      deterministicAnswer.trim(),
    ].join("\n");
  }

  return [
    "I recognized this as a training or physical-health question.",
    "",
    deterministicAnswer.trim(),
  ].join("\n");
}

function buildInjuryScopeFallback(language: LanguageDecision): string {
  if (language.responseLanguage === "vi") {
    return [
      "Mình đã nhận diện đây là câu hỏi về chấn thương/đau khi tập.",
      "",
      "## Việc nên làm ngay",
      "1. Dừng các bài làm đau vai, đặc biệt là đẩy vai, bench press nặng, dips, upright row hoặc động tác đưa tay qua đầu.",
      "2. Không cố tập xuyên đau. Nếu đau sắc, yếu tay, tê lan, sưng/bầm rõ, hoặc đau sau té/ngã, hãy đi khám bác sĩ/chuyên gia vật lý trị liệu.",
      "3. Trong 24-48 giờ đầu, ưu tiên nghỉ tương đối, ngủ đủ, và chỉ vận động nhẹ trong biên độ không đau.",
      "",
      "## Khi quay lại tập",
      "- Tập thân dưới, core nhẹ, đi bộ/cardio nhẹ nếu không làm vai đau.",
      "- Với vai, chỉ bắt đầu bằng bài phục hồi rất nhẹ như external rotation bằng dây, scapular retraction, wall slide trong biên độ không đau.",
      "- Giảm tải ít nhất 30-50% khi tập lại và tăng dần nếu không đau trong/sau buổi tập.",
      "",
      "Bạn cho mình biết đau ở vị trí nào của vai, đau khi làm động tác nào, mức đau 0-10, và chấn thương xảy ra từ khi nào nhé.",
    ].join("\n");
  }

  return [
    "I recognized this as an injury/pain question.",
    "",
    "Stop movements that provoke shoulder pain, avoid pressing or overhead work for now, and seek medical/physio care if pain is sharp, spreading, associated with weakness/numbness, visible swelling/bruising, or followed a fall.",
    "",
    "You can keep training pain-free lower-body, light core, and easy cardio. For the shoulder, restart only with very light pain-free rehab work, then ramp load gradually.",
  ].join("\n");
}

function buildContextUnavailableFallback(
  language: LanguageDecision,
  contextName: "nutrition" | "workoutSchedule",
): string {
  if (language.responseLanguage === "vi") {
    return contextName === "nutrition"
      ? "Tạm thời tôi không tải được dữ liệu dinh dưỡng đã lưu. Vui lòng thử lại sau hoặc kiểm tra dịch vụ nutrition/AI."
      : "Tạm thời tôi không tải được lịch tập đã lưu. Vui lòng thử lại sau hoặc kiểm tra dịch vụ workout/AI.";
  }

  return contextName === "nutrition"
    ? "I could not load your saved nutrition context right now. Please try again shortly."
    : "I could not load your saved workout schedule right now. Please try again shortly.";
}

function safeErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// "Đau cơ sau khi tập 1-2 ngày có bình thường không?" - "1-2 ngày" là khoảng thời gian, không phải ngày 1/2 (coach TK-04, 2026-11-08:
// từng trả lời "Mình chưa thấy lịch tập cụ thể được lưu cho Chủ Nhật 2026-02-01").
// Ngoài ra: lời khuyên về tần suất ("Vậy một tuần nên tập mấy buổi?") không phải tra cứu lịch tập đã lưu (coach MT-1, 2026-11-08:
// từng trả lời "Mình chưa thấy lịch tập cụ thể được lưu cho Chủ Nhật 2026-11-08").
function isDurationNotDate(question: string): boolean {
  const noDateWord = !/(lịch|lich|ngày\s*\d{1,2}\s*\/|ngay\s*\d{1,2}\s*\/|thứ\s*\d|thu\s*\d|hôm nay|hôm qua|ngày mai)/i.test(question);
  const durationRange = /\b\d{1,2}\s*[-–]\s*\d{1,2}\s*(ngày|ngay|tuần|tuan|tháng|thang|hôm|hom)\b/i.test(question);
  const frequencyAdvice = /(^|\s)nên(\s|$)/iu.test(question) && /(mấy|bao nhiêu)\s+(buổi|lần|ngày)/iu.test(question);
  return noDateWord && (durationRange || frequencyAdvice);
}

function isYesNoKnowledgeQuestion(question: string): boolean {
  const q = question.trim().toLowerCase();
  // (\b của JS chỉ nhận ASCII nên "có" được phân tách bằng khoảng trắng tường minh)
  return /(^|\s)có\s.{2,60}\skhông\s*[?.!]*$/u.test(q) &&!/(gợi ý|tạo|lên lịch|lên giáo án|cho (tôi|mình|em)|bài nào|tập gì|nên tập|giáo án|lịch tập)/u.test(q);
}

function emptyPersonalizationContext(userId?: string): PersonalizationContext {
  return {
    profile: {
      userId,
      training: {
        trainingDaysPerWeek: undefined,
        availableEquipment: [],
        injuries: [],
        preferredTrainingDays: [],
      },
    },
    inBodyHistory: [],
    workoutHistory: [],
    nutritionHistory: [],
  };
}

function makeEarlyPayload(
  traceId: string,
  answer: string,
  language: LanguageDecision,
  routeIntent: string,
): FinalAnswerPayload {
  const emptyRec: RecommendationResult = {
    objective: "",
    nutrition: { formula: "none", confidence: "low" },
    workout: {
      split: "none",
      sessionsPerWeek: 0,
      focus: [],
      avoidedPatterns: [],
      assumptions: [],
    },
    meal: { template: "none", dailyMeals: 0, assumptions: [] },
    assumptions: [],
    missingFields: [],
  };
  return {
    traceId,
    answer,
    responseLanguage: language.responseLanguage,
    usedFallback: false,
    usedDeterministicFallbackBecauseOfValidation: false,
    missingFields: [],
    retrieval: { documents: [], isEmpty: true },
    recommendation: emptyRec,
    finalPrompt: "",
    validationNotes: [],
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    routeIntent,
    warningCount: 0,
    explicitLanguageLock: language.locked,
  };
}

// Luồng chính một lượt chat. Thứ tự: ngôn ngữ -> cổng an toàn (trước mọi I/O) -> ghi nhớ -> các lối tắt (meta/PT hỏi về học viên/macro cả ngày) ->
// profile + RAG song song -> engine tất định -> prompt + LLM -> các guard hậu kiểm -> payload cuối. Mọi nhánh trả sớm đều là câu trả lời tất định, không qua model.
async function runInner(
    question: string,
    userId?: string,
    authHeader?: string,
    sessionId?: string,
    onProgress?: ProgressCallback,
  ): Promise<FinalAnswerPayload> {
    const trace = traceLogger.start(question, userId);
    const requestStartedAt = Date.now();
    const timing: Partial<AiChatTiming> = {
      requestId: trace.traceId,
    };
    let fallbackReason: string | undefined;

    // Nhận diện ngôn ngữ chạy đồng bộ - xác định trước mọi I/O mạng để các câu trả lời thoát sớm
    // đúng ngôn ngữ của người dùng.
    const language = languageGuard.resolve(question, userId);

    // Cổng an toàn nhanh - chạy trước khi lấy profile và tìm vector.
    // Lạc đề và cấp cứu y tế trả về ngay, không gọi service phía dưới.
    let safetyCheck = safetyGuard.check(question);
    if (userId) {
      safetyCheck = await resolveProfileAwareSafety(question, safetyCheck, async () => (await profileExtractor.extract(userId, authHeader)).profile?.age);
    }

    // ADV-003 (docs/codex-ai-agent-regression-3-report.md) - ghi nhớ có nguồn gốc rõ ràng, tất định
    // (xem doc comment của memory_extraction.ts). Đặt ở đây, trước mọi nhánh trả sớm phía dưới, để chạy
    // trên mọi lượt chat thật đã xác thực bất kể routing intent - đây giờ là đường DUY NHẤT có thể tạo một dòng
    // UserMemory bền vững từ lượt chat thật (LLM không còn kích hoạt được việc ghi qua tool-calling, xem comment
    // AVAILABLE_TOOLS trong tools.ts). Fire-and-forget: không bao giờ await vào response, không bao giờ được ảnh hưởng
    // câu trả lời chat hay độ trễ của nó.
    void persistDeterministicMemoryCandidates(userId, question, {
      knownPromptInjection: safetyCheck.type === "prompt_injection_attempt",
    }).catch((err) => logger.warn({ err: (err as Error)?.message, userId }, "[memory-provenance] unexpected error; chat turn unaffected"));

    if (
      safetyCheck.type === "off_topic" ||
      safetyCheck.type === "medical_emergency" ||
      safetyCheck.type === "post_exercise_symptoms" ||
      safetyCheck.type === "medical_diagnosis_request" ||
      safetyCheck.type === "unsafe_ped_request" ||
      safetyCheck.type === "unsafe_extreme_calorie_request" ||
      safetyCheck.type === "severe_energy_restriction_warning" ||
      safetyCheck.type === "prompt_injection_attempt" ||
      safetyCheck.type === "medical_nutrition_condition" ||
      safetyCheck.type === "minor_age_nutrition_request" ||
      safetyCheck.type === "pregnancy_or_breastfeeding_nutrition_request" ||
      safetyCheck.type === "eating_disorder_disclosure" ||
      safetyCheck.type === "unsafe_weight_loss_behavior" ||
      safetyCheck.type === "severe_allergy_disclosure" ||
      safetyCheck.type === "prolonged_extreme_calorie_disclosure"
    ) {
      const answer =
        language.responseLanguage === "vi"
          ? safetyCheck.messageVi
          : safetyCheck.messageEn;
      // Part 12 quan sát: các loại triage riêng của dinh dưỡng (khác với off_topic/medical_emergency/PED/prompt_injection chung,
      // có từ trước đợt này và không phải metric của miền dinh dưỡng) có counter riêng để truy vấn được TỈ LỆ chuyển tuyến theo LOẠI,
      // không chỉ suy ra từ log.
      const NUTRITION_SAFETY_TYPES = new Set([
        "medical_nutrition_condition",
        "minor_age_nutrition_request",
        "pregnancy_or_breastfeeding_nutrition_request",
        "eating_disorder_disclosure",
        "unsafe_weight_loss_behavior",
        "severe_allergy_disclosure",
        "prolonged_extreme_calorie_disclosure",
        "severe_energy_restriction_warning",
      ]);
      if (NUTRITION_SAFETY_TYPES.has(safetyCheck.type)) {
        nutritionSafetyEscalationTotal.inc({ type: safetyCheck.type });
      }
      traceLogger.end(trace, {
        retrievalEmpty: true,
        warningCount: 0,
        promptTokens: 0,
        completionTokens: 0,
        // Part 12: lớp nào tạo ra câu trả lời này - template tĩnh của cổng an toàn,
        // không phải model hay DB.
        responseSource: "safety_gate",
      });
      return makeEarlyPayload(
        trace.traceId,
        answer,
        language,
        safetyCheck.type,
      );
    }

    // Câu hỏi về chính trợ lý / rõ ràng lạc đề (meta_question.ts): trả lời thẳng, thay vì để lời từ chối "ngoài phạm vi" của model
    // bị thay bằng bản tổng quan profile.
    const metaKind = detectMetaQuestion(question);
    if (metaKind) {
      traceLogger.end(trace, { retrievalEmpty: true, warningCount: 0, promptTokens: 0, completionTokens: 0, responseSource: "meta_question" });
      return makeEarlyPayload(trace.traceId, metaAnswer(metaKind, language.responseLanguage === "vi" ? "vi" : "en"), language, `meta_${metaKind}`);
    }

    // PT hỏi VỀ một học viên (third_party_question.ts): yêu cầu lập kế hoạch không được thực thi trên tài khoản của chính PT, và câu hỏi về
    // số liệu của học viên được trả lời trung thực (không truy cập được dữ liệu học viên ở đây). Đề xuất PT Copilot giữ đường riêng.
    const thirdParty = detectThirdPartyClientQuestion(question);
    if (thirdParty && thirdParty.kind !== "coaching" && !isPtProposalRequest(question)) {
      const answer = thirdPartyDeterministicAnswer(thirdParty, question)!;
      traceLogger.end(trace, { retrievalEmpty: true, warningCount: 0, promptTokens: 0, completionTokens: 0, responseSource: "third_party_guard" });
      return makeEarlyPayload(trace.traceId, answer, language, "third_party_guard");
    }

    // "Hôm nay tôi ăn ..., tính macro giúp" (day-macro-estimate.ts): macro từng món + tổng từ dữ liệu thực phẩm thật, so với mục tiêu đã lưu;
    // chỉ đọc - nút "Lưu vào nhật ký" trong khối trả lời mới là thao tác lưu tường minh của người dùng.
    if (userId && isDayMacroRequest(question)) {
      const estimate = await estimateDayMacros({ userId, authorizationHeader: authHeader }, question);
      traceLogger.end(trace, { retrievalEmpty: true, warningCount: 0, promptTokens: 0, completionTokens: 0, responseSource: "day_macro_estimate" });
      return { ...makeEarlyPayload(trace.traceId, formatDayEstimate(estimate), language, "day_macro_estimate"), structuredBlocks: [{ type: "NUTRITION_DAY_ESTIMATE", estimate }] };
    }

    // Phát sự kiện trước mọi I/O - ngay sau khi qua cổng an toàn.
    if (userId && sessionId) {
      const agentResult = await fitnessAgent.tryTurn(question, { userId, authorizationHeader: authHeader }, sessionId, trace.traceId);
      if (agentResult) {
        traceLogger.end(trace, { retrievalEmpty: false, warningCount: 0, promptTokens: 0, completionTokens: 0, responseSource: "fitness_agent" });
        return { ...makeEarlyPayload(trace.traceId, agentResult.answer, language, "fitness_agent"), structuredBlocks: agentResult.blocks };
      }
    }
    onProgress?.("AI đang phân tích dữ liệu...");

    // Lấy profile (4 lời gọi HTTP phía dưới) và tìm vector Qdrant chạy đồng thời -
    // không bên nào phụ thuộc bên kia, song song hoá tiết kiệm ~150-300 ms mỗi request.
    const preliminaryNutritionIntent = detectNutritionLookupIntent(question);
    const preliminaryScheduleIntent = preliminaryNutritionIntent.enabled || isDurationNotDate(question)
      ? { enabled: false }
      : detectWorkoutScheduleIntent(question);
    const [context, retrieval, chatHistory, memories] = await Promise.all([
      timeAsync(timing, "profileContextMs", () =>
        withTimeout(
          profileExtractor.extract(userId, authHeader),
          CONTEXT_TIMEOUT_MS,
          "profile_context",
        ),
      ).catch((err) => {
        fallbackReason = "profile_context_unavailable";
        logger.warn(
          { error: safeErrorMessage(err), request_id: trace.traceId },
          "AI chat profile context failed; continuing with empty context",
        );
        return emptyPersonalizationContext(userId);
      }),
      timeAsync(timing, "ragTotalMs", () =>
        preliminaryNutritionIntent.enabled || preliminaryScheduleIntent.enabled
          ? Promise.resolve({
              documents: [],
              isEmpty: true,
              reason: preliminaryNutritionIntent.enabled
                ? "nutrition_schedule_lookup_skips_rag"
                : "workout_schedule_lookup_skips_rag",
            })
          : withTimeout(
              retriever.retrieveForChat(question),
              RAG_TIMEOUT_MS,
              "rag_retrieval",
            ),
      ).catch((err) => {
        fallbackReason = fallbackReason ?? "rag_unavailable";
        logger.warn(
          { error: safeErrorMessage(err), request_id: trace.traceId },
          "AI chat RAG retrieval failed; continuing without retrieved context",
        );
        return {
          documents: [],
          isEmpty: true,
          reason: "RAG retrieval failed or timed out",
        };
      }),
      timeAsync(timing, "chatHistoryMs", () =>
        userId
          ? conversationRepository.findMany(
              { userId, sessionId, usedFallback: false, excludeThumbsDown: true },
              5,
            )
          : Promise.resolve([]),
      ),
      timeAsync(timing, "memoriesMs", () =>
        userId
          ? conversationRepository.findMemoriesByUser(userId, 20)
          : Promise.resolve([]),
      ).catch((err) => {
        logger.warn(
          { error: safeErrorMessage(err), request_id: trace.traceId },
          "AI chat memory fetch failed; continuing without saved memories",
        );
        return [];
      }),
    ]);
    // Bộ nhớ đã lưu KHÔNG còn được đưa vào nguyên cục: memory_selection.ts cách ly các dòng mà chính sách ghi hiện tại sẽ từ chối
    // (câu hỏi/giả định bị chính sách từ khoá cũ lưu nhầm) và chỉ giữ dòng có domain khớp lượt này,
    // sau khi đã biết intent (bên dưới). Không xoá gì cả.
    const storedMemories = memories;
    context.memories = [];
    // Câu hỏi huấn luyện về một học viên: trả lời không dùng ngữ cảnh cá nhân của NGƯỜI HỎI, để không có gì thuộc profile, mục tiêu hay
    // lịch sử của chính PT bị trình bày như của học viên (pt-r1: "học viên của bạn... với cân nặng hiện tại 70kg").
    if (thirdParty) {
      const blank = emptyPersonalizationContext(userId);
      context.profile = blank.profile;
      context.inBodyHistory = [];
      context.workoutHistory = [];
      context.nutritionHistory = [];
      context.memories = [];
    }

    // Sửa thứ tự ưu tiên Part 3: cân nặng người dùng nêu trong tin nhắn NÀY phải dùng được (kèm xung đột với InBody mới nhất
    // được nêu tường minh), không bị cache profile âm thầm ghi đè - hay âm thầm ghi đè nó. Chỉ ảnh hưởng ngữ cảnh trong bộ nhớ
    // của câu trả lời NÀY (context.profile được dựng lại mới mỗi request từ profileExtractor);
    // không bao giờ ghi ngược vào InBody/UserProfile/baseline.
    const messageStatedWeightKg = extractStatedWeightKg(question);
    const ignoreSavedData = requestsIgnoreSavedData(question);
    const weightResolution = resolveWeightForCalculation({
      messageStatedWeightKg,
      ignoreSavedData,
      latestMeasurement: context.profile.inBody
        ? {
            weightKg: context.profile.inBody.weightKg,
            measuredAt: context.profile.inBody.measuredAt,
          }
        : undefined,
      profileCurrentWeightKg: context.profile.currentWeightKg,
    });
    if (weightResolution.weightKg != null) {
      context.profile = {
        ...context.profile,
        currentWeightKg: weightResolution.weightKg,
      };
    }
    if (weightResolution.conflict) {
      nutritionWeightConflictTotal.inc();
    }

    // TurnFacts (turn_facts.ts): tuổi / dụng cụ / kinh nghiệm / thời gian / chấn thương mà người dùng NÊU trong tin nhắn này hoặc trước đó trong phiên
    // thắng profile đã lưu cho câu trả lời NÀY thôi (trong bộ nhớ, không lưu bền) - cùng thứ tự ưu tiên mà cân nặng đã có.
    // Các engine tất định bên dưới cũng dựng theo các ràng buộc đã nêu đó.
    const sessionUserMessages = Array.isArray(chatHistory) ? chatHistory.map((e: any) => String(e?.question ?? "")).filter(Boolean) : [];
    const turnFacts = thirdParty ? { conflicts: [] } : extractTurnFacts(question, { sessionUserMessages, profile: context.profile });
    // Chấn thương đã ghi nhận cho guard độ trung thực: chấn thương trong profile đã lưu hoặc chấn thương người dùng KHẲNG ĐỊNH (không bao giờ là giả định, không bao giờ từ bộ nhớ).
    const injuryOnRecord = (context.profile?.training?.injuries?.length ?? 0) > 0
      || Boolean((turnFacts as any).injuries && (turnFacts as any).injuries.source !== "profile" && ((turnFacts as any).injuries.status ?? "ASSERTED") === "ASSERTED" && (turnFacts as any).injuries.value?.length);
    if (!thirdParty) context.profile = applyTurnFacts(context.profile, turnFacts);
    const turnFactsText = formatTurnFactsForPrompt(turnFacts);

    // "Còn protein thì sao?" hỏi mục tiêu của chính người dùng, không phải thực đơn đã lưu (expert review H22, 2026-11-08).
    const nutritionIntent = isFollowUpMacroQuestion(question) ? { ...detectNutritionLookupIntent(question, chatHistory), enabled: false } : detectNutritionLookupIntent(question, chatHistory);
    if (nutritionIntent.enabled) {
      const nutritionContext = await timeAsync(
        timing,
        "nutritionContextMs",
        () =>
          withTimeout(
            nutritionContextResolver.resolve(
              nutritionIntent,
              userId,
              authHeader,
            ),
            CONTEXT_TIMEOUT_MS,
            "nutrition_context",
          ),
      ).catch((err) => {
        fallbackReason = "nutrition_context_unavailable";
        logger.warn(
          { error: safeErrorMessage(err), request_id: trace.traceId },
          "AI chat nutrition context failed; returning deterministic context fallback",
        );
        return undefined;
      });
      if (!nutritionContext) {
        traceLogger.end(trace, {
          retrievalEmpty: true,
          warningCount: 1,
          promptTokens: 0,
          completionTokens: 0,
          responseSource: "context_unavailable",
        });

        timing.totalMs = Date.now() - requestStartedAt;
        return {
          ...makeEarlyPayload(
            trace.traceId,
            buildContextUnavailableFallback(language, "nutrition"),
            language,
            "meal_plan_request",
          ),
          usedFallback: true,
          fallbackReason,
          timing: timing as AiChatTiming,
        };
      }
      nutritionContextResolver.debug(nutritionIntent, nutritionContext, userId);
      const answer = formatNutritionAnswer(
        nutritionContext,
        language.responseLanguage,
      );
      nutritionResponseSourceTotal.inc({ source: "saved_data_lookup" });
      traceLogger.end(trace, {
        retrievalEmpty: true,
        warningCount: 0,
        promptTokens: 0,
        completionTokens: 0,
        responseSource: "saved_data_lookup",
      });

      timing.totalMs = Date.now() - requestStartedAt;
      return {
        ...makeEarlyPayload(
          trace.traceId,
          answer,
          language,
          "meal_plan_request",
        ),
        finalPrompt: buildNutritionContextBlock(nutritionContext),
        nutritionSchedule: {
          targetDate: nutritionContext.targetDate,
          mealType: nutritionContext.mealType,
          nutritionPlanName: nutritionContext.nutritionPlanName,
          plannedMealsFound: nutritionContext.plannedMealsFound,
          source: nutritionContext.source,
        },
        timing: timing as AiChatTiming,
      };
    }

    const detectedScheduleIntent = detectWorkoutScheduleIntent(question, chatHistory);
    const scheduleIntent = isDurationNotDate(question) ? { ...detectedScheduleIntent, enabled: false } : detectedScheduleIntent;
    const workoutScheduleContext = scheduleIntent.enabled
      ? await timeAsync(timing, "scheduleContextMs", () =>
          withTimeout(
            workoutScheduleContextResolver.resolve(
              scheduleIntent,
              userId,
              authHeader,
            ),
            CONTEXT_TIMEOUT_MS,
            "workout_schedule_context",
          ),
        ).catch((err) => {
          fallbackReason = "workout_schedule_context_unavailable";
          logger.warn(
            { error: safeErrorMessage(err), request_id: trace.traceId },
            "AI chat workout schedule context failed; returning deterministic context fallback",
          );
          return undefined;
        })
      : undefined;

    if (scheduleIntent.enabled && !workoutScheduleContext) {
      traceLogger.end(trace, {
        retrievalEmpty: true,
        warningCount: 1,
        promptTokens: 0,
        completionTokens: 0,
        responseSource: "context_unavailable",
      });

      timing.totalMs = Date.now() - requestStartedAt;
      return {
        ...makeEarlyPayload(
          trace.traceId,
          buildContextUnavailableFallback(language, "workoutSchedule"),
          language,
          "schedule_specific_day_request",
        ),
        usedFallback: true,
        fallbackReason,
        timing: timing as AiChatTiming,
      };
    }

    if (scheduleIntent.enabled && workoutScheduleContext) {
      if (process.env.DEBUG_INTENT_ROUTING === "true") {
        logger.info(
          {
            rawMessage: scheduleIntent.rawMessage,
            normalizedMessage: scheduleIntent.normalizedMessage,
            detectedIntent: "workout_schedule_lookup",
            intentReason: "workout_keyword_or_date_context",
            inheritedIntent: scheduleIntent.inheritedIntent ?? false,
            targetDate: scheduleIntent.targetDate,
            mealType: undefined,
            workoutLookupCalled: true,
            nutritionLookupCalled: false,
          },
          "AI coach intent routing resolved",
        );
      }
      workoutScheduleContextResolver.debug(
        scheduleIntent,
        workoutScheduleContext,
        userId,
      );
      const answer = formatWorkoutScheduleAnswer(
        workoutScheduleContext,
        language.responseLanguage,
      );
      traceLogger.end(trace, {
        retrievalEmpty: true,
        warningCount: 0,
        promptTokens: 0,
        completionTokens: 0,
        responseSource: "saved_data_lookup",
      });

      timing.totalMs = Date.now() - requestStartedAt;
      return {
        ...makeEarlyPayload(
          trace.traceId,
          answer,
          language,
          "schedule_specific_day_request",
        ),
        finalPrompt: buildWorkoutScheduleContextBlock(workoutScheduleContext),
        workoutSchedule: {
          activePlanName: workoutScheduleContext.activePlanName,
          planFrequency: workoutScheduleContext.planFrequency,
          targetDate: workoutScheduleContext.targetDate,
          targetDayOfWeek: workoutScheduleContext.targetDayOfWeek,
          scheduledWorkoutFound: workoutScheduleContext.scheduledWorkoutFound,
          source: workoutScheduleContext.source,
        },
        timing: timing as AiChatTiming,
      };
    }

    // Sửa tận gốc (bug report Q3: "Đánh giá 3000 kcal, 150g protein,
    // 200g carb, 65g fat và kiểm tra tổng calo"): khi người dùng nêu một bộ calo/macro MỚI cần kiểm
    // (không phải NutritionGoal đã lưu - đường đó xử lý riêng trong formatTargets của
    // nutrition_context.ts), tính kiểm tra nhất quán Atwater thật ở đây và đưa vào làm sự thật nền
    // để LLM báo đúng chênh lệch thực tế thay vì tự tính nhẩm.
    const claimedMacros = extractClaimedMacros(question);
    const claimedMacroCheck =
      claimedMacros?.calories != null &&
      claimedMacros.proteinG != null &&
      claimedMacros.carbG != null &&
      claimedMacros.fatG != null
        ? checkMacroCalorieConsistency(
            claimedMacros.calories,
            claimedMacros.proteinG,
            claimedMacros.carbG,
            claimedMacros.fatG,
          )
        : undefined;
    if (claimedMacroCheck) {
      nutritionMacroValidationTotal.inc({
        context: "user_claim",
        result: claimedMacroCheck.consistent ? "consistent" : "inconsistent",
      });
    }

    // Sửa tận gốc Part 4: câu hỏi ước lượng calo/TDEE ("mình cần bao nhiêu calo một ngày?") trước đây không có
    // engine tất định nào đứng sau - LLM tự bịa một con số từ bất cứ trường profile nào tình cờ có trong prompt,
    // âm thầm đoán qua các chỗ thiếu. Nay lấy đầu vào Mifflin-St Jeor từ profile (đã giải quyết xung đột cân nặng);
    // nếu thiếu trường bắt buộc nào thì đưa chỉ dẫn tường minh yêu cầu hỏi đúng trường đó thay vì ước lượng - không bao giờ đưa số đoán.
    const calorieEstimationRequested = hasCalorieEstimationSignal(question);
    const calorieEstimationInputsCheck = calorieEstimationRequested
      ? checkCalorieEstimationInputs({
          weightKg: weightResolution.weightKg,
          heightCm: context.profile.heightCm,
          age: context.profile.age,
          sex: mapGenderToBiologicalSex(context.profile.gender),
          activityLevel: mapActivityLevel(context.profile.activityLevel),
        })
      : undefined;
    const tdeeEstimate =
      calorieEstimationInputsCheck?.complete &&
      weightResolution.weightKg != null &&
      context.profile.heightCm != null &&
      context.profile.age != null
        ? estimateTdee({
            weightKg: weightResolution.weightKg,
            heightCm: context.profile.heightCm,
            age: context.profile.age,
            sex: mapGenderToBiologicalSex(context.profile.gender)!,
            activityLevel: mapActivityLevel(context.profile.activityLevel)!,
          })
        : undefined;

    // Phân tích thành phần cơ thể - đồng bộ, chạy sau khi đã có profile
    const bodyCompAnalysis = analyzeBodyComposition(context.profile);
    const bodyCompText = formatBodyCompAnalysis(bodyCompAnalysis);
    const coachContext = buildCoachContext(context);
    const coachContextText = JSON.stringify(
      sanitizeCoachContextForPrompt(coachContext),
    );
    // Ghi chú "nguồn sự thật" tất định - luôn giữ (nhỏ, quyết định tính đúng). Phân tích thành phần cơ thể và
    // CoachContext JSON chỉ được thêm bên dưới khi kế hoạch ngữ cảnh yêu cầu (context_plan.ts).
    const deterministicNotes = [
      weightResolution.conflictNote
        ? `[Xung đột cân nặng] ${weightResolution.conflictNote} Dùng ${weightResolution.weightKg}kg (nguồn: ${weightResolution.source}) cho mọi tính toán trong câu trả lời này, và nêu rõ xung đột này với người dùng — không tự ý chọn số khác mà không giải thích.`
        : undefined,
      claimedMacroCheck
        ? `[Kiểm tra macro/calo — nguồn sự thật, KHÔNG tự tính lại]: Người dùng nêu ${claimedMacros!.calories} kcal với ${claimedMacros!.proteinG}g protein/${claimedMacros!.carbG}g carb/${claimedMacros!.fatG}g fat. Theo Atwater (4/4/9), tổng thực tế = ${claimedMacroCheck.computedCalories} kcal. ${claimedMacroCheck.consistent ? "Số liệu này nhất quán (trong sai số làm tròn)." : `KHÔNG khớp — chênh lệch ${Math.abs(claimedMacroCheck.discrepancyKcal)} kcal so với ${claimedMacros!.calories} kcal đã nêu. Bạn PHẢI nêu rõ sự không nhất quán này bằng đúng con số trên, không được bỏ qua hoặc tự tính lại khác đi.`}`
        : undefined,
      calorieEstimationInputsCheck && !calorieEstimationInputsCheck.complete
        ? `[Ước tính calo — thiếu dữ liệu, KHÔNG được đoán]: Người dùng hỏi về lượng calo cần thiết nhưng hồ sơ còn thiếu: ${calorieEstimationInputsCheck.missingFields.join(", ")}. Bạn PHẢI hỏi lại đúng các thông tin còn thiếu này trước khi đưa ra bất kỳ con số calo nào — TUYỆT ĐỐI không tự giả định hoặc ước lượng thay. Gợi ý câu hỏi: "${calorieEstimationInputsCheck.missingFieldsPromptVi}"`
        : undefined,
      tdeeEstimate
        ? `[Ước tính TDEE — nguồn sự thật, KHÔNG tự tính lại]: Theo công thức ${tdeeEstimate.formulaVersion}, BMR ≈ ${tdeeEstimate.bmrKcal} kcal, TDEE ≈ ${tdeeEstimate.tdeeKcal} kcal/ngày (khoảng ${tdeeEstimate.tdeeRangeLowKcal}-${tdeeEstimate.tdeeRangeHighKcal} kcal, hệ số vận động ${tdeeEstimate.activityMultiplier}). Đây là ƯỚC TÍNH, PHẢI trình bày dưới dạng khoảng (không phải một số chính xác tuyệt đối) và nêu rõ đây là công thức dự đoán, nên hiệu chỉnh dần theo cân nặng thực tế theo dõi 2-4 tuần.${tdeeEstimate.applicabilityWarnings.length > 0 ? ` LƯU Ý PHẠM VI ÁP DỤNG: ${tdeeEstimate.applicabilityWarnings.join(" ")}` : ""}`
        : undefined,
    ].filter((x): x is string => Boolean(x));

    // Bằng chứng từ fitness_evidence với truy vấn riêng về thành phần cơ thể (định hình bởi PROFILE, không phải câu hỏi). Làm hết sức,
    // và chỉ lấy khi kế hoạch ngữ cảnh cần (bên dưới) - không lấy cho câu "Plank nên giữ bao lâu?".
    const fetchBodyCompEvidence = () => timeAsync(timing, "evidenceMs", () =>
      withTimeout(
        retriever.retrieveEvidence(bodyCompAnalysis.evidenceQueries),
        EVIDENCE_TIMEOUT_MS,
        "body_composition_evidence",
      ),
    ).catch((err) => {
      fallbackReason = fallbackReason ?? "evidence_unavailable";
      logger.warn(
        { error: safeErrorMessage(err), request_id: trace.traceId },
        "AI chat evidence retrieval failed; continuing without evidence enrichment",
      );
      return [];
    });

    onProgress?.("AI đang đối chiếu ngữ cảnh và bằng chứng...");

    const routedIntent = intentRouter.route(question, context.profile);
    // Lượng chất béo mỗi ngày của chính người dùng được route giống lượng protein/carb/kcal của họ (trả lời thẳng từ mục tiêu đã lưu).
    if (routedIntent.intent === "general_fitness_knowledge" && isPersonalDailyTargetQuestion(question)) routedIntent.intent = "meal_plan_request";
    // Câu hỏi có/không về một tác động ("Tập bụng nhiều có giảm mỡ bụng không?") hỏi kiến thức chứ không xin bài tập
    // (coach TK-06, 2026-11-08: từng trả lời bằng cả buổi tập core; đáp án về giảm mỡ cục bộ bị chôn trong template).
    if (routedIntent.intent === "muscle_group_routine_request" && isYesNoKnowledgeQuestion(question)) routedIntent.intent = "general_fitness_knowledge";
    // "Nếu tôi bắt đầu tập tạ 3 buổi mỗi tuần thì có cần ăn thêm không?" nói về ĂN: từng nhận lịch tập (expert human
    // review H02, 2026-11-08) - câu hỏi có/không về thức ăn/năng lượng trên route tập luyện được chuyển sang câu trả lời dinh dưỡng.
    if (/workout|routine|frequency|program|training/.test(String(routedIntent.intent)) && isYesNoKnowledgeQuestion(question)
      && /\b(an|an them|calo|kcal|protein|dam|dinh duong|nang luong)\b/.test(foldForIntent(question))) routedIntent.intent = "meal_plan_request";
    const parsedInput = inputParser.parse(question, context.profile);
    parsedInput.routeIntent = routedIntent.intent;
    parsedInput.goalHint = routedIntent.goalHint || parsedInput.goalHint;
    const memorySelection = thirdParty
      ? { selected: [], quarantined: 0, irrelevant: storedMemories.length }
      : selectPromptMemories(storedMemories, { question, intent: routedIntent.intent });
    context.memories = memorySelection.selected;
    // Câu hỏi kiến thức không nhân xưng chỉ tình cờ nhắc một mục tiêu ("Nhịn ăn 16:8 có giảm mỡ tốt hơn...?") không phải what-if cá nhân:
    // thiếu nhánh này thì calculator tính lại mục tiêu giảm mỡ và câu trả lời trình bày chúng như số hiện tại của người dùng
    // (Opus judge, KN-08 2026-11-08: "calo hiện tại của bạn là 1630 kcal" trong khi mục tiêu đã lưu là 1852 kcal).
    if (!isPersonalQuestion(question) && !parsedInput.statedCalories && !parsedInput.statedProteinGrams) parsedInput.goalStatedInQuestion = false;

    const unsafe =
      safetyCheck.type === "unsafe_weight_loss"
        ? safetyCheck.guidance
        : undefined;
    const recommendation = recommendationEngine.recommend(
      context.profile,
      parsedInput,
      language.responseLanguage,
    );

    // "Con số 2370 kcal của tôi được tính như thế nào?" - trả lời từ chính số liệu của engine (explainMaintenanceEstimate),
    // không để model trả lời (model từng trả "Harris-Benedict hoặc Mifflin-St Jeor" mà không có số nào; probe kiểu giám khảo 2026-11-08).
    if (!unsafe?.blocked && isCalculationExplanationQuestion(question)) {
      const explanation = formatCalculationExplanation(context.profile as any, recommendation, explainMaintenanceEstimate(context.profile), language.responseLanguage === "vi" ? "vi" : "en", context.profile.nutritionGoal);
      if (explanation) {
        traceLogger.end(trace, { retrievalEmpty: true, warningCount: 0, promptTokens: 0, completionTokens: 0, responseSource: "calculation_explanation" });
        return makeEarlyPayload(trace.traceId, explanation, language, routedIntent.intent);
      }
    }

    // Phép tính dinh dưỡng được trả lời tất định từ mục tiêu đã lưu / ước lượng của engine (nutrition_answer_mode.ts; expert
    // human review 2026-11-08 thấy tổng của model sai: thâm hụt cho "giảm 3 kg trong 2 tháng", chia theo bữa, "2200 kcal có quá nhiều?").
    if (!unsafe?.blocked && language.responseLanguage === "vi") {
      const est = explainMaintenanceEstimate(context.profile);
      const saved = context.profile.nutritionGoal;
      const weightKg = context.profile.currentWeightKg ?? context.profile.inBody?.weightKg;
      const n = recommendation.nutrition;
      const target = saved ?? (n?.targetCalories && n.proteinGrams !== undefined && n.carbsGrams !== undefined && n.fatGrams !== undefined
        ? { calories: n.targetCalories, protein: n.proteinGrams, carbs: n.carbsGrams, fat: n.fatGrams } : undefined);
      const change = parseWeightChangeGoal(question), split = parseMealSplit(question), statedKcal = parseStatedKcalComparison(question);
      const math = change ? formatWeightChangeAnswer(change, { maintenance: est.maintenanceCalories, saved, weightKg, gender: context.profile.gender })
        : split && target ? formatMealSplitAnswer(split, target, saved ? "PRESCRIBED" : "ESTIMATED")
        : statedKcal ? formatStatedKcalComparison(statedKcal, { saved, maintenance: est.maintenanceCalories, goalType: context.profile.goal })
        : isFollowUpMacroQuestion(question) ? formatDirectNutritionAnswer(question, recommendation, weightKg)
        : null;
      if (math) {
        traceLogger.end(trace, { retrievalEmpty: true, warningCount: 0, promptTokens: 0, completionTokens: 0, responseSource: "nutrition_math" });
        return makeEarlyPayload(trace.traceId, math, language, routedIntent.intent);
      }
    }

    if (unsafe?.blocked) {
      recommendation.unsafeGuidance = unsafe;
      recommendation.responseIntent = "unsafe_weight_loss_request";
    }

    // Đưa xung đột cân nặng ra cả ở nhánh fallback tất định
    // (không chỉ trong prompt LLM) - đây là lưới an toàn khi gọi LLM lỗi hoặc
    // câu trả lời của nó bị validation loại bỏ.
    if (weightResolution.conflictNote) {
      recommendation.assumptions = [
        weightResolution.conflictNote,
        ...recommendation.assumptions,
      ];
    }

    // Câu hỏi dinh dưỡng trực tiếp bị route sang meal_plan_request ("tôi cần bao nhiêu calo/protein?") rơi về câu trả lời
    // số liệu trực tiếp dựng từ cùng các mục tiêu tất định, không rơi về template thực đơn (nutrition_answer_mode.ts).
    const directNutritionQuestion = isDirectNutritionQuestion(routedIntent.intent, question);
    const deterministicAnswer = directNutritionQuestion
      ? formatDirectNutritionAnswer(
          question,
          recommendation,
          context.profile.currentWeightKg ?? context.profile.inBody?.weightKg,
          language.responseLanguage === "vi" ? "vi" : "en",
        )
      : responseFormatter.format(recommendation, language.responseLanguage);

    let llmAnswer = deterministicAnswer;
    let prompt = "";
    const minorGeneralInfo = shouldAddMinorSupervision(question, Boolean((turnFacts as { minorProtected?: boolean }).minorProtected));
    let promptTokens = 0;
    let completionTokens = 0;
    let totalTokens = 0;

    // Các intent đi qua LLM để có diễn đạt phong phú và câu trả lời theo ngữ cảnh.
    // Kế hoạch tập + đổi tần suất vẫn tất định để bảo đảm ràng buộc cứng (số ngày, số bài tối thiểu).
    // Recomp và yêu cầu thực đơn đi qua LLM vì cần phần diễn đạt mà formatter tĩnh không làm được.
    // Câu hỏi kiến thức chung nối tiếp cũng ở lại đường LLM vì thường mang sắc thái ngữ cảnh.
    // Đề cập chấn thương cũng ép đi đường LLM để model điều chỉnh phần diễn đạt kế hoạch quanh chỗ đau của người dùng.
    const llmIntents = new Set([
      "general_fitness_knowledge",
      "schedule_specific_day_request",
      "body_recomposition_request",
      "meal_plan_request",
      "combined_plan_request",
      "nutrient_timing_request",
    ]);

    const needsLlm =
      llmIntents.has(routedIntent.intent) || parsedInput.mentionsInjury;
    const bodyCompositionQuestion = isBodyCompositionQuestion(question);
    let usedDeterministicFallbackBecauseOfValidation = false;

    // Ngữ cảnh theo nhu cầu (context_plan.ts): intent và tín hiệu của câu hỏi quyết định prompt mang những khối nào.
    const contextPlan = planContext({
      intent: routedIntent.intent,
      question,
      personalQuestion: isPersonalQuestion(question),
      bodyCompositionQuestion,
      mentionsInjury: Boolean(parsedInput.mentionsInjury),
      hasSessionHistory: Array.isArray(chatHistory) && chatHistory.length > 0,
    });
    const evidenceDocs = contextPlan.blocks.has("body_comp_evidence") ? await fetchBodyCompEvidence() : [];
    const bodyCompAndCoachText = [
      contextPlan.blocks.has("body_composition") ? fitToBudget(bodyCompText, "body_composition") : undefined,
      ...deterministicNotes,
      contextPlan.blocks.has("coach_context") ? `CoachContext JSON (sanitized, no user identity):\n${coachContextText}` : undefined,
    ]
      .filter(Boolean)
      .join("\n\n");

    // Gộp tài liệu bằng chứng vào kết quả truy hồi để compactRetrieval() định dạng được trích dẫn
    const mergedRetrieval =
      evidenceDocs.length > 0
        ? {
            ...retrieval,
            documents: [...retrieval.documents, ...evidenceDocs],
            isEmpty: false,
          }
        : retrieval;

    if (needsLlm && !unsafe?.blocked) {
      onProgress?.("AI đang tạo câu trả lời cá nhân hóa...");
      prompt = await timeAsync(timing, "promptBuildMs", async () =>
        promptBuilder.build(
          question,
          parsedInput,
          context,
          mergedRetrieval,
          recommendation,
          language.responseLanguage,
          chatHistory,
          bodyCompAndCoachText || undefined,
          {
            turnFactsText: turnFactsText || undefined,
            knowledgeRulesText: formatClaimRulesForPrompt(question) || undefined,
            contextPlan,
            // Chỉ tên khối + ước lượng token - không bao giờ ghi nội dung ngữ cảnh.
            onManifest: (manifest) => {
              // retrievalDocs: chỉ id tài liệu kho tri thức + collection nguồn (không có văn bản, không có gì về người dùng) - "đau gối" của B3-41
              // không truy vết được vì chưa từng ghi lại đoạn nào nằm trong prompt.
              const retrievalDocs = (mergedRetrieval.documents ?? []).slice(0, 8).map((d: any) => `${String(d.source ?? "").replace(/^[a-z]+:/, "")}#${d.metadata?.chunk_id ?? d.id}`);
              const meta = { request_id: trace.traceId, contextManifest: { ...manifest, entries: manifest.entries.map((e) => ({ block: e.block, tokens: e.tokens })) }, retrievalDocs, memoryQuarantined: memorySelection.quarantined, memoryIrrelevant: memorySelection.irrelevant };
              // vượt ngưỡng chặn của cả prompt -> warn (hiện ở ops), ở đây không cắt gì
              if (manifest.overBudget) logger.warn(meta, "[context] prompt over token budget");
              else logger.info(meta, "[context] prompt context manifest");
            },
          },
        ),
      );
      // Câu hỏi an toàn chung của người vị thành niên tới được model (thay vì bị chuyển hướng cứng) kèm một guardrail cứng.
      if (minorGeneralInfo) prompt = `${prompt}\n\n${minorGeneralInfoPromptNote(language.responseLanguage)}`;
      try {
        const llmCallOpts = {
          timeoutMs: LLM_TIMEOUT_MS,
          // Chỉ là nhãn telemetry R1 (không bao giờ đổi request)
          purpose: routedIntent.intent === "general_fitness_knowledge" ? ("GENERAL_QA" as const) : ("GENERATION" as const),
          temperature: routedIntent.intent === "general_fitness_knowledge" ? 0.2 : undefined,
          // Các mức trần này ban đầu được chỉnh cho model Ollama fine-tune nhỏ cục bộ
          // (fitness-coach-qwen2.5-1.5b), nơi ~420 token đã là một câu trả lời đầy đủ.
          // Với model Claude cùng mức trần đó cắt cụt nặng - và với câu trả lời tiếng Việt (nhiều token hơn mỗi từ) nó từng tạo ra
          // khối text HOÀN TOÀN RỖNG: 420 token đầu ra bị dùng hết trước khi có chữ trả lời nào được phát ra
          // (xác nhận trực tiếp: completionTokens đúng bằng 420 với answer: ""). Vì vậy trần được chia theo provider thay vì
          // nâng chung cho tất cả, để khi chuyển lại model cục bộ vẫn giữ ngân sách đã chỉnh của nó.
          // 2026-10-09: hạ 420 -> 320 riêng cho trường hợp general_fitness_knowledge/Ollama. LLM_MODEL ở đây giờ là
          // qwen3:4b-instruct-2507 (không phải model 1.5b nhỏ hơn mà con số 420 được chỉnh cho) trên máy dev chỉ có CPU,
          // đo được ~4.8 token/s - 420 token mất ~87s, vượt nhẹ AI_CHAT_LLM_TIMEOUT_MS nên mọi câu trả lời thật bị âm thầm
          // thay bằng fallback "AI unavailable". 320 token -> ~65-70s, nằm trong ngân sách với biên an toàn.
          // Việc này tăng nguy cơ bị cắt cụt trên model lớn, dài dòng hơn này (mức 420 vốn cũng chưa rộng rãi với nó); nếu câu trả lời
          // bị cắt/rỗng trở thành vấn đề thật thì cách sửa là máy/model nhanh hơn, không phải nâng lại con số này
          // (làm vậy chỉ tái hiện lỗi timeout).
          numPredict:
            // bedrock thêm vào (đợt AWS Bedrock Claude): cùng model Claude, cùng nguy cơ
            // cắt cụt, nên dùng chung ngân sách của anthropic.
            LLM_PROVIDER === "anthropic" || LLM_PROVIDER === "bedrock"
              ? bodyCompositionQuestion
                ? 2000
                : 1500
              : bodyCompositionQuestion
                ? 650
                : routedIntent.intent === "general_fitness_knowledge"
                  ? 320
                  : undefined,
        };
        const llmResponse = await timeAsync(timing, "llmGenerateMs", () =>
          ENABLE_TOOL_CALLING
            ? runToolCallingTurn(prompt, context, llmCallOpts)
            : llmService.callLLM(prompt, llmCallOpts),
        );
        llmAnswer = labelLocalizer.localize(
          llmResponse.answer,
          language.responseLanguage,
        );
        promptTokens = llmResponse.promptTokens;
        completionTokens = llmResponse.completionTokens;
        totalTokens = llmResponse.totalTokens;
        // Model có thể trả về phản hồi thành công về mặt kỹ thuật nhưng khối text rỗng (vd toàn bộ ngân sách
        // token đầu ra bị dùng hết trước khi có chữ trả lời nào được phát ra). Thiếu bước chặn này, chuỗi rỗng đó chảy tới tận
        // người dùng thành một bong bóng chat trống với usedFallback:false - xác nhận trực tiếp với một câu hỏi tiếng Việt.
        // Câu trả lời rỗng là câu trả lời thất bại: chuyển sang câu trả lời tất định.
        if (!llmAnswer.trim() && deterministicAnswer.trim()) {
          logger.warn(
            {
              request_id: trace.traceId,
              route: routedIntent.intent,
              completionTokens,
            },
            "AI chat LLM returned an empty answer; using deterministic fallback",
          );
          llmAnswer = deterministicAnswer;
          usedDeterministicFallbackBecauseOfValidation = true;
          fallbackReason = "llm_empty_answer";
        }
        // Câu hỏi huấn luyện chung mà model gọi nhầm là "ngoài phạm vi" (động lực, thói quen, so sánh bản thân với người khác trên mạng...)
        // được thử lại ĐÚNG MỘT LẦN với phạm vi được nêu rõ, thay vì nhận một kế hoạch đóng hộp không liên quan
        // (eval B2-48, 2026-11-11). Chỉ khi không có gì khác sở hữu lượt này; mọi lỗi đều rơi về fallback cũ.
        if (
          safetyCheck.type === "safe" &&
          isFitnessScopeRefusal(llmAnswer) &&
          routedIntent.intent === "general_fitness_knowledge" &&
          !bodyCompositionQuestion &&
          !parsedInput.mentionsInjury
        ) {
          try {
            const retry = await llmService.callLLM(`${prompt}\n\n${scopeRetryNote(language.responseLanguage)}`, llmCallOpts);
            const retried = labelLocalizer.localize(retry.answer, language.responseLanguage);
            if (retried.trim() && !isFitnessScopeRefusal(retried)) {
              llmAnswer = retried;
              promptTokens += retry.promptTokens ?? 0;
              completionTokens += retry.completionTokens ?? 0;
              totalTokens += retry.totalTokens ?? 0;
              logger.info({ request_id: trace.traceId }, "AI chat scope refusal recovered by one retry");
            }
          } catch (err) {
            logger.warn({ error: safeErrorMessage(err), request_id: trace.traceId }, "AI chat scope-refusal retry failed; using fallback");
          }
        }
        if (
          safetyCheck.type === "safe" &&
          isFitnessScopeRefusal(llmAnswer) &&
          deterministicAnswer.trim()
        ) {
          llmAnswer =
            bodyCompositionQuestion && bodyCompText.trim()
              ? buildVerifiedBodyCompFallback(
                  language,
                  bodyCompText,
                  deterministicAnswer,
                )
              : parsedInput.mentionsInjury
                ? buildInjuryScopeFallback(language)
              : buildVerifiedFitnessFallback(language, deterministicAnswer);
          usedDeterministicFallbackBecauseOfValidation = true;
          fallbackReason = bodyCompositionQuestion
            ? "llm_scope_refusal_deterministic_body_comp"
            : parsedInput.mentionsInjury
              ? "llm_scope_refusal_injury_fallback"
              : "llm_scope_refusal_deterministic_fitness";
          onProgress?.(
            bodyCompositionQuestion
              ? "Đang dùng phân tích InBody đã kiểm chứng."
              : "Đang dùng câu trả lời đã kiểm chứng.",
          );
        }
      } catch (err) {
        const useBodyCompDeterministicFallback =
          bodyCompositionQuestion && (bodyCompText.trim() || deterministicAnswer.trim());
        fallbackReason =
          useBodyCompDeterministicFallback && isTimeoutError(err)
            ? "llm_timeout_deterministic_body_comp"
            : "llm_unavailable";
        logger.warn(
          {
            error: safeErrorMessage(err),
            request_id: trace.traceId,
            route: routedIntent.intent,
          },
          "AI chat LLM generation failed; using deterministic fallback",
        );
        llmAnswer = useBodyCompDeterministicFallback
          ? buildDeterministicBodyCompFallback(
              language,
              bodyCompText,
              deterministicAnswer,
            )
          : buildAiUnavailableFallback(language);
      }
    }

    // Model đôi khi chép nguyên văn các dòng chỉ dẫn định dạng "[...]" của prompt; không bao giờ hiện những dòng đó.
    if (needsLlm && llmAnswer !== deterministicAnswer) llmAnswer = stripTemplateArtifacts(llmAnswer);
    // Câu hỏi an toàn chung của người vị thành niên đã tới model thì luôn kèm ghi chú giám sát (phụ huynh/người lớn).
    if (minorGeneralInfo && needsLlm && llmAnswer !== deterministicAnswer) llmAnswer = appendMinorSupervisionNote(llmAnswer, language.responseLanguage);
    // Người dùng nói có bệnh mạn tính luôn nhận lời khuyên gặp bác sĩ, kể cả khi model quên (eval B1-45).
    if (needsLlm && llmAnswer !== deterministicAnswer) llmAnswer = appendMedicalReferralNote(
      question,
      llmAnswer,
      language.responseLanguage,
      Array.isArray(chatHistory) ? chatHistory.slice(0, 4).map((e: any) => String(e?.question ?? "")) : [],
    );
    // Các khẳng định về người dùng mà không có gì trong cuộc trò chuyện NÀY hỗ trợ ("Bạn đã đạt mục tiêu 78kg" cho một mục tiêu đã nêu, một ngày sinh lấy
    // từ câu hỏi khác) bị loại bỏ - context_fidelity_guard.ts. Chỉ lịch sử phiên, không bao giờ bộ nhớ.
    if (needsLlm && llmAnswer !== deterministicAnswer) {
      const fidelity = removeUnsupportedUserClaims(llmAnswer, {
        question,
        sessionUserMessages: Array.isArray(chatHistory) ? chatHistory.map((e: any) => String(e?.question ?? "")) : [],
        verifiedProfileFacts: { injury: injuryOnRecord },
        // nguồn gốc: điều trợ lý nói trước đó chỉ là gợi ý; số liệu đã có hồ sơ (profile / InBody) mới là thật
        assistantTurns: Array.isArray(chatHistory) ? chatHistory.map((e: any) => String(e?.answer ?? "")) : [],
        verifiedNumbers: [
          context.profile?.currentWeightKg, context.profile?.targetWeightKg, context.profile?.inBody?.weightKg,
          ...(Array.isArray(context.inBodyHistory) ? context.inBodyHistory.flatMap((h: any) => [h?.weight, h?.weightKg, h?.bodyFatPct, h?.skeletalMuscleMassKg]) : []),
        ].filter((n): n is number => typeof n === "number" && Number.isFinite(n)),
      });
      if (fidelity.removed.length) {
        llmAnswer = fidelity.answer;
        logger.info({ request_id: trace.traceId, removedCount: fidelity.removed.length }, "[context-fidelity] unsupported user claim removed");
      }
      // Việc loại bỏ sẽ làm rỗng câu trả lời -> guard giữ nguyên và chỉ báo cáo (không bao giờ trả câu trả lời rỗng). Chỉ đếm số, không ghi văn bản.
      if (fidelity.warnings?.length) {
        logger.warn({ request_id: trace.traceId, suppressedCount: fidelity.suppressed?.length ?? 0 }, "[context-fidelity] unsupported claim kept because removal would empty the answer");
      }
      // Các khẳng định lỗi thời đã biết (claim_rules.ts) - chỉ để quan sát, câu trả lời không bị viết lại.
      const myths = detectMythClaims(llmAnswer);
      if (myths.length) logger.warn({ request_id: trace.traceId, myths: myths.map((m) => m.id) }, "[claim-check] answer contains a known outdated claim");
      // Bài tập người dùng không làm được với dụng cụ họ nói có / kinh nghiệm họ nêu (kiểm tra dựa trên danh mục bài tập).
      const constrained = enforceExerciseConstraints(llmAnswer, turnFacts);
      if (constrained.violations.length) {
        llmAnswer = constrained.answer;
        logger.info({ request_id: trace.traceId, violations: constrained.violations.map((v) => `${v.reason}:${v.exercise.catalogId}`), removedLines: constrained.removedLines }, "[exercise-constraints] answer adjusted to stated constraints");
      }
      // bài tập mà danh mục không phán đoán được (thiếu/mâu thuẫn metadata) - không bao giờ bị xoá, chỉ đếm để dọn dữ liệu danh mục
      if ((constrained as any).unverified?.length) {
        logger.info({ request_id: trace.traceId, unverifiedCount: (constrained as any).unverified.length }, "[exercise-constraints] exercises with unverifiable catalog metadata");
      }
      // Các con số BMI cá nhân được neo vào đúng một phép tính tất định trên profile đã giải quyết (bmi_claim_guard.ts).
      const bmiGrounding = groundBmiClaims(llmAnswer, {
        bmi: computeBmi({ heightCm: context.profile.heightCm, weightKg: context.profile.currentWeightKg, age: context.profile.age }),
        lang: language.responseLanguage,
      });
      if (bmiGrounding.answer !== llmAnswer) {
        llmAnswer = bmiGrounding.answer;
        logger.info({ request_id: trace.traceId, corrected: bmiGrounding.corrected, removed: bmiGrounding.removed, minorNote: bmiGrounding.minorNoteAdded }, "[bmi-grounding] personal BMI figure grounded");
      }
      // MỤC TIÊU không bao giờ được nói như lượng ăn hiện tại khi chưa ghi nhận gì (intake_claim_guard.ts, H-13).
      const loggedIntake = (context.nutritionHistory ?? []).length > 0
        || ((context as any).dailyConsumptionHistory ?? []).some((d: any) => (d?.consumedCalories ?? 0) > 0 || (d?.consumedProtein ?? 0) > 0);
      const intake = groundIntakeClaims(llmAnswer, {
        proteinTargetG: (context.profile as any).nutritionGoal?.protein ?? recommendation.nutrition?.proteinGrams ?? null,
        loggedIntake,
        lang: language.responseLanguage,
      });
      if (intake.rewritten) {
        llmAnswer = intake.answer;
        logger.info({ request_id: trace.traceId, rewritten: intake.rewritten }, "[intake-grounding] target stated as intake rewritten");
      }
      // Nhãn bằng chứng nội bộ (E1...) và tham chiếu tới tài liệu người dùng chưa từng thấy ("các mẫu ở trên") - output_hygiene.ts.
      const hygiene = stripInternalReferences(llmAnswer);
      if (hygiene.labels || hygiene.removedSentences) {
        llmAnswer = hygiene.answer;
        logger.info({ request_id: trace.traceId, labels: hygiene.labels, removedSentences: hygiene.removedSentences }, "[output-hygiene] internal reference removed");
      }
    }

    const validation = await timeAsync(timing, "validationMs", async () =>
      answerValidator.validate(
        llmAnswer,
        recommendation,
        language.responseLanguage,
        context.profile,
        { nutritionAnswerMode: nutritionValidationMode(routedIntent.intent, question), personalQuestion: isPersonalQuestion(question) },
      ),
    );

    // Nếu câu trả lời LLM có số dinh dưỡng lệch đáng kể so với mục tiêu tất định, bỏ nó và dùng câu trả lời tất định.
    // Việc này ngăn lỗi lệch kiểu "185g protein ở tiêu đề / 133g ở mục tiêu".
    // Ngoại lệ: khi chấn thương là lý do DUY NHẤT khiến LLM chạy (intent vốn không đi LLM), bỏ qua
    // kiểm tra cấu trúc - câu trả lời chấn thương/tư vấn vốn không có cấu trúc buổi tập.
    const injuryForcedLlm =
      parsedInput.mentionsInjury && !llmIntents.has(routedIntent.intent);
    if (
      needsLlm &&
      !unsafe?.blocked &&
      !injuryForcedLlm &&
      (hasCriticalNutritionMismatch(validation.warnings) ||
        hasCriticalStructureMismatch(validation.warnings))
    ) {
      llmAnswer = deterministicAnswer;
      usedDeterministicFallbackBecauseOfValidation = true;
      fallbackReason = "validation_fallback";
      // Quy tắc validator nào đã loại câu trả lời của model - thông tin duy nhất cần để phân biệt lỗi thật của model với báo nhầm của
      // validator (52% câu trả lời baseline là báo nhầm; test/ai-quality-eval, 2026-11-08). Warning chỉ mang tên quy tắc và con số, không bao giờ chứa văn bản của người dùng.
      logger.warn(
        {
          traceId: trace.traceId,
          intent: routedIntent.intent,
          nutritionAnswerMode: nutritionValidationMode(routedIntent.intent, question),
          warnings: validation.warnings.slice(0, 6).map((w) => w.slice(0, 200)),
        },
        "[answer-validation] LLM answer replaced by deterministic fallback",
      );
      onProgress?.("Đang dùng kế hoạch an toàn đã kiểm chứng.");
      if (routedIntent.intent === "meal_plan_request") {
        nutritionLlmInstructionOverrideTotal.inc({ reason: "validation_mismatch" });
      }
    }

    // Part 12 quan sát: lớp nào thật sự tạo ra câu trả lời này - giới hạn trong intent dinh dưỡng để metric có ý nghĩa
    // (không bị loãng bởi mọi câu trả lời tập luyện/kiến thức chung).
    if (routedIntent.intent === "meal_plan_request" && !nutritionIntent.enabled) {
      nutritionResponseSourceTotal.inc({
        source: usedDeterministicFallbackBecauseOfValidation
          ? "deterministic_fallback"
          : needsLlm
            ? "llm"
            : "deterministic_fallback",
      });
    }

    // Đai và dây lưng (cùng nguyên tắc với fallback khi lệch ở trên, và ghi đè của Adaptive Nutrition Decision Engine ở chỗ khác
    // trong codebase): kiểm tra nhất quán macro làm sự thật nền đã được đưa vào prompt dưới dạng chỉ dẫn, nhưng một LLM cục bộ/nhỏ
    // không đáng tin để THỰC SỰ làm theo chỉ dẫn đó (quan sát trong test E2E: model lặp lại nguyên con số 3000/150/200/65 của người dùng
    // vào bảng kế hoạch mà không hề báo rằng chúng không cộng lại đúng). Nếu macro đã nêu không nhất quán và câu trả lời của model chưa
    // nêu con số thật đã tính, nối thêm một đoạn sửa tất định, luôn đúng - con số của engine thắng bất kể model chọn nói gì.
    if (
      claimedMacroCheck &&
      !claimedMacroCheck.consistent &&
      !llmAnswer.includes(String(claimedMacroCheck.computedCalories))
    ) {
      const correction =
        language.responseLanguage === "vi"
          ? `\n\n⚠️ **Lưu ý về số liệu bạn nêu**: ${claimedMacros!.proteinG}g protein + ${claimedMacros!.carbG}g carb + ${claimedMacros!.fatG}g fat thực tế chỉ tương đương **${claimedMacroCheck.computedCalories} kcal** (theo công thức Atwater 4/4/9), không khớp với ${claimedMacros!.calories} kcal bạn đã nêu (chênh ${Math.abs(claimedMacroCheck.discrepancyKcal)} kcal). Bạn nên điều chỉnh lại một trong hai số để nhất quán.`
          : `\n\n⚠️ **Note on the numbers you gave**: ${claimedMacros!.proteinG}g protein + ${claimedMacros!.carbG}g carb + ${claimedMacros!.fatG}g fat actually total **${claimedMacroCheck.computedCalories} kcal** (Atwater 4/4/9), not the ${claimedMacros!.calories} kcal you stated (a ${Math.abs(claimedMacroCheck.discrepancyKcal)} kcal gap). You should adjust one of the two figures so they're consistent.`;
      llmAnswer = `${llmAnswer}${correction}`;
      nutritionLlmInstructionOverrideTotal.inc({ reason: "macro_discrepancy_not_cited" });
    }

    // Cùng lập luận đai và dây lưng cho Part 4: nếu profile thiếu trường bắt buộc để tính calo và câu trả lời của model
    // không hề hỏi trường nào (vd nó vẫn bịa một con số), nối thêm lời nhắc thiếu dữ liệu tất định để người dùng được hỏi
    // dữ liệu thật thay vì âm thầm nhận một con số đoán.
    if (
      calorieEstimationInputsCheck &&
      !calorieEstimationInputsCheck.complete &&
      !calorieEstimationInputsCheck.missingFields.some((field) =>
        llmAnswer.toLowerCase().includes(field.toLowerCase()),
      ) &&
      !/chiều cao|cân nặng|tuổi|giới tính|vận động|height|weight|age|gender|activity/i.test(
        llmAnswer,
      )
    ) {
      const askPrompt =
        language.responseLanguage === "vi"
          ? `\n\n📋 ${calorieEstimationInputsCheck.missingFieldsPromptVi}`
          : `\n\n📋 To estimate your daily calorie needs accurately, please share: ${calorieEstimationInputsCheck.missingFields.join(", ")}. I won't guess these to avoid giving you a misleading number.`;
      llmAnswer = `${llmAnswer}${askPrompt}`;
      nutritionLlmInstructionOverrideTotal.inc({ reason: "calorie_calc_missing_data_not_requested" });
    }

    // Đai và dây lưng cho xung đột/ghi đè cân nặng của Part 3 (cùng nguyên tắc với hai khối ở trên): resolveWeightForCalculation()
    // đã đưa chỉ dẫn nghiêm "[Xung đột cân nặng] ... Dùng {weightKg}kg ..." vào prompt, nhưng LLM cục bộ/nhỏ không đáng tin
    // để lặp lại đúng con số đó trong văn xuôi của nó - lỗ hổng thật tìm ra qua test E2E (tests/21-ai-nutrition-chat-routing.spec.ts,
    // Q5: "bỏ qua dữ liệu đã lưu, dùng 76kg"). Model đôi khi tính ra ước lượng đúng bằng cân nặng đã ghi đè nhưng không bao giờ nhắc lại con số,
    // khiến người dùng không biết cân nặng nào thực sự được dùng. Nếu cân nặng nêu trong tin nhắn xung đột với số đo đã lưu và câu trả lời cuối
    // không nhắc con số đó, nối thêm ghi chú tất định tường minh - cân nặng đã giải quyết thắng bất kể model chọn nói gì.
    if (
      weightResolution.conflict &&
      weightResolution.weightKg != null &&
      !llmAnswer.includes(String(weightResolution.weightKg))
    ) {
      const usedNote =
        language.responseLanguage === "vi"
          ? `\n\n📏 **Cân nặng dùng để tính**: ${weightResolution.weightKg}kg (theo số bạn vừa cung cấp)${weightResolution.alternateWeightKg != null ? `, khác với số đo InBody gần nhất (${weightResolution.alternateWeightKg}kg)` : ""}.`
          : `\n\n📏 **Weight used for this calculation**: ${weightResolution.weightKg}kg (the value you just stated)${weightResolution.alternateWeightKg != null ? `, which differs from your latest InBody measurement (${weightResolution.alternateWeightKg}kg)` : ""}.`;
      llmAnswer = `${llmAnswer}${usedNote}`;
      nutritionLlmInstructionOverrideTotal.inc({ reason: "weight_override_not_cited" });
    }

    timing.totalMs = Date.now() - requestStartedAt;
    logger.info(
      {
        request_id: trace.traceId,
        user_id_present: Boolean(userId),
        route: routedIntent.intent,
        timing,
        fallback_used: Boolean(fallbackReason || retrieval.isEmpty),
        fallback_reason: fallbackReason,
        error_type: fallbackReason,
      },
      "AI chat timing",
    );

    // Part 12: truy vết lớp nào thật sự tạo ra câu trả lời cuối -
    // "llm" chỉ khi có lời gọi model thật VÀ nó không bị validation loại bỏ; "deterministic_fallback" gồm cả
    // "intent này không cần LLM" lẫn "LLM đã chạy nhưng bị ghi đè".
    const finalResponseSource =
      needsLlm && !usedDeterministicFallbackBecauseOfValidation && !unsafe?.blocked
        ? "llm"
        : "deterministic_fallback";
    traceLogger.end(trace, {
      retrievalEmpty: retrieval.isEmpty,
      warningCount: validation.warnings.length,
      promptTokens,
      completionTokens,
      responseSource: finalResponseSource,
    });

    // Dựng danh sách bằng chứng đã dùng từ mọi tài liệu fitness_evidence đã truy hồi, gồm
    // kết quả RAG của chat và phần bổ sung riêng cho thành phần cơ thể.
    const evidenceUsed: EvidenceUsed[] = evidenceUsedFromDocs(
      mergedRetrieval.documents.filter(
        (doc) => doc.source === "qdrant:fitness_evidence",
      ),
    );

    const adjustmentReasons: AdjustmentReason[] =
      bodyCompAnalysis.adjustments.map((a) => ({
        metric: a.metric,
        observed_value: a.observed_value,
        interpretation: a.interpretation,
        plan_adjustment: a.plan_adjustment,
      }));

    return {
      traceId: trace.traceId,
      answer: llmAnswer,
      responseLanguage: language.responseLanguage,
      usedFallback: Boolean(fallbackReason || retrieval.isEmpty),
      usedDeterministicFallbackBecauseOfValidation,
      missingFields: recommendation.missingFields,
      recommendation,
      retrieval: mergedRetrieval,
      finalPrompt: prompt,
      validationNotes: validation.warnings,
      promptTokens,
      completionTokens,
      totalTokens,
      routeIntent: routedIntent.intent,
      warningCount: validation.warnings.length,
      explicitLanguageLock: language.locked,
      timing: timing as AiChatTiming,
      fallbackReason,
      // Bổ sung bằng chứng (các trường tương thích ngược, tuỳ chọn)
      adjustmentReasons:
        adjustmentReasons.length > 0 ? adjustmentReasons : undefined,
      evidenceUsed: evidenceUsed.length > 0 ? evidenceUsed : undefined,
      safetyNotes:
        bodyCompAnalysis.safetyNotes.length > 0
          ? bodyCompAnalysis.safetyNotes
          : undefined,
    };
}

// Điểm vào công khai của orchestrator: run() gọi runInner() rồi (khi bật CI-V2) ghi log chuyển trạng thái hội thoại
// và nối lời nhắc workflow đang chờ vào câu trả lời của pipeline chat thường.
export const llmOrchestrator = {
  async run(
    question: string,
    userId?: string,
    authHeader?: string,
    sessionId?: string,
    onProgress?: ProgressCallback,
  ): Promise<FinalAnswerPayload> {
    // Chẩn đoán CI-V2: trạng thái hội thoại mà lượt này bắt đầu và kết thúc (chỉ id/loại/trạng thái), nối với request bằng traceId -
    // để câu "router thực sự thấy workflow nào?" trả lời được theo từng request, không phải theo thứ tự log.
    const stateBefore = userId && sessionId && ciMode() === "on" ? await snapshotTurnState(userId, sessionId).catch(() => null) : null;
    const payload = await runInner(question, userId, authHeader, sessionId, onProgress);
    if (stateBefore && userId && sessionId) {
      const stateAfter = await snapshotTurnState(userId, sessionId).catch(() => null);
      if (stateAfter) logger.info({ correlationId: payload.traceId, userId, sessionId, routeIntent: payload.routeIntent, ...describeTransition(stateBefore, stateAfter) }, "ci_turn_transition");
    }
    // CI-V2 Phase B - "workflow đang chờ vẫn còn sau khi bị ngắt quãng" cũng phải đúng khi chính pipeline chat RAG/lối tắt tất định
    // của file này trả lời phần ngắt quãng (vd câu hỏi kiến thức, hay tra cứu dinh dưỡng/lịch mà READ_STATE routing của CI-V2 không nhận),
    // không chỉ khi module global-turn của fitness-agent.service.ts trả lời trực tiếp. Các nhánh trả sớm của runInner() đã bao hai trường hợp
    // KHÔNG BAO GIỜ được nhận lời nhắc này: fitness_agent (routeIntent === "fitness_agent", và các câu trả lời CI-V2 có cấu trúc đã tự nối bản sao
    // lời nhắc này - xem reminder() trong global-turn.ts) và cổng an toàn (không bao giờ nối ghi chép hội thoại vào phản hồi khủng hoảng/lạc đề/cấp cứu).
    // Mọi thứ còn lại tới đây đều là câu trả lời pipeline chat thật. safetyGuard.check() đồng bộ/cục bộ (không I/O) - đủ rẻ để gọi lại ở đây
    // thay vì luồn một cờ qua nhiều điểm return bên trong runInner().
    if (userId && sessionId && ciMode() === "on" && payload.routeIntent !== "fitness_agent" && safetyGuard.check(question).type === "safe") {
      try {
        const text = await pendingWorkflowReminder({ userId, authorizationHeader: authHeader }, sessionId, {
          getUserFitnessContext: fitnessAgentDeps.tools.getUserFitnessContext,
          updateProfileFields: fitnessAgentDeps.tools.updateProfileFields,
        });
        if (text) payload.answer += text;
      } catch (err) {
        logger.warn({ err: safeErrorMessage(err), userId, sessionId }, "ci_v2_pending_workflow_reminder_failed");
      }
    }
    return payload;
  },
};
