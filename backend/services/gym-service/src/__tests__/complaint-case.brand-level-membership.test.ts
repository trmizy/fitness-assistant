/**
 * Hồ sơ khiếu nại (case) với membership cấp BRAND — BACKEND INTEGRATION trên database gym *_test cô lập, qua HTTP thật + code service thật.
 * TEST FIXTURE: dòng gym / membership; cửa ra tiền của bên thực thi (ExecDeps.refund) được thay bằng stub ghi lại (không có payment-service).
 *
 * Quy tắc: membership mua ở chi nhánh A của brand gắn / hoàn được trong hồ sơ của khiếu nại về chi nhánh B của CÙNG brand (cùng điều kiện với
 * check-in); brand khác vẫn 409 MEMBERSHIP_MISMATCH. Đường tiền vẫn theo chính membership (gymId của lần mua), công thức không đổi.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { prisma } from '../repositories/prisma';
import { complaintCaseExecutionService, type ExecDeps } from '../services/complaint-case/execution.service';
import { assertRefundable } from '../services/complaint-case/case.service';
import { approve, authDirectory, call, cleanup, driveToProposal, installStubs, makeComplaint, makeGym, makeMembership, makeSiblingGym, newAdmin, ok, removeStubs, setFlag, skip, startApp, stopApp } from './complaint-case.test-helpers';

test.before(async () => {
  if (skip) return;
  installStubs();
  await startApp();
});
test.after(async () => {
  setFlag(undefined);
  removeStubs();
  if (!skip) await cleanup();
  await stopApp();
  await prisma.$disconnect();
});
test.beforeEach(() => {
  if (skip) return;
  setFlag(true);
  authDirectory.unreachable = false;
});
test.afterEach(async () => {
  if (!skip) await cleanup();
});

test('membership-options: gói mua ở chi nhánh khác CÙNG brand được liệt kê (kèm purchaseGymId); gói của brand khác / người khác thì không', { skip }, async () => {
  const { gym } = await makeGym();
  const sibling = await makeSiblingGym(gym.id);
  const { gym: otherBrandGym } = await makeGym();
  const member = `member-${randomUUID().slice(0, 8)}`;
  const here = await makeMembership(gym.id, member);
  const atSibling = await makeMembership(sibling.id, member);
  await makeMembership(otherBrandGym.id, member); // decoy: brand khác
  await makeMembership(sibling.id, 'member-someone-else'); // decoy: người khác
  const complaint = await makeComplaint(gym.id, member);
  const body = ok(await call('GET', `/admin/complaints/${complaint.id}/membership-options`, newAdmin().tok), 200, 'options');
  assert.deepEqual(body.items.map((i: any) => i.membershipId).sort(), [here.id, atSibling.id].sort());
  const by = Object.fromEntries(body.items.map((i: any) => [i.membershipId, i]));
  assert.equal(by[atSibling.id].purchaseGymId, sibling.id);
  assert.equal(by[atSibling.id].refundable, true);
  assert.equal(by[here.id].purchaseGymId, gym.id);
});

test('openCase: membership mua ở chi nhánh khác cùng brand gắn được (201, chốt báo giá hoàn); brand khác / người khác -> 409 MEMBERSHIP_MISMATCH', { skip }, async () => {
  const admin = newAdmin();
  const { gym } = await makeGym();
  const sibling = await makeSiblingGym(gym.id);
  const { gym: otherBrandGym } = await makeGym();
  const reporter = `member-${randomUUID().slice(0, 8)}`;
  const complaint = await makeComplaint(gym.id, reporter);
  const open = (b: unknown) => call('POST', `/admin/complaints/${complaint.id}/case`, admin.tok, b);

  const otherBrand = await makeMembership(otherBrandGym.id, reporter);
  assert.equal((await open({ caseClass: 'MEM_TXN', membershipId: otherBrand.id })).body.error.code, 'MEMBERSHIP_MISMATCH');
  const someoneElse = await makeMembership(sibling.id, 'member-other');
  assert.equal((await open({ caseClass: 'MEM_TXN', membershipId: someoneElse.id })).body.error.code, 'MEMBERSHIP_MISMATCH');
  assert.equal(await prisma.gymComplaintCase.count({ where: { complaintId: complaint.id } }), 0, 'bị từ chối thì không ghi gì');

  const cross = await makeMembership(sibling.id, reporter, { price: 300_000, days: 30 });
  const r = await open({ caseClass: 'MEM_TXN', membershipId: cross.id });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const c = await prisma.gymComplaintCase.findFirstOrThrow({ where: { complaintId: complaint.id } });
  assert.equal(c.gymId, gym.id, 'hồ sơ vẫn thuộc chi nhánh bị khiếu nại');
  assert.equal(c.membershipId, cross.id);
  const quote = await prisma.gymCaseRefundQuote.findUniqueOrThrow({ where: { caseId: c.id } });
  assert.equal(quote.membershipId, cross.id);
  assert.equal(Number(quote.pricePaid), 300_000, 'báo giá lấy từ chính membership');
});

test('assertRefundable: cùng brand khác chi nhánh -> qua; brand khác -> 409 MEMBERSHIP_MISMATCH; gym không brand giữ quy tắc gymId', { skip }, async () => {
  const { gym } = await makeGym();
  const sibling = await makeSiblingGym(gym.id);
  const { gym: otherBrandGym } = await makeGym();
  const reporter = `member-${randomUUID().slice(0, 8)}`;
  const complaint = await makeComplaint(gym.id, reporter);
  const caseFor = (membershipId: string) => ({ id: complaint.id, gymId: gym.id, membershipId, reporterUserId: reporter });
  const cross = await makeMembership(sibling.id, reporter);
  // chưa có báo giá -> lỗi KHÁC mismatch chứng tỏ đã qua bước kiểm brand
  await assert.rejects(() => assertRefundable(prisma, caseFor(cross.id)), (e: any) => e.code === 'REFUND_QUOTE_MISSING');
  const other = await makeMembership(otherBrandGym.id, reporter);
  await assert.rejects(() => assertRefundable(prisma, caseFor(other.id)), (e: any) => e.code === 'MEMBERSHIP_MISMATCH');

  // gym không brand: chỉ gói mua ngay tại đó
  const legacy = await prisma.gym.create({ data: { ownerId: gym.ownerId, brandId: null, name: 'Legacy', address: 'x', status: 'APPROVED' } });
  const legacyComplaint = await makeComplaint(legacy.id, reporter);
  try {
    const atLegacy = await prisma.gymMembershipContract.create({
      data: { gymId: legacy.id, planId: cross.planId, clientId: reporter, priceAtPurchase: 300_000, durationDaysSnapshot: 30, status: 'ACTIVE', startDate: new Date(), endDate: new Date(Date.now() + 86_400_000), paymentTxnId: 'txn-legacy' },
    });
    const lc = { id: legacyComplaint.id, gymId: legacy.id, reporterUserId: reporter };
    await assert.rejects(() => assertRefundable(prisma, { ...lc, membershipId: atLegacy.id }), (e: any) => e.code === 'REFUND_QUOTE_MISSING');
    await assert.rejects(() => assertRefundable(prisma, { ...lc, membershipId: cross.id }), (e: any) => e.code === 'MEMBERSHIP_MISMATCH');
    await prisma.gymMembershipContract.delete({ where: { id: atLegacy.id } });
  } finally {
    await prisma.gymComplaint.deleteMany({ where: { gymId: legacy.id } });
    await prisma.gym.delete({ where: { id: legacy.id } });
  }
});
test('đường tiền: hồ sơ MEM_CLOSED với membership mua ở chi nhánh khác cùng brand -> thực thi hoàn đúng membership đó, một lần (khóa idempotency / guard giữ nguyên)', { skip }, async () => {
  const d = await driveToProposal({ caseClass: 'MEM_CLOSED', finding: 'ESTABLISHED', membershipAtSiblingBranch: true });
  assert.equal(d.proposal.outcome, 'REFUND_GYM_CLOSED');
  assert.equal((await approve(d)).status, 200);
  const m = await prisma.gymMembershipContract.findUniqueOrThrow({ where: { id: d.membershipId! } });
  assert.notEqual(m.gymId, d.gymId, 'mua ở chi nhánh khác với chi nhánh bị khiếu nại');

  const calls: Array<{ membershipId: string; reason: string }> = [];
  const deps: ExecDeps = {
    refund: async (membershipId, _actor, reason) => {
      calls.push({ membershipId, reason });
      await prisma.gymMembershipContract.update({ where: { id: membershipId }, data: { status: 'CANCELLED' } });
      return { refundAmount: 150000, clawback: null, release: { refundedToClient: '150000.00', shortfall: '0.00' } };
    },
    replayRelease: async () => ({ refundedToClient: '150000.00', shortfall: '0.00' }),
  };
  const exec = await complaintCaseExecutionService.executeDecision({ id: d.appr.id, role: 'ADMIN' }, d.caseId, {}, deps);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { membershipId: d.membershipId, reason: 'GYM_CLOSED' });
  assert.ok(exec);
  assert.equal((await prisma.gymComplaintCase.findUniqueOrThrow({ where: { id: d.caseId } })).execStatus, 'BUSINESS_DONE');
  // chạy lại không hoàn lần hai
  await complaintCaseExecutionService.executeDecision({ id: d.appr.id, role: 'ADMIN' }, d.caseId, {}, deps).catch(() => {});
  assert.equal(calls.length, 1, 'không hoàn hai lần');
});
