import test from "node:test";
import assert from "node:assert/strict";
import axios from "axios";
import { profileService } from "../services/profile.service";
import { prisma } from "../repositories/profile.repository";

/**
 * "Xoá dữ liệu hồ sơ" (DELETE /profile/me) phải xoá cả các lần đo InBody của user cùng dòng UserProfile trong MỘT transaction.
 * InBodyEntry không có quan hệ/cascade tới UserProfile nên trước đây chỉ xoá profile thì số đo InBody vẫn nằm lại.
 *
 * TEST FIXTURE (không DB, không mạng): `prisma` được thay bằng một "DB" trong bộ nhớ có đúng ngữ nghĩa cần thử:
 *  - deleteMany/delete trả về lệnh LAZY (chỉ chạy khi được await hoặc được đưa vào $transaction), như PrismaPromise thật;
 *  - $transaction chạy lần lượt các lệnh và HOÀN TÁC toàn bộ nếu có lệnh nào ném lỗi.
 * Nếu code gọi hai lệnh ngoài transaction thì bài kiểm rollback bên dưới sẽ đỏ. Atomicity thật của Postgres không được chứng minh ở đây
 * (cần test tích hợp trên DB `*_test`, xem profile-delete-inbody.integration.test.ts).
 */
type Row = { id: string; userId: string };
let inbody: Row[] = [];
let profiles: Array<{ userId: string }> = [];
let seenWhere: Array<{ op: string; where: unknown }> = [];
let failInBodyDelete = false;
let aiDeleteCalls: string[] = [];

const origTransaction = (prisma as any).$transaction;
const origInBodyDeleteMany = (prisma as any).inBodyEntry.deleteMany;
const origProfileDelete = (prisma as any).userProfile.delete;
const origAxiosDelete = axios.delete;
const origLambda = process.env.AI_LAMBDA_NAME;

const lazy = <T>(run: () => T) => ({ run, then: (res: any, rej: any) => Promise.resolve().then(run).then(res, rej) });

test.beforeEach(() => {
  inbody = [
    { id: "a1", userId: "u-1" },
    { id: "a2", userId: "u-1" },
    { id: "b1", userId: "u-2" },
  ];
  profiles = [{ userId: "u-1" }, { userId: "u-2" }];
  seenWhere = [];
  failInBodyDelete = false;
  aiDeleteCalls = [];
  delete process.env.AI_LAMBDA_NAME;

  (prisma as any).inBodyEntry.deleteMany = ({ where }: any) => lazy(() => {
    seenWhere.push({ op: "inBodyEntry.deleteMany", where });
    if (failInBodyDelete) throw new Error("db: inbody delete failed");
    const before = inbody.length;
    inbody = inbody.filter((r) => r.userId !== where.userId);
    return { count: before - inbody.length };
  });
  (prisma as any).userProfile.delete = ({ where }: any) => lazy(() => {
    seenWhere.push({ op: "userProfile.delete", where });
    const i = profiles.findIndex((p) => p.userId === where.userId);
    if (i < 0) throw Object.assign(new Error("Record to delete does not exist."), { code: "P2025" });
    return profiles.splice(i, 1)[0];
  });
  (prisma as any).$transaction = async (ops: Array<{ run: () => unknown }>) => {
    const snap = { inbody: [...inbody], profiles: [...profiles] };
    try {
      const out = [];
      for (const op of ops) out.push(await Promise.resolve().then(op.run));
      return out;
    } catch (e) {
      inbody = snap.inbody;
      profiles = snap.profiles;
      throw e;
    }
  };
  (axios as any).delete = async (url: string) => { aiDeleteCalls.push(url); return {}; };
});
test.afterEach(() => {
  (prisma as any).$transaction = origTransaction;
  (prisma as any).inBodyEntry.deleteMany = origInBodyDeleteMany;
  (prisma as any).userProfile.delete = origProfileDelete;
  axios.delete = origAxiosDelete;
  if (origLambda === undefined) delete process.env.AI_LAMBDA_NAME; else process.env.AI_LAMBDA_NAME = origLambda;
});
const tick = () => new Promise((r) => setTimeout(r, 20));

test("xoá hồ sơ xoá luôn mọi InBody của user và chỉ của user đó", async () => {
  const r = await profileService.deleteProfile("u-1");
  assert.equal(r.message, "Profile deleted successfully");
  assert.deepEqual(inbody, [{ id: "b1", userId: "u-2" }], "InBody của u-1 phải mất, của u-2 phải còn");
  assert.deepEqual(profiles, [{ userId: "u-2" }]);
  // Cả hai lệnh đều lọc đúng userId của người gọi, không lệnh nào không có điều kiện.
  assert.deepEqual(seenWhere, [
    { op: "inBodyEntry.deleteMany", where: { userId: "u-1" } },
    { op: "userProfile.delete", where: { userId: "u-1" } },
  ]);
});

test("user có hồ sơ nhưng chưa có InBody nào: vẫn xoá hồ sơ bình thường", async () => {
  inbody = [{ id: "b1", userId: "u-2" }];
  await profileService.deleteProfile("u-1");
  assert.deepEqual(profiles, [{ userId: "u-2" }]);
  assert.deepEqual(inbody, [{ id: "b1", userId: "u-2" }]);
});

test("sau khi xoá thành công vẫn dọn hội thoại AI đúng một lần cho đúng user", async () => {
  await profileService.deleteProfile("u-1");
  await tick();
  // Chỉ kiểm phần đường dẫn: host do preload cô lập mạng (outbound-guard) đổi thành địa chỉ chết.
  assert.equal(aiDeleteCalls.length, 1);
  assert.ok(aiDeleteCalls[0].endsWith("/internal/users/u-1"), aiDeleteCalls[0]);
});

test("không có profile: lỗi vẫn được ném như cũ, InBody được hoàn tác và không dọn AI", async () => {
  profiles = [{ userId: "u-2" }];
  await assert.rejects(() => profileService.deleteProfile("u-1"), (e: any) => e.code === "P2025");
  assert.equal(inbody.filter((r) => r.userId === "u-1").length, 2, "rollback: InBody của u-1 phải còn nguyên");
  assert.equal(inbody.length, 3);
  await tick();
  assert.deepEqual(aiDeleteCalls, []);
});

test("xoá InBody lỗi: lỗi được ném lên, profile còn nguyên và không dọn AI", async () => {
  failInBodyDelete = true;
  await assert.rejects(() => profileService.deleteProfile("u-1"), /inbody delete failed/);
  assert.deepEqual(profiles, [{ userId: "u-1" }, { userId: "u-2" }]);
  assert.equal(inbody.length, 3);
  await tick();
  assert.deepEqual(aiDeleteCalls, []);
});
