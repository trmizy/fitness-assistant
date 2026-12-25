/**
 * Gọi payment-service để thanh toán/giải ngân/hoàn tiền cho các giao dịch của ai-service: mua gói tập và
 * Personalized Service (checkout cổng thanh toán), release, refund và hoàn tiền một giao dịch. Mọi lời gọi đi qua
 * requestService (Lambda invoke hoặc HTTP) kèm header `x-service-secret`.
 */
import { requestService } from "./service-lambda.client";

// Secret service-to-service gửi trong header `x-service-secret`. Nếu env INTERNAL_SERVICE_SECRET không đặt thì
// rơi về giá trị mặc định công khai của dev; production phải đặt biến này.
const INTERNAL_SERVICE_SECRET =
  process.env.INTERNAL_SERVICE_SECRET ||
  "dev_internal_service_secret_change_in_production";

const headers = { "x-service-secret": INTERNAL_SERVICE_SECRET };

export interface WalletTransferResult {
  status: "PAID" | "FAILED";
  transactionId: string;
  failureReason?: string;
}

export interface RefundResult {
  transactionId: string;
  status: string;
  refundAmount: number;
}

export interface CheckoutResult {
  transactionId: string;
  status: string;
  redirectUrl: string | null;
  qrCodeUrl: string | null;
  provider: string;
}

export interface OrderReleaseResult {
  released: { pt: string; platform: string };
}

export interface OrderRefundResult {
  refund: string;
  clawedBack: { pt: string; platform: string };
  shortfall: string;
}

export class PaymentClientError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly httpStatus: number,
  ) {
    super(message);
  }
}

export const paymentClient = {
  /**
   * P0 cụm C2: mở checkout qua cổng thanh toán cho đơn Personalized PT Service (mặc định) hoặc gói tập PT
   * (`purpose`/`relatedEntityType` = TRAINING_PACKAGE_PURCHASE). Người mua trả thẳng cho cổng; đơn chỉ được kích hoạt
   * khi webhook của payment-service xác nhận và gọi lại .../activate-after-payment, không bao giờ dựa vào response này.
   * Thay cho walletTransfer, vì walletTransfer cần số dư ví nạp sẵn mà nay không còn (đã tắt nạp ví).
   * Lỗi từ payment-service được ném lại với `code` và `status` (mặc định 502).
   */
  async checkout(params: {
    orderId: string;
    sellerId: string;
    buyerId: string;
    amount: number;
    platformRate: string;
    idempotencyKey: string;
    provider?: string;
    orderInfo?: string;
    platform?: "web" | "mobile";
    returnBaseUrl?: string;
    purpose?: "PERSONALIZED_SERVICE_PURCHASE" | "TRAINING_PACKAGE_PURCHASE";
    relatedEntityType?: "PERSONALIZED_SERVICE_PURCHASE" | "TRAINING_PACKAGE_PURCHASE";
  }): Promise<CheckoutResult> {
    const platformRateNum = Number(params.platformRate);
    try {
      const { data } = await requestService({
        service: "payment",
        method: "POST",
        path: "/internal/payments/checkout",
        body: {
          purpose: params.purpose ?? "PERSONALIZED_SERVICE_PURCHASE",
          relatedEntityType: params.relatedEntityType ?? "PERSONALIZED_SERVICE_PURCHASE",
          relatedEntityId: params.orderId,
          amount: params.amount,
          rates: { platformRate: params.platformRate, ptRate: (1 - platformRateNum).toFixed(4), gymRate: "0" },
          parties: { ptUserId: params.sellerId, clientUserId: params.buyerId },
          idempotencyKey: params.idempotencyKey,
          initiatedBy: params.buyerId,
          sourceService: "ai-service",
          provider: params.provider,
          orderInfo: params.orderInfo,
          platform: params.platform,
          returnBaseUrl: params.returnBaseUrl,
        },
        headers,
        timeoutMs: 20_000,
      });
      return data.data as CheckoutResult;
    } catch (e: any) {
      const code = e?.response?.data?.error?.code || "CHECKOUT_FAILED";
      throw Object.assign(new Error(e?.response?.data?.error?.message || code), {
        code,
        status: e?.response?.status || 502,
      });
    }
  },

  /**
   * Gateway checkout for a Gymini AI plan (VIP / PT Pro). Platform-only revenue: no PT, no gym —
   * the whole price is the platform's (rates 1/0/0, no ptUserId). Activates only on payment-service's
   * callback (POST /internal/ai-subscriptions/orders/:id/activate-after-payment), never on this response.
   */
  async checkoutAiSubscription(params: {
    orderId: string;
    buyerId: string;
    amount: number;
    idempotencyKey: string;
    provider?: string;
    orderInfo?: string;
    platform?: "web" | "mobile";
    returnBaseUrl?: string;
  }): Promise<CheckoutResult> {
    try {
      const { data } = await requestService({
        service: "payment",
        method: "POST",
        path: "/internal/payments/checkout",
        body: {
          purpose: "AI_SUBSCRIPTION",
          relatedEntityType: "AI_SUBSCRIPTION",
          relatedEntityId: params.orderId,
          amount: params.amount,
          rates: { platformRate: "1", ptRate: "0", gymRate: "0" },
          parties: { clientUserId: params.buyerId },
          idempotencyKey: params.idempotencyKey,
          initiatedBy: params.buyerId,
          sourceService: "ai-service",
          provider: params.provider,
          orderInfo: params.orderInfo,
          platform: params.platform,
          returnBaseUrl: params.returnBaseUrl,
        },
        headers,
        timeoutMs: 20_000,
      });
      return data.data as CheckoutResult;
    } catch (e: any) {
      const code = e?.response?.data?.error?.code || "CHECKOUT_FAILED";
      throw Object.assign(new Error(e?.response?.data?.error?.message || code), {
        code,
        status: e?.response?.status || 502,
      });
    }
  },

  // Đọc một giao dịch (dùng khi đối soát trạng thái thanh toán).
  async getTransaction(transactionId: string): Promise<any> {
    const { data } = await requestService({
      service: "payment",
      method: "GET",
      path: `/internal/payments/${transactionId}`,
      headers,
      timeoutMs: 10_000,
    });
    return data.data;
  },

  /**
   * P0 cụm C3: người mua đã chấp nhận (hoặc auto-accept): phần tiền đang treo (pending) của PT và nền tảng
   * của đơn này trở thành rút được. Không bắt lỗi ở đây; người gọi tự xử lý và có thể gọi lại với cùng idempotencyKey.
   */
  async releaseOrder(params: {
    transactionId: string;
    price: number;
    platformRate: string;
    parties: { ptUserId: string; clientUserId: string };
    label: string;
    idempotencyKey: string;
  }): Promise<OrderReleaseResult> {
    const platform = Number(params.platformRate);
    const { data } = await requestService({
      service: "payment",
      method: "POST",
      path: "/internal/personalized-service/release",
      body: {
        transactionId: params.transactionId,
        price: String(params.price),
        rates: { platformRate: params.platformRate, ptRate: (1 - platform).toFixed(4) },
        parties: params.parties,
        label: params.label,
        idempotencyKey: params.idempotencyKey,
      },
      headers,
      timeoutMs: 15_000,
    });
    return data.data as OrderReleaseResult;
  },

  /**
   * P0 cụm C4/C5: trả lại cho client `refundAmount`, trừ từ phần pending trước, rồi thu hồi từ phần available;
   * nếu vẫn thiếu thì ghi một khoản nợ PartnerReceivable lên PT (client luôn được hoàn đủ).
   */
  async refundOrder(params: {
    transactionId: string;
    refundAmount: number;
    platformRate: string;
    parties: { ptUserId: string; clientUserId: string };
    label: string;
    idempotencyKey: string;
  }): Promise<OrderRefundResult> {
    const platform = Number(params.platformRate);
    const { data } = await requestService({
      service: "payment",
      method: "POST",
      path: "/internal/personalized-service/refund",
      body: {
        transactionId: params.transactionId,
        refundAmount: String(params.refundAmount),
        rates: { platformRate: params.platformRate, ptRate: (1 - platform).toFixed(4) },
        parties: params.parties,
        label: params.label,
        idempotencyKey: params.idempotencyKey,
      },
      headers,
      timeoutMs: 15_000,
    });
    return data.data as OrderRefundResult;
  },
  // Chuyển tiền ví client (người mua) sang ví PT (người bán) trong một bước. Hiện KHÔNG còn luồng nào gọi (gói tập đã chuyển
  // sang checkout cổng); trả `status` PAID hoặc FAILED. Người gọi phải truyền idempotencyKey.
  async walletTransfer(params: {
    payerOwnerId: string;
    receiverOwnerId: string;
    amount: number;
    relatedEntityId: string;
    idempotencyKey: string;
    initiatedBy: string;
    // Mặc định giữ nguyên lời gọi mua TrainingPackage hiện có của marketplace.service.ts (trước đây không truyền
    // hai trường này). personalized-service.service.ts truyền PERSONALIZED_SERVICE_PURCHASE tường minh; nếu không,
    // mọi đơn Personalized Service sẽ bị ghi sổ nhầm thành mua TrainingPackage, làm sai báo cáo/đối soát của payment-service.
    purpose?: "TRAINING_PACKAGE_PURCHASE" | "PERSONALIZED_SERVICE_PURCHASE";
    relatedEntityType?: "TRAINING_PACKAGE_PURCHASE" | "PERSONALIZED_SERVICE_PURCHASE";
  }): Promise<WalletTransferResult> {
    const { data } = await requestService({
      service: "payment",
      method: "POST",
      path: "/internal/payments/wallet-transfer",
      body: {
        // Cụm C1: người trả luôn trừ từ ví CLIENT (cá nhân) của mình dù đang giữ role nào khác, còn người nhận không bao giờ
        // là client: cả hai nơi gọi hàm này (mua TrainingPackage và, trước bản sửa C2/C3, mua Personalized Service) đều bắt
        // seller qua assertApprovedPtSeller / assertApprovedPt trước, nên người nhận luôn là PT đã duyệt. Từng ghi có vào
        // ví kiểu "CLIENT" theo userId của PT khiến GET /me/pt-wallet và POST /me/withdrawals (đều khoá cứng vào ví PT)
        // không thấy hay rút được tiền đó.
        payerOwnerType: "CLIENT",
        payerOwnerId: params.payerOwnerId,
        receiverOwnerType: "PT",
        receiverOwnerId: params.receiverOwnerId,
        amount: params.amount,
        purpose: params.purpose ?? "TRAINING_PACKAGE_PURCHASE",
        relatedEntityType: params.relatedEntityType ?? "TRAINING_PACKAGE_PURCHASE",
        relatedEntityId: params.relatedEntityId,
        idempotencyKey: params.idempotencyKey,
        initiatedBy: params.initiatedBy,
        sourceService: "ai-service",
      },
      headers,
      timeoutMs: 15_000,
    });
    return data.data as WalletTransferResult;
  },

  // Dùng lại endpoint hoàn tiền một phần chung CÓ SẴN của payment-service (cùng endpoint gym-service dùng khi
  // huỷ membership sớm), không tạo cơ chế refund/escrow mới. `idempotencyKey` nên xác định theo (đơn, số tiền)
  // để bấm đúp hay thử lại sẽ nhận lại cùng kết quả thay vì hoàn hai lần; số tiền khác thì có key mới và giao dịch
  // mới, có chủ đích (cho admin thử lại với số tiền đã sửa sau một lần lỗi hợp lệ). Lỗi được bọc thành PaymentClientError.
  async refundTransaction(
    originalTransactionId: string,
    params: { refundAmount: number; initiatedBy: string; reason: string; idempotencyKey: string },
  ): Promise<RefundResult> {
    try {
      const { data } = await requestService({
        service: "payment",
        method: "POST",
        path: `/internal/payments/${originalTransactionId}/refund`,
        body: params,
        headers,
        timeoutMs: 15_000,
      });
      return data.data as RefundResult;
    } catch (err: any) {
      const status = err?.response?.status ?? 500;
      const code = err?.response?.data?.error?.code ?? "REFUND_FAILED";
      throw new PaymentClientError(
        err?.response?.data?.error?.message ?? code,
        code,
        status,
      );
    }
  },
};
