import { requestService } from "../clients/service-lambda.client";
import { z } from "zod";
import { canonicalExerciseName, pickExerciseByName } from "./exercise-name-resolution";
import { logger, AgentPreferencesSchema, type AgentPreferences, type PTCandidate, type TrainingProgramCandidate } from "@gym-coach/shared";
import { profileExtractor } from "../llm/profile_extractor";
import { buildCoachContext } from "../coach/coach_context_builder";
import { listLocalEvidenceDocuments } from "../knowledge-pipeline/local-evidence";

// Các "tool" của AI agent: mỗi hàm gọi một endpoint CÓ SẴN của user-service / fitness-service qua domain(), thay mặt đúng người dùng.
// Agent không có quyền riêng: mọi lời gọi mang Authorization của người dùng (nếu có) cùng cặp x-internal-token/x-user-id, nên phân quyền và
// kiểm tra dữ liệu vẫn do service sở hữu thực hiện. Các hàm ghi dữ liệu chỉ được gọi sau bước xác nhận hai bước ở fitness-agent.service.ts.
export interface AgentIdentity { userId: string; authorizationHeader?: string }
// goalIntent: khép vòng Image -> GoalContext -> Recommendation (khoảng trống mà docs/ai-agent-implementation-report.md tự nêu, được đóng
// ở đợt hardening 2026-09-14). agenticFitnessService.context() của user-service vốn đã trả nguyên đối tượng goal đã xác nhận theo dạng
// GoalIntentSchema (primaryGoal, muscularity, relativeLeanness, focusMuscles) qua HTTP, chỉ là phía này chưa từng đọc. Để dạng record lỏng
// (không dùng GoalIntentSchema chặt, vì nó sẽ từ chối hai trường thừa mà user-service thực sự lưu: version/confirmedAt) vì đây là đầu vào
// dựng câu diễn giải, không phải lần ghi cần kiểm tra; về sau chỉ trích các trường phân loại an toàn đã biết.
const contextSchema = z.object({ goal: z.string().nullable(), experience: z.string().nullable(),
  days: z.array(z.number()), sessionMinutes: z.number(), budgetVnd: z.number().nullable(),
  reviewRequired: z.boolean(), injuries: z.array(z.string()), equipment: z.array(z.string()),
  goalIntent: z.record(z.unknown()).nullable().optional(),
}).passthrough();
const candidateSchema = z.object({ id: z.string().uuid(), name: z.string(), packages: z.array(z.object({
  id: z.string().uuid(), price: z.number().nonnegative(), sessions: z.number().int().positive(),
}).passthrough()), dataOrigin: z.enum(["REAL", "SYNTHETIC"]), history: z.object({ count: z.number().int().nonnegative() }).passthrough() }).passthrough();
const ptResultSchema = z.object({ candidates: z.array(candidateSchema).max(60), preferences: AgentPreferencesSchema,
  historyAuditId: z.string(), truncated: z.boolean(),
  // Điểm mốc khoảng cách mà user-service đã dùng (người dùng nêu, hoặc khu vực tìm kiếm trong hồ sơ).
  reference: z.object({ source: z.string(), label: z.string().nullable() }).nullish() });
const programSchema = z.object({ id: z.string().uuid(), name: z.string(), goal: z.string(), daysPerWeek: z.number(),
  durationWeeks: z.number(), estimatedMinutes: z.number(), experienceLevel: z.string(), focusMuscles: z.array(z.string()),
  fingerprint: z.string(), dataOrigin: z.enum(["REAL", "SYNTHETIC"]), days: z.array(z.unknown()), });

// Danh sách trắng tường minh cho updateProfileFields() bên dưới: tập CON chặt của profileSchema thật ở user-service (profile.models.ts),
// giới hạn đúng những trường mà orchestrator workflow của AI Coach được thiết kế để hỏi và ghi. Mọi trường khác của profileSchema thật
// (photoUrl, safetyScreeningStatus, hasCompletedOnboarding, unitSystem, ...) cố ý KHÔNG chạm tới được qua đường này: một slot workflow
// chỉ có thể nhắm vào trường vừa có trong đây VÀ có SlotDefinition thật ánh xạ tới nó (xem agent-workflow/workflows/*.ts).
//
// `preferredTrainingDays` cố ý LOẠI ra dù là trường ghi được thật của UserProfile: profileSchema của user-service giới hạn nó 0-6, trong khi
// mọi mảng ngày dựa trên AgentPreferences ở phần còn lại của hệ agent (fitness-agent-intent.ts::parseTrainingDays,
// slot-values.ts::parseTrainingDays, AgentPreferencesSchema) dùng quy ước KHÁC 1-7 (khớp cách đánh số "Thứ N" của tiếng Việt, đã đối chiếu
// với cách frontend hiển thị `d === 7 ? "CN" : "T" + (d + 1)`). Ghi giá trị của quy ước này vào trường của quy ước kia mà không có phép đổi
// được kiểm chứng riêng có nguy cơ làm hỏng lịch của người dùng thật một cách âm thầm, nên ngày tập ưa thích vẫn là WORKFLOW_ONLY
// (AgentPreferences.days tạm thời) ở đợt này, như với tìm PT/PROGRAM hiện nay.
//
// age/gender/heightCm/currentWeight ĐƯỢC đưa vào (khác preferredTrainingDays): mỗi trường là một số/chuỗi đơn nghĩa, cùng tên/đơn vị/khoảng giá
// trị ở cả hai phía (profileSchema của profile.models.ts và các parser của agent-workflow/slot-values.ts), không có lệch quy ước. Điều này cần
// cho tính đúng, không chỉ cho đủ: proposePlanBundle của CREATE_ROADMAP kiểm lại chính các trường này với profile THẬT sau khi workflow
// resume (nó không có cơ chế ghi đè riêng: route generateAiRoadmapDraft của fitness-service chỉ nhận targetWeightKg/targetBodyFatPercent/
// trainingDaysPerWeek làm override, không bao giờ age/height/currentWeight/gender, xem fitness-roadmap.models.ts). Nếu một trường thực sự thiếu
// mà cứ để WORKFLOW_ONLY, thì sau khi thu thập qua chat và resume sẽ lại gặp "thiếu thông tin profile" và bắt người dùng nhắc lại, đúng lỗi
// mà danh sách trắng này sinh ra để ngăn.
export const agentUpdatableProfileFieldsSchema = z.object({
  goal: z.enum(["WEIGHT_LOSS", "MUSCLE_GAIN", "MAINTENANCE", "ATHLETIC_PERFORMANCE", "RECOMPOSITION"]).optional(),
  targetWeight: z.number().positive().max(400).optional(),
  age: z.number().int().min(13).max(120).optional(),
  gender: z.enum(["MALE", "FEMALE", "OTHER"]).optional(),
  heightCm: z.number().positive().max(300).optional(),
  currentWeight: z.number().positive().max(400).optional(),
  /** Slot experience của FIND_TRAINING_PROGRAM (GAP-17): cùng enum với profile.models.ts. */
  experienceLevel: z.enum(["BEGINNER", "INTERMEDIATE", "ADVANCED"]).optional(),
}).strict();
export type AgentUpdatableProfileFields = z.infer<typeof agentUpdatableProfileFieldsSchema>;

/** Đánh dấu lỗi đến từ chính lần ĐỌC profile (getUserFitnessContext), để nơi gọi phân biệt sự cố profile với lỗi tool khác. */
export const PROFILE_READ_ORIGIN = "profile-read";
function markProfileReadOrigin(err: unknown): never {
  if (err && typeof err === "object") (err as { origin?: string }).origin = PROFILE_READ_ORIGIN;
  throw err;
}

// Hàm gọi chung cho mọi tool: gọi service đích (Lambda invoke trên AWS / HTTP), kiểm response bằng Zod schema và ghi log độ trễ. Lỗi 4xx
// chuyển nguyên thông điệp của service; từ 5xx hoặc không có response thì ném "Domain service unavailable" với status 503 (không lộ chi tiết nội bộ).
async function domain<T>(identity: AgentIdentity, service: "user" | "fitness", method: "GET" | "POST" | "PUT" | "PATCH", route: string, body: unknown, schema: z.ZodType<T>, timeoutMs = 20000, extraHeaders: Record<string, string> = {}): Promise<T> {
  const started = Date.now();
  try {
    const response = await requestService({ service, path: route, method, body, timeoutMs,
      // x-internal-token (ngoài x-gateway-secret): một số route miền được bảo vệ riêng bởi internalAuthMiddleware, middleware này kiểm đúng header đó
      // (không phải cơ chế readGatewayVerifiedUser của x-gateway-secret). Header thừa này vô hại với mọi route khác ở đây vì chúng không đọc nó.
      headers: { ...(identity.authorizationHeader ? { Authorization: identity.authorizationHeader } : {}),
        "x-gateway-secret": process.env.INTERNAL_SERVICE_SECRET ?? "", "x-internal-token": process.env.INTERNAL_SERVICE_SECRET ?? "",
        "x-user-id": identity.userId, "x-user-role": "CUSTOMER", ...extraHeaders } });
    const output = schema.parse(response.data);
    logger.info({ tool: route, latencyMs: Date.now() - started, status: "success" }, "fitness agent tool");
    return output;
  } catch (error: any) {
    // có thêm reason (2026-11-09: một lỗi 409 khi kích hoạt roadmap từng chỉ được log mỗi status nên phải đoán nguyên nhân)
    logger.warn({ tool: route, latencyMs: Date.now() - started, status: error.response?.status ?? 503, reason: String(error.response?.data?.error ?? error.response?.data?.message ?? error.message ?? "").slice(0, 200) }, "fitness agent tool failed");
    throw Object.assign(new Error(error.response?.status < 500 ? error.response.data?.error ?? "Request rejected" : "Domain service unavailable"), { status: error.response?.status ?? 503 });
  }
}

export type CatalogFoodHit = { id: string; name: string; nameEn?: string; calories: number; protein: number; carbs: number; fats: number };
const catalogEnglishName = (f: CatalogFoodHit) => f.nameEn ?? f.name;

/** Dòng trong thư viện thực phẩm mà một lần nhắc món ăn trong chat được khớp tới. Đọc tên USDA tiếng Anh (nameEn, hoặc name của fitness
 * cũ chưa có tên dịch) — xem searchFood. */
export function pickCatalogFood<T extends CatalogFoodHit>(foods: T[], term: string): T | null {
  if (!foods.length) return null;
  const normalized = term.trim().toLowerCase();
  const exact = foods.find(f => catalogEnglishName(f).trim().toLowerCase() === normalized);
  if (exact) return exact;
  // Đã xác nhận trực tiếp: heuristic "tên ngắn nhất thắng" (dùng cho danh mục bài tập) phản tác dụng với thực phẩm: các mục USDA kiểu "..., NS as
  // to cooking method, ..." (NS = Not Specified) là lựa chọn trung tính về mặt ngữ nghĩa, không giả định mạnh cho một món không nêu cách chế biến,
  // nhưng chuỗi lại DÀI hơn một biến thể không liên quan và cụ thể hơn nhiều ("tenders, breaded, uncooked" cho truy vấn "ức gà luộc" thường:
  // cutlet tẩm bột sống khác hẳn ức gà luộc). Ưu tiên "NS as to cooking method" khi có.
  // Một nguyên liệu thường không được resolve ra sản phẩm đã chế biến/hỗn hợp: "cà chua" từng chọn "Soup, tomato" (người dùng thử trên AWS,
  // 2026-11-09) vì đó là tên ngắn nhất. Các dòng hỗn hợp chỉ được giữ khi chính lời người dùng yêu cầu loại món đó.
  const COMPOSITE = /\b(soup|sauce|juice|drink|beverage|pie|cake|cookie|candy|pudding|dressing|dip|chips|baby food|babyfood|frozen|dinner|sandwich|pizza|casserole|salad|cereal|bar|spread|paste|ketchup|puree|smoothie|shake)\b/i;
  const WANTS_COMPOSITE = /(canh|súp|soup|nước|sốt|xốt|bánh|kẹo|kem|sinh tố|salad|gỏi|pizza|sandwich|ngũ cốc|mứt|tương)/i;
  // Dầu/mỡ nấu ăn không bao giờ là chính món ăn: "cá hồi áp chảo" từng khớp "Fish oil, salmon" (alias "dầu cá hồi", tên tiếng Anh ngắn nhất)
  // = 4510 kcal cho 500 g trên AWS DEV (2026-12-06). Dầu/mỡ chỉ được giữ khi người dùng nêu tên chúng.
  const FAT_ONLY = /\b(oil|oils|lard|shortening|margarine|tallow|ghee)\b/i;
  const WANTS_FAT = /(dầu|mỡ|bơ thực vật|oil|lard|ghee)/i;
  const noFat = WANTS_FAT.test(term) ? foods : foods.filter(f => !FAT_ONLY.test(catalogEnglishName(f)));
  const plain = WANTS_COMPOSITE.test(term) ? noFat : noFat.filter(f => !COMPOSITE.test(catalogEnglishName(f)));
  // Chỉ có dầu/mỡ khớp một món mà người dùng không gọi là dầu/mỡ: không khớp (báo trung thực "không tìm thấy") còn hơn một "cá hồi" 4510 kcal.
  if (!noFat.length) return null;
  const pool = plain.length ? plain : noFat;
  const unspecified = pool.find(f => /ns as to cooking method/i.test(catalogEnglishName(f)));
  return unspecified ?? [...pool].sort((a, b) => catalogEnglishName(a).length - catalogEnglishName(b).length)[0];
}

export const fitnessAgentTools = {
  async getUserFitnessContext(identity: AgentIdentity) {
    try {
      const raw = await domain(identity, "user", "GET", "/profile/agent/context", undefined, contextSchema);
      // user-service lưu preferredTrainingDays dạng 0..6 với 0 = Chủ nhật (OnboardingWizardPage weekdayOptions), còn mọi mảng ngày của AgentPreferences
      // là 1..7 (1 = Thứ 2 .. 7 = Chủ nhật). Chỉ Chủ nhật khác nhau; để lọt số 0 làm AgentPreferencesSchema ném lỗi (HTTP 500) với mọi yêu cầu
      // PT / chương trình / workout của người dùng chọn Chủ nhật (tìm ra khi kiểm chứng chat đầy đủ). Chuẩn hoá tại đúng ranh giới đọc này.
      // user-service đặt tên là `experience`, còn slot PROFILE_FACT của workflow đọc/so sánh/ghi `experienceLevel` (trường profile thật), nên lộ cả
      // hai tên (gộp từ feature/payment-gateways).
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
  // Hai bước cho hợp đồng PT: createPTContractDraft chỉ tạo bản nháp chờ xác nhận; confirmPTContract (gửi {confirmed: true}) mới tạo hợp đồng thật.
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
  // Điều phối workflow AI Coach hội thoại (2026-09-15), docs/conversational-ai-coach-workflow-audit.md §5: user-service không có endpoint cập nhật
  // profile riêng cho agent; PUT /profile/me (profileSchema, profile.routes.ts) là đường ghi thật, đã an toàn và đã validate, chỉ cần JWT của chính
  // người dùng, mà `identity.authorizationHeader` đã mang sẵn (cùng cách chuyển token như domain() dùng cho mọi tool khác ở đây). Hàm này bọc
  // đúng endpoint đó bằng danh sách trắng trường TƯỜNG MINH (không bao giờ là PATCH tổng quát, xem design doc §5/§29) để slot-filling workflow chỉ
  // đặt được đúng các trường nó được thiết kế để hỏi, không bao giờ một tên thuộc tính tuỳ ý mà bộ trích xuất LLM có thể sinh ra.
  async updateProfileFields(identity: AgentIdentity, fields: AgentUpdatableProfileFields) {
    const body = agentUpdatableProfileFieldsSchema.parse(fields);
    const result = await domain(identity, "user", "PUT", "/profile/me", body, z.record(z.unknown()));
    // Profile có thẩm quyền vừa đổi: bỏ snapshot profile ngắn hạn của chính AI service để workflow resume NGAY sau lần ghi này (và lượt chat kế)
    // đọc profile mới, không bao giờ bản trước khi ghi. (Tìm ra khi kiểm chứng chat đầy đủ: yêu cầu roadmap được resume báo "thiếu dữ liệu profile" với
    // giá trị vừa lưu, vì profile_extractor trả cache 15 s.)
    profileExtractor.invalidateCache(identity.userId);
    return result;
  },
  // Tự động hoá của agent (chat "hãy tạo và gán lộ trình/plan tập/dinh dưỡng vào hệ thống"): bốn lời gọi bên dưới dùng lại NGUYÊN các endpoint đã
  // phát hành của fitness-service (cùng cái GuidedRoadmapWizard.tsx và luồng onboarding đã gọi) qua cùng helper domain() đáng tin. Không có logic
  // tạo roadmap/dinh dưỡng mới: chỉ nối agent vào những gì đã có và chạy được.
  getRoadmapDiagnosis(identity: AgentIdentity, input: unknown) {
    return domain(identity, "fitness", "POST", "/fitness-roadmaps/diagnosis", input, z.record(z.unknown()));
  },
  generateRoadmapDraft(identity: AgentIdentity, input: unknown) {
    // Timeout dài: đây là lần sinh LLM nhiều phase (có retry từng phase khi parse JSON lỗi), thường mất 20-90 s; timeout mặc định 20 s từng kích hoạt
    // phía client trong khi server vẫn chạy, làm lời gọi này thỉnh thoảng lỗi "Domain service unavailable" giả (đã xác nhận trực tiếp: hai lần chạy
    // hết giờ đúng ~20.0 s trong khi lần thứ ba xong ở 19.4 s).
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
  // Quản lý roadmap qua chat cho roadmap ĐÃ CÓ (khác CREATE_PLAN_BUNDLE, chỉ tạo+kích hoạt một roadmap mới hoàn toàn). Cả năm hàm dùng lại đúng
  // các endpoint thật mà GuidedRoadmapWizard.tsx / RoadmapJourneyPage.tsx đã gọi, không có logic roadmap mới. Dạng response đã xác nhận trực tiếp:
  // { roadmap, phases, activePhase, activeCycle, pendingRebuild, finalSummary, trainingReadiness, nutritionReadiness }: phases/activePhase/
  // activeCycle là ANH EM của roadmap, không lồng trong nó (roadmap chỉ có các cột vô hướng của chính nó). Giữ làm một đối tượng để người gọi
  // nhận đủ, không chỉ dòng roadmap.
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
  // "ghi lại tôi vừa ăn X": lấy calo/macro ghi nhận từ danh mục Food thật (cùng tìm kiếm công khai mà trang Food Library dùng) thay vì để LLM bịa
  // con số dinh dưỡng cho bữa ăn được ghi.
  // "name" là tên người dùng thấy (tiếng Việt khi fitness đã có tên dịch); "nameEn" là tên USDA tiếng Anh. Mọi quy tắc khớp bên dưới đều đọc tên
  // tiếng Anh: trên AWS DEV (2026-12-06) khớp theo tên đã dịch khiến "phở bò" không ra kết quả và "ức gà luộc" ra bánh sandwich gà. match=en giữ
  // fitness chỉ trả các dòng tên tiếng Anh/alias mà các quy tắc này được viết cho (fitness cũ bỏ qua tham số này và chỉ trả tên tiếng Anh,
  // đọc theo cùng một cách).
  async searchFood(identity: AgentIdentity, name: string): Promise<CatalogFoodHit | null> {
    const search = async (term: string) => domain(identity, "fitness", "GET", `/food/search?q=${encodeURIComponent(term)}&match=en`, undefined,
      z.array(z.object({ id: z.string(), name: z.string(), nameEn: z.string().optional(), calories: z.number(), protein: z.number(), carbs: z.number(), fats: z.number() }).passthrough()));
    const pick = pickCatalogFood;
    const trimmed = name.trim();
    let foods = await search(trimmed);
    if (foods.length) return pick(foods, trimmed);

    // Dự phòng: bỏ từ chỉ cách nấu ở cuối tiếng Việt ("ức gà luộc" -> "ức gà"): danh mục thật theo kiểu USDA (nguyên liệu đơn giản), nên cụm ghép
    // "nguyên liệu + cách chế biến" từ chat tự do thường không có alias trực tiếp dù nguyên liệu gốc thì có.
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
  // Lịch tập hôm nay: start/skip/cancel qua chat, cùng các endpoint thật mà workoutController đã mở cho UI client.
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
  // Cùng endpoint thật mà user-service gọi ngay sau onboarding (nutrition-onboarding-bootstrap.service.ts); idempotent: trả already_initialized
  // nếu đã có goal, insufficient_data nếu profile thiếu trường bắt buộc, không bao giờ tạo bản trùng âm thầm.
  bootstrapNutrition(identity: AgentIdentity) {
    return domain(identity, "fitness", "POST", "/internal/onboarding/bootstrap-nutrition", {},
      z.object({ success: z.boolean(), data: z.record(z.unknown()) }));
  },
  // Cùng endpoint thật mà savePlanToWorkoutLog của plan.controller.ts gọi: lấy weeklySchedule của một WorkoutPlan COMPLETED và tạo WorkoutProgram +
  // WorkoutSchedule thật từ đó. SAVE_GENERATED_PLAN dùng để "gán lịch tập này" lưu ĐÚNG plan đã hiển thị trong chat, không phải một plan khác
  // được khớp lại từ catalog template tĩnh.
  importAiPlanToSchedule(identity: AgentIdentity, payload: unknown) {
    return domain(identity, "fitness", "POST", "/workouts/from-ai-plan", payload, z.record(z.unknown()));
  },
  // Cùng endpoint thật mà saveNutritionPlan của plan.controller.ts gọi (/nutrition/from-ai-plan của nutrition.routes.ts, được bảo vệ bởi
  // internalAuthMiddleware; các header x-internal-token/x-user-id của domain() đã thoả, giống route "/internal/..." của bootstrapNutrition ở trên):
  // lấy weeklySchedule/macro của một NutritionPlan COMPLETED và tạo NutritionGoal+NutritionProgram thật từ đó. CREATE_NUTRITION_PLAN dùng để
  // "lưu thực đơn này" lưu ĐÚNG nội dung đã hiển thị trong chat.
  // (Hàm lưu thật là saveNutritionPlanFromAiPlan, bên dưới.) Hai khối sau đứng ngay trước đó: getNutritionTargetPreview chỉ ĐỌC mục tiêu dinh
  // dưỡng có thẩm quyền (resolveNutritionTargetForUser ở fitness-service: NutritionGoal ACTIVE nếu có, không thì đúng khuyến nghị ban đầu xác định mà
  // onboarding tính; không có công thức mới ở đây), và getRosterAdherence là PT Copilot.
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
  // PT Copilot bước 2: ghi lại việc PT duyệt/bỏ một đề xuất do AI SOẠN. fitness-service KIỂM LẠI quan hệ PT -> client đang hoạt động ở phía server
  // ngay lúc này và chỉ ghi một dòng audit: không gửi gì cho client, không dữ liệu client nào đổi.
  async recordPtProposalDecision(identity: AgentIdentity, clientUserId: string, input: { decision: "APPROVED" | "DISMISSED"; proposalId: string; proposalTypes: string[]; basedOnCount: number }) {
    return domain(identity, "fitness", "POST", `/coach/clients/${encodeURIComponent(clientUserId)}/ai-proposals/decision`, input,
      z.object({ success: z.boolean(), data: z.object({ recorded: z.boolean() }).passthrough() }).passthrough());
  },
  // Tên hiển thị của các client ĐANG HOẠT ĐỘNG của chính PT, đọc bằng credential của PT từ hợp đồng của họ (user-service phân quyền). Best effort:
  // lỗi chỉ khiến câu trả lời dùng nhãn trung tính thay vì tên.
  async getActiveClientNames(identity: AgentIdentity): Promise<Map<string, string>> {
    try {
      const contracts = await domain(identity, "user", "GET", "/contracts/pt?status=ACTIVE", undefined,
        z.array(z.object({ clientUserId: z.string(), clientProfile: z.object({ firstName: z.string().nullable().optional(), lastName: z.string().nullable().optional(), email: z.string().nullable().optional() }).passthrough().nullable().optional() }).passthrough()));
      const out = new Map<string, string>();
      for (const c of contracts) {
        // tên, nếu không thì email mà PT đã thấy trên hợp đồng này; không bao giờ đoán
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
  // Bộ phát hiện chỉ-đọc về tính nhất quán giữa NutritionGoal ACTIVE và NutritionProgram ACTIVE. Cho AI Coach nói rõ khi thực đơn đang dùng đã cũ/lệch,
  // trong khi các bản nháp mới vẫn được sinh từ mục tiêu NutritionGoal có thẩm quyền ở trên.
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
  // /workouts/from-ai-plan đòi exerciseId thật cho từng bài (Zod: "Exercise ID is required"), còn template xác định của recommendation_engine.ts chỉ
  // có TÊN bài dạng tự do, nên SAVE_GENERATED_PLAN resolve từng tên với catalog thật qua cùng tìm kiếm công khai mà UI chọn bài tập dùng, trước khi gọi
  // from-ai-plan. Đã xác nhận trực tiếp có lệch giữa tên bài của recommendation_engine.ts và thuật ngữ của catalog cho cùng một động tác: catalog
  // không có "Overhead Press"/"Back Squat", chỉ "Military Press"/"Barbell Squat". Danh sách đồng nghĩa nhỏ và dựa trên bằng chứng: chỉ thêm mục sau khi
  // xác nhận (bằng truy vấn DB thật) rằng catalog thật sự không có khớp theo chuỗi con/số nhiều/bỏ từ bổ nghĩa.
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
    // Thứ tự resolve (xem services/exercise-name-resolution.ts để biết lý do): tên catalog chuẩn đã xác minh cho tên template đã biết, rồi chính chữ của
    // người dùng, rồi số nhiều->số ít, rồi bỏ từ bổ nghĩa đứng đầu, rồi các khác biệt thuật ngữ đã biết. Mỗi bước chỉ nhận khớp theo TÊN, không bao giờ
    // bài tập mà phần hướng dẫn chỉ nhắc tới thuật ngữ, và trả về kết quả của bước đầu tiên resolve được.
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
    // Không bao giờ bỏ xuống dưới 2 từ: một từ "Squat" hay "Press" đứng một mình quá chung.
    if (words.length > 2) candidates.push(words.slice(1).join(" "));
    const synonym = SYNONYMS[trimmed.toLowerCase()];
    if (synonym) candidates.push(synonym);

    for (const term of [...new Set(candidates)]) {
      const hit = pickExerciseByName(await search(term), term);
      if (hit) return { id: hit.id, exerciseName: hit.exerciseName };
    }
    return null;
  },
  // Real Bug D follow-up (2026-10-23): tính năng chat "thay bài X bằng bài Y" cho lịch ĐÃ LƯU. Bọc endpoint CÓ SẴN, đã validate
  // PATCH /workouts/program-exercises/:id (workout.service.ts::updateProgramExercise), cùng cái UI chỉnh workout chuẩn dùng, nên không bao giờ là đường
  // lưu thứ hai; validateExerciseIds ở fitness-service vẫn từ chối exerciseId không thuộc người dùng/chưa publish.
  // getCurrentProgram: chương trình ACTIVE thô, kèm id của từng WorkoutProgramExercise. Đi qua domain()/requestService (Lambda invoke trên AWS):
  // lời gọi axios riêng của workout_schedule_context.ts tới http://fitness-service:3002 không có host trên Lambda (ENOTFOUND) nên không dùng lại được ở đây.
  async getCurrentProgram(identity: AgentIdentity): Promise<any | null> {
    const raw: any = await domain(identity, "fitness", "GET", "/workouts/programs/current", undefined, z.unknown());
    const data = raw?.data?.data ?? raw?.data ?? raw;
    return data?.program ?? data ?? null;
  },
  async updateProgramExercise(identity: AgentIdentity, programExerciseId: string, exerciseId: string) {
    return domain(identity, "fitness", "PATCH", `/workouts/program-exercises/${encodeURIComponent(programExerciseId)}`,
      { exerciseId }, z.record(z.unknown()));
  },
  // Chỉnh CREATE_WORKOUT_PLAN ("Đổi squat", "Tôi không muốn deadlift", "Tôi không có máy cable" khi xác định được một bài gắn với máy): bọc
  // `exerciseSubstitutionService.rankSubstitutes` CÓ SẴN đã được duyệt mà UI "Đổi bài tập" dùng lúc tập (xem skill gymini-ai-workout-grounding:
  // đây là CÙNG engine, không phải bản cài đặt thứ hai). Biết thiết bị thật và xác định, không bao giờ là đoán của LLM. Route được `authMiddleware`
  // bảo vệ (JWT người dùng thật), mà domain() đã chuyển qua `identity.authorizationHeader` cho mọi tool khác ở đây nên không cần nối auth mới.
  async getExerciseSubstitute(identity: AgentIdentity, exerciseId: string, excludeExerciseIds: string[] = []): Promise<{ id: string; exerciseName: string } | null> {
    const query = new URLSearchParams();
    // getSubstitute của exercise.controller.ts chỉ đọc `req.query.exclude` (số ít): tên tham số số nhiều `excludeExerciseIds` mà hàm này từng gửi bị server
    // bỏ qua âm thầm, nên danh sách loại trừ chưa bao giờ loại được gì.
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
      // 404 ("không có bài thay thế phù hợp") là kết quả thật, có thể xảy ra ở đây, không phải lỗi hệ thống: người gọi phải coi null là "không đổi được bài
      // này", không bao giờ tự bịa ra bài thay thế.
      return null;
    }
  },
  // Cổng thiết bị ở thời điểm soạn draft cho CREATE_WORKOUT_PLAN: bọc `planEquipmentValidatorService.validate` CÓ SẴN mà fitness-service đã chạy lúc
  // XÁC NHẬN (`validateAiPlanExerciseEquipment`), qua CÙNG endpoint nội bộ mà worker Pipeline B đã gọi (`/internal/exercises/validate-plan-equipment`).
  // Không phải bản cài đặt thứ hai, chỉ là gọi sớm hơn để người dùng thấy draft hợp thiết bị trước khi xác nhận, thay vì chỉ biết lúc xác nhận.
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
  // Đánh giá chu kỳ thích ứng qua chat (docs/agentic-fitness/01_NUTRITION_AGENT_TOOLS_PLAN.md, phase C): dùng lại NGUYÊN các route training-cycle
  // chung có sẵn (không cần route /agent/* riêng: chúng đã trả đúng dạng này và authMiddleware đã nhận danh tính do gateway xác minh mà domain()
  // gửi), khác các tool PT/program/substitute ở trên, mỗi cái cần logic resolve mới thật sự.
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
  // Quản lý training cycle qua chat: dùng lại cùng các endpoint thật mà UI client đã gọi, giống roadmap advance/rebuild/archive.
  completeCycle(identity: AgentIdentity, cycleId: string) {
    return domain(identity, "fitness", "POST", `/training-cycles/${z.string().min(1).parse(cycleId)}/complete`, {},
      z.record(z.unknown()));
  },
  cancelCycle(identity: AgentIdentity, cycleId: string) {
    return domain(identity, "fitness", "POST", `/training-cycles/${z.string().min(1).parse(cycleId)}/cancel`, {},
      z.record(z.unknown()));
  },
  // Plan Review (chat "gửi plan hiện tại cho PT xem")
  // Mọi lời gọi đi qua API client thông thường với token của CHÍNH người dùng: agent không có thêm quyền, quan hệ PT↔client được kiểm lại ở phía
  // server lúc gửi, và không có gì ở đây duyệt/quyết định được một review.
  /** Chương trình ACTIVE hiện tại của client (chỉ id + version; nội dung plan không bao giờ được đọc vào tầng chat). */
  async getCurrentProgramForReview(identity: AgentIdentity) {
    // Dạng response thật (workout.controller getCurrentProgram): { success, data: { program | null } }.
    const res = await domain(identity, "fitness", "GET", "/workouts/programs/current", undefined,
      z.object({ data: z.object({
        program: z.object({ id: z.string().min(1), name: z.string().nullable().optional(), version: z.number().int().optional() }).passthrough().nullable(),
      }).passthrough() }).passthrough());
    return res.data.program;
  },
  /** Các hợp đồng PT ACTIVE của client (user-service là nguồn có thẩm quyền). Chỉ dùng id + tên hiển thị. */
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
  /** Gửi chương trình hiện tại cho PT review. `idempotencyKey` suy ra từ action đã xác nhận, nên thử lại/bấm đúp sẽ phát lại cùng kết quả (header Idempotency-Key). */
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
      // Dùng lại corpus đã tuyển chọn và hash ổn định của nó; không bịa trích dẫn hay số liệu.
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
