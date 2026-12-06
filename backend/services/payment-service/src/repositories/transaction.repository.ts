import { Prisma } from '../generated/prisma';
import { prisma } from './prisma';

/**
 * Hai giao dịch của cùng một provider mang cùng providerTransactionId. Mã tham chiếu của cổng là khoá duy nhất mà callback mang về, nên không phân biệt được callback trả cho giao dịch nào:
 * không được settle gì dựa trên phỏng đoán.
 */
export class AmbiguousProviderReferenceError extends Error {
  constructor(public readonly provider: unknown, public readonly providerTransactionId: string) {
    super(`more than one transaction has provider reference ${providerTransactionId} - refusing to guess which one a callback is for`);
    this.name = 'AmbiguousProviderReferenceError';
  }
}

export const transactionRepository = {
  async create(data: Prisma.PaymentTransactionCreateInput) {
    return prisma.paymentTransaction.create({ data });
  },

  async findById(id: string) {
    return prisma.paymentTransaction.findUnique({ where: { id } });
  },

  async findByIdempotencyKey(key: string) {
    return prisma.paymentTransaction.findUnique({ where: { idempotencyKey: key } });
  },

  /**
   * Khoanh theo CẢ provider lẫn providerTransactionId: webhook tự nhận là của provider X chỉ được khớp một giao dịch thật sự tạo dưới provider X. Thiếu bộ lọc provider, một event của
   * provider này (ví dụ event ZaloPay giả) có thể khớp và hoàn tất gian lận một giao dịch thật tạo dưới provider khác (ví dụ VNPAY) nếu kẻ tấn công biết/đoán được providerTransactionId của nó.
   */
  async findByProviderTransactionId(providerTransactionId: string, provider: Prisma.PaymentTransactionWhereInput['provider']) {
    // Cột này không có unique index (không đáng chạy migration trên dữ liệu thanh toán thật cho một khoá mà mọi provider ở đây dựng từ uuid hoặc hậu tố ngẫu nhiên), nên tính duy nhất được
    // bảo đảm lúc đọc: hai dòng là lỗi, không bao giờ là "dòng đầu tiên".
    const rows = await prisma.paymentTransaction.findMany({ where: { providerTransactionId, provider }, take: 2 });
    if (rows.length > 1) throw new AmbiguousProviderReferenceError(provider, providerTransactionId);
    return rows[0] ?? null;
  },

  async updateById(id: string, data: Prisma.PaymentTransactionUpdateInput) {
    return prisma.paymentTransaction.update({ where: { id }, data });
  },

  async findByPayerId(payerId: string) {
    return prisma.paymentTransaction.findMany({
      where: { payerId },
      orderBy: { createdAt: 'desc' },
    });
  },

  async findUnprocessedPaid() {
    return prisma.$queryRaw<Array<{ id: string; provider_transaction_id: string | null; extra_data: string | null }>>`
      SELECT whe.id, whe.provider_transaction_id, pt.extra_data
      FROM payment_webhook_events whe
      JOIN payment_transactions pt ON pt.provider_transaction_id = whe.provider_transaction_id
      WHERE whe.processed_at IS NULL
        AND pt.status = 'PAID'
        AND whe.retry_count < 10
      ORDER BY whe.created_at ASC
    `;
  },

  /** Các giao dịch chuyển ví GYM_MEMBERSHIP / PT_CONTRACT đã PAID nhưng chưa được kích hoạt ở service phía sau. */
  async findPendingActivation(maxRetries = 10) {
    return prisma.paymentTransaction.findMany({
      where: {
        status: 'PAID',
        activationStatus: 'PENDING',
        activationRetryCount: { lt: maxRetries },
        purpose: { not: 'REFUND' },
      },
      orderBy: { createdAt: 'asc' },
    });
  },

  /** Các giao dịch REFUND đã PAID nhưng entity phía sau chưa bị huỷ. */
  async findPendingRefundCancellation(maxRetries = 10) {
    return prisma.paymentTransaction.findMany({
      where: {
        purpose: 'REFUND',
        status: 'PAID',
        activationStatus: 'PENDING',
        activationRetryCount: { lt: maxRetries },
      },
      orderBy: { createdAt: 'asc' },
    });
  },

  async markActivated(id: string) {
    return prisma.paymentTransaction.update({ where: { id }, data: { activationStatus: 'ACTIVATED' } });
  },

  async incrementActivationRetry(id: string) {
    return prisma.paymentTransaction.update({
      where: { id },
      data: { activationRetryCount: { increment: 1 }, lastActivationRetryAt: new Date() },
    });
  },

  /**
   * Mọi khoản mua còn mở (không phải nạp ví, luồng đó đã bỏ), bất kể tuổi. Checkout được tạo ở PENDING và không bao giờ chuyển sang PROCESSING ở đâu trong code (chỉ luồng nạp ví cũ dùng PROCESSING),
   * nên lọc riêng PROCESSING sẽ không bao giờ khớp một khoản mua thật. Đưa cho webhook.service.pollAndSettle mỗi chu kỳ đối soát để cổng không có IPN truy cập được (ZaloPay ở deployment này) vẫn được
   * xác nhận trước khi sweep timeout của findStaleProcessing chuyển nó sang FAILED.
   */
  async findProcessingNonTopup() {
    return prisma.paymentTransaction.findMany({
      where: { status: { in: ['PENDING', 'PROCESSING'] }, purpose: { not: 'WALLET_TOPUP' } },
      orderBy: { createdAt: 'asc' },
    });
  },

  /**
   * Giao dịch kẹt mở quá cửa sổ timeout (tách theo purpose, xem reconciliation.service.ts). PENDING được tính cùng với PROCESSING: checkout trả thẳng cổng được tạo ở PENDING và không bao giờ sang PROCESSING,
   * nên lọc riêng PROCESSING để mọi khoản mua không-nạp-ví bị bỏ dở nằm PENDING mãi thay vì cuối cùng timeout sang FAILED.
   */
  async findStaleProcessing(purposeFilter: 'topup' | 'non-topup', staleMinutes: number) {
    const clause = purposeFilter === 'topup' ? Prisma.sql`"purpose" = 'WALLET_TOPUP'` : Prisma.sql`"purpose" != 'WALLET_TOPUP'`;
    // Giao dịch chi của một khoản rút được tạo PENDING lúc approve() và giữ PENDING đến markPaid. Với khoản rút lớn (bốn mắt) việc chờ đó là hợp lệ (một admin đã duyệt, admin thứ hai chưa chi), nên sweep không được
    // đánh dấu nó FAILED (trang từng hiện FAILED rồi lật sang PAID khi admin 2 chi). Nó chỉ "quá hạn" khi yêu cầu rút của nó đã ở trạng thái cuối (REJECTED / PAID); yêu cầu còn PENDING hoặc APPROVED đang chờ
    // một người, không phải bị kẹt. Khoá của giao dịch chi là `WITHDRAWAL:<request id>` (withdrawal.service.ts getOrCreatePayoutTransaction).
    const awaitingAdmin = Prisma.sql`NOT ("purpose" = 'WITHDRAWAL' AND "idempotency_key" IN (
          SELECT 'WITHDRAWAL:' || w.id FROM withdrawal_requests w WHERE w.status IN ('PENDING', 'APPROVED')
        ))`;
    return prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT id FROM payment_transactions
      WHERE status IN ('PENDING', 'PROCESSING')
        AND ${clause}
        AND ${awaitingAdmin}
        AND updated_at < NOW() - (${staleMinutes} || ' minutes')::INTERVAL
    `);
  },

  /** FAILED chỉ từ trạng thái còn mở, không bao giờ hạ PAID/REFUNDED/CANCELLED. True nếu đã chuyển. */
  async markFailedIfOpen(id: string) {
    const { count } = await prisma.paymentTransaction.updateMany({
      where: { id, status: { in: ['PENDING', 'PROCESSING'] } },
      data: { status: 'FAILED', failedAt: new Date() },
    });
    return count > 0;
  },

  async markFailed(id: string) {
    return prisma.paymentTransaction.update({ where: { id }, data: { status: 'FAILED', failedAt: new Date() } });
  },

  async findCommissionByTransactionId(paymentTransactionId: string) {
    return prisma.platformCommission.findFirst({ where: { paymentTransactionId } });
  },

  /** Danh sách giao dịch cho admin, mới nhất trước, có trần để endpoint không bị dùng để kéo cả bảng trong một request. */
  async findRecent(limit: number) {
    return prisma.paymentTransaction.findMany({
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
  },

  /**
   * Các giao dịch mà cổng báo số tiền khác giá (metadata.gatewayDiscrepancy, ghi bởi gateway-amount.ts#recordGatewayDiscrepancy). Chúng KHÔNG được settle: chờ ở đây cho người hoàn tiền hoặc đối soát tiền mặt ở cổng.
   */
  async findWithGatewayDiscrepancy(limit: number) {
    const rows = await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT id FROM payment_transactions
      WHERE metadata->'gatewayDiscrepancy' IS NOT NULL
      ORDER BY updated_at DESC
      LIMIT ${limit}
    `);
    if (rows.length === 0) return [];
    return prisma.paymentTransaction.findMany({
      where: { id: { in: rows.map((r) => r.id) } },
      orderBy: { updatedAt: 'desc' },
    });
  },

  /** Danh sách hoa hồng cho admin, mới nhất trước, cùng lý do về trần như findRecent. */
  async findRecentCommissions(limit: number) {
    return prisma.platformCommission.findMany({
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
  },
};
