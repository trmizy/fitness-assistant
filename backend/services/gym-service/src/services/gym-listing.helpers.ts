/**
 * Các khối xây dựng chung của quy trình tin đăng chi nhánh (máy trạng thái trong gym-listing.service.ts, apply + hành
 * động admin trong gym-listing-apply.service.ts). Mọi thứ ở đây nhận một `Db` để chạy trên client chung HOẶC trong một
 * transaction. Phản chiếu pt-listing.helpers.ts của user-service.
 */
import { randomUUID } from 'node:crypto';
import { logger } from '@gym-coach/shared';
import { Prisma, type PartnerAuditAction } from '../generated/prisma';
import { prisma } from '../repositories/prisma';
import { partnerAuditService } from './partner-audit.service';
import { listingPhotoStorage } from './listing-photo-storage';
import {
  COPY_FROM_CLOSED_DAYS,
  ListingError,
  MAX_AMENITIES_PER_GYM,
  MAX_GYM_PHOTOS,
  gymListingPayloadSchema,
  type GymListingPayload,
} from './gym-listing.schemas';

export type Db = Prisma.TransactionClient;

export const OPEN_STATUSES = ['DRAFT', 'PENDING'] as const;
export const CLOSED_STATUSES = ['APPROVED', 'REJECTED', 'WITHDRAWN', 'CHANGES_REQUESTED', 'STALE'] as const;
export const isOpen = (status: string) => (OPEN_STATUSES as readonly string[]).includes(status);

/** Thời hạn của presigned GET đưa trong một response xem trước / của chủ gym đã xác thực. */
export const STAGED_URL_TTL_SEC = 15 * 60;

const PHOTO_ORDER = [{ sortOrder: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }] as const;

// ── chi nhánh + tin đăng đã xuất bản của nó ──

/** Các trạng thái chi nhánh có tin đăng công khai để sửa: APPROVED, và SUSPENDED (chi nhánh bị khóa vẫn sửa được). */
export const LISTING_EDITABLE_STATUSES = ['APPROVED', 'SUSPENDED'] as const;

/**
 * Chi nhánh này có thể có revision không (chủ dự án, Phase B2 follow-up): status APPROVED hoặc SUSPENDED, và chưa đóng
 * vĩnh viễn (đóng tạm thì được). Mọi trường hợp khác là 409 LISTING_NOT_AVAILABLE; chi nhánh DRAFT (wizard) là 409
 * GYM_IS_DRAFT. `anyStatus` bỏ qua phép kiểm (lịch sử chỉ đọc).
 */
export function assertListingAvailable(
  gym: { status: string; operationalStatus: string },
  opts: { allowDraft?: boolean; anyStatus?: boolean } = {},
) {
  if (opts.anyStatus) return;
  if (gym.status === 'DRAFT') {
    if (opts.allowDraft) return;
    throw new ListingError(409, 'GYM_IS_DRAFT', 'Chi nhánh còn ở bước nháp. Hãy hoàn tất và gửi duyệt chi nhánh trước khi quản lý tin đăng.');
  }
  if (!(LISTING_EDITABLE_STATUSES as readonly string[]).includes(gym.status) || gym.operationalStatus === 'PERMANENTLY_CLOSED') {
    const why = gym.operationalStatus === 'PERMANENTLY_CLOSED' ? 'đã đóng cửa vĩnh viễn' : 'chưa được duyệt hoặc không còn ở trạng thái được chỉnh sửa tin đăng';
    throw new ListingError(409, 'LISTING_NOT_AVAILABLE', `Chi nhánh ${why} nên chưa thể chỉnh sửa tin đăng.`);
  }
}

/**
 * Chi nhánh của một request tin đăng phía CHỦ GYM. Chi nhánh không tồn tại và chi nhánh của người khác trả lời giống
 * hệt (404), nên response không dùng để dò id chi nhánh nào tồn tại (swap test, plan B19). Quy tắc status: xem
 * assertListingAvailable.
 */
export async function requireOwnedListingGym(db: Db, gymId: string, ownerId: string, opts: { allowDraft?: boolean; anyStatus?: boolean } = {}) {
  const gym = await db.gym.findUnique({ where: { id: gymId } });
  if (!gym || gym.ownerId !== ownerId) throw new ListingError(404, 'GYM_NOT_FOUND', 'Không tìm thấy chi nhánh');
  assertListingAvailable(gym, opts);
  return gym;
}

export async function requireGymExists(db: Db, gymId: string, opts: { allowDraft?: boolean; anyStatus?: boolean } = {}) {
  const gym = await db.gym.findUnique({ where: { id: gymId } });
  if (!gym) throw new ListingError(404, 'GYM_NOT_FOUND', 'Không tìm thấy chi nhánh');
  assertListingAvailable(gym, opts);
  return gym;
}

/** Khóa dòng chi nhánh: mọi lần apply / admin sửa / xử lý tiện ích cho một tin đăng chạy lần lượt. */
export async function lockGym(db: Db, gymId: string) {
  const rows = await db.$queryRaw<{ id: string; owner_id: string; status: string; listing_version: number }[]>(Prisma.sql`
    SELECT id, owner_id, status::text AS status, listing_version FROM gyms WHERE id = ${gymId} FOR UPDATE`);
  if (!rows[0]) throw new ListingError(404, 'GYM_NOT_FOUND', 'Không tìm thấy chi nhánh');
  return { id: rows[0].id, ownerId: rows[0].owner_id, status: rows[0].status, listingVersion: rows[0].listing_version };
}

type GymRow = Awaited<ReturnType<typeof prisma.gym.findUniqueOrThrow>>;
type PhotoRow = Awaited<ReturnType<typeof prisma.gymPhoto.findMany>>[number];
type GymAmenityWithAmenity = Awaited<ReturnType<typeof prisma.gymAmenity.findMany<{ include: { amenity: true } }>>>[number];

export interface PublishedState {
  gym: GymRow;
  listingVersion: number;
  listingPublishedAt: Date | null;
  payload: GymListingPayload;
  photos: PhotoRow[];
  amenities: GymAmenityWithAmenity[];
}

/** Tin đăng đã xuất bản dưới dạng payload (cùng dạng một revision mang), đọc trên `db`. */
export async function loadPublished(db: Db, gymId: string): Promise<PublishedState> {
  const gym = await db.gym.findUniqueOrThrow({ where: { id: gymId } });
  const [photos, amenities] = await Promise.all([
    db.gymPhoto.findMany({ where: { gymId, status: 'PUBLISHED' }, orderBy: [...PHOTO_ORDER] }),
    db.gymAmenity.findMany({ where: { gymId }, include: { amenity: true }, orderBy: [{ amenity: { sortOrder: 'asc' } }, { amenity: { name: 'asc' } }] }),
  ]);
  const payload: GymListingPayload = {
    description: gym.description && gym.description.trim() ? gym.description : null,
    // Các dòng tiện ích của gym, gồm cả DISABLED: một revision bỏ tiện ích đã tắt là một thay đổi thật.
    amenityIds: amenities.map((a) => a.amenityId),
    proposalIds: [],
    photoIds: photos.map((p) => p.id),
    coverPhotoId: photos.find((p) => p.isCover)?.id ?? null,
  };
  return { gym, listingVersion: gym.listingVersion, listingPublishedAt: gym.listingPublishedAt, payload, photos, amenities };
}

/** Parse payload ĐÃ LƯU (đã kiểm một lần) trở lại dạng có kiểu. */
export function parseStoredPayload(raw: unknown): GymListingPayload {
  return gymListingPayloadSchema.parse(raw);
}

// ── kiểm payload với database ──

export interface ValidateOptions {
  /** Tiện ích DISABLED được phép ở lại vì chi nhánh đã có sẵn (admin sửa trực tiếp mà không đụng tiện ích). */
  tolerateDisabledIds?: ReadonlySet<string>;
  /** Status của lời từ chối AMENITY_DISABLED: 422 khi đang sửa, 409 lúc nộp / apply (race hiếm, plan §12.3). */
  disabledStatus?: 409 | 422;
}

/**
 * Kiểm các tham chiếu trong payload và trả về bản đã chuẩn hóa:
 *  - tối đa 20 ảnh (422 PHOTO_LIMIT), mỗi ảnh thuộc chi nhánh NÀY và vẫn STAGED/PUBLISHED (422 PHOTO_NOT_OWNED); ảnh bìa là một trong số đó (ảnh đầu tiên khi chưa chọn, null khi không có);
 *  - tiện ích tồn tại (422 AMENITY_UNKNOWN) và ACTIVE (AMENITY_DISABLED, kèm danh sách);
 *  - đề xuất là đề xuất PENDING của chủ chi nhánh NÀY (422 PROPOSAL_NOT_OWNED).
 * Id của người khác và id không tồn tại trả lời giống hệt, nên response không dùng để dò chi nhánh khác.
 */
export async function validateRefs(
  db: Db,
  gym: { id: string; ownerId: string },
  payload: GymListingPayload,
  opts: ValidateOptions = {},
): Promise<GymListingPayload> {
  const photoIds = payload.photoIds;
  if (new Set(photoIds).size !== photoIds.length) {
    throw new ListingError(422, 'PHOTO_DUPLICATE', 'Một ảnh không thể xuất hiện hai lần trong tin đăng.');
  }
  if (photoIds.length > MAX_GYM_PHOTOS) {
    throw new ListingError(422, 'PHOTO_LIMIT', `Tin đăng chỉ có tối đa ${MAX_GYM_PHOTOS} ảnh.`);
  }
  if (photoIds.length > 0) {
    const found = await db.gymPhoto.findMany({
      where: { id: { in: photoIds }, gymId: gym.id, status: { in: ['STAGED', 'PUBLISHED'] } },
      select: { id: true },
    });
    if (found.length !== photoIds.length) {
      throw new ListingError(422, 'PHOTO_NOT_OWNED', 'Có ảnh không thuộc chi nhánh này hoặc không còn khả dụng.');
    }
  }
  let cover = payload.coverPhotoId;
  if (cover !== null && !photoIds.includes(cover)) {
    throw new ListingError(422, 'COVER_NOT_IN_PHOTOS', 'Ảnh bìa phải là một trong các ảnh của tin đăng.');
  }
  if (photoIds.length === 0) cover = null;
  else if (cover === null) cover = photoIds[0];

  if (payload.amenityIds.length + payload.proposalIds.length > MAX_AMENITIES_PER_GYM) {
    throw new ListingError(422, 'AMENITY_LIMIT', `Mỗi chi nhánh có tối đa ${MAX_AMENITIES_PER_GYM} tiện ích.`);
  }
  if (payload.amenityIds.length > 0) {
    const rows = await db.amenity.findMany({ where: { id: { in: payload.amenityIds } }, select: { id: true, name: true, status: true } });
    if (rows.length !== payload.amenityIds.length) {
      throw new ListingError(422, 'AMENITY_UNKNOWN', 'Có tiện ích không có trong danh mục.');
    }
    const disabled = rows.filter((r) => r.status !== 'ACTIVE' && !opts.tolerateDisabledIds?.has(r.id));
    if (disabled.length > 0) {
      throw new ListingError(
        opts.disabledStatus ?? 422,
        'AMENITY_DISABLED',
        `Tiện ích đã ngừng trong danh mục: ${disabled.map((d) => d.name).join(', ')}`,
        { amenities: disabled.map((d) => ({ id: d.id, name: d.name })) },
      );
    }
  }
  if (payload.proposalIds.length > 0) {
    const mine = await db.amenityProposal.findMany({
      where: { id: { in: payload.proposalIds }, ownerUserId: gym.ownerId, status: 'PENDING' },
      select: { id: true },
    });
    if (mine.length !== payload.proposalIds.length) {
      throw new ListingError(422, 'PROPOSAL_NOT_OWNED', 'Có đề xuất tiện ích không phải của bạn hoặc đã được xử lý.');
    }
  }
  return { ...payload, coverPhotoId: cover };
}

export interface SystemAdjustment {
  type: string;
  [key: string]: unknown;
}

/**
 * Bỏ khỏi payload mọi thứ không còn tồn tại hoặc không còn dùng được (ảnh mất, tiện ích bị tắt, đề xuất đã quyết) và
 * nói rõ điều đó. Dùng khi tạo bản nháp (từ tin đăng đã xuất bản hoặc từ một revision đã đóng), khi rebase bản nháp, và
 * cho DRAFT theo sau withdraw / request-changes / stale — bản nháp không bao giờ được trỏ vào một id đã chết. Dòng ảnh
 * được đọc FOR SHARE để job dọn dẹp (FOR UPDATE SKIP LOCKED) không xóa được một dòng ngay dưới tay ta.
 */
export async function filterPayloadForDraft(
  db: Db,
  gym: { id: string; ownerId: string },
  payload: GymListingPayload,
): Promise<{ payload: GymListingPayload; adjustments: SystemAdjustment[] }> {
  const adjustments: SystemAdjustment[] = [];

  // ảnh
  let photoIds = payload.photoIds;
  if (photoIds.length > 0) {
    const alive = await db.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT id FROM gym_photos
       WHERE id IN (${Prisma.join(photoIds)}) AND gym_id = ${gym.id} AND status IN ('STAGED','PUBLISHED')
       ORDER BY id FOR SHARE`);
    const aliveSet = new Set(alive.map((r) => r.id));
    for (const id of photoIds) if (!aliveSet.has(id)) adjustments.push({ type: 'PHOTO_NO_LONGER_AVAILABLE', photoId: id });
    photoIds = photoIds.filter((id) => aliveSet.has(id));
  }
  let cover = payload.coverPhotoId && photoIds.includes(payload.coverPhotoId) ? payload.coverPhotoId : null;
  if (cover === null && photoIds.length > 0) cover = photoIds[0];

  // tiện ích: id không biết biến mất lặng lẽ kèm ghi chú, tiện ích DISABLED bị gỡ theo điều chỉnh đã mô tả
  let amenityIds = payload.amenityIds;
  if (amenityIds.length > 0) {
    const rows = await db.amenity.findMany({ where: { id: { in: amenityIds } }, select: { id: true, name: true, status: true } });
    const byId = new Map(rows.map((r) => [r.id, r]));
    amenityIds = amenityIds.filter((id) => {
      const row = byId.get(id);
      if (!row) {
        adjustments.push({ type: 'AMENITY_NO_LONGER_AVAILABLE', amenityId: id });
        return false;
      }
      if (row.status !== 'ACTIVE') {
        adjustments.push({ type: 'AMENITY_DISABLED_REMOVED', amenityId: row.id, name: row.name });
        return false;
      }
      return true;
    });
  }

  // đề xuất: PENDING của chủ gym này giữ nguyên; cái đã quyết được thay bằng tiện ích mà nó sinh ra
  let proposalIds: string[] = [];
  if (payload.proposalIds.length > 0) {
    const rows = await db.amenityProposal.findMany({
      where: { id: { in: payload.proposalIds }, ownerUserId: gym.ownerId },
      include: { resultingAmenity: { select: { id: true, name: true, status: true } } },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    const extra = new Set(amenityIds);
    for (const id of payload.proposalIds) {
      const row = byId.get(id);
      if (!row) {
        adjustments.push({ type: 'PROPOSAL_NO_LONGER_AVAILABLE', proposalId: id });
      } else if (row.status === 'PENDING') {
        proposalIds.push(id);
      } else if ((row.status === 'APPROVED' || row.status === 'MERGED') && row.resultingAmenity?.status === 'ACTIVE') {
        if (!extra.has(row.resultingAmenity.id)) {
          extra.add(row.resultingAmenity.id);
          amenityIds = [...amenityIds, row.resultingAmenity.id];
        }
        adjustments.push({ type: 'PROPOSAL_RESOLVED', proposalId: id, name: row.name, amenityId: row.resultingAmenity.id });
      } else {
        adjustments.push({ type: 'PROPOSAL_NO_LONGER_AVAILABLE', proposalId: id, name: row.name });
      }
    }
  }
  return { payload: { ...payload, amenityIds, proposalIds, photoIds, coverPhotoId: cover }, adjustments };
}

// ── ghi revision ──

/**
 * Chèn một DRAFT đang mở trừ khi chi nhánh đã có revision đang mở (unique index một phần quyết định, nguyên tử). Trả id
 * mới, hoặc null khi đã có. Không bắt lỗi unique.
 */
export async function insertDraft(
  db: Db,
  args: {
    gymId: string;
    payload: GymListingPayload;
    baseVersion: number;
    parentRevisionId?: string | null;
    adjustments?: SystemAdjustment[];
    reviewNote?: string | null;
    ownerNote?: string | null;
  },
): Promise<string | null> {
  const id = randomUUID();
  const rows = await db.$queryRaw<{ id: string }[]>(Prisma.sql`
    INSERT INTO gym_listing_revisions
      (id, gym_id, status, source, parent_revision_id, base_version, draft_version, payload, system_adjustments, review_note, owner_note, created_at, updated_at)
    VALUES
      (${id}, ${args.gymId}, 'DRAFT'::"GymListingRevisionStatus", 'OWNER'::"GymListingRevisionSource", ${args.parentRevisionId ?? null}, ${args.baseVersion}, 1,
       ${JSON.stringify(args.payload)}::jsonb, ${JSON.stringify(args.adjustments ?? [])}::jsonb, ${args.reviewNote ?? null}, ${args.ownerNote ?? null}, now(), now())
    ON CONFLICT (gym_id) WHERE status IN ('DRAFT','PENDING') DO NOTHING
    RETURNING id`);
  return rows[0]?.id ?? null;
}

export function closedAtOf(rev: { reviewedAt: Date | null; updatedAt: Date }): Date {
  return rev.reviewedAt ?? rev.updatedAt;
}

export function assertCopyable(rev: { status: string; reviewedAt: Date | null; updatedAt: Date }) {
  if (isOpen(rev.status)) {
    throw new ListingError(409, 'REVISION_NOT_CLOSED', 'Bản sửa này vẫn đang mở, không thể chép.');
  }
  const ageMs = Date.now() - closedAtOf(rev).getTime();
  if (ageMs > COPY_FROM_CLOSED_DAYS * 24 * 3600 * 1000) {
    throw new ListingError(409, 'REVISION_TOO_OLD_TO_COPY', `Chỉ chép được từ bản sửa đã đóng trong ${COPY_FROM_CLOSED_DAYS} ngày gần đây.`);
  }
}

// ── view ảnh ──

export interface PhotoView {
  id: string;
  status: string;
  /** URL /media ổn định cho PUBLISHED, presigned GET ngắn hạn cho STAGED; null khi không tạo được link cho tệp. */
  url: string | null;
  expiresAt: string | null;
  isCover: boolean;
  sortOrder: number;
}

/** Một ảnh như CHỦ GYM / ADMIN thấy. Ảnh RETIRED và DISCARDED không bao giờ có link. */
export async function toPhotoView(p: { id: string; status: string; s3Key: string | null; isCover: boolean; sortOrder: number }): Promise<PhotoView> {
  if (p.status === 'PUBLISHED') {
    return { id: p.id, status: p.status, url: `/media/gym-photos/${p.id}`, expiresAt: null, isCover: p.isCover, sortOrder: p.sortOrder };
  }
  if (p.status !== 'STAGED' || !p.s3Key) {
    return { id: p.id, status: p.status, url: null, expiresAt: null, isCover: p.isCover, sortOrder: p.sortOrder };
  }
  try {
    const url = await listingPhotoStorage().presignGet({ key: p.s3Key, contentType: 'image/webp', expiresSec: STAGED_URL_TTL_SEC });
    return { id: p.id, status: p.status, url, expiresAt: new Date(Date.now() + STAGED_URL_TTL_SEC * 1000).toISOString(), isCover: p.isCover, sortOrder: p.sortOrder };
  } catch (e) {
    logger.warn({ photoId: p.id, err: (e as Error).message }, '[GymListing] could not presign a staged photo');
    return { id: p.id, status: p.status, url: null, expiresAt: null, isCover: p.isCover, sortOrder: p.sortOrder };
  }
}

// ── DTO ──

type RevisionRow = Awaited<ReturnType<typeof prisma.gymListingRevision.findUniqueOrThrow>>;

/** Một revision như CHỦ GYM thấy (không có cột chỉ dành cho admin). */
export function toOwnerRevisionDto(rev: RevisionRow, currentListingVersion: number) {
  return {
    id: rev.id,
    gymId: rev.gymId,
    status: rev.status,
    source: rev.source,
    parentRevisionId: rev.parentRevisionId,
    baseVersion: rev.baseVersion,
    draftVersion: rev.draftVersion,
    payload: rev.payload,
    systemAdjustments: rev.systemAdjustments,
    ownerNote: rev.ownerNote,
    reviewNote: rev.reviewNote,
    submittedAt: rev.submittedAt,
    reviewedAt: rev.reviewedAt,
    createdAt: rev.createdAt,
    updatedAt: rev.updatedAt,
    stale: isOpen(rev.status) && rev.baseVersion !== currentListingVersion,
  };
}

/** Một dòng lịch sử (không payload): thứ các danh sách của chủ gym / admin hiển thị. */
export function toHistoryItem(rev: RevisionRow, opts: { admin: boolean }) {
  return {
    id: rev.id,
    gymId: rev.gymId,
    status: rev.status,
    source: rev.source,
    parentRevisionId: rev.parentRevisionId,
    baseVersion: rev.baseVersion,
    submittedAt: rev.submittedAt,
    reviewedAt: rev.reviewedAt,
    reviewNote: rev.reviewNote,
    systemAdjustments: rev.systemAdjustments,
    createdAt: rev.createdAt,
    closedAt: isOpen(rev.status) ? null : closedAtOf(rev),
    ...(opts.admin ? { reviewedBy: rev.reviewedBy, adminReason: rev.adminReason, submittedBy: rev.submittedBy } : {}),
  };
}

// ── audit ──

/**
 * Partner mà chủ của một chi nhánh thuộc về (PartnerAuditLog / PartnerUploadIntent cần một cái). null với chủ gym cũ
 * không có hồ sơ partner và brand cũng không liên kết với partner nào.
 */
export async function resolvePartnerId(db: Db, owner: { ownerId: string; brandId?: string | null }): Promise<string | null> {
  const account = await db.gymPartnerAccount.findUnique({ where: { userId: owner.ownerId }, select: { partnerId: true } });
  if (account) return account.partnerId;
  if (owner.brandId) {
    const partner = await db.gymPartner.findFirst({ where: { brandId: owner.brandId }, select: { id: true } });
    if (partner) return partner.id;
  }
  return null;
}

/**
 * Dòng PartnerAuditLog TRONG transaction của caller (ghi audit lỗi thì hành động rollback). Chi nhánh mà chủ không có
 * hồ sơ partner thì không audit ở đó được (bảng cần partnerId): điều này được log lớn tiếng, và chính dòng revision
 * (người thao tác, thời gian, payload, previous_snapshot, lý do) vẫn là lịch sử.
 */
export async function recordPartnerAudit(
  tx: Prisma.TransactionClient,
  gym: { id: string; ownerId: string; brandId?: string | null },
  params: { actorUserId: string; action: PartnerAuditAction; reason?: string | null; metadata: Record<string, unknown> },
): Promise<void> {
  const partnerId = await resolvePartnerId(tx, gym);
  if (!partnerId) {
    logger.warn({ gymId: gym.id, action: params.action }, '[GymListing] owner has no partner record - PartnerAuditLog row skipped');
    return;
  }
  await partnerAuditService.recordInTx(tx, {
    partnerId,
    actorUserId: params.actorUserId,
    action: params.action,
    reason: params.reason ?? null,
    metadata: { gymId: gym.id, ...params.metadata },
  });
}
