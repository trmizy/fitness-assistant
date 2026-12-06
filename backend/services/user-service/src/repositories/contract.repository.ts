import { ContractStatus, ContractSource, PackageType, SessionMode, Prisma } from "../generated/prisma";
import { prisma } from "./profile.repository";
import { policyVersionForRate } from "../services/pt-holdback-policy";

/** Vòng 4 / Phase A3 — same reasoning as session.repository.ts's own Db type: findById needs
 *  to run on whichever connection currently holds withPtScheduleLock's advisory lock, so a
 *  caller reading the contract INSIDE that lock sees a truly fresh row (not one read before
 *  the lock was ever acquired). Defaults to the singleton client everywhere else. */
type Db = typeof prisma | Prisma.TransactionClient;

/** Các trạng thái mà hợp đồng PT-client còn sống. Phải khớp partial unique index contracts_one_live_per_pair (migration 20261021130000), vốn còn miễn riêng nguồn MARKETPLACE. */
const NON_TERMINAL_PAIR_STATUSES: ContractStatus[] = [
  ContractStatus.PENDING_REVIEW,
  ContractStatus.PENDING_SIGNATURE,
  ContractStatus.PENDING_PAYMENT,
  ContractStatus.ACTIVE,
];

export const contractRepository = {
  create: (data: {
    agentActionId?: string;
    ptUserId: string;
    clientUserId: string;
    status?: ContractStatus;
    source?: ContractSource;
    packageType?: PackageType;
    packageName: string;
    description?: string;
    packageQuantity?: number;
    extraSessions?: number;
    totalSessions: number;
    price?: number;
    pricePerSession?: number;
    sessionMode?: SessionMode;
    startDate?: Date;
    endDate?: Date;
    clientMessage?: string;
    terms?: string;
    notes?: string;
    // Phần chia doanh thu, đóng băng lúc chốt (xem docs/money-flow.md §12 để biết vì sao là snapshot chứ không tra cứu). Bỏ qua -> dùng mặc định của schema
    // (0.10/0.90/0, nguồn INDEPENDENT), đúng cho PT được thuê trực tiếp.
    gymId?: string;
    platformRate?: Prisma.Decimal | string;
    ptRate?: Prisma.Decimal | string;
    gymRate?: Prisma.Decimal | string;
    // Tỷ lệ PT holdback, chụp lúc tạo (xem pt-holdback-rate.ts). Bỏ qua -> mặc định schema 0. Version chính sách mà nó được quyết định theo được đóng dấu ở đây từ tỷ lệ (0 khi không holdback), nên bên gọi không thể chụp một tỷ lệ mà không có version.
    ptHoldbackRate?: Prisma.Decimal | string;
    paymentTransactionId?: string;
    /** Snapshot về thoả thuận PT-gym đứng sau các tỷ lệ (toàn null khi không ghi nhận). */
    gymBrandId?: string | null;
    gymAgreementId?: string | null;
    gymAgreementScope?: string | null;
    gymMembershipId?: string | null;
  }, db: Db = prisma) => db.contract.create({ data: { ...data, ptHoldbackPolicyVersion: policyVersionForRate(data.ptHoldbackRate) } }),

  findById: (id: string, db: Db = prisma) => db.contract.findUnique({ where: { id } }),

  findByIdWithSessions: (id: string) =>
    prisma.contract.findUnique({
      where: { id },
      include: {
        sessions: { orderBy: { scheduledStartAt: "asc" } },
        reviews: true,
      },
    }),

  findByPT: (ptUserId: string, status?: ContractStatus) =>
    prisma.contract.findMany({
      where: { ptUserId, ...(status && { status }) },
      orderBy: { createdAt: "desc" },
    }),

  /** Kiểm tra chặt, theo chiều (PT -> client, không phải cả hai chiều), CHỈ hợp đồng ACTIVE, cố ý hẹp hơn findActiveByPair/findRelationshipByPair ở trên (vốn còn khớp PENDING_SIGNATURE/COMPLETED/...):
   * mọi endpoint mới PT đọc dữ liệu client / gán kế hoạch phải kiểm lại đúng điều kiện này mỗi request, không bao giờ cache. */
  findActivePtClientPair: (ptUserId: string, clientUserId: string) =>
    prisma.contract.findFirst({
      where: { ptUserId, clientUserId, status: ContractStatus.ACTIVE },
      select: { id: true },
    }),

  /** Danh sách học viên hiện tại của PT: các client khác nhau có hợp đồng ACTIVE theo chiều PT -> client, CÙNG điều kiện với findActivePtClientPair ở trên (client có trong danh sách này qua được kiểm quan hệ theo từng client, và chỉ khi đó). Có giới hạn. */
  findActiveClientIdsOfPt: async (ptUserId: string, limit = 500): Promise<string[]> => {
    const rows = await prisma.contract.findMany({
      where: { ptUserId, status: ContractStatus.ACTIVE },
      select: { clientUserId: true },
      distinct: ["clientUserId"],
      orderBy: { clientUserId: "asc" },
      take: limit,
    });
    return rows.map((r) => r.clientUserId);
  },

  findByClient: (clientUserId: string, status?: ContractStatus) =>
    prisma.contract.findMany({
      where: { clientUserId, ...(status && { status }) },
      orderBy: { createdAt: "desc" },
    }),

  /** Find any ACTIVE or PENDING_REVIEW contract for a client (across all PTs) */
  findActiveOrPendingByClient: (clientUserId: string) =>
    prisma.contract.findFirst({
      where: {
        clientUserId,
        status: { in: [ContractStatus.ACTIVE, ContractStatus.PENDING_REVIEW] },
      },
    }),

  /** Tìm hợp đồng đang chạy/chờ giữa một PT và client cụ thể. Mọi trạng thái chưa kết thúc đều tính, PENDING_PAYMENT cũng vậy: hợp đồng chờ client trả tiền vẫn là một yêu cầu còn sống,
   *  và cái thứ hai bên cạnh sẽ gửi client hai yêu cầu thanh toán cho một PT. Truyền client của transaction để chạy cùng kiểm tra dưới khoá cặp (xem lockPtClientPair). */
  findActiveByPair: (ptUserId: string, clientUserId: string, db: Db = prisma) =>
    db.contract.findFirst({
      where: {
        ptUserId,
        clientUserId,
        status: { in: NON_TERMINAL_PAIR_STATUSES },
      },
    }),

  /** Cùng các trạng thái với findActiveByPair nhưng bỏ qua hợp đồng sinh từ marketplace. Dùng TRƯỚC khi trả tiền cho dịch vụ cá nhân hoá: hợp đồng PT đang tồn tại với PT này là một xung đột,
   *  đơn marketplace trước thì không (mua lại từ một PT được phép; hợp đồng marketplace không có điểm kết thúc để người mua chờ). */
  findNonMarketplaceActiveByPair: (ptUserId: string, clientUserId: string, db: Db = prisma) =>
    db.contract.findFirst({
      where: {
        ptUserId,
        clientUserId,
        source: { not: ContractSource.MARKETPLACE },
        status: { in: NON_TERMINAL_PAIR_STATUSES },
      },
      select: { id: true, status: true },
    }),

  /** Tuần tự hoá việc tạo hợp đồng cho MỘT cặp PT-client (advisory lock theo transaction). Bên tạo thứ hai cho cùng cặp chờ ở đây tới khi bên đầu commit, rồi chạy lại phép kiểm hợp đồng đang chạy và thấy dòng của nó. */
  lockPtClientPair: async (tx: Prisma.TransactionClient, ptUserId: string, clientUserId: string) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"contract-pair:" + ptUserId + ":" + clientUserId}, 0))`;
  },

  /** Các PT KHÁC mà client này hiện có hợp đồng hoặc yêu cầu còn sống (chưa ở trạng thái cuối, không phải marketplace): đầu vào của quy tắc "tối đa MAX_LIVE_PTS_PER_CLIENT PT cùng lúc".
   *  Đơn marketplace được miễn (không có buổi, đã trả trước khi dòng hợp đồng tồn tại). Truyền client của transaction dưới lockClientPtSlots. */
  findOtherLivePtsForClient: async (clientUserId: string, excludePtUserId: string, db: Db = prisma) => {
    const rows = await db.contract.findMany({
      where: {
        clientUserId,
        ptUserId: { not: excludePtUserId },
        source: { not: ContractSource.MARKETPLACE },
        status: { in: NON_TERMINAL_PAIR_STATUSES },
      },
      select: { ptUserId: true },
      distinct: ["ptUserId"],
    });
    return rows.map((r) => r.ptUserId);
  },

  /** Tuần tự hoá việc tạo hợp đồng cho MỘT client qua mọi PT, để hai request đồng thời tới hai PT khác nhau không cùng qua giới hạn số PT của client. Luôn lấy SAU lockPtClientPair (một thứ tự khoá cố định). */
  lockClientPtSlots: async (tx: Prisma.TransactionClient, clientUserId: string) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"client-pt-slots:" + clientUserId}, 0))`;
  },

  /** Hợp đồng đã được tạo cho khoản thanh toán này (marketplace thử lại không được tạo cái thứ hai). */
  findByPaymentTransactionId: (paymentTransactionId: string, db: Db = prisma) =>
    db.contract.findFirst({ where: { paymentTransactionId } }),

  /** Kiểm tra có tồn tại quan hệ hợp đồng PT-Client giữa hai user, theo cả hai chiều. */
  findRelationshipByPair: (userAId: string, userBId: string) =>
    prisma.contract.findFirst({
      where: {
        OR: [
          { ptUserId: userAId, clientUserId: userBId },
          { ptUserId: userBId, clientUserId: userAId },
        ],
        status: {
          in: [
            ContractStatus.ACTIVE,
            ContractStatus.PENDING_SIGNATURE,
            ContractStatus.COMPLETED,
          ],
        },
      },
    }),

  updateStatus: (
    id: string,
    status: ContractStatus,
    extra?: Record<string, any>,
  ) =>
    prisma.contract.update({
      where: { id },
      data: { status, ...extra },
    }),

  update: (id: string, data: Record<string, any>) =>
    prisma.contract.update({ where: { id }, data }),

  /**
   * `db` = transaction có khoá hợp đồng của quyết định mà phép đếm này thuộc về: phép đếm phải commit hoặc rollback CÙNG với việc claim buổi và dòng ý định tất toán, không bao giờ trên connection riêng.
   */
  incrementSession: (id: string, db: Db = prisma) =>
    db.contract.update({
      where: { id },
      data: { usedSessions: { increment: 1 } },
    }),

  /** Một lần PT no-show tiêu MỘT hạn mức mà KHÔNG đụng totalSessions (bất biến sau khi chốt) hay usedSessions (dành cho buổi client thật sự tập hoặc bị tính phí vì huỷ muộn). */
  incrementCompensatedSessions: (id: string, notes?: string, db: Db = prisma) =>
    db.contract.update({
      where: { id },
      data: { compensatedSessions: { increment: 1 }, ...(notes !== undefined && { notes }) },
    }),

  /** Số tiền sổ cái thật sự đã giải ngân cho từng bên của một buổi: sổ phụ mà việc kết thúc trả lại làm `alreadyReleased`. */
  addReleased: (
    id: string,
    moved: { pt: Prisma.Decimal.Value; gym: Prisma.Decimal.Value; platform: Prisma.Decimal.Value },
    db: Db = prisma,
  ) =>
    db.contract.update({
      where: { id },
      data: {
        releasedToPt: { increment: new Prisma.Decimal(moved.pt) },
        releasedToGym: { increment: new Prisma.Decimal(moved.gym) },
        releasedToPlatform: { increment: new Prisma.Decimal(moved.platform) },
      },
    }),

  /**
   * Tìm mọi hợp đồng ACTIVE đã hết hạn. `excludePtUserIds` = các PT đang bị hạn chế: hợp đồng của họ là PAUSED_BY_ADMIN (pt-restriction.service.ts), đồng hồ dừng, và không bao giờ được chọn để hết hạn;
   * việc loại nằm NGAY TRONG truy vấn nên một lô cũng không bị bỏ đói. `excludeContractIds` = hợp đồng bị tạm dừng riêng (hạn chế phạm vi CONTRACT): cùng quy tắc, cho một hợp đồng.
   */
  findExpiredContracts: (excludePtUserIds: string[] = [], excludeContractIds: string[] = []) =>
    prisma.contract.findMany({
      where: {
        status: ContractStatus.ACTIVE,
        endDate: { lt: new Date() },
        ...(excludePtUserIds.length > 0 ? { ptUserId: { notIn: excludePtUserIds } } : {}),
        ...(excludeContractIds.length > 0 ? { id: { notIn: excludeContractIds } } : {}),
      },
    }),

  /** Các hợp đồng PENDING_PAYMENT đã quá hạn thanh toán (ứng viên cho sweep). */
  findOverduePendingPayment: (now: Date) =>
    prisma.contract.findMany({
      where: {
        status: ContractStatus.PENDING_PAYMENT,
        paymentTransactionId: null,
        paymentDueAt: { lte: now },
      },
    }),

  /**
   * Huỷ có điều kiện: MỘT lệnh UPDATE ... WHERE, nên chỉ ăn nếu dòng vẫn PENDING_PAYMENT, chưa trả và vẫn quá hạn lúc ghi. Đua với activateIfPending thì đúng một bên thắng: bên thua thấy status/paymentTransactionId đã đổi và ảnh hưởng 0 dòng.
   */
  cancelIfPaymentOverdue: (id: string, now: Date, reason: string) =>
    prisma.contract.updateMany({
      where: {
        id,
        status: ContractStatus.PENDING_PAYMENT,
        paymentTransactionId: null,
        paymentDueAt: { lte: now },
      },
      data: { status: ContractStatus.CANCELLED, cancelledBy: "SYSTEM", cancellationReason: reason },
    }),

  /**
   * Gia hạn có điều kiện hạn thanh toán: MỘT lệnh UPDATE ... WHERE, chỉ khi dòng vẫn PENDING_PAYMENT, chưa trả và hạn hiện tại SỚM HƠN `to`, nên không bao giờ kéo lùi hạn, không hồi sinh hợp đồng CANCELLED,
   * và không bao giờ cho hạn vào dòng cũ chưa có hạn (NULL không khớp `lt`). Đua với sweep thì đúng một bên thắng.
   *
   * Mọi lần gia hạn thật sự dời hạn đều đóng dấu payment_deadline_extended_at. Với `{ once: true }` (mặc định; chỉ CHECKOUT_EXTENSION_ONCE=false bỏ nó) cùng câu lệnh còn đòi cột đó là NULL, nên một hợp đồng
   * được gia hạn TỐI ĐA MỘT LẦN và hai bên gọi đồng thời không cùng thắng: DB phân xử, không phải bên gọi.
   */
  extendPaymentDueAt: (id: string, to: Date, opts: { once?: boolean } = {}) =>
    prisma.contract.updateMany({
      where: {
        id,
        status: ContractStatus.PENDING_PAYMENT,
        paymentTransactionId: null,
        paymentDueAt: { lt: to },
        ...(opts.once ? { paymentDeadlineExtendedAt: null } : {}),
      },
      data: { paymentDueAt: to, paymentDeadlineExtendedAt: new Date() },
    }),

  /**
   * Các hợp đồng mang PT holdback và ĐÃ KẾT THÚC mà sweep chưa thấy holdback được tất toán: ứng viên của sweep (hợp đồng đã xác nhận kết thúc nhưng tiền giữ còn chờ một nghĩa vụ mở / một buổi chưa quyết, hoặc hoàn thành tự nhiên
   * chưa tới payment-service). payment-service quyết việc giải phóng đã tới hạn chưa; ở đây chỉ liệt kê.
   *
   * Quy tắc chính xác: trạng thái COMPLETED / EXPIRED / CANCELLED (đã kết thúc), đã trả (có paymentTransactionId), tạo dưới một chính sách holdback đã biết (ptHoldbackPolicyVersion > 0 và ptHoldbackRate > 0, dòng cũ không bao giờ đủ điều kiện),
   * holdbackReleasedAt null. Không còn đồng hồ nhàn rỗi: holdback của hợp đồng đang chạy không bao giờ được giải phóng sớm, dù yên tĩnh đến đâu.
   */
  findEndedHoldbackCandidates: (opts: { limit?: number; id?: string } = {}) =>
    prisma.contract.findMany({
      where: {
        ...(opts.id ? { id: opts.id } : {}),
        status: { in: [ContractStatus.COMPLETED, ContractStatus.EXPIRED, ContractStatus.CANCELLED] },
        holdbackReleasedAt: null,
        ptHoldbackRate: { gt: 0 },
        ptHoldbackPolicyVersion: { gt: 0 },
        paymentTransactionId: { not: null },
      },
      orderBy: { updatedAt: "asc" },
      take: opts.limit ?? 200,
    }),

  /**
   * Đánh dấu có điều kiện: MỘT lệnh UPDATE ... WHERE holdbackReleasedAt IS NULL, nên chỉ ghi đúng một lần dù bao nhiêu sweep chồng nhau. Chỉ là một cờ: sổ cái (payment-service) là thẩm quyền về số tiền, và dấu được ghi bất kể
   * hợp đồng đang ở trạng thái nào (trước đây đòi ACTIVE, nên hợp đồng kết thúc trước sweep được giải phóng tiền nhưng không bao giờ được ghi nhận).
   */
  markHoldbackReleased: (id: string, now: Date) =>
    prisma.contract.updateMany({
      where: { id, holdbackReleasedAt: null },
      data: { holdbackReleasedAt: now },
    }),

  /** Admin: list all REAL contracts with pagination */
  findAll: (skip = 0, take?: number, status?: ContractStatus) =>
    prisma.contract.findMany({
      where: { ...(status ? { status } : {}), dataOrigin: "REAL" },
      orderBy: { createdAt: "desc" },
      skip,
      ...(take !== undefined ? { take } : {}),
    }),

  /** Admin: count contracts per user for a list of user IDs (REAL only).
   *  Returns { [userId]: count } combining both PT and client roles.
   */
  /**
   * Phase 5 (quản lý đối tác phòng tập) — đếm hợp đồng PT đang chạy tại các chi nhánh của
   * một đối tác, cho màn xác nhận "Chấm dứt hợp tác" bên gym-service. Chỉ ACTIVE mới tính
   * là "đang chạy" — PENDING_* chưa có tiền vào, COMPLETED/EXPIRED/CANCELLED/REJECTED đã
   * xong việc, chấm dứt đối tác không ảnh hưởng gì tới chúng.
   */
  async countActiveByGyms(gymIds: string[]): Promise<number> {
    if (gymIds.length === 0) return 0;
    return prisma.contract.count({ where: { gymId: { in: gymIds }, status: 'ACTIVE', dataOrigin: 'REAL' } });
  },

  async countByUsers(userIds: string[]): Promise<Record<string, number>> {
    if (userIds.length === 0) return {};
    const [asPT, asClient] = await Promise.all([
      prisma.contract.groupBy({
        by: ["ptUserId"],
        where: { ptUserId: { in: userIds }, dataOrigin: "REAL" },
        _count: true,
      }),
      prisma.contract.groupBy({
        by: ["clientUserId"],
        where: { clientUserId: { in: userIds }, dataOrigin: "REAL" },
        _count: true,
      }),
    ]);
    const result: Record<string, number> = {};
    for (const row of asPT)
      result[row.ptUserId] = (result[row.ptUserId] ?? 0) + row._count;
    for (const row of asClient)
      result[row.clientUserId] = (result[row.clientUserId] ?? 0) + row._count;
    return result;
  },

  /** Admin: count total active REAL contracts in the system */
  countActive: () =>
    prisma.contract.count({
      where: { status: ContractStatus.ACTIVE, dataOrigin: "REAL" },
    }),

  updateWhereStatus: (
    id: string,
    expectedStatus: ContractStatus,
    newStatus: ContractStatus,
    data?: Record<string, any>,
  ) =>
    prisma.contract.updateMany({
      where: { id, status: expectedStatus },
      data: { ...data, status: newStatus },
    }),

  /**
   * Huỷ có điều kiện cho đường thủ công (cancelContract): MỘT lệnh UPDATE ... WHERE status = <trạng thái bên gọi vừa đọc>, nên hợp đồng đã thành ACTIVE (một khoản thanh toán đã tới) giữa lúc đọc và lúc ghi không bị ghi đè bằng CANCELLED:
   * đó sẽ là hợp đồng đã trả bị huỷ không hoàn tiền. Trả dòng đã cập nhật, hoặc null khi dòng đã đổi.
   */
  async updateStatusIfCurrent(
    id: string,
    expectedStatus: ContractStatus,
    status: ContractStatus,
    extra?: Record<string, any>,
  ) {
    const { count } = await prisma.contract.updateMany({
      where: { id, status: expectedStatus },
      data: { status, ...extra },
    });
    if (count === 0) return null;
    return prisma.contract.findUnique({ where: { id } });
  },

  /** Kích hoạt idempotent: chỉ chuyển PENDING_PAYMENT -> ACTIVE; gọi lại là no-op. */
  async activateIfPending(id: string, paymentTransactionId: string) {
    return (await contractRepository.activateIfPendingGuarded(id, paymentTransactionId)).contract;
  },

  /**
   * Chính lần kích hoạt: MỘT lệnh UPDATE ... WHERE status = PENDING_PAYMENT, quyết bằng số dòng bị ảnh hưởng. Cách đọc-rồi-ghi trước đây để một lần huỷ chen vào giữa bị ghi đè thành ACTIVE. Đua với một lần huỷ (thủ công hoặc sweep hạn thanh toán)
   * thì đúng một bên thắng và bên thua không đổi gì.
   *
   * Trả dòng như sau lần gọi này cộng `flipped`: true chỉ với lần gọi thật sự thực hiện PENDING_PAYMENT -> ACTIVE. Bên gọi quyết trạng thái cuối nghĩa là gì (kích hoạt bởi khoản thanh toán này / phát lại cùng khoản / không kích hoạt được);
   * hàm này không bao giờ báo thành công cho một dòng nó không chuyển.
   */
  async activateIfPendingGuarded(id: string, paymentTransactionId: string) {
    const contract = await prisma.contract.findUnique({ where: { id } });
    if (!contract) return { contract: null, flipped: false };
    if (contract.status !== ContractStatus.PENDING_PAYMENT) return { contract, flipped: false };
    const startDate = contract.startDate ?? new Date();
    // validityDays (đóng băng lúc chốt từ gói) áp vào endDate ở đây, lúc hợp đồng thật sự kích hoạt, không phải lúc chốt khi thanh toán (và đồng hồ thật sự bắt đầu) chưa xảy ra. Null = không hết hạn, giữ hành vi hiện tại cho mọi gói chưa từng khai báo.
    const endDate =
      contract.validityDays != null
        ? new Date(startDate.getTime() + contract.validityDays * 24 * 60 * 60 * 1000)
        : contract.endDate;
    const { count } = await prisma.contract.updateMany({
      where: { id, status: ContractStatus.PENDING_PAYMENT },
      data: { status: ContractStatus.ACTIVE, startDate, endDate, paymentTransactionId },
    });
    // Re-read either way: after a lost race the row is whatever the winner made it.
    return { contract: await prisma.contract.findUnique({ where: { id } }), flipped: count > 0 };
  },

  /** Idempotent: chỉ huỷ hợp đồng ACTIVE (gọi lại sau khi đã CANCELLED là no-op). */
  async cancelAfterRefund(id: string) {
    const contract = await prisma.contract.findUnique({ where: { id } });
    if (!contract) return null;
    if (contract.status === ContractStatus.CANCELLED) return contract; // already done — no-op
    return prisma.contract.update({
      where: { id },
      data: { status: ContractStatus.CANCELLED, cancelledBy: 'payment-service-refund', cancellationReason: 'Refunded' },
    });
  },
};
