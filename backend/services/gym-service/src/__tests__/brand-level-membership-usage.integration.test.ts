import { guardedTest as test } from './test-db-guard';
import assert from 'node:assert/strict';
import { randomUUID } from 'crypto';
import { prisma } from '../repositories/prisma';
import { complaintService } from '../services/complaint.service';
import { reviewService } from '../services/review.service';
import { gymService } from '../services/gym.service';
import { membershipService } from '../services/membership.service';
import { lockMembershipForCheckIn } from '../services/checkin-core';
import { membershipUsableAtGymWhere, countOtherUsableBranches } from '../services/membership-eligibility.service';

/**
 * Membership cấp BRAND (UC-CLI-27: check-in ở mọi chi nhánh của brand) nhưng khiếu nại (UC-CLI-30), đánh giá (UC-CLI-25)
 * và danh sách hoàn tiền "gym đóng cửa" (UC-GYM-03 3.7 / UC-ADM-09 1.2) từng chỉ nhìn chi nhánh MUA gói. Suite này khóa
 * lại quy tắc brand-level, dùng chung một điều kiện với check-in (checkin-core.ts: gói cùng brand với chi nhánh).
 *
 * BACKEND INTEGRATION trên database test cô lập (guardedTest: chỉ chạy khi DATABASE_URL là *_test). Không gọi tiền thật:
 * refundByAdmin / payment-service không được chạm tới ở đây (chỉ đọc danh sách + đóng chi nhánh, không tự hoàn tiền).
 */

const created = { brands: [] as string[], gyms: [] as string[], plans: [] as string[], memberships: [] as string[], clients: [] as string[] };

async function makeBrand(label = 'B') {
  const ownerId = randomUUID();
  const brand = await prisma.gymBrand.create({ data: { id: randomUUID(), ownerId, name: `Brand ${label} ${ownerId.slice(0, 6)}` } });
  created.brands.push(brand.id);
  const plan = await prisma.gymMembershipPlan.create({ data: { id: randomUUID(), brandId: brand.id, name: 'Plan', price: 300_000, durationDays: 30 } });
  created.plans.push(plan.id);
  return { ownerId, brand, plan };
}

async function makeBranch(
  b: { ownerId: string; brand: { id: string } },
  over: Partial<{ status: string; operationalStatus: string; brandId: string | null; name: string }> = {},
) {
  const gym = await prisma.gym.create({
    data: {
      id: randomUUID(),
      ownerId: b.ownerId,
      brandId: over.brandId === undefined ? b.brand.id : over.brandId,
      name: over.name ?? 'Branch',
      address: '1 Test St',
      status: (over.status ?? 'APPROVED') as any,
      operationalStatus: (over.operationalStatus ?? 'OPEN') as any,
    },
  });
  created.gyms.push(gym.id);
  return gym;
}

async function buy(
  gymId: string,
  planId: string,
  clientId: string,
  over: Partial<{ status: string; endDate: Date; dataOrigin: 'REAL' | 'SYNTHETIC' }> = {},
) {
  const now = new Date();
  const m = await prisma.gymMembershipContract.create({
    data: {
      id: randomUUID(),
      gymId,
      planId,
      clientId,
      status: (over.status ?? 'ACTIVE') as any,
      dataOrigin: over.dataOrigin ?? 'REAL',
      priceAtPurchase: 300_000,
      durationDaysSnapshot: 30,
      startDate: new Date(now.getTime() - 5 * 24 * 60 * 60 * 1000),
      endDate: over.endDate ?? new Date(now.getTime() + 25 * 24 * 60 * 60 * 1000),
      paymentTxnId: over.status === 'PENDING_PAYMENT' ? null : randomUUID(),
    },
  });
  created.memberships.push(m.id);
  return m;
}

function client() {
  const id = randomUUID();
  created.clients.push(id);
  return id;
}

async function cleanup() {
  await prisma.gymComplaint.deleteMany({ where: { gymId: { in: created.gyms } } });
  await prisma.gymReview.deleteMany({ where: { gymId: { in: created.gyms } } });
  await prisma.gymMembershipContract.deleteMany({ where: { id: { in: created.memberships } } });
  await prisma.gymMembershipPlan.deleteMany({ where: { id: { in: created.plans } } });
  await prisma.gym.deleteMany({ where: { id: { in: created.gyms } } });
  await prisma.gymBrand.deleteMany({ where: { id: { in: created.brands } } });
  for (const k of Object.keys(created) as (keyof typeof created)[]) created[k].length = 0;
}

test.afterEach(async () => {
  await cleanup();
});

const issue = { issueType: 'CLEANLINESS' as any, description: 'Phòng tập bẩn' };

// ── (a) khiếu nại ────────────────────────────────────────────────────────────────────────

test('khiếu nại: hội viên mua ở chi nhánh A khiếu nại được chi nhánh B của cùng brand (đăng ký đúng chi nhánh B)', async () => {
  const b = await makeBrand();
  const A = await makeBranch(b, { name: 'A' });
  const B = await makeBranch(b, { name: 'B' });
  const c = client();
  await buy(A.id, b.plan.id, c);
  const r = await complaintService.submitAsMember(B.id, c, issue);
  assert.equal(r.gymId, B.id, 'khiếu nại gắn vào chi nhánh bị khiếu nại, không phải chi nhánh mua');
  assert.equal(r.reporterUserId, c);
  assert.equal(r.source, 'MEMBER_REPORT');
});

test('khiếu nại: membership của brand KHÁC không đủ điều kiện (403); người không có membership cũng không', async () => {
  const mine = await makeBrand('mine');
  const other = await makeBrand('other');
  const B = await makeBranch(mine);
  const otherGym = await makeBranch(other);
  const c = client();
  await buy(otherGym.id, other.plan.id, c);
  await assert.rejects(() => complaintService.submitAsMember(B.id, c, issue), (e: any) => e.status === 403);
  await assert.rejects(() => complaintService.submitAsMember(B.id, client(), issue), (e: any) => e.status === 403);
  assert.equal(await prisma.gymComplaint.count({ where: { gymId: B.id } }), 0);
});

test('khiếu nại: giữ nguyên điều kiện khác — quá 30 ngày sau hết hạn / CANCELLED / PENDING_PAYMENT vẫn bị 403; hết hạn trong 30 ngày thì được (liên chi nhánh)', async () => {
  const b = await makeBrand();
  const A = await makeBranch(b);
  const B = await makeBranch(b);
  const day = 24 * 60 * 60 * 1000;

  const old = client();
  await buy(A.id, b.plan.id, old, { status: 'EXPIRED', endDate: new Date(Date.now() - 31 * day) });
  await assert.rejects(() => complaintService.submitAsMember(B.id, old, issue), (e: any) => e.status === 403);

  const cancelled = client();
  await buy(A.id, b.plan.id, cancelled, { status: 'CANCELLED' });
  await assert.rejects(() => complaintService.submitAsMember(B.id, cancelled, issue), (e: any) => e.status === 403);

  const pending = client();
  await buy(A.id, b.plan.id, pending, { status: 'PENDING_PAYMENT' });
  await assert.rejects(() => complaintService.submitAsMember(B.id, pending, issue), (e: any) => e.status === 403);

  const recent = client();
  await buy(A.id, b.plan.id, recent, { status: 'EXPIRED', endDate: new Date(Date.now() - 10 * day) });
  const r = await complaintService.submitAsMember(B.id, recent, issue);
  assert.equal(r.gymId, B.id);
});

test('khiếu nại: dữ liệu SYNTHETIC vẫn bị chặn (SYNTHETIC_NOT_TRANSACTABLE), kể cả liên chi nhánh', async () => {
  const b = await makeBrand();
  const A = await makeBranch(b);
  const B = await makeBranch(b);
  const c = client();
  await buy(A.id, b.plan.id, c, { dataOrigin: 'SYNTHETIC' });
  await assert.rejects(() => complaintService.submitAsMember(B.id, c, issue), (e: any) => e.status !== 201 && /SYNTHETIC|tổng hợp|mô phỏng|synthetic/i.test(`${e.code ?? ''} ${e.message}`));
  assert.equal(await prisma.gymComplaint.count({ where: { gymId: B.id } }), 0);
});

test('khiếu nại: gym đơn lẻ cũ không có brand — chỉ membership mua ngay tại đó khớp (không có chi nhánh nào khác để dùng chung)', async () => {
  const b = await makeBrand();
  const brandBranch = await makeBranch(b);
  const legacy = await makeBranch(b, { brandId: null });
  const c = client();
  await buy(legacy.id, b.plan.id, c); // dòng cũ mua tại gym không brand
  assert.equal((await complaintService.submitAsMember(legacy.id, c, issue)).gymId, legacy.id);

  const d = client();
  await buy(brandBranch.id, b.plan.id, d); // membership của brand không "lan" sang gym không brand
  await assert.rejects(() => complaintService.submitAsMember(legacy.id, d, issue), (e: any) => e.status === 403);
});

// ── (a) đánh giá ─────────────────────────────────────────────────────────────────────────

test('đánh giá: hội viên mua ở chi nhánh A đánh giá được chi nhánh B của cùng brand; đánh giá ghi cho B, 201 rồi 200 khi sửa', async () => {
  const b = await makeBrand();
  const A = await makeBranch(b);
  const B = await makeBranch(b);
  const c = client();
  await buy(A.id, b.plan.id, c);
  const first = await reviewService.submit(B.id, c, 4, 'Tốt');
  assert.equal(first.created, true);
  assert.equal(first.review.gymId, B.id);
  const second = await reviewService.submit(B.id, c, 5);
  assert.equal(second.created, false, 'một đánh giá / client / chi nhánh: sửa, không tạo thêm');
  assert.equal(await prisma.gymReview.count({ where: { gymId: B.id, clientId: c } }), 1);
  assert.equal(await prisma.gymReview.count({ where: { gymId: A.id, clientId: c } }), 0, 'không ghi nhầm cho chi nhánh mua');
  // chi nhánh mua vẫn đánh giá được và là một dòng riêng
  assert.equal((await reviewService.submit(A.id, c, 3)).created, true);
});

test('đánh giá: membership brand KHÁC / CANCELLED / PENDING_PAYMENT / chưa từng mua -> 403 NOT_A_MEMBER; EXPIRED (đã trả) vẫn được', async () => {
  const mine = await makeBrand('mine');
  const other = await makeBrand('other');
  const B = await makeBranch(mine);
  const A = await makeBranch(mine);
  const otherGym = await makeBranch(other);
  const day = 24 * 60 * 60 * 1000;

  const wrongBrand = client();
  await buy(otherGym.id, other.plan.id, wrongBrand);
  await assert.rejects(() => reviewService.submit(B.id, wrongBrand, 5), (e: any) => e.status === 403 && e.message === 'NOT_A_MEMBER');

  const cancelled = client();
  await buy(B.id, mine.plan.id, cancelled, { status: 'CANCELLED' });
  await assert.rejects(() => reviewService.submit(B.id, cancelled, 5), (e: any) => e.message === 'NOT_A_MEMBER');

  const pending = client();
  await buy(B.id, mine.plan.id, pending, { status: 'PENDING_PAYMENT' });
  await assert.rejects(() => reviewService.submit(B.id, pending, 5), (e: any) => e.message === 'NOT_A_MEMBER');

  await assert.rejects(() => reviewService.submit(B.id, client(), 5), (e: any) => e.message === 'NOT_A_MEMBER');

  const expired = client();
  await buy(A.id, mine.plan.id, expired, { status: 'EXPIRED', endDate: new Date(Date.now() - 90 * day) });
  assert.equal((await reviewService.submit(B.id, expired, 2)).created, true, 'đánh giá không có cửa sổ 30 ngày (khác khiếu nại)');
  assert.equal(await prisma.gymReview.count({ where: { gymId: B.id } }), 1);
});

// ── cùng một điều kiện với check-in ─────────────────────────────────────────────────────

test('một quy tắc: membershipUsableAtGymWhere khớp đúng cái lockMembershipForCheckIn chấp nhận (cùng brand có, brand khác không)', async () => {
  const mine = await makeBrand('mine');
  const other = await makeBrand('other');
  const A = await makeBranch(mine);
  const B = await makeBranch(mine);
  const otherGym = await makeBranch(other);
  const sameBrandClient = client();
  const otherBrandClient = client();
  await buy(A.id, mine.plan.id, sameBrandClient);
  await buy(otherGym.id, other.plan.id, otherBrandClient);

  for (const [c, expected] of [[sameBrandClient, true], [otherBrandClient, false]] as const) {
    const viaHelper = (await prisma.gymMembershipContract.count({ where: { clientId: c, status: 'ACTIVE', ...membershipUsableAtGymWhere(B) } })) > 0;
    let viaCheckin = true;
    try {
      await prisma.$transaction((tx) => lockMembershipForCheckIn(tx, { gymId: B.id, clientId: c }));
    } catch (e: any) {
      assert.equal(e.message, 'NO_MEMBERSHIP');
      viaCheckin = false;
    }
    assert.equal(viaHelper, expected);
    assert.equal(viaCheckin, expected, 'check-in và helper phải luôn cho cùng đáp án');
  }
});

// ── (b) đóng vĩnh viễn: danh sách hoàn tiền theo brand ───────────────────────────────────

test('countOtherUsableBranches: dùng đúng định nghĩa check-in — OPEN + APPROVED/SUSPENDED mới tính; TEMPORARILY_CLOSED / PERMANENTLY_CLOSED / PENDING_REVIEW / DRAFT / REJECTED thì không', async () => {
  const b = await makeBrand();
  const A = await makeBranch(b);
  assert.equal(await countOtherUsableBranches(A), 0);
  await makeBranch(b, { operationalStatus: 'TEMPORARILY_CLOSED' });
  await makeBranch(b, { operationalStatus: 'PERMANENTLY_CLOSED' });
  await makeBranch(b, { status: 'PENDING_REVIEW' });
  await makeBranch(b, { status: 'DRAFT' });
  await makeBranch(b, { status: 'REJECTED' });
  assert.equal(await countOtherUsableBranches(A), 0);
  await makeBranch(b, { status: 'SUSPENDED' }); // admin-SUSPENDED + OPEN: hội viên vẫn check-in được
  assert.equal(await countOtherUsableBranches(A), 1);
  await makeBranch(b);
  assert.equal(await countOtherUsableBranches(A), 2);
  assert.equal(await countOtherUsableBranches({ id: A.id, brandId: null }), 0, 'gym không brand: không có chi nhánh khác');
});

test('closureImpact: brand còn chi nhánh khác dùng được -> không ai thuộc diện hoàn tiền (kể cả người mua tại chi nhánh sắp đóng)', async () => {
  const b = await makeBrand();
  const A = await makeBranch(b, { name: 'A' });
  const B = await makeBranch(b, { name: 'B' });
  await buy(A.id, b.plan.id, client());
  await buy(A.id, b.plan.id, client());
  await buy(B.id, b.plan.id, client());
  const impact = await gymService.closureImpact(A.id, b.ownerId);
  assert.equal(impact.activeMembers, 0);
  assert.equal(impact.unusedValueTotal, 0);
  assert.equal(impact.brandStillOperating, true);
  assert.equal(impact.otherUsableBranches, 1);
  assert.equal(impact.membersKeepingAccess, 3, 'cả 3 hội viên của brand vẫn dùng được ở B');
});

test('closureImpact: chi nhánh cuối cùng -> MỌI membership ACTIVE của brand thuộc diện hoàn tiền, kể cả mua ở chi nhánh khác đã đóng; brand khác / CANCELLED / EXPIRED / SYNTHETIC không tính', async () => {
  const b = await makeBrand();
  const other = await makeBrand('other');
  const A = await makeBranch(b, { name: 'A' });
  const Bclosed = await makeBranch(b, { name: 'B', operationalStatus: 'PERMANENTLY_CLOSED' });
  const Ctemp = await makeBranch(b, { name: 'C', operationalStatus: 'TEMPORARILY_CLOSED' });
  const otherGym = await makeBranch(other);
  await buy(A.id, b.plan.id, client());
  await buy(Bclosed.id, b.plan.id, client());
  await buy(Ctemp.id, b.plan.id, client());
  await buy(A.id, b.plan.id, client(), { status: 'CANCELLED' });
  await buy(A.id, b.plan.id, client(), { status: 'EXPIRED', endDate: new Date(Date.now() - 1000) });
  await buy(A.id, b.plan.id, client(), { dataOrigin: 'SYNTHETIC' });
  await buy(otherGym.id, other.plan.id, client());
  const impact = await gymService.closureImpact(A.id, b.ownerId);
  assert.equal(impact.brandStillOperating, false);
  assert.equal(impact.otherUsableBranches, 0);
  assert.equal(impact.activeMembers, 3, 'A + B(đã đóng) + C(đóng tạm), đều thuộc brand');
  assert.ok(impact.unusedValueTotal > 0);
  assert.equal(impact.membersKeepingAccess, 0);
});

test('closureImpact: gym không brand giữ phạm vi cũ (membership mua tại chính nó)', async () => {
  const b = await makeBrand();
  const legacy = await makeBranch(b, { brandId: null });
  await buy(legacy.id, b.plan.id, client());
  await makeBranch(b); // chi nhánh của brand khác biệt, không liên quan gym không brand
  const impact = await gymService.closureImpact(legacy.id, b.ownerId);
  assert.equal(impact.activeMembers, 1);
  assert.equal(impact.brandStillOperating, false);
});

test('đóng vĩnh viễn thật: còn chi nhánh khác -> membership vẫn ACTIVE, hàng đợi admin không có việc hoàn tiền; đóng nốt chi nhánh cuối -> hàng đợi gom đúng một dòng với toàn bộ hội viên brand', async () => {
  const b = await makeBrand();
  const A = await makeBranch(b, { name: 'A' });
  const B = await makeBranch(b, { name: 'B' });
  const mA = await buy(A.id, b.plan.id, client());
  const mB = await buy(B.id, b.plan.id, client());
  const owner = { userId: b.ownerId, role: 'OWNER' as const };

  await gymService.setOperationalStatus(A.id, b.ownerId, 'PERMANENTLY_CLOSED', 'Hết hợp đồng thuê', undefined, owner);
  let queue = await gymService.listPermanentlyClosedNeedingReview();
  let itemA = queue.find((g) => g.id === A.id)!;
  assert.ok(itemA);
  assert.equal(itemA.activeMembershipCount, 0);
  assert.equal(itemA.brandStillOperating, true);
  assert.equal(itemA.membersKeepingAccess, 2);
  // Không tự hoàn tiền: cả hai membership vẫn ACTIVE.
  assert.equal((await prisma.gymMembershipContract.findUniqueOrThrow({ where: { id: mA.id } })).status, 'ACTIVE');
  assert.equal((await prisma.gymMembershipContract.findUniqueOrThrow({ where: { id: mB.id } })).status, 'ACTIVE');

  // Đóng nốt chi nhánh cuối (closedAt muộn hơn A).
  await new Promise((r) => setTimeout(r, 20));
  await gymService.setOperationalStatus(B.id, b.ownerId, 'PERMANENTLY_CLOSED', 'Đóng toàn bộ thương hiệu', undefined, owner);
  queue = await gymService.listPermanentlyClosedNeedingReview();
  itemA = queue.find((g) => g.id === A.id)!;
  const itemB = queue.find((g) => g.id === B.id)!;
  assert.equal(itemB.activeMembershipCount, 2, 'mọi hội viên brand (mua ở A và B) nằm ở chi nhánh đóng sau cùng');
  assert.equal(itemB.brandStillOperating, false);
  assert.equal(itemB.listedUnderGymId, null);
  assert.equal(itemA.activeMembershipCount, 0, 'không liệt kê trùng ở chi nhánh đóng trước');
  assert.equal(itemA.brandStillOperating, false);
  assert.equal(itemA.listedUnderGymId, B.id);
  // Vẫn không có tiền tự đi: membership giữ nguyên ACTIVE cho tới khi admin hoàn từng cái.
  assert.equal((await prisma.gymMembershipContract.findUniqueOrThrow({ where: { id: mA.id } })).status, 'ACTIVE');
});

test('hàng đợi admin: brand đã chết nhưng một chi nhánh khác mở lại sau đó -> danh sách tự về 0 (tính động, không lưu)', async () => {
  const b = await makeBrand();
  const A = await makeBranch(b);
  const T = await makeBranch(b, { operationalStatus: 'TEMPORARILY_CLOSED' });
  await buy(A.id, b.plan.id, client());
  await gymService.setOperationalStatus(A.id, b.ownerId, 'PERMANENTLY_CLOSED', 'Đóng', undefined, { userId: b.ownerId, role: 'OWNER' });
  let item = (await gymService.listPermanentlyClosedNeedingReview()).find((g) => g.id === A.id)!;
  assert.equal(item.activeMembershipCount, 1, 'chi nhánh còn lại đang đóng tạm nên chưa dùng được -> hội viên được xét hoàn tiền');
  await gymService.setOperationalStatus(T.id, b.ownerId, 'OPEN', undefined, undefined, { userId: b.ownerId, role: 'OWNER' });
  item = (await gymService.listPermanentlyClosedNeedingReview()).find((g) => g.id === A.id)!;
  assert.equal(item.activeMembershipCount, 0);
  assert.equal(item.brandStillOperating, true);
});

// ── app cần biết brand của gói để hiện form đánh giá / nút báo cáo ở chi nhánh khác ──────────

test('GET /me/gym-memberships (listForClient / getForClient) trả thêm brandId của gói, để app so với brandId của chi nhánh đang xem', async () => {
  const b = await makeBrand();
  const A = await makeBranch(b);
  const c = client();
  const m = await buy(A.id, b.plan.id, c);
  const list = await membershipService.listForClient(c);
  assert.equal(list.length, 1);
  assert.equal(list[0].brandId, b.brand.id);
  assert.equal(list[0].gymId, A.id);
  assert.equal(list[0].gymName, 'Branch');
  assert.equal(Object.prototype.hasOwnProperty.call(list[0], 'plan'), false, 'không rò cả dòng plan');
  assert.equal((await membershipService.getForClient(m.id, c)).brandId, b.brand.id);
});
