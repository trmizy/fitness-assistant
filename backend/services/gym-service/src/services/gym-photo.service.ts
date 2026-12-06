import fs from 'fs';
import path from 'path';
import { gymPhotoRepository } from '../repositories/gym-photo.repository';
import { resolvePhotoUrl } from './gym-photo-url';
import { partnerS3 } from './partner-s3.service';
import { gymService } from './gym.service';

function err(message: string, status: number) {
  return Object.assign(new Error(message), { status });
}

const UPLOAD_DIR = 'uploads/gym-photos/';
const MAX_PHOTOS = 20;

/**
 * GYM_BRANCH_FORM_SPEC.md, Phase 3 — Bước 5 "Ảnh". Thư viện CÔNG KHAI — cố ý không phục vụ qua cổng xác thực (xem doc
 * của gym-photo.controller.ts); các phép kiểm quyền sở hữu ở đây chỉ về ai được GHI (tải lên / xóa / sắp xếp / đặt ảnh
 * bìa) thư viện của một gym, không về ai được xem ảnh khi nó đã tồn tại.
 */
/** Thêm `url` cho từng ảnh (đĩa cũ / CDN công khai / presigned riêng tư) — client cũ vẫn dựng URL từ fileName được. */
async function withUrls<T extends { fileName: string; s3Key: string | null; visibility: 'PRIVATE' | 'PUBLIC' }>(photos: T[]) {
  return Promise.all(photos.map(async (p) => ({ ...p, url: await resolvePhotoUrl(p) })));
}

export const gymPhotoService = {
  async listForOwner(gymId: string, ownerId: string) {
    await gymService.getOwnedGym(gymId, ownerId);
    return withUrls(await gymPhotoRepository.listByGym(gymId, ['STAGED', 'PUBLISHED']));
  },

  /**
   * GYM_BRANCH_FORM_SPEC.md, Phase 6 — workspace duyệt của admin. Không kiểm quyền sở hữu (admin duyệt mọi gym); các
   * ảnh này vốn công khai nên không có gì để chặn ngoài "người gọi có thật là admin", đã được middleware của
   * admin.routes.ts ép.
   */
  async listForAdmin(gymId: string) {
    return withUrls(await gymPhotoRepository.listByGym(gymId));
  },

  async upload(gymId: string, ownerId: string, fileName: string) {
    await gymService.getOwnedGym(gymId, ownerId);
    const count = await gymPhotoRepository.countByGym(gymId);
    if (count >= MAX_PHOTOS) {
      // Tệp đã được multer ghi ra đĩa trước khi phép kiểm này chạy — dọn nó thay vì để một tệp mồ côi mà không gì sẽ
      // tham chiếu.
      try { fs.unlinkSync(path.join(process.cwd(), UPLOAD_DIR, fileName)); } catch { /* best effort */ }
      throw err(`Tối đa ${MAX_PHOTOS} ảnh cho mỗi chi nhánh`, 400);
    }
    return gymPhotoRepository.create({ gymId, fileName, sortOrder: count, isCover: count === 0 });
  },

  async delete(gymId: string, ownerId: string, photoId: string) {
    await gymService.getOwnedGym(gymId, ownerId);
    const photo = await gymPhotoRepository.findById(photoId);
    if (!photo || photo.gymId !== gymId) throw err('Không tìm thấy ảnh', 404);
    await gymPhotoRepository.delete(photoId);
    if (photo.s3Key) {
      // Ảnh nộp qua hồ sơ đối tác nằm trên S3 (bucket riêng tư) — xoá luôn đối tượng, không để mồ côi.
      await partnerS3.deleteObject(photo.s3Key).catch(() => undefined);
    } else {
      try { fs.unlinkSync(path.join(process.cwd(), UPLOAD_DIR, photo.fileName)); } catch { /* best effort — DB row is the source of truth */ }
    }

    // Không bao giờ để thư viện có ảnh mà không có ảnh bìa — đẩy ảnh kế tiếp lên nếu chính ảnh bìa vừa bị xóa mà còn
    // ảnh khác.
    if (photo.isCover) {
      const remaining = await gymPhotoRepository.listByGym(gymId);
      if (remaining.length > 0) await gymPhotoRepository.setCover(gymId, remaining[0].id);
    }
  },

  async setCover(gymId: string, ownerId: string, photoId: string) {
    await gymService.getOwnedGym(gymId, ownerId);
    const photo = await gymPhotoRepository.findById(photoId);
    if (!photo || photo.gymId !== gymId) throw err('Không tìm thấy ảnh', 404);
    await gymPhotoRepository.setCover(gymId, photoId);
    // Cùng dạng với listForOwner — client thay thư viện của họ bằng danh sách này, nên nó cũng phải mang `url` (thiếu
    // thì ảnh lưu ở S3 mất link sau khi đổi ảnh bìa — GAP-27).
    return withUrls(await gymPhotoRepository.listByGym(gymId));
  },

  async reorder(gymId: string, ownerId: string, orderedPhotoIds: string[]) {
    await gymService.getOwnedGym(gymId, ownerId);
    const existing = await gymPhotoRepository.listByGym(gymId);
    if (orderedPhotoIds.length !== existing.length || !existing.every((p) => orderedPhotoIds.includes(p.id))) {
      throw err('Danh sách sắp xếp phải chứa đúng các ảnh hiện có', 400);
    }
    await Promise.all(orderedPhotoIds.map((id, index) => gymPhotoRepository.updateSortOrder(id, index)));
    return withUrls(await gymPhotoRepository.listByGym(gymId));
  },
};
