/**
 * GET /gyms/:id — `brandBranches[i]` mang trạng thái mở cửa + giờ mở cửa riêng của từng chi nhánh.
 * Evidence label: TEST FIXTURE (không DB: repository bị thay bằng stub, đếm số lần gọi truy vấn giờ mở cửa).
 * Bản chạy trên DB thật nằm ở gym-public-brand-branches.integration.test.ts (BACKEND INTEGRATION).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { toPublicBrandBranchDto, toPublicOperatingHours, gymPublicRepository } from '../services/gym-public';
import { gymService } from '../services/gym.service';
import { gymHoursRepository } from '../repositories/gym-hours.repository';
import { reviewRepository } from '../repositories/review.repository';

const DAYS = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'] as const;
const week = (open: number, close: number) =>
  DAYS.map((day) => ({ day, type: 'OPEN', openMinute: open, closeMinute: close }));

const branchRow = (id: string, operationalStatus: string) => ({
  id, name: `raw ${id}`, approvedName: `Name ${id}`, address: `raw addr ${id}`, approvedAddress: `Addr ${id}`,
  latitude: 10.7, longitude: 106.6, operationalStatus,
});

test('toPublicBrandBranchDto: temporarily closed -> isOpen false / isTemporarilyClosed true; OPEN -> the opposite', () => {
  const closed = toPublicBrandBranchDto(branchRow('b', 'TEMPORARILY_CLOSED'), []);
  assert.equal(closed.isOpen, false);
  assert.equal(closed.isTemporarilyClosed, true);
  const open = toPublicBrandBranchDto(branchRow('a', 'OPEN'), []);
  assert.equal(open.isOpen, true);
  assert.equal(open.isTemporarilyClosed, false);
  const perm = toPublicBrandBranchDto(branchRow('c', 'PERMANENTLY_CLOSED'), []);
  assert.equal(perm.isOpen, false);
  assert.equal(perm.isTemporarilyClosed, false);
});

test('toPublicBrandBranchDto: approved name/address win, no hours -> [], hours use the exact top-level shape, no private columns', () => {
  const rows = week(300, 1260);
  const dto = toPublicBrandBranchDto(branchRow('a', 'OPEN'), rows);
  assert.deepEqual(dto.operatingHours, toPublicOperatingHours(rows));
  assert.equal(dto.operatingHours.length, 7);
  assert.equal(dto.name, 'Name a');
  assert.equal(dto.address, 'Addr a');
  assert.deepEqual(toPublicBrandBranchDto(branchRow('b', 'OPEN'), []).operatingHours, []);
  assert.deepEqual(Object.keys(dto).sort(), ['address', 'id', 'isOpen', 'isTemporarilyClosed', 'latitude', 'longitude', 'name', 'operatingHours']);
});

test('getApprovedById: each branch gets ITS OWN hours, hours are fetched in ONE query, viewed gym agrees with top level', async () => {
  const hoursA = week(300, 1260);
  const hoursB = DAYS.map((day) => (day === 'SUNDAY' ? { day, type: 'CLOSED', openMinute: null, closeMinute: null } : { day, type: 'OPEN', openMinute: 480, closeMinute: 1200 }));
  const rowsByGym: Record<string, any[]> = { A: hoursA, B: hoursB, C: [] };
  const siblings = [branchRow('A', 'OPEN'), branchRow('B', 'OPEN'), branchRow('C', 'OPEN')];

  let findByGymsCalls = 0;
  let findByGymCalls = 0;
  let lastIds: string[] = [];
  const restore: Array<() => void> = [];
  const swap = (obj: any, key: string, impl: unknown) => {
    const orig = obj[key];
    obj[key] = impl;
    restore.push(() => { obj[key] = orig; });
  };
  swap(gymPublicRepository, 'findPublishedById', async (id: string) => ({
    id, brandId: 'brand-1', brand: null, photos: [], amenities: [], operationalStatus: 'OPEN',
    name: 'n', approvedName: 'n', address: 'a', approvedAddress: 'a', facilities: [], status: 'APPROVED',
  }));
  swap(gymPublicRepository, 'findPublishedBranchesOfBrand', async () => siblings);
  swap(reviewRepository, 'aggregateForGym', async () => ({ averageRating: 0, count: 0 }));
  swap(gymHoursRepository, 'findByGyms', async (ids: string[]) => {
    findByGymsCalls += 1;
    lastIds = ids;
    return new Map(ids.map((id) => [id, rowsByGym[id] ?? []]));
  });
  swap(gymHoursRepository, 'findByGym', async () => { findByGymCalls += 1; return []; });
  try {
    const detail: any = await gymService.getApprovedById('A');
    assert.equal(findByGymsCalls, 1, 'one batched hours query regardless of branch count');
    assert.equal(findByGymCalls, 0, 'no per-branch hours query');
    assert.deepEqual([...lastIds].sort(), ['A', 'B', 'C']);

    const byId = Object.fromEntries(detail.brandBranches.map((b: any) => [b.id, b]));
    assert.deepEqual(byId.A.operatingHours, toPublicOperatingHours(hoursA));
    assert.deepEqual(byId.B.operatingHours, toPublicOperatingHours(hoursB));
    assert.notDeepEqual(byId.A.operatingHours, byId.B.operatingHours, 'different hours stay different');
    assert.deepEqual(byId.C.operatingHours, [], 'no hours -> []');
    // The viewed gym's own entry agrees with the top-level values.
    assert.deepEqual(byId.A.operatingHours, detail.operatingHours);
    assert.equal(byId.A.isOpen, detail.isOpen);
    assert.equal(byId.A.isTemporarilyClosed, detail.isTemporarilyClosed);
  } finally {
    for (const r of restore.reverse()) r();
  }
});
