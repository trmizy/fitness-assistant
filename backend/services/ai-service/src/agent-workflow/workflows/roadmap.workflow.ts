import type { SlotDefinition, WorkflowContext, WorkflowDefinition } from "../types";
import { parseAge, parseGender, parseGoal, parseHeightCm, parseTargetWeightKg, parseWeightKg } from "../slot-values";
import { assessTargetWeightSafety } from "../target-weight-safety";
import { normalizeAgentText } from "../../services/fitness-agent-intent";

/**
 * CREATE_ROADMAP: được hiện thực bằng action "CREATE_PLAN_BUNDLE" có sẵn (fitness-agent.service.ts::proposePlanBundle/execute). Đây là ánh xạ có chủ đích, không phải workflow trùng bịa ra (docs/conversational-ai-coach-workflow-audit.md: `CREATE_PLAN_BUNDLE` là điểm vào TẠO roadmap duy nhất thật sự tới được từ chat; không có đường tạo "chỉ roadmap" riêng ở tầng miền để bọc thay).
 * ROADMAP_STATUS/ADVANCE/REBUILD/ARCHIVE (quản lý roadmap ĐÃ CÓ) là các intent riêng đã chạy được, workflow này không đụng tới.
 *
 * Các slot bắt buộc phản chiếu đúng phép kiểm trước có sẵn của chính `proposePlanBundle` (fitness-agent.service.ts, khối `missing: string[]`): goal/age/heightCm/currentWeightKg/gender, cộng `targetWeight`, thêm ở đây như một yêu cầu cấp sản phẩm thật (không bịa: trường có thật, `UserProfile.targetWeight`, và `fitness-roadmap.service.ts::generateAiRoadmapDraft`
 * thực sự đọc và dùng nó khi có: xem docs/conversational-ai-coach-workflow-audit.md §5). `targetWeight` chỉ BẮT BUỘC khi mục tiêu thiên về thành phần cơ thể (WEIGHT_LOSS/MUSCLE_GAIN): roadmap MAINTENANCE hay ATHLETIC_PERFORMANCE không cần, và bản thân service không bao giờ bắt buộc cứng (nó hạ nhẹ về `targetWeightKg: null`), nên đợt này không bịa một yêu cầu cứng mà service thật không có: nó thêm một yêu cầu cấp SẢN PHẨM, được công bố ở đây.
 *
 * goal/age/heightCm/currentWeight/gender/targetWeight đều là PROFILE_FACT (không phải WORKFLOW_ONLY), có chủ đích: `proposePlanBundle` (hàm mà workflow này kiểm soát cổng) tự kiểm lại đúng các trường này với profile THẬT qua profileExtractor sau khi workflow resume, và route `generateAiRoadmapDraft` của fitness-service không có cơ chế ghi đè cho age/height/currentWeight/gender
 * (chỉ targetWeightKg/targetBodyFatPercent/trainingDaysPerWeek: xem fitness-roadmap.models.ts). Một trường thật sự thiếu, thu qua chat nhưng để WORKFLOW_ONLY, sẽ không bao giờ tới profile thật, nên phép kiểm lại sau resume của `proposePlanBundle` vẫn thấy nó thiếu và lặng lẽ hỏi lại: đúng lỗi "không bao giờ bắt người dùng lặp lại" mà thiết kế này tránh.
 * Mỗi trường trong bốn cái đó là một giá trị đơn nghĩa với cùng tên/đơn vị/khoảng ở cả profile.models.ts và các parser của slot-values.ts: không có rủi ro lệch quy ước giữa hai hệ như preferredTrainingDays (xem comment agentUpdatableProfileFieldsSchema của fitness-agent-tools.ts).
 */

function profileNumber(ctx: WorkflowContext, key: string): number | undefined {
  const v = (ctx.enterpriseContext.profile as Record<string, unknown>)[key];
  return typeof v === "number" ? v : undefined;
}
function profileString(ctx: WorkflowContext, key: string): string | undefined {
  const v = (ctx.enterpriseContext.profile as Record<string, unknown>)[key];
  return typeof v === "string" ? v : undefined;
}

const goalSlot: SlotDefinition<"WEIGHT_LOSS" | "MUSCLE_GAIN" | "MAINTENANCE" | "ATHLETIC_PERFORMANCE" | "RECOMPOSITION"> = {
  key: "goal", label: "mục tiêu (giảm mỡ/tăng cơ/duy trì/hiệu suất)",
  source: "USER_PROFILE", persistence: "PROFILE_FACT", profileField: "goal", required: true,
  readFromContext: (ctx) => profileString(ctx, "goal") as any,
  parse: parseGoal,
  question: () => "Mục tiêu của bạn là giảm mỡ, tăng cơ, duy trì hay hiệu suất thể thao?",
  format: (v) => ({ WEIGHT_LOSS: "Giảm mỡ", MUSCLE_GAIN: "Tăng cơ", MAINTENANCE: "Duy trì", ATHLETIC_PERFORMANCE: "Hiệu suất thể thao", RECOMPOSITION: "Giảm mỡ + tăng cơ" }[v] ?? v),
};
const ageSlot: SlotDefinition<number> = {
  key: "age", label: "tuổi", source: "USER_PROFILE", persistence: "PROFILE_FACT", profileField: "age", required: true,
  readFromContext: (ctx) => profileNumber(ctx, "age"),
  parse: parseAge, question: () => "Bạn bao nhiêu tuổi?", format: (v) => `${v} tuổi`,
};
const heightSlot: SlotDefinition<number> = {
  key: "heightCm", label: "chiều cao", source: "USER_PROFILE", persistence: "PROFILE_FACT", profileField: "heightCm", required: true,
  readFromContext: (ctx) => profileNumber(ctx, "heightCm"),
  parse: parseHeightCm, question: () => "Chiều cao của bạn khoảng bao nhiêu cm?", format: (v) => `${v} cm`,
};
const currentWeightSlot: SlotDefinition<number> = {
  key: "currentWeightKg", label: "cân nặng hiện tại", source: "USER_PROFILE", persistence: "PROFILE_FACT", profileField: "currentWeight", required: true,
  // Trường EnterpriseContext thật VÀ trường profileSchema thật đều là `currentWeight`, không phải `currentWeightKg` (agentic-fitness.service.ts::context: `currentWeight: p.currentWeight`; profile.models.ts: `currentWeight: z.number().positive()`). `key` của chính slot chỉ là định danh nội bộ của workflow và giữ `currentWeightKg` cho rõ/nhất quán với đơn vị; `profileField` ở trên mang tên trường thật khi truyền/lưu.
  readFromContext: (ctx) => profileNumber(ctx, "currentWeight"),
  parse: parseWeightKg, question: () => "Cân nặng hiện tại của bạn khoảng bao nhiêu kg?", format: (v) => `${v} kg`,
};
const genderSlot: SlotDefinition<"MALE" | "FEMALE" | "OTHER"> = {
  key: "gender", label: "giới tính", source: "USER_PROFILE", persistence: "PROFILE_FACT", profileField: "gender", required: true,
  readFromContext: (ctx) => profileString(ctx, "gender") as any,
  parse: parseGender, question: () => "Bạn là nam, nữ hay khác?", format: (v) => ({ MALE: "Nam", FEMALE: "Nữ", OTHER: "Khác" }[v] ?? v),
};
function resolvedGoal(ctx: WorkflowContext): string | undefined {
  return (ctx.known.goal as string | undefined) ?? profileString(ctx, "goal");
}
function resolvedHeightCm(ctx: WorkflowContext): number | undefined {
  return (ctx.known.heightCm as number | undefined) ?? profileNumber(ctx, "heightCm");
}
function resolvedCurrentWeightKg(ctx: WorkflowContext): number | undefined {
  return (ctx.known.currentWeightKg as number | undefined) ?? profileNumber(ctx, "currentWeight");
}

const targetWeightSlot: SlotDefinition<number> = {
  key: "targetWeight", label: "cân nặng mục tiêu", source: "USER_PROFILE", persistence: "PROFILE_FACT", profileField: "targetWeight",
  required: (ctx) => {
    const goal = resolvedGoal(ctx);
    return goal === "WEIGHT_LOSS" || goal === "MUSCLE_GAIN";
  },
  readFromContext: (ctx) => profileNumber(ctx, "targetWeight"),
  parse: parseTargetWeightKg,
  // Phát hiện HIGH của Codex Evaluation #1: mục tiêu 30kg với profile 180cm/80kg đã qua kiểm khoảng tuyệt đối 25-300kg mà không có cổng ngữ cảnh. Chạy SAU parse() (chỉ kiểm cú pháp) và chính nó được orchestrator gọi hai lần (docs/conversational-ai-coach-remediation-1.md §14): một lần khi slot được trả lời, và lại ngay trước lần ghi profile thật bằng ngữ cảnh vừa nạp lại.
  // Bỏ qua hoàn toàn phép kiểm (trả ok:true) khi chiều cao/cân nặng hiện tại/mục tiêu chưa resolve được: không bao giờ chặn vì thiếu dữ liệu, chỉ chặn vì dữ liệu ĐÃ biết mà không an toàn theo ngữ cảnh.
  validateContext: (value, ctx) => {
    const heightCm = resolvedHeightCm(ctx);
    const currentWeightKg = resolvedCurrentWeightKg(ctx);
    const goal = resolvedGoal(ctx);
    if (heightCm == null || currentWeightKg == null || goal == null) return { ok: true };
    if (goal !== "WEIGHT_LOSS" && goal !== "MUSCLE_GAIN" && goal !== "MAINTENANCE" && goal !== "ATHLETIC_PERFORMANCE" && goal !== "RECOMPOSITION") return { ok: true };
    const result = assessTargetWeightSafety({ heightCm, currentWeightKg, targetWeightKg: value, goal });
    if (result.verdict === "UNSAFE") return { ok: false, clarifyingQuestion: result.clarifyingQuestion };
    return { ok: true };
  },
  question: (ctx) => {
    const goal = resolvedGoal(ctx);
    return goal === "MUSCLE_GAIN"
      ? "Để xây lộ trình phù hợp, bạn muốn tăng lên khoảng bao nhiêu kg?"
      : "Để xây lộ trình phù hợp, bạn muốn giảm xuống khoảng bao nhiêu kg?";
  },
  format: (v) => `${v} kg`,
};

export const createRoadmapSlots: SlotDefinition<any>[] = [goalSlot, ageSlot, heightSlot, currentWeightSlot, genderSlot, targetWeightSlot];

// Codex Evaluation #1 §12/§19: một tin nhắn khởi tạo đầy đủ ("Tôi muốn giảm mỡ, 25 tuổi, cao 175cm, 80kg, mục tiêu 72kg.") từng bị bỏ qua hoàn toàn; startWorkflow() chỉ hỏi EnterpriseContext. Chỉ khớp mẫu xác định-trước, có giới hạn: không bao giờ LLM. Tuổi/chiều cao dùng pattern neo theo dấu hiệu cụ thể ("N tuổi", "cao Ncm") thay vì "số đầu tiên trong khoảng"
// để tránh đọc số của trường này thành của trường kia (ví dụ nhầm "175cm" là tuổi). Giới tính cố ý KHÔNG được trích ở đây: "nam" dương tính giả trong các cụm thường như "ở Việt Nam", và giới tính không nằm trong bộ trích tối thiểu bắt buộc của workflow này.
function extractAgeFromMessage(s: string): number | undefined {
  const m = s.match(/(\d{1,3})\s*tuoi/);
  if (!m) return undefined;
  const v = Number(m[1]);
  return v >= 13 && v <= 100 ? v : undefined;
}
function extractHeightFromMessage(s: string): number | undefined {
  const meters = s.match(/(\d)\s*m\s*(\d{2})/); // "1m75"
  if (meters) {
    const v = Number(meters[1]) * 100 + Number(meters[2]);
    if (v >= 100 && v <= 250) return v;
  }
  const m = s.match(/cao\s*(\d{2,3})\s*cm?/) ?? s.match(/(\d{2,3})\s*cm\b/);
  if (!m) return undefined;
  const v = Number(m[1]);
  return v >= 100 && v <= 250 ? v : undefined;
}
// Phân biệt "hiện 80kg và muốn xuống 72kg" / "80kg, mục tiêu 72kg": cân nặng hiện tại và mục tiêu có CÙNG dạng (một số kg trần), nên regex thuần không phân biệt được nếu không nhìn từ khoá xung quanh. Chỉ gán một số khi dấu hiệu gắn nhãn nó rõ ràng, HOẶC (khi có đúng hai số dạng cân nặng và chỉ một cái mang dấu hiệu) bằng loại trừ cho cái còn lại. Không bao giờ đoán khi không có dấu hiệu nào:
// "80, 72" không nhãn vẫn hoàn toàn chưa resolve, khớp đúng quy tắc "đầu vào mơ hồ không bao giờ được đoán" (docs/conversational-ai-coach-workflow-design.md §Ambiguous value).
// Cố ý chỉ dùng cụm cụ thể: `\bmuon\b`/`\btarget\b` trần cũng khớp một "muốn" SỚM HƠN, không liên quan trong cùng tin nhắn (ví dụ "tôi MUỐN tạo lộ trình... MỤC TIÊU 72kg": "muốn" đầu là về chính yêu cầu, không phải con số), từng là dương tính giả thật bắt được lúc xây (nó gán nhầm "25" của "25 tuổi" làm cân nặng mục tiêu vì "muốn" xuất hiện ~15 ký tự trước trong cùng câu).
// "nang 80kg" / "can nang 80kg" là cách tự nhiên nhất để nêu cân nặng hiện tại ("nặng 80kg", "cân nặng 80kg").
const CURRENT_WEIGHT_CUE_RE = /(hien tai|hien nay|\bhien\b|\bdang\b|can nang hien tai|\bnang\b|\bcan nang\b)/;
const TARGET_WEIGHT_CUE_RE = /(muc tieu|muon xuong|muon len|muon giam|muon tang|xuong con|len den)/;
// How far back a cue may sit from its number. "mục tiêu của tôi là 70kg" puts ~20 characters between the two.
const WEIGHT_CUE_WINDOW = 26;
function extractWeightPairFromMessage(s: string): { currentWeightKg?: number; targetWeightKg?: number } {
  const weightMatches = [...s.matchAll(/(\d{2,3}(?:[.,]\d)?)(kg|ky|can)?\b/g)]
    .map((m) => ({ value: Number(m[1].replace(",", ".")), index: m.index ?? 0, matchedLength: m[0].length }))
    .filter((m) => Number.isFinite(m.value) && m.value >= 25 && m.value <= 300)
    // Loại các số rõ ràng là tuổi/chiều cao, không phải cân nặng, dù chúng nằm trong khoảng hợp lý về số của cân nặng (ví dụ "25 tuổi", "175cm"): nếu không chúng làm nhiễu heuristic "đúng 2 số cân nặng -> gán cái còn lại bằng loại trừ" bên dưới.
    .filter((m) => !/^\s*(tuoi|cm)\b/.test(s.slice(m.index + m.matchedLength, m.index + m.matchedLength + 6)))
    // "73" của "1m73" là mảnh chiều cao, không bao giờ là cân nặng.
    .filter((m) => !/\dm\s*$/.test(s.slice(Math.max(0, m.index - 3), m.index)));
  if (weightMatches.length === 0) return {};

  // Một dấu hiệu chỉ được tính khi giữa nó và con số chỉ có từ đệm: nó không được vượt qua một số khác ("muc tieu 70kg ... nang 80kg" không được trao cho 80 dấu hiệu "muc tieu").
  function cueBefore(index: number, re: RegExp): boolean {
    const before = s.slice(Math.max(0, index - WEIGHT_CUE_WINDOW), index);
    const lastNumber = before.search(/\d(?!.*\d)/);
    const window = lastNumber >= 0 ? before.slice(lastNumber + 1) : before;
    return re.test(window);
  }

  let current: number | undefined;
  let target: number | undefined;
  const cued = new Set<number>();
  for (const m of weightMatches) {
    if (cueBefore(m.index, TARGET_WEIGHT_CUE_RE)) { target = target ?? m.value; cued.add(m.index); }
    else if (cueBefore(m.index, CURRENT_WEIGHT_CUE_RE)) { current = current ?? m.value; cued.add(m.index); }
  }
  if (weightMatches.length === 2) {
    const uncued = weightMatches.filter((m) => !cued.has(m.index));
    if (target !== undefined && current === undefined && uncued.length === 1) current = uncued[0].value;
    else if (current !== undefined && target === undefined && uncued.length === 1) target = uncued[0].value;
  }
  return { currentWeightKg: current, targetWeightKg: target };
}

// Only explicit self-descriptions count ("nam giới", "giới tính nam", "tôi là nam/nữ"). A bare "nam"/"nu" is never
// enough: normalized text folds "năm" (year) into "nam".
function extractGenderFromMessage(s: string): "MALE" | "FEMALE" | undefined {
  if (/\bnam gioi\b|gioi tinh\s*(la\s*|:\s*)?nam\b|\b(toi|minh|em|anh) la (mot )?(nguoi )?nam\b|\bla dan ong\b/.test(s)) return "MALE";
  if (/\bnu gioi\b|gioi tinh\s*(la\s*|:\s*)?nu\b|\b(toi|minh|em|chi) la (mot )?(nguoi )?nu\b|\bla phu nu\b/.test(s)) return "FEMALE";
  return undefined;
}

export function extractRoadmapSlotsFromMessage(message: string): Record<string, unknown> {
  const s = normalizeAgentText(message);
  const known: Record<string, unknown> = {};
  const goalResult = parseGoal(message);
  if (goalResult.ok) known.goal = goalResult.value;
  const age = extractAgeFromMessage(s);
  if (age !== undefined) known.age = age;
  const height = extractHeightFromMessage(s);
  if (height !== undefined) known.heightCm = height;
  const gender = extractGenderFromMessage(s);
  if (gender) known.gender = gender;
  const { currentWeightKg, targetWeightKg } = extractWeightPairFromMessage(s);
  if (currentWeightKg !== undefined) known.currentWeightKg = currentWeightKg;
  if (targetWeightKg !== undefined) known.targetWeight = targetWeightKg;
  return known;
}

export const createRoadmapWorkflow: WorkflowDefinition = {
  type: "CREATE_ROADMAP",
  gatesIntentKind: "CREATE_PLAN_BUNDLE",
  slots: createRoadmapSlots,
  extractFromMessage: (message) => extractRoadmapSlotsFromMessage(message),
};
