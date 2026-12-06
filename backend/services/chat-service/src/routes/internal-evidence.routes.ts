import { Router, Request, Response, NextFunction } from "express";
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { logger } from "@gym-coach/shared";

/**
 * Bằng chứng CHỈ ĐỌC cho collector hồ sơ tranh chấp của user-service. Chỉ dùng nội bộ: xác thực bằng cùng secret dùng chung như các
 * route /internal khác (x-internal-secret = INTERNAL_API_SECRET, so sánh thời gian không đổi), và gateway KHÔNG proxy.
 *
 *   GET /internal/call-sessions?coachingSessionId=<uuid>
 *     -> { data: [{ id, status, startedAt, answeredAt, endedAt, endReason, callerId, calleeId, origin }] }
 *
 * Phạm vi: khoá là bắt buộc (không liệt kê, không có "tất cả"), tham số query lạ bị từ chối, tối đa MAX_ROWS dòng,
 * và CHỈ trả đúng các trường trên. Nội dung tin nhắn, id cuộc trò chuyện, loại cuộc gọi và timestamp của dòng không bao giờ được trả
 * (chat chưa được coi là bằng chứng). Một dòng cuộc gọi là điều SERVER quan sát được về một kết nối: nó chứng minh có kết nối, không chứng minh buổi tập đã diễn ra.
 */
export const MAX_ROWS = 50;

export interface CallSessionEvidenceRow {
  id: string;
  status: string;
  startedAt: Date | null;
  answeredAt: Date | null;
  endedAt: Date | null;
  endReason: string | null;
  callerId: string;
  calleeId: string;
  origin: string;
}

export interface InternalEvidenceDeps {
  findCallSessionsByCoachingSession: (coachingSessionId: string, take: number) => Promise<CallSessionEvidenceRow[]>;
}

// strict(): query có tham số ngoài coachingSessionId thì bị từ chối
const callSessionsQuery = z.object({ coachingSessionId: z.string().uuid() }).strict();

// So secret bằng timingSafeEqual (chỉ sau khi độ dài khớp, vì timingSafeEqual đòi hai buffer cùng độ dài)
function secretOk(provided: unknown, expected: string | undefined): boolean {
  if (!expected || typeof provided !== "string") return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Chưa cấu hình INTERNAL_API_SECRET thì tắt endpoint (503); secret sai thì 401. Ở đây chỉ nhận INTERNAL_API_SECRET.
function requireSecret(req: Request, res: Response, next: NextFunction): void {
  const expected = process.env.INTERNAL_API_SECRET;
  if (!expected) {
    res.status(503).json({ error: "Internal endpoint disabled: no internal secret configured" });
    return;
  }
  if (!secretOk(req.headers["x-internal-secret"], expected)) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  next();
}

export function createInternalEvidenceRoutes(deps: InternalEvidenceDeps): Router {
  const router = Router();
  router.get("/call-sessions", requireSecret, async (req: Request, res: Response): Promise<void> => {
    const parsed = callSessionsQuery.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid query: coachingSessionId (uuid) is required and nothing else is accepted", fields: parsed.error.issues.map((i) => i.path.join(".") || "query") });
      return;
    }
    try {
      const rows = await deps.findCallSessionsByCoachingSession(parsed.data.coachingSessionId, MAX_ROWS);
      // Lọc lại theo danh sách trường cho phép ở đây, để repository có trả thừa cũng không lộ thêm.
      res.set("Cache-Control", "no-store").json({
        data: rows.slice(0, MAX_ROWS).map((r) => ({
          id: r.id,
          status: r.status,
          startedAt: r.startedAt,
          answeredAt: r.answeredAt,
          endedAt: r.endedAt,
          endReason: r.endReason,
          callerId: r.callerId,
          calleeId: r.calleeId,
          origin: r.origin,
        })),
      });
    } catch (err: any) {
      logger.error({ error: err?.message }, "internal call-sessions evidence read failed");
      res.status(500).json({ error: "Failed to read call sessions" });
    }
  });
  return router;
}
