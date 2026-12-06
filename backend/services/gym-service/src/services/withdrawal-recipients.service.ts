import { prisma } from '../repositories/prisma';
import { resolvePartnerId } from './gym-listing.helpers';

/**
 * Gym Owner handoff mục 3 (quyết định chủ dự án 22/11/2026): ai phải được báo qua chuông khi admin duyệt / từ chối /
 * trả một lần rút tiền của GYM. payment-service chỉ biết id chi nhánh (chủ của ví GYM), nên hỏi ở đây — gym-service là
 * nơi biết partner nào sở hữu một chi nhánh (cùng cách tra như `lifecycleRecipients` trong gym-lifecycle-notify.ts và
 * `resolvePartnerId`).
 *
 * Người nhận = `ownerId` của chi nhánh (principal mà các route owner ủy quyền theo) + mọi tài khoản OWNER ACTIVE của
 * partner của chi nhánh, mỗi người một lần. Quản lý cố ý KHÔNG có: chỉ chủ mới xin rút tiền được và thấy tài khoản nhận
 * tiền. Người yêu cầu do payment-service thêm từ `withdrawal_requests.requested_by_user_id`.
 */

export interface WithdrawalRecipientsDb {
  gym: { findUnique(args: any): Promise<{ id: string; ownerId: string; brandId: string | null; name: string; approvedName: string | null } | null> };
  gymPartnerAccount: {
    findUnique(args: any): Promise<{ partnerId: string } | null>;
    findMany(args: any): Promise<Array<{ userId: string }>>;
  };
  gymPartner: { findFirst(args: any): Promise<{ id: string } | null> };
}

export async function withdrawalRecipientsForGym(
  gymId: string,
  db: WithdrawalRecipientsDb = prisma as unknown as WithdrawalRecipientsDb,
): Promise<{ userIds: string[]; gymName: string | null } | null> {
  const gym = await db.gym.findUnique({ where: { id: gymId }, select: { id: true, ownerId: true, brandId: true, name: true, approvedName: true } });
  if (!gym) return null;
  const ids = new Set<string>([gym.ownerId]);
  const partnerId = await resolvePartnerId(db as any, gym);
  if (partnerId) {
    const owners = await db.gymPartnerAccount.findMany({ where: { partnerId, role: 'OWNER', status: 'ACTIVE' }, select: { userId: true } });
    for (const o of owners) ids.add(o.userId);
  }
  return { userIds: [...ids], gymName: gym.approvedName ?? gym.name };
}
