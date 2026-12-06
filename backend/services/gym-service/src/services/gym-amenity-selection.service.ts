import type { Prisma } from '../generated/prisma';
import { syncFacilitiesMirrorTx } from './gym-amenity.service';
import { proposeTx } from './gym-amenity-catalog.service';
import { ListingError } from './gym-listing.schemas';

/**
 * Listing Management B3 — lựa chọn tiện ích của chi nhánh CHƯA có tin đăng công khai: chi nhánh DRAFT duy nhất của hồ
 * sơ, chi nhánh của wizard "Thêm chi nhánh" (DRAFT) và chi nhánh tạo nhanh (PENDING_REVIEW). Chi nhánh như vậy không có
 * revision, nên lựa chọn CHÍNH LÀ các dòng `gym_amenities` của nó (tiện ích catalogue) cộng các `amenity_proposals`
 * PENDING của chủ gym gắn vào nó (`gym_id`). `gyms.facilities` vẫn là bản phản chiếu (syncFacilitiesMirrorTx, nơi ghi
 * duy nhất).
 *
 * Mọi thứ ở đây chạy trong transaction của caller, nên lựa chọn được lưu (hoặc rollback) cùng với lần ghi nghiệp vụ
 * mang nó.
 */
type Tx = Prisma.TransactionClient;

export interface AmenitySelectionInput {
  amenityIds?: string[];
  proposals?: Array<{ name: string; suggestedCategory: 'FACILITY' | 'TRAINING_ZONE' | 'SERVICE' | 'RECOVERY'; note?: string }>;
  proposalIds?: string[];
}

export const hasSelection = (i: AmenitySelectionInput) => i.amenityIds !== undefined || i.proposals !== undefined || i.proposalIds !== undefined;

export interface SelectionGym {
  id: string;
  ownerId: string;
  brandId?: string | null;
}

/**
 * Áp một lựa chọn lên `gym`:
 *  - có `amenityIds`  -> `gym_amenities` của gym thành đúng những cái đó (cộng các dòng catalogue mà `proposals` khớp); vắng -> giữ các dòng hiện có (dòng khớp được thêm vào);
 *  - `proposals`      -> mỗi cái đi qua thuật toán chủ gym plan 12.3 (proposeTx): tên catalogue ACTIVE trả về thành một tiện ích đã khớp và được chọn, nếu không là một đề xuất PENDING gắn vào gym này;
 *  - có `proposalIds` -> đúng những đề xuất PENDING của chủ gym (cộng những cái vừa đề xuất) vẫn gắn với gym; mọi đề xuất PENDING khác của chủ gym cho gym này bị CANCELLED. Vắng -> đề xuất không bị đụng.
 * Id tiện ích DISABLED / không biết là 422. Trả số lượng kết quả. Caller giữ bất kỳ khóa dòng nào nó cần.
 */
export async function applyAmenitySelectionTx(
  tx: Tx,
  gym: SelectionGym,
  actorUserId: string,
  input: AmenitySelectionInput,
): Promise<{ amenityCount: number; pendingProposalCount: number }> {
  const matchedIds: string[] = [];
  const keepProposalIds = new Set<string>(input.proposalIds ?? []);

  for (const p of input.proposals ?? []) {
    const res = await proposeTx(tx, { ownerId: gym.ownerId, actorUserId, gym, name: p.name, suggestedCategory: p.suggestedCategory, note: p.note });
    if ('matchedAmenity' in res.body) {
      matchedIds.push(res.body.matchedAmenity.id);
    } else {
      // mỗi (chủ gym, chi nhánh, tên) một đề xuất PENDING: đây luôn là đề xuất của CHÍNH chi nhánh này
      keepProposalIds.add(res.body.proposal.id);
    }
  }

  if (input.proposalIds !== undefined) {
    const mine = await tx.amenityProposal.findMany({
      where: { id: { in: [...keepProposalIds] }, ownerUserId: gym.ownerId, gymId: gym.id, status: 'PENDING' },
      select: { id: true },
    });
    const ok = new Set(mine.map((m) => m.id));
    const bad = [...keepProposalIds].filter((id) => !ok.has(id));
    if (bad.length > 0) {
      throw new ListingError(422, 'PROPOSAL_INVALID', 'Có đề xuất tiện ích không còn hiệu lực hoặc không thuộc chi nhánh này.', { proposalIds: bad });
    }
    // mọi đề xuất PENDING khác của chi nhánh này bị chủ gym bỏ chọn: hủy nó (không gì khác tham chiếu nó)
    await tx.amenityProposal.updateMany({
      where: { gymId: gym.id, ownerUserId: gym.ownerId, status: 'PENDING', id: { notIn: [...keepProposalIds] } },
      data: { status: 'CANCELLED' },
    });
  }

  if (input.amenityIds !== undefined || matchedIds.length > 0) {
    const wantedIds = [...new Set([...(input.amenityIds ?? []), ...matchedIds])];
    const rows = wantedIds.length ? await tx.amenity.findMany({ where: { id: { in: wantedIds } } }) : [];
    const byId = new Map(rows.map((r) => [r.id, r]));
    const unknown = wantedIds.filter((id) => !byId.has(id));
    if (unknown.length > 0) throw new ListingError(422, 'AMENITY_UNKNOWN', 'Tiện ích không hợp lệ.', { amenityIds: unknown });
    const disabled = rows.filter((r) => r.status !== 'ACTIVE');
    if (disabled.length > 0) {
      throw new ListingError(422, 'AMENITY_DISABLED', `Tiện ích đã ngừng trong danh mục: ${disabled.map((r) => r.name).join(', ')}`, {
        amenityIds: disabled.map((r) => r.id),
      });
    }
    if (input.amenityIds !== undefined) {
      await tx.gymAmenity.deleteMany({ where: { gymId: gym.id, amenityId: { notIn: wantedIds } } });
    }
    if (wantedIds.length > 0) {
      await tx.gymAmenity.createMany({ data: wantedIds.map((amenityId) => ({ gymId: gym.id, amenityId })), skipDuplicates: true });
    }
    await syncFacilitiesMirrorTx(tx, gym.id);
  }

  return selectionCountsTx(tx, gym);
}

/** Tiện ích catalogue ACTIVE gắn với chi nhánh, và các đề xuất PENDING của chủ gym gắn vào nó. */
export async function selectionCountsTx(tx: Tx, gym: Pick<SelectionGym, 'id' | 'ownerId'>): Promise<{ amenityCount: number; pendingProposalCount: number }> {
  const [amenityCount, pendingProposalCount] = await Promise.all([
    tx.gymAmenity.count({ where: { gymId: gym.id, amenity: { status: 'ACTIVE' } } }),
    tx.amenityProposal.count({ where: { gymId: gym.id, ownerUserId: gym.ownerId, status: 'PENDING' } }),
  ]);
  return { amenityCount, pendingProposalCount };
}
