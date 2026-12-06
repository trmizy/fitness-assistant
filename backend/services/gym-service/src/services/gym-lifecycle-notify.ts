import { logger } from '@gym-coach/shared';
import { prisma } from '../repositories/prisma';
import { userClient } from '../clients/user.client';
import type { GymLifecycleAction } from './gym-admin-lifecycle.service';

/**
 * FIX3-NOTIFY (15/11/2026, chủ dự án duyệt): khi admin khóa / bỏ khóa / đóng tạm thời / mở lại một chi nhánh
 * (gymAdminLifecycleService.apply), CHỦ của chi nhánh và các QUẢN LÝ được gán chi nhánh đó mỗi người nhận một thông báo
 * trong app, qua cùng đường với thông báo tin đăng + khiếu nại (gym-service -> user-service `/internal/notifications`,
 * entity GYM_BRANCH).
 *
 * Cố gắng hết sức, gửi SAU khi thay đổi trạng thái và dòng audit đã ghi: không gì ở đây ném lỗi, nên lỗi thông báo
 * không bao giờ làm hỏng hay hoàn tác hành động của admin (userClient.notifyUser đã nuốt lỗi truyền tải; việc tra người
 * nhận được bảo vệ bên dưới).
 */
export type GymLifecycleEventType = 'GYM_BRANCH_SUSPENDED' | 'GYM_BRANCH_SUSPENSION_LIFTED' | 'GYM_BRANCH_TEMPORARILY_CLOSED' | 'GYM_BRANCH_REOPENED';

export const LIFECYCLE_EVENT_BY_ACTION: Record<GymLifecycleAction, GymLifecycleEventType> = {
  SUSPEND: 'GYM_BRANCH_SUSPENDED',
  LIFT_SUSPENSION: 'GYM_BRANCH_SUSPENSION_LIFTED',
  CLOSE_TEMPORARILY: 'GYM_BRANCH_TEMPORARILY_CLOSED',
  REOPEN: 'GYM_BRANCH_REOPENED',
};

/** dd/MM/yyyy theo lịch Việt Nam (UTC+7, không giờ mùa hè), không phụ thuộc múi giờ của server / dữ liệu ICU. */
export function formatVnDate(d: Date): string {
  const t = new Date(d.getTime() + 7 * 3_600_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(t.getUTCDate())}/${pad(t.getUTCMonth() + 1)}/${t.getUTCFullYear()}`;
}

const sentence = (s: string) => (/[.!?…]$/.test(s) ? s : `${s}.`);

/** Nội dung thông báo: hành động, tên chi nhánh, lý do của admin và (với đóng tạm thời) ngày dự kiến mở lại. */
export function lifecycleNoticeText(action: GymLifecycleAction, gymName: string, reason: string, expectedReopenAt?: Date | null): string {
  const note = reason ? ` Lý do: ${sentence(reason)}` : '';
  switch (action) {
    case 'SUSPEND':
      // Quyết định của chủ dự án 15/11: khóa chỉ là biện pháp trên nền tảng — hội viên có membership đang chạy vẫn
      // check-in được cho tới khi nó kết thúc.
      return `Chi nhánh ${gymName} đã bị tạm khoá trên Gymini.${note} Hội viên đang có gói vẫn check-in bình thường tới hết hạn; chi nhánh tạm ẩn khỏi tìm kiếm và không bán gói mới.`;
    case 'LIFT_SUSPENSION':
      return `Chi nhánh ${gymName} đã được mở khoá trên Gymini và hoạt động trở lại.${note ? ` Ghi chú: ${sentence(reason)}` : ''}`;
    case 'CLOSE_TEMPORARILY':
      return `Chi nhánh ${gymName} đã được chuyển sang tạm đóng cửa${expectedReopenAt ? ` đến ${formatVnDate(expectedReopenAt)}` : ''}, tạm dừng check-in trong thời gian này.${note}`;
    case 'REOPEN':
      return `Chi nhánh ${gymName} đã được mở cửa lại, check-in hoạt động trở lại.${note ? ` Ghi chú: ${sentence(reason)}` : ''}`;
  }
}

/** Chủ chi nhánh cộng mọi quản lý ACTIVE được gán chi nhánh này, mỗi người một lần. */
export async function lifecycleRecipients(gym: { id: string; ownerId: string }, partnerId: string | null): Promise<string[]> {
  const ids = new Set<string>([gym.ownerId]);
  if (partnerId) {
    const managers = await prisma.gymPartnerAccount.findMany({
      where: { partnerId, role: 'MANAGER', status: 'ACTIVE', scopedGymIds: { has: gym.id } },
      select: { userId: true },
    });
    for (const m of managers) ids.add(m.userId);
  }
  return [...ids];
}

export async function sendLifecycleNotices(params: {
  gym: { id: string; ownerId: string; name: string; approvedName: string | null };
  partnerId: string | null;
  action: GymLifecycleAction;
  reason: string;
  expectedReopenAt?: Date | null;
}): Promise<void> {
  try {
    const { gym, action } = params;
    const recipients = await lifecycleRecipients(gym, params.partnerId);
    const text = lifecycleNoticeText(action, gym.approvedName ?? gym.name, params.reason, params.expectedReopenAt);
    await Promise.allSettled(
      recipients.map((userId) =>
        userClient.notifyUser({ userId, text, eventType: LIFECYCLE_EVENT_BY_ACTION[action], entityType: 'GYM_BRANCH', entityId: gym.id, link: `/gym-owner/gyms/${gym.id}` }),
      ),
    );
  } catch (e) {
    logger.warn({ err: (e as Error).message, gymId: params.gym.id, action: params.action }, '[Gym] could not send the branch lifecycle notices');
  }
}
