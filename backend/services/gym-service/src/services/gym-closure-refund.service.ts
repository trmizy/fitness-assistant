import { membershipRepository } from '../repositories/membership.repository';
import { countOtherUsableBranches } from './membership-eligibility.service';

/**
 * Danh sách hoàn tiền "gym đóng cửa" khi một chi nhánh đóng VĨNH VIỄN (owner xác nhận ở closureImpact; admin xét ở
 * hàng đợi gym đã đóng vĩnh viễn). Chỉ là khả năng NHÌN THẤY — không có công thức hoàn tiền mới: tiền vẫn chỉ đi qua
 * membershipService.refundByAdmin (lý do GYM_CLOSED) cho từng membership, với mọi guard chống hoàn hai lần có sẵn.
 *
 * Membership thuộc cấp BRAND (gói bán bởi brand; check-in ở mọi chi nhánh của brand), nên "gym đóng cửa" chỉ là lý do
 * hoàn tiền khi hội viên KHÔNG còn chỗ nào để dùng gói:
 *   - brand còn chi nhánh khác mà hội viên check-in được (countOtherUsableBranches = cùng định nghĩa với check-in:
 *     APPROVED/SUSPENDED + OPEN) -> danh sách hoàn tiền RỖNG; hội viên cứ dùng ở chi nhánh còn lại, bất kể mua ở đâu;
 *   - không còn chi nhánh nào -> MỌI membership ACTIVE (REAL) của brand đều vào danh sách, bất kể mua ở chi nhánh nào
 *     (kể cả chi nhánh khác đã đóng từ trước hoặc đang đóng tạm).
 * Gym không có brand (gói đơn lẻ cũ): không có "chi nhánh khác", giữ phạm vi cũ là membership mua ngay tại gym đó.
 * Schema không có gói giới hạn một chi nhánh (GymMembershipPlan chỉ có brandId) nên không có nhánh "per-branch plan".
 */
export interface ClosureRefundScope {
  /** Brand còn chi nhánh khác hội viên dùng được -> không ai thuộc diện hoàn tiền vì lần đóng này. */
  brandStillOperating: boolean;
  otherUsableBranches: number;
  /** Membership ACTIVE (REAL) thuộc diện hoàn tiền "gym đóng cửa"; rỗng khi brand còn chi nhánh dùng được. */
  refundable: Awaited<ReturnType<typeof membershipRepository.findActiveByBrand>>;
  /** Khi brand còn chi nhánh dùng được: số membership ACTIVE của brand vẫn dùng được gói (để UI nói rõ). 0 khi không áp dụng. */
  membersKeepingAccess: number;
}

export async function closureRefundScope(gym: { id: string; brandId: string | null }): Promise<ClosureRefundScope> {
  const otherUsableBranches = await countOtherUsableBranches(gym);
  if (gym.brandId) {
    const brandActive = await membershipRepository.findActiveByBrand(gym.brandId);
    return otherUsableBranches > 0
      ? { brandStillOperating: true, otherUsableBranches, refundable: [], membersKeepingAccess: brandActive.length }
      : { brandStillOperating: false, otherUsableBranches: 0, refundable: brandActive, membersKeepingAccess: 0 };
  }
  const own = await membershipRepository.findActiveByGyms([gym.id]);
  return { brandStillOperating: false, otherUsableBranches: 0, refundable: own, membersKeepingAccess: 0 };
}
