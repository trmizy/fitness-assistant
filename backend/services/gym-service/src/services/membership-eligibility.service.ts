import type { Prisma } from '../generated/prisma';
import { prisma } from '../repositories/prisma';
import { gymRepository } from '../repositories/gym.repository';
import { isGymAcceptingCheckin } from './checkin-gym-guard';

/**
 * Phase 3 / P3.1 — "client này có membership gym dùng được không?", chỉ đọc.
 *
 * MỘT định nghĩa của "active". `checkin.service.ts` (cửa vật lý) và API tra cứu nội bộ bên dưới đều gọi các predicate
 * trong file này, nên "vào cửa được" và "tính là hội viên cho hợp đồng PT" không thể lệch nhau. Một membership là
 * active khi TẤT CẢ đều đúng:
 *   - status là ACTIVE (EXPIRED / CANCELLED / PENDING_PAYMENT / PENDING_ISSUE không bao giờ tính; schema không có trạng thái đóng băng),
 *   - nó đã bắt đầu (gia hạn xếp chồng: membership đã trả mà ngày bắt đầu còn ở tương lai là UPCOMING, không phải active — được báo riêng trong `upcoming` và không bao giờ cho ai vào),
 *   - ngày kết thúc, nếu có, chưa qua (check-in lazy-expire dòng như vậy; tra cứu coi nó không active mà không ghi — module này không bao giờ thay đổi dữ liệu),
 *   - còn lượt, nếu có giới hạn lượt (giới hạn null = không giới hạn).
 *
 * Membership là cấp BRAND: gói thuộc một brand và membership mua ở bất kỳ chi nhánh nào đều dùng được ở mọi chi nhánh
 * của brand đó (membership.service.ts, doc của GymMembershipPlan). Gym không có brand thì không khớp gì (giống
 * check-in).
 *
 * Cố ý KHÔNG thuộc "active": status/operational status của chính chi nhánh (check-in còn yêu cầu chi nhánh được quét
 * phải APPROVED+OPEN — đó là chuyện của cửa, không phải chuyện client có là hội viên hay không) và cooldown chống quét
 * đúp.
 */

/** True khi có ngày kết thúc và đã nằm sau `now` (check-in: "lazy-expire"). */
export function hasPassedEndDate(endDate: Date | null | undefined, now: Date = new Date()): boolean {
  return endDate != null && endDate < now;
}

/** True khi membership không giới hạn lượt hoặc chưa dùng hết. */
export function hasVisitsLeft(totalVisits: number | null | undefined, usedVisits: number): boolean {
  return totalVisits == null || usedVisits < totalVisits;
}

/** True khi không có ngày bắt đầu (dòng cũ) hoặc nó không sau `now`. Gia hạn xếp chồng có ngày bắt đầu ở tương lai. */
export function hasStarted(startDate: Date | null | undefined, now: Date = new Date()): boolean {
  return startDate == null || startDate <= now;
}

/**
 * MỘT quy tắc "membership này dùng được ở chi nhánh này không" cho mọi thứ NGOÀI cửa check-in (khiếu nại / đánh giá của
 * hội viên, danh sách hoàn tiền khi đóng chi nhánh): membership thuộc cấp BRAND, nên nó dùng được ở chi nhánh X khi GÓI
 * của nó cùng brand với X — đúng điều kiện JOIN `gym_membership_plans.brand_id = gyms.brand_id` của
 * `lockMembershipForCheckIn` (checkin-core.ts), viết lại dưới dạng điều kiện Prisma. Chi nhánh không có brand (gym đơn lẻ
 * cũ) không thể có "chi nhánh khác của brand", nên dòng cũ mua ngay tại đó vẫn khớp theo `gymId` như trước (check-in
 * thì cố ý không khớp gì với gym không brand; hai nơi này chỉ khác nhau ở dòng dữ liệu cũ đó).
 */
export function membershipUsableAtGymWhere(gym: { id: string; brandId: string | null }): Prisma.GymMembershipContractWhereInput {
  return gym.brandId ? { plan: { brandId: gym.brandId } } : { gymId: gym.id };
}

/**
 * Dạng "một dòng đã nạp" của membershipUsableAtGymWhere: membership `m` (kèm brand của gói) có dùng được ở chi nhánh `gym`
 * không. Dùng cho các chỗ kiểm lại một membership cụ thể (hồ sơ khiếu nại gắn gói hội viên) — cùng quy tắc, không phải
 * quy tắc thứ hai: gym có brand -> gói cùng brand; gym không brand (dòng cũ) -> mua ngay tại gym đó.
 */
export function isMembershipUsableAtGym(m: { gymId: string; plan: { brandId: string } }, gym: { id: string; brandId: string | null }): boolean {
  return gym.brandId ? m.plan.brandId === gym.brandId : m.gymId === gym.id;
}

/**
 * Sau khi chi nhánh `gym` đóng vĩnh viễn, brand của nó còn chi nhánh nào mà hội viên vẫn dùng được không? "Dùng được" =
 * ĐÚNG định nghĩa của check-in (`isGymAcceptingCheckin`: APPROVED hoặc admin-SUSPENDED, và vận hành OPEN). Cố ý: chi nhánh
 * TEMPORARILY_CLOSED KHÔNG tính — hiện tại không ai vào cửa được ở đó và không có hạn mở lại chắc chắn (ngày dự kiến chỉ để
 * hiển thị); coi nó là "còn dùng được" sẽ bỏ rơi hội viên không check-in được ở đâu cả. Đổi lại danh sách hoàn tiền chỉ là
 * hàng đợi cho admin xét (không tự hoàn), nên nghiêng về phía có hội viên được xét hơn là bị bỏ sót.
 * Gym không brand: không có chi nhánh nào khác.
 */
export async function countOtherUsableBranches(gym: { id: string; brandId: string | null }): Promise<number> {
  if (!gym.brandId) return 0;
  const siblings = await gymRepository.findOtherBranchStatuses(gym.brandId, gym.id);
  return siblings.filter((g) => isGymAcceptingCheckin(g.status, g.operationalStatus)).length;
}

export interface MembershipActivityFields {
  status: string;
  startDate?: Date | null;
  endDate: Date | null;
  totalVisits: number | null;
  usedVisits: number;
}

export function isMembershipActive(m: MembershipActivityFields, now: Date = new Date()): boolean {
  return m.status === 'ACTIVE' && hasStarted(m.startDate, now) && !hasPassedEndDate(m.endDate, now) && hasVisitsLeft(m.totalVisits, m.usedVisits);
}

/** Đã trả (ACTIVE) nhưng kỳ chưa bắt đầu: gia hạn xếp chồng đang chờ sau membership hiện tại. */
export function isMembershipUpcoming(m: MembershipActivityFields, now: Date = new Date()): boolean {
  return m.status === 'ACTIVE' && !hasStarted(m.startDate, now) && !hasPassedEndDate(m.endDate, now) && hasVisitsLeft(m.totalVisits, m.usedVisits);
}

export interface ActiveMembershipInfo {
  membershipId: string;
  brandId: string;
  planId: string;
  planName: string;
  /** Chi nhánh mua nó — chỉ để ghi nhận nguồn; membership dùng được trong cả brand. */
  purchaseGymId: string;
  startDate: string | null;
  endDate: string | null;
  totalVisits: number | null;
  usedVisits: number;
}

export interface ActiveMembershipLookup {
  clientId: string;
  /** Nhắc lại chi nhánh được hỏi, khi tra cứu theo chi nhánh. */
  gymId: string | null;
  /** Brand mà câu trả lời nói về (suy ra từ chi nhánh); null khi không có brand nào áp dụng. */
  brandId: string | null;
  hasActiveMembership: boolean;
  /** Membership active mới nhất của phạm vi (cùng ưu tiên với check-in), hoặc null. */
  membership: ActiveMembershipInfo | null;
  /** Mọi membership active của phạm vi, mới nhất trước. */
  memberships: ActiveMembershipInfo[];
  /** Các membership đã trả của phạm vi mà kỳ chưa bắt đầu (gia hạn xếp chồng), bắt đầu sớm nhất trước. Không bao giờ tính là active. */
  upcoming: ActiveMembershipInfo[];
}

export type MembershipScope = { gymId?: string; brandId?: string };

function toInfo(row: {
  id: string;
  gymId: string;
  planId: string;
  startDate: Date | null;
  endDate: Date | null;
  totalVisits: number | null;
  usedVisits: number;
  plan: { name: string; brandId: string };
}): ActiveMembershipInfo {
  return {
    membershipId: row.id,
    brandId: row.plan.brandId,
    planId: row.planId,
    planName: row.plan.name,
    purchaseGymId: row.gymId,
    startDate: row.startDate ? row.startDate.toISOString() : null,
    endDate: row.endDate ? row.endDate.toISOString() : null,
    totalVisits: row.totalVisits,
    usedVisits: row.usedVisits,
  };
}

async function loadActiveAndUpcoming(
  clientId: string,
  brandId: string | null,
  now: Date,
): Promise<{ active: ActiveMembershipInfo[]; upcoming: ActiveMembershipInfo[] }> {
  const rows = await prisma.gymMembershipContract.findMany({
    where: { clientId, status: 'ACTIVE', ...(brandId ? { plan: { brandId } } : {}) },
    orderBy: { createdAt: 'desc' },
    select: {
      id: true,
      gymId: true,
      planId: true,
      status: true,
      startDate: true,
      endDate: true,
      totalVisits: true,
      usedVisits: true,
      plan: { select: { name: true, brandId: true } },
    },
  });
  const upcoming = rows
    .filter((r) => isMembershipUpcoming(r, now))
    .sort((a, b) => (a.startDate?.getTime() ?? 0) - (b.startDate?.getTime() ?? 0));
  return { active: rows.filter((r) => isMembershipActive(r, now)).map(toInfo), upcoming: upcoming.map(toInfo) };
}

async function loadActive(clientId: string, brandId: string | null, now: Date): Promise<ActiveMembershipInfo[]> {
  return (await loadActiveAndUpcoming(clientId, brandId, now)).active;
}

export const membershipEligibilityService = {
  /**
   * Các membership active của client, thu hẹp theo chi nhánh (-> brand của nó) hoặc theo brand. Ném lỗi status 404 khi
   * chi nhánh không tồn tại. Chi nhánh không có brand trả `hasActiveMembership: false` với `brandId: null`.
   */
  async lookup(clientId: string, scope: MembershipScope, now: Date = new Date()): Promise<ActiveMembershipLookup> {
    let gymId: string | null = null;
    let brandId: string | null = null;
    if (scope.gymId) {
      const gym = await prisma.gym.findUnique({ where: { id: scope.gymId }, select: { id: true, brandId: true } });
      if (!gym) throw Object.assign(new Error('GYM_NOT_FOUND'), { status: 404 });
      gymId = gym.id;
      brandId = gym.brandId;
      if (!brandId) {
        return { clientId, gymId, brandId: null, hasActiveMembership: false, membership: null, memberships: [], upcoming: [] };
      }
    } else if (scope.brandId) {
      brandId = scope.brandId;
    }
    const { active: memberships, upcoming } = await loadActiveAndUpcoming(clientId, brandId, now);
    return {
      clientId,
      gymId,
      brandId,
      hasActiveMembership: memberships.length > 0,
      membership: memberships[0] ?? null,
      memberships,
      upcoming,
    };
  },

  /**
   * Mọi chi nhánh client tập được nhờ một membership active: tất cả chi nhánh APPROVED của mọi brand mà họ có
   * membership active. Nuôi nhãn "cùng gym" của pt-discovery, so với địa điểm tập của PT (id chi nhánh).
   */
  async activeGymIds(clientId: string, now: Date = new Date()): Promise<string[]> {
    const active = await loadActive(clientId, null, now);
    const brandIds = [...new Set(active.map((m) => m.brandId))];
    if (brandIds.length === 0) return [];
    const gyms = await prisma.gym.findMany({
      where: { brandId: { in: brandIds }, status: 'APPROVED' },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    return gyms.map((g) => g.id);
  },
};
