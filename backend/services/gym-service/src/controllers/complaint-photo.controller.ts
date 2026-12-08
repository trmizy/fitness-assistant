import path from 'path';
import fs from 'fs';
import multer from 'multer';
import { Request, Response } from 'express';
import { logger } from '@gym-coach/shared';
import { isLambdaRuntime } from '../utils/runtime.util';
import { complaintRepository } from '../repositories/complaint.repository';
import { detectContentType } from '../services/partner-upload.rules';
import { privateEvidenceUpload } from '../services/private-evidence-upload.service';

/**
 * GYM_MANAGEMENT master spec, Phase 5 — "Ảnh minh chứng không bao giờ hiển thị công khai."
 * Theo mẫu upload PT-application của user-service (multer ghi đĩa cục bộ, tắt trên Lambda — xem runtime.util.ts) nhưng
 * KHÔNG có
 * mount express.static công khai: mọi lượt đọc đều đi qua `serve` bên dưới, nơi kiểm người yêu cầu có lý do chính đáng
 * để xem đúng tệp
 * này. Ảnh khiếu nại chỉ có hai nhóm người xem (người báo cáo và admin) nên không cần cơ chế preview ký riêng như giấy
 * tờ PT-application.
 *
 * Dạng token: `<uploaderUserId>-<timestamp>-<random><ext>` — tiền tố userId của người tải giúp `serve` kiểm quyền sở
 * hữu mà không phải
 * truy vấn DB cho ảnh của chính người báo cáo; trường hợp admin thì cần một truy vấn (xem doc của `serve`).
 */
const UPLOAD_DIR = 'uploads/complaint-photos/';

const upload = isLambdaRuntime()
  ? null
  : multer({
      storage: multer.diskStorage({
        destination: (_req, _file, cb) => {
          fs.mkdirSync(UPLOAD_DIR, { recursive: true });
          cb(null, UPLOAD_DIR);
        },
        filename: (req, file, cb) => {
          const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
          cb(null, `${(req as Request).user!.userId}-${uniqueSuffix}${path.extname(file.originalname)}`);
        },
      }),
      limits: { fileSize: 8 * 1024 * 1024 }, // 8MB
      fileFilter: (_req, file, cb) => {
        const allowedTypes = /jpeg|jpg|png|webp/;
        const extOk = allowedTypes.test(path.extname(file.originalname).toLowerCase());
        const mimeOk = allowedTypes.test(file.mimetype);
        if (extOk && mimeOk) cb(null, true);
        else cb(new Error('Chỉ chấp nhận ảnh JPG, PNG hoặc WEBP'));
      },
    });

/**
 * N13E-09 (14/11/2026): bộ lọc multer ở trên chỉ tin TÊN tệp và mimetype khai báo, nên byte HTML đặt tên x.jpg từng
 * được lưu. Nay các byte đầu thật quyết định
 * (cùng cách nhận dạng như upload của partner: detectContentType trong partner-upload.rules.ts): phải là JPEG, PNG hoặc
 * WEBP và khớp với đuôi tệp.
 */
function realImageMatchesExtension(filePath: string, originalName: string): boolean {
  let head = Buffer.alloc(0);
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(16);
      const n = fs.readSync(fd, buf, 0, 16, 0);
      head = buf.subarray(0, n);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
  const real = detectContentType(head);
  const ext = path.extname(originalName).toLowerCase();
  if (real === 'image/jpeg') return ext === '.jpg' || ext === '.jpeg';
  if (real === 'image/png') return ext === '.png';
  if (real === 'image/webp') return ext === '.webp';
  return false;
}

export const complaintPhotoController = {
  uploadMiddleware(req: Request, res: Response, next: (err?: any) => void) {
    if (!upload) {
      res.status(503).json({ success: false, error: { message: 'Tải ảnh không khả dụng trên môi trường này' } });
      return;
    }
    upload.single('photo')(req, res, (err: any) => {
      if (err) {
        res.status(400).json({ success: false, error: { message: err.message || 'Tải ảnh thất bại' } });
        return;
      }
      next();
    });
  },

  async upload(req: Request, res: Response) {
    if (!req.file) {
      res.status(400).json({ success: false, error: { message: 'Chưa chọn ảnh' } });
      return;
    }
    if (!realImageMatchesExtension(req.file.path, req.file.originalname)) {
      try {
        fs.unlinkSync(req.file.path);
      } catch {
        /* tệp không được tham chiếu thì vô hại: không có gì trỏ tới nó */
      }
      res.status(400).json({ success: false, error: { code: 'INVALID_IMAGE_CONTENT', message: 'Tệp không phải ảnh JPG, PNG hoặc WEBP hợp lệ' } });
      return;
    }
    res.status(201).json({ success: true, data: { token: req.file.filename } });
  },

  /**
   * Hai cách được phép xem một token: (1) đó là upload của CHÍNH bạn (tiền tố userId trong tên tệp khớp userId của bạn
   * — dùng được cả trước khi nộp khiếu nại,
   * vì người tải hợp lệ sở hữu thứ họ vừa tải), hoặc (2) bạn là ADMIN và token đã được đính vào một khiếu nại đã nộp
   * (chặn admin lục các upload chưa nộp
   * bằng cách đoán token — phòng thủ nhiều lớp, bên cạnh việc token vốn khó đoán).
   */
  async serve(req: Request, res: Response) {
    const token = req.params.token;
    if (!/^[a-zA-Z0-9_.-]+$/.test(token)) {
      res.status(400).json({ success: false, error: { message: 'Token không hợp lệ' } });
      return;
    }
    const requester = req.user!;
    const isOwnUpload = token.startsWith(`${requester.userId}-`);
    if (!isOwnUpload) {
      if (requester.role !== 'ADMIN') {
        res.status(403).json({ success: false, error: { message: 'Không có quyền xem ảnh này' } });
        return;
      }
      const attached = await complaintRepository.existsWithPhotoToken(token);
      if (!attached) {
        res.status(403).json({ success: false, error: { message: 'Không có quyền xem ảnh này' } });
        return;
      }
    }

    // Tệp tải qua presign nằm trên S3 (Lambda không có đĩa bền): 302 tới presigned GET ngắn hạn, như gym-media. Không có trên S3 thì rơi về đĩa local (dev / tệp cũ).
    try {
      const s3Url = await privateEvidenceUpload.redirectUrlIfStored('COMPLAINT_PHOTO', token);
      if (s3Url) {
        res.set('Cache-Control', 'private, no-store');
        res.redirect(302, s3Url);
        return;
      }
    } catch (e) {
      logger.warn({ message: (e as Error)?.message }, '[COMPLAINT_PHOTO] could not presign evidence file');
      res.status(503).json({ success: false, error: { code: 'MEDIA_UNAVAILABLE', message: 'Chưa tải được ảnh, vui lòng thử lại' } });
      return;
    }

    const filePath = path.join(process.cwd(), UPLOAD_DIR, token);
    if (!filePath.startsWith(path.join(process.cwd(), UPLOAD_DIR)) || !fs.existsSync(filePath)) {
      res.status(404).json({ success: false, error: { message: 'Không tìm thấy ảnh' } });
      return;
    }
    res.sendFile(filePath);
  },
};
