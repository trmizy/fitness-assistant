import { logger } from '@gym-coach/shared';
import { complaintRepository } from '../repositories/complaint.repository';
import { membershipRepository } from '../repositories/membership.repository';
import { gymRepository } from '../repositories/gym.repository';
import { partnerRepository } from '../repositories/partner.repository';
import { userClient } from '../clients/user.client';
import { prisma } from '../repositories/prisma';
import { assertRealAdmin } from './complaint-case/case.service';
import { COMPLAINT_ISSUE_TYPES, COMPLAINT_SOURCES, COMPLAINT_STATUSES } from './complaint-case/schemas';
import type { ComplaintSource, ComplaintIssueType, ComplaintStatus } from '../generated/prisma';
import { assertNotSynthetic, syntheticNotTransactableError } from './synthetic-guard';

function err(message: string, status: number, code?: string) {
  return Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
}

/** F7 (hợp đồng Dispute V2.1): giá trị enum được kiểm ở đây và trả 400, không bao giờ là 500 từ Prisma. */
function assertOneOf<T extends string>(value: unknown, allowed: readonly T[], what: string): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw err(`${what} không hợp lệ (chấp nhận: ${allowed.join(', ')})`, 400, 'INVALID_INPUT');
  }
  return value as T;
}

/**
 * GYM_MANAGEMENT master spec, Phase 5 — "chỉ hội viên có gói còn hiệu lực hoặc vừa hết hạn trong 30 ngày" (đã xác nhận
 * với người dùng).
 */
const ELIGIBILITY_WINDOW_DAYS = 30;
const MAX_PHOTOS = 5;

async function resolvePartnerId(ownerId: string): Promise<string | null> {
  const account = await partnerRepository.findAccountByUserId(ownerId);
  return account?.partnerId ?? null;
}

export const complaintService = {
  /**
   * Lần gửi "Báo cáo vấn đề" của chính client — luôn có source MEMBER_REPORT, luôn mang reporterUserId (xem doc của
   * schema.prisma: "không có khiếu nại ẩn danh").
   */
  async submitAsMember(
    gymId: string,
    clientId: string,
    data: { issueType: ComplaintIssueType; description: string; photoTokens?: string[] },
  ) {
    assertOneOf(data.issueType, COMPLAINT_ISSUE_TYPES, 'Nhóm vấn đề');
    if (!data.description?.trim()) throw err('Vui lòng mô tả vấn đề', 400);
    if (data.photoTokens && data.photoTokens.length > MAX_PHOTOS) {
      throw err(`Tối đa ${MAX_PHOTOS} ảnh`, 400);
    }

    const gym = await gymRepository.findById(gymId);
    if (!gym) throw err('Không tìm thấy phòng gym', 404);
    assertNotSynthetic(gym);

    const eligible = await membershipRepository.hasRecentOrActiveMembership(clientId, gym, ELIGIBILITY_WINDOW_DAYS);
    if (!eligible) {
      if (await membershipRepository.hasRecentOrActiveMembership(clientId, gym, ELIGIBILITY_WINDOW_DAYS, 'SYNTHETIC')) {
        throw syntheticNotTransactableError();
      }
      throw err('Chỉ hội viên đang có gói hoặc vừa hết hạn trong 30 ngày mới báo cáo được vấn đề tại chi nhánh này', 403);
    }

    const partnerId = await resolvePartnerId(gym.ownerId);

    return complaintRepository.create({
      gymId,
      partnerId,
      source: 'MEMBER_REPORT',
      issueType: data.issueType,
      reporterUserId: clientId,
      description: data.description.trim(),
      photoTokens: data.photoTokens ?? [],
    });
  },

  /**
   * Mục nhập thủ công của chính admin — cho mọi thứ họ biết qua kênh khác (điện thoại, email, partner tự khai).
   * `source` là cách admin tự phân loại họ biết bằng cách nào; thực tế không bao giờ là 'MEMBER_REPORT' ở đây (giá trị
   * đó dành cho endpoint của chính client) nhưng không bị chặn về mặt kỹ thuật, vì admin chép lại cuộc gọi của một hội
   * viên VỐN LÀ báo cáo của hội viên theo nguồn gốc.
   */
  async createByAdmin(
    adminId: string,
    data: {
      gymId: string;
      source: ComplaintSource;
      issueType: ComplaintIssueType;
      description: string;
      photoTokens?: string[];
      reporterUserId?: string | null;
      assignedAdminId?: string | null;
    },
  ) {
    assertOneOf(data.source, COMPLAINT_SOURCES, 'Nguồn khiếu nại');
    assertOneOf(data.issueType, COMPLAINT_ISSUE_TYPES, 'Nhóm vấn đề');
    if (!data.description?.trim()) throw err('Vui lòng mô tả vấn đề', 400);
    if (data.photoTokens && data.photoTokens.length > MAX_PHOTOS) {
      throw err(`Tối đa ${MAX_PHOTOS} ảnh`, 400);
    }
    if (data.assignedAdminId) await assertRealAdmin(data.assignedAdminId);

    const gym = await gymRepository.findById(data.gymId);
    if (!gym) throw err('Không tìm thấy phòng gym', 404);

    const partnerId = await resolvePartnerId(gym.ownerId);

    logger.info(`[Complaint] ${adminId} ghi nhận khiếu nại thủ công (${data.source}) cho gym ${data.gymId}`);
    return complaintRepository.create({
      gymId: data.gymId,
      partnerId,
      source: data.source,
      issueType: data.issueType,
      reporterUserId: data.reporterUserId ?? null,
      description: data.description.trim(),
      photoTokens: data.photoTokens ?? [],
      assignedAdminId: data.assignedAdminId ?? null,
    });
  },

  queue(status?: ComplaintStatus) {
    if (status !== undefined) assertOneOf(status, COMPLAINT_STATUSES, 'Trạng thái');
    return complaintRepository.listAll(status);
  },

  /**
   * R-18: hàng đợi H1 với phân trang TÙY CHỌN. Không có limit / offset = hành vi cũ (tất cả, cùng một mảng). `limit`
   * 1..200 và `offset` >= 0 được kiểm (400 INVALID_INPUT). Mảng vẫn nằm trong `data`; tổng số đi kèm bên cạnh, nên
   * client cũ bỏ qua `meta` vẫn chạy.
   */
  async queuePaged(status: ComplaintStatus | undefined, rawLimit: unknown, rawOffset: unknown) {
    if (status !== undefined) assertOneOf(status, COMPLAINT_STATUSES, 'Trạng thái');
    const num = (v: unknown, name: string, min: number, max: number): number | undefined => {
      if (v === undefined) return undefined;
      const n = typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : NaN;
      if (!Number.isInteger(n) || n < min || n > max) throw err(`${name} phải là số nguyên từ ${min} đến ${max}`, 400, 'INVALID_INPUT');
      return n;
    };
    const limit = num(rawLimit, 'limit', 1, 200);
    const offset = num(rawOffset, 'offset', 0, 1_000_000);
    const [items, total] = await Promise.all([complaintRepository.listAll(status, { limit, offset }), complaintRepository.count(status)]);
    return { items, meta: { total, limit: limit ?? null, offset: offset ?? 0 } };
  },

  listForPartner(partnerId: string) {
    return complaintRepository.listForPartner(partnerId);
  },

  /**
   * "Báo cáo của tôi": CHỈ báo cáo của chính người gọi (lọc theo reporterUserId lấy từ token), kèm phản hồi của admin và tên chi nhánh.
   * Id nội bộ của admin (assignedAdminId, resolvedBy) và partnerId không trả cho hội viên.
   */
  async listMine(reporterUserId: string) {
    const rows = await complaintRepository.listForReporter(reporterUserId);
    const gymIds = [...new Set(rows.map((r) => r.gymId))];
    const gyms = gymIds.length ? await prisma.gym.findMany({ where: { id: { in: gymIds } }, select: { id: true, name: true } }) : [];
    const nameById = new Map(gyms.map((g) => [g.id, g.name]));
    return rows.map((r) => ({ ...r, assignedAdminId: null, resolvedBy: null, partnerId: null, gymName: nameById.get(r.gymId) ?? null }));
  },

  async getById(id: string) {
    const complaint = await complaintRepository.findById(id);
    if (!complaint) throw err('Không tìm thấy khiếu nại', 404);
    return complaint;
  },

  /**
   * Hành động đổi trạng thái duy nhất sau khi tạo, ngoài việc gán. RESOLVED cần một `adminResponse` — "khách... xem
   * phản hồi của admin" chỉ chạy nếu luôn có một cái để hiện khi đã giải quyết. Thông báo cho người báo cáo (nếu có)
   * khi RESOLVED — cố gắng hết sức, không bao giờ chặn chính việc giải quyết nếu lời gọi thông báo lỗi (xem
   * userClient.notifyUser).
   */
  async updateStatus(id: string, actorAdminId: string, data: { status: ComplaintStatus; adminResponse?: string }) {
    assertOneOf(data.status, COMPLAINT_STATUSES, 'Trạng thái');
    const complaint = await this.getById(id);
    if (complaint.status === 'RESOLVED') throw err('Khiếu nại này đã được xử lý xong', 409);
    // Dispute V2.1 Slice 3: khi khiếu nại đã có Case, nó chỉ RESOLVED được qua Case (bốn mắt + bên thực thi), không bao
    // giờ qua route trực tiếp này. Case bị REJECTED ở bước tiếp nhận (không nhận) thì trả khiếu nại về luồng cũ này.
    if (data.status === 'RESOLVED' && (await prisma.gymComplaintCase.findFirst({ where: { complaintId: id, status: { not: 'REJECTED_INTAKE' } }, select: { id: true } }))) {
      throw err('Khiếu nại này đang có hồ sơ xử lý nên chỉ được kết thúc qua hồ sơ', 409, 'CASE_REQUIRED');
    }

    if (data.status === 'RESOLVED' && !data.adminResponse?.trim()) {
      throw err('Cần ghi phản hồi khi đánh dấu đã xử lý xong', 400);
    }

    const updated = await complaintRepository.update(id, {
      status: data.status,
      adminResponse: data.adminResponse?.trim() || complaint.adminResponse,
      ...(data.status === 'RESOLVED' ? { resolvedAt: new Date(), resolvedBy: actorAdminId } : {}),
    });

    if (data.status === 'RESOLVED' && complaint.reporterUserId) {
      await userClient.notifyUser({
        userId: complaint.reporterUserId,
        text: 'Báo cáo vấn đề của bạn đã được xử lý — xem phản hồi từ Gymini.',
        eventType: 'GYM_COMPLAINT_RESOLVED',
        entityType: 'GYM_COMPLAINT',
        entityId: complaint.id,
        // Bấm thông báo mở thẳng mục "Báo cáo của tôi" ở trang Hội viên gym, cuộn tới đúng báo cáo (kèm phản hồi của Gymini).
        link: `/client/gym-memberships?report=${complaint.id}`,
      });
    }

    return updated;
  },

  async assignAdmin(id: string, assignedAdminId: string | null) {
    if (assignedAdminId !== null && (typeof assignedAdminId !== 'string' || !assignedAdminId.trim())) throw err('assignedAdminId không hợp lệ', 400, 'INVALID_INPUT');
    await this.getById(id);
    if (assignedAdminId !== null) await assertRealAdmin(assignedAdminId);
    return complaintRepository.update(id, { assignedAdminId });
  },
};
