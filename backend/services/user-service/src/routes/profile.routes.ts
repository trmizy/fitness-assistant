import { Router, Request, Response, NextFunction } from "express";
import multer from "multer";
import { authMiddleware } from "../middleware/auth.middleware";
import { requirePtForAcceptingClients } from "../middleware/require-pt.middleware";
import { profileController } from "../controllers/profile.controller";
import { ptServicePackageController } from "../controllers/pt_service_package.controller";
import { isLambdaRuntime } from "../utils/runtime.util";
import { requireRealAvatarImage } from "../utils/uploaded-file-sniff";
import agenticFitnessRoutes from "./agentic-fitness.routes";
import { ptRestrictionController } from "../controllers/pt-restriction.controller";
import { publicNoCache } from "../controllers/pt-listing.controller";
import ptListingRoutes from "./pt-listing.routes";

const router = Router();
router.use("/agentic", agenticFitnessRoutes);
// Luồng listing riêng của trainer (bản nháp, gửi duyệt, ảnh thể hình). Khai báo trước các route /me bên dưới.
router.use("/me/listing", ptListingRoutes);

// multer({dest: <string>}) dựng một DiskStorage gọi đồng bộ `fs.mkdirSync(dest, { recursive: true })` NGAY TRONG CONSTRUCTOR của nó
// (xem node_modules/multer/storage/disk.js; chỉ khi `destination` là chuỗi, mà tuỳ chọn viết tắt `dest` luôn tạo ra chuỗi). Vì `photoUpload` từng
// được dựng ở cấp module, mkdir đó chạy ngay lúc file này được require, tức lúc cold start của Lambda, trước khi có request nào, và chết với ENOENT
// trên thư mục deploy chỉ đọc của Lambda (`uploads/` không bao giờ tồn tại ở đó và không tạo được). Nên chặn ngay việc khởi tạo chứ không chỉ chặn lỗi:
// trên Lambda không bao giờ gọi multer({dest}). `/me/photo` khi đó không khả dụng (đường local-disk cũ), có phản hồi có kiểm soát chỉ sang
// luồng presign S3 bên dưới, vốn là đường upload thật của deploy AWS (xem s3-upload.service.ts).
const photoUpload = isLambdaRuntime()
  ? null
  : multer({
      dest: "uploads/profile-photos/",
      limits: { fileSize: 5 * 1024 * 1024 },
      fileFilter: (_req, file, cb) => {
        if (file.mimetype.startsWith("image/")) cb(null, true);
        else cb(new Error("Only image files allowed"));
      },
    });

// Bọc multer.single để lỗi upload trả 413/400 thay vì rơi xuống error handler chung và thành 500.
function handlePhotoUpload(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (!photoUpload) {
    res.status(410).json({
      error:
        "Legacy local-disk photo upload is not available on this deployment. Use POST /profile/me/photo/presign then POST /profile/me/photo/confirm instead.",
    });
    return;
  }
  photoUpload.single("photo")(req, res, (err: any) => {
    if (err?.code === "LIMIT_FILE_SIZE") {
      res
        .status(413)
        .json({ error: "Photo too large. Maximum allowed size is 5 MB." });
      return;
    }
    if (err instanceof Error) {
      res.status(400).json({ error: err.message });
      return;
    }
    next();
  });
}

router.get("/me", authMiddleware, profileController.getProfile as any);
router.put("/me", authMiddleware, profileController.upsertProfile as any);
router.post(
  "/me/photo",
  authMiddleware,
  handlePhotoUpload,
  requireRealAvatarImage,
  profileController.uploadPhoto as any,
);
// Cách upload S3 presigned bổ sung cho Lambda, xem doc comment của profileController.presignPhotoUpload.
router.post(
  "/me/photo/presign",
  authMiddleware,
  profileController.presignPhotoUpload as any,
);
router.post(
  "/me/photo/confirm",
  authMiddleware,
  profileController.confirmPhotoUpload as any,
);
router.patch(
  "/me/become-pt",
  authMiddleware,
  profileController.becomePT as any,
);
router.patch(
  "/me/accepting-clients",
  authMiddleware,
  requirePtForAcceptingClients as any,
  profileController.toggleAcceptingClients as any,
);
router.delete("/me", authMiddleware, profileController.deleteProfile as any);
// Trạng thái hạn chế của CHÍNH PT (chế độ hạn chế vẫn cho đọc). Không có id trên đường dẫn: danh tính là token đã xác minh, nên PT này không bao giờ đọc được hạn chế của PT khác qua route này.
router.get("/me/restriction", authMiddleware, ptRestrictionController.ownStatus as any);

// Danh sách user PT, chat-service dùng để kiểm hội thoại PT-client.
router.get("/pts", authMiddleware, publicNoCache, profileController.listPTs as any);
// Tìm PT theo vị trí / con trỏ epoch qua POST body để GPS người xem không lọt vào log URL (đăng ký trước /pts/:userId).
router.post("/pts/search", authMiddleware, publicNoCache, profileController.searchPTs as any);
// Khai báo sau /pts và /pts/search để đường dẫn cố định không bị route có tham số này che.
router.get(
  "/pts/:userId",
  authMiddleware,
  publicNoCache,
  profileController.getPTDetail as any,
);
router.patch(
  "/admin/users/:userId/pt-status",
  authMiddleware,
  profileController.adminSetPTStatus as any,
);

// Các gói dịch vụ đang bán của PT mà client thấy được (active, chưa lưu trữ, isPT=true)
router.get(
  "/pts/:ptUserId/service-packages",
  authMiddleware,
  publicNoCache,
  ptServicePackageController.getPackagesForPT as any,
);

// Trainer quản lý gói của chính mình.
//
// Controller và service cho cả bốn route này đã có từ trước; chỉ thiếu khai báo route nên tất cả trả 404 và trainer không có cách nào tạo hay sửa gói.
// Route đọc cho client ở trên là đường duy nhất được nối, nên khoảng hở đó không thấy được từ phía người mua.
//
// Quyền sở hữu được ép trong service bằng cách giới hạn mọi truy vấn theo ptUserId của người gọi: id không bao giờ lấy từ URL ở đây,
// nên trainer này không với tới gói của trainer khác.
router.get(
  "/me/service-packages",
  authMiddleware,
  ptServicePackageController.getMyPackages as any,
);
router.post(
  "/me/service-packages",
  authMiddleware,
  ptServicePackageController.createPackage as any,
);
router.patch(
  "/me/service-packages/:id",
  authMiddleware,
  ptServicePackageController.updatePackage as any,
);
// Xoá mềm: chỉ lưu trữ, không xoá hẳn, vì các hợp đồng đã ký vẫn tham chiếu dòng này.
router.delete(
  "/me/service-packages/:id",
  authMiddleware,
  ptServicePackageController.archivePackage as any,
);


// Admin: tóm tắt số hợp đồng, API Gateway dùng để làm giàu danh sách user
router.get(
  "/admin/contracts/summary",
  authMiddleware,
  profileController.adminContractsSummary as any,
);
router.get(
  "/admin/stats",
  authMiddleware,
  profileController.adminGetStats as any,
);

export default router;
