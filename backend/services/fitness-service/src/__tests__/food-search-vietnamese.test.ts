/**
 * AWS DEV regression 2026-12-06: matching translated names inside the main search (and ordering by them) pushed the
 * curated alias rows out of the 20 results, so the AI Coach grounded "ức gà luộc" on a chicken sandwich. The default
 * search must stay the English-name/alias result set in English-name order; `vietnamese: true` only appends.
 * BACKEND INTEGRATION — needs the isolated fitness test DB with foods.name_vi seeded.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../repositories/prisma";
import { foodRepository } from "../repositories/food.repository";
import { normalizeVietnamese } from "../utils/normalizeVietnamese";

const legacy = (q: string) => {
  const normalized = normalizeVietnamese(q);
  return prisma.food.findMany({
    where: { OR: [
      { name: { contains: q, mode: "insensitive" } },
      { aliases: { some: { OR: [{ alias: { contains: q, mode: "insensitive" } }, { aliasNormalized: { contains: normalized, mode: "insensitive" } }] } } },
    ] },
    take: 20, orderBy: { name: "asc" }, select: { id: true },
  });
};

test("default search = the English-name/alias rows in English-name order; vietnamese:true appends translated matches after them", async (t) => {
  const translated = await prisma.food.count({ where: { nameVi: { not: null } } });
  if (!translated) return t.skip("foods.name_vi is not seeded in this database");
  for (const q of ["ức gà", "chicken", "cá hồi", "trứng"]) {
    const old = (await legacy(q)).map((f) => f.id);
    const dflt = (await foodRepository.searchByName(q, 20)).map((f) => f.id);
    assert.deepEqual(dflt, old, `default search changed for "${q}"`);
    const vi = await foodRepository.searchByName(q, 20, { vietnamese: true });
    assert.deepEqual(vi.slice(0, old.length).map((f) => f.id), old, `vietnamese search must keep "${q}"'s original rows first`);
    assert.ok(vi.length <= 20);
    const n = normalizeVietnamese(q);
    for (const f of vi.slice(old.length)) {
      assert.ok(f.nameVi?.toLowerCase().includes(q.toLowerCase()) || f.nameViNormalized?.includes(n), `${f.nameVi} does not match "${q}"`);
    }
  }
  const salmon = await foodRepository.searchByName("cá hồi", 20, { vietnamese: true });
  assert.ok(salmon.length > 0, "a translated name finds foods that have no alias");
});

test.after(() => prisma.$disconnect());
