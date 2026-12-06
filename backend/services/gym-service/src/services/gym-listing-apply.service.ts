/**
 * Quản lý tin đăng chi nhánh — transaction apply và phía ADMIN (plan §1 B8-B10, B22, §3, §12.3, §12.4).
 *
 * `applyGymListingRevisionTx` là NƠI DUY NHẤT ghi phần công khai của tin đăng chi nhánh: description, bộ
 * `gym_amenities` (rồi bản phản chiếu `gyms.facilities` qua syncFacilitiesMirrorTx), và ảnh. Nó chạy trong transaction
 * của caller, sau khi khóa dòng chi nhánh và các dòng ảnh của nó, nên mọi lần apply cho một chi nhánh đều tuần tự và
 * các quy tắc ảnh / bìa / sort_order (B5, B6) luôn đúng.
 *
 * THỨ TỰ KHÓA, ở mọi nơi: dòng revision đang mở -> dòng gym -> dòng ảnh. Luồng quyết định tiện ích
 * (gym-amenity-catalog.service.ts) cũng khóa revision trước gym, và việc xóa ảnh khóa revision trước ảnh, nên hai thao
 * tác này không bao giờ chờ nhau thành vòng (deadlock).
 *
 * Mọi lần ghi `gyms` đều diễn ra trong transaction đã tự khai là writer có ghi sự kiện (withCompatWriter).
 */
import { Prisma } from '../generated/prisma';
import { prisma } from '../repositories/prisma';
import { withCompatWriter } from '../repositories/compat-writer';
import { syncFacilitiesMirrorTx } from './gym-amenity.service';
import { diffPayloads, type FieldChange } from './gym-listing-diff';
import { buildPreview } from './gym-listing.service';
import { sendListingNotices, type ListingNotice } from './gym-listing-notify';
import { listingPhotoStorage } from './listing-photo-storage';
import {
  ListingError,
  MAX_GYM_PHOTOS,
  type GymListingPayload,
} from './gym-listing.schemas';
import {
  assertListingAvailable,
  filterPayloadForDraft,
  insertDraft,
  isOpen,
  loadPublished,
  lockGym,
  parseStoredPayload,
  recordPartnerAudit,
  requireGymExists,
  toHistoryItem,
  toPhotoView,
  validateRefs,
  type Db,
  type SystemAdjustment,
} from './gym-listing.helpers';
import { logger } from '@gym-coach/shared';

const TX = { maxWait: 10_000, timeout: 30_000 };

export interface PreviousSnapshot {
  listingVersion: number;
  listingPublishedAt: string | null;
  payload: GymListingPayload;
}

const gymLabel = (g: { name: string; approvedName: string | null }) => g.approvedName ?? g.name;

/** Khóa revision đang mở của chi nhánh (nếu có) TRƯỚC TIÊN — thứ tự khóa giữ mọi đường tin đăng không deadlock. */
async function lockOpenRevision(tx: Db, gymId: string) {
  return tx.$queryRaw<{ id: string; status: string }[]>(Prisma.sql`
    SELECT id, status::text AS status FROM gym_listing_revisions WHERE gym_id = ${gymId} AND status IN ('DRAFT','PENDING') ORDER BY id FOR UPDATE`);
}

// ═══ Transaction apply ═══

export interface ApplyArgs {
  gymId: string;
  payload: GymListingPayload;
  actorUserId: string;
  source: 'OWNER' | 'ADMIN_DIRECT';
  reason?: string | null;
  /** Tiện ích DISABLED được phép ở lại vì chi nhánh đã có sẵn (một lần sửa trực tiếp không đụng tới chúng). */
  tolerateDisabledIds?: ReadonlySet<string>;
  /**
   * Thực hiện thay đổi trạng thái của chính revision, TRONG transaction này và sau khi trạng thái công khai trước đó đã
   * được chụp: với duyệt là UPDATE có điều kiện PENDING -> APPROVED (0 dòng = có người quyết trước), với admin sửa là
   * INSERT revision ADMIN_DIRECT đã APPROVED. `previous_snapshot` phải đi cùng lần ghi đó — khi dòng đã APPROVED thì
   * trigger bất biến cấm đụng lại.
   */
  close: (ctx: { previousSnapshot: PreviousSnapshot }) => Promise<{ id: string }>;
}

export interface ApplyResult {
  revisionId: string;
  listingVersion: number;
  changes: FieldChange[];
  /** Ảnh không còn công khai trong lần apply này (tệp của chúng giữ 90 ngày, trừ khi bị xóa hẳn). */
  retiredPhotos: Array<{ id: string; s3Key: string | null }>;
}

export async function applyGymListingRevisionTx(tx: Db, args: ApplyArgs): Promise<ApplyResult> {
  const { gymId, actorUserId } = args;
  await withCompatWriter(tx);

  // 1. khóa: chi nhánh trước (caller đã giữ revision đang mở), rồi mọi dòng ảnh còn sống, theo thứ tự id
  const locked = await lockGym(tx, gymId);
  await tx.$queryRaw(Prisma.sql`SELECT id FROM gym_photos WHERE gym_id = ${gymId} AND status IN ('STAGED','PUBLISHED') ORDER BY id FOR UPDATE`);

  // 2. thứ đang công khai ngay lúc này (đọc SAU khi khóa), và payload được kiểm đúng theo trạng thái đó
  const published = await loadPublished(tx, gymId);
  // revision chỉ apply được cho chi nhánh vẫn còn tin đăng để sửa (có thể trong lúc đó đã bị đóng vĩnh viễn)
  assertListingAvailable(published.gym);
  let payload: GymListingPayload;
  try {
    payload = await validateRefs(tx, published.gym, args.payload, { tolerateDisabledIds: args.tolerateDisabledIds, disabledStatus: 409 });
  } catch (e) {
    if (e instanceof ListingError && e.status === 422) {
      throw new ListingError(409, 'REVISION_INVALID', `Bản sửa không còn hợp lệ: ${e.message}`, { cause: e.code });
    }
    throw e;
  }
  // mỗi tin đăng giữ ít nhất một tiện ích (các đề xuất đến đây đã được giải quyết thành id catalogue)
  if (payload.amenityIds.length === 0) {
    throw new ListingError(422, 'AMENITIES_REQUIRED', 'Tin đăng phải có ít nhất một tiện ích.');
  }
  const changes = diffPayloads(published.payload, payload);
  const previousSnapshot: PreviousSnapshot = {
    listingVersion: locked.listingVersion,
    listingPublishedAt: published.listingPublishedAt ? published.listingPublishedAt.toISOString() : null,
    payload: published.payload,
  };

  // 3. chuyển trạng thái của chính revision (UPDATE có điều kiện / INSERT) — trước mọi lần ghi công khai
  const closed = await args.close({ previousSnapshot });

  // 4. tiện ích: bộ của chi nhánh trở thành đúng payload (chỉ id catalogue), rồi bản phản chiếu legacy theo sau
  const wanted = new Set(payload.amenityIds);
  const have = new Set(published.amenities.map((a) => a.amenityId));
  await tx.gymAmenity.deleteMany({ where: { gymId, amenityId: { notIn: [...wanted] } } });
  const toAdd = [...wanted].filter((id) => !have.has(id));
  if (toAdd.length > 0) await tx.gymAmenity.createMany({ data: toAdd.map((amenityId) => ({ gymId, amenityId })), skipDuplicates: true });
  await syncFacilitiesMirrorTx(tx, gymId);

  // 5. ảnh: id trong payload -> PUBLISHED với sort_order 0..n-1 và MỘT ảnh bìa, mọi ảnh công khai khác -> RETIRED
  const now = new Date();
  const nextIds = payload.photoIds;
  const retiredPhotos = published.photos.filter((ph) => !nextIds.includes(ph.id)).map((ph) => ({ id: ph.id, s3Key: ph.s3Key }));
  await tx.gymPhoto.updateMany({ where: { gymId, isCover: true }, data: { isCover: false } });
  if (retiredPhotos.length > 0) {
    await tx.gymPhoto.updateMany({
      where: { gymId, status: 'PUBLISHED', id: { notIn: nextIds } },
      data: { status: 'RETIRED', retiredAt: now, isCover: false },
    });
  }
  for (let i = 0; i < nextIds.length; i++) {
    await tx.gymPhoto.update({
      where: { id: nextIds[i] },
      data: { status: 'PUBLISHED', sortOrder: i, isCover: nextIds[i] === payload.coverPhotoId, retiredAt: null },
    });
  }
  const publicCount = await tx.gymPhoto.count({ where: { gymId, status: 'PUBLISHED' } });
  if (publicCount > MAX_GYM_PHOTOS) {
    throw new ListingError(422, 'PHOTO_LIMIT', `Tin đăng chỉ có tối đa ${MAX_GYM_PHOTOS} ảnh.`);
  }

  // 6. description + phiên bản
  const updated = await tx.gym.update({
    where: { id: gymId },
    data: { description: payload.description, listingVersion: { increment: 1 }, listingPublishedAt: now },
    select: { listingVersion: true },
  });

  // 7. audit (PartnerAuditLog, cùng transaction)
  await recordPartnerAudit(tx, published.gym, {
    actorUserId,
    action: args.source === 'ADMIN_DIRECT' ? 'LISTING_ADMIN_EDITED' : 'LISTING_APPROVED',
    reason: args.reason ?? null,
    metadata: {
      revisionId: closed.id,
      source: args.source,
      fromVersion: locked.listingVersion,
      toVersion: updated.listingVersion,
      changes,
    },
  });

  return { revisionId: closed.id, listingVersion: updated.listingVersion, changes, retiredPhotos };
}

// ═══ Chuyển một revision đang mở sang trạng thái đóng ═══

interface StaleOutcome {
  staleRevisionId: string;
  draftId: string | null;
  notice: ListingNotice;
}

/** PENDING -> STALE cộng một bản nháp DRAFT đã rebase giữ công sức của chủ gym (tin đăng công khai đã dịch chuyển bên dưới). */
async function staleAndRebaseTx(
  tx: Db,
  gym: { id: string; ownerId: string; name: string; approvedName: string | null },
  pendingId: string,
  newBaseVersion: number,
  note: string,
): Promise<StaleOutcome | null> {
  const pending = await tx.gymListingRevision.findFirst({ where: { id: pendingId, gymId: gym.id, status: 'PENDING' } });
  if (!pending) return null;
  const res = await tx.gymListingRevision.updateMany({
    where: { id: pendingId, status: 'PENDING' },
    data: { status: 'STALE', reviewedAt: new Date(), reviewNote: note },
  });
  if (res.count === 0) return null;
  const filtered = await filterPayloadForDraft(tx, gym, parseStoredPayload(pending.payload));
  const adjustments: SystemAdjustment[] = [{ type: 'REBASED_AFTER_ADMIN_EDIT', fromRevisionId: pendingId }, ...filtered.adjustments];
  const draftId = await insertDraft(tx, {
    gymId: gym.id,
    payload: filtered.payload,
    baseVersion: newBaseVersion,
    parentRevisionId: pendingId,
    adjustments,
    ownerNote: pending.ownerNote,
  });
  return {
    staleRevisionId: pendingId,
    draftId,
    notice: {
      userId: gym.ownerId,
      gymId: gym.id,
      eventType: 'GYM_LISTING_INVALIDATED',
      text: `Quản trị viên vừa cập nhật tin đăng của chi nhánh ${gymLabel(gym)}. Hãy xem lại bản sửa và gửi lại.`,
    },
  };
}

/**
 * Biến phần tiện ích của một revision PENDING thành thứ thực sự apply được, hoặc nói vì sao không được:
 *  - đề xuất còn PENDING            -> 409 CUSTOM_AMENITY_PENDING (quyết đề xuất trước);
 *  - đề xuất APPROVED / MERGED      -> thay bằng tiện ích mà nó sinh ra;
 *  - đề xuất REJECTED / CANCELLED   -> 409 AMENITY_PROPOSAL_DEAD trừ khi `dropRejectedAmenities`;
 *  - tiện ích bị DISABLED giữa chừng -> 409 AMENITY_DISABLED trừ khi `dropDisabledAmenities`.
 * Mọi thứ bị bỏ được ghi vào `system_adjustments` và chủ gym được báo.
 */
async function resolveForApproval(
  tx: Db,
  gym: { id: string; ownerId: string },
  payload: GymListingPayload,
  opts: { dropRejectedAmenities: boolean; dropDisabledAmenities: boolean },
): Promise<{ payload: GymListingPayload; adjustments: SystemAdjustment[] }> {
  const adjustments: SystemAdjustment[] = [];
  let amenityIds = [...payload.amenityIds];

  if (payload.proposalIds.length > 0) {
    const rows = await tx.amenityProposal.findMany({ where: { id: { in: payload.proposalIds }, ownerUserId: gym.ownerId } });
    const byId = new Map(rows.map((r) => [r.id, r]));
    const pending = rows.filter((r) => r.status === 'PENDING');
    if (pending.length > 0) {
      throw new ListingError(409, 'CUSTOM_AMENITY_PENDING', 'Bản sửa còn tiện ích tùy chỉnh chờ duyệt. Hãy xử lý các đề xuất tiện ích trước.', {
        proposals: pending.map((p) => ({ id: p.id, name: p.name })),
      });
    }
    const dead: Array<{ id: string; name?: string }> = [];
    for (const id of payload.proposalIds) {
      const row = byId.get(id);
      if (row && (row.status === 'APPROVED' || row.status === 'MERGED') && row.resultingAmenityId) {
        if (!amenityIds.includes(row.resultingAmenityId)) amenityIds.push(row.resultingAmenityId);
        adjustments.push({ type: 'PROPOSAL_RESOLVED', proposalId: id, name: row.name, amenityId: row.resultingAmenityId });
      } else {
        dead.push({ id, name: row?.name });
      }
    }
    if (dead.length > 0) {
      if (!opts.dropRejectedAmenities) {
        throw new ListingError(409, 'AMENITY_PROPOSAL_DEAD', 'Bản sửa còn tiện ích đề xuất đã bị từ chối hoặc huỷ. Chọn "Duyệt và bỏ tiện ích bị từ chối" để tiếp tục.', { proposals: dead });
      }
      for (const d of dead) adjustments.push({ type: 'PROPOSAL_REJECTED_REMOVED', proposalId: d.id, ...(d.name ? { name: d.name } : {}) });
    }
  }

  amenityIds = [...new Set(amenityIds)];
  if (amenityIds.length > 0) {
    const rows = await tx.amenity.findMany({ where: { id: { in: amenityIds } }, select: { id: true, name: true, status: true } });
    const disabled = rows.filter((r) => r.status !== 'ACTIVE');
    if (disabled.length > 0) {
      if (!opts.dropDisabledAmenities) {
        throw new ListingError(409, 'AMENITY_DISABLED', `Bản sửa có tiện ích đã ngừng trong danh mục: ${disabled.map((d) => d.name).join(', ')}. Chọn "Duyệt và bỏ tiện ích đã tắt" để tiếp tục.`, {
          amenities: disabled.map((d) => ({ id: d.id, name: d.name })),
        });
      }
      const drop = new Set(disabled.map((d) => d.id));
      amenityIds = amenityIds.filter((id) => !drop.has(id));
      for (const d of disabled) adjustments.push({ type: 'AMENITY_DISABLED_REMOVED', amenityId: d.id, name: d.name });
    }
  }
  return { payload: { ...payload, amenityIds, proposalIds: [] }, adjustments };
}

// ═══ Service phía admin ═══

const PAGE_SIZE = 20;
const REVISION_STATUSES = ['DRAFT', 'PENDING', 'APPROVED', 'REJECTED', 'CHANGES_REQUESTED', 'WITHDRAWN', 'STALE'] as const;

export const adminGymListingService = {
  /** GET /admin/listings/gyms?status=&brandId=&gymId=&q=&page= */
  async list(query: { status?: string; brandId?: string; gymId?: string; q?: string; page?: number }) {
    const status = (query.status || 'PENDING').toUpperCase();
    if (!(REVISION_STATUSES as readonly string[]).includes(status)) throw new ListingError(400, 'VALIDATION_FAILED', 'status không hợp lệ');
    const page = Math.max(1, Math.floor(Number(query.page)) || 1);

    const gymFilter: Prisma.GymWhereInput = {};
    if (query.brandId) gymFilter.brandId = query.brandId;
    const q = (query.q ?? '').trim();
    if (q) {
      gymFilter.OR = [
        { id: q },
        { name: { contains: q, mode: 'insensitive' } },
        { approvedName: { contains: q, mode: 'insensitive' } },
        { address: { contains: q, mode: 'insensitive' } },
        { brand: { is: { OR: [{ name: { contains: q, mode: 'insensitive' } }, { approvedName: { contains: q, mode: 'insensitive' } }] } } },
      ];
    }
    const where: Prisma.GymListingRevisionWhereInput = {
      status: status as (typeof REVISION_STATUSES)[number],
      ...(query.gymId ? { gymId: query.gymId } : {}),
      ...(Object.keys(gymFilter).length ? { gym: { is: gymFilter } } : {}),
    };
    const [total, rows] = await Promise.all([
      prisma.gymListingRevision.count({ where }),
      prisma.gymListingRevision.findMany({
        where,
        include: { gym: { select: { id: true, name: true, approvedName: true, brandId: true, listingVersion: true, brand: { select: { id: true, name: true, approvedName: true } } } } },
        orderBy: status === 'PENDING' ? [{ submittedAt: 'asc' }, { id: 'asc' }] : [{ createdAt: 'desc' }, { id: 'asc' }],
        skip: (page - 1) * PAGE_SIZE,
        take: PAGE_SIZE,
      }),
    ]);
    return {
      total,
      page,
      pageSize: PAGE_SIZE,
      items: rows.map((r) => {
        const payload = r.payload as { photoIds?: unknown[]; amenityIds?: unknown[]; proposalIds?: unknown[] } | null;
        return {
          ...toHistoryItem(r, { admin: true }),
          gymName: gymLabel(r.gym),
          brandId: r.gym.brandId,
          brandName: r.gym.brand ? (r.gym.brand.approvedName ?? r.gym.brand.name) : null,
          currentListingVersion: r.gym.listingVersion,
          stale: isOpen(r.status) && r.baseVersion !== r.gym.listingVersion,
          summary: {
            photoCount: payload?.photoIds?.length ?? 0,
            amenityCount: payload?.amenityIds?.length ?? 0,
            proposalCount: payload?.proposalIds?.length ?? 0,
          },
        };
      }),
    };
  },

  /** GET /admin/listings/gyms/revisions/:rid — revision kèm diff so với thứ đang công khai. */
  async getRevision(revisionId: string) {
    const rev = await prisma.gymListingRevision.findUnique({ where: { id: revisionId } });
    if (!rev) throw new ListingError(404, 'REVISION_NOT_FOUND', 'Không tìm thấy bản sửa');
    const published = await loadPublished(prisma, rev.gymId);
    const payload = parseStoredPayload(rev.payload);
    const snapshot = rev.previousSnapshot as unknown as PreviousSnapshot | null;

    const allAmenityIds = [...new Set([...payload.amenityIds, ...published.payload.amenityIds])];
    const [amenities, proposals, photoRows] = await Promise.all([
      allAmenityIds.length ? prisma.amenity.findMany({ where: { id: { in: allAmenityIds } } }) : Promise.resolve([]),
      payload.proposalIds.length ? prisma.amenityProposal.findMany({ where: { id: { in: payload.proposalIds } } }) : Promise.resolve([]),
      prisma.gymPhoto.findMany({
        where: { gymId: rev.gymId, id: { in: [...new Set([...payload.photoIds, ...published.payload.photoIds])] } },
      }),
    ]);
    const disabledInPayload = amenities.filter((a) => payload.amenityIds.includes(a.id) && a.status !== 'ACTIVE');
    const pendingInPayload = proposals.filter((p) => p.status === 'PENDING');
    return {
      revision: {
        ...toHistoryItem(rev, { admin: true }),
        draftVersion: rev.draftVersion,
        payload,
        previousSnapshot: rev.previousSnapshot,
        ownerNote: rev.ownerNote,
      },
      gym: {
        id: published.gym.id,
        name: gymLabel(published.gym),
        status: published.gym.status,
        operationalStatus: published.gym.operationalStatus,
        brandId: published.gym.brandId,
        ownerId: published.gym.ownerId,
        listingVersion: published.listingVersion,
        listingPublishedAt: published.listingPublishedAt,
      },
      stale: isOpen(rev.status) && rev.baseVersion !== published.listingVersion,
      published: published.payload,
      changes: diffPayloads(published.payload, payload),
      // Với revision đã apply: nó đã thay đổi gì vào lúc có hiệu lực.
      changesAtDecision: snapshot?.payload ? diffPayloads(snapshot.payload, payload) : null,
      amenities: amenities.map((a) => ({ id: a.id, slug: a.slug, name: a.name, category: a.category, iconKey: a.iconKey, status: a.status, source: a.source })),
      proposals: proposals.map((p) => ({ id: p.id, name: p.name, kind: p.kind, suggestedCategory: p.suggestedCategory, status: p.status, note: p.note, targetAmenityId: p.targetAmenityId, resultingAmenityId: p.resultingAmenityId })),
      flags: {
        hasDisabledAmenity: disabledInPayload.length > 0,
        disabledAmenities: disabledInPayload.map((a) => ({ id: a.id, name: a.name })),
        hasPendingProposal: pendingInPayload.length > 0,
        pendingProposals: pendingInPayload.map((p) => ({ id: p.id, name: p.name })),
      },
      photos: await Promise.all(photoRows.map(toPhotoView)),
    };
  },

  /** GET /admin/listings/gyms/revisions/:rid/preview */
  async previewRevision(revisionId: string) {
    const rev = await prisma.gymListingRevision.findUnique({ where: { id: revisionId } });
    if (!rev) throw new ListingError(404, 'REVISION_NOT_FOUND', 'Không tìm thấy bản sửa');
    return buildPreview(rev, 'ADMIN');
  },

  /** POST .../revisions/:rid/approve */
  async approve(revisionId: string, adminId: string, opts: { note?: string; dropRejectedAmenities?: boolean; dropDisabledAmenities?: boolean } = {}) {
    const out = await prisma.$transaction(async (tx) => {
      const first = await tx.gymListingRevision.findUnique({ where: { id: revisionId } });
      if (!first) throw new ListingError(404, 'REVISION_NOT_FOUND', 'Không tìm thấy bản sửa');
      // thứ tự khóa: revision -> gym. Lần duyệt thứ hai chờ ở đây rồi thấy revision đã được quyết.
      await tx.$queryRaw(Prisma.sql`SELECT id FROM gym_listing_revisions WHERE id = ${revisionId} FOR UPDATE`);
      const locked = await lockGym(tx, first.gymId);
      const rev = await tx.gymListingRevision.findUniqueOrThrow({ where: { id: revisionId } });
      if (rev.status !== 'PENDING') {
        throw new ListingError(409, 'ALREADY_DECIDED', 'Bản sửa này đã được xử lý.', { status: rev.status });
      }
      const gym = await tx.gym.findUniqueOrThrow({ where: { id: rev.gymId } });
      if (rev.baseVersion !== locked.listingVersion) {
        // Tin đăng công khai đã dịch chuyển sau khi bản này được nộp (admin sửa thường làm nó STALE ngay; đây là lưới
        // đỡ cuối).
        const stale = await staleAndRebaseTx(tx, gym, rev.id, locked.listingVersion, 'Tin đăng công khai đã thay đổi sau khi bản sửa được gửi.');
        return { stale: true as const, notices: stale ? [stale.notice] : [] };
      }
      const resolved = await resolveForApproval(tx, gym, parseStoredPayload(rev.payload), {
        dropRejectedAmenities: opts.dropRejectedAmenities === true,
        dropDisabledAmenities: opts.dropDisabledAmenities === true,
      });
      const previousAdjustments = Array.isArray(rev.systemAdjustments) ? (rev.systemAdjustments as unknown[]) : [];
      const applied = await applyGymListingRevisionTx(tx, {
        gymId: rev.gymId,
        payload: resolved.payload,
        actorUserId: adminId,
        source: 'OWNER',
        close: async ({ previousSnapshot }) => {
          const res = await tx.gymListingRevision.updateMany({
            where: { id: rev.id, status: 'PENDING' },
            data: {
              status: 'APPROVED',
              reviewedBy: adminId,
              reviewedAt: new Date(),
              reviewNote: opts.note ?? null,
              previousSnapshot: previousSnapshot as unknown as Prisma.InputJsonValue,
              // Dòng giữ thứ thực sự đã lên sóng, và nói rõ server đã đổi gì trên đường đi.
              payload: resolved.payload as unknown as Prisma.InputJsonValue,
              systemAdjustments: [...previousAdjustments, ...resolved.adjustments] as unknown as Prisma.InputJsonValue,
            },
          });
          if (res.count === 0) throw new ListingError(409, 'ALREADY_DECIDED', 'Bản sửa này đã được xử lý.');
          return { id: rev.id };
        },
      });
      const notices: ListingNotice[] = [
        {
          userId: gym.ownerId,
          gymId: gym.id,
          eventType: 'GYM_LISTING_APPROVED',
          text:
            resolved.adjustments.length > 0
              ? `Bản sửa tin đăng của chi nhánh ${gymLabel(gym)} đã được duyệt (có điều chỉnh: ${resolved.adjustments.length} mục).`
              : `Bản sửa tin đăng của chi nhánh ${gymLabel(gym)} đã được duyệt và hiển thị với khách hàng.`,
        },
      ];
      return { stale: false as const, applied, notices, adjustments: resolved.adjustments };
    }, TX);

    await sendListingNotices(out.notices);
    if (out.stale) {
      throw new ListingError(409, 'LISTING_STALE', 'Tin đăng công khai đã thay đổi sau khi bản sửa được gửi. Bản sửa đã được chuyển thành bản nháp mới cho chủ chi nhánh.');
    }
    return { approved: true, revisionId, listingVersion: out.applied.listingVersion, changes: out.applied.changes, systemAdjustments: out.adjustments };
  },

  /** POST .../revisions/:rid/reject  (bắt buộc ghi chú) */
  async reject(revisionId: string, adminId: string, note: string) {
    const notices = await prisma.$transaction(async (tx) => {
      const rev = await tx.gymListingRevision.findUnique({ where: { id: revisionId }, include: { gym: true } });
      if (!rev) throw new ListingError(404, 'REVISION_NOT_FOUND', 'Không tìm thấy bản sửa');
      const res = await tx.gymListingRevision.updateMany({
        where: { id: revisionId, status: 'PENDING' },
        data: { status: 'REJECTED', reviewedBy: adminId, reviewedAt: new Date(), reviewNote: note },
      });
      if (res.count === 0) {
        throw new ListingError(409, 'ALREADY_DECIDED', 'Bản sửa này đã được xử lý.', { status: (await tx.gymListingRevision.findUnique({ where: { id: revisionId } }))?.status });
      }
      await recordPartnerAudit(tx, rev.gym, { actorUserId: adminId, action: 'LISTING_REJECTED', reason: note, metadata: { revisionId } });
      return [{ userId: rev.gym.ownerId, gymId: rev.gymId, eventType: 'GYM_LISTING_REJECTED', text: `Bản sửa tin đăng của chi nhánh ${gymLabel(rev.gym)} bị từ chối: ${note}` } satisfies ListingNotice];
    }, TX);
    await sendListingNotices(notices);
    return { rejected: true, revisionId };
  },

  /** POST .../revisions/:rid/request-changes  (bắt buộc ghi chú) — CHANGES_REQUESTED + một bản DRAFT con mang ghi chú. */
  async requestChanges(revisionId: string, adminId: string, note: string) {
    const out = await prisma.$transaction(async (tx) => {
      const rev = await tx.gymListingRevision.findUnique({ where: { id: revisionId }, include: { gym: true } });
      if (!rev) throw new ListingError(404, 'REVISION_NOT_FOUND', 'Không tìm thấy bản sửa');
      const res = await tx.gymListingRevision.updateMany({
        where: { id: revisionId, status: 'PENDING' },
        data: { status: 'CHANGES_REQUESTED', reviewedBy: adminId, reviewedAt: new Date(), reviewNote: note },
      });
      if (res.count === 0) {
        throw new ListingError(409, 'ALREADY_DECIDED', 'Bản sửa này đã được xử lý.', { status: (await tx.gymListingRevision.findUnique({ where: { id: revisionId } }))?.status });
      }
      const filtered = await filterPayloadForDraft(tx, rev.gym, parseStoredPayload(rev.payload));
      const lv = (await tx.gym.findUniqueOrThrow({ where: { id: rev.gymId }, select: { listingVersion: true } })).listingVersion;
      const draftId = await insertDraft(tx, {
        gymId: rev.gymId,
        payload: filtered.payload,
        baseVersion: lv,
        parentRevisionId: rev.id,
        adjustments: filtered.adjustments,
        reviewNote: note,
        ownerNote: rev.ownerNote,
      });
      await recordPartnerAudit(tx, rev.gym, { actorUserId: adminId, action: 'LISTING_CHANGES_REQUESTED', reason: note, metadata: { revisionId } });
      const notice: ListingNotice = {
        userId: rev.gym.ownerId,
        gymId: rev.gymId,
        eventType: 'GYM_LISTING_CHANGES_REQUESTED',
        text: `Quản trị viên yêu cầu bạn chỉnh sửa tin đăng của chi nhánh ${gymLabel(rev.gym)}: ${note}`,
      };
      return { draftId, notices: [notice] };
    }, TX);
    await sendListingNotices(out.notices);
    return { changesRequested: true, revisionId, draftRevisionId: out.draftId };
  },

  /** POST /admin/listings/gyms/:gymId/direct-edit */
  async directEdit(adminId: string, gymId: string, spec: DirectEditSpec) {
    const out = await prisma.$transaction((tx) => directEditTx(tx, adminId, gymId, spec), TX);
    await sendListingNotices(out.notices);
    return {
      revisionId: out.revisionId,
      listingVersion: out.listingVersion,
      changes: out.changes,
      invalidatedRevisionId: out.invalidatedRevisionId,
      rebasedDraftRevisionId: out.rebasedDraftId,
    };
  },

  /**
   * POST /admin/listings/gyms/:gymId/photos/:photoId/retire {reason, purge?}
   * Gỡ ảnh là một revision ADMIN_DIRECT mà danh sách ảnh không có ảnh đó (nên audit, tăng phiên bản và vô hiệu hóa mọi
   * revision đang chờ giống mọi lần admin sửa khác). `purge` còn xóa tệp ngay — link ký đã phát trước đó chết ngay thay
   * vì sau 10 phút.
   */
  async retirePhoto(adminId: string, gymId: string, photoId: string, body: { reason: string; purge?: boolean }) {
    const out = await prisma.$transaction(async (tx) => {
      const photo = await tx.gymPhoto.findFirst({ where: { id: photoId, gymId, status: 'PUBLISHED' } });
      if (!photo) throw new ListingError(404, 'PHOTO_NOT_FOUND', 'Không tìm thấy ảnh đang công khai này');
      const current = await tx.gymPhoto.findMany({
        where: { gymId, status: 'PUBLISHED' },
        orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true },
      });
      return directEditTx(tx, adminId, gymId, {
        photoIds: current.map((c) => c.id).filter((id) => id !== photoId),
        reason: body.reason,
        expectedListingVersion: null,
      });
    }, TX);
    await sendListingNotices(out.notices);
    let purged = false;
    if (body.purge) {
      const doomed = out.retiredPhotos.find((p) => p.id === photoId);
      if (doomed?.s3Key) {
        try {
          await listingPhotoStorage().deleteObject(doomed.s3Key);
          purged = true;
        } catch (e) {
          // Ảnh đã được gỡ (không còn được phục vụ); tệp còn sót sẽ được sweep 90 ngày dọn.
          logger.warn({ photoId, err: (e as Error).message }, '[GymListing] purge: could not delete the file');
        }
      }
    }
    return { retired: true, photoId, purged, listingVersion: out.listingVersion, revisionId: out.revisionId };
  },

  /**
   * GET /admin/listings/gyms/:gymId — tin đăng công khai HIỆN TẠI của một chi nhánh, có hoặc không có revision (điểm
   * xuất phát của "Sửa trực tiếp", cộng `listingVersion` mà bản sửa phải trích dẫn). 404 với chi nhánh không biết; 409
   * GYM_IS_DRAFT / LISTING_NOT_AVAILABLE với chi nhánh không APPROVED / SUSPENDED hoặc đã đóng vĩnh viễn (cùng quy tắc
   * với mọi route tin đăng khác: assertListingAvailable).
   */
  async getPublished(gymId: string) {
    await requireGymExists(prisma, gymId);
    const published = await loadPublished(prisma, gymId);
    const [photos, open, brand] = await Promise.all([
      Promise.all(published.photos.map(toPhotoView)),
      prisma.gymListingRevision.findFirst({ where: { gymId, status: { in: ['DRAFT', 'PENDING'] } }, select: { id: true, status: true } }),
      published.gym.brandId ? prisma.gymBrand.findUnique({ where: { id: published.gym.brandId }, select: { name: true, approvedName: true } }) : Promise.resolve(null),
    ]);
    return {
      gym: {
        id: published.gym.id,
        name: gymLabel(published.gym),
        brandName: brand ? (brand.approvedName ?? brand.name) : null,
        listingVersion: published.listingVersion,
        listingPublishedAt: published.listingPublishedAt,
        status: published.gym.status,
        operationalStatus: published.gym.operationalStatus,
      },
      published: {
        description: published.payload.description,
        amenityIds: published.payload.amenityIds,
        photoIds: published.payload.photoIds,
        coverPhotoId: published.payload.coverPhotoId,
      },
      // Gồm cả tiện ích tự đặt, và cả DISABLED (status cho biết): hộp thoại vẫn cho gỡ tiện ích đã bị disable.
      amenities: published.amenities.map((a) => ({
        id: a.amenity.id,
        slug: a.amenity.slug,
        name: a.amenity.name,
        category: a.amenity.category,
        iconKey: a.amenity.iconKey,
        status: a.amenity.status,
        source: a.amenity.source,
      })),
      photos,
      openRevision: open ? { id: open.id, status: open.status } : null,
    };
  },

  /** GET /admin/listings/gyms/:gymId/history */
  async history(gymId: string, page = 1) {
    await requireGymExists(prisma, gymId, { anyStatus: true });
    const take = 50;
    const [revisions, audit] = await Promise.all([
      prisma.gymListingRevision.findMany({ where: { gymId }, orderBy: { createdAt: 'desc' }, skip: (Math.max(1, page) - 1) * take, take }),
      prisma.partnerAuditLog.findMany({
        where: { metadata: { path: ['gymId'], equals: gymId } },
        orderBy: { createdAt: 'desc' },
        take,
        // Select tường minh: ipAddress/userAgent là dữ liệu cá nhân và không bao giờ tới giao diện admin.
        select: { id: true, partnerId: true, actorUserId: true, action: true, targetAccountId: true, reason: true, metadata: true, createdAt: true },
      }),
    ]);
    return { revisions: revisions.map((r) => toHistoryItem(r, { admin: true })), audit };
  },
};

// ═══ Admin sửa trực tiếp ═══

export interface DirectEditSpec {
  description?: string | null;
  amenityIds?: string[];
  photoIds?: string[];
  coverPhotoId?: string | null;
  reason: string;
  /** null = "bất kể bản hiện tại" (gỡ ảnh, và PATCH /admin/gyms/:id với phiên bản tùy chọn). */
  expectedListingVersion: number | null;
}

export async function directEditTx(tx: Db, adminId: string, gymId: string, spec: DirectEditSpec) {
  await requireGymExists(tx, gymId);
  // thứ tự khóa: revision đang mở -> gym
  await lockOpenRevision(tx, gymId);
  const locked = await lockGym(tx, gymId);
  if (spec.expectedListingVersion !== null && spec.expectedListingVersion !== locked.listingVersion) {
    throw new ListingError(409, 'LISTING_STALE', 'Tin đăng đã thay đổi từ khi bạn mở. Hãy tải lại rồi sửa tiếp.', { listingVersion: locked.listingVersion });
  }
  const published = await loadPublished(tx, gymId);

  const photoIds = spec.photoIds ?? published.payload.photoIds;
  const wantedCover = spec.coverPhotoId !== undefined ? spec.coverPhotoId : published.payload.coverPhotoId;
  const next: GymListingPayload = {
    description: spec.description !== undefined ? spec.description : published.payload.description,
    amenityIds: spec.amenityIds ?? published.payload.amenityIds,
    proposalIds: [],
    photoIds,
    coverPhotoId: wantedCover && photoIds.includes(wantedCover) ? wantedCover : null,
  };
  // Tiện ích DISABLED mà chi nhánh đã có thì được ở lại (lần sửa không đụng tới nó); tiện ích MỚI thì không được thêm.
  const publishedDisabled = new Set(published.amenities.filter((a) => a.amenity.status !== 'ACTIVE').map((a) => a.amenityId));
  const normalized = await validateRefs(tx, published.gym, next, { tolerateDisabledIds: publishedDisabled });
  if (diffPayloads(published.payload, normalized).length === 0) {
    throw new ListingError(422, 'NO_CHANGES', 'Không có thay đổi nào so với tin đăng hiện tại.');
  }

  const pending = await tx.gymListingRevision.findFirst({ where: { gymId, status: 'PENDING' } });
  const applied = await applyGymListingRevisionTx(tx, {
    gymId,
    payload: normalized,
    actorUserId: adminId,
    source: 'ADMIN_DIRECT',
    reason: spec.reason,
    tolerateDisabledIds: publishedDisabled,
    close: async ({ previousSnapshot }) => {
      const row = await tx.gymListingRevision.create({
        data: {
          gymId,
          status: 'APPROVED',
          source: 'ADMIN_DIRECT',
          baseVersion: locked.listingVersion,
          payload: normalized as unknown as Prisma.InputJsonValue,
          previousSnapshot: previousSnapshot as unknown as Prisma.InputJsonValue,
          reviewedBy: adminId,
          reviewedAt: new Date(),
          adminReason: spec.reason,
        },
      });
      return { id: row.id };
    },
  });

  let invalidated: StaleOutcome | null = null;
  if (pending) {
    invalidated = await staleAndRebaseTx(tx, published.gym, pending.id, applied.listingVersion, 'Quản trị viên đã cập nhật trực tiếp tin đăng sau khi bản sửa được gửi.');
  }
  return {
    revisionId: applied.revisionId,
    listingVersion: applied.listingVersion,
    changes: applied.changes,
    retiredPhotos: applied.retiredPhotos,
    invalidatedRevisionId: invalidated?.staleRevisionId ?? null,
    rebasedDraftId: invalidated?.draftId ?? null,
    notices: invalidated ? [invalidated.notice] : [],
  };
}
