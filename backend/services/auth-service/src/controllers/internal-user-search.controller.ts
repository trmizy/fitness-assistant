import { createHash, timingSafeEqual } from "crypto";
import type { Request, Response } from "express";
import { z } from "zod";
import { logger } from "@gym-coach/shared";
import { prisma } from "../repositories/auth.repository";
import { foldVietnamese, nameMatchesQuery } from "../utils/vi-search";

/**
 * Tìm hội viên cho chủ phòng gym ở gym-service (GET /owner/gyms/:gymId/memberships?q=): trong số CÁC user này, ai có tên hiển thị khớp q.
 *
 * POST /auth/internal/users/search-by-name   header x-service-secret, body { userIds: string[1..500], q: string(2..64 sau khi trim) }
 *   -> 200 { matchedIds: string[] }   (tập con của userIds đã gửi, không trả gì khác: không tên, email hay user nào khác)
 *
 * Tra cứu chỉ trong các id được gửi (`id IN (...)`), nên đây là bộ lọc trên danh sách mà nơi gọi đã có, không phải tìm trong toàn bộ danh bạ.
 * Quy tắc khớp: utils/vi-search.ts. Cùng cách kiểm tra x-service-secret như các route /auth/internal khác (sai thì 401, so sánh thời gian không đổi).
 */
const INTERNAL_SERVICE_SECRET =
  process.env.INTERNAL_SERVICE_SECRET || "dev_internal_service_secret_change_in_production";

export const USER_NAME_SEARCH_MAX_IDS = 500;

const bodySchema = z.object({
  userIds: z.array(z.string().min(1).max(64)).min(1).max(USER_NAME_SEARCH_MAX_IDS),
  q: z.string().trim().min(2).max(64),
});

// So secret bằng timingSafeEqual trên SHA-256 của hai phía để thời gian so sánh không lộ ký tự khớp
function sameSecret(given: string | undefined): boolean {
  if (!given) return false;
  const digest = (v: string) => createHash("sha256").update(v).digest();
  return timingSafeEqual(digest(given), digest(INTERNAL_SERVICE_SECRET));
}

export const internalUserSearchController = {
  async searchByName(req: Request, res: Response): Promise<void> {
    try {
      const header = req.headers["x-service-secret"];
      if (!sameSecret(Array.isArray(header) ? header[0] : header)) {
        res.status(401).json({ error: "Invalid service secret" });
        return;
      }
      const parsed = bodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: `userIds (1-${USER_NAME_SEARCH_MAX_IDS}) và q (2-64 ký tự) là bắt buộc` });
        return;
      }
      const ids = [...new Set(parsed.data.userIds)];
      const folded = foldVietnamese(parsed.data.q);
      if (folded.length < 2) {
        res.status(400).json({ error: "q quá ngắn" });
        return;
      }
      // Chỉ đọc các id được gửi, và chỉ hai cột tên.
      const users = await prisma.user.findMany({
        where: { id: { in: ids } },
        select: { id: true, firstName: true, lastName: true },
      });
      res.json({ matchedIds: users.filter((u) => nameMatchesQuery(u, folded)).map((u) => u.id) });
    } catch (error) {
      logger.error(error as Error, "search-by-name error");
      res.status(500).json({ error: "Internal server error" });
    }
  },
};
