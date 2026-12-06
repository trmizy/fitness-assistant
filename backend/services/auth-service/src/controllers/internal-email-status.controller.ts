import { createHash, timingSafeEqual } from "crypto";
import type { Request, Response } from "express";
import { z } from "zod";
import { logger } from "@gym-coach/shared";
import { prisma } from "../repositories/auth.repository";

/**
 * Lúc mời đối tác, gym-service hỏi một email đã thuộc về tài khoản nào chưa (và role gì) để báo người
 * mời trước khi gửi lời mời.
 *
 * POST /auth/internal/partner-auth/email-status   header x-service-secret, body { email }
 *   -> 200 { exists: boolean, role: "CUSTOMER" | "PT" | "ADMIN" | "GYM_OWNER" | null }
 * Chỉ trả có tồn tại hay không và role, không bao giờ trả id, tên hay thông tin hồ sơ khác.
 * Cùng cách kiểm tra service-secret như các route /auth/internal/partner-auth khác (sai thì 401).
 */
const INTERNAL_SERVICE_SECRET =
  process.env.INTERNAL_SERVICE_SECRET || "dev_internal_service_secret_change_in_production";

const bodySchema = z.object({ email: z.string().trim().min(3).max(320).email() });

// So secret bằng timingSafeEqual trên SHA-256 của hai phía (hai digest luôn cùng độ dài, và thời gian so sánh không lộ độ dài/ký tự khớp)
function sameSecret(given: string | undefined): boolean {
  if (!given) return false;
  const digest = (v: string) => createHash("sha256").update(v).digest();
  return timingSafeEqual(digest(given), digest(INTERNAL_SERVICE_SECRET));
}

export const internalEmailStatusController = {
  async emailStatus(req: Request, res: Response): Promise<void> {
    try {
      const header = req.headers["x-service-secret"];
      if (!sameSecret(Array.isArray(header) ? header[0] : header)) {
        res.status(401).json({ error: "Invalid service secret" });
        return;
      }
      const parsed = bodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: "email hợp lệ là bắt buộc" });
        return;
      }
      // Chuẩn hoá giống lúc tạo tài khoản từ thư mời (trim + chữ thường); tra cứu không phân biệt hoa/thường
      // nên tài khoản lưu lẫn hoa/thường vẫn khớp.
      const email = parsed.data.email.toLowerCase();
      const user = await prisma.user.findFirst({
        where: { email: { equals: email, mode: "insensitive" } },
        select: { role: true },
      });
      res.json({ exists: Boolean(user), role: user?.role ?? null });
    } catch (error) {
      logger.error(error as Error, "email-status error");
      res.status(500).json({ error: "Internal server error" });
    }
  },
};
