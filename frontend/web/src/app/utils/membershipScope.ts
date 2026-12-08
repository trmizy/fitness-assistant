/**
 * Membership cấp BRAND: gói mua ở chi nhánh nào của thương hiệu cũng dùng được ở mọi chi nhánh của thương hiệu đó (check-in,
 * khiếu nại, đánh giá — gym-service membershipUsableAtGymWhere). Hai hàm dưới đây phản chiếu đúng quy tắc máy chủ để UI chỉ
 * hiện form đánh giá / nút báo cáo khi máy chủ sẽ nhận; máy chủ vẫn là nơi quyết định.
 *
 * `brandId` của dòng membership đến từ GET /me/gym-memberships; `gymBrandId` là brandId của chi nhánh đang xem. Chi nhánh
 * không thuộc brand nào (dữ liệu cũ) chỉ khớp gói mua ngay tại nó.
 */
export interface MembershipScopeRow {
  gymId: string;
  brandId?: string | null;
  status: string;
  endDate?: string | null;
}

export function membershipUsableAtGym(m: MembershipScopeRow, gymId: string, gymBrandId?: string | null): boolean {
  return m.gymId === gymId || (!!gymBrandId && m.brandId === gymBrandId);
}

/** Đánh giá: gói đã trả (ACTIVE hoặc đã hết hạn), không có cửa sổ ngày — như reviewService.submit. */
export function canReviewAtGym(memberships: readonly MembershipScopeRow[], gymId: string, gymBrandId?: string | null): boolean {
  return memberships.some((m) => ["ACTIVE", "EXPIRED"].includes(String(m.status)) && membershipUsableAtGym(m, gymId, gymBrandId));
}

const REPORT_WINDOW_DAYS = 30;

/** Báo cáo vấn đề: ACTIVE, hoặc EXPIRED trong 30 ngày gần đây — như complaintService.submitAsMember. */
export function canReportAtGym(memberships: readonly MembershipScopeRow[], gymId: string, gymBrandId?: string | null, now: Date = new Date()): boolean {
  return memberships.some((m) => {
    if (!membershipUsableAtGym(m, gymId, gymBrandId)) return false;
    if (m.status === "ACTIVE") return true;
    if (m.status !== "EXPIRED" || !m.endDate) return false;
    const end = Date.parse(m.endDate);
    return Number.isFinite(end) && (now.getTime() - end) / 86_400_000 <= REPORT_WINDOW_DAYS;
  });
}
