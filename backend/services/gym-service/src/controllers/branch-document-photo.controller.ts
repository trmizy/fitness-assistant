import path from 'path';
import fs from 'fs';
import multer from 'multer';
import { Request, Response } from 'express';
import { logger } from '@gym-coach/shared';
import { isLambdaRuntime } from '../utils/runtime.util';
import { gymBranchDocumentRepository } from '../repositories/gym-branch-document.repository';
import { privateEvidenceUpload } from '../services/private-evidence-upload.service';

/**
 * GYM_BRANCH_FORM_SPEC.md, Phase 3 — Bước 6 "Xác minh". Phản chiếu complaint-photo.controller.ts (riêng tư, không mount
 * express.static,
 * tự quản vòng đời token upload -> đính kèm -> xem) — giấy tờ thuê mặt bằng / sở hữu và chứng nhận PCCC nhạy cảm không
 * kém bằng chứng khiếu nại,
 * thậm chí hơn (có thể chứa tên chủ nhà, tình trạng sở hữu pháp lý chính xác của địa chỉ).
 */
const UPLOAD_DIR = 'uploads/branch-documents/';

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
      limits: { fileSize: 10 * 1024 * 1024 }, // 10MB — legal documents/PDFs can run larger than a complaint photo
      fileFilter: (_req, file, cb) => {
        const allowedTypes = /jpeg|jpg|png|webp|pdf/;
        const extOk = allowedTypes.test(path.extname(file.originalname).toLowerCase());
        const mimeOk = allowedTypes.test(file.mimetype);
        if (extOk && mimeOk) cb(null, true);
        else cb(new Error('Chỉ chấp nhận ảnh JPG, PNG, WEBP hoặc tệp PDF'));
      },
    });

export const branchDocumentPhotoController = {
  uploadMiddleware(req: Request, res: Response, next: (err?: any) => void) {
    if (!upload) {
      res.status(503).json({ success: false, error: { message: 'Tải tệp không khả dụng trên môi trường này' } });
      return;
    }
    upload.single('file')(req, res, (err: any) => {
      if (err) {
        res.status(400).json({ success: false, error: { message: err.message || 'Tải tệp thất bại' } });
        return;
      }
      next();
    });
  },

  /**
   * Cùng quy tắc hai chiều như serve của complaint-photo.controller.ts: upload của chính bạn (tiền tố userId của token
   * khớp), hoặc ADMIN + token đã được đính vào một dòng giấy tờ chi nhánh (chặn lục upload chưa đính kèm bằng cách đoán
   * token).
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
        res.status(403).json({ success: false, error: { message: 'Không có quyền xem tệp này' } });
        return;
      }
      const attached = await gymBranchDocumentRepository.existsWithFileToken(token);
      if (!attached) {
        res.status(403).json({ success: false, error: { message: 'Không có quyền xem tệp này' } });
        return;
      }
    }

    // Tệp tải qua presign nằm trên S3 (Lambda không có đĩa bền): 302 tới presigned GET ngắn hạn, như gym-media. Không có trên S3 thì rơi về đĩa local (dev / tệp cũ).
    try {
      const s3Url = await privateEvidenceUpload.redirectUrlIfStored('BRANCH_DOCUMENT', token);
      if (s3Url) {
        res.set('Cache-Control', 'private, no-store');
        res.redirect(302, s3Url);
        return;
      }
    } catch (e) {
      logger.warn({ message: (e as Error)?.message }, '[BRANCH_DOCUMENT] could not presign evidence file');
      res.status(503).json({ success: false, error: { code: 'MEDIA_UNAVAILABLE', message: 'Chưa tải được tệp, vui lòng thử lại' } });
      return;
    }

    const filePath = path.join(process.cwd(), UPLOAD_DIR, token);
    if (!filePath.startsWith(path.join(process.cwd(), UPLOAD_DIR)) || !fs.existsSync(filePath)) {
      res.status(404).json({ success: false, error: { message: 'Không tìm thấy tệp' } });
      return;
    }
    res.sendFile(filePath);
  },
};
