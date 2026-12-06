import { prisma } from '../repositories/prisma';

/**
 * Hàng đợi công việc của admin — MỘT định nghĩa cho mỗi hàng đợi (bug B40).
 *
 * Trước module này cùng một từ mang nghĩa khác nhau trên các màn admin khác nhau:
 *   - "Hồ sơ chờ thẩm định" (trang Đối tác) đếm MỌI PROSPECT chưa bị từ chối — gồm cả người nộp còn đang điền wizard hoặc đã bị trả về chỉnh sửa — trong khi "Hồ sơ đối tác" (Duyệt) chỉ đếm hồ sơ đang chờ admin (IN_REVIEW). 9 so với 4 trên cùng dữ liệu.
 *   - "Tên thương hiệu chờ duyệt" đếm mọi pendingName khác null; màn kiểm duyệt chi nhánh bỏ qua pendingName bằng tên đã duyệt.
 *
 * Các định nghĩa dưới đây là nguồn duy nhất cho `partnerDiligenceService.queue()` và `.overviewStats()`:
 *
 *   applicationsAwaitingReview     hồ sơ tự đăng ký ĐÃ NỘP và CHƯA QUYẾT ĐỊNH   = verificationStatus IN_REVIEW
 *                                  (cùng số với GET /admin/partners/applications -> counts.IN_REVIEW)
 *   legacyProspectsAwaitingReview  PROSPECT do admin tạo, chưa bị từ chối và chưa được xác minh (luồng cấp tài khoản đã gỡ; giữ để các dòng đó không biến mất khỏi hàng đợi)
 *   applicationsWaitingApplicant   hồ sơ tự đăng ký bị trả về (NEEDS_INFO): LƯỢT của NGƯỜI NỘP, không phải của admin
 *   branchesFirstApproval          chi nhánh có status PENDING_REVIEW (duyệt lần đầu)
 *   branchRenames                  chi nhánh từng được APPROVED mà tên/địa chỉ đang chờ khác với bản đang hiển thị
 *   brandRenames                   brand có pendingName khác approvedName
 */
export interface AdminQueueCounts {
  applicationsAwaitingReview: number;
  legacyProspectsAwaitingReview: number;
  applicationsWaitingApplicant: number;
  branchesFirstApproval: number;
  branchRenames: number;
  brandRenames: number;
}

/** Tên chờ duyệt bằng tên đang hiển thị thì không phải một yêu cầu — cùng quy tắc với brandRenameQueue() của các app admin. */
export function isBrandRenameRequest(b: { pendingName: string | null; approvedName: string | null }): boolean {
  return !!b.pendingName && b.pendingName !== b.approvedName;
}

/**
 * Một yêu cầu đổi thật trên chi nhánh từng được duyệt: nó có tên đang hiển thị (`approvedName`), không phải lần duyệt
 * đầu hay bản nháp, và tên/địa chỉ đang chờ khác với thứ đang hiển thị. Chi nhánh DRAFT / duyệt lần đầu cũng mang
 * `pendingName` — đó là tên của wizard, không phải đổi tên. Cùng quy tắc với isRenameRequest() của các app admin.
 */
export function isBranchRenameRequest(g: {
  status: string;
  approvedName: string | null;
  pendingName: string | null;
  approvedAddress: string | null;
  pendingAddress: string | null;
  address: string | null;
}): boolean {
  if (g.status === 'PENDING_REVIEW' || g.status === 'DRAFT' || g.approvedName == null) return false;
  const nameChange = !!g.pendingName && g.pendingName !== g.approvedName;
  const addressChange = !!g.pendingAddress && g.pendingAddress !== (g.approvedAddress ?? g.address);
  return nameChange || addressChange;
}

export async function countAdminQueues(): Promise<AdminQueueCounts> {
  const [applicationsAwaitingReview, legacyProspectsAwaitingReview, applicationsWaitingApplicant, branchesFirstApproval, branchCandidates, brandCandidates] =
    await Promise.all([
      prisma.gymPartner.count({ where: { source: 'SELF_SERVICE', verificationStatus: 'IN_REVIEW' } }),
      prisma.gymPartner.count({
        where: { source: 'ADMIN_CREATED', status: 'PROSPECT', rejectedAt: null, verificationStatus: { in: ['NOT_VERIFIED', 'IN_REVIEW'] } },
      }),
      prisma.gymPartner.count({ where: { source: 'SELF_SERVICE', verificationStatus: 'NEEDS_INFO' } }),
      prisma.gym.count({ where: { status: 'PENDING_REVIEW' } }),
      prisma.gym.findMany({
        where: {
          status: { notIn: ['PENDING_REVIEW', 'DRAFT'] },
          approvedName: { not: null },
          OR: [{ pendingName: { not: null } }, { pendingAddress: { not: null } }],
        },
        select: { status: true, approvedName: true, pendingName: true, approvedAddress: true, pendingAddress: true, address: true },
      }),
      prisma.gymBrand.findMany({ where: { pendingName: { not: null } }, select: { pendingName: true, approvedName: true } }),
    ]);

  return {
    applicationsAwaitingReview,
    legacyProspectsAwaitingReview,
    applicationsWaitingApplicant,
    branchesFirstApproval,
    branchRenames: branchCandidates.filter(isBranchRenameRequest).length,
    brandRenames: brandCandidates.filter(isBrandRenameRequest).length,
  };
}
