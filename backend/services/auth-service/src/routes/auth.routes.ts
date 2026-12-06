import { internalEmailStatusController } from "../controllers/internal-email-status.controller";
import { internalUserSearchController } from "../controllers/internal-user-search.controller";
import { Router } from "express";
import { authController } from "../controllers/auth.controller";
import { loginRateLimit } from "../middleware/loginRateLimit.middleware";
import { createEmailActionRateLimit } from "../middleware/emailActionRateLimit.middleware";
import partnerApplicationRoutes from "./partner-application.routes";

const router = Router();

// Đối tác Gym tự đăng ký: email → link → mật khẩu (công khai). Xem GYM_PARTNER_SELF_ONBOARDING_SPEC.md.
router.use("/partner-applications", partnerApplicationRoutes);

router.post("/register", authController.register);
router.post("/register/verify", authController.verifyRegistration);
// Gửi lại mã cho đăng ký đang chờ xác minh (có giới hạn tần suất theo email/IP)
router.post(
  "/register/resend",
  createEmailActionRateLimit("register-resend"),
  authController.resendRegistration,
);
// Hạn chế đăng nhập sai liên tiếp từ cùng một cặp (IP, email)
router.post("/login", loginRateLimit, authController.login);
router.post("/refresh", authController.refresh);
router.post("/logout", authController.logout);
router.post("/verify", authController.verify);
router.patch("/me", authController.updateMe);
router.patch("/me/password", authController.changePassword);
router.get("/users", authController.listUsers);
// Số liệu dashboard admin tính ngay trong database (dashboard không còn đọc toàn bộ tài khoản)
router.post("/users/dashboard-summary", authController.dashboardSummary);
router.patch("/users/:userId/role", authController.updateUserRole);
// Admin khoá / mở khoá tài khoản user
router.patch("/users/:userId/disable", authController.setUserActive);
router.patch("/users/:userId/enable", authController.setUserActive);
// "Quản lý gym & owner": admin sửa tên hiển thị của user khác
router.patch("/users/:userId/name", authController.updateUserName);
// Phase 2 (quản trị đối tác) — người nhận link tự đặt mật khẩu mới, không cần đăng nhập.
router.post("/password-reset", authController.resetPassword);
// Người dùng tự yêu cầu link đặt lại cho email của mình; link dẫn tới đúng trang + endpoint ở dòng trên.
// Có giới hạn tần suất riêng, và luôn trả cùng một câu trả lời dù email có tài khoản hay không.
router.post(
  "/password-reset/request",
  createEmailActionRateLimit("password-reset-request"),
  authController.requestPasswordReset,
);
// B10: gym-service hỏi email đã có tài khoản chưa (và vai trò) trước khi mời. Đặt TRƯỚC route :op bên dưới.
router.post("/internal/partner-auth/email-status", internalEmailStatusController.emailStatus);
// Kênh nội bộ cho gym-service: password-reset | revoke-sessions | set-active | create-invited-account (cần x-service-secret).
router.post("/internal/partner-auth/:op", authController.partnerAuthInternal);
router.post("/internal/users/batch", authController.batchGetUsersInternal);
// gym-service owner member search: lọc một danh sách id đã có theo tên hiển thị (chỉ trả id trùng khớp).
router.post("/internal/users/search-by-name", internalUserSearchController.searchByName);
router.get("/internal/admins", authController.listActiveAdminsInternal);
// Id các tài khoản test/seed/eval (domain email test dành riêng); các service khác dùng để loại chúng khỏi thống kê admin.
router.get("/internal/test-account-ids", authController.testAccountIdsInternal);
router.get("/internal/users/:userId", authController.getUserInternal);
router.post("/internal/send-email", authController.sendEmailInternal);
router.patch(
  "/internal/users/:userId/role",
  authController.updateUserRoleInternal,
);

export default router;
