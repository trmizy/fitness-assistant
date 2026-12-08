import test from 'node:test';
import assert from 'node:assert/strict';
import { brandService } from '../services/brand.service';
import { brandRepository } from '../repositories/brand.repository';
import { gymService } from '../services/gym.service';
import { gymRepository } from '../repositories/gym.repository';
import { membershipRepository } from '../repositories/membership.repository';

/**
 * Vòng 4 / Phase C — C1 (brand name moderation), C2 (gym name/address moderation), C3 (gym
 * operational status, independent from moderation `status`), C4 (moving a gym between brands).
 *
 * Unit style throughout (patch the repository singletons, exercise the real service function)
 * — same convention as gym-status-guards.test.ts / activate-rechecks-gym-status.test.ts.
 */

function patch<T extends object, K extends keyof T>(obj: T, key: K, impl: unknown): () => void {
  const original = obj[key];
  obj[key] = impl as T[K];
  return () => {
    obj[key] = original;
  };
}

// ── C1: brand rename moderation ─────────────────────────────────────────

test('C1 — createBrand đặt pendingName = tên gõ vào, approvedName vẫn chưa có (chưa duyệt)', async () => {
  let createdWith: any = null;
  const restore = patch(brandRepository, 'create', async (data: any) => {
    createdWith = data;
    return { id: 'brand-1', ...data };
  });
  try {
    await brandService.createBrand('owner-1', { name: '  Gym Chain X  ' });
  } finally {
    restore();
  }
  assert.equal(createdWith.name, 'Gym Chain X', 'createBrand already trimmed name before this phase — unchanged');
  assert.equal(createdWith.pendingName, 'Gym Chain X');
  assert.equal(createdWith.approvedName, undefined);
});

test('C1 — updateBrand (đổi tên) chỉ dời pendingName, approvedName giữ nguyên (chưa hiện công khai)', async () => {
  const brand = { id: 'brand-1', ownerId: 'owner-1', name: 'Old Name', approvedName: 'Old Name', pendingName: null };
  let updatedWith: any = null;
  const restores = [
    patch(brandRepository, 'findById', async () => ({ ...brand })),
    patch(brandRepository, 'update', async (_id: string, data: any) => {
      updatedWith = data;
      return { ...brand, ...data };
    }),
  ];
  try {
    await brandService.updateBrand('brand-1', 'owner-1', { name: 'New Name' });
  } finally {
    restores.forEach((r) => r());
  }
  assert.equal(updatedWith.name, 'New Name');
  assert.equal(updatedWith.pendingName, 'New Name');
  assert.equal(updatedWith.approvedName, undefined, 'approveRename never sets approvedName as part of a plain rename');
});

test('C1 — approveRename thăng pendingName lên approvedName và xoá pendingName', async () => {
  const brand = { id: 'brand-1', ownerId: 'owner-1', name: 'New Name', approvedName: 'Old Name', pendingName: 'New Name' };
  let updatedWith: any = null;
  const restores = [
    patch(brandRepository, 'findById', async () => ({ ...brand })),
    patch(brandRepository, 'update', async (_id: string, data: any) => {
      updatedWith = data;
      return { ...brand, ...data };
    }),
  ];
  try {
    await brandService.approveRename('brand-1', 'admin-1');
  } finally {
    restores.forEach((r) => r());
  }
  assert.equal(updatedWith.approvedName, 'New Name');
  assert.equal(updatedWith.pendingName, null);
});

test('C1 — approveRename khi không có gì đang chờ duyệt thì bị từ chối (409)', async () => {
  const brand = { id: 'brand-1', ownerId: 'owner-1', name: 'X', approvedName: 'X', pendingName: null };
  const restore = patch(brandRepository, 'findById', async () => ({ ...brand }));
  try {
    await assert.rejects(
      () => brandService.approveRename('brand-1', 'admin-1'),
      (e: any) => e.status === 409,
    );
  } finally {
    restore();
  }
});

// ── Gym's own first approval + brand's first-branch approval (gymService.setStatus) ─────

test('gymService.setStatus — lần đầu duyệt gym cũng thăng approvedName/approvedAddress của gym VÀ approvedName của brand (nếu đây là chi nhánh đầu tiên được duyệt)', async () => {
  const gym = {
    id: 'gym-1', ownerId: 'owner-1', brandId: 'brand-1',
    name: 'Gym A', pendingName: 'Gym A', approvedName: null,
    address: '123 St', pendingAddress: '123 St', approvedAddress: null,
  };
  const brand = { id: 'brand-1', ownerId: 'owner-1', name: 'Chain X', pendingName: 'Chain X', approvedName: null };
  const gymUpdates: any[] = [];
  const brandUpdates: any[] = [];
  const restores = [
    patch(gymRepository, 'findById', async () => ({ ...gym })),
    patch(gymRepository, 'update', async (_id: string, data: any) => {
      gymUpdates.push(data);
      return { ...gym, ...data };
    }),
    patch(gymRepository, 'updateStatus', async (_id: string, status: any) => ({ ...gym, status })),
    patch(brandRepository, 'findById', async () => ({ ...brand })),
    patch(brandRepository, 'update', async (_id: string, data: any) => {
      brandUpdates.push(data);
      return { ...brand, ...data };
    }),
  ];
  try {
    await gymService.setStatus('gym-1', 'APPROVED');
  } finally {
    restores.forEach((r) => r());
  }
  assert.equal(gymUpdates.length, 1, 'gym approvedName/approvedAddress promoted exactly once');
  assert.equal(gymUpdates[0].approvedName, 'Gym A');
  assert.equal(gymUpdates[0].approvedAddress, '123 St');
  assert.equal(gymUpdates[0].pendingName, null);
  assert.equal(brandUpdates.length, 1, "brand's first-branch approval fired");
  assert.equal(brandUpdates[0].approvedName, 'Chain X');
});

test('gymService.setStatus — duyệt lại lần hai (đã từng APPROVED trước đó) KHÔNG âm thầm thăng một pending rename mới', async () => {
  const gym = {
    id: 'gym-1', ownerId: 'owner-1', brandId: null,
    name: 'Renamed Without Approval', pendingName: 'Renamed Without Approval', approvedName: 'Original Approved Name',
    address: '123 St', pendingAddress: null, approvedAddress: '123 St',
  };
  const gymUpdates: any[] = [];
  const restores = [
    patch(gymRepository, 'findById', async () => ({ ...gym })),
    patch(gymRepository, 'update', async (_id: string, data: any) => {
      gymUpdates.push(data);
      return { ...gym, ...data };
    }),
    patch(gymRepository, 'updateStatus', async (_id: string, status: any) => ({ ...gym, status })),
  ];
  try {
    await gymService.setStatus('gym-1', 'APPROVED'); // e.g. re-approved after a SUSPENDED appeal
  } finally {
    restores.forEach((r) => r());
  }
  assert.equal(gymUpdates.length, 0, 'approvedName is already non-null — must not re-promote a pending rename outside approveRename');
});

// ── C2: gym rename/address moderation ───────────────────────────────────

test('C2 — updateOwnedGym đổi tên/địa chỉ sau khi đã duyệt chỉ dời pendingName/pendingAddress, approvedX giữ nguyên', async () => {
  const gym = {
    id: 'gym-1', ownerId: 'owner-1', brandId: null,
    name: 'Old Name', pendingName: null, approvedName: 'Old Name',
    address: 'Old Address', pendingAddress: null, approvedAddress: 'Old Address',
  };
  let updatedWith: any = null;
  const restores = [
    patch(gymRepository, 'findById', async () => ({ ...gym })),
    patch(gymRepository, 'update', async (_id: string, data: any) => {
      updatedWith = data;
      return { ...gym, ...data };
    }),
  ];
  try {
    await gymService.updateOwnedGym('gym-1', 'owner-1', { name: 'New Name', address: 'New Address' });
  } finally {
    restores.forEach((r) => r());
  }
  assert.equal(updatedWith.name, 'New Name');
  assert.equal(updatedWith.pendingName, 'New Name');
  assert.equal(updatedWith.address, 'New Address');
  assert.equal(updatedWith.pendingAddress, 'New Address');
  assert.equal(updatedWith.approvedName, undefined, 'public-facing name must not move until approveRename');
  assert.equal(updatedWith.approvedAddress, undefined);
});

// Listing Management B1 (plan B3): `description` is part of the public listing, so on a branch that has left DRAFT it is
// no longer a free edit - it needs a reviewed revision (409 LISTING_REVIEW_REQUIRED, nothing written). city/phone/email
// stay free edits; a DRAFT branch (the wizard) keeps its free description edit. The second half of this file's old
// assertion ("description saves directly") encoded the behaviour the plan replaces.
test('C2 — updateOwnedGym: city/phone/email vẫn tự do sửa; description của chi nhánh đã rời DRAFT thì 409 LISTING_REVIEW_REQUIRED', async () => {
  const gym = { id: 'gym-1', ownerId: 'owner-1', brandId: null, status: 'APPROVED', name: 'N', pendingName: null, approvedName: 'N', address: 'A', pendingAddress: null, approvedAddress: 'A' };
  let updatedWith: any = null;
  const restores = [
    patch(gymRepository, 'findById', async () => ({ ...gym })),
    patch(gymRepository, 'update', async (_id: string, data: any) => {
      updatedWith = data;
      return { ...gym, ...data };
    }),
  ];
  try {
    await assert.rejects(
      () => gymService.updateOwnedGym('gym-1', 'owner-1', { description: 'New desc', phone: '0900000001' }),
      (e: any) => e.status === 409 && e.code === 'LISTING_REVIEW_REQUIRED',
    );
    assert.equal(JSON.stringify(updatedWith), 'null', 'a refused request writes nothing - not even the other fields in the same body');
    await gymService.updateOwnedGym('gym-1', 'owner-1', { city: 'Hà Nội', phone: '0900000000', email: 'a@b.co' });
  } finally {
    restores.forEach((r) => r());
  }
  assert.equal(updatedWith.description, undefined);
  assert.equal(updatedWith.city, 'Hà Nội');
  assert.equal(updatedWith.phone, '0900000000');
  assert.equal(updatedWith.email, 'a@b.co');
  assert.equal(updatedWith.pendingName, undefined, 'editing unrelated fields must not touch name moderation at all');
});

test('C2 — gymService.approveRename chỉ thăng đúng cái đang chờ (chỉ tên, địa chỉ giữ nguyên)', async () => {
  const gym = {
    id: 'gym-1', ownerId: 'owner-1',
    name: 'New Name', pendingName: 'New Name', approvedName: 'Old Name',
    address: 'Same Address', pendingAddress: null, approvedAddress: 'Same Address',
  };
  let updatedWith: any = null;
  const restores = [
    patch(gymRepository, 'findById', async () => ({ ...gym })),
    patch(gymRepository, 'update', async (_id: string, data: any) => {
      updatedWith = data;
      return { ...gym, ...data };
    }),
  ];
  try {
    await gymService.approveRename('gym-1');
  } finally {
    restores.forEach((r) => r());
  }
  assert.equal(updatedWith.approvedName, 'New Name');
  assert.equal(updatedWith.pendingName, null);
  assert.equal(updatedWith.approvedAddress, undefined, 'address had nothing pending — must stay untouched');
});

test('C2 — approveRename khi không có gì đang chờ (cả tên lẫn địa chỉ) thì bị từ chối', async () => {
  const gym = { id: 'gym-1', name: 'N', pendingName: null, approvedName: 'N', address: 'A', pendingAddress: null, approvedAddress: 'A' };
  const restore = patch(gymRepository, 'findById', async () => ({ ...gym }));
  try {
    await assert.rejects(() => gymService.approveRename('gym-1'), (e: any) => e.status === 409);
  } finally {
    restore();
  }
});

// ── C3: operational status state machine ────────────────────────────────

function baseGym(overrides: Record<string, any> = {}) {
  return { id: 'gym-1', ownerId: 'owner-1', operationalStatus: 'OPEN', closureReason: null, closedAt: null, reopenedAt: null, ...overrides };
}

test('C3 — đóng cửa tạm thời (TEMPORARILY_CLOSED) mà không có lý do thì bị từ chối (400)', async () => {
  const restore = patch(gymRepository, 'findById', async () => baseGym());
  try {
    await assert.rejects(
      () => gymService.setOperationalStatus('gym-1', 'owner-1', 'TEMPORARILY_CLOSED' as any, ''),
      (e: any) => e.status === 400,
    );
  } finally {
    restore();
  }
});

test('C3 — đóng cửa tạm thời có lý do: thành công, ghi closedAt + closureReason', async () => {
  let setWith: any = null;
  const restores = [
    patch(gymRepository, 'findById', async () => baseGym()),
    patch(gymRepository, 'setOperationalStatus', async (_id: string, status: any, extra: any) => {
      setWith = { status, ...extra };
      return { ...baseGym(), operationalStatus: status, ...extra };
    }),
  ];
  try {
    await gymService.setOperationalStatus('gym-1', 'owner-1', 'TEMPORARILY_CLOSED' as any, 'Sửa chữa hệ thống điện');
  } finally {
    restores.forEach((r) => r());
  }
  assert.equal(setWith.status, 'TEMPORARILY_CLOSED');
  assert.equal(setWith.closureReason, 'Sửa chữa hệ thống điện');
  assert.ok(setWith.closedAt instanceof Date);
});

test('C3 — mở lại (OPEN) từ TEMPORARILY_CLOSED: thành công, ghi reopenedAt, xoá closureReason', async () => {
  let setWith: any = null;
  const restores = [
    patch(gymRepository, 'findById', async () => baseGym({ operationalStatus: 'TEMPORARILY_CLOSED', closureReason: 'Sửa chữa' })),
    patch(gymRepository, 'setOperationalStatus', async (_id: string, status: any, extra: any) => {
      setWith = { status, ...extra };
      return { ...baseGym(), operationalStatus: status, ...extra };
    }),
  ];
  try {
    await gymService.setOperationalStatus('gym-1', 'owner-1', 'OPEN' as any);
  } finally {
    restores.forEach((r) => r());
  }
  assert.equal(setWith.status, 'OPEN');
  assert.equal(setWith.closureReason, null);
  assert.ok(setWith.reopenedAt instanceof Date);
});

test('C3 — không thể "mở lại" một gym đang OPEN sẵn (cùng trạng thái) — 409', async () => {
  const restore = patch(gymRepository, 'findById', async () => baseGym());
  try {
    await assert.rejects(
      () => gymService.setOperationalStatus('gym-1', 'owner-1', 'OPEN' as any),
      (e: any) => e.status === 409,
    );
  } finally {
    restore();
  }
});

test('C3 — PERMANENTLY_CLOSED là trạng thái cuối — không đổi được nữa dù đổi sang gì', async () => {
  const restore = patch(gymRepository, 'findById', async () => baseGym({ operationalStatus: 'PERMANENTLY_CLOSED' }));
  try {
    await assert.rejects(
      () => gymService.setOperationalStatus('gym-1', 'owner-1', 'OPEN' as any),
      (e: any) => e.status === 409,
    );
  } finally {
    restore();
  }
});

test('C3 — listPermanentlyClosedNeedingReview trả kèm số hội viên ACTIVE cần admin xử lý hoàn tiền', async () => {
  const restores = [
    patch(gymRepository, 'findPermanentlyClosed', async () => [baseGym({ operationalStatus: 'PERMANENTLY_CLOSED' }) as any]),
    // Gym không brand (baseGym không có brandId): phạm vi hoàn tiền là membership ACTIVE mua ngay tại gym đó.
    patch(membershipRepository, 'findActiveByGyms', async () => [{ id: 'm1', status: 'ACTIVE' }, { id: 'm2', status: 'ACTIVE' }] as any),
  ];
  let result: any;
  try {
    result = await gymService.listPermanentlyClosedNeedingReview();
  } finally {
    restores.forEach((r) => r());
  }
  assert.equal(result.length, 1);
  assert.equal(result[0].activeMembershipCount, 2);
  assert.equal(result[0].brandStillOperating, false);
});

// ── C3: who may close — permanent closure is OWNER-only ──────────────────
//
// `ownerId` (2nd argument) is the owner PRINCIPAL the gym is keyed to; a MANAGER calls with
// their owner's id there, so it cannot tell the two apart. The actor (last argument) is who is
// actually logged in — that is what the role rule and the `closedBy` stamp are based on.

const OWNER_ACTOR = { userId: 'owner-1', role: 'OWNER' as const };
const MANAGER_ACTOR = { userId: 'manager-9', role: 'MANAGER' as const };

/** Patches the three repository calls a closure touches; returns what was written (if anything). */
function stubClosure(gym: Record<string, any> = baseGym()) {
  const writes: any[] = [];
  const restores = [
    patch(gymRepository, 'findById', async () => gym),
    patch(gymRepository, 'setOperationalStatus', async (_id: string, status: any, extra: any) => {
      writes.push({ status, ...extra });
      return { ...gym, operationalStatus: status, ...extra };
    }),
    patch(membershipRepository, 'findActiveByGyms', async () => [] as any),
  ];
  return { writes, restore: () => restores.forEach((r) => r()) };
}

test('C3 — MANAGER đóng cửa VĨNH VIỄN chi nhánh mình phụ trách → 403 OWNER_ROLE_REQUIRED, không ghi gì', async () => {
  const { writes, restore } = stubClosure();
  try {
    await assert.rejects(
      () => gymService.setOperationalStatus('gym-1', 'owner-1', 'PERMANENTLY_CLOSED' as any, 'Hết hợp đồng thuê', undefined, MANAGER_ACTOR),
      (e: any) => e.status === 403 && e.code === 'OWNER_ROLE_REQUIRED',
    );
  } finally {
    restore();
  }
  assert.equal(writes.length, 0, 'a refused closure must not touch the gym row');
});

test('C3 — đóng cửa vĩnh viễn mà không biết ai đang thao tác → từ chối (fail-closed), không ghi gì', async () => {
  const { writes, restore } = stubClosure();
  try {
    await assert.rejects(
      () => gymService.setOperationalStatus('gym-1', 'owner-1', 'PERMANENTLY_CLOSED' as any, 'Hết hợp đồng thuê'),
      (e: any) => e.status === 403 && e.code === 'OWNER_ROLE_REQUIRED',
    );
  } finally {
    restore();
  }
  assert.equal(writes.length, 0);
});

test('C3 — OWNER đóng cửa vĩnh viễn: thành công, ghi người thực hiện + thời điểm + lý do', async () => {
  const { writes, restore } = stubClosure();
  try {
    await gymService.setOperationalStatus('gym-1', 'owner-1', 'PERMANENTLY_CLOSED' as any, '  Hết hợp đồng thuê  ', undefined, OWNER_ACTOR);
  } finally {
    restore();
  }
  assert.equal(writes.length, 1);
  assert.equal(writes[0].status, 'PERMANENTLY_CLOSED');
  assert.equal(writes[0].closedBy, 'owner-1');
  assert.equal(writes[0].closureReason, 'Hết hợp đồng thuê');
  assert.ok(writes[0].closedAt instanceof Date);
  assert.equal(writes[0].expectedReopenAt, null, 'a permanent closure has no reopen date');
});

test('C3 — OWNER đóng cửa vĩnh viễn vẫn phải có lý do (400)', async () => {
  const { writes, restore } = stubClosure();
  try {
    await assert.rejects(
      () => gymService.setOperationalStatus('gym-1', 'owner-1', 'PERMANENTLY_CLOSED' as any, '   ', undefined, OWNER_ACTOR),
      (e: any) => e.status === 400,
    );
  } finally {
    restore();
  }
  assert.equal(writes.length, 0);
});

test('C3 — OWNER của đối tác KHÁC không đóng được chi nhánh này (403 từ getOwnedGym), không ghi gì', async () => {
  const { writes, restore } = stubClosure(baseGym({ ownerId: 'owner-1' }));
  try {
    await assert.rejects(
      () =>
        gymService.setOperationalStatus('gym-1', 'owner-2', 'PERMANENTLY_CLOSED' as any, 'Không phải của tôi', undefined, {
          userId: 'owner-2',
          role: 'OWNER',
        }),
      (e: any) => e.status === 403 && e.code !== 'OWNER_ROLE_REQUIRED',
    );
  } finally {
    restore();
  }
  assert.equal(writes.length, 0);
});

test('C3 — MANAGER vẫn TẠM đóng cửa được; closedBy là chính người quản lý, KHÔNG phải chủ sở hữu', async () => {
  const { writes, restore } = stubClosure();
  try {
    await gymService.setOperationalStatus('gym-1', 'owner-1', 'TEMPORARILY_CLOSED' as any, 'Bảo trì', undefined, MANAGER_ACTOR);
  } finally {
    restore();
  }
  assert.equal(writes.length, 1);
  assert.equal(writes[0].status, 'TEMPORARILY_CLOSED');
  assert.equal(writes[0].closedBy, 'manager-9', 'ownerId is the principal — the audit stamp must be the actor');
});

test('C3 — MANAGER vẫn mở lại được chi nhánh đang tạm đóng; dấu "ai đóng" được xoá cùng lý do', async () => {
  const { writes, restore } = stubClosure(
    baseGym({ operationalStatus: 'TEMPORARILY_CLOSED', closureReason: 'Bảo trì', closedBy: 'manager-9' }),
  );
  try {
    await gymService.setOperationalStatus('gym-1', 'owner-1', 'OPEN' as any, undefined, undefined, MANAGER_ACTOR);
  } finally {
    restore();
  }
  assert.equal(writes.length, 1);
  assert.equal(writes[0].status, 'OPEN');
  assert.equal(writes[0].closureReason, null);
  assert.equal(writes[0].closedBy, null);
});

// ── C4: moving a gym between brands — REMOVED ────────────────────────────
//
// The three tests that used to live here ("updateOwnedGym với brandId hợp lệ...",
// "...brandId: null thì tháo gym...", "...không thể gắn gym vào brand của người khác")
// covered a capability that GYM_BRANCH_FORM_SPEC.md §51/§79/§89 explicitly forbids: an owner
// moving a branch to a different brand they own, or detaching it to a standalone (no-brand)
// state. That capability predated the one-partner-one-brand invariant and directly
// contradicted it once the invariant existed. Removed from gymService.updateOwnedGym and
// gymUpdateSchema, confirmed with the user before removing — see this session's
// GYM_BRANCH_FORM_SPEC.md "Known Conflict" section for the full reasoning. Existing rows
// already standalone/reassigned from before this removal are left untouched; only the
// ability to create new ones going forward is gone.
