/**
 * Script audit chỉ đọc, dùng tạm: phân biệt user thật với user sinh ra từ E2E test (email dạng
 * `e2e-*@example.com`, theo fitnessassistant-playwright-e2e/fixtures/isolatedTestUser.ts) để audit khối lượng
 * lịch sử workout/nutrition của fitness-service không bị hiểu nhầm là lượng dùng thật.
 * Chạy trong container auth-service:
 *   npx tsx src/scripts/auditUserCounts.ts
 */
import { PrismaClient } from "../generated/prisma";

const prisma = new PrismaClient();

async function main() {
  const totalUsers = await prisma.user.count();
  const e2eTestUsers = await prisma.user.count({
    where: { email: { contains: "@example.com" } },
  });
  const e2ePrefixedUsers = await prisma.user.count({
    where: { email: { startsWith: "e2e-" } },
  });
  const sampleNonTestUsers = await prisma.user.findMany({
    where: { NOT: { email: { contains: "@example.com" } } },
    select: { id: true, email: true, createdAt: true },
    take: 10,
    orderBy: { createdAt: "asc" },
  });
  console.log(
    JSON.stringify(
      { totalUsers, e2eTestUsers, e2ePrefixedUsers, sampleNonTestUsers },
      null,
      2,
    ),
  );
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
