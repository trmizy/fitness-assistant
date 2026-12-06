import type { SlotDefinition, WorkflowContext, WorkflowDefinition } from "../types";
import { parseSessionsPerWeek, parseMinutes } from "../slot-values";
import { normalizeAgentText } from "../../services/fitness-agent-intent";
import { classifySpeechAct } from "../../llm/speech_act";

/**
 * CREATE_WORKOUT_PLAN: workflow riêng "tạo lịch tập cho tôi", khác cả hai:
 *   - FIND_TRAINING_PROGRAM (tìm một WorkoutProgramTemplate đủ điều kiện có sẵn bằng xếp hạng xác định v2, không sinh gì, không bị workflow này đụng tới);
 *   - SAVE_GENERATED_PLAN (lưu bất kỳ câu trả lời xác định recommendation_engine.ts nào của lượt chat TRƯỚC thông qua tra ngược Conversation.routeIntent: mong manh/ngầm, và không có bản xem trước có cấu trúc hay vòng sửa riêng).
 *
 * Workflow này sinh một bản nháp MỚI theo yêu cầu (dùng lại đúng cơ chế xác định recommendation_engine.ts + searchExerciseByName mà SAVE_GENERATED_PLAN đã tin: xem docs/standalone-workout-workflow-audit.md), hiện nó thành WORKOUT_PLAN_PREVIEW có cấu trúc thật, và hỗ trợ một vòng sửa thật TRƯỚC khi có bất kỳ FitnessAgentAction/xác nhận nào. Xem
 * fitness-agent.service.ts::proposeWorkoutPlan/tryReviseWorkoutPlanDraft cho logic sinh/sửa: file này chỉ khai báo cái cần có để tới đó.
 *
 * Các slot cố ý tối thiểu: goal/experienceLevel/availableEquipment/injuries/safetyScreeningStatus đều đến thẳng từ EnterpriseContext (qua profileExtractor, đúng như SAVE_GENERATED_PLAN đã làm): "dùng ngữ cảnh có thẩm quyền ở bất cứ đâu đã biết", không thu lại thành slot. Chỉ `daysPerWeek` và `sessionMinutes` được hỏi, và chỉ khi thật sự chưa biết.
 */

function profileArray(ctx: WorkflowContext, key: string): number[] | undefined {
  const v = (ctx.enterpriseContext.profile as Record<string, unknown>)[key];
  return Array.isArray(v) && v.length > 0 ? (v as number[]) : undefined;
}
function profileNumber(ctx: WorkflowContext, key: string): number | undefined {
  const v = (ctx.enterpriseContext.profile as Record<string, unknown>)[key];
  return typeof v === "number" ? v : undefined;
}

const daysPerWeekSlot: SlotDefinition<number> = {
  key: "daysPerWeek", label: "số buổi tập mỗi tuần", source: "USER_PROFILE", persistence: "WORKFLOW_ONLY", required: true,
  // Trường EnterpriseContext thật là `days` (mảng các chỉ số thứ cụ thể, theo contextSchema của fitness-agent-tools.ts): ĐỘ DÀI của nó là SỐ ngày mà bộ sinh xác định thật sự dùng (buildWorkoutPlanTemplate của recommendation_engine.ts đọc `profile.training.trainingDaysPerWeek`, một con số, không phải các ngày cụ thể). Không bao giờ hỏi lại khi người dùng đã có sở thích ngày tập thật trong hồ sơ.
  readFromContext: (ctx) => profileArray(ctx, "days")?.length,
  parse: parseSessionsPerWeek,
  question: () => "Bạn muốn tập mấy buổi mỗi tuần?",
  format: (v) => `${v} buổi/tuần`,
};
const sessionMinutesSlot: SlotDefinition<number> = {
  key: "sessionMinutes", label: "thời lượng mỗi buổi", source: "USER_PROFILE", persistence: "WORKFLOW_ONLY", required: true,
  readFromContext: (ctx) => profileNumber(ctx, "sessionMinutes"),
  parse: parseMinutes,
  question: () => "Mỗi buổi bạn có khoảng bao nhiêu phút?",
  format: (v) => `${v} phút`,
};

export const createWorkoutPlanSlots: SlotDefinition<any>[] = [daysPerWeekSlot, sessionMinutesSlot];

export const createWorkoutPlanWorkflow: WorkflowDefinition = {
  type: "CREATE_WORKOUT_PLAN",
  gatesIntentKind: "CREATE_WORKOUT_PLAN",
  slots: createWorkoutPlanSlots,
  // What the OPENING message already says must not be asked again ("Tạo lịch tập 3 buổi mỗi tuần, mỗi buổi 45 phút"). Deliberately strict
  // (a unit word must sit next to the number) so an unrelated number elsewhere (age, weight, "8 bài cho thứ 7") is never read as a slot.
  extractFromMessage: (message: string) => {
    const out: Record<string, unknown> = {};
    const s = normalizeAgentText(message);
    // V1 RC1 (H-05/H-06): also "lịch (tập) 4 buổi", "lịch 3 ngày", "tập bốn buổi", "(đổi lịch) lên 4 buổi" — the unit word must
    // still sit next to the number and be tied to the schedule ("lịch"/"tập"/"…/tuần"), so "4 hiệp", "45 phút", "16 tuổi",
    // "nghỉ 2 ngày", "8 bài" never count. A HYPOTHETICAL sentence ("Nếu tập 6 buổi thì có ổn không?") is not the user's choice;
    // a polite condition ("nếu được thì 4 buổi") is.
    const asserted = message
      .split(/(?<=[.!?\n])\s+/u)
      .filter((sent) => classifySpeechAct(sent.replace(/(?<!\p{L})(?:nếu|neu)\s+(?:được|duoc|có thể|co the|tiện|tien)(?!\p{L})\s*,?\s*(?:thì|thi)?/giu, " ")) !== "HYPOTHETICAL")
      .map((sent) => normalizeAgentText(sent))
      .join(" ");
    const N = String.raw`(\d|mot|hai|ba|bon|nam|sau|bay)`;
    const WORD: Record<string, number> = { mot: 1, hai: 2, ba: 3, bon: 4, nam: 5, sau: 6, bay: 7 };
    const days = new RegExp(String.raw`\b${N}\s*(?:buoi|ngay)\s*(?:\/|moi|mot|trong|1)?\s*tuan\b`).exec(asserted)
      ?? new RegExp(String.raw`\blich(?:\s+tap)?\s+${N}\s*(?:buoi|ngay)\b`).exec(asserted)
      ?? new RegExp(String.raw`\btap\s+${N}\s*buoi\b`).exec(asserted)
      ?? new RegExp(String.raw`\blich\b.{0,40}?\b${N}\s*buoi\b(?!\s*nghi)`).exec(asserted);
    if (days) {
      const n = /\d/.test(days[1]) ? days[1] : String(WORD[days[1]]);
      const r = parseSessionsPerWeek(n); if (r.ok) out.daysPerWeek = r.value;
    }
    const mins = s.match(/(?<![\d.,])(\d{2,3})\s*(?:phut|min|p)\b|(?<![\d.,])(\d{1,2}(?:[.,]\d{1,2})?)\s*(?:gio|tieng)\b/);
    if (mins) { const r = parseMinutes(mins[0]); if (r.ok) out.sessionMinutes = r.value; }
    return out;
  },
};
