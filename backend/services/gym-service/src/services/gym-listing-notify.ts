import { logger } from '@gym-coach/shared';
import { userClient } from '../clients/user.client';

/**
 * Listing Management B2 — thông báo cho chủ gym (plan B22): gym-service -> user-service `/internal/notifications` (cố
 * gắng hết sức, sau commit; luồng khiếu nại hiện có dùng cùng đường).
 *
 * BẬT MẶC ĐỊNH kể từ khi migration user-service 20261020132616_gym_listing_notification_types thêm năm loại sự kiện vào
 * NotificationEventType. LISTING_GYM_NOTIFICATIONS_ENABLED=false (hoặc 0) tắt nó, vd cho một lần deploy mà gym-service
 * ra trước migration đó của user-service. Cờ được đọc ở thời điểm GỌI.
 */
export type GymListingEventType =
  | 'GYM_LISTING_APPROVED'
  | 'GYM_LISTING_REJECTED'
  | 'GYM_LISTING_CHANGES_REQUESTED'
  | 'GYM_LISTING_INVALIDATED'
  | 'GYM_AMENITY_PROPOSAL_REVIEWED';

export function listingNotificationsEnabled(): boolean {
  const v = (process.env.LISTING_GYM_NOTIFICATIONS_ENABLED ?? '').trim().toLowerCase();
  return v !== 'false' && v !== '0';
}

export interface ListingNotice {
  userId: string;
  gymId: string;
  eventType: GymListingEventType;
  text: string;
}

/** Gửi các thông báo của một hành động đã xong. Không bao giờ ném lỗi; no-op khi cờ tắt. Chỉ await trong test. */
export async function sendListingNotices(notices: readonly ListingNotice[]): Promise<void> {
  if (!listingNotificationsEnabled() || notices.length === 0) return;
  for (const n of notices) {
    try {
      await userClient.notifyUser({
        userId: n.userId,
        text: n.text,
        eventType: n.eventType,
        entityType: 'GYM_BRANCH',
        entityId: n.gymId,
        link: `/gym-owner/listings?gymId=${n.gymId}`,
      });
    } catch (e) {
      logger.warn({ err: (e as Error).message, eventType: n.eventType }, '[GymListing] could not send a notification');
    }
  }
}

/**
 * Plan B22 — một revision vừa nộp: realtime CHỈ cho admin, không lưu gì (giống lần nộp tin đăng PT và một hồ sơ PT
 * mới). Cùng cờ với thông báo cho chủ gym. Không bao giờ ném lỗi; caller không await.
 */
export async function notifyAdminsListingSubmitted(rev: { id: string; gymId: string }, gymName: string): Promise<void> {
  if (!listingNotificationsEnabled()) return;
  try {
    await userClient.notifyAdmins({
      id: `gym-listing-${rev.id}`,
      text: `Chủ gym vừa gửi tin chi nhánh ${gymName} chờ duyệt`,
      eventType: 'GYM_LISTING_SUBMITTED',
      entityType: 'GYM_LISTING',
      entityId: rev.gymId,
      link: '/admin/listings?tab=gyms',
    });
  } catch (e) {
    logger.warn({ err: (e as Error).message }, '[GymListing] could not broadcast the submit to admins');
  }
}
