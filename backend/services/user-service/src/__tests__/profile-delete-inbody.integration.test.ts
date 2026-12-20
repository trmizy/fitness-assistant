import { guardedTest as dbTest } from "./test-db-guard"; // chỉ chạy trên database có tên kết thúc bằng _test
import assert from "node:assert/strict";
import axios from "axios";
import { randomUUID } from "node:crypto";
import { prisma } from "../repositories/profile.repository";
import { profileService } from "../services/profile.service";

/**
 * "Xoá dữ liệu hồ sơ": người thường bị xoá UserProfile + InBody; PT/người nộp hồ sơ PT giữ dòng UserProfile (cùng PTApplication, gói), chỉ bị xoá
 * InBody/ClientJourney/AgentContractDraft và đưa cột cá nhân về mặc định - trong một transaction thật của Postgres.
 * BACKEND INTEGRATION trên database cô lập `*_test` (service gọi repository thật). Lời gọi dọn dẹp AI qua HTTP bị thay bằng stub (TEST FIXTURE).
 * CHƯA ĐƯỢC CHẠY trong phiên viết ra nó (Docker tắt): chạy bằng `pnpm --filter user-service test` với TEST_DATABASE_URL trỏ postgres-test.
 */
const created: string[] = [];
const origAxiosDelete = axios.delete;
let aiCalls: string[] = [];

async function seed(userId: string, opts: { inbody?: number; application?: string; isPT?: boolean; journey?: boolean; draft?: boolean } = {}) {
  created.push(userId);
  const profile = await prisma.userProfile.create({
    data: {
      userId, firstName: "Ten", lastName: "Giu", isPT: opts.isPT ?? false, specialties: ["yoga"], gymId: "gym-1", heightCm: 170, currentWeight: 65, startingWeight: 70,
      injuries: ["knee"], goal: "WEIGHT_LOSS", hasCompletedOnboarding: true, goalIntent: { a: 1 }, unitSystem: "imperial", sessionDurationMinutes: 45,
    },
  });
  for (let i = 0; i < (opts.inbody ?? 0); i++) {
    const day = new Date(Date.UTC(2026, 0, 1 + i));
    await prisma.inBodyEntry.create({ data: { userId, date: day, dateOnly: day, weight: 70 + i, bodyFat: 14, muscleMass: 30 } });
  }
  if (opts.application) await prisma.pTApplication.create({ data: { userProfileId: profile.id, status: opts.application as any, submittedAt: new Date() } });
  if (opts.journey) await prisma.clientJourney.create({ data: { userId, goal: "WEIGHT_LOSS", experience: "BEGINNER", baselineWeight: 70, trainingDays: 3, sessionMinutes: 60, durationWeeks: 8, sessionsPrescribed: 24 } });
  if (opts.draft) await prisma.agentContractDraft.create({ data: { userId, ptId: "pt-x", packageId: "pk-x", snapshot: {}, expiresAt: new Date(Date.now() + 86_400_000) } });
  return profile;
}

dbTest.beforeEach(() => {
  aiCalls = [];
  (axios as any).delete = async (url: string) => { aiCalls.push(url); return {}; };
});
dbTest.after(async () => {
  axios.delete = origAxiosDelete;
  await prisma.agentContractDraft.deleteMany({ where: { userId: { in: created } } });
  await prisma.clientJourney.deleteMany({ where: { userId: { in: created } } });
  await prisma.inBodyEntry.deleteMany({ where: { userId: { in: created } } });
  await prisma.pTServicePackage.deleteMany({ where: { ptUserId: { in: created } } });
  await prisma.pTApplication.deleteMany({ where: { userProfile: { userId: { in: created } } } });
  await prisma.userProfile.deleteMany({ where: { userId: { in: created } } });
  await prisma.$disconnect();
});

dbTest("người thường: xoá hồ sơ + InBody + journey + draft của mình, không đụng user khác", async () => {
  const me = randomUUID();
  const other = randomUUID();
  await seed(me, { inbody: 2, journey: true, draft: true });
  await seed(other, { inbody: 1, journey: true, draft: true });
  await profileService.deleteProfile(me);
  assert.equal(await prisma.userProfile.count({ where: { userId: me } }), 0);
  assert.equal(await prisma.inBodyEntry.count({ where: { userId: me } }), 0);
  assert.equal(await prisma.clientJourney.count({ where: { userId: me } }), 0);
  assert.equal(await prisma.agentContractDraft.count({ where: { userId: me } }), 0);
  assert.equal(await prisma.userProfile.count({ where: { userId: other } }), 1);
  assert.equal(await prisma.inBodyEntry.count({ where: { userId: other } }), 1);
  assert.equal(await prisma.clientJourney.count({ where: { userId: other } }), 1);
  assert.equal(await prisma.agentContractDraft.count({ where: { userId: other } }), 1);
});

dbTest("PT đã duyệt: giữ UserProfile + PTApplication + gói; xoá InBody/journey/draft; reset cột cá nhân; không 500", async () => {
  const pt = randomUUID();
  await seed(pt, { inbody: 2, application: "APPROVED", isPT: true, journey: true, draft: true });
  await prisma.pTServicePackage.create({ data: { ptUserId: pt, name: "10 buổi", sessionCount: 10, price: 1_000_000, sessionMode: "OFFLINE", sessionDurationMinutes: 60, isActive: true } });
  const res = await profileService.deleteProfile(pt);
  assert.equal(res.message, "Profile deleted successfully");
  const p = await prisma.userProfile.findUniqueOrThrow({ where: { userId: pt }, include: { ptApplication: true } });
  assert.equal(p.ptApplication?.status, "APPROVED");
  assert.equal(p.isPT, true);
  assert.equal(p.firstName, "Ten");
  assert.deepEqual(p.specialties, ["yoga"]);
  assert.equal(p.gymId, "gym-1");
  assert.equal(p.sessionDurationMinutes, 45);
  assert.equal(p.heightCm, null);
  assert.equal(p.currentWeight, null);
  assert.equal(p.startingWeight, null);
  assert.equal(p.goal, null);
  assert.deepEqual(p.injuries, []);
  assert.equal(p.goalIntent, null);
  assert.equal(p.hasCompletedOnboarding, false);
  assert.equal(p.unitSystem, "metric");
  assert.equal(await prisma.pTServicePackage.count({ where: { ptUserId: pt } }), 1);
  assert.equal(await prisma.inBodyEntry.count({ where: { userId: pt } }), 0);
  assert.equal(await prisma.clientJourney.count({ where: { userId: pt } }), 0);
  assert.equal(await prisma.agentContractDraft.count({ where: { userId: pt } }), 0);
});

dbTest("người nộp hồ sơ PT bị REJECTED (chưa là PT): giữ UserProfile, xoá InBody", async () => {
  const me = randomUUID();
  await seed(me, { inbody: 1, application: "REJECTED" });
  await profileService.deleteProfile(me);
  assert.equal(await prisma.userProfile.count({ where: { userId: me } }), 1);
  assert.equal(await prisma.pTApplication.count({ where: { userProfile: { userId: me } } }), 1);
  assert.equal(await prisma.inBodyEntry.count({ where: { userId: me } }), 0);
});

dbTest("không có profile: lỗi như cũ và InBody của user KHÔNG bị xoá (rollback thật), không dọn AI", async () => {
  const me = randomUUID();
  created.push(me);
  const day = new Date(Date.UTC(2026, 0, 1));
  await prisma.inBodyEntry.create({ data: { userId: me, date: day, dateOnly: day, weight: 70, bodyFat: 14, muscleMass: 30 } });
  await assert.rejects(() => profileService.deleteProfile(me), (e: any) => e?.code === "P2025");
  assert.equal(await prisma.inBodyEntry.count({ where: { userId: me } }), 1);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(aiCalls, []);
});
