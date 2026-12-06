import { Prisma, WalletOwnerType, WithdrawalRequestStatus } from '../generated/prisma';
import { prisma } from './prisma';

const ZERO = new Prisma.Decimal(0);

export const withdrawalRepository = {
  create: (data: {
    walletId: string;
    ownerType: WalletOwnerType;
    ownerId: string;
    amount: Prisma.Decimal;
    payoutInfo: string;
    requestedByUserId?: string;
    payoutSource?: string;
  }) => prisma.withdrawalRequest.create({ data: { ...data, status: 'PENDING' } }),

  findById: (id: string) => prisma.withdrawalRequest.findUnique({ where: { id } }),

  findByWallet: (walletId: string) =>
    prisma.withdrawalRequest.findMany({ where: { walletId }, orderBy: { createdAt: 'desc' } }),

  /**
   * Phục vụ hàng đợi xử lý của admin (GET /admin/payments/withdrawals): mọi thứ còn chờ chuyển khoản ngân hàng thật. APPROVED phải được giữ lại: "Duyệt" là bước khoá-để-chi-sau tuỳ chọn
   * (xem withdrawal.service.ts#approve), không phải trạng thái cuối, và admin duyệt bây giờ để chi sau cần tìm lại được yêu cầu. Ban đầu chỉ có PENDING, lặng lẽ làm mất mọi yêu cầu đã duyệt
   * nhưng chưa chi khỏi hàng đợi của chính admin ngay khi họ bấm "Duyệt" (phát hiện khi chạy thật qua TC-WD-007 trong bộ E2E: admin duyệt xong thì không bao giờ thấy lại để đánh dấu đã chi).
   */
  listPending: (limit = 100) =>
    prisma.withdrawalRequest.findMany({
      where: { status: { in: ['PENDING', 'APPROVED'] } },
      orderBy: { createdAt: 'asc' },
      take: limit,
    }),

  listByStatus: (status: WithdrawalRequestStatus, limit = 100) =>
    prisma.withdrawalRequest.findMany({ where: { status }, orderBy: { createdAt: 'asc' }, take: limit }),

  /**
   * "Số dư khả dụng trừ đi các yêu cầu đang chờ". Vẫn cần cho nhánh CLIENT của requestWithdrawal, vì số rút được của client tính từ tổng các khoản ghi có sổ cái (nguồn hoàn tiền/bồi thường),
   * không phải từ wallet.availableBalance trực tiếp; công thức đó không có cách nào khác để biết một yêu cầu APPROVED chưa chi.
   *
   * Mọi chỗ khác dùng sumPendingAmount thay thế. Vì approve() giờ thật sự chuyển số tiền của yêu cầu APPROVED từ availableBalance sang lockedBalance, wallet.availableBalance đã tự phản ánh khoản giảm
   * đó; trừ nó lần nữa ở đây sẽ đếm đôi. Chỉ yêu cầu còn PENDING (chưa có gì di chuyển) mới cần trừ khỏi availableBalance thô.
   */
  async sumOpenAmount(walletId: string): Promise<Prisma.Decimal> {
    const rows = await prisma.withdrawalRequest.aggregate({
      where: { walletId, status: { in: ['PENDING', 'APPROVED'] } },
      _sum: { amount: true },
    });
    return rows._sum.amount ?? ZERO;
  },

  /** Xem comment của sumOpenAmount về lý do đây là hàm dùng với wallet.availableBalance trực tiếp (nhánh không phải CLIENT của requestWithdrawal). */
  async sumPendingAmount(walletId: string): Promise<Prisma.Decimal> {
    const rows = await prisma.withdrawalRequest.aggregate({
      where: { walletId, status: 'PENDING' },
      _sum: { amount: true },
    });
    return rows._sum.amount ?? ZERO;
  },

  /** Tiền đã chi qua luồng này: trừ khỏi tổng các khoản ghi có nguồn hoàn tiền của ví CLIENT để cùng một đồng hoàn không rút được hai lần. */
  async sumPaidAmount(walletId: string): Promise<Prisma.Decimal> {
    const rows = await prisma.withdrawalRequest.aggregate({
      where: { walletId, status: 'PAID' },
      _sum: { amount: true },
    });
    return rows._sum.amount ?? ZERO;
  },

  updateStatus: (
    id: string,
    status: WithdrawalRequestStatus,
    extra?: Prisma.WithdrawalRequestUpdateInput,
  ) => prisma.withdrawalRequest.update({ where: { id }, data: { status, ...extra } }),

  /**
   * "Ví khách chỉ rút được phần tiền có nguồn gốc hoàn trả". WalletLedgerEntry không có field "reason" có cấu trúc (thay đổi schema lớn hơn phạm vi của luồng tối giản này), nên hàm này khớp theo mô tả mà mọi
   * nơi ghi có hoàn tiền/bồi thường đã ghi (contract-ledger.service.ts, membership-ledger.service.ts): "refund" hoặc "compensation". Ghi nhận là hạn chế đã biết: một mô tả tự do sau này không chứa từ nào trong
   * hai từ đó sẽ bị đếm thiếu, không bao giờ đếm thừa (client mất số rút được chứ không bao giờ nhận tiền không đáng có), tức là hướng an toàn hơn để một hạn chế hỏng.
   */
  async sumRefundSourcedCredits(walletId: string): Promise<Prisma.Decimal> {
    const rows = await prisma.walletLedgerEntry.findMany({
      where: {
        walletId,
        entryType: 'CREDIT',
        bucket: 'AVAILABLE',
        OR: [
          { description: { contains: 'refund', mode: 'insensitive' } },
          { description: { contains: 'compensation', mode: 'insensitive' } },
        ],
      },
      select: { amount: true },
    });
    return rows.reduce((sum, r) => sum.plus(r.amount), ZERO);
  },
};
