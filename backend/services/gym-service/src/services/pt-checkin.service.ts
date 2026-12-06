import { randomUUID } from 'crypto';
import { logger } from '@gym-coach/shared';
import { prisma } from '../repositories/prisma';
import { verifyGymCheckinToken } from '../utils/checkinToken';
import { localDayWindow, windowOfLocalDate } from '../utils/local-day';
import { assertGymOpenForCheckin } from './checkin-gym-guard';
import { gymService } from './gym.service';
import { userClient, PtGymSessionsResponse } from '../clients/user.client';
import { authServiceClient } from '../clients/auth-service.client';

/**
 * Phase 2 / P2.2 — PT check-in bằng QR (quyết định D16, D17, D70).
 *
 * PT quét QR của CHI NHÁNH (cùng token đã ký mà hội viên dùng); server là bên quyết định. PT chỉ được vào trong một
 * ngày địa phương khi
 * user-service báo có ít nhất một buổi trực tiếp đủ điều kiện của PT này tại chi nhánh này chồng lên ngày đó.
 *
 * Quy tắc D70 của chủ dự án: check-in chỉ là điểm danh. KHÔNG hoàn thành buổi tập và KHÔNG đụng tiền — gym-service chỉ
 * gọi đúng MỘT lần
 * ĐỌC sang user-service, không bao giờ ghi, và đường này không đọc/ghi gym_membership_contracts / gym_check_ins (Q15:
 * PT đồng thời là
 * hội viên vẫn đi đường này và không bị trừ lượt).
 */

const INTERNAL_SERVICE_SECRET =
  process.env.INTERNAL_SERVICE_SECRET || 'dev_internal_service_secret_change_in_production';

function err(code: string, status: number) {
  return Object.assign(new Error(code), { status });
}

/** ptBlockedReason (user-service) -> mã mà app hiển thị. */
const BLOCKED_REASON_CODE: Record<string, string> = {
  PT_NOT_FOUND: 'PT_NOT_FOUND',
  NOT_A_PT: 'NOT_A_PT',
  PT_ACCOUNT_RESTRICTED: 'PT_RESTRICTED',
  PT_BANNED: 'PT_BANNED',
};

interface Session {
  sessionId: string;
  contractId: string;
  start: Date;
  end: Date;
}

/**
 * Kiểm payload của user-service. Gì không khớp hợp đồng đều coi là "không xác minh được" (503), không bao giờ là "không
 * có buổi nào" —
 * câu trả lời lỗi không được biến thành lời từ chối mà PT bị báo là cuối cùng, cũng không được thành một lượt vào cửa.
 */
function parseSessionsResponse(raw: unknown): { ptActive: boolean; blockedReason: string | null; sessions: Session[] } {
  let body: any = raw;
  if (body && typeof body === 'object' && body.ptActive === undefined && body.data && typeof body.data === 'object') {
    body = body.data; // chấp nhận cả dạng bọc {success, data}
  }
  if (!body || typeof body !== 'object' || typeof body.ptActive !== 'boolean' || !Array.isArray(body.sessions)) {
    throw new Error('malformed gym-sessions response');
  }
  const sessions: Session[] = body.sessions.map((s: any) => {
    const start = new Date(s?.scheduledStartAt);
    const end = new Date(s?.scheduledEndAt);
    if (
      typeof s?.sessionId !== 'string' || !s.sessionId ||
      typeof s?.contractId !== 'string' || !s.contractId ||
      Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())
    ) {
      throw new Error('malformed gym-sessions session entry');
    }
    return { sessionId: s.sessionId, contractId: s.contractId, start, end };
  });
  return {
    ptActive: body.ptActive,
    blockedReason: typeof body.ptBlockedReason === 'string' ? body.ptBlockedReason : null,
    sessions,
  };
}

const overlaps = (s: Session, from: Date, to: Date) => s.start < to && s.end > from;

interface PtCheckInRow {
  id: string;
  gym_id: string;
  brand_id: string | null;
  pt_user_id: string;
  local_date: string;
  first_scan_at: Date;
  last_scan_at: Date;
  scan_count: number;
  qualifying_session_ids: string[];
  contract_ids: string[];
}

/** Tên hiển thị cố gắng hết sức (auth-service giữ tên). Không bao giờ ném lỗi; không bao giờ trả email. */
async function fetchPtName(userId: string): Promise<string | null> {
  try {
    const data = await authServiceClient.getInternalUser(userId, INTERNAL_SERVICE_SECRET);
    const u = data?.user ?? data;
    const name = [u?.firstName, u?.lastName].filter(Boolean).join(' ').trim();
    return name || null;
  } catch {
    return null;
  }
}

export const ptCheckinService = {
  /**
   * @param now thời điểm server nhận lượt quét (tiêm được cho test; mặc định = bây giờ).
   */
  async checkInByGymToken(ptUserId: string, token: string, now: Date = new Date()) {
    const { gymId } = verifyGymCheckinToken(token); // INVALID_TOKEN / TOKEN_EXPIRED (400): token sai hoặc hết hạn

    const gym = await prisma.gym.findUnique({
      where: { id: gymId },
      select: { id: true, name: true, brandId: true, status: true, operationalStatus: true },
    });
    if (!gym) throw err('GYM_NOT_FOUND', 404);
    assertGymOpenForCheckin(gym.status, gym.operationalStatus); // GYM_NOT_ACTIVE (409) — cùng quy tắc với hội viên

    const { localDate, start: dayStart, end: dayEnd } = localDayWindow(now);

    // Lời gọi liên service duy nhất: ĐỌC. Không lấy được câu trả lời hợp lệ thì là "không khả dụng" (503), không phải
    // "hôm nay không có buổi" (Q16) — và chưa có gì được ghi.
    let verdict: ReturnType<typeof parseSessionsResponse>;
    try {
      const raw: PtGymSessionsResponse = await userClient.getPtGymSessions({
        ptUserId,
        gymId,
        from: dayStart,
        to: dayEnd,
      });
      verdict = parseSessionsResponse(raw);
    } catch (e: any) {
      logger.error({ err: e?.message, status: e?.response?.status, gymId, ptUserId }, '[PtCheckin] session lookup unavailable');
      throw err('PT_SESSION_CHECK_UNAVAILABLE', 503);
    }

    if (!verdict.ptActive) {
      throw err(BLOCKED_REASON_CODE[verdict.blockedReason ?? ''] ?? 'PT_RESTRICTED', 403);
    }

    // Phòng thủ nhiều lớp: chỉ giữ buổi thật sự chồng lên ngày (user-service đã lọc sẵn).
    let qualifying = verdict.sessions.filter((s) => overlaps(s, dayStart, dayEnd));

    // Q-B — buổi đã được ghi làm căn cứ cho MỘT ngày địa phương KHÁC của PT này thì không tính lại một khi nó đã bị dời
    // khỏi ngày đó
    // (một buổi không được "mua" lượt vào nhiều ngày bằng cách đổi lịch). Buổi vẫn chồng lên cửa sổ của ngày kia (kéo
    // qua nửa đêm, Q18)
    // thì chưa từng bị dời và hợp lệ tính cho cả hai ngày.
    if (qualifying.length > 0) {
      const used = await prisma.$queryRaw<Array<{ local_date: string; qualifying_session_ids: string[] }>>`
        SELECT to_char(local_date, 'YYYY-MM-DD') AS local_date, qualifying_session_ids
        FROM gym_pt_check_ins
        WHERE pt_user_id = ${ptUserId}
          AND local_date <> ${localDate}::date
          AND qualifying_session_ids && ${qualifying.map((s) => s.sessionId)}::text[]`;
      if (used.length > 0) {
        qualifying = qualifying.filter((s) =>
          used.every((u) => {
            if (!u.qualifying_session_ids.includes(s.sessionId)) return true;
            const w = windowOfLocalDate(u.local_date);
            return overlaps(s, w.start, w.end); // vẫn nằm trong ngày đó => chưa bị dời
          }),
        );
      }
    }

    if (qualifying.length === 0) throw err('PT_NO_QUALIFYING_SESSION', 403);

    const sessionIds = qualifying.map((s) => s.sessionId);
    const contractIds = [...new Set(qualifying.map((s) => s.contractId))];
    const scanAt = now.toISOString();

    // MỘT câu lệnh nguyên tử: lượt quét đầu INSERT, mọi lượt quét sau/đồng thời của cùng (chi nhánh, PT, ngày địa
    // phương) rơi vào cùng một dòng (ON CONFLICT DO UPDATE). Không có khoảng đọc-rồi-ghi để race.
    const rows = await prisma.$queryRaw<PtCheckInRow[]>`
      INSERT INTO gym_pt_check_ins
        (id, gym_id, brand_id, pt_user_id, local_date, first_scan_at, last_scan_at, scan_count,
         qualifying_session_ids, contract_ids)
      VALUES
        (${randomUUID()}, ${gym.id}, ${gym.brandId}, ${ptUserId}, ${localDate}::date,
         (${scanAt}::timestamptz AT TIME ZONE 'UTC'), (${scanAt}::timestamptz AT TIME ZONE 'UTC'), 1,
         ${sessionIds}::text[], ${contractIds}::text[])
      ON CONFLICT (gym_id, pt_user_id, local_date) DO UPDATE SET
        last_scan_at = GREATEST(gym_pt_check_ins.last_scan_at, EXCLUDED.last_scan_at),
        scan_count = gym_pt_check_ins.scan_count + 1,
        qualifying_session_ids = ARRAY(
          SELECT DISTINCT u FROM unnest(gym_pt_check_ins.qualifying_session_ids || EXCLUDED.qualifying_session_ids) AS u ORDER BY u),
        contract_ids = ARRAY(
          SELECT DISTINCT u FROM unnest(gym_pt_check_ins.contract_ids || EXCLUDED.contract_ids) AS u ORDER BY u)
      RETURNING id, gym_id, brand_id, pt_user_id, to_char(local_date, 'YYYY-MM-DD') AS local_date,
                first_scan_at, last_scan_at, scan_count, qualifying_session_ids, contract_ids`;
    const row = rows[0];

    logger.info(`[PtCheckin] gym=${gym.id} pt=${ptUserId} date=${localDate} scans=${row.scan_count}`);
    // Không lộ danh tính khách, không có số lượt: PT chỉ thấy lượt vào của chính mình.
    return {
      ok: true,
      kind: 'PT' as const,
      checkinId: row.id,
      gymId: row.gym_id,
      gymName: gym.name,
      localDate: row.local_date,
      firstScanAt: row.first_scan_at,
      lastScanAt: row.last_scan_at,
      scanCount: row.scan_count,
      qualifyingSessionCount: row.qualifying_session_ids.length,
    };
  },

  /** Chủ gym/quản lý: danh sách lượt vào của PT tại một chi nhánh (Q19), mới nhất trước. Không bao giờ lộ danh tính khách. */
  async listForGym(gymId: string, ownerId: string, limit = 50) {
    await gymService.getOwnedGym(gymId, ownerId);
    const rows = await prisma.gymPtCheckIn.findMany({
      where: { gymId },
      orderBy: [{ localDate: 'desc' }, { lastScanAt: 'desc' }],
      take: limit,
    });
    const ptIds = [...new Set(rows.map((r) => r.ptUserId))];
    const names = new Map<string, string | null>(
      await Promise.all(ptIds.map(async (id) => [id, await fetchPtName(id)] as const)),
    );
    return rows.map((r) => ({
      id: r.id,
      ptUserId: r.ptUserId,
      ptName: names.get(r.ptUserId) ?? null,
      localDate: r.localDate.toISOString().slice(0, 10), // cột DATE: nửa đêm UTC == ngày đã lưu
      firstScanAt: r.firstScanAt,
      lastScanAt: r.lastScanAt,
      scanCount: r.scanCount,
      qualifyingSessionCount: r.qualifyingSessionIds.length,
    }));
  },
};
