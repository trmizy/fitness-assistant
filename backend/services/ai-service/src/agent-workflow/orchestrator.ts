import { logger } from "@gym-coach/shared";
import type { AgentIdentity } from "../services/fitness-agent-tools";
import type { WorkflowContext, WorkflowDefinition, PendingProfileUpdate } from "./types";
import { allowsUseOnce } from "./types";
import { workflowStateRepository } from "./workflow-state.repository";
import { missingRequiredSlots, buildMissingSlotsQuestion, buildKnownMissingSummary } from "./slot-resolver";
import { normalizeAgentText } from "../services/fitness-agent-intent";
import { classifyAgentTurnAct } from "../services/agent-turn-act";
import { ciMode, hasSemanticContent, interpretDeterministic, semanticTurn, withCiState, type PolicyDecision } from "../conversational-intelligence";

/**
 * Lớp điều phối xác định mô tả trong docs/conversational-ai-coach-workflow-design.md. Sở hữu: trường nào bắt buộc (qua các slot của WorkflowDefinition đã đăng ký), một giá trị có hợp lệ không (slot.parse), việc lưu có cần xác nhận không (slot.persistence), và luật chuyển trạng thái workflow (file này).
 * KHÔNG sở hữu việc sinh/xếp hạng/ghi của miền: khi mọi slot bắt buộc của một workflow đã resolve, module này rơi sang dispatch intent HIỆN CÓ, không đổi, trong fitness-agent.service.ts::tryTurn: nơi mọi khả năng xem trước/xác nhận/thực thi thật đã nằm.
 */

export type AgentBlockLike = { type: string; [key: string]: unknown };
export type TurnResult = {
  answer: string;
  blocks: AgentBlockLike[];
  /**
   * Chỉ đặt cùng với answer===RESUME_SENTINEL: gatesIntentKind của chính workflow vừa hoàn tất. Lượt resolve slot/xác nhận cuối (ví dụ câu trả lời trần "72 kg" hoặc "Xác nhận cập nhật") gần như không bao giờ mang intent.kind nhận diện được của riêng nó: nơi gọi (tryTurn) PHẢI dispatch theo cái này thay vì parse lại tin nhắn hiện tại,
   * nếu không yêu cầu "tự động resume CÙNG workflow" lặng lẽ hỏng (lỗi thật bắt được ở đây: thiếu trường này, lượt resume rơi vào nhánh `!intent.kind` của tryTurn và trả null, tức việc sinh roadmap/PT/program được resume không bao giờ chạy).
   */
  resumeIntentKind?: string;
  /**
   * Đặt cùng với resumeIntentKind: mọi slot mà workflow này đã resolve (cả WORKFLOW_ONLY), ví dụ goal/days/sessionMinutes/budgetVnd của FIND_PT, vốn cố ý không bao giờ ghi vào UserProfile (§44 "sở thích tìm kiếm không nhất thiết là dữ kiện profile vĩnh viễn") nên nếu không sẽ vô hình với dispatch được resume, vốn đọc lại EnterpriseContext mới.
   * Thiếu nó, một lần tìm PT/PROGRAM được resume sẽ lập tức lại gặp "chưa đủ sở thích" và hỏi lại đúng cái người dùng vừa trả lời.
   */
  resumeKnownSlots?: Record<string, unknown>;
};
export const RESUME_SENTINEL = "__RESUME__";

export interface OrchestratorDeps {
  getUserFitnessContext: (identity: AgentIdentity) => Promise<{ profile: Record<string, unknown>; coach: unknown }>;
  updateProfileFields: (identity: AgentIdentity, fields: Record<string, unknown>) => Promise<unknown>;
}

const REGISTRY: WorkflowDefinition[] = [];
export function registerWorkflow(def: WorkflowDefinition): void {
  if (!REGISTRY.some((w) => w.type === def.type)) REGISTRY.push(def);
}
function workflowForIntentKind(kind: string | null): WorkflowDefinition | undefined {
  return REGISTRY.find((w) => w.gatesIntentKind === kind);
}
function workflowByType(type: string): WorkflowDefinition | undefined {
  return REGISTRY.find((w) => w.type === type);
}

// docs/...§20 "hỗ trợ ngắt workflow": kiểm TRƯỚC khi diễn giải slot đang chờ để một lệnh huỷ thật không bao giờ bị nhầm là câu trả lời slot.
const CANCEL_RE = /\b(thoi|huy|bo di|khong lam nua|cancel|stop|quit)\b/;
const CONFIRM_RE = /\b(xac nhan|dong y|ok|yes|confirm|dung roi|chuan)\b/;
// "(cho )?": chữ nút PROFILE_UPDATE_CONFIRMATION thật (xem FitnessAgentBlocks.tsx) là "Chỉ dùng cho lần này", được chuẩn hoá thành "chi dung cho lan nay"; lỗi thật bắt được bởi test E2E của chính module này: ở đây từng thiếu "cho", nên câu trả lời soạn sẵn của chính nút không khớp và rơi vào hỏi lại thay vì từ chối lưu.
const USE_ONCE_RE = /\b(chi (dung|ap dung) (cho )?lan nay|dung 1 lan|one.?time|khong luu|dont save)\b/;
const DECLINE_RE = /\b(khong|huy|de sau|no|cancel)\b/;

async function buildContext(identity: AgentIdentity, deps: OrchestratorDeps, known: Record<string, unknown>): Promise<WorkflowContext> {
  const enterpriseContext = await deps.getUserFitnessContext(identity);
  return { identity, enterpriseContext, known };
}

/**
 * Thử bắt đầu HOẶC tiếp tục một workflow đã đăng ký cho lượt này. Trả `null` khi lớp này không có gì phải làm: nơi gọi (fitness-agent.service.ts::tryTurn) khi đó chạy dispatch hiện có của riêng nó không đổi, đúng như trước khi có module này.
 */
export async function runWorkflowTurn(
  question: string,
  identity: AgentIdentity,
  sessionId: string,
  intentKind: string | null,
  deps: OrchestratorDeps,
): Promise<TurnResult | null> {
  const active = await workflowStateRepository.findActive(identity.userId, sessionId);

  if (active) {
    const def = workflowByType(active.workflowType);
    if (!def) return null; // defensive — should never happen (registry is closed-world)

    // CI V2: "thôi" is also a discourse marker ("Thôi tôi thấy mình quá nặng, đổi sang giảm mỡ đi"). A cancel word only cancels
    // when the turn carries nothing else the user is trying to say.
    const cancelWord = CANCEL_RE.test(normalizeAgentText(question));
    const carriesMeaning = cancelWord && ciMode() === "on" && hasSemanticContent(interpretDeterministic(question, { expectedSlot: active.expectedSlot }));
    if (cancelWord && !carriesMeaning) {
      await workflowStateRepository.cancel(active.id);
      return { answer: "Đã hủy yêu cầu này. Bạn có thể bắt đầu lại bất cứ lúc nào.", blocks: [] };
    }

    // §66/§20: chuyển sang một intent KHÁC kích hoạt workflow khi đang có một cái chờ: huỷ cái cũ tường minh thay vì trộn lặng lẽ giá trị slot giữa các workflow (§67: không rò slot).
    const switchingTo = workflowForIntentKind(intentKind);
    if (switchingTo && switchingTo.type !== def.type) {
      await workflowStateRepository.cancel(active.id);
      return startWorkflow(switchingTo, question, identity, sessionId, deps);
    }

    // V1 RC 2026-11-12: a HYPOTHETICAL ("Nếu tập 90 phút thì có quá dài không?") is not an answer to the pending slot or
    // confirmation — it used to fill sessionMinutes=90 and generate a draft. The workflow stays waiting, untouched; the normal
    // chat answers the scenario. (A question-shaped answer such as "T2, T4 được không?" is still read as the slot reply.)
    if ((active.status === "COLLECTING_SLOTS" || active.status === "AWAITING_SLOT_CONFIRMATION") && classifyAgentTurnAct(question) === "HYPOTHETICAL") {
      return null;
    }

    if (active.status === "AWAITING_SLOT_CONFIRMATION") {
      return handleConfirmationReply(active, def, question, identity, sessionId, deps);
    }

    // COLLECTING_SLOTS + expectedSlot: diễn giải câu trả lời này theo slot ĐÓ trước (§19: ngữ cảnh slot đang chờ ưu tiên hơn định tuyến intent chung), bất kể parseFitnessAgentIntent nghĩ tin nhắn này nghĩa là gì.
    if (active.status === "COLLECTING_SLOTS" && active.expectedSlot) {
      if (ciMode() !== "off") {
        const semantic = await handleSemanticTurn(active, def, question, identity, deps);
        if (semantic) return semantic;
      }
      return handleSlotReply(active, def, question, identity, deps);
    }
    return null;
  }

  const def = workflowForIntentKind(intentKind);
  if (!def) return null;
  return startWorkflow(def, question, identity, sessionId, deps);
}

/**
 * Codex Evaluation #1 §12/§19-27: một tin nhắn khởi tạo (hoặc về sau, khi vẫn còn slot thiếu) đầy đủ có thể mang giá trị cho nhiều slot cùng lúc; §11/§50 đòi mọi giá trị ứng viên đã trích vẫn phải qua bộ kiểm an toàn theo ngữ cảnh của chính slot đó trước khi được tin: giá trị không an toàn bị bỏ lặng lẽ (không bao giờ chặn lượt), để được hỏi bình thường nên người dùng nhận
 * CÙNG câu hỏi làm rõ như khi tự gõ. Không bao giờ ghi đè slot đã có trong `known`.
 */
async function extractSafeKnownFromMessage(
  def: WorkflowDefinition, message: string, known: Record<string, unknown>, identity: AgentIdentity, deps: OrchestratorDeps,
): Promise<Record<string, unknown>> {
  if (!def.extractFromMessage && !def.extractFromMessageAsync) return {};
  const ctx = await buildContext(identity, deps, known);
  // extractFromMessageAsync (LLM trích có cấu trúc, tự rơi về regex khi lỗi) thay cho bản đồng bộ khi workflow định nghĩa nó; một lỗi bất ngờ vẫn không được chặn lượt: dùng bản đồng bộ.
  const extracted = def.extractFromMessageAsync
    ? await def.extractFromMessageAsync(message, ctx).catch(() => def.extractFromMessage?.(message, ctx) ?? {})
    : def.extractFromMessage!(message, ctx);
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(extracted)) {
    if (key in known) continue; // never overwrite an already-known value
    const slot = def.slots.find((sl) => sl.key === key);
    if (!slot) continue;
    if (slot.validateContext) {
      const ctxWithCandidate = await buildContext(identity, deps, { ...known, ...safe });
      const safety = slot.validateContext(value, ctxWithCandidate);
      if (!safety.ok) continue; // drop silently — asked normally instead
    }
    safe[key] = value;
  }
  return safe;
}

/**
 * Phần đuôi dùng chung cho cả startWorkflow (khi chỉ tin nhắn kích hoạt đã resolve hết) và handleSlotReply (sau mỗi slot được trả lời): Codex Evaluation #1 §12 chỉ ra hai đường này từng lệch nhau khi chỉ handleSlotReply có logic này. Tính khác biệt PROFILE_FACT với profile thật (docs/...§28: một xác nhận theo lô, không phải mỗi trường một lần),
 * rồi hoặc hỏi cái còn thiếu, hoặc đề xuất xác nhận theo lô, hoặc hoàn tất + resume.
 */
async function finalizeWorkflow(
  workflowId: string, def: WorkflowDefinition, known: Record<string, unknown>,
  identity: AgentIdentity, deps: OrchestratorDeps,
): Promise<TurnResult> {
  const ctx = await buildContext(identity, deps, known);
  const missing = missingRequiredSlots(def.slots, ctx);

  if (missing.length > 0) {
    const { expectedSlot, question: q } = buildMissingSlotsQuestion(missing, ctx);
    await workflowStateRepository.update(workflowId, { slotsJson: known, expectedSlot, extendExpiry: true });
    const { known: knownSummary, missing: missingLabels } = buildKnownMissingSummary(def.slots, ctx);
    return { answer: q, blocks: [{ type: "WORKFLOW_MISSING_DATA", workflowId, workflowType: def.type, known: knownSummary, missing: missingLabels }] };
  }

  // Phát hiện HIGH của Codex Evaluation #2: một ứng viên có thể được CHẤP NHẬN khi ngữ cảnh khác còn chưa đủ: `targetWeightSlot.validateContext` (và mọi `validateContext`, theo hợp đồng đã tài liệu hoá của chúng: xem types.ts) trả ok:true khi chưa đánh giá được một giá trị (ví dụ `currentWeightKg`/`goal` chưa resolve được), đúng ở THỜI ĐIỂM đó:
  // nhưng ứng viên rồi nằm trong `known`/`slotsJson` chưa được kiểm. Khi mọi slot bắt buộc đã biết (ngay tại đây: `ctx` ở trên vừa được dựng từ `known` ĐẦY ĐỦ), mọi slot có `validateContext` phải được kiểm lại với ngữ cảnh NAY ĐÃ ĐẦY ĐỦ này trước khi được vào một `PROFILE_UPDATE_CONFIRMATION`: tái hiện chính xác: "mục tiêu 30kg" được trích trước khi biết currentWeight,
  // rồi currentWeight tới, thì finalize phải bắt nó ở đây (kiểm trước khi ghi, không đổi bên dưới, là lưới độc lập thứ hai, không thay thế lưới này; xem §7/§9 của task nguồn, và lập luận `assessTargetWeightSafety` của chính module này trong target-weight-safety.ts). Tổng quát cho mọi slot, không bao giờ cứng cho `targetWeight`.
  for (const s of def.slots) {
    if (!s.validateContext) continue;
    const value = known[s.key];
    if (value === undefined) continue;
    const safety = s.validateContext(value, ctx);
    if (safety.ok) continue;
    if (s.key === "targetWeight") {
      logger.info({ userId: identity.userId, workflowType: def.type, stage: "finalize_revalidation" }, "workflow_target_weight_safety_rejected");
    }
    // Bỏ ứng viên đã không còn hợp lệ và hỏi lại ĐÚNG slot đó: khôi phục được, không bao giờ ngõ cụt (§8/§11 của task nguồn): workflow quay về COLLECTING_SLOTS với mọi thứ khác nó đã biết còn nguyên.
    const { [s.key]: _removed, ...knownWithoutInvalid } = known;
    await workflowStateRepository.update(workflowId, { slotsJson: knownWithoutInvalid, expectedSlot: s.key, extendExpiry: true });
    const ctxAfterRemoval = await buildContext(identity, deps, knownWithoutInvalid);
    const { known: knownSummary, missing: missingLabels } = buildKnownMissingSummary(def.slots, ctxAfterRemoval);
    return {
      answer: safety.clarifyingQuestion,
      blocks: [{ type: "WORKFLOW_MISSING_DATA", workflowId, workflowType: def.type, known: knownSummary, missing: missingLabels }],
    };
  }

  const profileFactChanges: PendingProfileUpdate[] = [];
  for (const s of def.slots) {
    if (s.persistence !== "PROFILE_FACT" || !s.profileField) continue;
    const newValue = known[s.key];
    if (newValue === undefined) continue;
    const currentValue = (ctx.enterpriseContext.profile as Record<string, unknown>)[s.profileField];
    if (currentValue === newValue) continue; // already matches real profile — nothing to confirm
    profileFactChanges.push({ slotKey: s.key, profileField: s.profileField, oldValue: currentValue ?? null, newValue, expectedCurrentValue: currentValue ?? null });
  }

  if (profileFactChanges.length > 0) {
    await workflowStateRepository.update(workflowId, {
      slotsJson: known, status: "AWAITING_SLOT_CONFIRMATION", expectedSlot: null,
      pendingProfileUpdate: profileFactChanges as unknown as PendingProfileUpdate, extendExpiry: true,
    });
    // Phát hiện HIGH của Codex Evaluation #1: PROFILE_FACT không bao giờ được đưa ra/chấp nhận "chỉ lần này" (§4-9 của task khắc phục; comment của chính SlotPersistence đã ghi PROFILE_FACT "không có chế độ chỉ-lần-này hợp lệ": lỗi là điều này chưa bao giờ được ép). Tính từ metadata của slot (allowsUseOnce), không bao giờ kiểm cứng theo trường:
    // một lô yêu cầu lưu ngay khi BẤT KỲ thay đổi nào trong đó là PROFILE_FACT (hiện là mọi trường hợp tới được), nhưng vẫn đúng nếu sau này thêm slot PERSISTABLE_PREFERENCE.
    const allowUseOnce = profileFactChanges.every((c) => {
      const slot = def.slots.find((sl) => sl.key === c.slotKey);
      return slot ? allowsUseOnce(slot.persistence) : false;
    });
    return {
      answer: buildProfileUpdateConfirmAnswer(profileFactChanges, def, allowUseOnce),
      blocks: [{
        type: "PROFILE_UPDATE_CONFIRMATION", workflowId, allowUseOnce,
        changes: profileFactChanges.map((c) => ({ field: c.profileField, oldValue: c.oldValue, newValue: c.newValue })),
      }],
    };
  }

  await workflowStateRepository.complete(workflowId);
  // CI-V2 giữ bộ nhớ hội thoại ở `known.__ci`; đó không phải slot, và AgentPreferencesSchema từ chối khoá lạ.
  const { __ci: _ciMemory, ...resumeSlots } = known;
  return { answer: RESUME_SENTINEL, blocks: [], resumeIntentKind: def.gatesIntentKind, resumeKnownSlots: resumeSlots }; // sentinel — caller falls through to existing dispatch
}

async function startWorkflow(
  def: WorkflowDefinition, initialMessage: string, identity: AgentIdentity, sessionId: string, deps: OrchestratorDeps,
): Promise<TurnResult | null> {
  let extracted = await extractSafeKnownFromMessage(def, initialMessage, {}, identity, deps);
  let semanticStart: PolicyDecision | null = null;
  if (ciMode() !== "off") {
    // The opening message may already contradict the stored profile ("tạo lộ trình… muốn xuống 72kg" while the goal is muscle
    // gain): resolve that conversationally instead of letting the target validator drop the value silently.
    const c0 = await buildContext(identity, deps, extracted);
    const turn = await semanticTurn({ text: initialMessage, userId: identity.userId, profile: c0.enterpriseContext.profile, known: extracted, expectedSlot: null, slotKeys: new Set(def.slots.map((sl) => sl.key)) });
    if (ciMode() === "on" && hasSemanticContent(turn.interp) && ["PROPOSE_PROFILE_CHANGE", "ASK_CLARIFICATION", "PROPOSE_VALUE"].includes(turn.decision.action)) semanticStart = turn.decision;
  }
  const ctx = await buildContext(identity, deps, extracted);
  const missing = missingRequiredSlots(def.slots, ctx);
  if (semanticStart) {
    const row0 = await workflowStateRepository.create(identity.userId, sessionId, def.type, extracted);
    if (row0) {
      const expected = semanticStart.action === "ASK_CLARIFICATION" || semanticStart.action === "PROPOSE_VALUE" ? "targetWeight" : null;
      if (expected && def.slots.some((sl) => sl.key === expected)) await workflowStateRepository.update(row0.id, { expectedSlot: expected });
      const res = await applySemanticDecision(row0.id, def, extracted, semanticStart, identity, deps);
      if (res) return res;
    }
  }

  if (missing.length === 0 && Object.keys(extracted).length === 0) {
    // Không có gì để thu thập và không có gì mới được nói: ngữ cảnh thật đã thoả mọi slot bắt buộc (docs/...§80 trường hợp "không lặp lại"). Không tạo dòng workflow nào; để dispatch hiện có chạy lượt này đúng như trước.
    return null;
  }

  const row = await workflowStateRepository.create(identity.userId, sessionId, def.type, extracted);
  if (!row) {
    // Codex Evaluation #1 §14/§35: thua một cuộc đua khởi tạo đồng thời; một request khác đã tạo workflow active cho session này trước. Không bao giờ tạo dòng active thứ hai, không đoán workflow nào thắng. Chỉ ghi ID/mã lý do, không nội dung tin nhắn, không profile.
    logger.info({ userId: identity.userId, sessionId, workflowType: def.type }, "workflow_duplicate_active_prevented");
    return { answer: "Mình đang xử lý một yêu cầu khác cho cuộc trò chuyện này — bạn thử lại sau giây lát nhé.", blocks: [] };
  }

  if (missing.length === 0) {
    // Mọi thứ workflow cần đã resolve được từ EnterpriseContext + chính tin nhắn kích hoạt: đi thẳng tới xác nhận theo lô/resume qua cùng phần đuôi mà handleSlotReply dùng.
    return finalizeWorkflow(row.id, def, extracted, identity, deps);
  }

  const { expectedSlot, question: q } = buildMissingSlotsQuestion(missing, ctx);
  await workflowStateRepository.update(row.id, { expectedSlot });
  const { known, missing: missingLabels } = buildKnownMissingSummary(def.slots, ctx);
  return {
    answer: q,
    blocks: [{ type: "WORKFLOW_MISSING_DATA", workflowId: row.id, workflowType: def.type, known, missing: missingLabels }],
  };
}

/**
 * Áp một patch ứng viên ngữ nghĩa: goal trước (nó đổi cách đánh giá các giá trị khác), mỗi giá trị vẫn qua bộ kiểm slot của chính nó, và một lần từ chối được BÁO (không bao giờ bỏ lặng lẽ) để người dùng không bị kẹt vòng lặp lặp lại.
 */
async function applyPatch(
  def: WorkflowDefinition, known: Record<string, unknown>, patch: Record<string, unknown>, identity: AgentIdentity, deps: OrchestratorDeps,
): Promise<{ known: Record<string, unknown>; rejected?: string }> {
  const out = { ...known };
  const keys = Object.keys(patch).sort((a, b) => (a === "goal" ? -1 : b === "goal" ? 1 : 0));
  for (const key of keys) {
    const slot = def.slots.find((sl) => sl.key === key);
    if (!slot) continue;
    const value = patch[key];
    if (key === "goal") { out.goal = value; continue; }
    if (slot.validateContext) {
      const safety = slot.validateContext(value, await buildContext(identity, deps, { ...out, [key]: value }));
      if (!safety.ok) return { known: out, rejected: safety.clarifyingQuestion };
    }
    out[key] = value;
  }
  return { known: out };
}

async function applySemanticDecision(
  workflowId: string, def: WorkflowDefinition, known: Record<string, unknown>, decision: PolicyDecision, identity: AgentIdentity, deps: OrchestratorDeps,
): Promise<TurnResult | null> {
  switch (decision.action) {
    case "LEGACY":
      return null;
    case "ANSWER_WHY":
    case "ASK_CLARIFICATION":
    case "ASK_MISSING_INFO":
    case "PROPOSE_VALUE": {
      const expectedSlot = decision.action === "PROPOSE_VALUE" ? (decision.ci.proposal?.field === "goal" ? undefined : decision.ci.proposal?.field) : undefined;
      await workflowStateRepository.update(workflowId, { slotsJson: withCiState(known, decision.ci), ...(expectedSlot ? { expectedSlot } : {}), extendExpiry: true });
      return { answer: decision.text ?? "", blocks: [] };
    }
    case "APPLY_AND_CONTINUE":
    case "PROPOSE_PROFILE_CHANGE": {
      const applied = await applyPatch(def, known, decision.patch ?? {}, identity, deps);
      const nextKnown = withCiState(applied.known, decision.ci);
      if (applied.rejected) {
        await workflowStateRepository.update(workflowId, { slotsJson: nextKnown, extendExpiry: true });
        return { answer: [decision.preface, applied.rejected].filter(Boolean).join(String.fromCharCode(10).repeat(2)), blocks: [] };
      }
      const result = await finalizeWorkflow(workflowId, def, nextKnown, identity, deps);
      // Một workflow hoàn tất trả lời bằng RESUME_SENTINEL trần (nơi gọi khi đó chạy việc tìm/sinh thật): một lời mở đầu dán phía trước làm nó thành chuỗi khác, nên nơi gọi trả "...__RESUME__" làm câu trả lời chat và không bao giờ tìm.
      if (result.answer === RESUME_SENTINEL) return result;
      return decision.preface ? { ...result, answer: decision.preface + String.fromCharCode(10).repeat(2) + result.answer } : result;
    }
    default:
      return null;
  }
}

async function handleSemanticTurn(
  active: { id: string; slotsJson: unknown; expectedSlot: string | null },
  def: WorkflowDefinition, question: string, identity: AgentIdentity, deps: OrchestratorDeps,
): Promise<TurnResult | null> {
  const known = (active.slotsJson as Record<string, unknown>) ?? {};
  const ctx = await buildContext(identity, deps, known);
  const turn = await semanticTurn({
    text: question, userId: identity.userId, profile: ctx.enterpriseContext.profile, known,
    expectedSlot: active.expectedSlot, slotKeys: new Set(def.slots.map((sl) => sl.key)),
  });
  if (ciMode() === "shadow") return null; // observe only
  // Patch ngữ nghĩa chỉ mang cái CI-V2 đã diễn giải (goal/budget/...). Các slot tuỳ chọn nêu trong cùng câu trả lời ("5 trieu, giam mo, o Go Vap, truc tiep" -> placeText/mode) từng bị bỏ ở đây, khác đường trả lời slot kiểu cũ, nên một lần tìm PT được resume mất chúng.
  const decision = turn.decision;
  if ((decision.action === "APPLY_AND_CONTINUE" || decision.action === "PROPOSE_PROFILE_CHANGE") && (def.extractFromMessage || def.extractFromMessageAsync)) {
    const base = { ...known, ...(decision.patch ?? {}) };
    const extra = await extractSafeKnownFromMessage(def, question, base, identity, deps);
    const optionalOnly = Object.fromEntries(Object.entries(extra).filter(([k]) => def.slots.find((sl) => sl.key === k)?.required === false));
    if (Object.keys(optionalOnly).length > 0) decision.patch = { ...(decision.patch ?? {}), ...optionalOnly };
  }
  return applySemanticDecision(active.id, def, known, decision, identity, deps);
}

async function handleSlotReply(
  active: { id: string; slotsJson: unknown; expectedSlot: string | null },
  def: WorkflowDefinition, question: string, identity: AgentIdentity, deps: OrchestratorDeps,
): Promise<TurnResult | null> {
  const storedKnown0 = (active.slotsJson as Record<string, unknown>) ?? {};
  const slot = def.slots.find((s) => s.key === active.expectedSlot)!;
  // A reply may CHANGE another slot instead of (or besides) answering the expected one — e.g. "đổi mục tiêu sang giảm
  // mỡ" while the expected slot is the target weight. Take those slots first: they may be exactly what makes the expected
  // value valid (a lower target weight is only wrong for the OLD goal), and they must not be lost when the expected
  // slot cannot be parsed from this message.
  const others = await extractSafeKnownFromMessage(def, question, storedKnown0, identity, deps);
  delete others[slot.key];
  const storedKnown = { ...storedKnown0, ...others };
  const ctx = await buildContext(identity, deps, storedKnown);
  const result = slot.parse(question, ctx);
  if (!result.ok) {
    if (Object.keys(others).length > 0) return finalizeWorkflow(active.id, def, storedKnown, identity, deps);
    // Always restate WHAT is being asked: a bare "Bạn có thể cho mình một con số cụ thể…" leaves a user who replies
    // "số gì?" (or opens with a new request while this question is pending) with no idea which number is wanted.
    const restated = slot.question(ctx);
    const hint = result.clarifyingQuestion ?? "Mình chưa hiểu câu trả lời, bạn nói lại giúp mình nhé?";
    // No number at all = the user said something else (a new request, "số gì?"), not a wrong number: don't scold them with
    // "give me a specific number, e.g. 72 kg" — just say what is still needed and how to leave.
    if (!/\d/.test(question)) {
      // A substantive question about something ELSE ("Squat đúng kỹ thuật thế nào?", "Tôi nên ăn gì…?") must not be trapped by the pending
      // question: let the normal chat answer it; the workflow stays pending and the user can still answer it afterwards.
      if (question.includes("?") && question.trim().split(/\s+/).length >= 5) return null;
      return { answer: `Mình vẫn cần thông tin này để tiếp tục: ${restated} (Nhắn "hủy" nếu bạn muốn dừng.)`, blocks: [] };
    }
    return { answer: hint.includes(restated) ? hint : `${restated} ${hint}`, blocks: [] };
  }
  if (slot.validateContext) {
    const safety = slot.validateContext(result.value, ctx);
    // Codex Evaluation #1 §16-18: lỗi an toàn KHÔNG BAO GIỜ được hiện như một đề xuất xác nhận được; nó hỏi lại, đúng như một câu trả lời không parse được.
    if (!safety.ok) {
      if (slot.key === "targetWeight") {
        // Chỉ mã lý do: không bao giờ giá trị thô/chiều cao/cân nặng (không có PII/số liệu sức khoẻ trong log, chỉ đủ để cảnh báo theo lưu lượng).
        logger.info({ userId: identity.userId, workflowType: def.type }, "workflow_target_weight_safety_rejected");
      }
      return { answer: safety.clarifyingQuestion, blocks: [] };
    }
  }

  let updatedKnown = { ...storedKnown, [slot.key]: result.value };

  // Codex Evaluation #1 §25 "follow-up đa slot": CÙNG câu trả lời cho slot đang chờ cũng có thể nhắc tới các slot khác còn thiếu ("72kg, tôi 25 tuổi và cao 175cm"); nhặt luôn chúng thay vì bỏ rồi hỏi lại lượt sau.
  const opportunistic = await extractSafeKnownFromMessage(def, question, updatedKnown, identity, deps);
  updatedKnown = { ...updatedKnown, ...opportunistic };

  return finalizeWorkflow(active.id, def, updatedKnown, identity, deps);
}

function buildProfileUpdateConfirmAnswer(changes: PendingProfileUpdate[], def: WorkflowDefinition, allowUseOnce: boolean): string {
  const lines = changes.map((c) => {
    const slot = def.slots.find((s) => s.profileField === c.profileField);
    const label = slot?.label ?? c.profileField;
    const format = slot?.format ?? ((v: unknown) => String(v));
    const oldText = c.oldValue == null ? "Chưa thiết lập" : format(c.oldValue as never);
    return `${label}: ${oldText} → ${format(c.newValue as never)}`;
  });
  if (!allowUseOnce) {
    // Codex Evaluation #1 §56: giải thích VÌ SAO phải lưu thay vì khiến nó trông như một bước tuỳ ý/không bắt buộc.
    return `Mình sẽ cập nhật ${lines.join("; ")}. Gymini cần lưu thông tin này vào hồ sơ để lộ trình có thể sử dụng dữ liệu chính xác.\n\nXác nhận cập nhật, hay bạn muốn cho mình một giá trị khác?`;
  }
  return `Mình sẽ cập nhật ${lines.join("; ")} và dùng thông tin này để tiếp tục.\n\nXác nhận cập nhật, hay chỉ dùng cho lần này thôi?`;
}

/**
 * Codex Evaluation #1 §28-31 "Correction Before Confirm": khi đề xuất theo lô đang chờ, thử diễn giải câu trả lời thành giá trị THAY THẾ cho một trong các thay đổi đang chờ (kiểm TRƯỚC use-once/từ chối, nên "Không, 70 kg." được đọc là "70kg thay vì 72kg", không phải từ chối lưu).
 * Mơ hồ giữa nhiều hơn một trường đang chờ cố ý KHÔNG được giải quyết: không bao giờ đoán trường nào mà một con số trần đang sửa khi có nhiều hơn một trường khớp.
 */
async function tryDetectCorrection(
  changes: PendingProfileUpdate[], def: WorkflowDefinition, question: string, identity: AgentIdentity, deps: OrchestratorDeps,
): Promise<{ slotKey: string; newValue: unknown } | null> {
  const known = Object.fromEntries(changes.map((c) => [c.slotKey, c.newValue]));
  const ctx = await buildContext(identity, deps, known);
  const candidates: { slotKey: string; newValue: unknown }[] = [];
  for (const c of changes) {
    const slot = def.slots.find((s) => s.key === c.slotKey);
    if (!slot) continue;
    const parsed = slot.parse(question, ctx);
    if (!parsed.ok) continue;
    if (parsed.value === c.newValue) continue; // same value again isn't a correction
    if (slot.validateContext) {
      const safety = slot.validateContext(parsed.value, ctx);
      if (!safety.ok) continue; // an unsafe "correction" is not accepted as one either
    }
    candidates.push({ slotKey: c.slotKey, newValue: parsed.value });
  }
  if (candidates.length !== 1) return null; // 0 = no correction found, >1 = ambiguous, never guess
  return candidates[0];
}

async function handleConfirmationReply(
  active: { id: string; pendingProfileUpdate: unknown; slotsJson: unknown },
  def: WorkflowDefinition,
  question: string, identity: AgentIdentity, sessionId: string, deps: OrchestratorDeps,
): Promise<TurnResult> {
  const s = normalizeAgentText(question);
  const changes = (active.pendingProfileUpdate as unknown as PendingProfileUpdate[]) ?? [];
  const knownSlots = (active.slotsJson as Record<string, unknown>) ?? {};

  if (CANCEL_RE.test(s) && !CONFIRM_RE.test(s)) {
    await workflowStateRepository.cancel(active.id);
    return { answer: "Đã hủy — không có gì được lưu.", blocks: [] };
  }

  const correction = await tryDetectCorrection(changes, def, question, identity, deps);
  if (correction) {
    // Chỉ khoá slot: không bao giờ giá trị cũ/mới (một con số cân nặng/tuổi/...).
    logger.info({ userId: identity.userId, sessionId, slotKey: correction.slotKey }, "workflow_profile_correction_received");
    const updatedChanges = changes.map((c) => (c.slotKey === correction.slotKey ? { ...c, newValue: correction.newValue } : c));
    await workflowStateRepository.update(active.id, { pendingProfileUpdate: updatedChanges as unknown as PendingProfileUpdate, extendExpiry: true });
    const allowUseOnce = updatedChanges.every((c) => {
      const slot = def.slots.find((sl) => sl.key === c.slotKey);
      return slot ? allowsUseOnce(slot.persistence) : false;
    });
    return {
      answer: buildProfileUpdateConfirmAnswer(updatedChanges, def, allowUseOnce),
      blocks: [{
        type: "PROFILE_UPDATE_CONFIRMATION", workflowId: active.id, allowUseOnce,
        changes: updatedChanges.map((c) => ({ field: c.profileField, oldValue: c.oldValue, newValue: c.newValue })),
      }],
    };
  }

  // Phát hiện HIGH của Codex Evaluation #1: PROFILE_FACT không được chấp nhận use-once/từ chối-mà-không-thay-thế; việc sinh phía sau đọc lại profile thật, nên lặng lẽ "tiếp tục" ở đây sẽ đi tiếp với dữ liệu cũ/thiếu. Tính từ metadata slot, không cứng theo từng trường (docs/conversational-ai-coach-remediation-1.md §5-6).
  const allowUseOnce = changes.every((c) => {
    const slot = def.slots.find((sl) => sl.key === c.slotKey);
    return slot ? allowsUseOnce(slot.persistence) : false;
  });
  if (USE_ONCE_RE.test(s) || (DECLINE_RE.test(s) && !CONFIRM_RE.test(s))) {
    if (!allowUseOnce) {
      // Chỉ tên trường: không bao giờ giá trị cũ/mới (PROFILE_FACT chính là dữ liệu sự thật profile mà sự kiện này không được làm lộ).
      logger.info(
        { userId: identity.userId, sessionId, fields: changes.map((c) => c.profileField) },
        "workflow_profile_fact_rejected",
      );
      return {
        answer: "Thông tin này cần được lưu vào hồ sơ để lộ trình có thể sử dụng dữ liệu chính xác. Bạn có thể xác nhận cập nhật, cho mình một giá trị khác, hoặc hủy.",
        blocks: [],
      };
    }
    // Dành cho slot PERSISTABLE_PREFERENCE trong tương lai: hiện không lô nào tới được thoả allowUseOnce===true, vì mọi thay đổi PROFILE_FACT đi qua nhánh ở trên.
    await workflowStateRepository.complete(active.id);
    return { answer: RESUME_SENTINEL, blocks: [], resumeIntentKind: def.gatesIntentKind, resumeKnownSlots: knownSlots };
  }

  if (!CONFIRM_RE.test(s)) {
    const prompt = allowUseOnce
      ? "Bạn xác nhận cập nhật, hay chỉ muốn dùng cho lần này thôi? (\"Xác nhận\" / \"Chỉ lần này\")"
      : "Bạn xác nhận cập nhật, cho mình một giá trị khác, hay muốn hủy?";
    return { answer: prompt, blocks: [] };
  }

  // Codex Evaluation #1 §37 "Concurrent Confirm": claim dòng nguyên tử trước khi làm bất cứ gì khác; "Xác nhận" thứ hai đồng thời thua cuộc đua này và nhận thông báo "đang xử lý" gọn thay vì đua lần ghi hoặc hoàn tất workflow hai lần.
  const claimed = await workflowStateRepository.claimForWrite(active.id);
  if (!claimed) {
    return { answer: "Yêu cầu này đang được xử lý, bạn đợi mình một chút nhé.", blocks: [] };
  }

  // §30: guard profile cũ: lấy lại profile thật HIỆN TẠI ngay trước khi ghi và so với cái đúng lúc đề xuất. Mọi lệch nghĩa là profile đã đổi bên dưới đề xuất đang chờ này: từ chối thay vì ghi đè lặng lẽ.
  const fresh = await deps.getUserFitnessContext(identity);
  for (const c of changes) {
    const currentReal = (fresh.profile as Record<string, unknown>)[c.profileField];
    if (currentReal !== c.expectedCurrentValue) {
      await workflowStateRepository.cancel(active.id);
      return { answer: `Hồ sơ của bạn đã thay đổi (${c.profileField}) từ lúc mình đề xuất — mình không cập nhật để tránh ghi đè nhầm. Bạn thử lại yêu cầu ban đầu giúp mình nhé.`, blocks: [] };
    }
  }

  // Codex Evaluation #1 §14 "chạy kiểm an toàn hai lần": ngữ cảnh có thể đổi giữa lúc đề xuất và xác nhận; kiểm lại mọi thay đổi PROFILE_FACT với ngữ cảnh vừa NẠP LẠI ngay trước khi ghi, không chỉ lúc đề xuất.
  const freshKnown = { ...knownSlots, ...Object.fromEntries(changes.map((c) => [c.slotKey, c.newValue])) };
  const freshCtx: WorkflowContext = { identity, enterpriseContext: fresh, known: freshKnown };
  for (const c of changes) {
    const slot = def.slots.find((sl) => sl.key === c.slotKey);
    if (!slot?.validateContext) continue;
    const safety = slot.validateContext(c.newValue as never, freshCtx);
    if (!safety.ok) {
      if (slot.key === "targetWeight") {
        logger.info({ userId: identity.userId, sessionId, stage: "pre_write" }, "workflow_target_weight_safety_rejected");
      }
      await workflowStateRepository.cancel(active.id);
      return { answer: safety.clarifyingQuestion, blocks: [] };
    }
  }

  const fields = Object.fromEntries(changes.map((c) => [c.profileField, c.newValue]));
  try {
    await deps.updateProfileFields(identity, fields);
  } catch (err) {
    logger.warn({ err: (err as Error)?.message, userId: identity.userId, sessionId }, "[agent-workflow] profile update failed");
    await workflowStateRepository.releaseClaimAfterFailedWrite(active.id);
    return { answer: "Mình chưa cập nhật được hồ sơ lúc này (dịch vụ hồ sơ đang gián đoạn). Bạn thử lại sau ít phút nhé.", blocks: [] };
  }
  await workflowStateRepository.complete(active.id);
  return { answer: RESUME_SENTINEL, blocks: [], resumeIntentKind: def.gatesIntentKind, resumeKnownSlots: knownSlots };
}


// Hỗ trợ hội thoại GLOBAL (phủ CI-V2 global)
// Các helper mỏng, chủ yếu đọc mà chính sách hội thoại global dùng. Chúng KHÔNG thêm đường ghi mới: thay đổi profile vẫn đi qua thẻ PROFILE_UPDATE_CONFIRMATION của workflow, các bộ kiểm slot và vòng đời xác nhận → ghi → resume hiện có.

const WORKFLOW_LABEL: Record<string, string> = {
  FIND_PT: "tìm PT", FIND_TRAINING_PROGRAM: "tìm chương trình tập", CREATE_ROADMAP: "tạo lộ trình", CREATE_WORKOUT_PLAN: "tạo lịch tập",
  CREATE_NUTRITION_PLAN: "tạo thực đơn", UPDATE_GOAL: "đổi mục tiêu",
};

export async function peekActiveWorkflow(userId: string, sessionId: string): Promise<{ id: string; type: string; status: string; expectedSlot: string | null; slotsJson: Record<string, unknown> } | null> {
  const a = await workflowStateRepository.findActive(userId, sessionId);
  return a ? { id: a.id, type: a.workflowType, status: a.status as string, expectedSlot: a.expectedSlot, slotsJson: (a.slotsJson as Record<string, unknown>) ?? {} } : null;
}

/** Workflow đang chờ làm gì và câu hỏi tự nhiên mà nó đang chờ: dùng cho lời nhắc "bạn đang làm dở...". */
export async function describePendingWorkflow(identity: AgentIdentity, sessionId: string, deps: OrchestratorDeps): Promise<{ label: string; question: string | null; type: string } | null> {
  const a = await peekActiveWorkflow(identity.userId, sessionId);
  if (!a || a.status !== "COLLECTING_SLOTS") return null;
  const def = workflowByType(a.type);
  if (!def) return null;
  const slot = a.expectedSlot ? def.slots.find((sl) => sl.key === a.expectedSlot) : undefined;
  const question = slot ? slot.question(await buildContext(identity, deps, a.slotsJson)) : null;
  return { label: WORKFLOW_LABEL[a.type] ?? "yêu cầu trước đó", question, type: a.type };
}

/** Đổi mục tiêu/đích riêng: tạo workflow UPDATE_GOAL nhỏ với các giá trị ứng viên và trả thẻ xác nhận của nó. */
export async function startProfileChangeWorkflow(
  identity: AgentIdentity, sessionId: string, patch: Record<string, unknown>, preface: string | undefined, deps: OrchestratorDeps,
): Promise<TurnResult | null> {
  const def = workflowByType("UPDATE_GOAL");
  if (!def) return null;
  const applied = await applyPatch(def, {}, patch, identity, deps);
  if (applied.rejected) return { answer: [preface, applied.rejected].filter(Boolean).join(String.fromCharCode(10).repeat(2)), blocks: [] };
  const row = await workflowStateRepository.create(identity.userId, sessionId, def.type, applied.known);
  if (!row) return null;
  const result = await finalizeWorkflow(row.id, def, applied.known, identity, deps);
  if (result.answer === RESUME_SENTINEL) return { answer: "Mục tiêu của bạn đã đúng như vậy rồi nên mình không cần thay đổi gì.", blocks: [] };
  return preface ? { ...result, answer: preface + String.fromCharCode(10).repeat(2) + result.answer } : result;
}

/** Remembers a standalone recommendation so "ok đổi theo đề xuất đó" can turn it into a confirmable change (conversation state, not memory). */
export async function storeProposalWorkflow(identity: AgentIdentity, sessionId: string, proposal: { field: "goal"; recommended: string; goal: string; inputs?: Record<string, unknown> }): Promise<boolean> {
  const def = workflowByType("UPDATE_GOAL");
  if (!def) return false;
  const row = await workflowStateRepository.create(identity.userId, sessionId, def.type, { __ci: { proposal } });
  if (!row) return false;
  await workflowStateRepository.update(row.id, { expectedSlot: "goal", extendExpiry: true });
  return true;
}
