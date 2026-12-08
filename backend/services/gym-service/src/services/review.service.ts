import { prisma } from '../repositories/prisma';
import { reviewRepository } from '../repositories/review.repository';
import { isGymPubliclyVisible } from './gym-public';
import { resolveDisplayNames } from './display-name.service';
import { reviewerLabel } from './reviewer-label';
import { assertNotSynthetic, syntheticNotTransactableError } from './synthetic-guard';
import { membershipUsableAtGymWhere } from './membership-eligibility.service';

function err(message: string, status: number, code?: string) {
  return Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
}

/** N09C-03: bình luận đánh giá là một ý kiến ngắn, không phải một tài liệu (form web áp cùng giới hạn). */
export const REVIEW_COMMENT_MAX = 1000;

/** Mỗi request tra tối đa chừng này tác giả (mỗi người một lần gọi auth-service); phần còn lại hiện "Hội viên". */
const NAME_LOOKUP_LIMIT = 50;

const round2 = (n: number) => Math.round(n * 100) / 100;

export const reviewService = {
  /**
   * Danh sách công khai. B45: trước đây trả dòng thô, tức user id (clientId) của mọi người đánh giá cho cả người chưa
   * đăng nhập. Nay mỗi đánh giá là { id, gymId, rating, comment, createdAt, updatedAt, reviewerName, isMine } — một
   * nhãn tác giả ngắn ("Phạm T.") và cờ `isMine` tính từ người gọi (tùy chọn). `clientId` CHỈ xuất hiện trên đánh giá
   * của chính người gọi (để app xây trước thay đổi này, vốn so clientId với user đang đăng nhập, vẫn tìm thấy đánh giá
   * "của họ").
   */
  async listForGym(gymId: string, viewerId?: string | null) {
    const [rows, agg] = await Promise.all([
      reviewRepository.listForGym(gymId),
      reviewRepository.aggregateForGym(gymId),
    ]);
    const names = await resolveDisplayNames(rows.slice(0, NAME_LOOKUP_LIMIT).map((r) => r.clientId), { max: NAME_LOOKUP_LIMIT });
    const reviews = rows.map((r) => {
      const isMine = !!viewerId && r.clientId === viewerId;
      return {
        id: r.id,
        gymId: r.gymId,
        rating: r.rating,
        comment: r.comment,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
        reviewerName: reviewerLabel(names.get(r.clientId)),
        isMine,
        ...(isMine ? { clientId: r.clientId } : {}),
      };
    });
    return { averageRating: round2(agg.averageRating), count: agg.count, reviews };
  },

  /**
   * Tạo/sửa đánh giá duy nhất của người gọi cho một gym. Điều kiện: client phải có ít nhất một membership ĐÃ TRẢ
   * (status ACTIVE hoặc EXPIRED) dùng được ở gym này — membership thuộc cấp brand nên mua ở BẤT KỲ chi nhánh nào của cùng
   * brand đều tính (membershipUsableAtGymWhere, cùng quy tắc với check-in); PENDING_PAYMENT không tính. Đánh giá vẫn
   * ghi cho đúng chi nhánh được đánh giá (một đánh giá / client / chi nhánh).
   */
  async submit(gymId: string, clientId: string, rating: number, comment?: string) {
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw err('Số sao phải là số nguyên từ 1 đến 5', 400, 'INVALID_RATING');
    if (comment !== undefined && comment !== null && typeof comment !== 'string') throw err('Nhận xét phải là văn bản', 400, 'INVALID_COMMENT');
    if (typeof comment === 'string' && comment.trim().length > REVIEW_COMMENT_MAX) {
      throw err(`Nhận xét tối đa ${REVIEW_COMMENT_MAX} ký tự`, 400, 'COMMENT_TOO_LONG');
    }

    // B46: đánh giá chỉ viết về chi nhánh đang mở cho công chúng — APPROVED và vận hành OPEN (và partner không bị ẩn).
    // Chi nhánh bị khóa / đóng / chưa duyệt từ chối nó.
    const gym = await prisma.gym.findUnique({ where: { id: gymId }, select: { id: true, brandId: true, dataOrigin: true } });
    if (!gym) throw err('Không tìm thấy phòng gym', 404, 'GYM_NOT_FOUND');
    assertNotSynthetic(gym);
    if (!(await isGymPubliclyVisible(gymId))) {
      throw err('Phòng gym hiện không nhận đánh giá (đang đóng cửa hoặc chưa hoạt động)', 409, 'GYM_NOT_ACCEPTING_REVIEWS');
    }

    const paid = await prisma.gymMembershipContract.findFirst({
      where: { clientId, ...membershipUsableAtGymWhere(gym), dataOrigin: 'REAL', status: { in: ['ACTIVE', 'EXPIRED'] } },
    });
    if (!paid) {
      const syntheticPaid = await prisma.gymMembershipContract.findFirst({
        where: { clientId, ...membershipUsableAtGymWhere(gym), dataOrigin: 'SYNTHETIC', status: { in: ['ACTIVE', 'EXPIRED'] } },
        select: { id: true },
      });
      if (syntheticPaid) throw syntheticNotTransactableError();
      throw err('NOT_A_MEMBER', 403);
    }

    // B46: báo cho caller lần gọi này tạo đánh giá mới (201) hay sửa đánh giá có sẵn (200).
    const existing = await reviewRepository.findOwn(gymId, clientId);
    const review = await reviewRepository.upsert(gymId, clientId, rating, comment?.trim() || null);
    return { review, created: !existing };
  },

  /** B46: xóa đánh giá không tồn tại là 404, không phải 200 lặng lẽ. */
  async remove(gymId: string, clientId: string) {
    const gym = await prisma.gym.findUnique({ where: { id: gymId }, select: { dataOrigin: true } });
    assertNotSynthetic(gym);
    const own = await reviewRepository.findOwn(gymId, clientId);
    if (own) assertNotSynthetic(own);
    const { count } = await reviewRepository.deleteOwn(gymId, clientId);
    if (count === 0) throw err('Bạn chưa có đánh giá nào cho phòng gym này', 404, 'REVIEW_NOT_FOUND');
    return { ok: true };
  },
};
