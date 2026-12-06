/**
 * Dọn dẹp ảnh tin đăng chi nhánh (plan §1 B5 mục 5, §12.2, §12.13 mục 5 và 11). Mỗi nhịp làm ba việc, mỗi việc giới hạn
 * theo lô để phần tồn đọng được xả dần qua nhiều nhịp (cùng dạng với pt-listing-sweep.service của user-service):
 *
 *  1. Intent upload không ai hoàn tất. Intent chưa từng được claim mà presign đã hết hạn hơn một giờ, hoặc đã được CLAIM (confirmed_at có giá trị) từ 5+ phút trước nhưng không sinh ra ảnh (tiến trình xác nhận đã chết), thì xóa các đối tượng và xóa dòng. (`partner_upload_intents` không có cột status — xem gym-listing-upload.service.ts.)
 *  2. Ảnh STAGED mồ côi -> DISCARDED + xóa tệp, chỉ khi TẤT CẢ đều đúng:
 *       (a) không revision MỞ (DRAFT/PENDING) nào liệt kê ảnh, và chi nhánh không phải loại chưa từng công khai (chi nhánh DRAFT / PENDING_REVIEW / REJECTED sở hữu ảnh STAGED của chúng: lần duyệt đầu sẽ xuất bản chúng),
 *       (b) không revision ĐÓNG trong 30 ngày gần đây nào liệt kê nó (đó là khoảng thời gian một revision đã đóng còn được sao thành bản nháp mới),
 *       (c) ảnh được tạo hơn 7 ngày trước.
 *     Mỗi ảnh xử lý trong transaction riêng với `FOR UPDATE SKIP LOCKED` (bản nháp đang được sao giữ dòng FOR SHARE và đơn giản bị bỏ qua), và các điều kiện được kiểm lại trong transaction đó. Ảnh PUBLISHED không bao giờ bị đụng.
 *  3. Ảnh RETIRED cũ hơn 90 ngày: xóa tệp và dòng chuyển sang DISCARDED (giữ lịch sử; status nói "tệp đã mất", đúng nghĩa của DISCARDED).
 *
 * Việc xóa đối tượng diễn ra TRƯỚC khi dòng đổi trong transaction: nếu xóa lỗi, transaction rollback và nhịp sau thử
 * lại. Xóa một khóa không còn tồn tại không phải lỗi.
 */
import fs from 'node:fs';
import path from 'node:path';
import { logger } from '@gym-coach/shared';
import { Prisma } from '../generated/prisma';
import { prisma } from '../repositories/prisma';
import { LISTING_PHOTO_PREFIX, listingPhotoKeys, listingPhotoStorage } from './listing-photo-storage';

const INTERVAL_MS = Number(process.env.GYM_LISTING_SWEEP_INTERVAL_MS ?? 10 * 60 * 1000);
const BATCH = 100;
const INTENT_GRACE_MS = 60 * 60 * 1000;
const CLAIMED_STUCK_MS = 5 * 60 * 1000;
const DONE_INTENT_KEEP_DAYS = 30;
const ORPHAN_AGE_DAYS = 7;
const CLOSED_KEEP_DAYS = 30;
const RETIRED_KEEP_DAYS = 90;
const DAY = 86_400_000;

let running = false;

export interface GymListingSweepResult {
  skipped: boolean;
  intentsCleaned: number;
  orphansDiscarded: number;
  retiredCleaned: number;
  failed: number;
}

async function deleteStored(s3Key: string | null, fileName: string): Promise<void> {
  if (s3Key) {
    await listingPhotoStorage().deleteObject(s3Key);
    return;
  }
  // Ảnh đĩa legacy: cố gắng hết sức, dòng dữ liệu mới là nguồn sự thật.
  try {
    fs.unlinkSync(path.join(process.cwd(), 'uploads/gym-photos', path.basename(fileName)));
  } catch {
    /* đã mất rồi */
  }
}

/**
 * `opts.gymIds` giới hạn sweep trong các chi nhánh đó. Production không bao giờ truyền; test thì có, để sweep trên
 * database test dùng chung không đụng được dòng của file test khác.
 */
export async function runGymListingSweep(now: Date = new Date(), opts: { gymIds?: string[] } = {}): Promise<GymListingSweepResult> {
  if (running) {
    logger.info('[GymListingSweep] previous run still in progress - skipping tick');
    return { skipped: true, intentsCleaned: 0, orphansDiscarded: 0, retiredCleaned: 0, failed: 0 };
  }
  running = true;
  const result: GymListingSweepResult = { skipped: false, intentsCleaned: 0, orphansDiscarded: 0, retiredCleaned: 0, failed: 0 };
  try {
    if (!listingPhotoStorage().isConfigured()) {
      logger.info('[GymListingSweep] media storage not configured - nothing to do');
      return { ...result, skipped: true };
    }
    const listingKeys = { startsWith: `${LISTING_PHOTO_PREFIX}/` };
    const gymScope = opts.gymIds ? { gymId: { in: opts.gymIds } } : {};
    const photoScope = opts.gymIds ? Prisma.sql`AND p.gym_id IN (${Prisma.join(opts.gymIds.length ? opts.gymIds : [''])})` : Prisma.empty;

    // 1a. intent chưa từng được claim và đã hết hạn từ lâu
    const expiredBefore = new Date(now.getTime() - INTENT_GRACE_MS);
    const abandoned = await prisma.partnerUploadIntent.findMany({
      where: { kind: 'PHOTO', confirmedAt: null, expiresAt: { lt: expiredBefore }, objectKey: listingKeys, ...gymScope },
      orderBy: { expiresAt: 'asc' },
      take: BATCH,
    });
    for (const intent of abandoned) {
      try {
        await listingPhotoStorage().deleteObject(intent.objectKey);
        const res = await prisma.partnerUploadIntent.deleteMany({ where: { id: intent.id, confirmedAt: null } });
        result.intentsCleaned += res.count;
      } catch (e) {
        result.failed += 1;
        logger.warn({ intentId: intent.id, err: (e as Error).message }, '[GymListingSweep] could not clean an upload intent');
      }
    }

    // 1b. đã claim từ một lúc trước: hoặc đã có ảnh (xong — giữ dòng thêm một thời gian) hoặc lần claim không bao giờ
    // hoàn tất
    const claimedBefore = new Date(now.getTime() - CLAIMED_STUCK_MS);
    const claimed = await prisma.partnerUploadIntent.findMany({
      where: { kind: 'PHOTO', confirmedAt: { lt: claimedBefore }, objectKey: listingKeys, ...gymScope },
      orderBy: { confirmedAt: 'asc' },
      take: BATCH,
    });
    for (const intent of claimed) {
      try {
        const finalKey = listingPhotoKeys.finalOfIntent(intent.objectKey, intent.id);
        const photo = await prisma.gymPhoto.findFirst({ where: { s3Key: finalKey }, select: { id: true } });
        if (photo) {
          if (intent.confirmedAt && intent.confirmedAt.getTime() < now.getTime() - DONE_INTENT_KEEP_DAYS * DAY) {
            result.intentsCleaned += (await prisma.partnerUploadIntent.deleteMany({ where: { id: intent.id } })).count;
          }
          continue;
        }
        // lần claim này không sinh ra ảnh (crash, ảnh bị từ chối, hoặc tệp đó đã tồn tại): xóa cả hai đối tượng
        await listingPhotoStorage().deleteObject(intent.objectKey);
        await listingPhotoStorage().deleteObject(finalKey);
        result.intentsCleaned += (await prisma.partnerUploadIntent.deleteMany({ where: { id: intent.id } })).count;
      } catch (e) {
        result.failed += 1;
        logger.warn({ intentId: intent.id, err: (e as Error).message }, '[GymListingSweep] could not clean a claimed upload intent');
      }
    }

    // 2. ảnh STAGED mồ côi
    const candidates = await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT p.id FROM gym_photos p JOIN gyms g ON g.id = p.gym_id
       WHERE p.status = 'STAGED' AND p.created_at < ${new Date(now.getTime() - ORPHAN_AGE_DAYS * DAY)}
         AND g.status NOT IN ('DRAFT','PENDING_REVIEW','REJECTED') ${photoScope}
       ORDER BY p.created_at LIMIT ${BATCH}`);
    const closedSince = new Date(now.getTime() - CLOSED_KEEP_DAYS * DAY);
    for (const { id } of candidates) {
      try {
        const done = await prisma.$transaction(async (tx) => {
          const rows = await tx.$queryRaw<{ id: string; s3_key: string | null; file_name: string }[]>(Prisma.sql`
            SELECT p.id, p.s3_key, p.file_name FROM gym_photos p JOIN gyms g ON g.id = p.gym_id
             WHERE p.id = ${id} AND p.status = 'STAGED' AND g.status NOT IN ('DRAFT','PENDING_REVIEW','REJECTED')
               AND NOT EXISTS (
                 SELECT 1 FROM gym_listing_revisions r
                  WHERE r.gym_id = p.gym_id
                    AND (r.status IN ('DRAFT','PENDING') OR COALESCE(r.reviewed_at, r.updated_at) > ${closedSince})
                    AND r.payload -> 'photoIds' @> to_jsonb(p.id::text))
               FOR UPDATE OF p SKIP LOCKED`);
          if (rows.length === 0) return false;
          await deleteStored(rows[0].s3_key, rows[0].file_name);
          await tx.gymPhoto.update({ where: { id }, data: { status: 'DISCARDED', isCover: false } });
          return true;
        });
        if (done) result.orphansDiscarded += 1;
      } catch (e) {
        result.failed += 1;
        logger.warn({ photoId: id, err: (e as Error).message }, '[GymListingSweep] could not discard an orphaned photo');
      }
    }

    // 3. ảnh đã RETIRED lâu
    const retired = await prisma.gymPhoto.findMany({
      where: { status: 'RETIRED', retiredAt: { lt: new Date(now.getTime() - RETIRED_KEEP_DAYS * DAY) }, ...(opts.gymIds ? { gymId: { in: opts.gymIds } } : {}) },
      orderBy: { retiredAt: 'asc' },
      take: BATCH,
      select: { id: true },
    });
    for (const { id } of retired) {
      try {
        const done = await prisma.$transaction(async (tx) => {
          const rows = await tx.$queryRaw<{ id: string; s3_key: string | null; file_name: string }[]>(Prisma.sql`
            SELECT id, s3_key, file_name FROM gym_photos WHERE id = ${id} AND status = 'RETIRED' FOR UPDATE SKIP LOCKED`);
          if (rows.length === 0) return false;
          await deleteStored(rows[0].s3_key, rows[0].file_name);
          await tx.gymPhoto.update({ where: { id }, data: { status: 'DISCARDED' } });
          return true;
        });
        if (done) result.retiredCleaned += 1;
      } catch (e) {
        result.failed += 1;
        logger.warn({ photoId: id, err: (e as Error).message }, '[GymListingSweep] could not clean a retired photo');
      }
    }

    if (result.intentsCleaned || result.orphansDiscarded || result.retiredCleaned || result.failed) {
      logger.info(result, '[GymListingSweep] tick done');
    }
    return result;
  } finally {
    running = false;
  }
}

/** Khởi động sweep định kỳ; trả về hàm dừng nó (tắt máy nhẹ nhàng). */
export function startGymListingSweepJob(): () => void {
  logger.info(`Gym listing sweep started (interval: ${Math.round(INTERVAL_MS / 60000)} min)`);
  const timer = setInterval(() => {
    void runGymListingSweep().catch((e) => logger.error(e, '[GymListingSweep] tick failed'));
  }, INTERVAL_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
