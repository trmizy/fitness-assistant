import { guardedTest as dbTest } from "./test-db-guard"; // chỉ chạy trên database có tên kết thúc bằng _test
import assert from "node:assert/strict";
import axios from "axios";
import { randomUUID } from "node:crypto";
import { prisma } from "../repositories/profile.repository";
import { profileService } from "../services/profile.service";

/**
 * "Xoá dữ liệu hồ sơ" xoá UserProfile VÀ mọi InBodyEntry của user, trong một transaction thật của Postgres.
 * BACKEND INTEGRATION trên database cô lập `*_test` (service gọi repository thật). Lời gọi dọn dẹp AI qua HTTP bị thay bằng stub (TEST FIXTURE).
 * Chưa được chạy trong phiên viết ra nó (Docker tắt): chạy bằng `pnpm --filter user-service test` với TEST_DATABASE_URL trỏ postgres-test.
 */
const created: string[] = [];
const origAxiosDelete = axios.delete;
let aiCalls: string[] = [];

async function seed(userId: string, inbodyDays: number) {
  created.push(userId);
  await prisma.userProfile.create({ data: { userId } });
  for (let i = 0; i < inbodyDays; i++) {
    const day = new Date(Date.UTC(2026, 0, 1 + i));
    await prisma.inBodyEntry.create({ data: { userId, date: day, dateOnly: day, weight: 70 + i, bodyFat: 14, muscleMass: 30 } });
  }
}

dbTest.beforeEach(() => {
  aiCalls = [];
  (axios as any).delete = async (url: string) => { aiCalls.push(url); return {}; };
});
dbTest.after(async () => {
  axios.delete = origAxiosDelete;
  await prisma.inBodyEntry.deleteMany({ where: { userId: { in: created } } });
  await prisma.userProfile.deleteMany({ where: { userId: { in: created } } });
  await prisma.$disconnect();
});

dbTest("xoá hồ sơ xoá cả InBody của user, không đụng InBody và hồ sơ của user khác", async () => {
  const me = randomUUID();
  const other = randomUUID();
  await seed(me, 2);
  await seed(other, 1);
  await profileService.deleteProfile(me);
  assert.equal(await prisma.userProfile.count({ where: { userId: me } }), 0);
  assert.equal(await prisma.inBodyEntry.count({ where: { userId: me } }), 0);
  assert.equal(await prisma.userProfile.count({ where: { userId: other } }), 1);
  assert.equal(await prisma.inBodyEntry.count({ where: { userId: other } }), 1);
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
