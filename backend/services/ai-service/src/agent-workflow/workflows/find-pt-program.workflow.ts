import type { SlotDefinition, WorkflowContext, WorkflowDefinition } from "../types";
import { parseBudgetVnd, parseExperienceLevel, parseGoal, parseMinutes, parseTrainingDays } from "../slot-values";
import { normalizeAgentText, parseConstraintPhrase, parsePlacePhrase } from "../../services/fitness-agent-intent";
import { extractPtSearchSlots } from "../../services/pt-search-extract";

/**
 * FIND_PT / FIND_TRAINING_PROGRAM: được hiện thực bằng các intent "PT"/"PROGRAM" có sẵn (nhánh PT/PROGRAM dùng chung của fitness-agent.service.ts::tryTurn). Các slot bắt buộc phản chiếu đúng phép kiểm có sẵn của nhánh đó: `!preferences.goal || !preferences.days?.length || (kind==="PT" && !preferences.budgetVnd)`: không phải yêu cầu mới, chỉ là việc resolve nhiều lượt thật cho một thông báo ngõ cụt một lần có sẵn
 * ("Để tìm lựa chọn phù hợp, hãy cho biết mục tiêu, các ngày bạn tập được...").
 *
 * `days`/`sessionMinutes`/`budgetVnd` đều giữ WORKFLOW_ONLY (quyết định phạm vi của chính đợt này: xem comment của roadmap.workflow.ts về cùng rủi ro quy ước đánh số ngày của `preferredTrainingDays`, và `sessionDurationMinutes`/`ptBudgetVnd` đơn giản không có route nào trong profileSchema thật của user-service mở chúng là người dùng-ghi-được qua PUT /profile/me: docs/conversational-ai-coach-workflow-audit.md §5).
 * WORKFLOW_ONLY thì không có nghĩa là "không bao giờ đọc từ ngữ cảnh": lỗi thật bắt được bởi bộ regression sẵn có của chính module này (fitness-agent-goal-intent-loop.test.ts): `budgetVnd` CÓ trường nền UserProfile thật (`ptBudgetVnd`) và ĐƯỢC `/profile/agent/context` trả là `budgetVnd`: một `readFromContext` luôn trả `undefined` làm workflow hỏi lại ngân sách dù người dùng đã có sẵn, và làm hỏng test một-lượt "tìm pt cho tôi" có sẵn
 * (kỳ vọng một đề xuất thật ngay khi sở thích đã đủ). Mọi slot WORKFLOW_ONLY ở đây vẫn đọc giá trị thật, đã biết từ EnterpriseContext y như slot PROFILE_FACT: WORKFLOW_ONLY chỉ quyết định giá trị MỚI gõ có được ghi ngược lại không, không bao giờ quyết định giá trị đã biết có được tôn trọng không.
 */

function profileArray(ctx: WorkflowContext, key: string): number[] | undefined {
  const v = (ctx.enterpriseContext.profile as Record<string, unknown>)[key];
  return Array.isArray(v) && v.length > 0 ? (v as number[]) : undefined;
}
function profileString(ctx: WorkflowContext, key: string): string | undefined {
  const v = (ctx.enterpriseContext.profile as Record<string, unknown>)[key];
  return typeof v === "string" ? v : undefined;
}

const DAY_LABEL: Record<number, string> = { 1: "T2", 2: "T3", 3: "T4", 4: "T5", 5: "T6", 6: "T7", 7: "CN" };

const goalSlot: SlotDefinition<string> = {
  key: "goal", label: "mục tiêu tập luyện", source: "USER_PROFILE", persistence: "WORKFLOW_ONLY", required: true,
  readFromContext: (ctx) => profileString(ctx, "goal"),
  parse: parseGoal,
  question: () => "Mục tiêu tập luyện của bạn là gì (giảm mỡ/tăng cơ/duy trì/hiệu suất)?",
  // Hiện cho người dùng trong bản tóm tắt đã-biết/thiếu: trước đây là enum thô ("MUSCLE_GAIN").
  format: (v) => ({ WEIGHT_LOSS: "Giảm mỡ", MUSCLE_GAIN: "Tăng cơ", MAINTENANCE: "Duy trì", ATHLETIC_PERFORMANCE: "Hiệu suất thể thao" }[v] ?? v),
};
const daysSlot: SlotDefinition<number[]> = {
  key: "days", label: "các ngày tập được", source: "USER_PROFILE", persistence: "WORKFLOW_ONLY", required: true,
  readFromContext: (ctx) => profileArray(ctx, "days"),
  parse: parseTrainingDays,
  question: () => "Bạn tập được những ngày nào trong tuần (ví dụ T2-T4-T6)?",
  format: (v) => v.map((d) => DAY_LABEL[d] ?? String(d)).join(", "),
};
const sessionMinutesSlot: SlotDefinition<number> = {
  key: "sessionMinutes", label: "thời lượng mỗi buổi", source: "USER_PROFILE", persistence: "WORKFLOW_ONLY", required: false,
  readFromContext: (ctx) => {
    const v = (ctx.enterpriseContext.profile as Record<string, unknown>).sessionMinutes;
    return typeof v === "number" ? v : undefined;
  },
  parse: parseMinutes, question: () => "Mỗi buổi bạn có khoảng bao nhiêu phút?", format: (v) => `${v} phút`,
};
// Codex Evaluation #1 §16/§40: "Ngân sách không quan trọng"/"Không giới hạn" từng bị từ chối như một số không parse được và hỏi lại y hệt, có thể như một cái bẫy. Task theo dõi yêu cầu tường minh một biểu diễn "không giới hạn" có kiểu thay vì quyết định cũ là từ chối kèm giải thích (quyết định đó có trước yêu cầu này: xem docs/conversational-ai-coach-remediation-2.md §7).
//
// `NO_BUDGET_CAP` là sentinel chuỗi riêng biệt, không bao giờ `0` (mà `!preferences.budgetVnd` coi là "thiếu" và kích hoạt đúng lần hỏi lại mà bản sửa này loại) và không bao giờ `Number.MAX_VALUE` (sẽ là tiền giả lặng lẽ lọt vào một trường ngân sách số ở phía sau). `resolveBudgetPreference()` (được gọi từ fitness-agent.service.ts, nơi duy nhất mà slot cục bộ của workflow trở thành `AgentPreferences` thật)
// là nơi DUY NHẤT sentinel này được diễn giải: mọi nơi khác (findPTCandidates/scorePT) nó không bao giờ được xuất hiện: nó thành `undefined` thật, mà candidate search của agentic-fitness.service.ts và `scorePT` của fitness-agent-scoring.ts ĐÃ coi là "không ràng buộc ngân sách" ngày nay (`preferences.budgetVnd ? ... : 0` đưa số hạng điểm ngân sách về 0 đồng loạt cho mọi ứng viên, không đổi
// xếp hạng tương đối: xem backend/shared/src/fitness-agent-scoring.ts:75). Một phần duy nhất của hành vi có sẵn mà việc này ĐỔI là cổng kiểm trước khi tìm của chính fitness-agent.service.ts, vốn trước bản sửa này đòi cứng `budgetVnd` truthy cho "PT" và sẽ từ chối một lượt `NO_CAP` là "vẫn thiếu"; `resolveBudgetPreference()` trong file đó coi `NO_CAP` là đã thoả yêu cầu. Không quy tắc nghiệp vụ tìm/chấm PT nào bị mở lại bởi thay đổi này.
export const NO_BUDGET_CAP = "NO_CAP" as const;
export type BudgetPreference = number | typeof NO_BUDGET_CAP;
const NO_CAP_PHRASE_RE = /(khong quan trong|khong gioi han|khong can|tuy y|bao nhieu cung duoc|khong co gioi han|uu tien phu hop hon gia)/;

/**
 * Chuyển giá trị slot ngân sách FIND_PT đã resolve (number | "NO_CAP") thành dạng `AgentPreferences.budgetVnd` thật (number | undefined): biên duy nhất mà sentinel được phép tồn tại và được gỡ. Không bao giờ trả 0 hay Number.MAX_VALUE cho "NO_CAP".
 */
export function resolveBudgetPreference(value: BudgetPreference | undefined): number | undefined {
  return value === NO_BUDGET_CAP || value === undefined ? undefined : value;
}

const budgetSlot: SlotDefinition<BudgetPreference> = {
  key: "budgetVnd", label: "ngân sách cho PT", source: "USER_PROFILE", persistence: "WORKFLOW_ONLY", required: true,
  // Trường thật: UserProfile.ptBudgetVnd, được /profile/agent/context hiện thành `budgetVnd` (agentic-fitness.service.ts::context). Tôn trọng giá trị đã biết ở đây KHÔNG lưu ngược lại (WORKFLOW_ONLY: không route PUT /profile/me nào mở ptBudgetVnd là agent-ghi-được), nó chỉ tránh hỏi lại một sở thích mà Gymini đã có sẵn.
  // Giá trị nền profile luôn là một số dương thật: schema profile không có biểu diễn "không giới hạn", có chủ đích (chỉ dẫn của §7: "đừng lưu cái này như một dữ kiện số giả của profile").
  readFromContext: (ctx) => {
    const v = (ctx.enterpriseContext.profile as Record<string, unknown>).budgetVnd;
    return typeof v === "number" && v > 0 ? v : undefined;
  },
  parse: (raw) => {
    if (NO_CAP_PHRASE_RE.test(normalizeAgentText(raw))) {
      return { ok: true, value: NO_BUDGET_CAP };
    }
    return parseBudgetVnd(raw);
  },
  question: () => "Ngân sách của bạn cho PT khoảng bao nhiêu (ví dụ 1.5 triệu), hoặc nói \"không giới hạn\" nếu ngân sách không quan trọng?",
  format: (v) => (v === NO_BUDGET_CAP ? "Không giới hạn" : new Intl.NumberFormat("vi-VN", { style: "currency", currency: "VND" }).format(v)),
};

// Chỉ cho tìm program (agent-program.service.ts của fitness-service từ chối khi thiếu UserProfile.experienceLevel: 422 "Provide goal, training days and experience level"). Thiếu slot này, một client chưa có trình độ trả lời mục tiêu + ngày rồi vào ngõ cụt (MOBILE_BACKEND_GAPS.md GAP-17). PROFILE_FACT, vì fitness-service đọc profile thật, không phải AgentPreferences: giá trị WORKFLOW_ONLY sẽ không bao giờ tới đó.
// Lần ghi đi qua bước PROFILE_UPDATE_CONFIRMATION có sẵn như goal/age/height. Trường ngữ cảnh là `experience` (agentic-fitness.service.ts::context); alias `experienceLevel` được thêm ở fitness-agent-tools.ts::getUserFitnessContext để phép kiểm cũ propose/confirm của orchestrator so đúng trường mà nó ghi.
const experienceSlot: SlotDefinition<"BEGINNER" | "INTERMEDIATE" | "ADVANCED"> = {
  key: "experienceLevel", label: "trình độ tập", source: "USER_PROFILE", persistence: "PROFILE_FACT",
  profileField: "experienceLevel", required: true,
  readFromContext: (ctx) => {
    const v = profileString(ctx, "experienceLevel") ?? profileString(ctx, "experience");
    return v === "BEGINNER" || v === "INTERMEDIATE" || v === "ADVANCED" ? v : undefined;
  },
  parse: parseExperienceLevel,
  question: () => "Bạn đang ở mức nào: mới tập, trung bình hay nâng cao?",
  format: (v) => ({ BEGINNER: "Mới tập", INTERMEDIATE: "Trung bình", ADVANCED: "Nâng cao" }[v] ?? v),
};

export const findProgramSlots: SlotDefinition<any>[] = [goalSlot, daysSlot, sessionMinutesSlot, experienceSlot];
// Optional PT-search context stated in the OPENING message ("tìm PT ở Gò Vấp, tập trực tiếp"). Never asked (required: false) — they exist
// so the workflow carries them across the follow-up questions (resumeKnownSlots) instead of losing them with the first message.
const modeSlot: SlotDefinition<"ONLINE" | "OFFLINE"> = {
  key: "mode", label: "hình thức tập", source: "WORKFLOW", persistence: "WORKFLOW_ONLY", required: false,
  readFromContext: () => undefined,
  parse: (raw) => {
    const s = normalizeAgentText(raw);
    if (/online|truc tuyen/.test(s)) return { ok: true, value: "ONLINE" };
    if (/offline|truc tiep|tai gym|tai phong/.test(s)) return { ok: true, value: "OFFLINE" };
    return { ok: false, reason: "unrecognized", clarifyingQuestion: "Bạn muốn tập online hay trực tiếp tại phòng gym?" };
  },
  question: () => "Bạn muốn tập online hay trực tiếp tại phòng gym?",
  format: (v) => (v === "ONLINE" ? "Online" : "Trực tiếp"),
};
const placeSlot: SlotDefinition<string> = {
  key: "placeText", label: "khu vực", source: "WORKFLOW", persistence: "WORKFLOW_ONLY", required: false,
  readFromContext: () => undefined,
  parse: (raw) => {
    const place = parsePlacePhrase("o " + raw) ?? normalizeAgentText(raw).trim();
    return place.length >= 2 ? { ok: true, value: place } : { ok: false, reason: "unrecognized", clarifyingQuestion: "Bạn muốn tìm PT ở khu vực nào (ví dụ Gò Vấp)?" };
  },
  question: () => "Bạn muốn tìm PT ở khu vực nào (ví dụ Gò Vấp)?",
  format: (v) => v,
};

// Đơn vị của `budgetVnd`: giá MỖI BUỔI hay CẢ GÓI. Không bao giờ hỏi (required: false): do bộ trích (LLM có kiểm + regex, services/pt-search-extract.ts) xác định từ chính câu nói, hoặc theo ngưỡng số tiền khi người dùng không nói rõ. Có mặt trong `known` để đi cùng `budgetVnd` qua các lượt hỏi tiếp (resumeKnownSlots) tới `AgentPreferences.budgetUnit`.
const budgetUnitSlot: SlotDefinition<"SESSION" | "PACKAGE"> = {
  key: "budgetUnit", label: "cách tính ngân sách", source: "WORKFLOW", persistence: "WORKFLOW_ONLY", required: false,
  readFromContext: () => undefined,
  parse: (raw) => {
    const s = normalizeAgentText(raw);
    if (/\b(buoi|session)\b/.test(s)) return { ok: true, value: "SESSION" };
    if (/\b(goi|khoa|thang|tong|combo)\b/.test(s)) return { ok: true, value: "PACKAGE" };
    return { ok: false, reason: "unrecognized", clarifyingQuestion: "Ngân sách đó là giá mỗi buổi hay cả gói?" };
  },
  question: () => "Ngân sách đó là giá mỗi buổi hay cả gói?",
  format: (v) => (v === "SESSION" ? "theo từng buổi" : "theo cả gói"),
};

export const findPtSlots: SlotDefinition<any>[] = [goalSlot, daysSlot, sessionMinutesSlot, budgetSlot, budgetUnitSlot, modeSlot, placeSlot];

export const findTrainingProgramWorkflow: WorkflowDefinition = {
  type: "FIND_TRAINING_PROGRAM", gatesIntentKind: "PROGRAM", slots: findProgramSlots,
};
export const findPtWorkflow: WorkflowDefinition = {
  type: "FIND_PT", gatesIntentKind: "PT", slots: findPtSlots,
  // The opening message already says what it says ("Tìm PT giảm mỡ, 5 triệu, ở Gò Vấp") — asking for the budget again was the bug. Only
  // deterministic, explicit values (parseConstraintPhrase / parsePlacePhrase); anything unclear stays missing and is asked normally.
  extractFromMessage: (message: string) => {
    const p = parseConstraintPhrase(message);
    const out: Record<string, unknown> = {};
    if (p.goal) out.goal = p.goal;
    if (p.days?.length) out.days = p.days;
    if (p.sessionMinutes) out.sessionMinutes = p.sessionMinutes;
    if (p.budgetVnd) out.budgetVnd = p.budgetVnd;
    if (p.mode) out.mode = p.mode;
    const place = parsePlacePhrase(message);
    if (place) out.placeText = place;
    return out;
  },
  // Bản chính khi chạy thật: cùng các trường, nhưng câu nói TỰ DO ("tầm 500k-1tr một buổi", "tập cuối tuần") được LLM trích có kiểm quote (xem services/pt-search-extract.ts); lỗi/timeout rơi về đúng kết quả regex ở trên (cộng đơn vị ngân sách).
  extractFromMessageAsync: async (message, ctx) => {
    const { slots } = await extractPtSearchSlots(message, ctx.identity.userId);
    return Object.fromEntries(Object.entries(slots).filter(([, v]) => v !== undefined));
  },
};
