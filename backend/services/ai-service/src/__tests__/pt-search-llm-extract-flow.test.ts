/**
 * AI Coach PT search with LLM extraction + budget unit, through the REAL entry (fitnessAgent.tryTurn -> workflow -> resume -> buildAndPersistRecommendation).
 * Evidence label: TEST FIXTURE. The LLM is stubbed (ptSearchExtractDeps.callLlmJson), the DB is an in-memory fake and the tool boundary (profile,
 * findPTCandidates, narrator) is stubbed, so no Postgres / network / real model is involved. It proves the wiring (priority, unit carry-over, fallback), not model quality.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { scorePT, ptPackageWithinBudget, type AgentPreferences, type PTCandidate } from "@gym-coach/shared";
import { prisma } from "../repositories/conversation.repository";
import { Prisma } from "../generated/prisma";
import { fitnessAgent, fitnessAgentDeps } from "../services/fitness-agent.service";
import { ptSearchExtractDeps, resetPtSearchExtractCache } from "../services/pt-search-extract";

// ---- in-memory DB fake (only the tables the PT flow really touches; everything else answers "nothing there") ----------------------
type Row = Record<string, any>;
const workflowRows: Row[] = [];
function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (v && typeof v === "object" && "notIn" in v) return !(v as any).notIn.includes(row[k]);
    if (v && typeof v === "object" && ("gt" in v || "not" in v)) return true;
    return row[k] === v;
  });
}
const workflowFake = {
  async create({ data }: { data: Row }) { const row = { id: randomUUID(), createdAt: new Date(), revision: 0, expectedSlot: null, pendingProfileUpdate: null, draftRef: null, ...data }; workflowRows.push(row); return row; },
  async findFirst({ where }: { where: Row }) { return [...workflowRows].reverse().find((r) => matches(r, where)) ?? null; },
  async findMany({ where }: { where: Row }) { return workflowRows.filter((r) => matches(r, where)); },
  async update({ where, data }: { where: Row; data: Row }) {
    const row = workflowRows.find((r) => r.id === where.id)!;
    for (const [k, v] of Object.entries(data)) row[k] = v && typeof v === "object" && "increment" in v ? row[k] + (v as any).increment : v;
    return row;
  },
  async updateMany({ where, data }: { where: Row; data: Row }) {
    const hit = workflowRows.filter((r) => matches(r, where)); hit.forEach((r) => Object.assign(r, data)); return { count: hit.length };
  },
};
const recommendationRows: Row[] = [];
const genericFake = (extra: Record<string, unknown> = {}) => new Proxy(extra, {
  get: (t, name: string) => (name in t ? (t as any)[name] : name === "findMany" ? async () => [] : name === "count" ? async () => 0
    : name === "create" || name === "upsert" ? async (a: any) => ({ id: randomUUID(), ...(a?.data ?? {}) }) : name === "updateMany" || name === "deleteMany" ? async () => ({ count: 0 }) : async () => null),
});
for (const model of Object.values(Prisma.ModelName) as string[]) {
  const key = model.charAt(0).toLowerCase() + model.slice(1);
  const fake = key === "agentWorkflowSession" ? workflowFake
    : key === "chatSession" ? genericFake({ findFirst: async () => ({ id: "s" }) })
    : key === "fitnessRecommendation" ? genericFake({ create: async ({ data }: { data: Row }) => { recommendationRows.push(data); return data; }, findMany: async () => [...recommendationRows].reverse() })
    : genericFake();
  Object.defineProperty(prisma, key, { value: fake, configurable: true });
}

// ---- tool boundary --------------------------------------------------------------------------------------------------------------
const original = { ...fitnessAgentDeps.tools, narrate: fitnessAgentDeps.narrateRecommendations };

const PT = { id: "pt-1", name: "PT Một", photoUrl: null, specialties: ["Giảm mỡ"], yearsExperience: 3, languages: [], certificates: [],
  packages: [{ id: "pk", name: "8 buổi", price: 4_000_000, sessions: 8, sessionMinutes: 60, mode: "OFFLINE" }],
  availableDays: [1, 3, 5], availableSlots: 10, averageRating: 4.5, reviewCount: 3, clientsStarted: 2, clientsCompleted: 1,
  cancellationRate: null, noShowRate: null, dataOrigin: "REAL",
  history: { count: 0, medianWeightChange: null, medianTrainingAdherence: null, medianNutritionAdherence: null, medianDurationWeeks: null, completionRate: null, dataOrigin: "REAL", similarityVersion: "x", note: "" } };

const realLlm = ptSearchExtractDeps.callLlmJson;
test.afterEach(() => {
  delete process.env.CONVERSATIONAL_INTELLIGENCE_V2; Object.assign(fitnessAgentDeps.tools, original); fitnessAgentDeps.narrateRecommendations = original.narrate;
  ptSearchExtractDeps.callLlmJson = realLlm; resetPtSearchExtractCache();
});
const llmReturns = (impl: (prompt: string) => unknown) => { ptSearchExtractDeps.callLlmJson = (async (p: string) => impl(p)) as never; };
const llmDown = () => llmReturns(() => null);


function arrange(profile: Record<string, unknown>, mode: "off" | "on", pts: any[] = [PT]) {
  process.env.CONVERSATIONAL_INTELLIGENCE_V2 = mode;
  const calls: any[] = [];
  fitnessAgentDeps.tools.getUserFitnessContext = async () => ({
    profile: { goal: "MUSCLE_GAIN", experience: "BEGINNER", days: [1, 3, 5], sessionMinutes: 60, budgetVnd: null, reviewRequired: false, injuries: [], equipment: [], goalIntent: null, ...profile },
    coach: { training_summary: {}, nutrition_summary: {} },
  } as any);
  // mirrors user-service: PACKAGE (default) = price <= budget, SESSION = price / sessions <= budget
  fitnessAgentDeps.tools.findPTCandidates = async (_i: any, p: any) => {
    calls.push(p);
    const found = pts.map((pt) => ({ ...pt, packages: pt.packages.filter((k: any) => !p.budgetVnd || ptPackageWithinBudget(k, p.budgetVnd, p.budgetUnit)) })).filter((pt) => pt.packages.length);
    return { candidates: found, truncated: false, historyAuditId: null, reference: null } as any;
  };
  fitnessAgentDeps.tools.getScientificEvidence = () => [] as any;
  fitnessAgentDeps.narrateRecommendations = async () => ({ narrations: [], usedFallback: true }) as any;
  return calls;
}
const ask = (q: string, userId: string, sessionId = "s") => fitnessAgent.tryTurn(q, { userId } as any, sessionId);
const field = (value: unknown, quote: string) => ({ value, quote });
const NONE = { goal: null, days: null, sessionMinutes: null, budget: null, mode: null, place: null };
const RANGE_MSG = "Tìm PT giảm mỡ tầm 500k-1tr một buổi, tập T2 T4 T6";
const RANGE_LLM = { ...NONE, goal: field("WEIGHT_LOSS", "giảm mỡ"), days: field(["T2", "T4", "T6"], "T2 T4 T6"), budget: { min: 500000, max: 1000000, unit: "SESSION", quote: "500k-1tr một buổi" } };

for (const mode of ["off", "on"] as const) {
  test(`[CI-V2 ${mode}] range per session: budget cap = the HIGH end with unit SESSION (LLM path), and the same result when the LLM is down (regex range)`, async () => {
    for (const llm of ["up", "down"] as const) {
      const calls = arrange({}, mode);
      if (llm === "up") llmReturns(() => RANGE_LLM); else llmDown();
      const r = await ask(RANGE_MSG, `u-${randomUUID()}`);
      assert.equal(r!.blocks[0].type, "PT_RECOMMENDATIONS", `${llm}: ${r!.answer}`);
      assert.equal(calls[0].budgetVnd, 1_000_000, llm);
      assert.equal(calls[0].budgetUnit, "SESSION", llm);
      assert.equal(calls[0].goal, "WEIGHT_LOSS");
      assert.deepEqual(calls[0].days, [1, 3, 5]);
      // 4,000,000 / 8 sessions = 500,000 per session -> inside the per-session budget although the whole package is far above 1,000,000
      assert.equal((r!.blocks[0] as any).candidates.length, 1, `${llm}: per-session price filter keeps the 8-session package`);
    }
  });

  test(`[CI-V2 ${mode}] LLM beats the regex when they disagree (self-correction the regex reads as the first amount); a spoken amount only the LLM can read also works`, async () => {
    const calls = arrange({}, mode);
    llmReturns(() => ({ ...NONE, goal: field("WEIGHT_LOSS", "giảm mỡ"), days: field(["T2", "T4", "T6"], "T2 T4 T6"), budget: { min: null, max: 3000000, unit: "UNSPECIFIED", quote: "3 triệu" } }));
    const msg = "Tìm PT giảm mỡ, ngân sách 2 triệu, à thôi 3 triệu, tập T2 T4 T6";
    const r = await ask(msg, `u-${randomUUID()}`);
    assert.equal(r!.blocks[0].type, "PT_RECOMMENDATIONS", r!.answer);
    assert.equal(calls[0].budgetVnd, 3_000_000, "regex alone would have said 2,000,000");
    llmDown(); calls.length = 0;
    await ask(msg + " ", `u-${randomUUID()}`);
    assert.equal(calls[0].budgetVnd, 2_000_000, "fallback = today's regex behaviour");

    llmReturns(() => ({ ...NONE, goal: field("WEIGHT_LOSS", "giảm mỡ"), days: field(["T2", "T4", "T6"], "T2 T4 T6"), budget: { min: null, max: 1500000, unit: "UNSPECIFIED", quote: "một triệu rưỡi" } }));
    calls.length = 0;
    await ask("Tìm PT giảm mỡ tầm một triệu rưỡi, tập T2 T4 T6", `u-${randomUUID()}`);
    assert.equal(calls[0].budgetVnd, 1_500_000);
    assert.equal(calls[0].budgetUnit, undefined, "1,500,000 is at the threshold: whole package = default, not sent");
  });

  test(`[CI-V2 ${mode}] priority: a budget stated in the message wins; the profile budget is NEVER used (without a stated budget the AI asks and runs no search)`, async () => {
    const calls = arrange({ budgetVnd: 5_000_000 }, mode);
    llmReturns(() => ({ ...NONE, budget: { min: null, max: 600000, unit: "SESSION", quote: "600k một buổi" } }));
    await ask("Tìm PT giá 600k một buổi giúp mình nhé", `u-${randomUUID()}`);
    assert.equal(calls[0].budgetVnd, 600_000);
    assert.equal(calls[0].budgetUnit, "SESSION");
    llmReturns(() => ({ ...NONE }));
    const asked = await ask("Tìm PT phù hợp với mình nhé", `u-${randomUUID()}`);
    assert.equal(calls.length, 1, "no search ran: the profile budget (5 triệu) must not be used");
    assert.equal(asked!.blocks[0].type, "WORKFLOW_MISSING_DATA");
    assert.match(asked!.answer, /ngân sách/i);
  });

  test(`[CI-V2 ${mode}] multi-turn: the unit stated in the opening message survives the days question (resume)`, async () => {
    const calls = arrange({ days: [] }, mode);
    llmDown(); // regex path is enough for this phrasing and exercises the fallback through the workflow
    const userId = `u-${randomUUID()}`;
    const r1 = await ask("Tim PT giam mo gia 500k mot buoi", userId);
    assert.equal(r1!.blocks[0].type, "WORKFLOW_MISSING_DATA");
    assert.ok(!/ngân sách/i.test(r1!.answer), `budget must not be re-asked: ${r1!.answer}`);
    const r2 = await ask("T2 T4 T6", userId);
    assert.equal(r2!.blocks[0].type, "PT_RECOMMENDATIONS", r2!.answer);
    assert.equal(calls[0].budgetVnd, 500_000);
    assert.equal(calls[0].budgetUnit, "SESSION");
    assert.deepEqual(calls[0].days, [1, 3, 5]);
  });

  test(`[CI-V2 ${mode}] a whole-package budget (>= threshold) sends NO unit, so an older user-service (strict schema) is unaffected`, async () => {
    const calls = arrange({}, mode);
    llmDown();
    await ask("Tim PT giam mo, 5 trieu, tap T2 T4 T6", `u-${randomUUID()}`);
    assert.equal(calls[0].budgetVnd, 5_000_000);
    assert.ok(!("budgetUnit" in calls[0]), JSON.stringify(calls[0]));
  });

  test(`[CI-V2 ${mode}] the 'conditions used' explanation names the unit (/buổi vs /gói) when nothing matches`, async () => {
    arrange({}, mode, []);
    llmDown();
    const per = await ask("Tim PT giam mo gia 600k mot buoi, tap T2 T4 T6", `u-${randomUUID()}`);
    assert.match(per!.answer, /Ngân sách: tối đa 600\.000đ\/buổi \(bạn đã nói\)/, per!.answer);
    const pkg = await ask("Tim PT giam mo, 3 trieu, tap T2 T4 T6", `u-${randomUUID()}`);
    assert.match(pkg!.answer, /Ngân sách: tối đa 3\.000\.000đ\/gói \(bạn đã nói\)/, pkg!.answer);
  });

  test(`[CI-V2 ${mode}] a floor-only budget ('trên 2 triệu') is not turned into a 2,000,000 cap: the budget is asked instead`, async () => {
    const calls = arrange({ days: [1, 3, 5] }, mode);
    llmReturns(() => ({ ...NONE, goal: field("MUSCLE_GAIN", "tăng cơ"), budget: { min: 2000000, max: null, unit: "UNSPECIFIED", quote: "trên 2 triệu" } }));
    const r = await ask("tìm PT tăng cơ giá trên 2 triệu cũng được", `u-${randomUUID()}`);
    assert.equal(calls.length, 0, "no search with an invented cap");
    assert.equal(r!.blocks[0].type, "WORKFLOW_MISSING_DATA");
    assert.match(r!.answer, /Ngân sách/);
  });
}

// ---- scoring / filter helper: one rule shared by user-service and scorePT -----------------------------------------------------------
test("ptPackageWithinBudget: PACKAGE (default) compares the whole price, SESSION compares price per session", () => {
  const pkg = { price: 4_000_000, sessions: 8 };
  assert.equal(ptPackageWithinBudget(pkg, 600_000, undefined), false);
  assert.equal(ptPackageWithinBudget(pkg, 600_000, "PACKAGE"), false);
  assert.equal(ptPackageWithinBudget(pkg, 600_000, "SESSION"), true, "500,000 per session");
  assert.equal(ptPackageWithinBudget(pkg, 500_000, "SESSION"), true, "boundary is inclusive");
  assert.equal(ptPackageWithinBudget(pkg, 499_999, "SESSION"), false);
  assert.equal(ptPackageWithinBudget(pkg, 4_000_000, "PACKAGE"), true);
  assert.equal(ptPackageWithinBudget({ price: 100_000, sessions: 0 }, 1_000_000, "SESSION"), false, "no sessions: never within a per-session budget");
});

const pt = (price: number, sessions: number): PTCandidate => ({ ...(PT as any), packages: [{ id: "p", name: "p", price, sessions, sessionMinutes: 60, mode: "OFFLINE" }] });
test("scorePT: the budget component follows the unit and everything else is unchanged", () => {
  const base: AgentPreferences = { goal: "WEIGHT_LOSS", days: [1, 3, 5], budgetVnd: 600_000, demo: false };
  const candidate = pt(4_000_000, 8);
  const asPackage = scorePT(candidate, base);
  const asSession = scorePT(candidate, { ...base, budgetUnit: "SESSION" });
  assert.equal(asPackage.components.budget, 0);
  assert.equal(asSession.components.budget, 1);
  assert.deepEqual({ ...asSession.components, budget: 0 }, { ...asPackage.components, budget: 0 }, "other components identical");
  assert.equal(scorePT(candidate, { ...base, budgetUnit: "PACKAGE" }).total, asPackage.total);
  assert.equal(scorePT(candidate, { goal: "WEIGHT_LOSS", days: [1, 3, 5], demo: false }).components.budget, 0, "no budget: term is 0 as before");
});

// ---- quy tắc sản phẩm: tìm PT KHÔNG BAO GIỜ lấy ngân sách từ hồ sơ (UserProfile.ptBudgetVnd) ----------------------------------------
for (const mode of ["off", "on"] as const) {
  const PROFILE_BUDGET = { budgetVnd: 600_000 }; // ptBudgetVnd trong hồ sơ: phải bị bỏ qua hoàn toàn

  test(`[CI-V2 ${mode}] profile budget rule (a): "tìm PT giảm mỡ thứ 2 4 6" with a profile budget -> the AI ASKS for the budget, no search yet`, async () => {
    const calls = arrange(PROFILE_BUDGET, mode);
    llmDown();
    const r = await ask("tìm PT giảm mỡ thứ 2 4 6", `u-${randomUUID()}`);
    assert.equal(r!.blocks[0].type, "WORKFLOW_MISSING_DATA", r!.answer);
    assert.deepEqual((r!.blocks[0] as any).missing, ["ngân sách cho PT"], JSON.stringify(r!.blocks[0]));
    assert.match(r!.answer, /Ngân sách/);
    assert.equal(calls.length, 0, "findPTCandidates must not run on a profile budget");
  });

  test(`[CI-V2 ${mode}] profile budget rule (b): answering "500k một buổi" searches with 500000 per SESSION`, async () => {
    const calls = arrange(PROFILE_BUDGET, mode);
    llmDown();
    const userId = `u-${randomUUID()}`;
    await ask("tìm PT giảm mỡ thứ 2 4 6", userId);
    const r = await ask("500k một buổi", userId);
    assert.equal(r!.blocks[0].type, "PT_RECOMMENDATIONS", r!.answer);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].budgetVnd, 500_000);
    assert.equal(calls[0].budgetUnit, "SESSION");
  });

  test(`[CI-V2 ${mode}] profile budget rule (c): answering "không giới hạn" searches with NO budget (profile budget still ignored)`, async () => {
    const calls = arrange(PROFILE_BUDGET, mode);
    llmDown();
    const userId = `u-${randomUUID()}`;
    await ask("tìm PT giảm mỡ thứ 2 4 6", userId);
    const r = await ask("không giới hạn", userId);
    assert.equal(r!.blocks[0].type, "PT_RECOMMENDATIONS", r!.answer);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].budgetVnd, undefined, "no cap: no budget filter");
    assert.equal(calls[0].budgetUnit, undefined);
  });

  test(`[CI-V2 ${mode}] profile budget rule (d): a budget stated in the FIRST message -> no budget question, search runs with it`, async () => {
    const calls = arrange(PROFILE_BUDGET, mode);
    llmDown();
    const r = await ask("tìm PT giảm mỡ thứ 2 4 6 giá 500k một buổi", `u-${randomUUID()}`);
    assert.equal(r!.blocks[0].type, "PT_RECOMMENDATIONS", r!.answer);
    assert.doesNotMatch(r!.answer, /Ngân sách của bạn cho PT/);
    assert.equal(calls[0].budgetVnd, 500_000);
    assert.equal(calls[0].budgetUnit, "SESSION");
  });

  test(`[CI-V2 ${mode}] profile budget rule: the program search (FIND_TRAINING_PROGRAM) never needs a budget`, async () => {
    arrange({ budgetVnd: null }, mode);
    let programSearched = 0;
    fitnessAgentDeps.tools.findTrainingPrograms = async (_i: any, p: any) => {
      programSearched += 1;
      return { programs: [{ id: "prog-1", name: "Program", goal: p.goal, daysPerWeek: 3, durationWeeks: 8, estimatedMinutes: 60, experienceLevel: "BEGINNER", focusMuscles: [], fingerprint: "fp-1", dataOrigin: "REAL", days: [] }], warnings: [] } as any;
    };
    const r = await ask("Gợi ý chương trình tập cho tôi", `u-${randomUUID()}`);
    assert.equal(r!.blocks[0].type, "PROGRAM_RECOMMENDATIONS", r!.answer);
    assert.equal(programSearched, 1);
    assert.doesNotMatch(r!.answer, /ngân sách/i);
  });
}
