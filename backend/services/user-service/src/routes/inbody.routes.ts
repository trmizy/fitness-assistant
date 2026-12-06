import { Router, Request, Response, NextFunction } from "express";
import multer from "multer";
import os from "os";
import path from "path";
import { authMiddleware } from "../middleware/auth.middleware";
import { inbodyController } from "../controllers/inbody.controller";
import { isLambdaRuntime } from "../utils/runtime.util";
import {
  validateUploadFilename,
  validateUploadMime,
} from "../utils/upload-validation";

export { validateUploadFilename, validateUploadMime };

// Mọi route InBody đều qua authMiddleware; userId luôn lấy từ token, không đọc từ body.
const router = Router();

// Ảnh InBody tối đa 5 MB. Ảnh lớn hơn phải trả 413 (Payload Too Large) cho gọn, không để thành lỗi 500.
const MAX_FILE_SIZE_BYTES = 5 * 1024 * 1024;

// File upload ở đây chỉ tồn tại tạm thời: handler `upload` trong inbody.controller.ts đọc file một lần để OCR
// (inbody-vision.service.ts) rồi luôn `fs.unlink` trong khối `finally`; không nơi nào lưu đường dẫn file, chỉ lưu kết quả
// OCR đã trích. Vì vậy dùng được chỗ ghi duy nhất của Lambda là `/tmp` (mất theo từng lần invoke, vừa đúng vòng đời của luồng
// này), khác với ảnh profile hay giấy tờ PT vốn cần lưu lâu dài. multer({dest: <string>}) vẫn gọi `mkdirSync` đồng bộ
// lúc khởi tạo (lý do xem comment trong profile.routes.ts), nhưng /tmp ghi được trên Lambda nên không bị crash.
const UPLOAD_DEST = isLambdaRuntime() ? path.join(os.tmpdir(), "inbody-uploads") : "uploads/";

const upload = multer({
  dest: UPLOAD_DEST,
  limits: { fileSize: MAX_FILE_SIZE_BYTES },
  fileFilter: (_req, file, cb) => {
    const nameErr = validateUploadFilename(file.originalname);
    if (nameErr) {
      cb(new Error(nameErr));
      return;
    }
    const mimeErr = validateUploadMime(file.mimetype, file.originalname);
    if (mimeErr) {
      cb(new Error(mimeErr));
      return;
    }
    cb(null, true);
  },
});

// Bọc multer để lỗi upload trả JSON rõ ràng: quá dung lượng 413, sai tên/MIME file 400 (message từ fileFilter).
function handleUpload(req: Request, res: Response, next: NextFunction): void {
  upload.single("image")(req, res, (err: any) => {
    if (err?.code === "LIMIT_FILE_SIZE") {
      res
        .status(413)
        .json({ error: "File too large. Maximum allowed size is 5 MB." });
      return;
    }
    if (err instanceof Error) {
      res.status(400).json({ error: err.message });
      return;
    }
    next();
  });
}

router.get(
  "/client/:clientUserId",
  authMiddleware,
  inbodyController.getClientHistory as any,
);
router.get("/", authMiddleware, inbodyController.getHistory as any);
router.get("/latest", authMiddleware, inbodyController.getLatest as any);
router.post("/", authMiddleware, inbodyController.create as any);
router.patch("/:id", authMiddleware, inbodyController.update as any);
router.delete("/:id", authMiddleware, inbodyController.remove as any);
router.post(
  "/upload",
  authMiddleware,
  handleUpload,
  inbodyController.upload as any,
);

export default router;
