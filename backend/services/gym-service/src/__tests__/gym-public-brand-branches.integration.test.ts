/**
 * GET /gyms/:id — `brandBranches[i]` mang isOpen / isTemporarilyClosed / operatingHours của từng chi nhánh.
 * Evidence label: BACKEND INTEGRATION (service thật + DB test cô lập `*_test`; không HTTP, không docker). Chạy qua
 * `npm test` (preload db-isolation) — không có TEST_DATABASE_URL hợp lệ thì SKIPPED, không ghi gì.
 *
 * Ghi chú: findPublishedBranchesOfBrand dùng gymPublicWhere (APPROVED + OPEN + owner không bị ẩn), nên chi nhánh
 * anh em TEMPORARILY_CLOSED / PERMANENTLY_CLOSED / chưa duyệt KHÔNG có mặt trong brandBranches (hành vi không đổi).
 */
import assert from 'node:assert/strict';
import { guardedTest as test, skip } from './test-db-guard';
import { cleanupRegistry, makeGym, makeOwner, newRegistry, seed } from './listing-b1.test-helpers';

const reg = newRegistry();
let prisma: typeof import('../repositories/prisma').prisma;
let gymService: typeof import('../services/gym.service').gymService;
let gymHoursRepository: typeof import('../repositories/gym-hours.repository').gymHoursRepository;

const DAYS = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'] as const;
async function saveHours(gymId: string, open: number, close: number) {
  await seed((tx) =>
    tx.gymOperatingHours.createMany({
      data: DAYS.map((day) => (day === 'SUNDAY' ? { gymId, day, type: 'CLOSED' as const } : { gymId, day, type: 'OPEN' as const, openMinute: open, closeMinute: close })),
    }),
  );
}

const fx = {} as { a: string; b: string; c: string; closed: string };

test.before(async () => {
  if (skip) return;
  prisma = (await import('../repositories/prisma')).prisma;
  ({ gymService } = await import('../services/gym.service'));
  ({ gymHoursRepository } = await import('../repositories/gym-hours.repository'));
  const owner = await makeOwner(reg);
  fx.a = await makeGym(reg, { ownerId: owner.ownerId, brandId: owner.brandId, name: 'Branch A' });
  fx.b = await makeGym(reg, { ownerId: owner.ownerId, brandId: owner.brandId, name: 'Branch B' });
  fx.c = await makeGym(reg, { ownerId: owner.ownerId, brandId: owner.brandId, name: 'Branch C (no hours)' });
  fx.closed = await makeGym(reg, { ownerId: owner.ownerId, brandId: owner.brandId, name: 'Branch Closed', operationalStatus: 'TEMPORARILY_CLOSED' });
  await saveHours(fx.a, 300, 1260);
  await saveHours(fx.b, 480, 1200);
  await saveHours(fx.closed, 360, 1080);
});

test.after(async () => {
  if (skip) return;
  await cleanupRegistry(reg); // gym_operating_hours goes with the gym (ON DELETE CASCADE)
  await prisma.$disconnect();
});

test('gymHoursRepository.findByGyms: one call, rows grouped per gym, empty array for a gym without rows', async () => {
  const map = await gymHoursRepository.findByGyms([fx.a, fx.b, fx.c]);
  assert.equal(map.get(fx.a)!.length, 7);
  assert.equal(map.get(fx.b)!.length, 7);
  assert.deepEqual(map.get(fx.c), []);
  assert.ok(map.get(fx.a)!.every((r) => r.gymId === fx.a));
  assert.equal((await gymHoursRepository.findByGyms([])).size, 0);
});

test('brandBranches: two branches with different hours each get their own; no hours -> []; viewed gym agrees with the top level', async () => {
  const detail: any = await gymService.getApprovedById(fx.a);
  const byId = Object.fromEntries(detail.brandBranches.map((b: any) => [b.id, b]));
  assert.deepEqual(Object.keys(byId).sort(), [fx.a, fx.b, fx.c].sort());
  assert.equal(byId[fx.a].operatingHours[0].openMinute, 300);
  assert.equal(byId[fx.a].operatingHours[0].closeMinute, 1260);
  assert.equal(byId[fx.b].operatingHours[0].openMinute, 480);
  assert.equal(byId[fx.b].operatingHours[0].closeMinute, 1200);
  assert.deepEqual(byId[fx.a].operatingHours[6], { day: 'SUNDAY', type: 'CLOSED', openMinute: null, closeMinute: null });
  assert.deepEqual(byId[fx.c].operatingHours, []);
  assert.deepEqual(byId[fx.a].operatingHours, detail.operatingHours);
  for (const id of [fx.a, fx.b, fx.c]) {
    assert.equal(byId[id].isOpen, true);
    assert.equal(byId[id].isTemporarilyClosed, false);
  }
  assert.ok(detail.brandBranches.every((b: any) => !('operationalStatus' in b) && !('ownerId' in b) && !('gymId' in b)), 'no private columns');
});

test('getApprovedById issues ONE gym_operating_hours query however many branches the brand has', async () => {
  const hoursQueries: string[] = [];
  const client: any = prisma;
  const orig = client.gymOperatingHours.findMany;
  client.gymOperatingHours.findMany = (...args: unknown[]) => { hoursQueries.push(JSON.stringify(args[0])); return orig.apply(client.gymOperatingHours, args); };
  try {
    const detail: any = await gymService.getApprovedById(fx.b);
    assert.ok(detail.brandBranches.length >= 3);
    assert.equal(hoursQueries.length, 1, `expected 1 hours query, got ${hoursQueries.length}`);
  } finally {
    client.gymOperatingHours.findMany = orig;
  }
});

test('a TEMPORARILY_CLOSED viewed gym: detail still served (B43), top-level flags unchanged, own hours at the top level', async () => {
  const detail: any = await gymService.getApprovedById(fx.closed);
  assert.equal(detail.isOpen, false);
  assert.equal(detail.isTemporarilyClosed, true);
  assert.equal(detail.operatingHours[0].openMinute, 360);
  // Existing rule (unchanged): the branch map only lists publicly visible (OPEN) branches.
  assert.ok(!detail.brandBranches.some((b: any) => b.id === fx.closed));
});
