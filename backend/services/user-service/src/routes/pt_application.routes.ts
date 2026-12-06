import { Router, Request, Response, NextFunction } from "express";
import multer from "multer";
import path from "path";
import { authMiddleware } from "../middleware/auth.middleware";
import { roleMiddleware } from "../middleware/role.middleware";
import { ptApplicationController } from "../controllers/pt_application.controller";
import { isLambdaRuntime } from "../utils/runtime.util";
import { requireRealPtDocument } from "../utils/uploaded-file-sniff";

const router = Router();

// Giấy tờ hồ sơ PT (CCCD, ảnh chân dung, chứng chỉ) phải được lưu LÂU DÀI, khác với upload OCR tạm của InBody; luồng multipart
// này chỉ ghi ra đĩa local. /tmp là chỗ ghi duy nhất của Lambda nhưng mất theo từng lần invoke, nên chuyển hướng vào đó sẽ giả vờ
// lưu được trong khi không lưu (cấm: ghi hỏng còn tệ hơn trả "không khả dụng" rõ ràng). Trên Lambda dùng luồng presign S3
// (/me/upload/presign + /confirm). Dùng dạng HÀM của `destination` nên không kích hoạt `mkdirSync` ngay lúc khởi tạo của multer
// (chỉ tuỳ chọn `dest` dạng chuỗi mới làm vậy, xem comment trong profile.routes.ts); vẫn chặn trên Lambda cho nhất quán và để
// không bao giờ thử ghi đĩa trên Lambda (sẽ ra 500/ENOENT trơ trọi thay vì phản hồi 410 có kiểm soát bên dưới).
const upload = isLambdaRuntime()
  ? null
  : multer({
      storage: multer.diskStorage({
        destination: (_req, _file, cb) => {
          cb(null, "uploads/pt-applications/");
        },
        filename: (_req, file, cb) => {
          const uniqueSuffix = Date.now() + "-" + Math.round(Math.random() * 1e9);
          cb(
            null,
            file.fieldname + "-" + uniqueSuffix + path.extname(file.originalname),
          );
        },
      }),
      limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
      fileFilter: (_req, file, cb) => {
        const allowedTypes = /jpeg|jpg|png|pdf/;
        const extname = allowedTypes.test(
          path.extname(file.originalname).toLowerCase(),
        );
        const mimetype = allowedTypes.test(file.mimetype);
        if (extname && mimetype) {
          return cb(null, true);
        }
        cb(new Error("Only .png, .jpg, .jpeg and .pdf formats are allowed"));
      },
    });

// Tải giấy tờ: được bảo vệ bằng chữ ký trên URL (xem ptDocumentUrl.util.ts), không dùng authMiddleware vì URL này được tải bằng
// <img src=...> thường, không gắn được header Authorization. Cố ý không có auth middleware ở đây.
router.get(
  "/documents/s3",
  ptApplicationController.getS3Document as any,
);
router.get(
  "/documents/:filename",
  ptApplicationController.getDocument as any,
);

// Điều khoản dành cho PT (nội dung + việc đồng ý). Mọi user đã đăng nhập đều gọi được: ứng viên đọc/xác nhận trước khi nộp,
// PT đã duyệt xác nhận lại khi phiên bản điều khoản đổi.
router.get("/terms", authMiddleware, ptApplicationController.getTerms as any);
router.post("/terms/accept", authMiddleware, ptApplicationController.acceptTerms as any);

// Route của ứng viên: userId luôn lấy từ token (req.user.id), không đọc từ body.
router.get("/me", authMiddleware, ptApplicationController.getMe as any);
router.post(
  "/me/draft",
  authMiddleware,
  ptApplicationController.saveDraft as any,
);
router.post(
  "/me/submit",
  authMiddleware,
  ptApplicationController.submit as any,
);
// Bọc multer để file quá lớn trả 413 và sai định dạng trả 400, không để lọt thành 500. Trên Lambda trả 410 (không có đĩa bền).
function handleDocumentUpload(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (!upload) {
    res.status(410).json({
      error:
        "PT application document upload is not available on this deployment (local-disk storage only; not yet migrated to S3).",
    });
    return;
  }
  upload.single("document")(req, res, (err: any) => {
    if (err?.code === "LIMIT_FILE_SIZE") {
      res
        .status(413)
        .json({ error: "File too large. Maximum allowed size is 10 MB." });
      return;
    }
    if (err instanceof Error) {
      res.status(400).json({ error: err.message });
      return;
    }
    next();
  });
}

// Thứ tự: đăng nhập -> multer (kiểm đuôi + MIME khai báo, tối đa 10MB) -> requireRealPtDocument (kiểm byte thật của file) -> controller.
router.post(
  "/me/upload",
  authMiddleware,
  handleDocumentUpload,
  requireRealPtDocument,
  ptApplicationController.upload as any,
);
// Luồng S3: presign cấp URL PUT có hạn cho key của chính user, confirm kiểm key đó thuộc về user rồi trả ref s3://.
router.post(
  "/me/upload/presign",
  authMiddleware,
  ptApplicationController.presignUpload as any,
);
router.post(
  "/me/upload/confirm",
  authMiddleware,
  ptApplicationController.confirmUpload as any,
);

// Route của admin: ngoài authMiddleware còn bắt buộc vai trò ADMIN (roleMiddleware).
router.get(
  "/admin",
  authMiddleware,
  roleMiddleware(["ADMIN"]),
  ptApplicationController.listApplications as any,
);
router.get(
  "/admin/:id",
  authMiddleware,
  roleMiddleware(["ADMIN"]),
  ptApplicationController.getById as any,
);
router.post(
  "/admin/:id/review/:action",
  authMiddleware,
  roleMiddleware(["ADMIN"]),
  ptApplicationController.reviewAction as any,
);

export default router;
