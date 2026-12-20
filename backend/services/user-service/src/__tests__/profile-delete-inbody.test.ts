import test from "node:test";
import assert from "node:assert/strict";
import axios from "axios";
import { Prisma } from "../generated/prisma";
import { profileService } from "../services/profile.service";
import { prisma } from "../repositories/profile.repository";
import { PROFILE_PERSONAL_RESET_DATA } from "../repositories/profile-personal-data";

/**
 * "Xoá dữ liệu hồ sơ" (DELETE /profile/me) trong MỘT transaction:
 *  - người dùng thường: xoá dòng UserProfile + mọi InBodyEntry (InBodyEntry không có cascade từ UserProfile);
 *  - PT / người đã nộp hồ sơ PT (mọi trạng thái) / isPT / ptSuspended: GIỮ dòng UserProfile, xoá InBody + ClientJourney + AgentContractDraft của chính mình
 *    và đưa cột cá nhân về mặc định.
 *
 * TEST FIXTURE (không DB, không mạng): `prisma.$transaction` được thay bằng một DB trong bộ nhớ có đúng ngữ nghĩa cần thử: callback tương tác nhận `tx`,
 * mọi thay đổi bị HOÀN TÁC nếu callback ném lỗi; xoá dòng profile có cascade tới ClientJourney/AgentContractDraft như schema và bị FK RESTRICT (P2003) nếu còn
 * PTApplication. Atomicity thật của Postgres không được chứng minh ở đây (xem profile-delete-inbody.integration.test.ts, chưa chạy).
 */
type Profile = Record<string, any> & { userId: string };
type DB = {
  profiles: Profile[];
  applications: Array<{ userId: string; status: string }>;
  inbody: Array<{ id: string; userId: string }>;
  journeys: Array<{ id: string; userId: string; ptId: string | null }>;
  drafts: Array<{ id: string; userId: string }>;
  packages: Array<{ id: string; ptUserId: string }>; // cascade từ UserProfile khi dòng bị xoá
};
let db: DB;
let calls: Array<{ op: string; where: unknown }> = [];
let failOn: string | null = null;
let afterFindUnique: (() => void) | null = null;
let aiDeleteCalls: string[] = [];

const origTransaction = (prisma as any).$transaction;
const origAxiosDelete = axios.delete;
const origLambda = process.env.AI_LAMBDA_NAME;
const clone = <T,>(x: T): T => structuredClone(x);

const fullProfile = (userId: string, extra: Partial<Profile> = {}): Profile => ({
  userId, firstName: "Lan", lastName: "Nguyen", email: `${userId}@x.vn`, photoUrl: "p.jpg", isPT: false, ptSuspended: false, referralCode: userId === "pt-1" ? "REF1" : null,
  specialties: ["yoga"], gymId: "g1", isAcceptingClients: true, listingVersion: 2, sessionDurationMinutes: 45, searchCity: "79",
  heightCm: 170, currentWeight: 65, startingWeight: 70, injuries: ["knee"], goal: "WEIGHT_LOSS", goalIntent: { a: 1 }, hasCompletedOnboarding: true,
  safetyScreeningStatus: "CLEARED", safetyScreeningFlags: ["x"], availableEquipment: ["db"], preferredTrainingDays: [1, 3], unitSystem: "imperial", searchProvinceCode: 79,
  ...extra,
});

function makeTx() {
  const track = (op: string, where: unknown) => { calls.push({ op, where }); if (failOn === op) throw new Error(`db: ${op} failed`); };
  return {
    userProfile: {
      findUnique: async ({ where }: any) => {
        const p = db.profiles.find((x) => x.userId === where.userId);
        const out = p ? { isPT: p.isPT, ptSuspended: p.ptSuspended, ptApplication: db.applications.find((a) => a.userId === p.userId) ? { id: "app" } : null } : null;
        afterFindUnique?.();
        return out;
      },
      delete: async ({ where }: any) => {
        track("userProfile.delete", where);
        const i = db.profiles.findIndex((x) => x.userId === where.userId);
        if (i < 0) throw Object.assign(new Error("Record to delete does not exist."), { code: "P2025" });
        if (db.applications.some((a) => a.userId === where.userId)) throw Object.assign(new Error("FK pt_applications_user_profile_id_fkey"), { code: "P2003" });
        db.profiles.splice(i, 1);
        db.journeys = db.journeys.filter((j) => j.userId !== where.userId);
        db.drafts = db.drafts.filter((d) => d.userId !== where.userId);
        db.packages = db.packages.filter((k) => k.ptUserId !== where.userId);
      },
      update: async ({ where, data }: any) => {
        track("userProfile.update", where);
        const p = db.profiles.find((x) => x.userId === where.userId);
        if (!p) throw Object.assign(new Error("not found"), { code: "P2025" });
        Object.assign(p, data);
      },
    },
    inBodyEntry: { deleteMany: async ({ where }: any) => { track("inBodyEntry.deleteMany", where); db.inbody = db.inbody.filter((r) => r.userId !== where.userId); } },
    clientJourney: { deleteMany: async ({ where }: any) => { track("clientJourney.deleteMany", where); db.journeys = db.journeys.filter((r) => r.userId !== where.userId); } },
    agentContractDraft: { deleteMany: async ({ where }: any) => { track("agentContractDraft.deleteMany", where); db.drafts = db.drafts.filter((r) => r.userId !== where.userId); } },
  };
}

test.beforeEach(() => {
  db = {
    profiles: [fullProfile("u-1"), fullProfile("u-2"), fullProfile("pt-1", { isPT: true })],
    applications: [{ userId: "pt-1", status: "APPROVED" }],
    inbody: [{ id: "a1", userId: "u-1" }, { id: "a2", userId: "u-1" }, { id: "b1", userId: "u-2" }, { id: "p1", userId: "pt-1" }, { id: "p2", userId: "pt-1" }],
    journeys: [{ id: "j1", userId: "u-1", ptId: "pt-1" }, { id: "j2", userId: "u-2", ptId: "pt-1" }, { id: "j3", userId: "pt-1", ptId: null }],
    drafts: [{ id: "d1", userId: "u-1" }, { id: "d2", userId: "pt-1" }, { id: "d3", userId: "u-2" }],
    packages: [{ id: "k1", ptUserId: "pt-1" }],
  };
  calls = [];
  failOn = null;
  afterFindUnique = null;
  aiDeleteCalls = [];
  delete process.env.AI_LAMBDA_NAME;
  (prisma as any).$transaction = async (fn: (tx: unknown) => Promise<unknown>) => {
    const snap = clone(db);
    try { return await fn(makeTx()); } catch (e) { db = snap; throw e; }
  };
  (axios as any).delete = async (url: string) => { aiDeleteCalls.push(url); return {}; };
});
test.afterEach(() => {
  (prisma as any).$transaction = origTransaction;
  axios.delete = origAxiosDelete;
  if (origLambda === undefined) delete process.env.AI_LAMBDA_NAME; else process.env.AI_LAMBDA_NAME = origLambda;
});
const tick = () => new Promise((r) => setTimeout(r, 20));
const profileOf = (id: string) => db.profiles.find((p) => p.userId === id);
const resetKeys = Object.keys(PROFILE_PERSONAL_RESET_DATA);

test("người dùng thường: xoá dòng profile + InBody + (cascade) journey/draft, chỉ của user đó", async () => {
  const r = await profileService.deleteProfile("u-1");
  assert.equal(r.message, "Profile deleted successfully");
  assert.equal(profileOf("u-1"), undefined);
  assert.deepEqual(db.inbody.map((x) => x.id).sort(), ["b1", "p1", "p2"]);
  assert.deepEqual(db.journeys.map((x) => x.id).sort(), ["j2", "j3"]);
  assert.deepEqual(db.drafts.map((x) => x.id).sort(), ["d2", "d3"]);
  assert.ok(profileOf("u-2") && profileOf("pt-1"));
  // mọi lệnh ghi đều lọc đúng userId của người gọi
  assert.deepEqual(calls.map((c) => c.where), [{ userId: "u-1" }, { userId: "u-1" }]);
  assert.deepEqual(calls.map((c) => c.op), ["inBodyEntry.deleteMany", "userProfile.delete"]);
});

test("PT có hồ sơ APPROVED: giữ dòng profile + danh tính PT + gói, xoá InBody/journey/draft của mình, reset cột cá nhân", async () => {
  const r = await profileService.deleteProfile("pt-1");
  assert.equal(r.message, "Profile deleted successfully");
  const p = profileOf("pt-1")!;
  assert.ok(p, "dòng profile của PT phải còn");
  for (const k of ["firstName", "lastName", "email", "photoUrl", "isPT", "referralCode", "specialties", "gymId", "isAcceptingClients", "listingVersion", "sessionDurationMinutes", "searchCity"]) {
    assert.deepEqual(p[k], fullProfile("pt-1", { isPT: true })[k], `${k} phải được giữ`);
  }
  for (const k of resetKeys) assert.deepEqual(p[k], (PROFILE_PERSONAL_RESET_DATA as any)[k], `${k} phải được reset`);
  assert.equal(p.heightCm, null);
  assert.deepEqual(p.injuries, []);
  assert.equal(p.hasCompletedOnboarding, false);
  assert.equal(p.goalIntent, Prisma.DbNull);
  assert.equal(db.packages.length, 1, "gói của PT không bị xoá");
  assert.equal(db.applications.length, 1);
  assert.deepEqual(db.inbody.map((x) => x.id).sort(), ["a1", "a2", "b1"]);
  // journey của PT với tư cách người tập bị xoá (j3); journey mà PT là ptId của client khác (j1, j2) phải còn
  assert.deepEqual(db.journeys.map((x) => x.id).sort(), ["j1", "j2"]);
  assert.deepEqual(db.drafts.map((x) => x.id).sort(), ["d1", "d3"]);
  assert.deepEqual(new Set(calls.map((c) => JSON.stringify(c.where))), new Set([JSON.stringify({ userId: "pt-1" })]));
  assert.ok(!calls.some((c) => c.op === "userProfile.delete"));
});

test("người đã nộp hồ sơ PT (DRAFT, SUBMITTED, REJECTED) chưa là PT: vẫn giữ dòng profile", async () => {
  for (const status of ["DRAFT", "SUBMITTED", "REJECTED"]) {
    db.profiles.push(fullProfile(`app-${status}`));
    db.applications.push({ userId: `app-${status}`, status });
    db.inbody.push({ id: `i-${status}`, userId: `app-${status}` });
    await profileService.deleteProfile(`app-${status}`);
    const p = profileOf(`app-${status}`);
    assert.ok(p, `${status}: dòng profile phải còn`);
    assert.equal(p.firstName, "Lan");
    assert.equal(p.heightCm, null);
    assert.ok(!db.inbody.some((x) => x.userId === `app-${status}`));
  }
  assert.ok(db.applications.length === 4);
});

test("isPT không có hồ sơ PT, và chỉ ptSuspended: vẫn giữ dòng profile", async () => {
  db.profiles.push(fullProfile("pt-noapp", { isPT: true }), fullProfile("susp", { ptSuspended: true }));
  await profileService.deleteProfile("pt-noapp");
  await profileService.deleteProfile("susp");
  assert.ok(profileOf("pt-noapp") && profileOf("susp"));
  assert.equal(profileOf("pt-noapp")!.heightCm, null);
  assert.equal(profileOf("susp")!.ptSuspended, true);
});

test("sau khi xoá thành công (cả hai nhánh) vẫn dọn hội thoại AI đúng một lần cho đúng user", async () => {
  await profileService.deleteProfile("u-1");
  await profileService.deleteProfile("pt-1");
  await tick();
  assert.equal(aiDeleteCalls.length, 2);
  assert.ok(aiDeleteCalls[0].endsWith("/internal/users/u-1"), aiDeleteCalls[0]);
  assert.ok(aiDeleteCalls[1].endsWith("/internal/users/pt-1"), aiDeleteCalls[1]);
});

test("không có profile: lỗi ném như cũ (P2025), InBody hoàn tác, không dọn AI", async () => {
  db.profiles = db.profiles.filter((p) => p.userId !== "u-1");
  await assert.rejects(() => profileService.deleteProfile("u-1"), (e: any) => e.code === "P2025");
  assert.equal(db.inbody.filter((r) => r.userId === "u-1").length, 2, "rollback: InBody của u-1 phải còn nguyên");
  await tick();
  assert.deepEqual(aiDeleteCalls, []);
});

test("lỗi giữa chừng nhánh người thường: hoàn tác tất cả, không dọn AI", async () => {
  failOn = "userProfile.delete";
  const before = clone(db);
  await assert.rejects(() => profileService.deleteProfile("u-1"), /userProfile.delete failed/);
  assert.deepEqual(db, before);
  await tick();
  assert.deepEqual(aiDeleteCalls, []);
});

test("lỗi giữa chừng nhánh PT (mỗi bước): hoàn tác tất cả, profile còn nguyên giá trị cũ, không dọn AI", async () => {
  for (const op of ["inBodyEntry.deleteMany", "clientJourney.deleteMany", "agentContractDraft.deleteMany", "userProfile.update"]) {
    failOn = op;
    const before = clone(db);
    await assert.rejects(() => profileService.deleteProfile("pt-1"), new RegExp(`${op.replace(".", "\\.")} failed`));
    assert.deepEqual(db, before, `${op}: không được xoá dở`);
  }
  await tick();
  assert.deepEqual(aiDeleteCalls, []);
});

test("đua: hồ sơ PT được nộp xen vào sau lúc đọc, FK RESTRICT làm lệnh xoá lỗi và cả transaction hoàn tác", async () => {
  afterFindUnique = () => { db.applications.push({ userId: "u-1", status: "DRAFT" }); afterFindUnique = null; };
  await assert.rejects(() => profileService.deleteProfile("u-1"), (e: any) => e.code === "P2003");
  assert.equal(db.inbody.filter((r) => r.userId === "u-1").length, 2);
  assert.ok(profileOf("u-1"));
  await tick();
  assert.deepEqual(aiDeleteCalls, []);
});
