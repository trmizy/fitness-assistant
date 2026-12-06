import { gymBranchReviewRepository } from '../repositories/gym-branch-review.repository';
import { gymRepository } from '../repositories/gym.repository';
import { gymService } from './gym.service';
import { userClient } from '../clients/user.client';
import type { BranchReviewCategory } from '../generated/prisma';

function err(message: string, status: number) {
  return Object.assign(new Error(message), { status });
}

const ALL_CATEGORIES: BranchReviewCategory[] = ['BASIC_INFO', 'LOCATION', 'OPENING_HOURS', 'FACILITIES', 'PHOTOS', 'VERIFICATION', 'OTHER'];

const CATEGORY_LABEL: Record<BranchReviewCategory, string> = {
  BASIC_INFO: 'Thông tin cơ bản',
  LOCATION: 'Địa điểm',
  OPENING_HOURS: 'Giờ hoạt động',
  FACILITIES: 'Tiện ích & Dịch vụ',
  PHOTOS: 'Hình ảnh',
  VERIFICATION: 'Xác minh',
  OTHER: 'Khác',
};

const TOTAL_STEPS = 7;

/**
 * GYM_BRANCH_FORM_SPEC.md, Phase 4 — "Yêu cầu chỉnh sửa" theo nhóm trên lần nộp wizard đầu tiên của chi nhánh. Khác
 * gymService.requestChanges (chỉ tên/địa chỉ, cho lần đổi tên sau của chi nhánh ĐÃ duyệt) — xem doc của
 * GymBranchReviewIssue trong schema để biết đầy đủ lý do.
 */
export const gymBranchReviewService = {
  /**
   * Hành động admin: chỉ hợp lệ khi chi nhánh đang PENDING_REVIEW (lần nộp đầu chờ quyết định — cùng lựa chọn ba hướng
   * như trước, Duyệt/Từ chối/Yêu cầu chỉnh sửa, chỉ phong phú hơn setStatus('REJECTED') thô cho lựa chọn giữa). Đưa chi
   * nhánh về DRAFT để chủ gym dùng CHÍNH wizard đã thu dữ liệu của cả 7 bước mà sửa chỗ bị gắn cờ — GymManagePage.tsx
   * chưa có trình sửa tương đương cho giờ mở cửa/tiện nghi/ảnh/xác minh (đó là workspace sau duyệt của Phase 5), nên
   * wizard là nơi duy nhất sửa được hiện nay. wizardStep được đặt ở mức tối đa (7) thay vì về 1 — mọi bước đã từng tới
   * được (chủ gym đã nộp), khóa lại sẽ bắt bấm qua các bước không liên quan chỉ để tới bước bị gắn cờ.
   */
  async requestChanges(gymId: string, adminId: string, issues: { category: BranchReviewCategory; message: string }[]) {
    const gym = await gymRepository.findById(gymId);
    if (!gym) throw err('Gym not found', 404);
    if (gym.status !== 'PENDING_REVIEW') {
      throw err('Chỉ có thể yêu cầu chỉnh sửa khi hồ sơ đang chờ duyệt lần đầu', 409);
    }
    if (!Array.isArray(issues) || issues.length === 0) {
      throw err('Cần ít nhất một vấn đề cần chỉnh sửa', 400);
    }
    for (const issue of issues) {
      if (!ALL_CATEGORIES.includes(issue.category)) throw err(`Hạng mục không hợp lệ: ${issue.category}`, 400);
      if (!issue.message?.trim()) throw err('Mỗi vấn đề cần có nội dung mô tả', 400);
    }

    await gymBranchReviewRepository.createMany(
      gymId,
      adminId,
      issues.map((i) => ({ category: i.category, message: i.message.trim() })),
    );
    const updated = await gymRepository.update(gymId, { status: 'DRAFT', wizardStep: TOTAL_STEPS });

    const summary = issues.map((i) => `${CATEGORY_LABEL[i.category]}: ${i.message.trim()}`).join('; ');
    await userClient.notifyUser({
      userId: gym.ownerId,
      text: `Chi nhánh "${gym.name}" cần chỉnh sửa trước khi được duyệt — ${summary}`,
      eventType: 'GYM_BRANCH_CHANGES_REQUESTED',
      entityType: 'GYM_BRANCH',
      entityId: gymId,
    });

    return updated;
  },

  async listOpenForOwner(gymId: string, ownerId: string) {
    await gymService.getOwnedGym(gymId, ownerId);
    return gymBranchReviewRepository.listOpen(gymId);
  },

  listAllForAdmin(gymId: string) {
    return gymBranchReviewRepository.listAll(gymId);
  },
};
