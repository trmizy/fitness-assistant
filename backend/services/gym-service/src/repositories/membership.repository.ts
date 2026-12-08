import { Prisma, GymMembershipContractStatus } from '../generated/prisma';
import { prisma } from './prisma';
import { stackedPeriod } from '../services/membership-stacking';
import { membershipUsableAtGymWhere } from '../services/membership-eligibility.service';

export const membershipRepository = {
  async create(data: Prisma.GymMembershipContractCreateInput) {
    return prisma.gymMembershipContract.create({ data });
  },

  async findById(id: string) {
    return prisma.gymMembershipContract.findUnique({ where: { id } });
  },

  async findByIdWithGymName(id: string) {
    return prisma.gymMembershipContract.findUnique({
      where: { id },
      include: { gym: { select: { name: true, approvedName: true } }, plan: { select: { brandId: true } } },
    });
  },

  /** Kèm dòng referral, khi membership này được mua bằng mã giới thiệu. */
  async findByIdWithReferral(id: string) {
    return prisma.gymMembershipContract.findUnique({ where: { id }, include: { referral: true } });
  },

  /**
   * Membership mà phép kiểm duy nhất của lần mua khác phải biết tới, kể cả khi nó đã kết thúc — dùng để ép "mã giới
   * thiệu chỉ áp cho membership ĐẦU TIÊN của client tại một gym" (money-flow plan §2.5/A2), mà lịch sử đã hủy/hết hạn
   * vẫn được tính.
   */
  async hasEverHadMembershipAt(clientId: string, gymId: string): Promise<boolean> {
    // Money-flow plan 3.8 / P0 cluster E3: kiểm paymentTxnId, không kiểm status hiện tại. Kiểm `status !==
    // 'PENDING_PAYMENT'` từng bỏ sót việc đơn chưa từng thanh toán không NẰM mãi ở PENDING_PAYMENT — cancelIfPending
    // (client tự hủy) và sweep hết hạn đơn chờ thanh toán (P0 E3) đều chuyển đơn CHƯA BAO GIỜ được trả tiền sang
    // CANCELLED, đúng trạng thái mà truy vấn này (đúng) coi là "một lần mua thật" của membership đã kích hoạt rồi hủy.
    // paymentTxnId chỉ được đặt bởi activateIfPending — một khoản thanh toán thật đã xác nhận — nên nó là tín hiệu đáng
    // tin bất kể đơn chưa trả cuối cùng rơi vào status nào.
    const count = await prisma.gymMembershipContract.count({
      where: { clientId, gymId, paymentTxnId: { not: null } },
    });
    return count > 0;
  },

  /**
   * Mọi gym KHÁC mà client này đang có membership ACTIVE (cảnh báo A4). `endDate > now` chặn dòng ACTIVE trong database
   * nhưng thực ra đã hết hạn mà chưa được lazy-expire bởi lần đọc nào (cùng mẫu mà `expireIfPastEndDate` sinh ra để
   * sửa) — dòng đó không được gây cảnh báo sai.
   */
  async findOtherActiveMemberships(clientId: string, excludingGymId: string) {
    return prisma.gymMembershipContract.findMany({
      where: { clientId, status: 'ACTIVE', gymId: { not: excludingGymId }, endDate: { gt: new Date() } },
      include: { gym: { select: { name: true, approvedName: true } } },
    });
  },

  async findByClient(clientId: string) {
    return prisma.gymMembershipContract.findMany({
      where: { clientId },
      // plan.brandId: để app biết gói dùng được ở chi nhánh nào (cùng brand) khi hiện form đánh giá / báo cáo vấn đề.
      include: { gym: { select: { name: true, approvedName: true } }, plan: { select: { brandId: true } } },
      orderBy: { createdAt: 'desc' },
    });
  },

  async findByGym(gymId: string) {
    return prisma.gymMembershipContract.findMany({ where: { gymId }, orderBy: { createdAt: 'desc' } });
  },

  /**
   * Một trang membership của chi nhánh, mới nhất trước (keyset trên createdAt + id — ổn định khi có dòng được chèn
   * thêm, và dùng index gym_id). Lấy `limit + 1` dòng để caller biết còn trang nữa không mà không cần COUNT. `cursor`
   * là `{createdAt, id}` của dòng CUỐI của trang trước. `expiringBefore` giữ membership có endDate còn ở tương lai (>
   * now) và <= thời điểm cho trước — "sắp hết hạn"; dự định kết hợp với status=ACTIVE.
   */
  async pageForGym(
    gymId: string,
    opts: {
      /** null = không phân trang, trả mọi dòng khớp (hành vi trước khi có phân trang). */
      limit: number | null;
      cursor?: { createdAt: Date; id: string } | null;
      status?: Prisma.GymMembershipContractWhereInput['status'];
      expiringBefore?: Date | null;
      /** Tìm hội viên: chỉ giữ các client này (đã khớp theo tên). Undefined = không hạn chế (danh sách thường). */
      clientIds?: readonly string[];
    },
    now: Date = new Date(),
  ) {
    const and: Prisma.GymMembershipContractWhereInput[] = [];
    if (opts.cursor) {
      and.push({ OR: [{ createdAt: { lt: opts.cursor.createdAt } }, { createdAt: opts.cursor.createdAt, id: { lt: opts.cursor.id } }] });
    }
    if (opts.expiringBefore) and.push({ endDate: { gt: now, lte: opts.expiringBefore } });
    return prisma.gymMembershipContract.findMany({
      where: {
        gymId,
        ...(opts.status ? { status: opts.status } : {}),
        ...(opts.clientIds ? { clientId: { in: [...opts.clientIds] } } : {}),
        ...(and.length ? { AND: and } : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      ...(opts.limit !== null ? { take: opts.limit + 1 } : {}),
    });
  },

  /**
   * Tìm hội viên bước 1: các client id KHÁC NHAU trong membership của một chi nhánh (chỉ id — không nạp dòng nào), theo
   * cùng bộ lọc status / expiringBefore với pageForGym. Không gắn cursor: tập ứng viên giống nhau ở mọi trang của một
   * lượt duyệt. `take: max + 1` (GROUP BY trong DB) cho caller thấy chi nhánh có nhiều client khác nhau hơn mức họ chịu
   * gửi đi khớp tên.
   */
  async distinctClientIdsForGym(
    gymId: string,
    opts: { status?: Prisma.GymMembershipContractWhereInput['status']; expiringBefore?: Date | null; max: number },
    now: Date = new Date(),
  ): Promise<string[]> {
    const rows = await prisma.gymMembershipContract.groupBy({
      by: ['clientId'],
      where: {
        gymId,
        ...(opts.status ? { status: opts.status } : {}),
        ...(opts.expiringBefore ? { endDate: { gt: now, lte: opts.expiringBefore } } : {}),
      },
      orderBy: { clientId: 'asc' },
      take: opts.max + 1,
    });
    return rows.map((r) => r.clientId);
  },

  /**
   * Số liệu cho dashboard chủ gym, do DB tính. CHỈ dòng THẬT (cùng quy tắc với countActiveByGyms). `active` =
   * membership đang chạy ngay lúc này (ACTIVE, chưa quá endDate, đã bắt đầu — gia hạn xếp hàng chưa phải hội viên hiện
   * tại); `expiringSoon` = trong số đó, những cái có endDate trong `soonUntil`; `byStatus` = số đếm thô theo status.
   */
  async statsForGym(gymId: string, now: Date, soonUntil: Date) {
    const running: Prisma.GymMembershipContractWhereInput = {
      gymId,
      status: 'ACTIVE',
      dataOrigin: 'REAL',
      endDate: { gt: now },
      OR: [{ startDate: null }, { startDate: { lte: now } }],
    };
    const [active, expiringSoon, grouped] = await Promise.all([
      prisma.gymMembershipContract.count({ where: running }),
      prisma.gymMembershipContract.count({ where: { ...running, endDate: { gt: now, lte: soonUntil } } }),
      prisma.gymMembershipContract.groupBy({ by: ['status'], where: { gymId, dataOrigin: 'REAL' }, _count: true }),
    ]);
    const byStatus: Record<string, number> = Object.fromEntries(Object.values(GymMembershipContractStatus).map((v) => [v, 0]));
    for (const g of grouped) byStatus[g.status] = g._count;
    return { active, expiringSoon, byStatus };
  },

  /** Phase 5 — mọi hội viên REAL đang ACTIVE trên NHIỀU chi nhánh cùng lúc, cho màn xác nhận
   * "Chấm dứt hợp tác" đếm số người + tổng giá trị chưa dùng across cả đối tác. */
  async findActiveByGyms(gymIds: string[]) {
    if (gymIds.length === 0) return [];
    return prisma.gymMembershipContract.findMany({ where: { gymId: { in: gymIds }, status: 'ACTIVE', dataOrigin: 'REAL' } });
  },

  /**
   * Đóng vĩnh viễn chi nhánh CUỐI CÙNG của brand: mọi hội viên REAL đang ACTIVE của brand (mua ở chi nhánh nào cũng được —
   * gói thuộc cấp brand) đều không còn chỗ nào để dùng, nên đều vào danh sách hoàn tiền "gym đóng cửa". Cùng bộ lọc
   * (ACTIVE, REAL) với findActiveByGyms; chỉ khác phạm vi: theo brand của gói thay vì theo chi nhánh mua.
   */
  async findActiveByBrand(brandId: string) {
    return prisma.gymMembershipContract.findMany({ where: { plan: { brandId }, status: 'ACTIVE', dataOrigin: 'REAL' } });
  },

  /**
   * GYM_MANAGEMENT master spec, Phase 5 (Khiếu nại) — điều kiện cho "Báo cáo vấn đề": chỉ client có membership THẬT dùng
   * được ở gym này (cùng BRAND — membership mua ở chi nhánh nào cũng dùng được ở mọi chi nhánh của brand, xem
   * membershipUsableAtGymWhere) đang ACTIVE, hoặc EXPIRED trong `withinDays` ngày gần đây, mới được báo vấn đề về nó.
   * Cố ý chặt hơn quy tắc "từng trả tiền, bất kỳ lúc nào" của hệ thống đánh giá (reviewService.submit) — báo cáo nhằm
   * kịp thời, không phải kênh để kể lại một bức xúc cũ tùy ý.
   */
  async hasRecentOrActiveMembership(clientId: string, gym: { id: string; brandId: string | null }, withinDays: number, dataOrigin: 'REAL' | 'SYNTHETIC' = 'REAL'): Promise<boolean> {
    const cutoff = new Date(Date.now() - withinDays * 24 * 60 * 60 * 1000);
    const count = await prisma.gymMembershipContract.count({
      where: {
        clientId,
        ...membershipUsableAtGymWhere(gym),
        dataOrigin,
        OR: [{ status: 'ACTIVE' }, { status: 'EXPIRED', endDate: { gte: cutoff } }],
      },
    });
    return count > 0;
  },

  /** Đang mở = PENDING_PAYMENT hoặc ACTIVE (khớp với unique index một phần). */
  async findOpenByClientAndGym(clientId: string, gymId: string) {
    return prisma.gymMembershipContract.findFirst({
      where: { clientId, gymId, status: { in: ['PENDING_PAYMENT', 'ACTIVE'] } },
    });
  },

  /** Đơn chưa thanh toán của client này tại gym này — thứ duy nhất còn chặn lần mua mới (xếp chồng cho phép các gói đã trả xếp hàng). */
  async findPendingByClientAndGym(clientId: string, gymId: string) {
    return prisma.gymMembershipContract.findFirst({ where: { clientId, gymId, status: 'PENDING_PAYMENT' } });
  },

  /** Thời điểm kết thúc của membership đã trả đang chạy muộn nhất của client trong một brand (hiện tại hoặc đang xếp hàng) — nơi một lần gia hạn sẽ bắt đầu. Null = không có. */
  async latestActiveEndForBrand(clientId: string, brandId: string, now: Date = new Date()): Promise<Date | null> {
    const r = await prisma.gymMembershipContract.aggregate({
      where: { clientId, status: 'ACTIVE', plan: { brandId }, endDate: { gt: now } },
      _max: { endDate: true },
    });
    return r._max.endDate ?? null;
  },

  /**
   * Mỗi gym có bao nhiêu hội viên THẬT đang ACTIVE — cùng dạng groupBy với `reviewRepository.aggregateForGyms`, dùng
   * cho dashboard "Phòng gym của tôi" của chủ gym. `endDate > now` phản chiếu guard của `findOtherActiveMemberships`:
   * dòng có thể ACTIVE trong database nhưng đã qua endDate của chính nó nếu chưa có gì lazy-expire.
   */
  async countActiveByGyms(gymIds: string[]): Promise<Map<string, number>> {
    const map = new Map<string, number>();
    if (gymIds.length === 0) return map;
    const rows = await prisma.gymMembershipContract.groupBy({
      by: ['gymId'],
      // Gia hạn xếp chồng chưa bắt đầu (startDate ở tương lai) chưa phải hội viên hiện tại.
      where: { gymId: { in: gymIds }, status: 'ACTIVE', dataOrigin: 'REAL', endDate: { gt: new Date() }, OR: [{ startDate: null }, { startDate: { lte: new Date() } }] },
      _count: true,
    });
    for (const r of rows) map.set(r.gymId, r._count);
    return map;
  },

  /** Lazy expiration: dòng đang ACTIVE nhưng đã quá endDate thì chuyển sang EXPIRED trước. */
  async expireIfPastEndDate(contract: { id: string; status: string; endDate: Date | null }) {
    if (contract.status === 'ACTIVE' && contract.endDate && contract.endDate < new Date()) {
      return prisma.gymMembershipContract.update({ where: { id: contract.id }, data: { status: 'EXPIRED' } });
    }
    return null;
  },

  /**
   * Kích hoạt idempotent: chỉ chuyển PENDING_PAYMENT -> ACTIVE; gọi lại là no-op. FH-5: việc chuyển là ghi CÓ ĐIỀU KIỆN
   * (status vẫn là PENDING_PAYMENT), cùng guard với cancelIfPending, nên việc client hủy đồng thời và lần kích hoạt này
   * không bao giờ cùng "thắng": `affected` chỉ là 1 với lời gọi thực sự làm chuyển trạng thái, và caller phải coi
   * affected 0 + dòng không phải ACTIVE-bởi-khoản-thanh-toán-này là "không kích hoạt được" (payment-service sẽ hoàn
   * tiền), không bao giờ là thành công.
   */
  async activateIfPending(id: string, paymentTxnId: string) {
    const contract = await prisma.gymMembershipContract.findUnique({ where: { id }, include: { plan: { select: { brandId: true } } } });
    if (!contract) return { affected: 0, contract: null };
    if (contract.status !== 'PENDING_PAYMENT') return { affected: 0, contract }; // already done / not payable — no-op

    // Gia hạn xếp chồng ("Gia hạn"): kỳ bắt đầu khi membership đã trả muộn nhất của client trong CÙNG BRAND kết thúc
    // (membership có hiệu lực trong cả brand), nếu không thì bây giờ. Tính ở đây, lúc khoản thanh toán tới, và dưới
    // advisory lock theo (client, brand), nên hai lần kích hoạt không bao giờ cùng đọc một "thời điểm kết thúc muộn
    // nhất" rồi chồng lên nhau. Tiền không đụng tới: giá đã ở escrow / pending; sweep chi trả dựa vào endDate của CHÍNH
    // dòng này.
    const flipped = await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`gym-membership-stack:${contract.clientId}:${contract.plan.brandId}`}))`;
        const now = new Date();
        const latest = await tx.gymMembershipContract.aggregate({
          where: { clientId: contract.clientId, id: { not: id }, status: 'ACTIVE', plan: { brandId: contract.plan.brandId }, endDate: { gt: now } },
          _max: { endDate: true },
        });
        const { startDate, endDate } = stackedPeriod(now, latest._max.endDate, contract.durationDaysSnapshot);
        return tx.gymMembershipContract.updateMany({
          where: { id, status: 'PENDING_PAYMENT' },
          data: { status: 'ACTIVE', startDate, endDate, paymentTxnId },
        });
      },
      { timeout: 15_000, maxWait: 10_000 },
    );
    return { affected: flipped.count, contract: await prisma.gymMembershipContract.findUnique({ where: { id } }) };
  },

  /** Hủy đơn chưa thanh toán — ghi có điều kiện (FH-5); dòng không còn PENDING_PAYMENT được trả về nguyên vẹn. */
  async cancelIfPending(id: string) {
    await prisma.gymMembershipContract.updateMany({ where: { id, status: 'PENDING_PAYMENT' }, data: { status: 'CANCELLED' } });
    return prisma.gymMembershipContract.findUnique({ where: { id } });
  },

  /**
   * P0 cluster E2 — idempotent: chỉ chuyển PENDING_PAYMENT -> PENDING_ISSUE. Membership đã PENDING_ISSUE (webhook
   * retry) hoặc đã chuyển đi cách khác thì trả về nguyên, để caller biết có phải CHÍNH nó vừa làm chuyển trạng thái.
   * Ghi paymentTxnId ở đây (thường chỉ đặt khi kích hoạt thật) để việc xử lý thủ công của admin sau này có id giao dịch
   * để hoàn tiền mà không phải truyền lại. Ghi có điều kiện (FH-5), như activateIfPending.
   */
  async markPendingIssueIfPending(id: string, paymentTxnId: string) {
    const flipped = await prisma.gymMembershipContract.updateMany({
      where: { id, status: 'PENDING_PAYMENT' },
      data: { status: 'PENDING_ISSUE', paymentTxnId },
    });
    return { affected: flipped.count, contract: await prisma.gymMembershipContract.findUnique({ where: { id } }) };
  },

  /** Hàng đợi admin mà P0 cluster E2 để lại khi chính lần tự hoàn tiền thất bại. */
  async listPendingIssues() {
    return prisma.gymMembershipContract.findMany({
      where: { status: 'PENDING_ISSUE' },
      orderBy: { createdAt: 'asc' },
      include: { gym: { select: { name: true, status: true } } },
    });
  },

  /** Idempotent: chỉ hủy membership ACTIVE (gọi lại khi đã CANCELLED là no-op). */
  async cancelAfterRefund(id: string) {
    const contract = await prisma.gymMembershipContract.findUnique({ where: { id } });
    if (!contract) return null;
    if (contract.status === 'CANCELLED') return contract; // already done — no-op
    return prisma.gymMembershipContract.update({ where: { id }, data: { status: 'CANCELLED' } });
  },

  /**
   * Client tự hủy membership ACTIVE của mình — không hoàn tiền (money-flow plan §2.4). `updateMany` có điều kiện theo
   * status hiện tại nên bấm đúp chỉ lật dòng một lần; caller chỉ đi tiếp giải phóng tiền khi `affected === 1`.
   */
  async cancelByClient(id: string): Promise<{ affected: number; contract: any }> {
    const { count } = await prisma.gymMembershipContract.updateMany({
      where: { id, status: 'ACTIVE' },
      data: { status: 'CANCELLED' },
    });
    const contract = await prisma.gymMembershipContract.findUnique({ where: { id } });
    return { affected: count, contract };
  },

  /** Đóng dấu một lần khi chi trả từ bucket pending đã được giải phóng — chặn giải phóng hai lần. */
  async markPayoutReleased(id: string) {
    return prisma.gymMembershipContract.update({ where: { id }, data: { payoutReleasedAt: new Date() } });
  },

  /**
   * Money-flow plan 1.7: chặn bước clawback hoa hồng giới thiệu của refundByAdmin áp lại mức tăng `clawedBack` nội bộ
   * khi retry sau một bước sau đó lỗi.
   */
  async markClawbackDone(id: string) {
    return prisma.gymMembershipContract.update({ where: { id }, data: { refundClawbackDone: true } });
  },

  /**
   * Membership ACTIVE quá endDate mà chưa ai đọc (nên lazy-expire lúc đọc của `expireIfPastEndDate` chưa chạy). Sweep
   * chi trả phải tự cho chúng hết hạn — nếu không membership không ai tình cờ nhìn tới sẽ giữ tiền chi trả kẹt ở
   * pending mãi, đúng kiểu lỗi "money kẹt vĩnh viễn" mà sweep sinh ra để ngăn.
   */
  async expirePastEndDateBatch(limit: number): Promise<number> {
    const due = await prisma.gymMembershipContract.findMany({
      where: { status: 'ACTIVE', dataOrigin: 'REAL', endDate: { lt: new Date() } },
      take: limit,
      select: { id: true },
    });
    if (due.length === 0) return 0;
    const { count } = await prisma.gymMembershipContract.updateMany({
      where: { id: { in: due.map((d) => d.id) }, status: 'ACTIVE', dataOrigin: 'REAL' },
      data: { status: 'EXPIRED' },
    });
    return count;
  },

  /**
   * P0 cluster E3 — đơn PENDING_PAYMENT chưa ai trả tiền và cũng chưa ai hủy rõ ràng, cũ hơn mốc cho trước.
   */
  async findStalePendingPayments(cutoff: Date, limit: number) {
    return prisma.gymMembershipContract.findMany({
      where: { status: 'PENDING_PAYMENT', dataOrigin: 'REAL', createdAt: { lt: cutoff } },
      take: limit,
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });
  },

  /** Membership EXPIRED mà khoản chi trả cho gym/nền tảng/PT giới thiệu chưa được giải phóng. */
  /** `excludeIds`: membership mà một Gym Case đang giữ (B1) — loại ngay trong truy vấn để dòng bị giữ không bao giờ làm đói cả lô. */
  async findExpiredNotReleased(limit: number, excludeIds: string[] = []) {
    return prisma.gymMembershipContract.findMany({
      where: { status: 'EXPIRED', dataOrigin: 'REAL', payoutReleasedAt: null, paymentTxnId: { not: null }, ...(excludeIds.length ? { id: { notIn: excludeIds } } : {}) },
      include: { referral: true },
      take: limit,
      orderBy: { endDate: 'asc' },
    });
  },
};
