import { Request, Response } from "express";
import { z } from "zod";
import { logger } from "@gym-coach/shared";
import { authService } from "../services/auth.service";
import { authRepository } from "../repositories/auth.repository";
import { adminAccountGuard } from "../services/admin-account-guard";
import { resolveSessionPlatform } from "../services/session-platform";
import { sendPlainEmail } from "../services/email.service";
import { resolveFrontendUrl } from "../config/frontend-url";
import {
  registerStartSchema,
  registerVerifySchema,
  registerResendSchema,
  passwordResetRequestSchema,
  loginSchema,
  refreshSchema,
  updateMeSchema,
  changePasswordSchema,
  updateUserRoleSchema,
  PASSWORD_POLICY_MESSAGE_VI,
  describeValidationError,
} from "../models/auth.models";
import { isUserListQueryError, parseUserListQuery } from "../services/admin-user-list-query";
import { isDashboardSummaryQueryError, parseDashboardSummaryBody } from "../services/admin-dashboard-summary-query";

// Controller HTTP của auth-service: kiểm tra input bằng zod, xác thực/phân quyền, rồi gọi authService.
// Lỗi nghiệp vụ do service ném ra dạng { status, message, code } được trả lại nguyên mã status đó.
// Secret dùng chung giữa các service; các route /internal/* so header x-service-secret với giá trị này.
const INTERNAL_SERVICE_SECRET =
  process.env.INTERNAL_SERVICE_SECRET ||
  "dev_internal_service_secret_change_in_production";

// Cùng kiểu fail-fast như internalAuthMiddleware của fitness-service: ở production mà secret thiếu/mặc định/
// ngắn thì ai đọc được file này (nằm trong source) cũng giả được lời gọi nội bộ vào các endpoint bên dưới.
// Từ chối khởi động còn hơn lặng lẽ chấp nhận giá trị mặc định ai cũng biết.
if (process.env.NODE_ENV === "production") {
  const raw = process.env.INTERNAL_SERVICE_SECRET;
  if (!raw || raw === "dev_internal_service_secret_change_in_production" || raw.length < 32) {
    throw new Error(
      "[auth-service] INTERNAL_SERVICE_SECRET must be set in production, must not be the default value, and must be at least 32 characters long.",
    );
  }
}

// Id user là UUID do hệ thống sinh. Giá trị khác không thể tồn tại nên route admin trả 400 cho id sai dạng
// thay vì đưa xuống database. Cố ý không phân biệt phiên bản UUID.
const USER_ID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isWellFormedUserId(value: unknown): boolean {
  return typeof value === "string" && USER_ID_SHAPE.test(value);
}

// Lấy token từ header "Authorization: Bearer <token>" (chỉ cắt theo khoảng trắng, không kiểm tra chữ "Bearer")
function getBearerToken(req: Request): string | null {
  const token = req.headers.authorization?.split(" ")[1];
  return token || null;
}

// IP và user-agent ghi kèm audit log
function auditMeta(req: Request) {
  return {
    ipAddress: req.ip || req.socket.remoteAddress || null,
    userAgent: req.get("user-agent") || null,
  };
}

export const authController = {
  /**
   * POST /auth/users/dashboard-summary: chỉ admin (kiểm tra người gọi giống listUsers). Số liệu, đăng ký theo tháng và tài khoản mới nhất
   * cho dashboard admin, tính ngay trong database. Thay cho việc dashboard đọc toàn bộ tài khoản (response của Lambda bị giới hạn ~6 MB).
   */
  async dashboardSummary(req: Request, res: Response): Promise<void> {
    try {
      const token = getBearerToken(req);
      if (!token) {
        res.status(401).json({ error: "No token provided" });
        return;
      }
      const actor = await authService.verifyToken(token);
      if (actor.role !== "ADMIN") {
        res.status(403).json({ error: "Forbidden: admin role required" });
        return;
      }
      const parsed = parseDashboardSummaryBody(req.body);
      if (isDashboardSummaryQueryError(parsed)) {
        res.status(parsed.status).json({ error: parsed.message, code: parsed.code });
        return;
      }
      res.json({ summary: await authRepository.dashboardSummary(parsed) });
    } catch (error: any) {
      if (error.status) {
        res.status(error.status).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
        return;
      }
      logger.error(error, "Dashboard summary error");
      res.status(500).json({ error: "Internal server error" });
    }
  },

  // Danh sách user cho admin. Danh tính admin lấy từ token (verifyToken), không từ request.
  async listUsers(req: Request, res: Response): Promise<void> {
    try {
      const token = getBearerToken(req);
      if (!token) {
        res.status(401).json({ error: "No token provided" });
        return;
      }

      const actor = await authService.verifyToken(token);
      if (actor.role !== "ADMIN") {
        res.status(403).json({ error: "Forbidden: admin role required" });
        return;
      }

      // Bộ lọc không nhận ra thì báo lỗi, không bỏ qua lặng lẽ (trước đây bỏ qua nên trả về mọi tài khoản).
      // ADMIN cố ý không liệt kê được ở đây: endpoint này luôn loại admin ra.
      // status / search / id / page / limit được kiểm tra cùng cách; không có tham số nào thì trả danh sách đầy đủ
      // như cũ, có page/limit thì trả một trang kèm `total`.
      const parsed = parseUserListQuery(req.query as Record<string, unknown>);
      if (isUserListQueryError(parsed)) {
        res.status(parsed.status).json({ error: parsed.message, code: parsed.code });
        return;
      }
      const { role, isActive, searchKey, id, ids, paging } = parsed;
      if (isActive === undefined && !searchKey && !id && !ids && !paging) {
        const users = await authService.listUsers(role as any);
        res.json({ users });
        return;
      }
      const { users, total } = await authService.listUsersPage({
        role: role as any,
        isActive,
        searchKey,
        id,
        ids,
        ...(paging ? { page: paging.page, limit: paging.limit } : {}),
      });
      res.json({
        users,
        total,
        ...(paging ? { page: paging.page, limit: paging.limit, totalPages: Math.max(1, Math.ceil(total / paging.limit)) } : {}),
      });
    } catch (error: any) {
      if (error.status) {
        res.status(error.status).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
        return;
      }
      logger.error(error, "List users error");
      res.status(500).json({ error: "Internal server error" });
    }
  },

  // Bước 1 đăng ký: lưu bản ghi chờ và gửi OTP; trả 202 vì tài khoản chưa được tạo
  async register(req: Request, res: Response): Promise<void> {
    try {
      const body = registerStartSchema.parse(req.body);
      const result = await authService.register(body);
      res.status(202).json(result);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ ...describeValidationError(error), details: error.errors });
        return;
      }
      if (error.status) {
        res.status(error.status).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
        return;
      }
      logger.error(error, "Register error");
      res.status(500).json({ error: "Internal server error" });
    }
  },

  // Bước 2 đăng ký: nhập đúng OTP thì tạo tài khoản và đăng nhập luôn (nền tảng lấy từ header x-gymini-client)
  async verifyRegistration(req: Request, res: Response): Promise<void> {
    try {
      const body = registerVerifySchema.parse(req.body);
      const result = await authService.verifyRegistration(body, resolveSessionPlatform(req.headers["x-gymini-client"]));
      await authRepository.createAuditLog({
        userId: result.user.id,
        action: "REGISTER",
        ...auditMeta(req),
      });
      res.status(201).json(result);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ ...describeValidationError(error), details: error.errors });
        return;
      }
      if (error.status) {
        res.status(error.status).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
        return;
      }
      logger.error(error, "Verify registration error");
      res.status(500).json({ error: "Internal server error" });
    }
  },

  /** Gửi lại OTP đăng ký, xem authService.resendRegistrationOtp. */
  async resendRegistration(req: Request, res: Response): Promise<void> {
    try {
      const body = registerResendSchema.parse(req.body);
      const result = await authService.resendRegistrationOtp(body.email);
      res.json(result);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ ...describeValidationError(error), details: error.errors });
        return;
      }
      if (error.status) {
        res.status(error.status).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
        return;
      }
      logger.error(error, "Resend registration OTP error");
      res.status(500).json({ error: "Internal server error" });
    }
  },

  /**
   * Quên mật khẩu, xem authService.requestPasswordReset.
   *
   * Host của link: `x-trusted-web-origin` nếu có, không thì FRONTEND_URL; không bao giờ dùng x-public-base-url
   * của gateway. Host của header đó lấy từ X-Forwarded-Host mà người gọi tự đặt được, và endpoint này không cần
   * đăng nhập: tin nó thì ai cũng xin được email đặt lại cho người khác với host giả, nạn nhân nhận email thật
   * nhưng link đưa token cho domain của kẻ tấn công (password-reset poisoning). Gateway chỉ đặt
   * x-trusted-web-origin từ Origin của trình duyệt qua được chính sách tin cậy CORS (và xoá bản client tự gửi),
   * nên request web theo được IP LAN hoặc tunnel hiện tại mà không có rủi ro đó. App mobile không gửi Origin
   * nên dùng FRONTEND_URL.
   */
  async requestPasswordReset(req: Request, res: Response): Promise<void> {
    try {
      const body = passwordResetRequestSchema.parse(req.body);
      // Chỉ tin header này khi request chứng minh được là đi qua gateway (có đúng x-gateway-secret): cổng của
      // service này cũng được mở ra, người gọi vào thẳng sẽ tự đặt được header.
      const gatewaySecret = req.headers["x-gateway-secret"];
      const fromGateway =
        (Array.isArray(gatewaySecret) ? gatewaySecret[0] : gatewaySecret) === INTERNAL_SERVICE_SECRET;
      const trustedHeader = fromGateway ? req.headers["x-trusted-web-origin"] : undefined;
      const trustedOrigin = Array.isArray(trustedHeader) ? trustedHeader[0] : trustedHeader;
      const linkBaseUrl = trustedOrigin || resolveFrontendUrl();
      const result = await authService.requestPasswordReset(body.email, linkBaseUrl);
      res.json(result);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res
          .status(400)
          .json({ error: "Validation failed", details: error.errors });
        return;
      }
      if (error.status) {
        res.status(error.status).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
        return;
      }
      logger.error(error, "Request password reset error");
      res.status(500).json({ error: "Internal server error" });
    }
  },

  // Đăng nhập; thành công thì ghi audit log LOGIN. Nền tảng (web/mobile) lấy từ header x-gymini-client.
  async login(req: Request, res: Response): Promise<void> {
    try {
      const body = loginSchema.parse(req.body);
      const result = await authService.login(body.email, body.password, resolveSessionPlatform(req.headers["x-gymini-client"]));
      await authRepository.createAuditLog({
        userId: result.user.id,
        action: "LOGIN",
        ...auditMeta(req),
      });
      res.json(result);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res
          .status(400)
          .json({ error: "Validation failed", details: error.errors });
        return;
      }
      if (error.status) {
        res.status(error.status).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
        return;
      }
      logger.error(error, "Login error");
      res.status(500).json({ error: "Internal server error" });
    }
  },

  // Đổi refresh token lấy cặp token mới, ghi audit log REFRESH_TOKEN
  async refresh(req: Request, res: Response): Promise<void> {
    try {
      const body = refreshSchema.parse(req.body);
      const result = await authService.refresh(body.refreshToken, resolveSessionPlatform(req.headers["x-gymini-client"]));
      await authRepository.createAuditLog({
        userId: result.userId,
        action: "REFRESH_TOKEN",
        ...auditMeta(req),
      });
      res.json({
        accessToken: result.accessToken,
        refreshToken: result.refreshToken,
      });
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res
          .status(400)
          .json({ error: "Validation failed", details: error.errors });
        return;
      }
      if (error.status) {
        res.status(error.status).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
        return;
      }
      logger.error(error, "Refresh token error");
      res.status(500).json({ error: "Internal server error" });
    }
  },

  async logout(req: Request, res: Response): Promise<void> {
    try {
      const body = refreshSchema.parse(req.body);
      const userId = await authService.logout(body.refreshToken);
      if (userId) {
        await authRepository.createAuditLog({
          userId,
          action: "LOGOUT",
          ...auditMeta(req),
        });
      }
      res.json({ message: "Logged out successfully" });
    } catch (error: any) {
      // Thiếu/sai body là lỗi phía client (400), không phải 500.
      if (error instanceof z.ZodError) {
        res.status(400).json({ error: "Thiếu refresh token", code: "REFRESH_TOKEN_REQUIRED" });
        return;
      }
      logger.error(error, "Logout error");
      res.status(500).json({ error: "Internal server error" });
    }
  },

  // POST /auth/verify: gateway và các service gọi để xác thực access token; trả về user hiện tại
  async verify(req: Request, res: Response): Promise<void> {
    try {
      const token = req.headers.authorization?.split(" ")[1];
      if (!token) {
        res.status(401).json({ error: "No token provided" });
        return;
      }
      const user = await authService.verifyToken(token);
      res.json({ user });
    } catch (error: any) {
      if (error.status) {
        res.status(error.status).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
        return;
      }
      logger.error(error, "Verify token error");
      res.status(500).json({ error: "Internal server error" });
    }
  },

  async updateMe(req: Request, res: Response): Promise<void> {
    try {
      const token = getBearerToken(req);
      if (!token) {
        res.status(401).json({ error: "No token provided" });
        return;
      }

      const body = updateMeSchema.parse(req.body);
      const result = await authService.updateMe(token, body);
      res.json(result);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res
          .status(400)
          .json({ error: "Validation failed", details: error.errors });
        return;
      }
      if (error.status) {
        res.status(error.status).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
        return;
      }
      logger.error(error, "Update me error");
      res.status(500).json({ error: "Internal server error" });
    }
  },

  async changePassword(req: Request, res: Response): Promise<void> {
    try {
      const token = getBearerToken(req);
      if (!token) {
        res.status(401).json({ error: "No token provided" });
        return;
      }

      const body = changePasswordSchema.parse(req.body);
      const result = await authService.changePassword(token, body);
      await authRepository.createAuditLog({
        userId: result.user.id,
        action: "PASSWORD_CHANGE",
        ...auditMeta(req),
      });
      res.json(result);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        // Mật khẩu mới yếu thì trả cùng câu chính sách tiếng Việt như khi đặt lại/nhận thư mời.
        const weakNew = error.errors.some((e) => e.path[0] === "newPassword");
        res.status(400).json({
          error: weakNew ? PASSWORD_POLICY_MESSAGE_VI : "Validation failed",
          ...(weakNew ? { code: "WEAK_PASSWORD" } : {}),
          details: error.errors,
        });
        return;
      }
      if (error.status) {
        res.status(error.status).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
        return;
      }
      logger.error(error, "Change password error");
      res.status(500).json({ error: "Internal server error" });
    }
  },

  async updateUserRole(req: Request, res: Response): Promise<void> {
    try {
      const token = getBearerToken(req);
      if (!token) {
        res.status(401).json({ error: "No token provided" });
        return;
      }

      const actor = await authService.verifyToken(token);
      if (actor.role !== "ADMIN") {
        res.status(403).json({ error: "Forbidden: admin role required" });
        return;
      }

      if (!isWellFormedUserId(req.params.userId)) {
        res.status(400).json({ error: "userId không hợp lệ", code: "INVALID_USER_ID" });
        return;
      }

      // Admin không được tự đổi role của chính mình (danh tính lấy từ token đã xác thực, không từ body).
      if (req.params.userId === actor.id) {
        res.status(403).json({
          error: "Admins cannot change their own role",
          code: "CANNOT_CHANGE_OWN_ROLE",
        });
        return;
      }

      // Không cho gán role ADMIN qua API
      const body = updateUserRoleSchema.parse(req.body);
      if (body.role === "ADMIN") {
        res
          .status(403)
          .json({ error: "Forbidden: assigning ADMIN role is not allowed" });
        return;
      }
      const result = await authService.updateUserRole(req.params.userId, body);
      res.json(result);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res
          .status(400)
          .json({ error: "Validation failed", details: error.errors });
        return;
      }
      if (error.status) {
        res.status(error.status).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
        return;
      }
      logger.error(error, "Update user role error");
      res.status(500).json({ error: "Internal server error" });
    }
  },

  /**
   * GET /auth/internal/test-account-ids: id các tài khoản dùng domain email test dành riêng, không gửi được thư
   * (isTestAccountEmail trong @gym-coach/shared). payment/gym/ai-service dùng để loại dữ liệu test khỏi thống kê admin
   * ở phía server; chỉ auth biết email. Cùng cổng x-service-secret như các route /internal khác.
   */
  async testAccountIdsInternal(req: Request, res: Response): Promise<void> {
    try {
      const serviceSecret = req.headers["x-service-secret"];
      const secret = Array.isArray(serviceSecret) ? serviceSecret[0] : serviceSecret;
      if (!INTERNAL_SERVICE_SECRET) { res.status(503).json({ error: "Internal endpoint disabled" }); return; }
      if (!secret || secret !== INTERNAL_SERVICE_SECRET) { res.status(401).json({ error: "Invalid service secret" }); return; }
      const ids = await authService.listTestAccountIds();
      res.json({ ids, count: ids.length });
    } catch (error: any) {
      logger.error(error, "Test account ids internal error");
      res.status(500).json({ error: "Internal server error" });
    }
  },

  // Nội bộ (x-service-secret): lấy nhiều user theo danh sách id
  async batchGetUsersInternal(req: Request, res: Response): Promise<void> {
    try {
      const serviceSecret = req.headers["x-service-secret"];
      const secret = Array.isArray(serviceSecret)
        ? serviceSecret[0]
        : serviceSecret;
      if (!INTERNAL_SERVICE_SECRET) {
        res.status(503).json({ error: "Internal endpoint disabled" });
        return;
      }
      if (!secret || secret !== INTERNAL_SERVICE_SECRET) {
        res.status(401).json({ error: "Invalid service secret" });
        return;
      }
      const { userIds } = req.body;
      if (!Array.isArray(userIds) || userIds.length === 0) {
        res.status(400).json({ error: "userIds must be a non-empty array" });
        return;
      }
      const users = await authRepository.findUsersByIds(userIds as string[]);
      res.json({ users });
    } catch (error: any) {
      logger.error(error, "Batch get users internal error");
      res.status(500).json({ error: "Internal server error" });
    }
  },

  /**
   * Gửi email chung cho các service khác, dùng khi một luồng cần báo cho user mà không có SMTP riêng
   * (vd xác nhận thanh toán hợp đồng). Cùng cổng x-service-secret như các route /internal/* khác.
   */
  async sendEmailInternal(req: Request, res: Response): Promise<void> {
    try {
      const serviceSecret = req.headers["x-service-secret"];
      const secret = Array.isArray(serviceSecret)
        ? serviceSecret[0]
        : serviceSecret;
      if (!INTERNAL_SERVICE_SECRET) {
        res.status(503).json({ error: "Internal endpoint disabled" });
        return;
      }
      if (!secret || secret !== INTERNAL_SERVICE_SECRET) {
        res.status(401).json({ error: "Invalid service secret" });
        return;
      }

      const { to, subject, text, html } = req.body ?? {};
      if (!to || !subject || !text) {
        res.status(400).json({ error: "to, subject, and text are required" });
        return;
      }

      const result = await sendPlainEmail({ to, subject, text, html });
      res.json(result);
    } catch (error: any) {
      logger.error(error, "Send email internal error");
      res.status(500).json({ error: "Internal server error" });
    }
  },

  /** Chỉ đọc, cần service-secret: các tài khoản ADMIN đang hoạt động (chỉ id + tên) cho ô chọn người xử lý tranh chấp. */
  async listActiveAdminsInternal(req: Request, res: Response): Promise<void> {
    try {
      const serviceSecret = req.headers["x-service-secret"];
      const secret = Array.isArray(serviceSecret) ? serviceSecret[0] : serviceSecret;
      if (!INTERNAL_SERVICE_SECRET) {
        res.status(503).json({ error: "Internal endpoint disabled" });
        return;
      }
      if (!secret || secret !== INTERNAL_SERVICE_SECRET) {
        res.status(401).json({ error: "Invalid service secret" });
        return;
      }
      const admins = await authRepository.listActiveAdminsMinimal();
      res.json({ admins });
    } catch (error: any) {
      logger.error(error, "Internal list admins error");
      res.status(500).json({ error: "Internal server error" });
    }
  },

  async getUserInternal(req: Request, res: Response): Promise<void> {
    try {
      const serviceSecret = req.headers["x-service-secret"];
      const secret = Array.isArray(serviceSecret)
        ? serviceSecret[0]
        : serviceSecret;

      // Phòng thủ nhiều lớp: server.ts đã không khởi động nếu thiếu INTERNAL_SERVICE_SECRET,
      // vẫn kiểm lại ở đây để đường code mới sau này không vô tình vượt qua.
      if (!INTERNAL_SERVICE_SECRET) {
        res.status(503).json({ error: "Internal endpoint disabled" });
        return;
      }
      if (!secret || secret !== INTERNAL_SERVICE_SECRET) {
        res.status(401).json({ error: "Invalid service secret" });
        return;
      }

      const user = await authRepository.findUserById(req.params.userId);
      if (!user) {
        res.status(404).json({ error: "User not found" });
        return;
      }
      // Chỉ trả các trường tối thiểu, không bao giờ lộ mật khẩu/refresh token.
      res.json({
        user: {
          id: user.id,
          email: user.email,
          firstName: user.firstName ?? null,
          lastName: user.lastName ?? null,
          role: user.role,
          isActive: (user as any).isActive ?? true,
        },
      });
    } catch (error: any) {
      logger.error(error, "Internal get user error");
      res.status(500).json({ error: "Internal server error" });
    }
  },

  // Admin khoá/mở khoá user. Route được bảo vệ bằng token admin (không dùng service-secret):
  // role được kiểm qua JWT bằng cách gọi authService.verifyToken.
  async setUserActive(req: Request, res: Response): Promise<void> {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader?.startsWith("Bearer ")) {
        res.status(401).json({ error: "No token provided" });
        return;
      }
      const token = authHeader.substring(7);
      const verified = await authService.verifyToken(token);
      if (!verified || verified.role !== "ADMIN") {
        res.status(403).json({ error: "Admin role required" });
        return;
      }
      if (!isWellFormedUserId(req.params.userId)) {
        res.status(400).json({ error: "userId không hợp lệ", code: "INVALID_USER_ID" });
        return;
      }
      const desired = req.body?.isActive;
      const isActive =
        desired !== undefined
          ? !!desired
          : req.path.endsWith("/disable")
            ? false
            : true;
      if (!isActive) {
        // Admin không được tự khoá chính mình (trước đây web chỉ ẩn nút), và hệ thống không được
        // để không còn admin nào đang hoạt động, vì lúc đó chỉ còn cách sửa trực tiếp DB để mở lại.
        if (req.params.userId === verified.id) {
          res.status(403).json({
            error: "Admins cannot disable their own account",
            code: "CANNOT_DISABLE_SELF",
          });
          return;
        }
        const target = await authRepository.findUserById(req.params.userId);
        if (
          target &&
          (target as any).role === "ADMIN" &&
          (target as any).isActive !== false &&
          (await adminAccountGuard.countActiveAdmins()) <= 1
        ) {
          res.status(409).json({
            error: "Cannot disable the last active admin",
            code: "LAST_ADMIN",
          });
          return;
        }
      }
      // Lý do là tuỳ chọn (màn admin chưa gửi); giá trị không phải chuỗi khác rỗng bị bỏ,
      // và bị cắt tối đa 500 ký tự để không làm phình dòng audit.
      const rawReason = req.body?.reason;
      const reason =
        typeof rawReason === "string" && rawReason.trim() ? rawReason.trim().slice(0, 500) : undefined;
      const updated = await authService.setUserActive(
        req.params.userId,
        isActive,
        verified.id,
        reason,
      );
      res.json({ user: updated });
    } catch (error: any) {
      if (error.status) {
        res.status(error.status).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
        return;
      }
      logger.error(error, "setUserActive error");
      res.status(500).json({ error: "Internal server error" });
    }
  },

  // Admin sửa tên hiển thị của user khác (màn "Quản lý gym & owner"; hiện frontend chỉ mở cho tài khoản
  // GYM_OWNER, nhưng ở đây không giới hạn role vì tên hiển thị không gắn với role nào). Cùng cách kiểm tra
  // Bearer + ADMIN thủ công như setUserActive; cố ý không nhận email, lý do xem comment của
  // authService.updateUserNameAsAdmin.
  async updateUserName(req: Request, res: Response): Promise<void> {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader?.startsWith("Bearer ")) {
        res.status(401).json({ error: "No token provided" });
        return;
      }
      const token = authHeader.substring(7);
      const verified = await authService.verifyToken(token);
      if (!verified || verified.role !== "ADMIN") {
        res.status(403).json({ error: "Admin role required" });
        return;
      }
      if (!isWellFormedUserId(req.params.userId)) {
        res.status(400).json({ error: "userId không hợp lệ", code: "INVALID_USER_ID" });
        return;
      }
      const body = updateMeSchema.parse(req.body);
      const result = await authService.updateUserNameAsAdmin(req.params.userId, body);
      res.json(result);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ error: "Validation failed", details: error.errors });
        return;
      }
      if (error.status) {
        res.status(error.status).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
        return;
      }
      logger.error(error, "updateUserName error");
      res.status(500).json({ error: "Internal server error" });
    }
  },

  // ── Phase 2 (đối tác) — kênh nội bộ, chỉ gym-service gọi bằng x-service-secret ─────
  //
  // Gộp ba việc auth-service phải làm hộ luồng quản trị đối tác: phát hành link đặt lại
  // mật khẩu, buộc đăng xuất, và lập tài khoản đăng nhập khi ai đó nhận thư mời. Đặt sau
  // hàng rào service-secret chứ không phải token quản trị viên, vì phía gọi là một dịch
  // vụ khác chứ không phải trình duyệt của người dùng.
  // Các op: password-reset, revoke-sessions, set-active, create-invited-account (lấy từ :op trên URL).
  async partnerAuthInternal(req: Request, res: Response): Promise<void> {
    try {
      const serviceSecret = req.headers["x-service-secret"];
      const secret = Array.isArray(serviceSecret) ? serviceSecret[0] : serviceSecret;
      if (!secret || secret !== INTERNAL_SERVICE_SECRET) {
        res.status(401).json({ error: "Invalid service secret" });
        return;
      }

      const op = req.params.op;
      if (op === "password-reset") {
        const { userId, requestedBy } = req.body ?? {};
        if (!userId) {
          res.status(400).json({ error: "userId là bắt buộc" });
          return;
        }
        const result = await authService.issuePasswordResetToken(userId, requestedBy);
        res.json(result);
        return;
      }

      if (op === "revoke-sessions") {
        const { userId } = req.body ?? {};
        if (!userId) {
          res.status(400).json({ error: "userId là bắt buộc" });
          return;
        }
        const result = await authService.revokeAllSessions(userId);
        res.json(result);
        return;
      }

      // Khoá/mở khoá do gym-service chuyển sang; thiếu actorUserId thì ghi người thực hiện là "SYSTEM"
      if (op === "set-active") {
        const { userId, isActive, actorUserId, reason } = req.body ?? {};
        if (!userId || typeof isActive !== "boolean") {
          res.status(400).json({ error: "userId và isActive (boolean) là bắt buộc" });
          return;
        }
        const updated = await authService.setUserActive(userId, isActive, actorUserId || "SYSTEM", reason);
        res.json({ user: updated });
        return;
      }

      if (op === "create-invited-account") {
        const { email, password, firstName, lastName } = req.body ?? {};
        if (!email || !password || !firstName) {
          res.status(400).json({ error: "email, password và firstName là bắt buộc" });
          return;
        }
        const user = await authService.createInvitedAccount({ email, password, firstName, lastName });
        res.status(201).json({ user });
        return;
      }

      // gym-service: người nộp hồ sơ đối tác khai tên người đại diện -> đặt tên hiển thị cho tài khoản nếu nó chưa có tên.
      if (op === "set-display-name-if-empty") {
        const { userId, fullName } = req.body ?? {};
        if (!userId || typeof fullName !== "string" || !fullName.trim()) {
          res.status(400).json({ error: "userId và fullName là bắt buộc" });
          return;
        }
        res.json(await authService.setDisplayNameIfEmpty(userId, fullName));
        return;
      }

      res.status(404).json({ error: "Thao tác không tồn tại" });
    } catch (error: any) {
      if (error.status) {
        res.status(error.status).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
        return;
      }
      logger.error(error, "partnerAuthInternal error");
      res.status(500).json({ error: "Internal server error" });
    }
  },

  /**
   * Công khai (không cần token): người nhận link đặt lại mật khẩu tự đặt mật khẩu mới.
   * Bằng chứng danh tính chính là token trong link — xem authService.resetPasswordWithToken.
   */
  async resetPassword(req: Request, res: Response): Promise<void> {
    try {
      const { token, newPassword } = req.body ?? {};
      const result = await authService.resetPasswordWithToken(token, newPassword);
      await authRepository.createAuditLog({
        userId: result.user.id,
        action: "PASSWORD_RESET",
        ...auditMeta(req),
      });
      res.json(result);
    } catch (error: any) {
      if (error.status) {
        res.status(error.status).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
        return;
      }
      logger.error(error, "resetPassword error");
      res.status(500).json({ error: "Internal server error" });
    }
  },

  // Nội bộ (x-service-secret): service khác đổi role của user, cũng không được gán ADMIN
  async updateUserRoleInternal(req: Request, res: Response): Promise<void> {
    try {
      const serviceSecret = req.headers["x-service-secret"];
      const secret = Array.isArray(serviceSecret)
        ? serviceSecret[0]
        : serviceSecret;

      if (!secret || secret !== INTERNAL_SERVICE_SECRET) {
        res.status(403).json({ error: "Forbidden: invalid service secret" });
        return;
      }

      const body = updateUserRoleSchema.parse(req.body);
      if (body.role === "ADMIN") {
        res
          .status(403)
          .json({ error: "Forbidden: assigning ADMIN role is not allowed" });
        return;
      }
      const result = await authService.updateUserRole(req.params.userId, body);
      res.json(result);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res
          .status(400)
          .json({ error: "Validation failed", details: error.errors });
        return;
      }
      if (error.status) {
        res.status(error.status).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
        return;
      }
      logger.error(error, "Internal update user role error");
      res.status(500).json({ error: "Internal server error" });
    }
  },
};
