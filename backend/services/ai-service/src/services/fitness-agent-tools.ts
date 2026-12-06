import { requestService } from "../clients/service-lambda.client";
import { z } from "zod";
import { canonicalExerciseName, pickExerciseByName } from "./exercise-name-resolution";
import { logger, AgentPreferencesSchema, type AgentPreferences, type PTCandidate, type TrainingProgramCandidate } from "@gym-coach/shared";
import { profileExtractor } from "../llm/profile_extractor";
import { buildCoachContext } from "../coach/coach_context_builder";
import { listLocalEvidenceDocuments } from "../knowledge-pipeline/local-evidence";

export interface AgentIdentity { userId: string; authorizationHeader?: string }
// goalIntent: closes the Image -> GoalContext -> Recommendation loop
// (docs/ai-agent-implementation-report.md's own named gap, closed in the
// 2026-09-14 hardening pass). user-service's agenticFitnessService.context()
// already returns the confirmed GoalIntentSchema-shaped object (primaryGoal,
// muscularity, relativeLeanness, focusMuscles) as-is via HTTP passthrough —
// it simply was never read on this side. Left as a loose record (not the
// strict GoalIntentSchema, which would reject the two extra fields
// user-service actually stores — version/confirmedAt) since this is
// narration-input grounding, not a validated write; only known-safe
// categorical fields are ever extracted from it downstream.
const contextSchema = z.object({ goal: z.string().nullable(), experience: z.string().nullable(),
  days: z.array(z.number()), sessionMinutes: z.number(), budgetVnd: z.number().nullable(),
  reviewRequired: z.boolean(), injuries: z.array(z.string()), equipment: z.array(z.string()),
  goalIntent: z.record(z.unknown()).nullable().optional(),
}).passthrough();
const candidateSchema = z.object({ id: z.string().uuid(), name: z.string(), packages: z.array(z.object({
  id: z.string().uuid(), price: z.number().nonnegative(), sessions: z.number().int().positive(),
}).passthrough()), dataOrigin: z.enum(["REAL", "SYNTHETIC"]), history: z.object({ count: z.number().int().nonnegative() }).passthrough() }).passthrough();
const ptResultSchema = z.object({ candidates: z.array(candidateSchema).max(60), preferences: AgentPreferencesSchema,
  historyAuditId: z.string(), truncated: z.boolean() });
const programSchema = z.object({ id: z.string().uuid(), name: z.string(), goal: z.string(), daysPerWeek: z.number(),
  durationWeeks: z.number(), estimatedMinutes: z.number(), experienceLevel: z.string(), focusMuscles: z.array(z.string()),
  fingerprint: z.string(), dataOrigin: z.enum(["REAL", "SYNTHETIC"]), days: z.array(z.unknown()), });

// Explicit whitelist for updateProfileFields() below — a strict SUBSET of
// user-service's real profileSchema (profile.models.ts), scoped to exactly
// the fields the AI Coach workflow orchestrator is designed to ask about
// and persist. Anything else in the real profileSchema (photoUrl,
// safetyScreeningStatus, hasCompletedOnboarding, unitSystem, ...) is
// deliberately NOT reachable through this path — a workflow slot can only
// ever target a field that's both listed here AND has a real SlotDefinition
// mapping it (see agent-workflow/workflows/*.ts).
// `preferredTrainingDays` is deliberately EXCLUDED here even though it is a
// real, writable UserProfile field: user-service's own profileSchema
// constrains it to 0-6, while every AgentPreferences-based day array
// elsewhere in this agent system (fitness-agent-intent.ts::parseTrainingDays,
// slot-values.ts::parseTrainingDays, AgentPreferencesSchema) uses a
// DIFFERENT 1-7 convention (matching Vietnamese "Thứ N" numbering,
// confirmed against the frontend's own `d === 7 ? "CN" : "T" + (d + 1)`
// rendering). Writing one convention's values into the other's field
// without an independently-verified conversion would risk silently
// corrupting a real user's schedule — training-day preference therefore
// stays WORKFLOW_ONLY (ephemeral AgentPreferences.days) for this pass,
// exactly like it already is for PT/PROGRAM search today.
// age/gender/heightCm/currentWeight ARE included (unlike
// preferredTrainingDays) — each is a single unambiguous scalar with an
// identical name/unit/range on both sides (profile.models.ts's
// profileSchema and agent-workflow/slot-values.ts's parsers), no
// convention mismatch to risk. This is required for correctness, not just
// completeness: CREATE_ROADMAP's proposePlanBundle re-checks these exact
// fields against the REAL profile after a workflow resume (it has no
// override mechanism of its own — fitness-service's generateAiRoadmapDraft
// route only accepts targetWeightKg/targetBodyFatPercent/
// trainingDaysPerWeek as overrides, never age/height/currentWeight/gender,
// see fitness-roadmap.models.ts). If a genuinely-missing one of these were
// left WORKFLOW_ONLY, resuming after collecting it via chat would silently
// re-hit "missing profile info" and ask the user to repeat themselves —
// exactly the bug this whitelist exists to prevent.
export const agentUpdatableProfileFieldsSchema = z.object({
  goal: z.enum(["WEIGHT_LOSS", "MUSCLE_GAIN", "MAINTENANCE", "ATHLETIC_PERFORMANCE"]).optional(),
  targetWeight: z.number().positive().max(400).optional(),
  age: z.number().int().min(13).max(120).optional(),
  gender: z.enum(["MALE", "FEMALE", "OTHER"]).optional(),
  heightCm: z.number().positive().max(300).optional(),
  currentWeight: z.number().positive().max(400).optional(),
  // FIND_TRAINING_PROGRAM's experience slot (GAP-17) — same enum as profile.models.ts.
  experienceLevel: z.enum(["BEGINNER", "INTERMEDIATE", "ADVANCED"]).optional(),
}).strict();
export type AgentUpdatableProfileFields = z.infer<typeof agentUpdatableProfileFieldsSchema>;

/** Marks an error as coming from the profile READ itself (getUserFitnessContext), so callers can tell a profile outage from any other tool failure. */
export const PROFILE_READ_ORIGIN = "profile-read";
function markProfileReadOrigin(err: unknown): never {
  if (err && typeof err === "object") (err as { origin?: string }).origin = PROFILE_READ_ORIGIN;
  throw err;
}

async function domain<T>(identity: AgentIdentity, service: "user" | "fitness", method: "GET" | "POST" | "PUT" | "PATCH", route: string, body: unknown, schema: z.ZodType<T>, timeoutMs = 20000, extraHeaders: Record<string, string> = {}): Promise<T> {
  const started = Date.now();
  try {
    const response = await requestService({ service, path: route, method, body, timeoutMs,
      // x-internal-token (in addition to x-gateway-secret) — some domain
      // routes are guarded by internalAuthMiddleware specifically, which
      // checks this exact header name (not x-gateway-secret's own
      // readGatewayVerifiedUser mechanism). Harmless extra header for every
      // other route here, which never looks at it.
      headers: { ...(identity.authorizationHeader ? { Authorization: identity.authorizationHeader } : {}),
        "x-gateway-secret": process.env.INTERNAL_SERVICE_SECRET ?? "", "x-internal-token": process.env.INTERNAL_SERVICE_SECRET ?? "",
        "x-user-id": identity.userId, "x-user-role": "CUSTOMER", ...extraHeaders } });
    const output = schema.parse(response.data);
    logger.info({ tool: route, latencyMs: Date.now() - started, status: "success" }, "fitness agent tool");
    return output;
  } catch (error: any) {
    // reason included (2026-11-09: a roadmap activation 409 was logged as a bare status, so the cause had to be guessed)
    logger.warn({ tool: route, latencyMs: Date.now() - started, status: error.response?.status ?? 503, reason: String(error.response?.data?.error ?? error.response?.data?.message ?? error.message ?? "").slice(0, 200) }, "fitness agent tool failed");
    throw Object.assign(new Error(error.response?.status < 500 ? error.response.data?.error ?? "Request rejected" : "Domain service unavailable"), { status: error.response?.status ?? 503 });
  }
}

export type CatalogFoodHit = { id: string; name: string; nameEn?: string; calories: number; protein: number; carbs: number; fats: number };
const catalogEnglishName = (f: CatalogFoodHit) => f.nameEn ?? f.name;

/** The food-library row a chat food mention resolves to. Reads the USDA English name (`nameEn`, or `name` from an older
 * fitness that has no translated names) — see searchFood. */
export function pickCatalogFood<T extends CatalogFoodHit>(foods: T[], term: string): T | null {
  if (!foods.length) return null;
  const normalized = term.trim().toLowerCase();
  const exact = foods.find(f => catalogEnglishName(f).trim().toLowerCase() === normalized);
  if (exact) return exact;
  // Confirmed live: shortest-name-wins (the exercise-catalog heuristic)
  // backfires for food — USDA entries like "..., NS as to cooking
  // method, ..." (NS = Not Specified) are the semantically neutral,
  // no-strong-assumption pick for an unspecified real dish, but they're
  // LONGER strings than an unrelated, much more specific variant
  // ("tenders, breaded, uncooked" for a plain "ức gà luộc" query — a
  // raw breaded cutlet is a materially different food from boiled
  // chicken breast). Prefer "NS as to cooking method" when present.
  // A plain ingredient must not resolve to a prepared/composite product: "cà chua" picked "Soup, tomato" (user test on AWS,
  // 2026-11-09) because it is the shortest name. Composite rows are kept only when the user's own words ask for that kind of dish.
  const COMPOSITE = /\b(soup|sauce|juice|drink|beverage|pie|cake|cookie|candy|pudding|dressing|dip|chips|baby food|babyfood|frozen|dinner|sandwich|pizza|casserole|salad|cereal|bar|spread|paste|ketchup|puree|smoothie|shake)\b/i;
  const WANTS_COMPOSITE = /(canh|súp|soup|nước|sốt|xốt|bánh|kẹo|kem|sinh tố|salad|gỏi|pizza|sandwich|ngũ cốc|mứt|tương)/i;
  // A cooking fat is never the food itself: "cá hồi áp chảo" resolved to "Fish oil, salmon" (alias "dầu cá hồi", the shortest
  // English name) = 4510 kcal for 500 g on AWS DEV (2026-12-06). Oils/fats stay only when the user names one.
  const FAT_ONLY = /\b(oil|oils|lard|shortening|margarine|tallow|ghee)\b/i;
  const WANTS_FAT = /(dầu|mỡ|bơ thực vật|oil|lard|ghee)/i;
  const noFat = WANTS_FAT.test(term) ? foods : foods.filter(f => !FAT_ONLY.test(catalogEnglishName(f)));
  const plain = WANTS_COMPOSITE.test(term) ? noFat : noFat.filter(f => !COMPOSITE.test(catalogEnglishName(f)));
  // Only fats matched a food the user did not call a fat: no match (honest "not found") beats a 4510 kcal "salmon".
  if (!noFat.length) return null;
  const pool = plain.length ? plain : noFat;
  const unspecified = pool.find(f => /ns as to cooking method/i.test(catalogEnglishName(f)));
  return unspecified ?? [...pool].sort((a, b) => catalogEnglishName(a).length - catalogEnglishName(b).length)[0];
}

export const fitnessAgentTools = {
  async getUserFitnessContext(identity: AgentIdentity) {
    try {
      const raw = await domain(identity, "user", "GET", "/profile/agent/context", undefined, contextSchema);
      // user-service stores preferredTrainingDays as 0..6 with 0 = Chủ nhật (OnboardingWizardPage weekdayOptions), while every
      // AgentPreferences day array is 1..7 (1 = Thứ 2 .. 7 = Chủ nhật). Only Sunday differs; passing a raw 0 through made
      // AgentPreferencesSchema throw (HTTP 500) on any PT / program / workout request for a user who picked Chủ nhật
      // (found by the full chat verification). Normalise at this single read boundary.
      // user-service names it `experience`; the workflow's PROFILE_FACT slot reads/compares/writes
      // `experienceLevel` (the real profile field), so both names are exposed (merged from feature/payment-gateways).
      const profile = { ...raw, days: [...new Set(raw.days.map((d) => (d === 0 ? 7 : d)))].sort((a, b) => a - b), experienceLevel: raw.experience ?? null };
      const personal = await profileExtractor.extract(identity.userId, identity.authorizationHeader);
      return { profile, coach: buildCoachContext({ userId: identity.userId, ...personal }) };
    } catch (err) {
      return markProfileReadOrigin(err);
    }
  },
  async findPTCandidates(identity: AgentIdentity, preferences: AgentPreferences) {
    const result = await domain(identity, "user", "POST", "/profile/agent/candidates", AgentPreferencesSchema.parse(preferences), ptResultSchema);
    return { ...result, candidates: result.candidates as unknown as PTCandidate[] };
  },
  findTrainingPrograms(identity: AgentIdentity, preferences: AgentPreferences) {
    return domain(identity, "fitness", "POST", "/workouts/agent/candidates", AgentPreferencesSchema.parse(preferences),
      z.object({ programs: z.array(programSchema).max(40), warnings: z.array(z.string()) }))
      .then(result => ({ ...result, programs: result.programs as TrainingProgramCandidate[] }));
  },
  createPTContractDraft(identity: AgentIdentity, payload: unknown) {
    return domain(identity, "user", "POST", "/profile/agent/drafts", payload,
      z.object({ id: z.string().uuid(), snapshot: z.record(z.unknown()), expiresAt: z.string(), status: z.string() }));
  },
  confirmPTContract(identity: AgentIdentity, draftId: string) {
    return domain(identity, "user", "POST", `/profile/agent/drafts/${z.string().uuid().parse(draftId)}/confirm`, { confirmed: true },
      z.object({ contractId: z.string().uuid(), status: z.string(), nextUrl: z.literal("/client/contracts") }));
  },
  applyTrainingPlan(identity: AgentIdentity, payload: unknown) {
    return domain(identity, "fitness", "POST", "/workouts/agent/apply", payload,
      z.object({ createdProgramId: z.string().uuid(), nextUrl: z.literal("/client/training") }));
  },
  confirmGoal(identity: AgentIdentity, payload: unknown) {
    return domain(identity, "user", "POST", "/profile/agent/goal", payload, z.record(z.unknown()));
  },
  // Conversational AI Coach workflow orchestration (2026-09-15) —
  // docs/conversational-ai-coach-workflow-audit.md §5: no agent-specific
  // profile-update endpoint exists in user-service; PUT /profile/me
  // (profileSchema, profile.routes.ts) is the real, already-safe,
  // already-validated write path — it just requires the end user's own
  // JWT, which `identity.authorizationHeader` already carries (the same
  // token-forwarding domain() uses for every other tool here). This wraps
  // that exact endpoint with an EXPLICIT field whitelist (never a generic
  // PATCH — see design doc §5/§29) so a slot-filling workflow can only ever
  // set the specific fields it's designed to ask about, never an arbitrary
  // property name an LLM extractor might produce.
  async updateProfileFields(identity: AgentIdentity, fields: AgentUpdatableProfileFields) {
    const body = agentUpdatableProfileFieldsSchema.parse(fields);
    const result = await domain(identity, "user", "PUT", "/profile/me", body, z.record(z.unknown()));
    // The authoritative profile just changed: drop the AI service's own short-lived profile snapshot so the workflow
    // that resumes RIGHT AFTER this write (and the next chat turn) reads the fresh profile, never the pre-write one.
    // (Found by the full chat verification: the resumed roadmap request answered "missing profile data" for values
    // that had just been saved, because profile_extractor served its 15 s cache.)
    profileExtractor.invalidateCache(identity.userId);
    return result;
  },
  // Agent automation (chat "hãy tạo và gán lộ trình/plan tập/dinh dưỡng vào
  // hệ thống") — all four calls below reuse EXISTING, already-shipped
  // fitness-service endpoints verbatim (the same ones GuidedRoadmapWizard.tsx
  // and the onboarding flow already call) via the same trusted domain()
  // helper every other tool here uses. No new roadmap/nutrition creation
  // logic — this only wires the agent up to what already exists and works.
  getRoadmapDiagnosis(identity: AgentIdentity, input: unknown) {
    return domain(identity, "fitness", "POST", "/fitness-roadmaps/diagnosis", input, z.record(z.unknown()));
  },
  generateRoadmapDraft(identity: AgentIdentity, input: unknown) {
    // Longer timeout: this is a multi-phase LLM generation (with per-phase
    // retries on JSON-parse failure) that routinely takes 20-90s — the
    // default 20s timeout here was firing client-side while the server kept
    // working, making this call intermittently fail with a spurious
    // "Domain service unavailable" (confirmed live: two runs timed out at
    // exactly ~20.0s while a third finished successfully at 19.4s).
    return domain(identity, "fitness", "POST", "/fitness-roadmaps/ai-draft", input, z.record(z.unknown()), 120000);
  },
  acceptRoadmapDraft(identity: AgentIdentity, payload: unknown) {
    return domain(identity, "fitness", "POST", "/fitness-roadmaps/ai-draft/accept", payload,
      z.object({ roadmap: z.object({ id: z.string() }).passthrough() }).passthrough());
  },
  activateRoadmap(identity: AgentIdentity, roadmapId: string) {
    return domain(identity, "fitness", "POST", `/fitness-roadmaps/${z.string().min(1).parse(roadmapId)}/activate`, {},
      z.record(z.unknown()));
  },
  // Roadmap management via chat for an EXISTING roadmap (as opposed to
  // CREATE_PLAN_BUNDLE, which only ever creates+activates a brand new one).
  // All five reuse the exact same real endpoints GuidedRoadmapWizard.tsx /
  // RoadmapJourneyPage.tsx already call — no new roadmap logic here either.
  // Response shape confirmed live: { roadmap, phases, activePhase,
  // activeCycle, pendingRebuild, finalSummary, trainingReadiness,
  // nutritionReadiness } — phases/activePhase/activeCycle are SIBLINGS of
  // roadmap, not nested inside it (roadmap itself only has its own scalar
  // columns). Kept as one object so callers get all of it, not just the
  // roadmap row.
  getCurrentRoadmap(identity: AgentIdentity) {
    return domain(identity, "fitness", "GET", "/fitness-roadmaps/current", undefined,
      z.object({ roadmap: z.record(z.unknown()), phases: z.array(z.record(z.unknown())) }).passthrough());
  },
  getCurrentDraftRoadmap(identity: AgentIdentity) {
    return domain(identity, "fitness", "GET", "/fitness-roadmaps/draft/current", undefined,
      z.object({ roadmap: z.record(z.unknown()), phases: z.array(z.record(z.unknown())) }).passthrough());
  },
  getCurrentRoadmapForecast(identity: AgentIdentity) {
    return domain(identity, "fitness", "GET", "/fitness-roadmaps/current/forecast", undefined, z.record(z.unknown()));
  },
  advanceRoadmapPhase(identity: AgentIdentity, roadmapId: string) {
    return domain(identity, "fitness", "POST", `/fitness-roadmaps/${z.string().min(1).parse(roadmapId)}/advance`, {},
      z.record(z.unknown()));
  },
  previewRoadmapRebuild(identity: AgentIdentity, roadmapId: string) {
    return domain(identity, "fitness", "POST", `/fitness-roadmaps/${z.string().min(1).parse(roadmapId)}/rebuild/preview`, {},
      z.object({ assessmentId: z.string() }).passthrough());
  },
  applyRoadmapRebuild(identity: AgentIdentity, roadmapId: string, assessmentId: string) {
    return domain(identity, "fitness", "POST", `/fitness-roadmaps/${z.string().min(1).parse(roadmapId)}/rebuild/apply`,
      { assessmentId }, z.record(z.unknown()));
  },
  archiveRoadmap(identity: AgentIdentity, roadmapId: string) {
    return domain(identity, "fitness", "POST", `/fitness-roadmaps/${z.string().min(1).parse(roadmapId)}/archive`, {},
      z.record(z.unknown()));
  },
  // "ghi lại tôi vừa ăn X" — grounds the logged calories/macros in the real
  // Food catalog (same public search the Food Library page uses) instead
  // of ever letting an LLM invent a nutrition number for a logged meal.
  // `name` is what users see (Vietnamese once fitness has translated names); `nameEn` is the USDA English name. Every
  // matching rule below reads the English name: on AWS DEV (2026-12-06) matching the translated name sent "phở bò" to
  // no match and "ức gà luộc" to a chicken sandwich. `match=en` keeps fitness to the English-name/alias rows these rules
  // were written for (an older fitness ignores it and returns English names only, which this reads the same way).
  async searchFood(identity: AgentIdentity, name: string): Promise<CatalogFoodHit | null> {
    const search = async (term: string) => domain(identity, "fitness", "GET", `/food/search?q=${encodeURIComponent(term)}&match=en`, undefined,
      z.array(z.object({ id: z.string(), name: z.string(), nameEn: z.string().optional(), calories: z.number(), protein: z.number(), carbs: z.number(), fats: z.number() }).passthrough()));
    const pick = pickCatalogFood;
    const trimmed = name.trim();
    let foods = await search(trimmed);
    if (foods.length) return pick(foods, trimmed);

    // Fallback: strip a trailing Vietnamese cooking-method word ("ức gà
    // luộc" -> "ức gà") — the real catalog is USDA-style (simple
    // ingredients), so a compound "ingredient + preparation" phrase from
    // free-text chat often has no direct alias even when the base
    // ingredient does.
    const stripped = trimmed.replace(/\s+(luộc|chiên|xào|nướng|hấp|rang|áp chảo|kho)$/i, "");
    if (stripped !== trimmed) {
      foods = await search(stripped);
      if (foods.length) return pick(foods, stripped);
    }
    return null;
  },
  createNutritionLog(identity: AgentIdentity, payload: unknown) {
    return domain(identity, "fitness", "POST", "/nutrition", payload, z.record(z.unknown()));
  },
  // Today's scheduled workout session — start/skip/cancel via chat, same
  // real endpoints workoutController already exposes to the client UI.
  getTodaySchedule(identity: AgentIdentity) {
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Ho_Chi_Minh" }).format(new Date());
    return domain(identity, "fitness", "GET", `/workouts/schedules?startDate=${today}&endDate=${today}`, undefined,
      z.array(z.record(z.unknown())));
  },
  startWorkoutSchedule(identity: AgentIdentity, scheduleId: string) {
    return domain(identity, "fitness", "POST", `/workouts/schedules/${z.string().min(1).parse(scheduleId)}/start`, {},
      z.record(z.unknown()));
  },
  skipWorkoutSchedule(identity: AgentIdentity, scheduleId: string) {
    return domain(identity, "fitness", "POST", `/workouts/schedules/${z.string().min(1).parse(scheduleId)}/skip`,
      { notes: "Bỏ qua qua AI Coach" }, z.record(z.unknown()));
  },
  cancelWorkoutSchedule(identity: AgentIdentity, scheduleId: string) {
    return domain(identity, "fitness", "POST", `/workouts/schedules/${z.string().min(1).parse(scheduleId)}/cancel`,
      { reason: "Hủy qua AI Coach" }, z.record(z.unknown()));
  },
  // Same real endpoint user-service calls right after onboarding
  // (nutrition-onboarding-bootstrap.service.ts) — idempotent: returns
  // already_initialized if a goal already exists, insufficient_data if the
  // profile is missing required fields, never a silent duplicate.
  bootstrapNutrition(identity: AgentIdentity) {
    return domain(identity, "fitness", "POST", "/internal/onboarding/bootstrap-nutrition", {},
      z.object({ success: z.boolean(), data: z.record(z.unknown()) }));
  },
  // Same real endpoint plan.controller.ts's savePlanToWorkoutLog calls —
  // takes a COMPLETED WorkoutPlan's weeklySchedule and creates a real
  // WorkoutProgram + WorkoutSchedule from it. Used by SAVE_GENERATED_PLAN
  // so "gán lịch tập này" persists the EXACT plan already shown in chat,
  // not a different one re-matched from the static template catalog.
  importAiPlanToSchedule(identity: AgentIdentity, payload: unknown) {
    return domain(identity, "fitness", "POST", "/workouts/from-ai-plan", payload, z.record(z.unknown()));
  },
  // Same real endpoint plan.controller.ts's saveNutritionPlan calls
  // (nutrition.routes.ts's /nutrition/from-ai-plan, internalAuthMiddleware-
  // guarded — domain()'s own x-internal-token/x-user-id headers already
  // satisfy that, exactly like bootstrapNutrition's "/internal/..." route
  // above) — takes a COMPLETED NutritionPlan's weeklySchedule/macro targets
  // and creates the real NutritionGoal+NutritionProgram from it. Used by
  // CREATE_NUTRITION_PLAN so "lưu thực đơn này" persists the EXACT content
  // already shown in chat.
  // READ-ONLY authoritative nutrition target (fitness-service
  // nutrition-onboarding-bootstrap.service.ts::resolveNutritionTargetForUser):
  // the ACTIVE NutritionGoal if one exists, else the SAME deterministic
  // initial prescription onboarding computes — never a new formula here.
  // PT Copilot (Phase 4): the verified PT's roster-wide adherence. Authorization is fitness-service's: the roster is built from the caller's
  // own ACTIVE contracts (the id comes from the verified identity, never from this request), so a non-PT simply gets an empty roster.
  async getRosterAdherence(identity: AgentIdentity, windowDays: number) {
    const result = await domain(identity, "fitness", "GET", `/coach/clients/adherence?windowDays=${encodeURIComponent(String(windowDays))}`, undefined,
      z.object({ success: z.boolean(), data: z.object({
        window: z.object({ days: z.number() }).passthrough(),
        summary: z.object({ totalClients: z.number(), AT_RISK: z.number(), NEEDS_ATTENTION: z.number(), ON_TRACK: z.number(), NO_DATA: z.number() }).passthrough(),
        clients: z.array(z.object({
          clientUserId: z.string(),
          status: z.enum(["AT_RISK", "NEEDS_ATTENTION", "ON_TRACK", "NO_DATA"]),
          workout: z.object({ scheduled: z.number(), completed: z.number(), adherencePercent: z.number().nullable() }).passthrough(),
          signals: z.array(z.object({ code: z.string(), severity: z.string(), evidence: z.string() }).passthrough()),
          dataGaps: z.array(z.string()),
        }).passthrough()),
      }).passthrough() }).passthrough(), 30000);
    return result.data;
  },
  // PT Copilot step 2: records the PT's approve/dismiss of an AI-DRAFTED proposal. fitness-service RE-VERIFIES the active PT -> client
  // relationship server-side at this moment and writes only an audit row: nothing is sent to the client, no client data changes.
  async recordPtProposalDecision(identity: AgentIdentity, clientUserId: string, input: { decision: "APPROVED" | "DISMISSED"; proposalId: string; proposalTypes: string[]; basedOnCount: number }) {
    return domain(identity, "fitness", "POST", `/coach/clients/${encodeURIComponent(clientUserId)}/ai-proposals/decision`, input,
      z.object({ success: z.boolean(), data: z.object({ recorded: z.boolean() }).passthrough() }).passthrough());
  },
  // Display names of the PT's OWN active clients, read with the PT's own credentials from their contracts (user-service authorizes it).
  // Best effort: a failure only means the reply uses neutral labels instead of names.
  async getActiveClientNames(identity: AgentIdentity): Promise<Map<string, string>> {
    try {
      const contracts = await domain(identity, "user", "GET", "/contracts/pt?status=ACTIVE", undefined,
        z.array(z.object({ clientUserId: z.string(), clientProfile: z.object({ firstName: z.string().nullable().optional(), lastName: z.string().nullable().optional(), email: z.string().nullable().optional() }).passthrough().nullable().optional() }).passthrough()));
      const out = new Map<string, string>();
      for (const c of contracts) {
        // name, else the email the PT already sees on this contract; never a guess
        const name = [c.clientProfile?.firstName, c.clientProfile?.lastName].filter(Boolean).join(" ").trim() || (c.clientProfile?.email ?? "").trim();
        if (name) out.set(c.clientUserId, name);
      }
      return out;
    } catch {
      return new Map();
    }
  },
  getNutritionTargetPreview(identity: AgentIdentity) {
    return domain(identity, "fitness", "GET", "/nutrition/target-preview", undefined, z.discriminatedUnion("status", [
      z.object({ status: z.literal("ACTIVE_GOAL"), goalId: z.string(), calories: z.number(), protein: z.number(), carbs: z.number(), fat: z.number() }),
      z.object({ status: z.literal("COMPUTED"), calories: z.number(), protein: z.number(), carbs: z.number(), fat: z.number(), professionalReviewRequired: z.boolean().optional() }),
      z.object({ status: z.literal("insufficient_data"), missingFields: z.array(z.string()) }),
    ]));
  },
  // Read-only active NutritionGoal <-> active NutritionProgram consistency
  // detector. This lets AI Coach disclose when the meal plan currently in use
  // is stale/mismatched, while still generating new drafts from the
  // authoritative NutritionGoal target above.
  getNutritionActiveState(identity: AgentIdentity) {
    return domain(identity, "fitness", "GET", "/nutrition/active-state", undefined, z.object({
      status: z.enum(["NO_ACTIVE_GOAL", "NO_ACTIVE_PROGRAM", "MATCHED", "STALE_GOAL_CHANGED", "MACRO_MISMATCH", "LOW_CONFIDENCE"]),
      activeGoal: z.object({
        id: z.string(),
        calories: z.number(),
        protein: z.number(),
        carbs: z.number(),
        fat: z.number(),
        goalMode: z.string().optional(),
      }).passthrough().nullable(),
      activeProgram: z.object({
        id: z.string(),
        name: z.string(),
        dailyCaloriesTarget: z.number().nullable(),
        proteinTargetGrams: z.number().nullable(),
        carbTargetGrams: z.number().nullable(),
        fatTargetGrams: z.number().nullable(),
        sourceGoalId: z.string().nullable().optional(),
      }).passthrough().nullable(),
      mismatches: z.array(z.object({
        field: z.enum(["calories", "protein", "carbs", "fat"]),
        planValue: z.number(),
        goalValue: z.number(),
        diff: z.number().optional(),
      }).passthrough()),
      recommendedAction: z.string(),
    }).passthrough());
  },
  saveNutritionPlanFromAiPlan(identity: AgentIdentity, payload: unknown) {
    return domain(identity, "fitness", "POST", "/nutrition/from-ai-plan", payload, z.record(z.unknown()));
  },
  // /workouts/from-ai-plan requires a real exerciseId per exercise (Zod:
  // "Exercise ID is required") — the deterministic recommendation_engine.ts
  // template only has free-text exercise NAMES, so SAVE_GENERATED_PLAN
  // resolves each name against the real catalog via the same public search
  // the exercise-picker UI already uses, before ever calling from-ai-plan.
  // Confirmed live gaps between recommendation_engine.ts's exercise names
  // and the real catalog's own terminology for the same movement — the
  // catalog has no "Overhead Press"/"Back Squat" entries at all, only
  // "Military Press"/"Barbell Squat". Small and evidence-based: add an
  // entry here only after confirming (via a real DB query) the catalog
  // truly has no substring/plural/qualifier-dropped match.
  async listExercises(identity: AgentIdentity, query: { typeOfEquipment?: string; bodyPart?: string; limit?: number }): Promise<{ id: string; exerciseName: string; instructions?: string | null }[]> {
    const qs = new URLSearchParams();
    if (query.typeOfEquipment) qs.set("typeOfEquipment", query.typeOfEquipment);
    if (query.bodyPart) qs.set("bodyPart", query.bodyPart);
    qs.set("limit", String(Math.min(100, query.limit ?? 40)));
    const result = await domain(identity, "fitness", "GET", `/exercises?${qs.toString()}`, undefined,
      z.object({ success: z.boolean(), data: z.object({ exercises: z.array(z.object({ id: z.string(), exerciseName: z.string() }).passthrough()) }).passthrough() }));
    return result.data.exercises as { id: string; exerciseName: string; instructions?: string | null }[];
  },
  async searchExerciseByName(identity: AgentIdentity, name: string): Promise<{ id: string; exerciseName: string } | null> {
    // Resolution order (see services/exercise-name-resolution.ts for why): verified canonical catalog name
    // for known template names, then the user's own text, then plural->singular, then dropping the leading
    // qualifier word, then known terminology differences. Every step only accepts a NAME match — never an
    // exercise whose instructions merely mention the term — and returns the first step that resolves.
    const SYNONYMS: Record<string, string> = {
      "overhead press": "military press",
      "back squat": "barbell squat",
    };
    const search = async (term: string) => {
      const result = await domain(identity, "fitness", "GET",
        `/exercises?search=${encodeURIComponent(term)}&limit=100`, undefined,
        z.object({ success: z.boolean(), data: z.object({ exercises: z.array(z.object({ id: z.string(), exerciseName: z.string() }).passthrough()) }).passthrough() }));
      return result.data.exercises;
    };

    const trimmed = name.trim();
    const words = trimmed.split(/s+/);
    const candidates: string[] = [];
    const canonical = canonicalExerciseName(trimmed);
    if (canonical) candidates.push(canonical);
    candidates.push(trimmed);
    const singularTerm = trimmed.replace(/s/i, "");
    if (singularTerm !== trimmed) candidates.push(singularTerm);
    // Never drops below 2 words — a lone "Squat" or "Press" is too generic.
    if (words.length > 2) candidates.push(words.slice(1).join(" "));
    const synonym = SYNONYMS[trimmed.toLowerCase()];
    if (synonym) candidates.push(synonym);

    for (const term of [...new Set(candidates)]) {
      const hit = pickExerciseByName(await search(term), term);
      if (hit) return { id: hit.id, exerciseName: hit.exerciseName };
    }
    return null;
  },
  // Real Bug D follow-up (2026-10-23) — the chat "thay bài X bằng bài Y"
  // feature for an ALREADY-SAVED schedule. Wraps the EXISTING, already-
  // validated PATCH /workouts/program-exercises/:id endpoint
  // (workout.service.ts::updateProgramExercise) — the same one the
  // standard workout-editing UI uses — so this never becomes a second
  // persistence path; validateExerciseIds on the fitness-service side
  // still rejects an unowned/unpublished exerciseId.
  // Raw (unmapped) active program incl. each WorkoutProgramExercise id. Goes through domain()/requestService
  // (Lambda invoke on AWS) — workout_schedule_context.ts's own axios call to http://fitness-service:3002 has no
  // host on Lambda (ENOTFOUND), so it cannot be reused here.
  async getCurrentProgram(identity: AgentIdentity): Promise<any | null> {
    const raw: any = await domain(identity, "fitness", "GET", "/workouts/programs/current", undefined, z.unknown());
    const data = raw?.data?.data ?? raw?.data ?? raw;
    return data?.program ?? data ?? null;
  },
  async updateProgramExercise(identity: AgentIdentity, programExerciseId: string, exerciseId: string) {
    return domain(identity, "fitness", "PATCH", `/workouts/program-exercises/${encodeURIComponent(programExerciseId)}`,
      { exerciseId }, z.record(z.unknown()));
  },
  // CREATE_WORKOUT_PLAN revision ("Đổi squat", "Tôi không muốn deadlift",
  // "Tôi không có máy cable" when a specific machine-tied exercise can be
  // identified) — wraps the EXISTING, already-signed-off
  // `exerciseSubstitutionService.rankSubstitutes` the "Đổi bài tập" UI
  // already uses during live workout execution (see
  // gymini-ai-workout-grounding skill — this is the SAME engine, not a
  // second implementation). Real-equipment-aware and deterministic — never
  // an LLM guess. Route is `authMiddleware`-guarded (real end-user JWT),
  // which `domain()` already forwards via `identity.authorizationHeader`
  // for every other tool here, so no new auth wiring is needed.
  async getExerciseSubstitute(identity: AgentIdentity, exerciseId: string, excludeExerciseIds: string[] = []): Promise<{ id: string; exerciseName: string } | null> {
    const query = new URLSearchParams();
    // exercise.controller.ts::getSubstitute only reads `req.query.exclude`
    // (singular) — the plural `excludeExerciseIds` param name this used to
    // send was silently ignored server-side, so an exclusion list never
    // actually excluded anything.
    if (excludeExerciseIds.length) query.set("exclude", excludeExerciseIds.join(","));
    query.set("limit", "1");
    try {
      const result = await domain(identity, "fitness", "GET",
        `/exercises/${encodeURIComponent(exerciseId)}/substitute?${query.toString()}`, undefined,
        z.object({ success: z.boolean().optional(), substitutes: z.array(z.object({ id: z.string(), exerciseName: z.string() }).passthrough()).optional(),
          substitute: z.object({ id: z.string(), exerciseName: z.string() }).passthrough().optional() }).passthrough());
      const first = result.substitutes?.[0] ?? result.substitute;
      return first ? { id: first.id, exerciseName: first.exerciseName } : null;
    } catch {
      // 404 ("no suitable substitute") is a real, expected outcome here,
      // not a system failure — the caller must treat null as "couldn't
      // swap this one", never fabricate a replacement.
      return null;
    }
  },
  // CREATE_WORKOUT_PLAN draft-time equipment gate — wraps the EXISTING
  // `planEquipmentValidatorService.validate` fitness-service already runs
  // at CONFIRM time (`validateAiPlanExerciseEquipment`), via the SAME
  // internal endpoint Pipeline B's worker already calls
  // (`/internal/exercises/validate-plan-equipment`). Not a second
  // implementation — just an earlier call to the one that already exists,
  // so a user can see an equipment-compatible draft before confirming,
  // instead of only finding out at confirm time.
  // Canonical muscle data (fitness-service Exercise catalog) for the exercises of a draft — the only source the agent uses to
  // decide which exercises load a body part. Ids the catalog does not return are absent: callers treat that as "unknown".
  async getExerciseMuscleProfiles(identity: AgentIdentity, exerciseIds: string[]): Promise<Array<{ id: string; name?: string; bodyPart?: string | null; muscleGroups?: string[] | null }>> {
    const unique = [...new Set(exerciseIds.filter((x) => typeof x === "string" && x.length > 0))];
    if (unique.length === 0) return [];
    const out: Array<{ id: string; name?: string; bodyPart?: string | null; muscleGroups?: string[] | null }> = [];
    for (let i = 0; i < unique.length; i += 200) {
      const result = await domain(identity, "fitness", "POST", "/internal/exercises/muscle-profiles", { exerciseIds: unique.slice(i, i + 200) },
        z.object({ success: z.boolean(), data: z.object({
          exercises: z.array(z.object({ id: z.string(), name: z.string().optional(), bodyPart: z.string().nullable().optional(), muscleGroups: z.array(z.string()).nullable().optional() }).passthrough()),
        }).passthrough() }).passthrough());
      out.push(...result.data.exercises);
    }
    return out;
  },
  async validatePlanEquipment(identity: AgentIdentity, weeklySchedule: Array<{ day: string; exercises: Array<{ exerciseId: string; name?: string }> }>): Promise<{
    valid: boolean;
    violations: Array<{ exerciseId: string; exerciseName?: string; day?: string; dayIndex?: number; required?: string[]; alternatives?: string[]; available?: string[] }>;
    skippedNoUserEquipment: boolean;
  }> {
    const result = await domain(identity, "fitness", "POST", "/internal/exercises/validate-plan-equipment", { weeklySchedule },
      z.object({ success: z.boolean(), data: z.object({
        valid: z.boolean(),
        violations: z.array(z.object({ exerciseId: z.string(), exerciseName: z.string().optional(), day: z.string().optional(), dayIndex: z.number().optional(), required: z.array(z.string()).optional(), alternatives: z.array(z.string()).optional(), available: z.array(z.string()).optional() }).passthrough()),
        skippedNoUserEquipment: z.boolean(),
      }).passthrough() }).passthrough());
    return result.data;
  },
  substituteMealItem(identity: AgentIdentity, payload: {
    currentFoodMention: string; desiredFoodMention?: string | null; mode?: "REPLACE" | "CHEAPER" | "HIGHER_PROTEIN" | "VEGETARIAN";
    mealHint?: string | null; resolvedMealId?: string | null;
  }) {
    return domain(identity, "fitness", "POST", "/nutrition/agent/substitute-meal-item", payload, z.object({
      status: z.enum(["APPLIED", "AMBIGUOUS_MEAL", "AMBIGUOUS_ITEM", "NOT_FOUND", "LOCKED", "NO_ACTIVE_PROGRAM", "NO_CANDIDATE", "INVALID_INPUT"]),
      message: z.string(),
    }).passthrough());
  },
  // Adaptive Cycle Evaluation via chat (docs/agentic-fitness/01_NUTRITION_
  // AGENT_TOOLS_PLAN.md, phase C) — reuses the EXISTING general training-
  // cycle routes verbatim (no bespoke /agent/* route needed: they already
  // return exactly this shape and authMiddleware already accepts the
  // gateway-verified identity domain() sends), unlike the PT/program/
  // substitute tools above, which each needed real new resolution logic.
  async getActiveCycle(identity: AgentIdentity) {
    return domain(identity, "fitness", "GET", "/training-cycles/active", undefined,
      z.object({ cycle: z.object({ id: z.string().uuid() }).passthrough(), summary: z.unknown() }));
  },
  async evaluateCycle(identity: AgentIdentity, cycleId: string) {
    return domain(identity, "fitness", "POST", `/training-cycles/${z.string().uuid().parse(cycleId)}/evaluate`, {},
      z.object({
        id: z.string().uuid(), cycleId: z.string().uuid(),
        decision: z.string().nullable(), aiSummary: z.string().nullable(), userDecision: z.string(),
        nutritionDecision: z.string().nullable(), nutritionAiHeadline: z.string().nullable(),
        nutritionAiExplanation: z.string().nullable(), nutritionUserDecision: z.string(),
      }).passthrough());
  },
  async getLatestAssessment(identity: AgentIdentity, cycleId: string) {
    return domain(identity, "fitness", "GET", `/training-cycles/${z.string().uuid().parse(cycleId)}/assessments/latest`, undefined,
      z.object({
        id: z.string().uuid(), cycleId: z.string().uuid(),
        decision: z.string().nullable(), userDecision: z.string(),
        nutritionDecision: z.string().nullable(), nutritionUserDecision: z.string(),
      }).passthrough());
  },
  // Training-cycle management via chat — reuses the same real endpoints
  // the client UI already calls, same as roadmap advance/rebuild/archive.
  completeCycle(identity: AgentIdentity, cycleId: string) {
    return domain(identity, "fitness", "POST", `/training-cycles/${z.string().min(1).parse(cycleId)}/complete`, {},
      z.record(z.unknown()));
  },
  cancelCycle(identity: AgentIdentity, cycleId: string) {
    return domain(identity, "fitness", "POST", `/training-cycles/${z.string().min(1).parse(cycleId)}/cancel`, {},
      z.record(z.unknown()));
  },
  // ── Plan Review (chat "gửi plan hiện tại cho PT xem") ──────────────────────────────────────────────────────────────────
  // Every call goes through the ordinary client-facing APIs with the USER's own token: the agent has no extra authority, the
  // PT↔client relationship is re-verified server-side at submit time, and nothing here can approve/decide a review.
  /** The client's current ACTIVE program (identity + version only — the plan content is never read into the chat layer). */
  async getCurrentProgramForReview(identity: AgentIdentity) {
    // Real response shape (workout.controller getCurrentProgram): { success, data: { program | null } }.
    const res = await domain(identity, "fitness", "GET", "/workouts/programs/current", undefined,
      z.object({ data: z.object({
        program: z.object({ id: z.string().min(1), name: z.string().nullable().optional(), version: z.number().int().optional() }).passthrough().nullable(),
      }).passthrough() }).passthrough());
    return res.data.program;
  },
  /** The client's ACTIVE PT contracts (user-service is the authority). Only id + display name are used. */
  async getActivePtContracts(identity: AgentIdentity) {
    const record = z.record(z.unknown());
    const raw = await domain(identity, "user", "GET", "/contracts/client?status=ACTIVE", undefined,
      z.union([z.array(record), z.object({ contracts: z.array(record) })]));
    const list: Array<Record<string, unknown>> = Array.isArray(raw) ? raw : raw.contracts;
    return list
      .filter((c) => typeof c.ptUserId === "string" && c.ptUserId.length > 0 && (c.status === undefined || c.status === "ACTIVE"))
      .map((c) => {
        const profile = (c.ptProfile ?? {}) as { firstName?: string | null; lastName?: string | null };
        return {
          ptUserId: c.ptUserId as string,
          name: `${profile.firstName ?? ""} ${profile.lastName ?? ""}`.trim() || null,
        };
      });
  },
  /** Submits the current program for PT review. `idempotencyKey` is derived from the confirmed action, so a retry/double click replays. */
  submitPlanReview(identity: AgentIdentity, input: { ptUserId: string; programId: string; expectedVersion?: number; idempotencyKey: string }) {
    const { idempotencyKey, ...body } = input;
    return domain(identity, "fitness", "POST", "/plan-reviews", body,
      z.object({ request: z.object({ id: z.string().min(1), status: z.string() }).passthrough(), replayed: z.boolean().optional() }).passthrough(),
      20000, { "Idempotency-Key": idempotencyKey });
  },
  reviewRecommendation(identity: AgentIdentity, params: {
    cycleId: string; assessmentId: string; target: "TRAINING" | "NUTRITION"; decision: "ACCEPT" | "REJECT";
  }) {
    const segment = params.target === "NUTRITION" ? "nutrition-recommendation" : "recommendation";
    const verb = params.decision === "ACCEPT" ? "accept" : "reject";
    return domain(identity, "fitness", "POST", `/training-cycles/${z.string().uuid().parse(params.cycleId)}/${segment}/${verb}`,
      { assessmentId: params.assessmentId }, z.record(z.unknown()));
  },
  getScientificEvidence(goal: string) {
    try {
      // Reuse the curated corpus and its stable hashes; no invented citations or stats.
      const terms = goal === "WEIGHT_LOSS" ? /protein|resistance|energy|weight loss/i : /resistance|hypertrophy|volume|frequency/i;
      return listLocalEvidenceDocuments().filter(d => terms.test(d.title)).slice(0, 4).map(d => ({
        id: d.contentHash, title: d.title, sourceUrl: d.url, finding: d.cleanText.slice(0, 500),
        evidenceLevel: d.evidenceLevel ?? "UNSPECIFIED", version: d.contentHash,
      }));
    } catch {
      return [];
    }
  },
};
