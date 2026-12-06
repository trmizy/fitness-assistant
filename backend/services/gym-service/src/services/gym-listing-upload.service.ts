/**
 * Tải ảnh chi nhánh (plan §12.2, §12.13 mục 11, B5/B6) — cùng pipeline với upload ảnh thể hình PT của user-service,
 * dựng trên pipeline S3 của partner (bucket `gymini-partner-private`, tiền tố `listing-photos/<gymId>/`).
 *
 *   presign   -> một PartnerUploadIntent + presigned POST (khoảng kích thước 1..8 MB và Content-Type được ký vào policy, khóa do SERVER chọn: listing-photos/<gymId>/<uuid>)
 *   confirm   -> intent được claim bằng UPDATE có điều kiện (confirmed_at IS NULL VÀ chưa hết hạn); phát lại hay race đều là 409. Đối tượng được HEAD lấy metadata, đọc ĐẦY ĐỦ (<= 8 MB) và được đánh giá trên byte THẬT: magic bytes, sha256 (không bao giờ dùng hash do client gửi), rồi giải mã bằng sharp (limitInputPixels 40 MP, failOn 'error'), tự xoay, thu nhỏ còn <= 2048 px và MÃ HÓA LẠI sang WebP. Mã hóa lại xóa EXIF/GPS và vô hiệu tệp polyglot. Đối tượng đã chuẩn hóa thành tệp của ảnh, bản gốc bị xóa. Lỗi ở bước nào cũng xóa đối tượng; intent đã claim không bao giờ dùng lại được.
 *   Dòng ảnh được ghi bằng INSERT ... ON CONFLICT DO NOTHING RETURNING trên unique index một phần (gym_id, content_hash), không bao giờ bằng cách bắt lỗi unique: cùng một tệp tải hai lần (kể cả đồng thời) trả về CÙNG photoId và đối tượng thừa bị xóa.
 *
 * Ảnh được tạo ở trạng thái STAGED. Không gì ở đây làm ảnh công khai — một revision đã duyệt mới làm (hoặc, với chi
 * nhánh chưa từng công khai, lần duyệt đầu tiên của nó: publishStagedGymPhotosTx).
 *
 * Cùng presign / confirm phục vụ chi nhánh DRAFT (bước Ảnh của wizard thêm chi nhánh, vì route ghi đĩa đã gỡ), và ADMIN
 * (tải lên, rồi đưa ảnh vào tin đăng bằng một lần sửa trực tiếp).
 *
 * `partner_upload_intents` không có cột status (bản song sinh của user-service có
 * PENDING/CONFIRMING/CONFIRMED/REJECTED), nên "PENDING -> CONFIRMING" là việc claim nguyên tử `confirmed_at`; claim
 * chưa xong thì sweep dọn.
 */
import { randomUUID, createHash } from 'node:crypto';
import sharp from 'sharp';
import { logger } from '@gym-coach/shared';
import { Prisma } from '../generated/prisma';
import { prisma } from '../repositories/prisma';
import { detectContentType } from './partner-upload.rules';
import { listingPhotoKeys, listingPhotoStorage } from './listing-photo-storage';
import { ListingError, MAX_GYM_PHOTOS, MAX_STAGED_PHOTOS } from './gym-listing.schemas';
import { requireGymExists, requireOwnedListingGym, resolvePartnerId, toPhotoView } from './gym-listing.helpers';

export const MAX_PHOTO_BYTES = 8 * 1024 * 1024;
export const MAX_PIXELS = 40_000_000;
export const MAX_EDGE_PX = 2048;
export const INTENT_TTL_MS = 10 * 60 * 1000;
/** Mỗi chi nhánh, một caller được có tối đa chừng này presign chưa xác nhận và chưa hết hạn (chặn spam). */
const MAX_OPEN_INTENTS = 20;
const ALLOWED = ['image/jpeg', 'image/png', 'image/webp'] as const;

/** Magic bytes của ba định dạng được phép. Đánh giá byte thật, không bao giờ theo loại khai báo hay tên tệp. */
export function detectImageType(b: Uint8Array): (typeof ALLOWED)[number] | null {
  const t = detectContentType(b);
  return t && (ALLOWED as readonly string[]).includes(t) ? (t as (typeof ALLOWED)[number]) : null;
}

/** Giải mã -> xoay đúng chiều -> thu nhỏ -> WebP. Ném lỗi với mọi thứ không phải ảnh sạch, đủ nhỏ. */
export async function normalizeImage(input: Buffer): Promise<{ data: Buffer; width: number; height: number }> {
  const { data, info } = await sharp(input, { limitInputPixels: MAX_PIXELS, failOn: 'error' })
    .rotate()
    .resize({ width: MAX_EDGE_PX, height: MAX_EDGE_PX, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 82 })
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

const invalid = (message: string, code = 'IMAGE_INVALID') => new ListingError(422, code, message);

async function dropObject(key: string | null | undefined): Promise<void> {
  if (!key) return;
  try {
    await listingPhotoStorage().deleteObject(key);
  } catch (e) {
    logger.warn({ key, err: (e as Error).message }, '[GymListingUpload] could not delete object (the sweep will retry)');
  }
}

/** Ai đang tải lên: chủ của chi nhánh (mọi trạng thái, kể cả DRAFT) hoặc admin (mọi chi nhánh). */
export type UploadActor = { kind: 'OWNER'; userId: string; ownerId: string } | { kind: 'ADMIN'; userId: string };

async function resolveGym(gymId: string, actor: UploadActor) {
  return actor.kind === 'OWNER'
    ? requireOwnedListingGym(prisma, gymId, actor.ownerId, { allowDraft: true })
    : requireGymExists(prisma, gymId, { allowDraft: true });
}

/** Ảnh tính vào hạn mức của chi nhánh lúc này: STAGED + PUBLISHED. */
const livePhotos = (gymId: string) => prisma.gymPhoto.count({ where: { gymId, status: { in: ['STAGED', 'PUBLISHED'] } } });

/** Hạn mức §B5/B6: chi nhánh DRAFT (wizard) tối đa 20 ảnh; chi nhánh khác tối đa 40 ảnh STAGED. */
async function assertRoom(gym: { id: string; status: string }) {
  if (gym.status === 'DRAFT') {
    if ((await livePhotos(gym.id)) >= MAX_GYM_PHOTOS) {
      throw new ListingError(422, 'PHOTO_LIMIT', `Mỗi chi nhánh có tối đa ${MAX_GYM_PHOTOS} ảnh.`);
    }
    return;
  }
  const staged = await prisma.gymPhoto.count({ where: { gymId: gym.id, status: 'STAGED' } });
  if (staged >= MAX_STAGED_PHOTOS) {
    throw new ListingError(422, 'STAGED_LIMIT', `Chi nhánh đang có ${MAX_STAGED_PHOTOS} ảnh chờ dùng. Hãy xóa bớt ảnh chưa dùng trước khi tải thêm.`);
  }
}

/** Các endpoint sắp xếp / ảnh bìa của wizard chỉ có cho chi nhánh DRAFT; chi nhánh khác sửa ảnh qua payload revision. */
function assertDraft(gym: { status: string }) {
  if (gym.status !== 'DRAFT') {
    throw new ListingError(409, 'GYM_NOT_DRAFT', 'Chi nhánh đã gửi duyệt nên ảnh được sắp xếp trong bản sửa tin đăng, không dùng thao tác này.');
  }
}

export const gymListingUploadService = {
  async presign(gymId: string, actor: UploadActor, contentType: string) {
    const storage = listingPhotoStorage();
    if (!storage.isConfigured()) {
      throw new ListingError(503, 'UPLOADS_UNAVAILABLE', 'Tính năng tải ảnh chưa được cấu hình trên môi trường này');
    }
    const gym = await resolveGym(gymId, actor);
    const partnerId = await resolvePartnerId(prisma, gym);
    if (!partnerId) {
      throw new ListingError(409, 'PARTNER_REQUIRED', 'Chi nhánh này chưa gắn với hồ sơ đối tác nên chưa tải ảnh lên được.');
    }
    await assertRoom(gym);
    const openIntents = await prisma.partnerUploadIntent.count({
      where: {
        gymId,
        kind: 'PHOTO',
        createdBy: actor.userId,
        confirmedAt: null,
        expiresAt: { gt: new Date() },
        objectKey: { startsWith: listingPhotoKeys.prefixOf(gymId) },
      },
    });
    if (openIntents >= MAX_OPEN_INTENTS) {
      throw new ListingError(429, 'TOO_MANY_UPLOADS', 'Bạn đang tải quá nhiều ảnh cùng lúc. Vui lòng thử lại sau ít phút.');
    }

    const objectKey = listingPhotoKeys.original(gymId, randomUUID());
    const expiresAt = new Date(Date.now() + INTENT_TTL_MS);
    const { url, fields } = await storage.presignUpload({ key: objectKey, contentType, maxBytes: MAX_PHOTO_BYTES, expiresSec: INTENT_TTL_MS / 1000 });
    const intent = await prisma.partnerUploadIntent.create({
      data: {
        partnerId,
        kind: 'PHOTO',
        gymId,
        photoCategory: 'OTHER',
        objectKey,
        contentType,
        maxBytes: MAX_PHOTO_BYTES,
        createdBy: actor.userId,
        expiresAt,
      },
    });
    return { uploadId: intent.id, url, fields, method: 'POST', maxBytes: MAX_PHOTO_BYTES, contentType, expiresAt: expiresAt.toISOString() };
  },

  async confirm(gymId: string, actor: UploadActor, uploadId: string) {
    const storage = listingPhotoStorage();
    const gym = await resolveGym(gymId, actor);
    // Cùng một câu trả lời cho "không có intent này", "intent của người khác" và "intent của chi nhánh khác".
    const intent = await prisma.partnerUploadIntent.findFirst({
      where: { id: uploadId, gymId, kind: 'PHOTO', createdBy: actor.userId, objectKey: { startsWith: listingPhotoKeys.prefixOf(gymId) } },
    });
    if (!intent) throw new ListingError(404, 'UPLOAD_NOT_FOUND', 'Không tìm thấy lượt tải ảnh này');

    // Claim nó. Hai confirm đua nhau, hay phát lại, chỉ còn đúng một bên thắng.
    const claimed = await prisma.partnerUploadIntent.updateMany({
      where: { id: uploadId, confirmedAt: null, expiresAt: { gt: new Date() } },
      data: { confirmedAt: new Date() },
    });
    if (claimed.count === 0) {
      const now = await prisma.partnerUploadIntent.findUnique({ where: { id: uploadId } });
      if (now && now.confirmedAt === null) {
        throw new ListingError(409, 'INTENT_EXPIRED', 'Lượt tải ảnh đã hết hạn. Hãy tải ảnh lại.');
      }
      throw new ListingError(409, 'INTENT_ALREADY_USED', 'Lượt tải ảnh này đã được xử lý.');
    }

    const originalKey = intent.objectKey;
    const photoId = randomUUID();
    const finalKey = listingPhotoKeys.final(gymId, intent.id);
    let finalWritten = false;
    try {
      await assertRoom(gym);

      const head = await storage.head(originalKey);
      if (!head) throw invalid('Chưa thấy tệp ảnh nào được tải lên cho lượt này.', 'IMAGE_MISSING');
      if (!head.contentLength || head.contentLength <= 0) throw invalid('Tệp ảnh rỗng.');
      if (head.contentLength > MAX_PHOTO_BYTES) throw invalid('Ảnh vượt quá 8 MB.', 'IMAGE_TOO_LARGE');

      let body: Buffer | null;
      try {
        body = await storage.getObject(originalKey, MAX_PHOTO_BYTES);
      } catch (e: any) {
        if (e?.tooLarge) throw invalid('Ảnh vượt quá 8 MB.', 'IMAGE_TOO_LARGE');
        throw e;
      }
      if (!body || body.length === 0) throw invalid('Chưa thấy tệp ảnh nào được tải lên cho lượt này.', 'IMAGE_MISSING');

      // 1. magic bytes trên byte thật; loại khai báo (thứ S3 đã lưu) phải khớp với chúng
      const real = detectImageType(body);
      if (!real) throw invalid('Tệp không phải ảnh JPEG, PNG hoặc WebP hợp lệ.');
      if (head.contentType && head.contentType !== real) throw invalid('Loại tệp không khớp với nội dung ảnh.');

      // 2. hash của byte thật — không bao giờ dùng giá trị do client gửi
      const contentHash = createHash('sha256').update(body).digest('hex');

      // 3. giải mã + chuẩn hóa (xóa EXIF/GPS, kích thước có giới hạn)
      let normalized: { data: Buffer; width: number; height: number };
      try {
        normalized = await normalizeImage(body);
      } catch (e) {
        logger.info({ err: (e as Error).message }, '[GymListingUpload] image rejected by decoder');
        throw invalid('Ảnh bị hỏng, quá lớn hoặc không đọc được. Hãy chọn ảnh khác.');
      }

      await storage.putObject({ key: finalKey, body: normalized.data, contentType: 'image/webp' });
      finalWritten = true;

      // 4. dòng dữ liệu: INSERT ... ON CONFLICT DO NOTHING RETURNING (không xử lý bằng cách bắt P2002). Ảnh của chi
      // nhánh DRAFT là một thư viện có thứ tự ngay từ đầu (đầu tiên = bìa, cờ được chuẩn hóa lại ở lần duyệt đầu); với
      // chi nhánh khác, ảnh STAGED chưa có vị trí cho tới khi một revision đưa nó vào tin đăng.
      const position = gym.status === 'DRAFT' ? await livePhotos(gymId) : 0;
      const insertOnce = () =>
        prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
          INSERT INTO gym_photos (id, gym_id, file_name, sort_order, is_cover, s3_key, category, visibility, created_at, status, content_hash, uploaded_by)
          VALUES (${photoId}, ${gymId}, ${`${intent.id}.webp`}, ${position}, ${gym.status === 'DRAFT' && position === 0},
                  ${finalKey}, 'OTHER'::"GymPhotoCategory", 'PRIVATE'::"GymPhotoVisibility", now(), 'STAGED'::"GymPhotoStatus", ${contentHash}, ${actor.userId})
          ON CONFLICT (gym_id, content_hash) WHERE status IN ('STAGED','PUBLISHED') AND content_hash IS NOT NULL DO NOTHING
          RETURNING id`);
      let resultId: string | null = null;
      let deduplicated = false;
      for (let attempt = 0; attempt < 3 && !resultId; attempt++) {
        const inserted = await insertOnce();
        if (inserted.length > 0) {
          resultId = inserted[0].id;
          break;
        }
        const existing = await prisma.gymPhoto.findFirst({
          where: { gymId, contentHash, status: { in: ['STAGED', 'PUBLISHED'] } },
          select: { id: true },
        });
        if (existing) {
          resultId = existing.id;
          deduplicated = true;
        }
        // nếu không: bên thắng biến mất giữa hai câu lệnh của ta (đã gỡ / hủy) — chèn lại
      }
      if (!resultId) throw new ListingError(409, 'UPLOAD_CONFLICT', 'Không lưu được ảnh. Vui lòng thử lại.');

      if (deduplicated) {
        await dropObject(finalKey); // our surplus copy, after the existing row is known to be committed
        finalWritten = false;
      }
      await dropObject(originalKey);

      const photo = await prisma.gymPhoto.findUniqueOrThrow({ where: { id: resultId } });
      return { photo: await toPhotoView(photo), deduplicated };
    } catch (error) {
      await dropObject(originalKey);
      if (finalWritten) await dropObject(finalKey);
      throw error;
    }
  },

  /**
   * PUT /owner/gyms/:id/listing/photos/reorder {photoIds} — thứ tự các ảnh STAGED của wizard thêm chi nhánh. Chỉ chi
   * nhánh DRAFT (chi nhánh khác dùng payload revision): 409 GYM_NOT_DRAFT. `photoIds` phải CHÍNH XÁC là các ảnh STAGED
   * của chi nhánh (nếu không 422 PHOTO_SET_MISMATCH); sort_order thành 0..n-1 theo thứ tự đó, ảnh bìa hiện tại giữ làm
   * bìa (ảnh đầu tiên khi chưa có).
   */
  async reorderDraftPhotos(gymId: string, ownerId: string, photoIds: string[]) {
    const rows = await prisma.$transaction(async (tx) => {
      const gym = await requireOwnedListingGym(tx, gymId, ownerId, { anyStatus: true });
      assertDraft(gym);
      const live = await tx.$queryRaw<{ id: string; is_cover: boolean }[]>(Prisma.sql`
        SELECT id, is_cover FROM gym_photos WHERE gym_id = ${gymId} AND status = 'STAGED' ORDER BY id FOR UPDATE`);
      const have = new Set(live.map((r) => r.id));
      if (new Set(photoIds).size !== photoIds.length || photoIds.length !== have.size || photoIds.some((id) => !have.has(id))) {
        throw new ListingError(422, 'PHOTO_SET_MISMATCH', 'Danh sách sắp xếp phải gồm đúng các ảnh hiện có của chi nhánh, mỗi ảnh một lần.');
      }
      const cover = live.find((r) => r.is_cover)?.id ?? photoIds[0];
      for (let i = 0; i < photoIds.length; i++) {
        await tx.gymPhoto.update({ where: { id: photoIds[i] }, data: { sortOrder: i, isCover: photoIds[i] === cover } });
      }
      return tx.gymPhoto.findMany({ where: { gymId, status: 'STAGED' }, orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] });
    });
    return { photos: await Promise.all(rows.map(toPhotoView)) };
  },

  /** PATCH /owner/gyms/:id/listing/photos/:photoId/cover — đúng một ảnh STAGED của chi nhánh DRAFT là ảnh bìa. */
  async setDraftCover(gymId: string, ownerId: string, photoId: string) {
    const rows = await prisma.$transaction(async (tx) => {
      const gym = await requireOwnedListingGym(tx, gymId, ownerId, { anyStatus: true });
      assertDraft(gym);
      const live = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT id FROM gym_photos WHERE gym_id = ${gymId} AND status = 'STAGED' ORDER BY id FOR UPDATE`);
      if (!live.some((r) => r.id === photoId)) throw new ListingError(404, 'PHOTO_NOT_FOUND', 'Không tìm thấy ảnh');
      await tx.gymPhoto.updateMany({ where: { gymId, status: 'STAGED', isCover: true, id: { not: photoId } }, data: { isCover: false } });
      await tx.gymPhoto.update({ where: { id: photoId }, data: { isCover: true } });
      return tx.gymPhoto.findMany({ where: { gymId, status: 'STAGED' }, orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] });
    });
    return { photos: await Promise.all(rows.map(toPhotoView)) };
  },

  /**
   * Xóa ảnh chưa công khai. Ảnh STAGED trong DRAFT đang mở được gỡ khỏi bản nháp đó (version bản nháp +1); ảnh nằm
   * trong revision PENDING thì không xóa được (409) — phải rút lại trước. Ảnh PUBLISHED chỉ rời đi qua một revision đã
   * duyệt. Với chi nhánh DRAFT (wizard) các ảnh còn lại được đánh số lại và vẫn giữ một ảnh bìa. Thứ tự khóa: revision
   * đang mở -> ảnh (cùng thứ tự với transaction apply).
   */
  async deleteStaged(gymId: string, ownerId: string, photoId: string) {
    const s3Key = await prisma.$transaction(async (tx) => {
      const gym = await requireOwnedListingGym(tx, gymId, ownerId, { allowDraft: true });
      const open = await tx.$queryRaw<{ id: string; status: string; payload: any }[]>(Prisma.sql`
        SELECT id, status::text AS status, payload FROM gym_listing_revisions
         WHERE gym_id = ${gymId} AND status IN ('DRAFT','PENDING') FOR UPDATE`);
      const photos = await tx.$queryRaw<{ id: string; status: string; s3_key: string | null; is_cover: boolean }[]>(Prisma.sql`
        SELECT id, status::text AS status, s3_key, is_cover FROM gym_photos WHERE id = ${photoId} AND gym_id = ${gymId} FOR UPDATE`);
      const photo = photos[0];
      if (!photo || photo.status === 'DISCARDED' || photo.status === 'RETIRED') {
        throw new ListingError(404, 'PHOTO_NOT_FOUND', 'Không tìm thấy ảnh');
      }
      if (photo.status === 'PUBLISHED') {
        throw new ListingError(409, 'PHOTO_PUBLISHED', 'Ảnh đang hiển thị công khai. Hãy bỏ ảnh khỏi bản sửa và gửi duyệt.');
      }
      const rev = open[0];
      if (rev && Array.isArray(rev.payload?.photoIds) && rev.payload.photoIds.includes(photoId)) {
        if (rev.status === 'PENDING') {
          throw new ListingError(409, 'PHOTO_IN_REVIEW', 'Ảnh đang nằm trong bản sửa chờ duyệt. Hãy rút lại bản sửa trước khi xóa ảnh.');
        }
        const photoIds = (rev.payload.photoIds as string[]).filter((id) => id !== photoId);
        const cover = rev.payload.coverPhotoId === photoId ? (photoIds[0] ?? null) : rev.payload.coverPhotoId;
        await tx.gymListingRevision.updateMany({
          where: { id: rev.id, status: 'DRAFT' },
          data: { payload: { ...rev.payload, photoIds, coverPhotoId: cover }, draftVersion: { increment: 1 } },
        });
      }
      await tx.gymPhoto.update({ where: { id: photoId }, data: { status: 'DISCARDED', isCover: false } });
      if (gym.status === 'DRAFT') {
        const rest = await tx.gymPhoto.findMany({
          where: { gymId, status: { in: ['STAGED', 'PUBLISHED'] } },
          orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
        });
        const coverId = (rest.find((r) => r.isCover) ?? rest[0])?.id;
        for (let i = 0; i < rest.length; i++) {
          const wantCover = rest[i].id === coverId;
          if (rest[i].sortOrder !== i || rest[i].isCover !== wantCover) {
            await tx.gymPhoto.update({ where: { id: rest[i].id }, data: { sortOrder: i, isCover: wantCover } });
          }
        }
      }
      return photo.s3_key;
    });
    await dropObject(s3Key);
    return { deleted: true };
  },
};
