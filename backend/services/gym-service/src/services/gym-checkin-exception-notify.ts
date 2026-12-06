import { logger } from '@gym-coach/shared';
import { prisma } from '../repositories/prisma';
import { userClient } from '../clients/user.client';
import { resolvePartnerId } from './gym-listing.helpers';
import { lifecycleRecipients } from './gym-lifecycle-notify';

/**
 * SECURITY_BUSINESS_HANDOFF mục 6 (chủ dự án duyệt): khi nhân viên quầy lễ tân xin một NGOẠI LỆ check-in
 * (assistedCheckinService.requestException), CHỦ của chi nhánh và các QUẢN LÝ được gán chi nhánh đó mỗi người nhận một
 * thông báo (chuông) trong app, để yêu cầu được quyết trước khi hết hạn cuối ngày. Người xin không bao giờ được báo về
 * yêu cầu của chính mình.
 *
 * Cùng đường với thông báo vòng đời / tin đăng (gym-service -> user-service `/internal/notifications`, entity
 * GYM_BRANCH). Cố gắng hết sức, gọi SAU khi dòng ngoại lệ và sự kiện audit đã ghi: không gì ở đây ném lỗi, nên thông
 * báo lỗi không bao giờ làm hỏng hay hoàn tác yêu cầu. Nội dung cố ý chung chung (không tên hội viên / lý do): chuông
 * chỉ là con trỏ tới trang quầy lễ tân, nơi người duyệt thấy chi tiết.
 */
export const CHECKIN_EXCEPTION_REQUESTED_EVENT = 'GYM_CHECKIN_EXCEPTION_REQUESTED';

export function checkinExceptionNoticeText(gymName: string): string {
  return `Chi nhánh ${gymName} có một yêu cầu ngoại lệ check-in đang chờ duyệt. Hãy duyệt hoặc từ chối trong ngày — yêu cầu tự hết hạn khi hết ngày.`;
}

/** Chủ + quản lý được gán chi nhánh, trừ người xin (bốn mắt: người khác quyết định). */
export function exceptionApprovers(recipients: readonly string[], requesterUserId: string): string[] {
  return recipients.filter((id) => id !== requesterUserId);
}

export interface ExceptionNoticeDeps {
  recipients: (gym: { id: string; ownerId: string; brandId: string | null }) => Promise<string[]>;
  notify: (params: { userId: string; text: string; eventType: string; entityType: string; entityId: string; link?: string }) => Promise<unknown>;
}

const defaultDeps: ExceptionNoticeDeps = {
  recipients: async (gym) => lifecycleRecipients(gym, await resolvePartnerId(prisma, gym)),
  notify: (p) => userClient.notifyUser(p),
};

export async function sendCheckinExceptionRequestedNotices(
  params: { gym: { id: string; ownerId: string; brandId: string | null; name: string; approvedName?: string | null }; requesterUserId: string },
  deps: ExceptionNoticeDeps = defaultDeps,
): Promise<void> {
  try {
    const { gym } = params;
    const to = exceptionApprovers(await deps.recipients(gym), params.requesterUserId);
    if (to.length === 0) return;
    const text = checkinExceptionNoticeText(gym.approvedName ?? gym.name);
    await Promise.allSettled(
      to.map((userId) =>
        deps.notify({ userId, text, eventType: CHECKIN_EXCEPTION_REQUESTED_EVENT, entityType: 'GYM_BRANCH', entityId: gym.id, link: `/gym-owner/front-desk?gymId=${gym.id}` }),
      ),
    );
  } catch (e) {
    logger.warn({ err: (e as Error).message, gymId: params.gym.id }, '[Gym] could not send the check-in exception notices');
  }
}
