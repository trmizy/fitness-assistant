import { gymHoursRepository } from '../repositories/gym-hours.repository';
import { gymService } from './gym.service';
import type { WeekDay, DayScheduleType } from '../generated/prisma';

function err(message: string, status: number) {
  return Object.assign(new Error(message), { status });
}

export const ALL_WEEK_DAYS: WeekDay[] = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'];

export interface DayInput {
  day: WeekDay;
  type: DayScheduleType;
  openMinute?: number | null;
  closeMinute?: number | null;
}

/**
 * GYM_BRANCH_FORM_SPEC.md, Phase 2 — Bước 3 "Giờ mở cửa". §74 liệt kê giờ mở cửa là SỬA TỰ DO kể cả sau khi chi nhánh
 * được duyệt (khác tên/địa chỉ), nên cố ý KHÔNG chỉ cho DRAFT như các trường khác của gym-draft.service.ts — một hàm
 * phục vụ cả wizard lẫn workspace chi nhánh sau duyệt, cùng phép kiểm quyền sở hữu (`gymService.getOwnedGym`) ở cả hai.
 */
export const gymHoursService = {
  /**
   * §18 — "luôn trả đủ 7 dòng, kể cả chưa từng đụng tới" (phản chiếu doc của partnerDiligenceService.listDocuments,
   * cùng lý do: caller không phải tự suy ra "thiếu dòng = ĐÓNG CỬA").
   */
  async getHours(gymId: string) {
    const rows = await gymHoursRepository.findByGym(gymId);
    const byDay = new Map(rows.map((r) => [r.day, r]));
    return ALL_WEEK_DAYS.map(
      (day) =>
        byDay.get(day) ?? { id: null, gymId, day, type: 'CLOSED' as DayScheduleType, openMinute: null, closeMinute: null },
    );
  },

  /**
   * §21 — mở < đóng mỗi ngày; §20 — chỉ một khoảng (không chia ca). Cố ý KHÔNG ép "ít nhất một ngày mở" ở đây — đó là
   * quy tắc chỉ lúc nộp (§21 nói "trước khi nộp"), chủ gym đang sửa được phép để mọi ngày đóng một lúc trong khi sắp
   * xếp lại.
   */
  validate(days: DayInput[]) {
    if (days.length !== 7) throw err('Cần đủ 7 ngày trong tuần', 400);
    const seen = new Set<string>();
    for (const d of days) {
      if (seen.has(d.day)) throw err(`Trùng ngày ${d.day}`, 400);
      seen.add(d.day);
      if (d.type === 'OPEN') {
        if (d.openMinute == null || d.closeMinute == null) {
          throw err(`${d.day}: cần giờ mở và giờ đóng cửa`, 400);
        }
        if (d.openMinute < 0 || d.openMinute > 1439 || d.closeMinute < 0 || d.closeMinute > 1439) {
          throw err(`${d.day}: giờ không hợp lệ`, 400);
        }
        if (d.openMinute >= d.closeMinute) {
          throw err(`${d.day}: giờ mở cửa phải trước giờ đóng cửa`, 400);
        }
      }
    }
  },

  async setHours(gymId: string, ownerId: string, days: DayInput[]) {
    await gymService.getOwnedGym(gymId, ownerId);
    this.validate(days);
    await gymHoursRepository.replaceAll(
      gymId,
      days.map((d) => ({
        day: d.day,
        type: d.type,
        openMinute: d.type === 'OPEN' ? d.openMinute! : null,
        closeMinute: d.type === 'OPEN' ? d.closeMinute! : null,
      })),
    );
    return this.getHours(gymId);
  },

  /** §21 — quy tắc duy nhất chỉ lúc nộp, gọi từ gymDraftService.submitForReview. */
  async assertReadyForSubmit(gymId: string) {
    const hours = await this.getHours(gymId);
    const hasAnyOpenDay = hours.some((h) => h.type === 'OPEN' || h.type === 'ALL_DAY');
    if (!hasAnyOpenDay) {
      throw err('Cần ít nhất một ngày mở cửa (hoặc mở 24 giờ) trước khi gửi duyệt', 400);
    }
  },
};
