/**
 * Partner report 2026-12-06 (AI Coach PT card, "Lý do và bằng chứng"): (a) English "Not enough historical evidence." under the Vietnamese line,
 * (b) the "Mức phù hợp tổng thể … 82%" sentence twice, (c) the same certificate twice, (d) "Compatibility Score" in the opening sentence.
 * TEST FIXTURE: pure helpers + the REAL fitnessAgent.tryTurn -> buildAndPersistRecommendation path with the DB replaced by an in-memory fake and
 * the narrator replaced by the real deterministic claim renderer (the production fallback selection). No Postgres, no LLM, no network.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { prisma } from "../repositories/conversation.repository";
import { Prisma } from "../generated/prisma";
import { fitnessAgent, fitnessAgentDeps } from "../services/fitness-agent.service";
import { dedupeCertificates, localizeHistoryNote, uniqueStrings } from "../llm/recommendation_card_text";
import { buildClaimCatalog, buildDefaultSelection, renderNarrationFromClaims } from "../llm/recommendation_claims";

test("dedupeCertificates: same name+issuer collapses (case/space-insensitive), VERIFIED wins, order kept, different issuer kept", () => {
  const out = dedupeCertificates([
    { name: "ACE Certified Personal Trainer", issuer: "American Council on Exercise", verificationStatus: "PENDING" },
    { name: "NASM-CPT", issuer: "NASM", verificationStatus: "VERIFIED" },
    { name: " ace certified  personal trainer", issuer: "American Council on Exercise ", verificationStatus: "VERIFIED" },
    { name: "ACE Certified Personal Trainer", issuer: "Another Body", verificationStatus: "VERIFIED" },
  ]);
  assert.deepEqual(out.map((c) => `${c.name.trim()}|${c.issuer.trim()}|${c.verificationStatus}`), [
    "ace certified  personal trainer|American Council on Exercise|VERIFIED",
    "NASM-CPT|NASM|VERIFIED",
    "ACE Certified Personal Trainer|Another Body|VERIFIED",
  ]);
  assert.deepEqual(dedupeCertificates(undefined), []);
});

test("uniqueStrings: drops exact/normalised repeats and empties, keeps order", () => {
  assert.deepEqual(uniqueStrings(["A b.", "x", "a  B.", "", null, undefined, "x"]), ["A b.", "x"]);
});

test("localizeHistoryNote: count 0 -> empty note (UI already says 'Chưa đủ bằng chứng lịch sử.'); known English notes are translated; unknown English is dropped", () => {
  assert.equal(localizeHistoryNote({ count: 0, note: "Not enough historical evidence." }).note, "");
  assert.equal(localizeHistoryNote({ count: 0, note: "No sufficiently grounded program-template outcome cohort is available yet." }).note, "");
  assert.match(localizeHistoryNote({ count: 12, note: "Demo synthetic dataset; not evidence of real coaching effectiveness." }).note, /^Dữ liệu demo tổng hợp/);
  assert.match(localizeHistoryNote({ count: 12, note: "Observed association among similar clients; not a causal effect or guaranteed result." }).note, /không phải quan hệ nhân quả/);
  assert.equal(localizeHistoryNote({ count: 12, note: "Some brand new English sentence." }).note, "");
  assert.equal(localizeHistoryNote({ count: 12, note: "Đã là tiếng Việt." }).note, "Đã là tiếng Việt.");
  assert.equal(localizeHistoryNote({ count: 3, note: "Demo synthetic dataset; not evidence of real coaching effectiveness.", extra: 1 } as any).extra, 1, "other fields untouched");
});

test("claim catalog: duplicate certificate rows yield ONE CERTIFICATION claim", () => {
  const cert = { name: "ACE Certified Personal Trainer", issuer: "American Council on Exercise", verificationStatus: "VERIFIED" };
  const catalog = buildClaimCatalog({
    candidate: { id: "pt", name: "PT", specialties: [], availableDays: [], packages: [], reviewCount: 0, averageRating: null, certificates: [cert, { ...cert }], yearsExperience: "" },
    compatibility: { total: 82, components: {} }, history: { count: 0, dataOrigin: "REAL", medianTrainingAdherence: null, completionRate: null },
  } as any, []);
  assert.equal(catalog.filter((c) => c.type === "CERTIFICATION").length, 1);
});

// ---- real path ---------------------------------------------------------------------------------------------------------------------
type Row = Record<string, any>;
const workflowRows: Row[] = [];
const matches = (row: Row, where: Row = {}) => Object.entries(where).every(([k, v]) => {
  if (v && typeof v === "object" && "notIn" in v) return !(v as any).notIn.includes(row[k]);
  if (v && typeof v === "object" && ("gt" in v || "not" in v)) return true;
  return row[k] === v;
});
const workflowFake = {
  async create({ data }: { data: Row }) { const row = { id: randomUUID(), createdAt: new Date(), revision: 0, expectedSlot: null, pendingProfileUpdate: null, draftRef: null, ...data }; workflowRows.push(row); return row; },
  async findFirst({ where }: { where: Row }) { return [...workflowRows].reverse().find((r) => matches(r, where)) ?? null; },
  async findMany({ where }: { where: Row }) { return workflowRows.filter((r) => matches(r, where)); },
  async update({ where, data }: { where: Row; data: Row }) { const row = workflowRows.find((r) => r.id === where.id)!; Object.assign(row, data); return row; },
  async updateMany({ where, data }: { where: Row; data: Row }) { const hit = workflowRows.filter((r) => matches(r, where)); hit.forEach((r) => Object.assign(r, data)); return { count: hit.length }; },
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
const original = { ...fitnessAgentDeps.tools, narrate: fitnessAgentDeps.narrateRecommendations };
test.afterEach(() => { Object.assign(fitnessAgentDeps.tools, original); fitnessAgentDeps.narrateRecommendations = original.narrate; });

const CERT = { name: "ACE Certified Personal Trainer", issuer: "American Council on Exercise", verificationStatus: "VERIFIED" };
const ptWith = (id: string, history: Row) => ({ id, name: `PT ${id}`, photoUrl: null, specialties: ["Giảm mỡ"], yearsExperience: "3", languages: [], certificates: [CERT, { ...CERT }],
  packages: [{ id: "pk", name: "8 buổi", price: 2_000_000, sessions: 8, sessionMinutes: 60, mode: "OFFLINE" }],
  availableDays: [1, 3, 5], availableSlots: 10, averageRating: 4.5, reviewCount: 10, clientsStarted: 2, clientsCompleted: 1,
  cancellationRate: null, noShowRate: null, dataOrigin: "REAL",
  history: { count: 0, medianWeightChange: null, medianTrainingAdherence: null, medianNutritionAdherence: null, medianDurationWeeks: null, completionRate: null, dataOrigin: "REAL", similarityVersion: "x", note: "Not enough historical evidence.", ...history } });

test("REAL tryTurn path: PT card has no English history note, no repeated reason line, no repeated certificate, no 'Compatibility Score' in the answer", async () => {
  fitnessAgentDeps.tools.getUserFitnessContext = async () => ({
    profile: { goal: "WEIGHT_LOSS", experience: "BEGINNER", days: [1, 3, 5], sessionMinutes: 60, budgetVnd: null, reviewRequired: false, injuries: [], equipment: [], goalIntent: null },
    coach: { training_summary: {}, nutrition_summary: {} },
  } as any);
  fitnessAgentDeps.tools.findPTCandidates = async () => ({ candidates: [ptWith("pt-a", {}), ptWith("pt-b", { count: 12, completionRate: 0.5, medianTrainingAdherence: 0.7, dataOrigin: "SYNTHETIC", note: "Demo synthetic dataset; not evidence of real coaching effectiveness." })], truncated: false, historyAuditId: null }) as any;
  fitnessAgentDeps.tools.getScientificEvidence = () => [] as any;
  // The production fallback selection, rendered by the real claim renderer.
  fitnessAgentDeps.narrateRecommendations = async (inputs: any[], evidence: any[]) => ({
    usedFallback: true,
    narrations: inputs.map((i) => { const catalog = buildClaimCatalog(i, evidence); return renderNarrationFromClaims(i.candidate.id, catalog, buildDefaultSelection(catalog)); }),
  }) as any;

  const r = await fitnessAgent.tryTurn("Tim PT giam mo, ngan sach 3 trieu", { userId: `u-${randomUUID()}` } as any, "s");
  assert.equal(r!.blocks[0].type, "PT_RECOMMENDATIONS", `got: ${r!.answer}`);
  assert.ok(!/Compatibility Score/i.test(r!.answer), r!.answer);
  assert.match(r!.answer, /Mức phù hợp/);

  const cards = (r!.blocks[0] as any).candidates as any[];
  assert.equal(cards.length, 2);
  for (const c of cards) {
    const text = JSON.stringify([c.why, c.history, c.narration?.uncertainty]);
    assert.ok(!/[A-Za-z]{3,} [a-z]+ [a-z]+ evidence|Not enough historical|Demo synthetic|Observed association/.test(text), `English leaked: ${text}`);
    assert.equal(c.why.filter((w: string) => /^Mức phù hợp tổng thể/.test(w)).length, 1, `compatibility line must appear once: ${JSON.stringify(c.why)}`);
    assert.equal(new Set(c.why).size, c.why.length, "no repeated reason");
    assert.equal(c.certificates.length, 1, "certificate listed once");
    assert.ok(c.why.filter((w: string) => /chứng chỉ đã xác minh/.test(w)).length <= 1, "at most one certificate sentence (the 5-line cap may cut it)");
    assert.equal(c.compatibility.total >= 0, true, "scoring untouched");
  }
  assert.equal(cards.find((c) => c.id === "pt-a").history.note, "", "count 0 -> UI shows the Vietnamese line, note is empty");
  assert.match(cards.find((c) => c.id === "pt-b").history.note, /^Dữ liệu demo tổng hợp/);
});

// ---- 2026-12-07: partial day match is stated; no raw route path in the "no PT" answer ------------------------------------------------
import { partialDaysAnswerNote, partialDaysLabel } from "../llm/recommendation_card_text";

test("partialDaysLabel / partialDaysAnswerNote", () => {
  assert.equal(partialDaysLabel({ matched: 2, requested: 3 }), "Chỉ khớp 2/3 ngày bạn chọn.");
  assert.equal(partialDaysLabel({ matched: 3, requested: 3 }), null);
  assert.equal(partialDaysLabel(undefined), null);
  assert.match(partialDaysAnswerNote([{ dayCoverage: { matched: 1, requested: 3 } }, { dayCoverage: { matched: 2, requested: 3 } }])!, /chưa có PT nào có lịch trống đủ/i);
  assert.equal(partialDaysAnswerNote([{ dayCoverage: { matched: 1, requested: 3 } }, { dayCoverage: { matched: 3, requested: 3 } }]), null, "a full-coverage card means no caveat for the list");
  assert.equal(partialDaysAnswerNote([]), null);
});

function arrangeTurn(candidates: unknown[]) {
  fitnessAgentDeps.tools.getUserFitnessContext = async () => ({
    profile: { goal: "WEIGHT_LOSS", experience: "BEGINNER", days: [1, 3, 5], sessionMinutes: 60, budgetVnd: null, reviewRequired: false, injuries: [], equipment: [], goalIntent: null },
    coach: { training_summary: {}, nutrition_summary: {} },
  } as any);
  fitnessAgentDeps.tools.findPTCandidates = async () => ({ candidates, truncated: false, historyAuditId: null }) as any;
  fitnessAgentDeps.tools.getScientificEvidence = () => [] as any;
  fitnessAgentDeps.narrateRecommendations = async () => ({ narrations: [], usedFallback: true }) as any;
}

test("REAL tryTurn path: partial-day PTs say 'Chỉ khớp X/Y ngày bạn chọn.' on the card and in the answer", async () => {
  arrangeTurn([{ ...ptWith("pt-p", {}), dayCoverage: { matched: 2, requested: 3 } }, { ...ptWith("pt-q", {}), dayCoverage: { matched: 1, requested: 3 } }]);
  const r = await fitnessAgent.tryTurn("Tim PT giam mo, ngan sach 3 trieu", { userId: `u-${randomUUID()}` } as any, "s");
  const cards = (r!.blocks[0] as any).candidates as any[];
  assert.ok(cards.find((c) => c.id === "pt-p").why.includes("Chỉ khớp 2/3 ngày bạn chọn."));
  assert.ok(cards.find((c) => c.id === "pt-q").why.includes("Chỉ khớp 1/3 ngày bạn chọn."));
  assert.match(r!.answer, /chưa có PT nào có lịch trống đủ tất cả các ngày/i);
});

test("REAL tryTurn path: full-coverage PTs get no caveat; the empty answer has no raw '/client/...' path", async () => {
  arrangeTurn([{ ...ptWith("pt-f", {}), dayCoverage: { matched: 3, requested: 3 } }]);
  const ok = await fitnessAgent.tryTurn("Tim PT giam mo, ngan sach 3 trieu", { userId: `u-${randomUUID()}` } as any, "s");
  assert.ok(!/Chỉ khớp/.test(JSON.stringify((ok!.blocks[0] as any).candidates[0].why)));
  assert.ok(!/chưa có PT nào có lịch trống đủ/i.test(ok!.answer));

  arrangeTurn([]);
  const none = await fitnessAgent.tryTurn("Tim PT giam mo, ngan sach 3 trieu", { userId: `u-${randomUUID()}` } as any, "s");
  assert.match(none!.answer, /mục \*\*Huấn luyện viên\*\* của ứng dụng/);
  assert.ok(!/\/client\//.test(none!.answer), none!.answer);
});

// ---- 2026-12-07 v4: the neutral 0.5 proximity must never become a "near you" sentence ---------------------------------------------------
test("v4 (f): a PT with no known distance gets no 'gần / cùng khu vực' wording — claims carry no location claim at all", () => {
  const noLocation = { id: "pt-x", name: "PT X", specialties: [], availableDays: [1, 3, 5], packages: [{ price: 1_000_000 }], reviewCount: 10, averageRating: 4.5, certificates: [], yearsExperience: "3" };
  const input = {
    candidate: noLocation,
    compatibility: { total: 70, scoringVersion: "compatibility-v4", components: { goal: 1, schedule: 1, budget: 1, reputation: 0.9, proximity: 0.5 } },
    history: { count: 0, dataOrigin: "REAL", medianTrainingAdherence: null, completionRate: null },
  } as any;
  const catalog = buildClaimCatalog(input, []);
  assert.ok(!catalog.some((c) => /LOCATION|PROXIMITY|DISTANCE/i.test(c.type) || /LOCATION|PROXIMITY|DISTANCE/i.test(c.id)), "no claim type derives from proximity");
  const n = renderNarrationFromClaims("pt-x", catalog, buildDefaultSelection(catalog));
  const text = JSON.stringify(n);
  assert.ok(!/gần|cùng khu vực|khu vực|quanh|km\b/i.test(text), `no proximity wording: ${text}`);
});

test("v4 (f, real tryTurn): a no-location PT scored with a named place shows no distance/nearness text on its card", async () => {
  fitnessAgentDeps.tools.getUserFitnessContext = async () => ({
    profile: { goal: "WEIGHT_LOSS", experience: "BEGINNER", days: [1, 3, 5], sessionMinutes: 60, budgetVnd: null, reviewRequired: false, injuries: [], equipment: [], goalIntent: null },
    coach: { training_summary: {}, nutrition_summary: {} },
  } as any);
  fitnessAgentDeps.tools.findPTCandidates = async () => ({ candidates: [ptWith("pt-nl", {})], truncated: false, historyAuditId: null }) as any;
  fitnessAgentDeps.tools.getScientificEvidence = () => [] as any;
  fitnessAgentDeps.narrateRecommendations = async (inputs: any[], evidence: any[]) => ({
    usedFallback: true,
    narrations: inputs.map((i) => { const catalog = buildClaimCatalog(i, evidence); return renderNarrationFromClaims(i.candidate.id, catalog, buildDefaultSelection(catalog)); }),
  }) as any;
  const r = await fitnessAgent.tryTurn("Tim PT giam mo o Go Vap, ngan sach 3 trieu", { userId: `u-${randomUUID()}` } as any, "s");
  const card = (r!.blocks[0] as any).candidates[0];
  assert.equal(card.compatibility.components.proximity, 0.5, "scored with the neutral term");
  assert.equal(card.compatibility.scoringVersion, "compatibility-v4");
  assert.equal(card.location, undefined);
  assert.ok(!/gần|cùng khu vực|quanh|\bkm\b/i.test(JSON.stringify([card.why, card.narration])), JSON.stringify(card.why));
});
