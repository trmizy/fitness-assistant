/**
 * The AI meal-plan form used to open on a hard-coded "Tăng cơ" whatever the user's goal was. It now opens on the user's own
 * goal (profile / active roadmap phase). Returns one of the <option> values of the form's goal select; unknown or missing
 * goal -> a neutral "Duy trì vóc dáng" (never a muscle-gain / deficit the user did not choose).
 */
const PLAN_GOAL_BY_USER_GOAL: Record<string, string> = {
  WEIGHT_LOSS: "Giảm mỡ",
  MUSCLE_GAIN: "Tăng cơ",
  RECOMPOSITION: "Recomposition",
  MAINTENANCE: "Duy trì vóc dáng",
  ATHLETIC_PERFORMANCE: "Cải thiện sức khỏe",
};

export const NEUTRAL_PLAN_GOAL = "Duy trì vóc dáng";

export function planGoalFromUserGoal(goal: string | null | undefined): string {
  return (goal && PLAN_GOAL_BY_USER_GOAL[goal]) || NEUTRAL_PLAN_GOAL;
}
