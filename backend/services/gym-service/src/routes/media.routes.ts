import { Router } from 'express';
import { gymMediaController } from '../controllers/gym-media.controller';
import { asyncHandler } from '../middleware/asyncHandler';
import { extractUser } from '../middleware/auth.middleware';

/** Media công khai, chỉ đọc (mount ở /media): gateway chỉ cho GET/HEAD đi qua. */
const router = Router();

// extractUser chỉ đọc Bearer token TÙY CHỌN (không bao giờ từ chối): request ẩn danh đi đường công khai như cũ.
router.get('/gym-photos/:photoId', asyncHandler(extractUser), asyncHandler(gymMediaController.servePhoto));

export default router;
