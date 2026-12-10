/**
 * REAL BROWSER complaint (DEV, 2026-12-09): "Tìm PT phù hợp với mình" filtered by the profile budget without saying so, found
 * nothing and only answered "Chưa có lựa chọn phù hợp". Drives the REAL fitnessAgent.tryTurn path with the DB replaced by an
 * in-memory fake and findPTCandidates stubbed with a small filter (TEST FIXTURE): no Postgres, no model.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { prisma } from "../repositories/conversation.repository";
import { Prisma } from "../generated/prisma";
import { fitnessAgent, fitnessAgentDeps } from "../services/fitness-agent.service";
import { parseConstraintPhrase } from "../services/fitness-agent-intent";
import { explainEmptyPtSearch, NO_CAP_BUDGET_VND } from "../services/pt-search-explain";

type Row = Record<string, any>;
const workflowRows: Row[] = [];
const recommendationRows: Row[] = [];
const matches = (row: Row, where: Row = {}) => Object.entries(where).every(([k, v]) => {
  if (v && typeof v === "object" && "notIn" in v) return !(v as any).notIn.includes(row[k]);
  if (v && typeof v === "object" && ("gt" in v || "not" in v)) return true;
  return row[k] === v;
});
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
const genericFake = (extra: Record<string, unknown> = {}) => new Proxy(extra, {
  get: (t, name: string) => (name in t ? (t as any)[name] : name === "findMany" ? async () => [] : name === "count" ? async () => 0
    : name === "create" || name === "upsert" ? async (a: any) => ({ id: randomUUID(), ...(a?.data ?? {}) }) : name === "updateMany" || name === "deleteMany" ? async () => ({ count: 0 }) : async () => null),
});
for (const model of Object.values(Prisma.ModelName) as string[]) {
  const key = model.charAt(0).toLowerCase() + model.slice(1);
  const fake = key === "agentWorkflowSession" ? workflowFake
    : key === "chatSession" ? genericFake({ findFirst: async () => ({ id: "s" }) })
    : key === "fitnessRecommendation" ? genericFake({
        create: async ({ data }: { data: Row }) => { recommendationRows.push(data); return data; },
        findFirst: async ({ where }: { where: Row }) => [...recommendationRows].reverse().find((r) => r.userId === where.userId && r.sessionId === where.sessionId) ?? null,
      })
    : genericFake();
  Object.defineProperty(prisma, key, { value: fake, configurable: true });
}

const candidate = (id: string, price: number, availableDays: number[], sessionMinutes = 60, mode = "OFFLINE") => ({
  id, name: id, photoUrl: null, specialties: ["Giảm mỡ"], yearsExperience: 3, languages: [], certificates: [],
  packages: [{ id: `${id}-pk`, name: "8 buổi", price, sessions: 8, sessionMinutes, mode }],
  availableDays, availableSlots: 10, averageRating: 4.5, reviewCount: 3, clientsStarted: 2, clientsCompleted: 1,
  cancellationRate: null, noShowRate: null, dataOrigin: "REAL",
  history: { count: 0, medianWeightChange: null, medianTrainingAdherence: null, medianNutritionAdherence: null, medianDurationWeeks: null, completionRate: null, dataOrigin: "REAL", similarityVersion: "x", note: "" },
});

const original = { ...fitnessAgentDeps.tools, narrate: fitnessAgentDeps.narrateRecommendations };
test.afterEach(() => { delete process.env.CONVERSATIONAL_INTELLIGENCE_V2; Object.assign(fitnessAgentDeps.tools, original); fitnessAgentDeps.narrateRecommendations = original.narrate; });

function arrange(profile: Record<string, unknown>, pts: ReturnType<typeof candidate>[], mode: "off" | "on") {
  process.env.CONVERSATIONAL_INTELLIGENCE_V2 = mode;
  const calls: any[] = [];
  fitnessAgentDeps.tools.getUserFitnessContext = async () => ({
    profile: { goal: "WEIGHT_LOSS", experience: "BEGINNER", days: [3, 6], sessionMinutes: 60, budgetVnd: 600_000, reviewRequired: false, injuries: [], equipment: [], goalIntent: null, ...profile },
    coach: { training_summary: {}, nutrition_summary: {} },
  } as any);
  fitnessAgentDeps.tools.findPTCandidates = async (_i: any, p: any) => {
    calls.push(p);
    const found = pts.map((pt) => ({
      ...pt,
      availableDays: pt.availableDays.filter((d) => p.days.includes(d)),
      packages: pt.packages.filter((k) => (!p.budgetVnd || k.price <= p.budgetVnd) && k.sessionMinutes <= p.sessionMinutes && (!p.mode || k.mode === p.mode)),
    })).filter((pt) => pt.availableDays.length && pt.packages.length);
    return { candidates: found, truncated: false, historyAuditId: "a", reference: null } as any;
  };
  fitnessAgentDeps.tools.getScientificEvidence = () => [] as any;
  fitnessAgentDeps.narrateRecommendations = async () => ({ narrations: [], usedFallback: true }) as any;
  return calls;
}
const ask = (q: string, userId: string) => fitnessAgent.tryTurn(q, { userId } as any, "s");
const suggestion = (answer: string) => answer.match(/"(Tìm PT[^"]*)"/)![1];
const INTERNAL_NAMES = /budgetVnd|ptBudgetVnd|sessionMinutes|placeText|WEIGHT_LOSS|MUSCLE_GAIN|OFFLINE|ONLINE|NO_CAP/;

for (const mode of ["off", "on"] as const) {
  test(`[CI-V2 ${mode}] empty result lists every condition with its source and the budget as the blocker; the suggested sentence then finds PTs`, async () => {
    const calls = arrange({}, [candidate("pt-a", 920_000, [3, 6]), candidate("pt-b", 1_500_000, [6])], mode);
    const userId = `u-${randomUUID()}`;
    // Quy tắc sản phẩm: ngân sách KHÔNG lấy từ hồ sơ (profile 600k bị bỏ qua) nên người dùng phải nói; mục tiêu/ngày vẫn từ hồ sơ.
    const empty = await ask("Tìm PT phù hợp với mình, ngân sách tối đa 600k cả gói", userId);
    const a = empty!.answer;
    assert.match(a, /Mục tiêu: giảm mỡ \(lấy từ hồ sơ của bạn\)/);
    assert.match(a, /Ngân sách: tối đa 600\.000đ\/gói \(bạn đã nói\)/);
    assert.match(a, /Ngày tập: T4, T7 \(lấy từ hồ sơ của bạn\)/);
    assert.match(a, /Mỗi buổi: tối đa 60 phút/);
    assert.match(a, /Vướng nhất là \*\*ngân sách\*\*: gói phù hợp rẻ nhất mình thấy là 920\.000đ/);
    assert.equal(suggestion(a), "Tìm PT ngân sách 920k");
    assert.doesNotMatch(a, INTERNAL_NAMES);

    calls.length = 0;
    const found = await ask(suggestion(a), userId);
    assert.equal(calls[0].budgetVnd, 920_000, `got: ${found!.answer}`);
    assert.equal((found!.blocks[0] as any).candidates.length, 1);
    assert.match(found!.answer, /^Mình dùng mục tiêu giảm mỡ và lịch T4, T7 trong hồ sơ của bạn/, "the budget is no longer from the profile");
  });

  test(`[CI-V2 ${mode}] results that rely on the profile say so up front; a fully stated search does not`, async () => {
    arrange({ budgetVnd: 2_000_000 }, [candidate("pt-a", 920_000, [1, 3, 6])], mode);
    // Quy tắc sản phẩm: ngân sách trong hồ sơ (2 triệu) KHÔNG được dùng: không nói thì AI hỏi, chưa tìm.
    const asked = await ask("Tìm PT phù hợp với mình", `u-${randomUUID()}`);
    assert.equal(asked!.blocks[0].type, "WORKFLOW_MISSING_DATA", asked!.answer);
    const fromProfile = await ask("Tìm PT phù hợp với mình, ngân sách 2 triệu cả gói", `u-${randomUUID()}`);
    assert.match(fromProfile!.answer, /^Mình dùng mục tiêu giảm mỡ và lịch T4, T7 trong hồ sơ của bạn — muốn đổi thì cứ nói\./);
    assert.doesNotMatch(fromProfile!.answer, /ngân sách 2\.000\.000đ trong hồ sơ/);
    assert.doesNotMatch(fromProfile!.answer, INTERNAL_NAMES);

    const stated = await ask("Tìm PT giảm mỡ, 3 triệu, tập T2 T4", `u-${randomUUID()}`);
    assert.match(stated!.answer, /^Đây là các lựa chọn/, stated!.answer);
  });
}

test("stated values are labelled as said by the user; a day blocker suggests the days the PTs are free", async () => {
  arrange({ days: [], budgetVnd: null }, [candidate("pt-a", 920_000, [1])], "off");
  const empty = await ask("Tìm PT giảm mỡ, 3 triệu, tập T4 T7", `u-${randomUUID()}`);
  assert.match(empty!.answer, /Ngân sách: tối đa 3\.000\.000đ\/gói \(bạn đã nói\)/);
  assert.match(empty!.answer, /Ngày tập: T4, T7 \(bạn đã nói\)/);
  assert.match(empty!.answer, /Vướng nhất là \*\*ngày tập\*\*/);
  assert.deepEqual(parseConstraintPhrase(suggestion(empty!.answer)).days, [1, 3, 6]);
});

test("'không giới hạn' sends no budget and the empty answer says there is no limit", async () => {
  const calls = arrange({ budgetVnd: null }, [candidate("pt-a", 9_000_000, [3])], "off");
  const userId = `u-${randomUUID()}`;
  await ask("Tìm PT phù hợp với mình", userId); // asks the budget
  const r = await ask("không giới hạn", userId);
  assert.equal(calls[0].budgetVnd, undefined, r!.answer);
  assert.equal((r!.blocks[0] as any).candidates.length, 1);

  arrange({ budgetVnd: null }, [], "off");
  const other = `u-${randomUUID()}`;
  await ask("Tìm PT phù hợp với mình", other);
  const none = await ask("không giới hạn", other);
  assert.match(none!.answer, /Ngân sách: không giới hạn \(bạn đã nói\)/);
});

test("every suggested sentence is read back by the parser; a failing probe never breaks the answer", async () => {
  const prefs = { goal: "WEIGHT_LOSS" as const, days: [3], sessionMinutes: 60, budgetVnd: 600_000, demo: false };
  const origins = { stated: new Set<string>(), profile: {}, noBudgetCap: false };
  for (const price of [920_000, 995_000, 1_250_000, 2_000_000, 12_340_000]) {
    const answer = await explainEmptyPtSearch(prefs, origins, null, async (p) => ({
      candidates: p.budgetVnd === NO_CAP_BUDGET_VND ? [candidate("pt", price, [3]) as any] : [],
    }));
    assert.equal(parseConstraintPhrase(suggestion(answer)).budgetVnd, Math.ceil(price / 10_000) * 10_000, suggestion(answer));
  }
  const longer = await explainEmptyPtSearch(prefs, origins, null, async (p) => ({
    candidates: p.sessionMinutes === 180 ? [candidate("pt", 500_000, [3], 90) as any] : [],
  }));
  assert.equal(parseConstraintPhrase(suggestion(longer)).sessionMinutes, 90);
  const online = await explainEmptyPtSearch(prefs, origins, { source: "PROFILE", label: "Gò Vấp" }, async (p) => ({
    candidates: p.mode === "ONLINE" ? [candidate("pt", 500_000, [3], 60, "ONLINE") as any] : [],
  }));
  assert.match(online, /Khu vực: Gò Vấp \(lấy từ hồ sơ của bạn\)/);
  assert.equal(parseConstraintPhrase(suggestion(online)).mode, "ONLINE");

  const broken = await explainEmptyPtSearch(prefs, origins, null, async () => { throw new Error("user-service down"); });
  assert.match(broken, /Chưa có PT nào khớp/);
  assert.match(broken, /Nới riêng từng điều kiện vẫn chưa có/);
});
