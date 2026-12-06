/**
 * CLI entry for the catalog's Vietnamese display names (logic + data: src/services/foods-name-vi-seed.service.ts,
 * src/data/foods_name_vi.json). On AWS the same function runs as the fitness jobs Lambda job "seed-foods-name-vi".
 * Usage (from backend/services/fitness-service):
 *   DATABASE_URL=... node node_modules/tsx/dist/cli.mjs prisma/seed_foods_name_vi.ts [--rewrite-user-data]
 * An fdcId missing from the database is reported (count + first ids); it is not an error for partial catalogs.
 */
import { PrismaClient } from "../src/generated/prisma";
import { seedFoodsNameVi } from "../src/services/foods-name-vi-seed.service";

const prisma = new PrismaClient();
const rewriteUserData = process.argv.includes("--rewrite-user-data");

seedFoodsNameVi(prisma, { rewriteUserData })
  .then((r) => {
    console.log(`[foods-name-vi] ${r.found}/${r.total} rows found · updated ${r.updated}` +
      (rewriteUserData ? ` · nutrition logs renamed ${r.nutritionLogsRenamed}` : ""));
    if (r.missingFdcIds.length) console.warn(`[foods-name-vi] ${r.missingFdcIds.length} fdcId not in this database, e.g. ${r.missingFdcIds.slice(0, 10).join(", ")}`);
  })
  .catch((err) => { console.error(err); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
