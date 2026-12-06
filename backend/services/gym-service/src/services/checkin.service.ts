import { logger } from '@gym-coach/shared';
import { prisma } from '../repositories/prisma';
import { checkinRepository } from '../repositories/checkin.repository';
import { gymService } from './gym.service';
import { signGymCheckinToken, verifyGymCheckinToken } from '../utils/checkinToken';
import { authServiceClient } from '../clients/auth-service.client';
import { isGymAcceptingCheckin } from './checkin-gym-guard';
import { applyMemberCheckIn, lockMembershipForCheckIn } from './checkin-core';

const INTERNAL_SERVICE_SECRET =
  process.env.INTERNAL_SERVICE_SECRET || 'dev_internal_service_secret_change_in_production';

/**
 * Tra tên hội viên theo kiểu cố gắng hết sức, để lễ tân thấy một người thay vì UUID.
 *
 * Tên nằm ở auth-service, không phải ở profile user-service (firstName/lastName ở đó thường null — user-service cũng
 * làm giàu
 * từ auth khi trả ra).
 */
async function fetchClientName(userId: string): Promise<string | null> {
  try {
    const data = await authServiceClient.getInternalUser(userId, INTERNAL_SERVICE_SECRET);
    const u = data?.user ?? data;
    const name = [u?.firstName, u?.lastName].filter(Boolean).join(' ').trim();
    return name || u?.email || null;
  } catch {
    return null; // a missing name must never block someone from entering the gym
  }
}

export const checkinService = {
  /** Mã QR gym in ra đặt ở quầy lễ tân. Chỉ chủ gym. */
  async getGymQr(gymId: string, ownerId: string) {
    const gym = await gymService.getOwnedGym(gymId, ownerId); // 403/404 if not the owner
    // B46: không cấp QR mới cho chi nhánh mà không ai được check-in (đóng tạm/vĩnh viễn, chưa được duyệt) — lượt quét
    // cũng bị từ chối
    // (assertGymOpenForCheckin), và QR in cho chi nhánh đang đóng chỉ rước thêm lượt quét vô ích.
    if (!isGymAcceptingCheckin(gym.status, gym.operationalStatus)) {
      throw Object.assign(new Error('Chi nhánh đang đóng cửa hoặc chưa hoạt động nên chưa cấp mã QR check-in'), {
        status: 409,
        code: 'GYM_NOT_OPEN',
        // N15C-11: để quầy lễ tân báo được khi nào chi nhánh mở lại (chỉ để hiển thị; chủ gym vẫn tự mở lại bằng tay).
        ...(gym.operationalStatus === 'TEMPORARILY_CLOSED' && gym.expectedReopenAt ? { expectedReopenAt: gym.expectedReopenAt.toISOString() } : {}),
      });
    }
    const { token, expiresAt } = signGymCheckinToken(gym.id);
    return { token, expiresAt, gymId: gym.id, gymName: gym.name };
  },

  /**
   * Hội viên quét QR của gym và app gửi token lên đây. Danh tính lấy từ phiên của chính người gọi, nên QR trên tường
   * không để lộ
   * gì và người không có membership còn hiệu lực không dùng được.
   *
   * Kiểm tra rồi tăng lượt chạy trong MỘT transaction với dòng membership bị khóa FOR UPDATE (giống sổ cái ví của
   * payment-service),
   * nên hai lượt quét nhanh liên tiếp không đếm dư lượt. Lỗi là các mã có kiểu để UI map ra thông báo:
   * INVALID_TOKEN / TOKEN_EXPIRED / NO_MEMBERSHIP / NOT_ACTIVE / TOO_SOON / VISIT_LIMIT_REACHED.
   *
   * Bản thân các quy tắc nằm ở checkin-core.ts (dùng chung với check-in hộ ở quầy D15c) để hai đường vào không lệch
   * nhau.
   */
  async checkInByGymToken(clientId: string, token: string) {
    const payload = verifyGymCheckinToken(token); // INVALID_TOKEN / TOKEN_EXPIRED
    const gymId = payload.gymId;

    const result = await prisma.$transaction(async (tx) => {
      const m = await lockMembershipForCheckIn(tx, { gymId, clientId });
      // Hội viên tự làm việc này nên không có nhân viên nào để ghi nhận.
      return applyMemberCheckIn(tx, m, { gymId, clientId, checkedInBy: clientId, source: 'QR' });
    });

    const [clientName, gym] = await Promise.all([
      fetchClientName(clientId),
      prisma.gym.findUnique({ where: { id: gymId } }),
    ]);

    logger.info(`[Checkin] gym=${gymId} client=${clientId} visit=${result.usedVisits}`);
    // Mọi thứ lễ tân cần đối chiếu bằng mắt trên màn hình của hội viên.
    return { ok: true, ...result, clientName, gymName: gym?.name ?? null };
  },

  async listForGym(gymId: string, ownerId: string) {
    await gymService.getOwnedGym(gymId, ownerId);
    return checkinRepository.listForGym(gymId);
  },

  /** Lịch sử check-in của chính hội viên tại gym (20 lượt gần nhất, mới trước). */
  async listForClient(clientId: string) {
    return prisma.gymCheckIn.findMany({
      where: { clientId },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
  },
};
