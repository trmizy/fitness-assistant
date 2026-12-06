import type { SlotDefinition, WorkflowDefinition } from "../types";
import { createRoadmapSlots } from "./roadmap.workflow";

/**
 * UPDATE_GOAL: workflow nhỏ chỉ-profile dùng khi người dùng đổi mục tiêu (và tuỳ chọn cân nặng mục tiêu) NGOÀI mọi workflow khác: "đổi mục tiêu sang giảm mỡ", hoặc "ok đổi theo đề xuất đó" sau một đề xuất độc lập. Nó dùng lại các định nghĩa slot `goal` và `targetWeight` của chính workflow roadmap (cùng parser, cùng bộ kiểm an toàn theo ngữ cảnh, cùng thẻ xác nhận PROFILE_FACT), nên đổi mục tiêu an toàn và xác nhận được y như trong luồng roadmap.
 * Cân nặng mục tiêu là TUỲ CHỌN ở đây (hỏi nó là việc của luồng roadmap), và hoàn tất workflow này chỉ báo thay đổi đã lưu: nó không bao giờ nối tiếp sang tạo roadmap.
 *
 * `gatesIntentKind` là kind tổng hợp mà parser intent bằng regex không bao giờ tạo ra, nên workflow này CHỈ bắt đầu từ chính sách hội thoại global (không bao giờ từ một câu thường).
 */
export const UPDATE_GOAL_INTENT_KIND = "UPDATE_GOAL";

const goalSlot = createRoadmapSlots.find((s) => s.key === "goal")!;
const targetSlot = createRoadmapSlots.find((s) => s.key === "targetWeight")!;

export const updateGoalSlots: SlotDefinition<any>[] = [
  goalSlot,
  { ...targetSlot, required: false },
];

export const updateGoalWorkflow: WorkflowDefinition = {
  type: "UPDATE_GOAL",
  gatesIntentKind: UPDATE_GOAL_INTENT_KIND,
  slots: updateGoalSlots,
};
