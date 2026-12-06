import { Router, Request, Response } from 'express';
import { z } from 'zod';

/**
 * Dispute Case slice 2 / S2.3 — bằng chứng CHỈ ĐỌC cho bộ thu thập Case của user-service. Được mount từ
 * internal.routes.ts SAU
 * serviceSecretMiddleware (x-service-secret), nên mọi route ở đây đều cần service secret; gateway không proxy
 * /internal.
 *
 *   GET /internal/pt-checkins?ptUserId=&gymId=&date=YYYY-MM-DD
 *     -> { data: null | { firstScanAt, lastScanAt, scanCount, qualifyingSessionIds } }   đúng một bản ghi (gym, PT, ngày địa phương), hoặc null
 *   GET /internal/member-checkins?membershipId=&from=&to=
 *     -> { data: [{ createdAt, source, gymId, checkedInBy, assisted: null | { method, staffRole, eventAt } }] }   các lượt check-in của MỘT membership trong cửa sổ tối đa 48 giờ, tối đa MAX_ROWS dòng
 *
 * Mọi khoá đều bắt buộc (không liệt kê, không có "tất cả"), query lạ hoặc lặp bị từ chối, không trả gì thêm. Các dòng
 * này chứng minh
 * điều gì là việc của Case (design 1.4.2): lượt quét của PT là lời khai của chính PT được server lưu lại (E2) và không
 * chứng minh
 * đã dạy; `qualifyingSessionIds` là giá trị SUY RA (E3); không có bản ghi thì không chứng minh được là vắng mặt.
 */
export const MAX_ROWS = 100;
export const MAX_WINDOW_MS = 48 * 60 * 60 * 1000;

export interface PtCheckinEvidence {
  firstScanAt: Date;
  lastScanAt: Date;
  scanCount: number;
  qualifyingSessionIds: string[];
}
export interface MemberCheckinEvidence {
  createdAt: Date;
  /** QR = hội viên tự quét QR của gym; ASSISTED = nhân viên check-in hộ. */
  source: string;
  gymId: string;
  /** Người thực hiện lượt quét: hội viên (QR) hoặc nhân viên (ASSISTED). */
  checkedInBy: string;
  /** Chỉ với ASSISTED: nhân viên đã xác minh danh tính hội viên bằng cách nào (gym_assisted_checkin_events). QR thì null. */
  assisted: { method: string | null; staffRole: string | null; eventAt: Date } | null;
}
export interface DisputeEvidenceDeps {
  findPtCheckin: (q: { ptUserId: string; gymId: string; localDate: string }) => Promise<PtCheckinEvidence | null>;
  findMemberCheckins: (q: { membershipId: string; from: Date; to: Date; take: number }) => Promise<MemberCheckinEvidence[]>;
}

// Id chỉ nhận ký tự an toàn, tối đa 64; `.strict()` ở các schema bên dưới từ chối tham số lạ.
const id = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_.:-]+$/);
const realDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((s) => {
  const d = new Date(`${s}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}, 'not a calendar date');
const ptQuery = z.object({ ptUserId: id, gymId: id, date: realDate }).strict();
const memberQuery = z
  .object({ membershipId: id, from: z.string().datetime({ offset: true }), to: z.string().datetime({ offset: true }) })
  .strict()
  // `to` phải sau `from` và cửa sổ không quá 48 giờ.
  .superRefine((q, ctx) => {
    const from = Date.parse(q.from);
    const to = Date.parse(q.to);
    if (!(from < to)) ctx.addIssue({ code: 'custom', path: ['to'], message: 'to must be after from' });
    else if (to - from > MAX_WINDOW_MS) ctx.addIssue({ code: 'custom', path: ['to'], message: 'window longer than 48 hours' });
  });

function bad(res: Response, err: z.ZodError) {
  res.status(400).json({ error: 'Invalid query: every key is required, nothing else is accepted', fields: err.issues.map((i) => `${i.path.join('.') || 'query'}: ${i.message}`) });
}

export function createInternalDisputeEvidenceRoutes(deps: DisputeEvidenceDeps): Router {
  const router = Router();

  router.get('/pt-checkins', async (req: Request, res: Response) => {
    const q = ptQuery.safeParse(req.query);
    if (!q.success) return bad(res, q.error);
    const row = await deps.findPtCheckin({ ptUserId: q.data.ptUserId, gymId: q.data.gymId, localDate: q.data.date });
    res.set('Cache-Control', 'no-store').json({
      data: row ? { firstScanAt: row.firstScanAt, lastScanAt: row.lastScanAt, scanCount: row.scanCount, qualifyingSessionIds: [...row.qualifyingSessionIds] } : null,
    });
  });

  router.get('/member-checkins', async (req: Request, res: Response) => {
    const q = memberQuery.safeParse(req.query);
    if (!q.success) return bad(res, q.error);
    const rows = await deps.findMemberCheckins({ membershipId: q.data.membershipId, from: new Date(q.data.from), to: new Date(q.data.to), take: MAX_ROWS });
    res.set('Cache-Control', 'no-store').json({ data: rows.slice(0, MAX_ROWS).map((r) => ({
        createdAt: r.createdAt,
        source: r.source,
        gymId: r.gymId,
        checkedInBy: r.checkedInBy,
        assisted: r.assisted ? { method: r.assisted.method, staffRole: r.assisted.staffRole, eventAt: r.assisted.eventAt } : null,
      })) });
  });

  return router;
}
