import type { SlotDefinition, WorkflowContext } from "./types";

export type SlotResolution = { key: string; status: "KNOWN" | "MISSING"; value?: unknown };

/**
 * Resolve mọi slot trong định nghĩa workflow với ngữ cảnh thật + những gì đã thu thập tới nay trong workflow này. Một slot đã có trong `ctx.known` (đặt trước đó trong cùng workflow, kể cả cập nhật profile vừa xác nhận) luôn thắng việc đọc lại ngữ cảnh, nên giá trị người dùng đã nói trong hội thoại này không bao giờ bị hỏi hai lần (docs/...§Workflow-local data reuse).
 */
export function resolveSlots(slots: SlotDefinition[], ctx: WorkflowContext): SlotResolution[] {
  return slots.map((slot) => {
    if (slot.key in ctx.known && ctx.known[slot.key] !== undefined) {
      return { key: slot.key, status: "KNOWN", value: ctx.known[slot.key] };
    }
    const fromContext = slot.readFromContext(ctx);
    if (fromContext !== undefined && fromContext !== null) {
      return { key: slot.key, status: "KNOWN", value: fromContext };
    }
    return { key: slot.key, status: "MISSING" };
  });
}

function isRequired(slot: SlotDefinition, ctx: WorkflowContext): boolean {
  return typeof slot.required === "function" ? slot.required(ctx) : slot.required;
}

/**
 * Các slot vừa THIẾU vừa thật sự bắt buộc lúc này (slot phụ thuộc mục tiêu như targetWeight bị loại khi mục tiêu đã resolve không cần nó): đây là thứ DUY NHẤT orchestrator được phép hỏi (docs/...§17: "chỉ hỏi các slot bắt buộc còn THIẾU").
 */
export function missingRequiredSlots(slots: SlotDefinition[], ctx: WorkflowContext): SlotDefinition[] {
  const resolved = new Map(resolveSlots(slots, ctx).map((r) => [r.key, r]));
  return slots.filter((slot) => resolved.get(slot.key)?.status === "MISSING" && isRequired(slot, ctx));
}

/**
 * Mặc định UX (docs/...§18): hỏi nhóm nhỏ nhất hữu ích, không phải form 12 trường. Từng cái một là mặc định an toàn nhất cho diễn giải nhiều lượt đáng tin (§19: câu trả lời KẾ được diễn giải theo đúng một expectedSlot); câu hỏi theo lô nêu tên phần còn lại chỉ dùng khi có nhiều hơn một trường thiếu, để người dùng biết còn gì sắp tới.
 */
export function buildMissingSlotsQuestion(missing: SlotDefinition[], ctx: WorkflowContext): { expectedSlot: string; question: string } {
  const first = missing[0];
  if (missing.length === 1) {
    return { expectedSlot: first.key, question: first.question(ctx) };
  }
  return {
    expectedSlot: first.key,
    question: `Mình còn cần thêm ${missing.length} thông tin: ${missing.map((s) => s.label).join(", ")}. ${first.question(ctx)}`,
  };
}

/**
 * Tóm tắt đã-biết-vs-thiếu cho thẻ WORKFLOW_MISSING_DATA (docs/...§69: "làm lý luận của agent hiển thị mà không lộ chain-of-thought"). Không bao giờ gồm lý luận nội bộ của model, chỉ nhãn/giá trị trường đã resolve.
 */
export function buildKnownMissingSummary(slots: SlotDefinition[], ctx: WorkflowContext): { known: { label: string; value: string }[]; missing: string[] } {
  const resolved = resolveSlots(slots, ctx);
  const byKey = new Map(slots.map((s) => [s.key, s]));
  const known: { label: string; value: string }[] = [];
  const missing: string[] = [];
  for (const r of resolved) {
    const slot = byKey.get(r.key)!;
    if (r.status === "KNOWN") known.push({ label: slot.label, value: slot.format(r.value as never) });
    else if (isRequired(slot, ctx)) missing.push(slot.label);
  }
  return { known, missing };
}
