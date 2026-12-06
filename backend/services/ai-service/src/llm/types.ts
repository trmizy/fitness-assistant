export type IntentType =
  | "knowledge"
  | "workout_plan"
  | "meal_plan"
  | "personalized_plan"
  | "ambiguous";

export type RoutedIntentType =
  | "general_fitness_knowledge"
  | "workout_plan_request"
  | "specific_exercise_request"
  | "muscle_group_routine_request"
  | "meal_plan_request"
  | "combined_plan_request"
  | "body_recomposition_request"
  | "unsafe_weight_loss_request"
  | "profile_completion_request"
  | "frequency_change_request"
  | "schedule_specific_day_request"
  // Tư vấn dinh dưỡng tập trung cho TRƯỚC/SAU buổi tập ("trước/sau tập nên ăn
  // gì?") - tách riêng khỏi meal_plan_request để câu trả lời vẫn là một đáp án trực tiếp,
  // ngắn cho câu hỏi về thời điểm, thay vì một thực đơn cả ngày/7 ngày. Lỗi thật tìm ra qua test persona E2E
  // (24-ai-nutrition-persona-b-c.spec.ts, Persona B): mọi câu kiểu "ăn gì" từng rơi vào pattern bắt-hết của meal_plan_request,
  // vốn luôn render cả template thực đơn bất kể thực sự hỏi gì.
  | "nutrient_timing_request";

export type RouteCategory =
  | "exercise_request"
  | "workout_session_request"
  | "training_schedule_request"
  | "nutrition_macro_request"
  | "meal_plan_request"
  | "combined_plan_request";

export type ResponseLanguage = "vi" | "en";

export interface InBodySegmental {
  rightArm?: number;
  leftArm?: number;
  trunk?: number;
  rightLeg?: number;
  leftLeg?: number;
}

export interface InBodyMetrics {
  weightKg?: number;
  bodyFatPct?: number;
  bodyFatKg?: number;
  skeletalMuscleKg?: number;
  bmr?: number;
  bmi?: number;
  measuredAt?: string;
  segmentalMuscle?: InBodySegmental;
  segmentalFat?: InBodySegmental;
}

export interface TrainingConstraints {
  trainingDaysPerWeek?: number;
  availableEquipment: string[];
  injuries: string[];
  preferredTrainingDays: number[];
}

export interface UserProfile {
  userId?: string;
  /** NutritionGoal ĐANG HOẠT ĐỘNG của người dùng (fitness-service) - mục tiêu calo/macro CÓ THẨM QUYỀN duy nhất. Khi có, câu trả lời chat
   *  phải nêu CHÍNH các số này thay vì tự suy ra mục tiêu thứ hai từ profile (nutrition_calculator.ts). */
  nutritionGoal?: { calories: number; protein: number; carbs: number; fat: number };
  age?: number;
  gender?: "MALE" | "FEMALE" | "OTHER";
  heightCm?: number;
  currentWeightKg?: number;
  targetWeightKg?: number;
  // Cân nặng "điểm xuất phát hành trình" bất biến - xem UserProfile.startingWeight
  // (user-service). Không bao giờ bằng currentWeightKg sau lần đo đầu tiên;
  // không có ở các tài khoản có trước trường này.
  startingWeightKg?: number;
  goal?:
    | "WEIGHT_LOSS"
    | "MUSCLE_GAIN"
    | "MAINTENANCE"
    | "ATHLETIC_PERFORMANCE"
    | "RECOMPOSITION";
  activityLevel?:
    | "SEDENTARY"
    | "LIGHTLY_ACTIVE"
    | "MODERATELY_ACTIVE"
    | "VERY_ACTIVE"
    | "EXTREMELY_ACTIVE";
  experienceLevel?: "BEGINNER" | "INTERMEDIATE" | "ADVANCED";
  foodPreference?: string;
  /** Vietnamese regional food preference from user-service profile.region. */
  region?: "BAC" | "TRUNG" | "NAM" | string;
  training: TrainingConstraints;
  inBody?: InBodyMetrics;
  // Thiết kế lại Onboarding/Safety - docs/ONBOARDING_PT_INTAKE_SAFETY_REDESIGN.md §3.6.
  // FOLLOW_UP_SUGGESTED nghĩa là người dùng đã đánh dấu ít nhất một mối lo an toàn trước khi tập
  // (bệnh tim, đau ngực, chóng mặt/ngất, xương khớp, thuốc bác sĩ kê) - không bao giờ chặn cứng, nhưng câu trả lời phải khuyên gặp bác sĩ
  // trước khi tăng cường độ tập. UNKNOWN (mặc định) nghĩa là chưa từng được sàng lọc -
  // tài khoản có từ trước, hoặc người dùng bỏ qua bước này - và KHÔNG được coi là
  // "đã được xác nhận".
  safetyScreeningStatus?: "UNKNOWN" | "CLEARED" | "FOLLOW_UP_SUGGESTED";
  safetyScreeningFlags?: string[];
}

export interface InputIntent {
  normalizedQuestion: string;
  intent: IntentType;
  routeIntent?: RoutedIntentType;
  routeCategory?: RouteCategory;
  detailMode?: boolean;
  goalHint?: "fat_loss" | "muscle_gain" | "maintenance" | "recomposition";
  muscleGroupHint?:
    | "biceps"
    | "triceps"
    | "chest"
    | "back"
    | "legs"
    | "shoulders"
    | "core"
    | "forearms";
  mealPreferenceHint?: string;
  parsedTrainingDays?: number;
  minimumExercisesPerDay?: number;
  parsedMealsPerDay?: number;
  /** Targets the user named explicitly for THIS request ("khoảng 3200 kcal, protein 180g"). Applied only inside safe bounds. */
  statedCalories?: number;
  statedProteinGrams?: number;
  /** The question itself names a goal ("cắt mỡ", "bulking"), as opposed to the goal merely falling back to the profile. */
  goalStatedInQuestion?: boolean;
  requestsCardio?: boolean;
  mentionsInjury?: boolean;
  needsPersonalization: boolean;
  missingFields: string[];
}

export interface IntentRoute {
  normalizedQuestion: string;
  intent: RoutedIntentType;
  goalHint?: "fat_loss" | "muscle_gain" | "maintenance" | "recomposition";
  muscleGroupHint?:
    | "biceps"
    | "triceps"
    | "chest"
    | "back"
    | "legs"
    | "shoulders"
    | "core"
    | "forearms";
  parsedTrainingDays?: number;
  missingFields: string[];
  /** Speech act of the whole message (speech_act.ts) — optional so existing constructors stay valid. */
  speechAct?: "QUESTION" | "HYPOTHETICAL" | "COMMAND" | "STATEMENT";
  /**
   * Set when the keyword rules picked a plan/template intent but the message does not ask for a plan (an advice question,
   * a hypothetical, venting): the router ABSTAINS from the template and the turn goes to the model as a knowledge answer.
   */
  abstainedFrom?: RoutedIntentType;
}

export interface LanguageDecision {
  responseLanguage: ResponseLanguage;
  locked: boolean;
  lockReason?: "explicit_user_request" | "user_last_message";
}

export interface RetrievalDocument {
  id: string;
  pageContent: string;
  score: number;
  source: string;
  category: string;
  metadata: {
    goal?: string;
    level?: string;
    equipment?: string;
    source_file: string;
    chunk_id: string;
    body_part?: string;
    type_of_activity?: string;
    // Evidence-collection fields (fitness_evidence)
    title?: string;
    source_url?: string | null;
    source_type?: string;
    evidence_level?: string;
    tags?: unknown[];
    created_from?: string;
    extraction_method?: string;
    [key: string]: unknown;
  };
}

export interface RetrievalResult {
  documents: RetrievalDocument[];
  isEmpty: boolean;
  reason?: string;
}

export interface ValidationResult {
  valid: boolean;
  warnings: string[];
}

export interface NutritionTargets {
  maintenanceCalories?: number;
  targetCalories?: number;
  proteinGrams?: number;
  fatGrams?: number;
  carbsGrams?: number;
  deficitOrSurplusKcal?: number;
  formula: string;
  confidence: "low" | "medium" | "high";
}

export interface WorkoutRecommendation {
  split: string;
  sessionsPerWeek: number;
  focus: string[];
  avoidedPatterns: string[];
  assumptions: string[];
}

export interface ExercisePrescription {
  order: number;
  name: string;
  sets: number;
  reps: string;
  restSeconds: number;
  note?: string;
}

export interface DayPlan {
  day: string;
  goal: string;
  exercises: ExercisePrescription[];
  cardio?: string;
}

export interface WorkoutPlanTemplate {
  isDefaultTemplate: boolean;
  goalSummary: string;
  days: DayPlan[];
  progressionNotes: string[];
}

export interface SpecificRoutineTemplate {
  isDefaultTemplate: boolean;
  sessionGoal: string;
  exercises: ExercisePrescription[];
  techniqueNotes: string[];
  overloadGuide: string[];
}

export interface MealItem {
  mealName: string;
  foods: string[];
}

export interface MealPlanTemplate {
  isDefaultTemplate: boolean;
  /** Numbers come from what the user asked for in THIS message, not from the saved NutritionGoal (which is left untouched). */
  whatIf?: boolean;
  kcal: number;
  proteinGrams: number;
  carbsGrams: number;
  fatGrams: number;
  meals: MealItem[];
  substitutions: string[];
}

export interface UnsafeGuidance {
  blocked: boolean;
  reason: string;
  safeAlternative: string;
  firstWeekSteps: string[];
}

export interface MealRecommendation {
  template: string;
  dailyMeals: number;
  preference?: string;
  assumptions: string[];
}

export interface RecommendationResult {
  objective: string;
  responseIntent?: RoutedIntentType;
  detailMode?: boolean;
  personalizationSummary?: string[];
  nutrition: NutritionTargets;
  workout: WorkoutRecommendation;
  meal: MealRecommendation;
  workoutPlan?: WorkoutPlanTemplate;
  specificRoutine?: SpecificRoutineTemplate;
  mealPlan?: MealPlanTemplate;
  unsafeGuidance?: UnsafeGuidance;
  followUpQuestions?: string[];
  assumptions: string[];
  missingFields: string[];
}

export interface PromptSections {
  systemRole: string;
  userProfile: string;
  retrievedKnowledge: string;
  recommendationResult: string;
  responseRules: string;
}

// ── Evidence-based enrichment types (backward-compatible additions) ──────────

/** Explains why a plan parameter was adjusted based on body metrics. */
export interface AdjustmentReason {
  metric: string; // e.g. "bodyFatPct"
  observed_value: string | number; // e.g. "28.6%"
  interpretation: string; // human-readable explanation
  plan_adjustment: string; // what was changed and why
}

/** A piece of evidence used to inform the plan (from RAG or curated knowledge). */
export interface EvidenceUsed {
  title: string;
  source_url: string;
  category: string;
  source_type: string; // "guideline" | "paper" | "dataset" | "curated_summary"
  source?: string;
  year?: string;
  date?: string;
  citation?: string;
  summary: string; // 1–2 sentence summary of the relevant finding
}

export interface AiChatTiming {
  requestId: string;
  totalMs: number;
  profileContextMs?: number;
  ragTotalMs?: number;
  chatHistoryMs?: number;
  memoriesMs?: number;
  scheduleContextMs?: number;
  nutritionContextMs?: number;
  evidenceMs?: number;
  promptBuildMs?: number;
  llmGenerateMs?: number;
  validationMs?: number;
}

export interface FinalAnswerPayload {
  structuredBlocks?: import("../services/fitness-agent.service").AgentBlock[];
  traceId: string;
  answer: string;
  responseLanguage?: ResponseLanguage;
  usedFallback: boolean;
  /** True when the LLM answer was discarded because the validator detected a
   *  critical nutrition number mismatch and the deterministic answer was used. */
  usedDeterministicFallbackBecauseOfValidation: boolean;
  missingFields: string[];
  retrieval: RetrievalResult;
  recommendation: RecommendationResult;
  finalPrompt: string;
  validationNotes: string[];
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** Tracing fields for observability */
  routeIntent: string;
  warningCount: number;
  explicitLanguageLock: boolean;
  timing?: AiChatTiming;
  fallbackReason?: string;
  // ── Evidence enrichment (new — optional for backward compat) ──────────────
  adjustmentReasons?: AdjustmentReason[];
  evidenceUsed?: EvidenceUsed[];
  safetyNotes?: string[];
  workoutSchedule?: {
    activePlanName?: string;
    planFrequency?: number;
    targetDate?: string;
    targetDayOfWeek?: string;
    scheduledWorkoutFound: boolean;
    source: string;
  };
  nutritionSchedule?: {
    targetDate?: string;
    mealType: string;
    nutritionPlanName?: string;
    plannedMealsFound: boolean;
    source: string;
  };
}

export interface OrchestrationInput {
  question: string;
  userId?: string;
  authorizationHeader?: string;
}
