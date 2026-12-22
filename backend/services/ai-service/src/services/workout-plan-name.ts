import { enumLabel } from "../llm/enum_labels";

/**
 * Tên + mô tả của một plan tập do AI tạo, đúng như người dùng thấy (danh sách plan, lịch tập, roadmap). Trước đây dựng là
 * `${goal} Plan` / `${n}-week ${goal} program, ${d} days/week` — tiếng Anh lẫn nhãn mục tiêu ("Giảm mỡ Plan",
 * "8-week Giảm mỡ program, 3 days/week", QA 2026-12-22). Mục tiêu dùng cùng nhãn tiếng Việt như các prompt (enum_labels.ts),
 * cùng quy ước với nutrition-plan-name.ts.
 */
export function workoutPlanName(goal: string | null | undefined): string {
  const label = enumLabel(goal ?? undefined, "vi");
  return label ? `Kế hoạch tập luyện - ${label}` : "Kế hoạch tập luyện";
}

export function workoutPlanDescription(goal: string | null | undefined, durationWeeks: number, daysPerWeek: number): string {
  const label = enumLabel(goal ?? undefined, "vi");
  return `Chương trình ${label ? `${label} ` : ""}${durationWeeks} tuần, ${daysPerWeek} buổi/tuần`;
}
