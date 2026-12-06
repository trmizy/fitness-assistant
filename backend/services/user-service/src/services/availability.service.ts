import { DayOfWeek, Prisma, SessionStatus } from "../generated/prisma";
import { availabilityRepository } from "../repositories/availability.repository";
import { sessionRepository } from "../repositories/session.repository";
import { profileRepository, prisma } from "../repositories/profile.repository";
import { notificationService } from "./notification.service";
import { compensateNoShowMoney, recordNoShowIntent } from "./contract-payout.service";
import { resolveSessionOutcome } from "./session-outcome";
import { ptFaultClientMessage, readPtFaultMoney } from "./pt-fault-session-wording";
import { assertPtMayAct } from "./pt-restriction.service";
import { withRunningContract, CONTRACT_ENDED, CONTRACT_ENDING } from "./contract-lock";
import { BOOKING_LEAD_TIME_MS } from "./booking-policy";

function err(message: string, status: number) {
  return Object.assign(new Error(message), { status });
}

const DAY_MAP: Record<number, DayOfWeek> = {
  0: DayOfWeek.SUNDAY,
  1: DayOfWeek.MONDAY,
  2: DayOfWeek.TUESDAY,
  3: DayOfWeek.WEDNESDAY,
  4: DayOfWeek.THURSDAY,
  5: DayOfWeek.FRIDAY,
  6: DayOfWeek.SATURDAY,
};

const DAY_ORDER: Record<string, number> = {
  MONDAY: 1,
  TUESDAY: 2,
  WEDNESDAY: 3,
  THURSDAY: 4,
  FRIDAY: 5,
  SATURDAY: 6,
  SUNDAY: 7,
};

// Normalize abbreviated or mixed-case day names from PTApplication to DayOfWeek enum values.
const DAY_NAME_NORMALIZE: Record<string, DayOfWeek> = {
  MONDAY: DayOfWeek.MONDAY,
  Monday: DayOfWeek.MONDAY,
  Mon: DayOfWeek.MONDAY,
  TUESDAY: DayOfWeek.TUESDAY,
  Tuesday: DayOfWeek.TUESDAY,
  Tue: DayOfWeek.TUESDAY,
  WEDNESDAY: DayOfWeek.WEDNESDAY,
  Wednesday: DayOfWeek.WEDNESDAY,
  Wed: DayOfWeek.WEDNESDAY,
  THURSDAY: DayOfWeek.THURSDAY,
  Thursday: DayOfWeek.THURSDAY,
  Thu: DayOfWeek.THURSDAY,
  FRIDAY: DayOfWeek.FRIDAY,
  Friday: DayOfWeek.FRIDAY,
  Fri: DayOfWeek.FRIDAY,
  SATURDAY: DayOfWeek.SATURDAY,
  Saturday: DayOfWeek.SATURDAY,
  Sat: DayOfWeek.SATURDAY,
  SUNDAY: DayOfWeek.SUNDAY,
  Sunday: DayOfWeek.SUNDAY,
  Sun: DayOfWeek.SUNDAY,
};

function timeToMinutes(time: string): number {
  const [hours, minutes] = time.split(":").map(Number);
  return hours * 60 + minutes;
}

function minutesToTime(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

/**
 * "YYYY-MM-DD" theo múi giờ của tiến trình, mà container đặt là Asia/Ho_Chi_Minh.
 *
 * Trước đây dùng `toISOString().slice(0, 10)` và sai ở phía đông Greenwich: nửa đêm địa phương ngày 12 là 17:00 UTC ngày 11, nên ngày vòng lặp đang đi và ngày mà một buổi đã đặt được khoá không bao giờ khớp.
 * Slot đã đặt và ngày nghỉ vì thế không bao giờ bị trừ: con số chỉ là "mọi slot PT công bố". Mọi phép so sánh một ngày theo giờ treo tường phải đọc cùng đồng hồ mà `getDay()` và `getHours()` đọc.
 */
function localDateKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export interface SlotAvailabilityRow {
  ptUserId: string;
  dayOfWeek: DayOfWeek;
  startTime: string;
  endTime: string;
  isActive: boolean;
}
export interface SlotExceptionRow {
  ptUserId: string;
  date: Date;
}
export interface SlotBookedRow {
  ptUserId: string;
  scheduledStartAt: Date;
}

/**
 * Phép tính slot thuần, với DB đã đọc xong.
 *
 * Tách khỏi countAvailableSlotsForPTs để test được trên các dòng cố định: con số này quyết định cảnh báo mua mà client thấy, và trước khi được test cố định nó lặng lẽ bỏ qua mọi lịch đặt và ngày nghỉ.
 */
/**
 * Các dòng đã đặt cho lịch của các PT, đọc từ CẢ HAI vai: buổi mà PT DẠY (`ptUserId`) và buổi mà cùng người đó THAM GIA như client (`clientUserId`), chỉ REQUESTED/CONFIRMED. Trainer cũng tập như client là một người với một đồng hồ
 * (đường đặt lịch đã từ chối chồng lấn), nên đếm slot trống mà bỏ qua giờ ở vai client sẽ chào những giờ mà đặt lịch rồi từ chối. Mỗi dòng được khoá theo PT mà lịch của họ bị chặn.
 * (Cùng bộ lọc với sessionRepository.findBookedByPTsAndRange cộng vai client; giữ ở đây để hàm repository dùng chung không đổi.)
 */
export async function findBookedAsPtOrClient(
  ptUserIds: string[],
  from: Date,
  to: Date,
): Promise<{ ptUserId: string; scheduledStartAt: Date }[]> {
  if (ptUserIds.length === 0) return [];
  const wanted = new Set(ptUserIds);
  const rows = await prisma.session.findMany({
    where: {
      OR: [{ ptUserId: { in: ptUserIds } }, { clientUserId: { in: ptUserIds } }],
      status: { in: [SessionStatus.REQUESTED, SessionStatus.CONFIRMED] },
      scheduledStartAt: { gte: from },
      scheduledEndAt: { lte: to },
    },
    select: { ptUserId: true, clientUserId: true, scheduledStartAt: true },
  });
  const out: { ptUserId: string; scheduledStartAt: Date }[] = [];
  for (const r of rows) {
    if (wanted.has(r.ptUserId)) out.push({ ptUserId: r.ptUserId, scheduledStartAt: r.scheduledStartAt });
    if (wanted.has(r.clientUserId)) out.push({ ptUserId: r.clientUserId, scheduledStartAt: r.scheduledStartAt });
  }
  return out;
}

export function countSlotsFromRows(input: {
  ptUserIds: string[];
  availabilities: SlotAvailabilityRow[];
  exceptions: SlotExceptionRow[];
  bookedSessions: SlotBookedRow[];
  fromDate: Date;
  toDate: Date;
  sessionDurationMinutes: number;
}): Record<string, number> {
  const { ptUserIds, availabilities, exceptions, bookedSessions, fromDate, toDate, sessionDurationMinutes } = input;

  // ptUserId -> set of local date strings the PT is unavailable
  const exceptionsByPT: Record<string, Set<string>> = {};
  for (const ex of exceptions) {
    if (!exceptionsByPT[ex.ptUserId]) exceptionsByPT[ex.ptUserId] = new Set();
    exceptionsByPT[ex.ptUserId].add(localDateKey(new Date(ex.date)));
  }

  // ptUserId -> set of "HH:MM@YYYY-MM-DD" already taken
  const bookedByPT: Record<string, Set<string>> = {};
  for (const s of bookedSessions) {
    if (!bookedByPT[s.ptUserId]) bookedByPT[s.ptUserId] = new Set();
    const start = new Date(s.scheduledStartAt);
    const h = String(start.getHours()).padStart(2, "0");
    const m = String(start.getMinutes()).padStart(2, "0");
    bookedByPT[s.ptUserId].add(`${h}:${m}@${localDateKey(start)}`);
  }

  const availByPT: Record<string, SlotAvailabilityRow[]> = {};
  for (const a of availabilities) {
    if (!availByPT[a.ptUserId]) availByPT[a.ptUserId] = [];
    availByPT[a.ptUserId].push(a);
  }

  const result: Record<string, number> = {};

  for (const ptUserId of ptUserIds) {
    const ptAvail = availByPT[ptUserId] ?? [];
    const ptExceptions = exceptionsByPT[ptUserId] ?? new Set<string>();
    const ptBooked = bookedByPT[ptUserId] ?? new Set<string>();

    let slotCount = 0;
    const current = new Date(fromDate);
    while (current <= toDate) {
      const dateStr = localDateKey(current);
      const dayOfWeek = DAY_MAP[current.getDay()];

      if (!ptExceptions.has(dateStr)) {
        const blocks = ptAvail.filter((a) => a.dayOfWeek === dayOfWeek && a.isActive);
        for (const block of blocks) {
          let cur = timeToMinutes(block.startTime);
          const end = timeToMinutes(block.endTime);
          while (cur + sessionDurationMinutes <= end) {
            if (!ptBooked.has(`${minutesToTime(cur)}@${dateStr}`)) slotCount++;
            cur += sessionDurationMinutes;
          }
        }
      }

      current.setDate(current.getDate() + 1);
    }

    result[ptUserId] = slotCount;
  }

  return result;
}

/**
 * Slot đặt được GẦN NHẤT, thay vì một con số đếm. Đi cùng phép tính theo ngày, theo block như countSlotsFromRows và dừng ở chỗ trống đầu tiên: dùng để nói với client "PT kín lịch tuần này, nhưng có chỗ ngày 14" thay vì
 * một cảnh báo ít lịch trống trơ trọi không có bước tiếp theo.
 *
 * Tách thành hàm thuần cùng lý do như countSlotsFromRows: phép tính ngày/giờ đúng là loại lặng lẽ hỏng (xem lỗi múi giờ đã sửa ở trên) và đáng có test trên dòng cố định, chứ không phải "UI trông đúng một lần".
 */
export function findEarliestSlotFromRows(input: {
  ptUserId: string;
  availabilities: SlotAvailabilityRow[];
  exceptions: SlotExceptionRow[];
  bookedSessions: SlotBookedRow[];
  fromDate: Date;
  toDate: Date;
  sessionDurationMinutes: number;
}): { date: string; startTime: string } | null {
  const { ptUserId, availabilities, exceptions, bookedSessions, fromDate, toDate, sessionDurationMinutes } = input;

  const exceptionDates = new Set(
    exceptions.filter((e) => e.ptUserId === ptUserId).map((e) => localDateKey(new Date(e.date))),
  );

  const booked = new Set<string>();
  for (const s of bookedSessions) {
    if (s.ptUserId !== ptUserId) continue;
    const start = new Date(s.scheduledStartAt);
    const h = String(start.getHours()).padStart(2, "0");
    const m = String(start.getMinutes()).padStart(2, "0");
    booked.add(`${h}:${m}@${localDateKey(start)}`);
  }

  const ptAvail = availabilities.filter((a) => a.ptUserId === ptUserId && a.isActive);

  const current = new Date(fromDate);
  while (current <= toDate) {
    const dateStr = localDateKey(current);
    if (!exceptionDates.has(dateStr)) {
      const dayOfWeek = DAY_MAP[current.getDay()];
      // Một ngày có thể có nhiều block (vd sáng + tối); kiểm theo thứ tự giờ bắt đầu để "sớm nhất" thật sự là sớm nhất, không phải cái khai báo trước.
      const blocks = ptAvail
        .filter((a) => a.dayOfWeek === dayOfWeek)
        .sort((a, b) => timeToMinutes(a.startTime) - timeToMinutes(b.startTime));
      for (const block of blocks) {
        let cur = timeToMinutes(block.startTime);
        const end = timeToMinutes(block.endTime);
        while (cur + sessionDurationMinutes <= end) {
          const slotKey = `${minutesToTime(cur)}@${dateStr}`;
          if (!booked.has(slotKey)) {
            return { date: dateStr, startTime: minutesToTime(cur) };
          }
          cur += sessionDurationMinutes;
        }
      }
    }
    current.setDate(current.getDate() + 1);
  }

  return null;
}

/** HH:MM, 00:00-23:59. */
const AVAILABILITY_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export const availabilityService = {
  // Validate blocks: no overlap, startTime < endTime
  validateAvailabilityBlocks(
    slots: { dayOfWeek: string; startTime: string; endTime: string }[],
  ) {
    // Group by day
    const dayGroups: Record<string, typeof slots> = {};
    for (const slot of slots) {
      if (!DAY_ORDER[slot.dayOfWeek])
        throw err(`Invalid day: ${slot.dayOfWeek}`, 400);
      // N13B-04: a real clock time, 00:00-23:59 (the old \d{2}:\d{2} accepted "25:00" and "99:99").
      if (
        typeof slot.startTime !== "string" ||
        typeof slot.endTime !== "string" ||
        !AVAILABILITY_TIME_RE.test(slot.startTime) ||
        !AVAILABILITY_TIME_RE.test(slot.endTime)
      ) {
        throw err("Giờ phải đúng định dạng HH:MM trong khoảng 00:00 đến 23:59", 400);
      }
      if (slot.startTime >= slot.endTime) {
        throw err(
          `Giờ kết thúc phải sau giờ bắt đầu (${slot.dayOfWeek})`,
          400,
        );
      }
      if (!dayGroups[slot.dayOfWeek]) dayGroups[slot.dayOfWeek] = [];
      dayGroups[slot.dayOfWeek].push(slot);
    }

    // Check for overlaps in each day
    for (const day in dayGroups) {
      const sorted = [...dayGroups[day]].sort((a, b) =>
        a.startTime.localeCompare(b.startTime),
      );
      for (let i = 0; i < sorted.length - 1; i++) {
        if (sorted[i].endTime > sorted[i + 1].startTime) {
          throw err(
            `Overlapping blocks detected on ${day}: ${sorted[i].endTime} and ${sorted[i + 1].startTime}`,
            400,
          );
        }
      }
    }
  },

  // Get a PT's weekly availability
  async getAvailability(ptUserId: string) {
    return availabilityRepository.findByPT(ptUserId);
  },

  // Set (replace) a PT's weekly availability
  async setAvailability(
    ptUserId: string,
    slots: { dayOfWeek: string; startTime: string; endTime: string }[],
  ) {
    // DAY_NAME_NORMALIZE tồn tại chính vì bên gọi thật của chỗ này: saveDraft của pt_application.service.ts chuyển thẳng data.availabilityBlocks từ wizard ứng tuyển PT, mà ô chọn ngày của wizard dùng giá trị viết tắt "Mon".."Sun"
    // (xem dayOptions trong PTApplicationPage.tsx), không bao giờ tên đầy đủ của enum DayOfWeek. Không chuẩn hoá ở đây thì `DAY_ORDER[slot.dayOfWeek]` của validateAvailabilityBlocks luôn trượt với "Mon" và mọi lần lưu nháp
    // có block lịch rảnh đều ném "Invalid day: Mon"; bước này bắt buộc để nộp, nên từng khiến mọi đơn ứng tuyển PT mới không nộp được.
    const normalized = slots.map((s) => ({
      ...s,
      dayOfWeek: DAY_NAME_NORMALIZE[s.dayOfWeek] ?? s.dayOfWeek,
    }));
    this.validateAvailabilityBlocks(normalized);

    const typed = normalized.map((s) => ({
      dayOfWeek: s.dayOfWeek as DayOfWeek,
      startTime: s.startTime,
      endTime: s.endTime,
    }));

    await availabilityRepository.replaceAll(ptUserId, typed);
    const savedBlocks = await availabilityRepository.findByPT(ptUserId);

    // Find affected sessions (future sessions that no longer fit in the new availability)
    const futureSessions = await prisma.session.findMany({
      where: {
        ptUserId,
        scheduledStartAt: { gte: new Date() },
        status: { in: ["REQUESTED", "CONFIRMED"] },
      },
    });

    const affectedSessions = futureSessions.filter((session) => {
      const dayOfWeek = DAY_MAP[session.scheduledStartAt.getDay()];
      const startTime = `${String(session.scheduledStartAt.getHours()).padStart(2, "0")}:${String(session.scheduledStartAt.getMinutes()).padStart(2, "0")}`;
      const endTime = `${String(session.scheduledEndAt.getHours()).padStart(2, "0")}:${String(session.scheduledEndAt.getMinutes()).padStart(2, "0")}`;

      // Check if this session fits entirely within at least one of the new blocks
      const fits = typed.some(
        (b) =>
          b.dayOfWeek === dayOfWeek &&
          b.startTime <= startTime &&
          b.endTime >= endTime,
      );
      return !fits;
    });

    return { saved: true, savedBlocks, affectedSessions };
  },

  /**
   * @deprecated Dùng để seed một lần từ PTApplication sang PTAvailability. Đừng dùng cho luồng mới.
   */
  async seedInitialAvailability(ptUserId: string, force = false) {
    const application =
      await profileRepository.findPTApplicationByUserId(ptUserId);
    if (!application) return;

    // 1. Sync sessionDurationMinutes to UserProfile
    await prisma.userProfile.update({
      where: { userId: ptUserId },
      data: { sessionDurationMinutes: application.sessionDurationMinutes },
    });

    // 2. Check if PT already has availability records
    const existing = await availabilityRepository.findByPT(ptUserId);
    if (existing.length > 0 && !force) {
      return; // Already initialized, don't overwrite
    }

    // 3. Process blocks
    let blocks: any[] = [];
    if (application.availabilityBlocks) {
      blocks = application.availabilityBlocks as any[];
    } else {
      // Fallback for old/simple apps
      const days = application.availableDays || [];
      const start = application.availableFrom || "08:00";
      const end = application.availableUntil || "21:00";
      blocks = days.map((day) => ({
        dayOfWeek: day,
        startTime: start,
        endTime: end,
      }));
    }

    if (blocks.length > 0) {
      const typed = blocks
        .map((b) => {
          const day = DAY_NAME_NORMALIZE[b.dayOfWeek as string];
          if (!day) return null;
          return {
            dayOfWeek: day,
            startTime: b.startTime as string,
            endTime: b.endTime as string,
          };
        })
        .filter(
          (
            b,
          ): b is {
            dayOfWeek: DayOfWeek;
            startTime: string;
            endTime: string;
          } => b !== null,
        );
      if (typed.length > 0) {
        await availabilityRepository.replaceAll(ptUserId, typed);
      }
    }
  },

  // Get schedule exceptions (blocked dates)
  async getExceptions(ptUserId: string) {
    return availabilityRepository.findExceptions(ptUserId);
  },

  /** Block new bookings on a date, without changing any existing session or money flow. */
  async addPlanningException(ptUserId: string, dateStr: string, reason?: string) {
    await assertPtMayAct(ptUserId);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) throw err("Invalid date", 400);
    const date = new Date(`${dateStr}T00:00:00`);
    if (Number.isNaN(date.getTime()) || localDateKey(date) !== dateStr) throw err("Invalid date", 400);
    if (dateStr < localDateKey(new Date())) throw err("Cannot block a past date", 400);
    if (reason != null && (typeof reason !== "string" || reason.length > 200)) throw err("Invalid reason", 400);
    const dayStart = new Date(date);
    dayStart.setHours(0, 0, 0, 0);
    const dayEnd = new Date(date);
    dayEnd.setHours(23, 59, 59, 999);
    const existing = await availabilityRepository.findExceptions(ptUserId, dayStart, dayEnd);
    if (existing.length) return { exception: existing[0], affectedSessions: 0 };
    const exception = await availabilityRepository.addException(ptUserId, date, reason);
    return { exception, affectedSessions: 0 };
  },

  /**
   * Thêm một ngày bị chặn. Buổi nào đã nằm trên ngày đó không được lặng lẽ giữ nguyên trỏ vào một PT vừa tự đánh dấu không rảnh ngày đó:
   *   - CONFIRMED: PT là bên có lỗi, ở BẤT KỲ mức báo trước nào, giống một lần no-show: client được đền giá trị một buổi qua compensateNoShowMoney, buổi không tính vào hạn mức, và lý do được ghi trên chính buổi.
   *   - REQUESTED (chưa từng xác nhận): chưa cam kết gì nên chỉ huỷ, không đền, vì không có gì để hoàn.
   * Cả hai báo client bị ảnh hưởng kèm lý do của việc chặn.
   */
  async addException(ptUserId: string, dateStr: string, reason?: string) {
    // Chế độ hạn chế, ép cả ở đây lẫn ở route: chặn một ngày huỷ buổi và có thể đền client bằng tài khoản của PT, không bao giờ nên chạy cho PT bị đình chỉ.
    await assertPtMayAct(ptUserId);
    const date = new Date(dateStr);
    if (isNaN(date.getTime())) throw err("Invalid date", 400);
    const exception = await availabilityRepository.addException(ptUserId, date, reason);

    const dayStart = new Date(date);
    dayStart.setHours(0, 0, 0, 0);
    const dayEnd = new Date(date);
    dayEnd.setHours(23, 59, 59, 999);
    const conflicts = await sessionRepository.findConflictsByDate(ptUserId, dayStart, dayEnd);

    const reasonSuffix = reason ? `: ${reason}` : "";
    for (const session of conflicts) {
      if (session.status === SessionStatus.CONFIRMED) {
        // Đi qua ma trận chung (session-outcome.ts). PT chặn một ngày có buổi CONFIRMED LUÔN đền cho client (không còn ân hạn 24 giờ).
        // CAS trên trạng thái đã đọc (buổi mà việc kết thúc hợp đồng / client / sweep đã xử lý không bao giờ bị ghi đè, và khoản đền của nó không bị kích hoạt lần hai) và khoản đền là MỘT đoạn găng trên hợp đồng,
        // quyết định khi hợp đồng còn đang chạy. Hợp đồng đã kết thúc (hoặc kết thúc trong lúc việc chặn đang áp dụng) bị bỏ qua: các buổi của nó do việc kết thúc huỷ.
        let outcome: ReturnType<typeof resolveSessionOutcome>;
        let won = false;
        try {
          // CAS trạng thái và Ý ĐỊNH của khoản đền commit như một transaction ngắn; lời gọi payment-service được thực hiện sau khi nhả khoá (idempotent theo khoá của ý định).
          const decided = await withRunningContract(session.contractId, async (tx) => {
            const o = resolveSessionOutcome({ actor: "PT", event: "CANCEL" });
            const ok = await sessionRepository.transitionStatus(
              session.id,
              [session.status],
              o.sessionStatus,
              {
                sessionDeducted: o.clientQuotaEffect === "DEDUCT",
                ptNotes: `PT chặn lịch ngày này${reasonSuffix}`,
                // Ghi người huỷ nếu kết quả là CANCELLED (hiện không còn xảy ra với PT chặn ngày): đồng hồ "hợp đồng
                // nhàn rỗi" của khoản giữ lại PT tính buổi do chính PT huỷ là hoạt động.
                ...(o.sessionStatus === SessionStatus.CANCELLED ? { cancelledBy: ptUserId } : {}),
              },
              tx,
            );
            if (ok && o.clientCompensation) await recordNoShowIntent(tx, session.contractId, session.id);
            return { o, ok };
          });
          outcome = decided.o;
          won = decided.ok;
        } catch (e) {
          // Hợp đồng đã kết thúc, hoặc việc kết thúc đã ghi nhưng chưa xác nhận: các buổi của nó do việc kết thúc huỷ.
          const code = (e as { code?: string }).code;
          if (code === CONTRACT_ENDED || code === CONTRACT_ENDING) continue;
          throw e;
        }
        if (!won) continue;
        const moneyAnswer: unknown = outcome.clientCompensation
          ? await compensateNoShowMoney(session.contractId, session.id)
          : undefined;
        if (outcome.clientCompensation) {
          // Nếu khoản đền này là quyền lợi CUỐI CÙNG còn lại của hợp đồng thì hợp đồng cũng phải được kiểm hoàn thành tự nhiên ở đây (sau khoá: việc hoàn thành lấy nó). Import lazy để tránh vòng phụ thuộc (contract.service.ts đã import module này).
          const { contractService } = await import("./contract.service");
          await contractService.checkAndCompleteContract(session.contractId);
        }
        await notificationService
          .create({
            userId: session.clientUserId,
            text: outcome.clientCompensation
              ? ptFaultClientMessage(
                  `Huấn luyện viên đã chặn lịch ngày ${dateStr}${reasonSuffix}.`,
                  readPtFaultMoney(moneyAnswer),
                )
              // Không tới được kể từ quyết định ngày 20/11/2026 (PT chặn ngày luôn đền); giữ làm dự phòng an toàn.
              : `Huấn luyện viên đã chặn lịch ngày ${dateStr}${reasonSuffix}. Buổi tập của bạn không bị trừ — vui lòng đặt lại lịch mới.`,
            eventType: outcome.clientCompensation ? "SESSION_NO_SHOW_PT" : "SESSION_CANCELLED",
            entityType: "SESSION",
            entityId: session.id,
            link: outcome.clientCompensation ? "/client/wallet" : "/client/booking",
          })
          .catch(() => {});
      } else {
        const won = await sessionRepository.transitionStatus(session.id, [session.status], SessionStatus.CANCELLED, {
          ptNotes: `PT chặn lịch ngày này trước khi xác nhận${reasonSuffix}`,
          cancelledBy: ptUserId, // xem chú thích ở nhánh CONFIRMED bên trên
        });
        if (!won) continue;
        await notificationService
          .create({
            userId: session.clientUserId,
            text: `Huấn luyện viên đã chặn lịch ngày ${dateStr}${reasonSuffix}. Yêu cầu đặt lịch của bạn đã bị hủy — chưa được xác nhận nên không có khoản nào bị trừ.`,
            eventType: "SESSION_CANCELLED",
            entityType: "SESSION",
            entityId: session.id,
            link: "/client/booking",
          })
          .catch(() => {});
      }
    }

    return { exception, affectedSessions: conflicts.length };
  },

  // Remove a blocked date
  async removeException(id: string, ptUserId: string) {
    // Xoá một ngoại lệ không tồn tại (hoặc không phải của PT này) là 404, không phải thành công lặng lẽ.
    const removed = await availabilityRepository.removeException(id, ptUserId);
    if (!removed || removed.count === 0) throw err("Không tìm thấy ngày nghỉ", 404);
  },

  // Lấy các slot trống của một PT trong một ngày cụ thể. Sinh slot theo sessionDurationMinutes
  async getAvailableSlots(ptUserId: string, dateStr: string, bookableOnly = false, viewerUserId?: string) {
    const date = new Date(dateStr);
    if (isNaN(date.getTime())) throw err("Invalid date", 400);

    const dayOfWeek = DAY_MAP[date.getDay()];

    // 1. Get PT's session duration (source of truth is UserProfile)
    const profile = await profileRepository.findByUserId(ptUserId);
    const duration = profile?.sessionDurationMinutes || 60;

    // 2. Check if date is blocked
    const dayStart = new Date(date);
    dayStart.setHours(0, 0, 0, 0);
    const dayEnd = new Date(date);
    dayEnd.setHours(23, 59, 59, 999);

    const exceptions = await availabilityRepository.findExceptions(
      ptUserId,
      dayStart,
      dayEnd,
    );
    if (exceptions.length > 0) return [];

    // 3. Lấy lịch rảnh của PT cho thứ trong tuần này. Seed lười từ PTApplication nếu chưa có dòng nào (xử lý PT được duyệt trước khi có hệ thống PTAvailability, hoặc có tên ngày viết tắt trong PTApplication).
    let availability = await availabilityRepository.findByPT(ptUserId);
    if (availability.length === 0) {
      await this.seedInitialAvailability(ptUserId);
      availability = await availabilityRepository.findByPT(ptUserId);
    }
    const dayBlocks = availability.filter(
      (a) => a.dayOfWeek === dayOfWeek && a.isActive,
    );

    if (dayBlocks.length === 0) return [];

    // 4. Generate slots from availability blocks using session duration
    const allSlots: string[] = [];
    for (const block of dayBlocks) {
      let currentMinutes = timeToMinutes(block.startTime);
      const endMinutes = timeToMinutes(block.endTime);

      while (currentMinutes + duration <= endMinutes) {
        allSlots.push(minutesToTime(currentMinutes));
        currentMinutes += duration;
      }
    }

    // 5. Get existing sessions for this PT on this date to filter out booked slots
    const existingSessions = await sessionRepository.findBookingConflictsByDate(
      ptUserId,
      dayStart,
      dayEnd,
    );
    const bookedStarts = new Set<string>();

    for (const session of existingSessions) {
      // For simplicity in this phase, we map booked sessions back to 'HH:MM' start strings
      const h = String(session.scheduledStartAt.getHours()).padStart(2, "0");
      const m = String(session.scheduledStartAt.getMinutes()).padStart(2, "0");
      bookedStarts.add(`${h}:${m}`);
    }

    // Quy tắc phía client (giống bookSession): các buổi REQUESTED/CONFIRMED của chính người xem với PT bất kỳ cũng chặn một slot.
    const viewerSessions =
      bookableOnly && viewerUserId
        ? await sessionRepository.findClientBookingConflictsByDate(viewerUserId, dayStart, dayEnd)
        : [];

    return allSlots.filter((slot) => {
      if (bookedStarts.has(slot)) return false;
      if (!bookableOnly) return true;
      const start = new Date(`${dateStr}T${slot}:00`);
      if (start.getTime() - Date.now() < BOOKING_LEAD_TIME_MS) return false;
      const end = new Date(start.getTime() + duration * 60 * 1000);
      const overlaps = (session: { scheduledStartAt: Date; scheduledEndAt: Date }) =>
        start < session.scheduledEndAt && end > session.scheduledStartAt;
      return !existingSessions.some(overlaps) && !viewerSessions.some(overlaps);
    });
  },

  // ─── Đếm slot cho cảnh báo mua và hiển thị danh sách PT ─────────────
  //
  // SLOT_LOOKAHEAD_DAYS: cửa sổ nhìn trước dùng để ước lượng client đặt được bao nhiêu buổi trong thời gian gần. Chọn 4 tuần: đủ dài để cho tín hiệu có ý nghĩa, đủ ngắn để lịch PT còn khá ổn định.
  // Xuất ra thành hằng số để test ghim được mà không phải monkey-patch.
  SLOT_LOOKAHEAD_DAYS: 28,

  /**
   * Đếm slot trống theo lô cho nhiều PT trong một cửa sổ ngày. Lấy PTAvailability, PTScheduleException và Session bằng 3 truy vấn (không phải 3N), rồi tính mọi thứ trong bộ nhớ.
   *
   * Không có cache Redis. Ở quy mô hiện tại lô 3 truy vấn là đủ nhanh. Nếu profiling cho thấy khác thì có thể thêm cache ngắn hạn mà không đổi interface công khai (xem docs/pt-scheduling-and-discovery.md).
   */
  async countAvailableSlotsForPTs(
    ptUserIds: string[],
    fromDate: Date,
    toDate: Date,
    sessionDurationMinutes = 60,
  ): Promise<Record<string, number>> {
    if (ptUserIds.length === 0) return {};

    // Three batch queries — not 3N.
    const [availabilities, exceptions, bookedSessions] = await Promise.all([
      availabilityRepository.findByPTs(ptUserIds),
      availabilityRepository.findExceptionsByPTsAndRange(ptUserIds, fromDate, toDate),
      findBookedAsPtOrClient(ptUserIds, fromDate, toDate),
    ]);

    return countSlotsFromRows({
      ptUserIds,
      availabilities,
      exceptions,
      bookedSessions,
      fromDate,
      toDate,
      sessionDurationMinutes,
    });
  },

  /**
   * Cùng kết quả với countAvailableSlotsForPTs, nhưng đọc bằng MỘT câu SQL thay vì ba (danh sách / tìm kiếm PT: số câu lệnh mỗi request là một ngưỡng kế hoạch đã đo, và mỗi lần đi về đều xếp hàng trên pool Prisma khi đồng thời).
   * Bộ lọc dòng giống ba hàm tìm kiếm mà nó thay (availabilityRepository.findByPTs / findExceptionsByPTsAndRange, findBookedAsPtOrClient); timestamp là giờ treo tường UTC đúng như Prisma lưu.
   */
  async countAvailableSlotsForPTsOneQuery(
    ptUserIds: string[],
    fromDate: Date,
    toDate: Date,
    sessionDurationMinutes = 60,
  ): Promise<Record<string, number>> {
    if (ptUserIds.length === 0) return {};
    const fromIso = fromDate.toISOString();
    const toIso = toDate.toISOString();
    const iso = (col: string) => Prisma.raw(`to_char(${col}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);

    const rows = await prisma.$queryRaw<{ availabilities: any; exceptions: any; booked: any }[]>(Prisma.sql`
      SELECT
        (SELECT COALESCE(json_agg(json_build_object(
            'ptUserId', a.pt_user_id, 'dayOfWeek', a.day_of_week::text,
            'startTime', a.start_time, 'endTime', a.end_time, 'isActive', a.is_active)), '[]'::json)
           FROM pt_availability a
          WHERE a.pt_user_id = ANY(${ptUserIds}::text[]) AND a.is_active = true) AS availabilities,
        (SELECT COALESCE(json_agg(json_build_object(
            'ptUserId', e.pt_user_id, 'date', ${iso("e.date")})), '[]'::json)
           FROM pt_schedule_exceptions e
          WHERE e.pt_user_id = ANY(${ptUserIds}::text[])
            AND e.date >= ${fromIso}::timestamp AND e.date <= ${toIso}::timestamp) AS exceptions,
        (SELECT COALESCE(json_agg(json_build_object(
            'ptUserId', s.pt_user_id, 'scheduledStartAt', ${iso("s.scheduled_start_at")})), '[]'::json)
           FROM (
            -- the PT's own calendar: sessions they teach ...
            SELECT s.pt_user_id AS pt_user_id, s.scheduled_start_at
              FROM sessions s
             WHERE s.pt_user_id = ANY(${ptUserIds}::text[])
               AND s.status IN ('REQUESTED'::"SessionStatus", 'CONFIRMED'::"SessionStatus")
               AND s.scheduled_start_at >= ${fromIso}::timestamp
               AND s.scheduled_end_at <= ${toIso}::timestamp
            UNION ALL
            -- ... and sessions they attend as a client (one person, one clock; indexed by sessions_client_user_id_idx)
            SELECT s.client_user_id AS pt_user_id, s.scheduled_start_at
              FROM sessions s
             WHERE s.client_user_id = ANY(${ptUserIds}::text[])
               AND s.status IN ('REQUESTED'::"SessionStatus", 'CONFIRMED'::"SessionStatus")
               AND s.scheduled_start_at >= ${fromIso}::timestamp
               AND s.scheduled_end_at <= ${toIso}::timestamp
          ) s) AS booked
    `);
    const row = rows[0];

    return countSlotsFromRows({
      ptUserIds,
      availabilities: (row?.availabilities ?? []) as SlotAvailabilityRow[],
      exceptions: ((row?.exceptions ?? []) as { ptUserId: string; date: string }[]).map((e) => ({
        ptUserId: e.ptUserId,
        date: new Date(e.date),
      })),
      bookedSessions: ((row?.booked ?? []) as { ptUserId: string; scheduledStartAt: string }[]).map((s) => ({
        ptUserId: s.ptUserId,
        scheduledStartAt: new Date(s.scheduledStartAt),
      })),
      fromDate,
      toDate,
      sessionDurationMinutes,
    });
  },

  /**
   * Single-PT convenience wrapper — used in the contract request flow.
   */
  async countAvailableSlotsForPT(
    ptUserId: string,
    sessionDurationMinutes = 60,
    lookaheadDays?: number,
  ): Promise<number> {
    const days = lookaheadDays ?? this.SLOT_LOOKAHEAD_DAYS;
    const from = new Date();
    from.setHours(0, 0, 0, 0);
    const to = new Date(from);
    to.setDate(to.getDate() + days - 1);
    to.setHours(23, 59, 59, 999);
    const counts = await this.countAvailableSlotsForPTs([ptUserId], from, to, sessionDurationMinutes);
    return counts[ptUserId] ?? 0;
  },

  /**
   * Ngày/giờ gần nhất mà client thật sự đặt được PT này: phương án dự phòng mà cảnh báo ít lịch trống đưa ra thay vì để client tự đoán. Tìm trong cửa sổ rộng hơn phép đếm 28 ngày của cảnh báo mua (EARLIEST_SLOT_SEARCH_DAYS):
   * PT kín lịch bốn tuần tới vẫn có thể có chỗ năm tuần sau, và "không gợi ý gì" tệ hơn một gợi ý hơi ngoài cửa sổ nhìn trước thông thường. Trả null nếu thật sự không có chỗ nào trong cửa sổ đó.
   */
  EARLIEST_SLOT_SEARCH_DAYS: 60,

  async findEarliestAvailableSlot(
    ptUserId: string,
    sessionDurationMinutes = 60,
    searchDays?: number,
  ): Promise<{ date: string; startTime: string } | null> {
    const days = searchDays ?? this.EARLIEST_SLOT_SEARCH_DAYS;
    const from = new Date();
    from.setHours(0, 0, 0, 0);
    const to = new Date(from);
    to.setDate(to.getDate() + days - 1);
    to.setHours(23, 59, 59, 999);

    const [availabilities, exceptions, bookedSessions] = await Promise.all([
      availabilityRepository.findByPTs([ptUserId]),
      availabilityRepository.findExceptionsByPTsAndRange([ptUserId], from, to),
      findBookedAsPtOrClient([ptUserId], from, to),
    ]);

    return findEarliestSlotFromRows({
      ptUserId,
      availabilities,
      exceptions,
      bookedSessions,
      fromDate: from,
      toDate: to,
      sessionDurationMinutes,
    });
  },
};
