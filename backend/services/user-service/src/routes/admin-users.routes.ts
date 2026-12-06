import { Router, Response } from "express";
import { logger } from "@gym-coach/shared";
import { authMiddleware, AuthRequest } from "../middleware/auth.middleware";
import { roleMiddleware } from "../middleware/role.middleware";
import { authServiceClient } from "../clients/auth-service.client";
import { contractRepository } from "../repositories/contract.repository";
import { gymClient } from "../clients/gym.client";
import { listAdminUsers } from "../services/admin-users-list.service";

/**
 * Quản lý user cho admin trên AWS. UI admin web gọi GET /admin/users và PATCH /admin/users/:id/{role,enable,disable}; ở local đó là các route tổng hợp
 * trong backend/gateway, mà gateway không tồn tại trên AWS (API Gateway chuyển /admin/* thẳng vào Lambda này) nên trang từng trả 404
 * ("Failed to load users"). Cùng dạng response với gateway (backend/gateway/src/routes/proxy.routes.ts), dữ liệu lấy từ auth-service (user) và
 * repository hợp đồng cục bộ (số đếm). Mọi thao tác ghi được chuyển tiếp kèm chính header Authorization của admin, nên auth-service vẫn tự
 * ép luật của nó (CANNOT_DISABLE_SELF, LAST_ADMIN, ...).
 */
const router = Router();
const adminOnly = [authMiddleware, roleMiddleware(["ADMIN"])];

/**
 * Bản chuyển từ gateway: kết quả LUÔN là một trang; việc lọc (role, status, search, partnerRole, id, ids) và cắt trang xảy ra trong DB của auth-service,
 * chỉ trang đó mới được bổ sung thông tin. Xem services/admin-users-list.service.ts. Header Authorization của chính người gọi được gửi sang
 * auth-service và gym-service, hai nơi này tự kiểm lại vai trò admin.
 */
router.get("/users", ...adminOnly, async (req: AuthRequest, res: Response) => {
  try {
    const authHeader = req.headers.authorization as string;
    const answer = await listAdminUsers(req.query as Record<string, unknown>, {
      listAuthUsers: async (params) =>
        (await authServiceClient.forward("get", "/auth/users", authHeader, undefined, { timeoutMs: 8000, query: params })).data ?? {},
      partnerRoleIndex: () => gymClient.listPartnerRoleIndex(authHeader),
      contractCounts: (ids) => contractRepository.countByUsers(ids),
    });
    for (const [k, v] of Object.entries(answer.headers ?? {})) res.setHeader(k, v);
    res.status(answer.status).json(answer.body);
  } catch (err) {
    logger.error({ err: (err as Error)?.message }, "Admin users aggregation failed");
    res.status(502).json({ success: false, error: { code: "ADMIN_USERS_FAILED", message: "Không tải được danh sách người dùng" } });
  }
});

function forwardMutation(action: "role" | "enable" | "disable") {
  return async (req: AuthRequest, res: Response) => {
    try {
      const { userId } = req.params;
      const body =
        action === "role"
          ? { role: req.body?.role }
          : typeof req.body?.reason === "string" ? { reason: req.body.reason } : {};
      const r = await authServiceClient.forward(
        "patch", `/auth/users/${encodeURIComponent(userId)}/${action}`, req.headers.authorization as string, body, { timeoutMs: 8000 },
      );
      res.json({ success: true, data: r.data });
    } catch (err: any) {
      const status = err?.response?.status ?? 502;
      logger.warn({ action, status }, "Admin user mutation failed");
      res.status(status).json({
        success: false,
        error: {
          code: err?.response?.data?.code ?? `${action.toUpperCase()}_FAILED`,
          message: err?.response?.data?.error ?? `Failed to ${action === "role" ? "update user role" : `${action} user`}`,
        },
      });
    }
  };
}

router.patch("/users/:userId/role", ...adminOnly, forwardMutation("role"));
router.patch("/users/:userId/enable", ...adminOnly, forwardMutation("enable"));
router.patch("/users/:userId/disable", ...adminOnly, forwardMutation("disable"));

export default router;
