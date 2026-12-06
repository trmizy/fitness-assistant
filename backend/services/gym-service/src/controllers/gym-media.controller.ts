import path from 'path';
import fs from 'fs';
import type { Request, Response } from 'express';
import { logger } from '@gym-coach/shared';
import type { Prisma } from '../generated/prisma';
import { prisma } from '../repositories/prisma';
import { isGymPhotoVisible } from '../services/gym-public';
import { partnerS3 } from '../services/partner-s3.service';
import { partnerService } from '../services/partner.service';

/**
 * Listing Management B1 — đường DUY NHẤT để byte ảnh chi nhánh rời gym-service tới người xem ẩn danh.
 *
 * Thay cho `express.static('/uploads/gym-photos')`: mount tĩnh phục vụ mọi tệp trong thư mục bất kể DB nói gì, nên ảnh
 * đã rút (RETIRED) hoặc chưa duyệt (STAGED)
 * vẫn truy cập được bằng URL. Ở đây mỗi request kiểm lại dòng dữ liệu: ảnh phải PUBLISHED và chi nhánh hiển thị công
 * khai (`gymPublicWhere`) — hoặc đã duyệt và chỉ
 * đóng tạm thời (N15C-06, `gymDetailWhere`: trang vào bằng link trực tiếp của chi nhánh vẫn truy cập được nên ảnh cũng
 * vậy).
 * Mọi trường hợp khác là 404 trơn — cùng câu trả lời với "không có ảnh này", nên không dò được gì.
 */

/** Presigned GET sống 10 phút cho lần redirect; header Cache-Control cho phép phía người xem dùng lại chính redirect đó trong 5 phút. */
const PRESIGN_SECONDS = 10 * 60;
const CACHE_CONTROL = 'private, max-age=300';

const PHOTO_DIR = path.resolve(process.cwd(), 'uploads/gym-photos');

function notFound(res: Response) {
  res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Không tìm thấy ảnh' } });
}

/**
 * N13E-05 / N11D2-01 (14/11/2026): ảnh của chi nhánh TEMPORARILY_CLOSED không công khai (quy tắc chặt ở trên), nhưng
 * người VẬN HÀNH chi nhánh vẫn phải thấy —
 * các trang của chủ gym liệt kê các URL này. ADMIN đã đăng nhập, OWNER của partner, hoặc MANAGER được gán chi nhánh đó
 * được lấy ảnh PUBLISHED của chi nhánh APPROVED
 * và chỉ đóng tạm thời. Mọi người khác (ẩn danh, khách hàng, partner khác, lễ tân / kế toán, chi nhánh đóng vĩnh viễn
 * hoặc chưa duyệt) vẫn nhận 404.
 * Xác thực tùy chọn: không có header Authorization = đường công khai như cũ.
 */
async function canViewTemporarilyClosedPhoto(req: Request, gymId: string): Promise<boolean> {
  const user = req.user;
  if (!user?.userId) return false;
  const gym = await prisma.gym.findUnique({ where: { id: gymId }, select: { id: true, ownerId: true, status: true, operationalStatus: true } });
  if (!gym || gym.status !== 'APPROVED' || gym.operationalStatus !== 'TEMPORARILY_CLOSED') return false;
  if (user.role === 'ADMIN') return true;
  if (user.role !== 'GYM_OWNER') return false;
  try {
    const ctx = await partnerService.resolveContextForUser(user.userId);
    if (ctx.principalUserId !== gym.ownerId) return false;
    if (ctx.role === 'OWNER') return true;
    return ctx.role === 'MANAGER' && ctx.scopedGymIds.includes(gymId);
  } catch {
    return false; // revoked / not activated / unresolved: no access
  }
}

async function findVisiblePublishedPhoto(where: Prisma.GymPhotoWhereInput, req?: Request) {
  const photo = await prisma.gymPhoto.findFirst({ where: { ...where, status: 'PUBLISHED' } });
  if (!photo) return null;
  // N15C-06: công khai với chi nhánh đang mở VÀ chi nhánh đã duyệt nhưng đóng tạm thời (trang link trực tiếp của nó
  // truy cập được).
  if (await isGymPhotoVisible(photo.gymId)) return photo;
  return req && (await canViewTemporarilyClosedPhoto(req, photo.gymId)) ? photo : null;
}

/** Stream ảnh trên đĩa, từ chối mọi đường dẫn thoát ra ngoài thư mục ảnh. */
function sendDiskPhoto(res: Response, fileName: string) {
  const abs = path.resolve(PHOTO_DIR, path.basename(fileName));
  if (path.dirname(abs) !== PHOTO_DIR || !fs.existsSync(abs)) return notFound(res);
  res.set('Cache-Control', CACHE_CONTROL);
  return res.sendFile(abs, (err) => {
    if (err && !res.headersSent) notFound(res);
  });
}

export const gymMediaController = {
  /** GET /media/gym-photos/:photoId — ảnh S3: 302 tới presigned GET 10 phút; ảnh trên đĩa: stream trực tiếp. */
  async servePhoto(req: Request, res: Response) {
    const photo = await findVisiblePublishedPhoto({ id: req.params.photoId }, req);
    if (!photo) return notFound(res);

    if (!photo.s3Key) return sendDiskPhoto(res, photo.fileName);

    try {
      const url = await partnerS3.presignGet({ key: photo.s3Key, attachment: false, expiresSec: PRESIGN_SECONDS });
      res.set('Cache-Control', CACHE_CONTROL);
      return res.redirect(302, url);
    } catch (e) {
      logger.warn({ photoId: photo.id, message: (e as Error)?.message }, '[GymMedia] could not presign a photo');
      return res.status(503).json({ success: false, error: { code: 'MEDIA_UNAVAILABLE', message: 'Chưa tải được ảnh, vui lòng thử lại' } });
    }
  },

  /** GET /uploads/gym-photos/:file — URL tĩnh cũ (`fileName` của ảnh trên đĩa), nay là route có kiểm tra. */
  async serveLegacyFile(req: Request, res: Response) {
    const photo = await findVisiblePublishedPhoto({ fileName: req.params.file, s3Key: null }, req);
    if (!photo) return notFound(res);
    return sendDiskPhoto(res, photo.fileName);
  },
};
