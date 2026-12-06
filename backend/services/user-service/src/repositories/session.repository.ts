import { ContractStatus, Prisma, SessionStatus } from "../generated/prisma";

const FINAL_STATUSES: ContractStatus[] = [ContractStatus.COMPLETED, ContractStatus.EXPIRED, ContractStatus.CANCELLED, ContractStatus.REJECTED];
import { prisma } from "./profile.repository";

/**
 * Mọi truy vấn bên dưới tham gia cuộc đua đặt lịch (đếm hạn mức, kiểm xung đột thời gian của PT, tạo buổi) có thể được gọi trên client thường (cách dùng bình thường không khoá ở nơi khác, vd kiểm BR-31 của confirmSession)
 * hoặc trên một `Prisma.TransactionClient` mở dưới advisory lock (withPtScheduleLock trong booking.service.ts). Truyền thêm tham số db tuỳ chọn, mặc định là client dùng chung, nghĩa là mỗi truy vấn chỉ có một bản cài đặt
 * dù ở cách nào: khoá chỉ quyết định connection NÀO chạy nó, không bao giờ là bản sao thứ hai của truy vấn.
 */
type Db = typeof prisma | Prisma.TransactionClient;

export const sessionRepository = {
  create: (
    data: {
      contractId: string;
      clientUserId: string;
      ptUserId: string;
      sessionMode?: string;
      scheduledStartAt: Date;
      scheduledEndAt: Date;
      location?: string;
      notes?: string;
    },
    db: Db = prisma,
  ) => db.session.create({ data: data as any }),

  findById: (id: string) =>
    prisma.session.findUnique({
      where: { id },
      include: { review: true, clientReview: true },
    }),

  /**
   * Buổi online dạng phòng mở: ghi lần ĐẦU TIÊN bên này vào phòng. Có điều kiện (`WHERE room<Side>JoinedAt IS NULL`) nên vào lại sau đó (rời và vào lại trong cửa sổ mở là được phép) không bao giờ ghi đè mốc ban đầu,
   * và hai request vào gần như đồng thời của cùng một bên không đua nhau ghi hai giờ khác nhau.
   */
  recordRoomJoin: (id: string, side: "pt" | "client") => {
    const field = side === "pt" ? "roomPtJoinedAt" : "roomClientJoinedAt";
    return prisma.session.updateMany({
      where: { id, [field]: null },
      data: { [field]: new Date() },
    });
  },

  /** Buổi online dạng phòng mở mà cửa sổ vừa đóng, vẫn CONFIRMED (chưa từng vào phòng, hoặc đã vào nhưng không ai gọi completeSession/markNoShow thủ công): đúng thứ sweep xử lý khi đóng phòng quét tới. */
  findConfirmedOnlineSessionsPastEnd: (before: Date, limit: number, excludePtUserIds: string[] = [], excludeContractIds: string[] = []) =>
    prisma.session.findMany({
      where: {
        status: SessionStatus.CONFIRMED,
        sessionMode: "ONLINE",
        scheduledEndAt: { lte: before },
        // Chỉ các buổi của hợp đồng ĐANG CHẠY. Buổi bị bỏ lại trên hợp đồng đã kết thúc không bao giờ được tới khoản đền no-show / đến muộn mà sweep này kích hoạt (việc kết thúc huỷ các buổi như vậy; đây là chốt cho phần sót lại cũ và cho khoảng trước khi huỷ).
        contract: { status: ContractStatus.ACTIVE },
        // Buổi của PT đang bị hạn chế không bao giờ được tự động giải quyết (không no-show, không kết quả tự động): không gì được quyết chống lại bên nào khi PT bị tạm dừng; chúng tiếp tục khi gỡ.
        ...(excludePtUserIds.length > 0 ? { ptUserId: { notIn: excludePtUserIds } } : {}),
        // Tương tự với hợp đồng bị tạm dừng riêng (hạn chế phạm vi CONTRACT): chỉ các buổi của hợp đồng đó.
        ...(excludeContractIds.length > 0 ? { contractId: { notIn: excludeContractIds } } : {}),
      },
      take: limit,
      orderBy: { scheduledEndAt: "asc" },
    }),

  findByContract: (contractId: string) =>
    prisma.session.findMany({
      where: { contractId },
      orderBy: { scheduledStartAt: "asc" },
      include: { review: true, clientReview: true },
    }),

  /** Các buổi của một hợp đồng còn ở một trong `statuses` (phần luồng gỡ khi khoá PT còn phải huỷ). */
  findByContractInStatuses: (contractId: string, statuses: SessionStatus[]) =>
    prisma.session.findMany({
      where: { contractId, status: { in: statuses } },
      select: { id: true, status: true, ptUserId: true, clientUserId: true, sessionMode: true, disputedAt: true },
      orderBy: { scheduledStartAt: "asc" },
    }),

  /** Các buổi sắp tới của một user. `as` tách hai lịch của một PT cũng tập như client: "pt" = chỉ buổi user DẠY, "client" = chỉ buổi user THAM GIA; bỏ trống = cả hai (dạng cũ). */
  findUpcomingByUser: (userId: string, as?: "pt" | "client") =>
    prisma.session.findMany({
      where: {
        ...(as === "pt"
          ? { ptUserId: userId }
          : as === "client"
            ? { clientUserId: userId }
            : { OR: [{ clientUserId: userId }, { ptUserId: userId }] }),
        // Lọc theo scheduledStartAt từng khiến buổi biến mất khỏi "Lịch của tôi"/"sắp tới" ngay khi tới giờ bắt đầu, dù buổi vẫn đang chạy (cửa sổ tham gia của buổi ONLINE còn mở lâu sau giờ bắt đầu,
        // xem call.policy.ts). Lọc theo giờ KẾT THÚC thì buổi ở trong danh sách suốt thời lượng, chỉ rơi ra khi thật sự đã qua.
        scheduledEndAt: { gte: new Date() },
        status: { in: [SessionStatus.REQUESTED, SessionStatus.CONFIRMED] },
      },
      orderBy: { scheduledStartAt: "asc" },
      include: {
        contract: true,
        // Money-flow plan 3.3: the accept/reject reschedule UI reads `s.rescheduleRequests`,
        // but this list never included it — the field was always undefined, so the buttons
        // silently never rendered for anyone. At most one PENDING request per session (VĐ4).
        rescheduleRequests: { where: { status: "PENDING" }, orderBy: { createdAt: "desc" }, take: 1 },
      },
    }),

  /**
   * N15B-06: a CONFIRMED session whose end has passed but that nobody has closed yet (the PT has not pressed "Hoàn thành"). It is NOT
   * in findUpcomingByUser (that list drops a session once its end passes), so the PT's schedule never showed it and the only way to
   * close it was the contract page. Only sessions of a RUNNING contract: completeSession refuses any other.
   */
  findAwaitingCompletionByPT: (ptUserId: string, now: Date = new Date()) =>
    prisma.session.findMany({
      where: {
        ptUserId,
        status: SessionStatus.CONFIRMED,
        scheduledEndAt: { lt: now },
        contract: { status: ContractStatus.ACTIVE },
      },
      orderBy: { scheduledStartAt: "desc" },
      include: { contract: true },
    }),

  updateStatus: (
    id: string,
    status: SessionStatus,
    extra?: Record<string, any>,
    db: Db = prisma,
  ) =>
    db.session.update({
      where: { id },
      data: { status, ...extra },
    }),

  /**
   * Compare-and-swap trên `sessionDeducted`: chuyển false -> true và báo lần gọi NÀY có phải bên đã chuyển không. Bộ lọc là thứ làm việc trừ hạn mức an toàn khi đồng thời: lần xác nhận thứ hai
   * (hoặc sweep auto-confirm đua với xác nhận thủ công) khớp 0 dòng và không được đụng bộ đếm hợp đồng.
   */
  claimDeduction: async (id: string): Promise<boolean> => {
    const { count } = await prisma.session.updateMany({
      where: { id, sessionDeducted: false },
      data: { sessionDeducted: true },
    });
    return count === 1;
  },

  /**
   * Việc claim một buổi đã giao, như MỘT bước trên hợp đồng mà bên gọi đang giữ khoá (`tx`, xem withContractLock): đọc hợp đồng đã kết thúc chưa, chuyển `sessionDeducted` false -> true và, khi có `transition`, đưa TRẠNG THÁI buổi
   * sang COMPLETED trong cùng UPDATE, chỉ từ một trong `transition.from` (buổi đã huỷ / tranh chấp / tất toán trong lúc đó khớp 0 dòng và không bao giờ bị ghi đè). `endedAtClaim` cho bên gọi biết giá trị của buổi
   * là thứ việc kết thúc đã GIỮ (hợp đồng kết thúc trước lần claim này) hay giải ngân thường.
   *
   * Bên gọi đếm buổi trên hợp đồng (incrementSession, trên CÙNG `tx`) và ghi dòng ý định của bước tiền trong transaction đó, rồi commit và nhả khoá TRƯỚC khi gọi payment-service: nên việc claim,
   * phép đếm và ý định là một quyết định nguyên tử.
   */
  claimDelivery: async (
    tx: Prisma.TransactionClient,
    id: string,
    contractId: string,
    transition?: { from: SessionStatus[]; extra?: Record<string, unknown> },
  ): Promise<{ claimed: boolean; endedAtClaim: boolean }> => {
    const contract = await tx.contract.findUnique({ where: { id: contractId }, select: { status: true } });
    const endedAtClaim = !!contract && FINAL_STATUSES.includes(contract.status);
    const { count } = await tx.session.updateMany({
      where: { id, sessionDeducted: false, ...(transition ? { status: { in: transition.from } } : {}) },
      data: { sessionDeducted: true, ...(transition ? { status: SessionStatus.COMPLETED, ...transition.extra } : {}) },
    });
    return { claimed: count === 1, endedAtClaim };
  },

  /**
   * Vòng 4 / Phase A — general-purpose version of the same CAS shape claimDeduction above
   * uses for `sessionDeducted`, but for `status`. `updateStatus` above is a plain
   * `db.session.update({ where: { id } })` — no status precondition at all, so two
   * concurrent callers that both read the same starting status both "win" and both run
   * their side effects (this is exactly how cancelSession could double-deduct quota).
   * `updateMany`'s where-clause makes the precondition atomic with the write: only a caller
   * whose expected status still matches what's in the row RIGHT NOW gets `count === 1` and
   * may proceed to run side effects; every other concurrent caller gets `false` and must
   * treat this as "already handled by someone else", not retry the same write.
   */
  /**
   * Quota A+: the per-session compare-and-set that makes the booking of a PT no-show's entitlement happen ONCE (sets no_show_quota_booked_at while it is NULL). true = THIS call set it and so must move the
   * contract counter. `requireNoShow` = the decision path (the session must be NO_SHOW right now); the settlement path of an older row does not require it.
   */
  claimNoShowQuota: async (id: string, contractId: string, opts: { requireNoShow?: boolean } = {}, db: Db = prisma): Promise<boolean> => {
    const { count } = await db.session.updateMany({
      where: { id, contractId, noShowQuotaBookedAt: null, ...(opts.requireNoShow ? { status: SessionStatus.NO_SHOW } : {}) },
      data: { noShowQuotaBookedAt: new Date() },
    });
    return count === 1;
  },

  transitionStatus: async (
    id: string,
    expected: SessionStatus[],
    next: SessionStatus,
    extra?: Record<string, any>,
    db: Db = prisma,
  ): Promise<boolean> => {
    const { count } = await db.session.updateMany({
      where: { id, status: { in: expected } },
      data: { status: next, ...extra },
    });
    return count === 1;
  },

  /** Sessions whose client-confirmation window has run out (drives the auto-confirm job). */
  findExpiredPendingConfirmation: (now: Date, limit = 100, excludePtUserIds: string[] = [], excludeContractIds: string[] = []) =>
    prisma.session.findMany({
      where: {
        status: SessionStatus.PENDING_CLIENT_CONFIRMATION,
        clientConfirmDeadline: { lte: now },
        // Buổi của PT đang bị hạn chế không tự xác nhận: cửa sổ của client bị đóng băng khi PT bị tạm dừng và trả lại khi gỡ (closeEpisode trong pt-restriction.service.ts). Loại NGAY TRONG truy vấn để các dòng bị đình chỉ không làm đầy lô và bỏ đói mọi người khác.
        ...(excludePtUserIds.length > 0 ? { ptUserId: { notIn: excludePtUserIds } } : {}),
        // Hợp đồng bị tạm dừng riêng (hạn chế phạm vi CONTRACT) cũng bị đóng băng như vậy, chỉ cho hợp đồng đó.
        ...(excludeContractIds.length > 0 ? { contractId: { notIn: excludeContractIds } } : {}),
      },
      orderBy: { clientConfirmDeadline: "asc" },
      take: limit,
    }),

  findByStatusForUser: (userId: string, statuses: SessionStatus[]) =>
    prisma.session.findMany({
      where: { clientUserId: userId, status: { in: statuses } },
      orderBy: { scheduledStartAt: "desc" },
      include: { contract: true },
    }),

  /** Tương đương phía PT của findByStatusForUser: buổi đang chờ PT phản hồi (vd PT_NO_SHOW_REPORTED) không hiện ở findUpcomingByUser khi scheduledStartAt đã qua, nên đây là truy vấn riêng, không lọc theo thời gian. */
  findByStatusForPT: (ptUserId: string, statuses: SessionStatus[]) =>
    prisma.session.findMany({
      where: { ptUserId, status: { in: statuses } },
      orderBy: { scheduledStartAt: "desc" },
      include: { contract: true },
    }),

  findDisputed: (opts: { take?: number } = {}) =>
    prisma.session.findMany({
      where: { status: SessionStatus.DISPUTED, contract: { dataOrigin: "REAL" } },
      orderBy: { disputedAt: "asc" },
      include: { contract: true },
      ...(opts.take ? { take: opts.take } : {}),
    }),

  /**
   * Đếm các buổi còn giữ quyền lợi trên một hợp đồng (để ép giới hạn số buổi). Trước đây chỉ đếm REQUESTED/CONFIRMED: PENDING_CLIENT_CONFIRMATION, DISPUTED và PT_NO_SHOW_REPORTED cũng vẫn giữ một phần hạn mức của hợp đồng
   * (chưa gì giải phóng hay hoàn slot đó), nên client đặt vượt số đã mua được khi một buổi khác của họ nằm ở một trong ba trạng thái đó chờ phản hồi. COMPLETED/CANCELLED/NO_SHOW bị loại có chủ đích: mỗi cái đã được
   * tính ở nơi khác (usedSessions, compensatedSessions, hoặc đơn giản là chưa từng xảy ra).
   */
  /**
   * Đếm bao nhiêu buổi BẮT ĐẦU trong [from, to). Buổi chỉ tính khi đã được đồng ý (REQUESTED = yêu cầu chưa trả lời, CANCELLED = đã huỷ); mọi thứ từ CONFIRMED tới COMPLETED / NO_SHOW / DISPUTED là buổi có trong lịch của ngày đó.
   */
  countScheduledBetween: (from: Date, to: Date, db: Db = prisma) =>
    db.session.count({
      where: {
        scheduledStartAt: { gte: from, lt: to },
        status: { notIn: [SessionStatus.REQUESTED, SessionStatus.CANCELLED] },
      },
    }),

  countActiveByContract: (contractId: string, db: Db = prisma) =>
    db.session.count({
      where: {
        contractId,
        status: {
          in: [
            SessionStatus.REQUESTED,
            SessionStatus.CONFIRMED,
            SessionStatus.PENDING_CLIENT_CONFIRMATION,
            SessionStatus.DISPUTED,
            SessionStatus.PT_NO_SHOW_REPORTED,
          ],
        },
      },
    }),

  /** Vòng 4 / Phase E2 — how many sessions on this contract were NO_SHOW through the PT's own
   * fault (self-admitted, agreed to the client's report, or admin-confirmed) — see the
   * ptAtFault field's own doc comment in schema.prisma. Feeds the client's right to terminate
   * for repeated PT no-shows (3+), enforced server-side in contract.controller.ts's
   * terminate(), never trusted from the caller. */
  countPtAtFaultByContract: (contractId: string) =>
    prisma.session.count({ where: { contractId, ptAtFault: true } }),

  /** Kiểm tra buổi trùng của một PT trong một khoảng thời gian. statuses mặc định [REQUESTED, CONFIRMED] cho đặt lịch. Chỉ truyền [CONFIRMED] khi xác nhận một buổi (BR-31). */
  findConflict: (
    ptUserId: string,
    startAt: Date,
    endAt: Date,
    excludeId?: string,
    statuses?: SessionStatus[],
    db: Db = prisma,
  ) =>
    db.session.findFirst({
      where: {
        ptUserId,
        status: {
          in: statuses ?? [SessionStatus.REQUESTED, SessionStatus.CONFIRMED],
        },
        ...(excludeId && { id: { not: excludeId } }),
        scheduledStartAt: { lt: endAt },
        scheduledEndAt: { gt: startAt },
      },
    }),

  /** Bản phía CLIENT của findConflict: buổi REQUESTED/CONFIRMED của client này với PT BẤT KỲ, chồng [startAt, endAt). Hai đầu chạm nhau (07:00-08:00 rồi 08:00-09:00) không chồng. */
  findClientConflict: (
    clientUserId: string,
    startAt: Date,
    endAt: Date,
    excludeId?: string,
    db: Db = prisma,
    /** Mặc định REQUESTED/CONFIRMED; đường xác nhận chỉ truyền [CONFIRMED] (BR-31, như findConflict). */
    statuses?: SessionStatus[],
  ) =>
    db.session.findFirst({
      where: {
        clientUserId,
        status: { in: statuses ?? [SessionStatus.REQUESTED, SessionStatus.CONFIRMED] },
        ...(excludeId && { id: { not: excludeId } }),
        scheduledStartAt: { lt: endAt },
        scheduledEndAt: { gt: startAt },
      },
      select: { id: true },
    }),

  /** Hiển thị slot cho CLIENT: buổi REQUESTED/CONFIRMED của họ chồng ngày đó, cả với tư cách client (PT bất kỳ) VÀ với tư cách trainer (PT cũng tập như client là một người: hai vai dùng chung một đồng hồ), phản chiếu các kiểm tra đặt lịch. */
  findClientBookingConflictsByDate: (clientUserId: string, dayStart: Date, dayEnd: Date) =>
    prisma.session.findMany({
      where: {
        OR: [{ clientUserId }, { ptUserId: clientUserId }],
        status: { in: [SessionStatus.REQUESTED, SessionStatus.CONFIRMED] },
        scheduledStartAt: { lt: dayEnd },
        scheduledEndAt: { gt: dayStart },
      },
      select: { scheduledStartAt: true, scheduledEndAt: true },
    }),

  /** Giờ bắt đầu các buổi CÒN SỐNG của client (PT bất kỳ) bắt đầu trong [from, to): các dòng mà giới hạn theo ngày đếm. Sống = REQUESTED / CONFIRMED / PENDING_CLIENT_CONFIRMATION / DISPUTED / PT_NO_SHOW_REPORTED (cùng tập với hạn mức hợp đồng). */
  findClientActiveStartsBetween: async (
    clientUserId: string,
    from: Date,
    to: Date,
    db: Db = prisma,
    /** A session being moved: it must not count against its own target day. */
    excludeSessionId?: string,
  ): Promise<Date[]> => {
    const rows = await db.session.findMany({
      where: {
        clientUserId,
        ...(excludeSessionId ? { id: { not: excludeSessionId } } : {}),
        status: {
          in: [
            SessionStatus.REQUESTED,
            SessionStatus.CONFIRMED,
            SessionStatus.PENDING_CLIENT_CONFIRMATION,
            SessionStatus.DISPUTED,
            SessionStatus.PT_NO_SHOW_REPORTED,
          ],
        },
        scheduledStartAt: { gte: from, lt: to },
      },
      select: { scheduledStartAt: true },
    });
    return rows.map((r) => r.scheduledStartAt);
  },

  /** Tuần tự hoá việc ghi lịch của MỘT người qua CẢ HAI vai (client với PT bất kỳ, và trainer cho client của mình): khoá theo PT một mình để hai lần đặt với hai PT khác nhau cùng giờ cùng qua, và không
   *  bao phủ chính người đó đóng vai client. Khoá theo user id, không theo vai: là khoá `user-schedule:<userId>` duy nhất. Lấy CUỐI CÙNG, trong withPtScheduleLock, nên thứ tự luôn là khoá PT -> (khoá hợp đồng) -> khoá user-schedule. */
  lockClientSchedule: async (tx: Prisma.TransactionClient, userId: string) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"user-schedule:" + userId}, 0))`;
  },

  /** Lấy khoá `user-schedule:<id>` của từng user được cho, khử trùng và theo thứ tự id ĐÃ SẮP: hai transaction cần cùng hai người (A đặt B trong khi B đặt A) xếp hàng thay vì deadlock. Advisory lock theo transaction vào lại được,
   *  nên lockClientSchedule sau đó trên cùng id là no-op. Gọi nó TRƯỚC mọi lockClientSchedule đơn lẻ trong cùng transaction (không bao giờ lấy id lớn hơn trước). */
  lockUserSchedules: async (tx: Prisma.TransactionClient, userIds: string[]) => {
    for (const id of [...new Set(userIds)].sort()) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"user-schedule:" + id}, 0))`;
    }
  },

  /** Full proposal history for one session, newest first — for dispute resolution. */
  findRescheduleRequestsBySession: (sessionId: string) =>
    prisma.sessionRescheduleRequest.findMany({
      where: { sessionId },
      orderBy: { createdAt: "desc" },
    }),

  /** The single open reschedule proposal for a session, if any (VĐ4: at most one). */
  findOpenRescheduleRequest: (sessionId: string) =>
    prisma.sessionRescheduleRequest.findFirst({
      where: { sessionId, status: "PENDING" },
    }),

  /** Moves already spent on this session, counting proposals from either side. */
  countAcceptedReschedules: (sessionId: string) =>
    prisma.sessionRescheduleRequest.count({
      where: { sessionId, status: "ACCEPTED" },
    }),

  /**
   * Mọi buổi chưa ở trạng thái cuối của một PT trong một khoảng ngày, CHỈ của hợp đồng ĐANG CHẠY: PT chặn một ngày không bao giờ được huỷ / đền một buổi thuộc hợp đồng đã kết thúc.
   */
  findConflictsByDate: (ptUserId: string, dayStart: Date, dayEnd: Date) =>
    prisma.session.findMany({
      where: {
        ptUserId,
        contract: { status: ContractStatus.ACTIVE },
        status: { in: [SessionStatus.REQUESTED, SessionStatus.CONFIRMED] },
        scheduledStartAt: { gte: dayStart, lte: dayEnd },
      },
    }),

  /** Hiển thị slot phải phản chiếu quy tắc chồng lấn của đặt lịch, kể cả buổi cũ trên hợp đồng đã kết thúc. Các buổi của chính PT với tư cách client (với PT khác) cũng làm họ bận: một người không ở hai nơi cùng lúc. */
  findBookingConflictsByDate: (ptUserId: string, dayStart: Date, dayEnd: Date) =>
    prisma.session.findMany({
      where: {
        OR: [{ ptUserId }, { clientUserId: ptUserId }],
        status: { in: [SessionStatus.REQUESTED, SessionStatus.CONFIRMED] },
        scheduledStartAt: { lt: dayEnd },
        scheduledEndAt: { gt: dayStart },
      },
      select: { scheduledStartAt: true, scheduledEndAt: true },
    }),

  /** Create a session review (client rating the PT) */
  createReview: (data: {
    sessionId: string;
    contractId: string;
    clientUserId: string;
    rating: number;
    comment?: string;
  }) => prisma.sessionReview.create({ data }),

  /** Create a client review (PT rating the client) — the mirror-image of createReview above. */
  createClientReview: (data: {
    sessionId: string;
    contractId: string;
    ptUserId: string;
    rating: number;
    comment?: string;
  }) => prisma.clientReview.create({ data }),

  /**
   * Dạng gộp: mọi buổi đã đặt (REQUESTED|CONFIRMED) của nhiều PT trong một khoảng ngày. Dùng bởi countAvailableSlotsForPTs để tránh N+1 truy vấn khi dựng danh sách PT.
   */
  findBookedByPTsAndRange: (ptUserIds: string[], from: Date, to: Date) =>
    prisma.session.findMany({
      where: {
        ptUserId: { in: ptUserIds },
        status: { in: [SessionStatus.REQUESTED, SessionStatus.CONFIRMED] },
        scheduledStartAt: { gte: from },
        scheduledEndAt: { lte: to },
      },
      select: { ptUserId: true, scheduledStartAt: true, scheduledEndAt: true },
    }),

  /**
   * Check-in QR của PT, CHỈ ĐỌC. Các buổi trực tiếp của PT tại MỘT gym có khoảng thời gian chồng [from, to): `scheduledStartAt < to AND scheduledEndAt > from` (buổi qua nửa đêm chồng cả hai ngày). `scheduledStartAt < to` là cận có index.
   * Chỉ chọn các cột mà check-in cần: không danh tính client, không ghi chú, không cột tiền. Id / trạng thái / ptUserId của hợp đồng trả về cho các bộ lọc hạn chế + kết thúc.
   */
  findOfflineForPtAtGymOverlapping: (ptUserId: string, gymId: string, statuses: SessionStatus[], from: Date, to: Date) =>
    prisma.session.findMany({
      where: {
        ptUserId,
        sessionMode: "OFFLINE",
        status: { in: statuses },
        scheduledStartAt: { lt: to },
        scheduledEndAt: { gt: from },
        contract: { gymId, ptUserId },
      },
      select: {
        id: true,
        contractId: true,
        status: true,
        scheduledStartAt: true,
        scheduledEndAt: true,
        contract: { select: { id: true, status: true, ptUserId: true } },
      },
      orderBy: [{ scheduledStartAt: "asc" }, { id: "asc" }],
    }),

  // ── Reschedule Request ──────────────────────────────────────────

  createRescheduleRequest: (data: any) =>
    prisma.sessionRescheduleRequest.create({ data }),

  findRescheduleRequestById: (id: string) =>
    prisma.sessionRescheduleRequest.findUnique({ where: { id }, include: { session: true } }),

  getRescheduleRequestsBySessionId: (sessionId: string) =>
    prisma.sessionRescheduleRequest.findMany({
      where: { sessionId },
      orderBy: { createdAt: "desc" },
    }),

  updateRescheduleRequestStatus: (
    id: string,
    status: string,
    responseNote?: string,
    db: Db = prisma,
  ) =>
    db.sessionRescheduleRequest.update({
      where: { id },
      data: {
        status: status as any,
        respondedAt: new Date(),
        responseNote,
      },
    }),
};
