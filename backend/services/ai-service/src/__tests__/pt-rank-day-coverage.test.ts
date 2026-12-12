import test from "node:test";
import assert from "node:assert/strict";
import { comparePtRank, hasFullDayCoverage } from "../services/pt-ranking";

const r = (id: string, total: number, cov?: [number, number]) => ({ pt: { id, ...(cov ? { dayCoverage: { matched: cov[0], requested: cov[1] } } : {}) }, compatibility: { total } });
const order = (xs: ReturnType<typeof r>[]) => [...xs].sort(comparePtRank).map(x => x.pt.id);

test("a lower-score full-coverage PT outranks a higher-score partial PT", () => {
  assert.deepEqual(order([r("partial", 90, [2, 3]), r("full", 60, [3, 3]), r("nocov", 95)]), ["full", "nocov", "partial"]);
});
test("order is score desc then id when all are full (unchanged behaviour)", () => {
  assert.deepEqual(order([r("b", 70, [3, 3]), r("c", 80, [3, 3]), r("a", 70, [3, 3])]), ["c", "a", "b"]);
});
test("missing dayCoverage counts as non-full", () => {
  assert.equal(hasFullDayCoverage({}), false);
  assert.equal(hasFullDayCoverage({ dayCoverage: { matched: 3, requested: 3 } }), true);
});
