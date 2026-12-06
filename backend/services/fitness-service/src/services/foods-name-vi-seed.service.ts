/**
 * Vietnamese display names for the whole USDA food catalog (2026-12-06, src/data/foods_name_vi.json).
 *
 * Each entry pins ONE existing `Food` row by fdcId and writes `name_vi` (+ `name_vi_normalized`, unaccented, for search).
 * `name` stays the USDA English name — keyword rules depend on it; what users see is `name_vi` (utils/localizeFood.ts).
 * The 75 curated everyday foods (everyday_foods.vi.json) carry their curated name here as well, so both agree.
 * Names were machine-translated (Amazon Nova Pro) from the USDA names, then rule-checked; no nutrition number is written.
 *
 * Idempotent: only rows whose value differs are updated; fdcIds missing from the database are reported, never invented.
 *
 * `rewriteUserData` (opt-in) also renames food text already stored from the English era: nutrition_logs.food_name equal
 * to a USDA name (optionally with the " (120g)" suffix the day log appends) -> name_vi. Logs have no food id, so this is the
 * only way they follow the catalog. (Program names are renamed by migration 20261206091000_nutrition_program_names_vi.)
 *
 * Two entry points, one implementation: prisma/seed_foods_name_vi.ts (CLI, local DBs) and the fitness jobs Lambda
 * (`{ "job": "seed-foods-name-vi" }`). The data lives under src/ so the build puts it into dist/.
 */
import type { PrismaClient } from "../generated/prisma";
import { normalizeVietnamese } from "../utils/normalizeVietnamese";
import data from "../data/foods_name_vi.json";

export interface FoodsNameViSeedResult {
  total: number;
  found: number;
  updated: number;
  missingFdcIds: number[];
  nutritionLogsRenamed?: number;
}

export function foodsNameViCatalog(): Array<{ fdcId: number; vi: string }> {
  const names = (data as { names: Record<string, string> }).names;
  return Object.entries(names)
    .map(([fdcId, vi]) => ({ fdcId: Number(fdcId), vi: String(vi).normalize("NFC").trim() }))
    .filter((e) => Number.isInteger(e.fdcId) && e.vi.length > 0);
}

const CHUNK = 1000;

export async function seedFoodsNameVi(
  prisma: PrismaClient,
  options: { rewriteUserData?: boolean } = {},
  entries: Array<{ fdcId: number; vi: string }> = foodsNameViCatalog(),
): Promise<FoodsNameViSeedResult> {
  let found = 0;
  let updated = 0;
  const missingFdcIds: number[] = [];
  for (let i = 0; i < entries.length; i += CHUNK) {
    const chunk = entries.slice(i, i + CHUNK);
    const ids = chunk.map((e) => e.fdcId);
    const existing = await prisma.food.findMany({ where: { fdcId: { in: ids } }, select: { fdcId: true } });
    const have = new Set(existing.map((r) => r.fdcId));
    found += have.size;
    for (const id of ids) if (!have.has(id)) missingFdcIds.push(id);
    const present = chunk.filter((e) => have.has(e.fdcId));
    if (!present.length) continue;
    updated += await prisma.$executeRawUnsafe(
      `UPDATE foods AS f SET name_vi = v.vi, name_vi_normalized = v.norm
         FROM unnest($1::int[], $2::text[], $3::text[]) AS v(fdc, vi, norm)
        WHERE f.fdc_id = v.fdc AND (f.name_vi IS DISTINCT FROM v.vi OR f.name_vi_normalized IS DISTINCT FROM v.norm)`,
      present.map((e) => e.fdcId),
      present.map((e) => e.vi),
      present.map((e) => normalizeVietnamese(e.vi)),
    );
  }

  const result: FoodsNameViSeedResult = { total: entries.length, found, updated, missingFdcIds };
  if (!options.rewriteUserData) return result;

  result.nutritionLogsRenamed = await prisma.$executeRawUnsafe(
    `UPDATE nutrition_logs AS l
        SET food_name = f.name_vi || COALESCE(substring(l.food_name from ' \\(\\d+(?:\\.\\d+)?g\\)$'), '')
       FROM foods AS f
      WHERE f.name_vi IS NOT NULL
        AND regexp_replace(l.food_name, ' \\(\\d+(?:\\.\\d+)?g\\)$', '') = f.name`,
  );

  return result;
}
