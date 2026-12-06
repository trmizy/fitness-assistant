import { enumLabel } from "../llm/enum_labels";

/**
 * Name of an AI-generated meal plan, as the user sees it (chat preview, Dinh dưỡng page, plan list). Used to be built as
 * `Ke hoach dinh duong - ${goal}` — unaccented Vietnamese plus the raw goal enum ("Ke hoach dinh duong - WEIGHT_LOSS",
 * REAL HTTP 2026-12-06). The goal is shown with the same readable label the prompts use (enum_labels.ts).
 */
export function nutritionPlanName(goal: string | null | undefined): string {
  const label = enumLabel(goal ?? undefined, "vi");
  return label ? `Kế hoạch dinh dưỡng - ${label}` : "Kế hoạch dinh dưỡng";
}
