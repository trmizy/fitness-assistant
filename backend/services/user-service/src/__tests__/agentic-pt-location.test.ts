/**
 * AI Coach PT search location support (agentic-pt-location.ts + scorePT proximity). Pure-function tests — no database: place text
 * normalisation, nearest-location-per-PT selection, and how distance/overlap change the ranking the service returns
 * (it ranks with the shared scorePT). The SQL (ward/district resolution, haversine) is covered by agentic-fitness-location.test.ts
 * which needs a *_test database.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { scorePT, type AgentPreferences, type PTCandidate } from "@gym-coach/shared";
import { normalizePlaceText, pickNearestPerPt, stripAdminPrefix } from "../services/agentic-pt-location";

test("normalizePlaceText / stripAdminPrefix: accents, đ, admin prefixes", () => {
  assert.equal(normalizePlaceText("Quận Gò Vấp"), "quan go vap");
  assert.equal(normalizePlaceText("Phường  Đa Kao!"), "phuong da kao");
  assert.equal(stripAdminPrefix("quan go vap"), "go vap");
  assert.equal(stripAdminPrefix("thanh pho ho chi minh"), "ho chi minh");
  assert.equal(stripAdminPrefix("quan 7"), "7");
  assert.equal(stripAdminPrefix("go vap"), "go vap");
  assert.equal(stripAdminPrefix("phuong"), "phuong"); // a bare prefix word is not stripped to nothing
});

test("pickNearestPerPt: smallest known distance wins; unknown distance loses to a known one; first row wins with none", () => {
  const m = pickNearestPerPt([
    { ptUserId: "a", provinceCode: 79, label: "Quận 9", distanceKm: 12.3 },
    { ptUserId: "a", provinceCode: 79, label: "Gò Vấp", distanceKm: 1.2 },
    { ptUserId: "a", provinceCode: 1, label: "Hà Nội", distanceKm: null },
    { ptUserId: "b", provinceCode: 1, label: "Cầu Giấy", distanceKm: null },
    { ptUserId: "b", provinceCode: 1, label: "Đống Đa", distanceKm: null },
    { ptUserId: "c", provinceCode: 48, label: "Hải Châu", distanceKm: null },
    { ptUserId: "c", provinceCode: 48, label: "Sơn Trà", distanceKm: 3 },
  ]);
  assert.deepEqual(m.get("a")!.nearest, { label: "Gò Vấp", distanceKm: 1.2, provinceCode: 79 });
  assert.deepEqual(m.get("a")!.provinceCodes.sort(), [1, 79]);
  assert.deepEqual(m.get("b")!.nearest, { label: "Cầu Giấy", distanceKm: null, provinceCode: 1 });
  assert.deepEqual(m.get("c")!.nearest, { label: "Sơn Trà", distanceKm: 3, provinceCode: 48 });
});

const cand = (id: string, over: Partial<PTCandidate> = {}): PTCandidate => ({
  id, name: id, photoUrl: null, specialties: ["Giảm mỡ"], yearsExperience: null, languages: [], certificates: [],
  packages: [{ id: `${id}-p`, name: "p", price: 1_000_000, sessions: 8, sessionMinutes: 60, mode: "OFFLINE" }],
  availableDays: [1, 3, 5], availableSlots: 20, averageRating: null, reviewCount: 0, clientsStarted: 0, clientsCompleted: 0,
  cancellationRate: null, noShowRate: null, dataOrigin: "REAL",
  history: { count: 0, medianWeightChange: null, medianTrainingAdherence: null, medianNutritionAdherence: null, medianDurationWeeks: null, completionRate: null,
    dataOrigin: "REAL", similarityVersion: "x", note: "" }, ...over,
});
const prefs: AgentPreferences = { goal: "WEIGHT_LOSS", days: [1, 3, 5], budgetVnd: 2_000_000, demo: false };
// The exact ordering agenticFitnessService.candidates() applies: score desc, id asc.
const rank = (list: PTCandidate[], p: Parameters<typeof scorePT>[1] = prefs) =>
  list.map(c => ({ id: c.id, total: scorePT(c, p).total })).sort((x, y) => y.total - x.total || x.id.localeCompare(y.id)).map(x => x.id);

test("ranking: a near PT beats a far PT; partial day overlap is soft (ranked lower, not dropped)", () => {
  const list = [
    cand("far", { location: { label: "Quận 9", distanceKm: 28 } }),
    cand("near", { location: { label: "Gò Vấp", distanceKm: 1.5 } }),
    cand("near-partial", { location: { label: "Gò Vấp", distanceKm: 1.5 }, availableDays: [1] }),
  ];
  const order = rank(list);
  assert.equal(order[0], "near");
  assert.ok(order.includes("near-partial"), "a PT free on only 1 of 3 requested days is still returned");
  assert.ok(scorePT(list[2], prefs).total < scorePT(list[1], prefs).total);
});

test("ranking: ONLINE ignores distance; unknown distance is neutral", () => {
  const list = [cand("b", { location: { label: "x", distanceKm: 29 } }), cand("a", { location: { label: "y", distanceKm: 1 } })];
  assert.deepEqual(rank(list, { ...prefs, mode: "ONLINE" }), ["a", "b"]); // equal scores -> id order, distance not used
  assert.equal(scorePT(cand("n", { location: { label: "z", distanceKm: null } }), prefs).total, scorePT(cand("n"), prefs).total);
});

// ---- 2026-12-07: distance curve v3 + day-coverage preference -----------------------------------------------------------------------
import { orderByDayCoverage } from "../services/agentic-pt-location";

test("v3 ranking: a PT 0 km away beats one 5.3 km away when everything else is equal (was a 90 = 90 tie)", () => {
  const han = cand("han", { location: { label: "Gò Vấp", distanceKm: 0 } });
  const nam = cand("nam", { location: { label: "Quận 12", distanceKm: 5.3 } });
  assert.ok(scorePT(han, prefs).total > scorePT(nam, prefs).total, "even without a named place");
  const named = { ...prefs, placeText: "go vap" };
  const gapNamed = scorePT(han, named).total - scorePT(nam, named).total;
  const gapPlain = scorePT(han, prefs).total - scorePT(nam, prefs).total;
  assert.ok(gapNamed > gapPlain, `a named place weighs distance more: ${gapNamed} > ${gapPlain}`);
  assert.deepEqual(rank([nam, han], named), ["han", "nam"], "and the nearer PT is listed first even if it sorts later by id");
  assert.deepEqual(rank([cand("a-near", { location: { label: "x", distanceKm: 5.3 } }), cand("b-here", { location: { label: "y", distanceKm: 0 } })], named), ["b-here", "a-near"]);
});

test("v3 ranking: ONLINE still ignores distance even when a place was named", () => {
  const online = { ...prefs, mode: "ONLINE" as const, placeText: "go vap" };
  assert.equal(scorePT(cand("n", { location: { label: "x", distanceKm: 0 } }), online).total, scorePT(cand("f", { location: { label: "x", distanceKm: 40 } }), online).total);
});

test("v3 ranking: a named ward (wardCode) counts as a stated place too; the scoring version is bumped (v4)", () => {
  const withWard = { ...prefs, wardCode: 26743 };
  const near = cand("n", { location: { label: "x", distanceKm: 0 } }), far = cand("f", { location: { label: "x", distanceKm: 5.3 } });
  assert.ok(scorePT(near, withWard).total - scorePT(far, withWard).total > scorePT(near, prefs).total - scorePT(far, prefs).total);
  assert.equal(scorePT(near, prefs).scoringVersion, "compatibility-v4");
});

test("orderByDayCoverage: full-coverage PTs first, partial ones follow (ordering, never filtering), each group ranked", () => {
  const c = (id: string, matched: number, requested = 3) => ({ id, dayCoverage: { matched, requested } });
  const byId = <T extends { id: string }>(xs: T[]) => [...xs].sort((a, b) => a.id.localeCompare(b.id));
  assert.deepEqual(orderByDayCoverage([c("part", 2), c("full", 3), c("one", 1)], byId).map(x => x.id), ["full", "one", "part"]);
  assert.deepEqual(orderByDayCoverage([c("b", 3), c("a", 3)], byId).map(x => x.id), ["a", "b"]);
  assert.deepEqual(orderByDayCoverage([c("p2", 2), c("p1", 1)]).map(x => x.id), ["p2", "p1"], "nobody covers all -> partial kept in rank order");
  assert.deepEqual(orderByDayCoverage([c("part", 2), c("full", 3)]).map(x => x.id), ["full", "part"], "default rank keeps input order inside groups");
  assert.deepEqual(orderByDayCoverage([]), []);
  assert.deepEqual(orderByDayCoverage<{ id: string; dayCoverage?: { matched: number; requested: number } }>([{ id: "no-info" }, c("full", 3)]).map(x => x.id), ["full", "no-info"], "no-info candidate is never dropped, sits in the partial group");
});

// ---- 2026-12-07 v4: neutral proximity for a PT with no known distance, only when the client NAMED a place ----------------------------
import { FITNESS_SCORING } from "@gym-coach/shared";

const placed = { ...prefs, placeText: "go vap" };
const near0 = () => cand("near0", { location: { label: "Gò Vấp", distanceKm: 0 } });
const far20 = () => cand("far20", { location: { label: "Quận 9", distanceKm: 20 } });
const noLoc = () => cand("noloc"); // ONLINE-only PT / no training location
const nullDist = () => cand("nulldist", { location: { label: "Quận 3", distanceKm: null } });

test("v4 (a): named place, OFFLINE or unspecified mode: 0 km > no location > 20 km (by total)", () => {
  for (const p of [placed, { ...placed, mode: "OFFLINE" as const }]) {
    const t = (c: PTCandidate) => scorePT(c, p).total;
    assert.ok(t(near0()) > t(noLoc()), `${t(near0())} > ${t(noLoc())}`);
    assert.ok(t(noLoc()) > t(far20()), `${t(noLoc())} > ${t(far20())}`);
    assert.deepEqual(rank([far20(), noLoc(), near0()], p), ["near0", "noloc", "far20"]);
  }
  assert.equal(scorePT(noLoc(), placed).components.proximity, FITNESS_SCORING.unknownDistanceProximity);
  assert.equal(FITNESS_SCORING.unknownDistanceProximity, 0.5);
});

test("v4 (b): no place named -> exactly v3: a PT without distance has NO proximity term (and equals a PT scored without the dimension)", () => {
  assert.equal(scorePT(noLoc(), prefs).components.proximity, undefined);
  assert.equal(scorePT(nullDist(), prefs).components.proximity, undefined);
  assert.equal(scorePT(nullDist(), prefs).total, scorePT(noLoc(), prefs).total);
  // a PT with a real distance still has it
  assert.equal(scorePT(near0(), prefs).components.proximity, 1);
});

test("v4 (c): ONLINE + a named place -> nobody has a proximity term, whatever the distance", () => {
  const online = { ...placed, mode: "ONLINE" as const };
  for (const c of [near0(), far20(), noLoc(), nullDist()]) assert.equal(scorePT(c, online).components.proximity, undefined, c.id);
  assert.equal(scorePT(near0(), online).total, scorePT(far20(), online).total);
});

test("v4 (d): a PT with a location but distanceKm null (reference point not resolved) + named place gets the neutral 0.5", () => {
  assert.equal(scorePT(nullDist(), placed).components.proximity, 0.5);
  assert.equal(scorePT(nullDist(), placed).total, scorePT(noLoc(), placed).total);
  // wardCode counts as a named place too
  assert.equal(scorePT(noLoc(), { ...prefs, wardCode: 26743 }).components.proximity, 0.5);
});

test("v4 (e): the 8fb2331c case still holds — 0 km beats 5.3 km with and without a named place; version is compatibility-v4", () => {
  const han = cand("han", { location: { label: "Gò Vấp", distanceKm: 0 } }), nam = cand("nam", { location: { label: "Quận 12", distanceKm: 5.3 } });
  assert.ok(scorePT(han, prefs).total > scorePT(nam, prefs).total);
  assert.ok(scorePT(han, placed).total > scorePT(nam, placed).total);
  assert.equal(scorePT(han, placed).scoringVersion, "compatibility-v4");
});
