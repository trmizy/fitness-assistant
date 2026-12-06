export interface PaymentIntentResult {
  providerTransactionId: string;
  redirectUrl: string | null;
  qrCodeUrl: string | null;
  /**
   * Giá trị riêng của từng provider mà caller phải lưu vào PaymentTransaction.metadata
   * (ví dụ vnp_CreateDate của VNPay: querydr cần đúng chuỗi GMT+7 ban đầu theo spec, không suy ra được từ
   * createdAt).
   */
  metadata?: Record<string, unknown>;
}

/**
 * Kết quả webhook không phụ thuộc provider. Provider mới điền `normalized` để route webhook không phải rẽ
 * nhánh theo từng provider. `providerTransactionId` PHẢI bằng giá trị đã lưu trên giao dịch lúc tạo (xem
 * wallet.routes), nếu không event sẽ không khớp giao dịch nào.
 */
export interface NormalizedWebhookEvent {
  providerEventId: string;
  providerTransactionId: string;
  status: 'PAID' | 'FAILED';
  /** Payload đã parse, lưu vào WebhookEvent.payload để đối soát. */
  raw?: Record<string, unknown>;
  /**
   * Số tiền cổng NÓI là đã thu, đã đổi về VNĐ nguyên dạng chuỗi chữ số (VNPay: vnp_Amount / 100 bằng số
   * nguyên; ZaloPay báo VNĐ thường nên lấy nguyên chữ số, xem parseGatewayAmountVnd). null = callback không có
   * số tiền dùng được (thiếu, không phải số, có phần lẻ, âm); event PAID mà amount null thì không bao giờ được
   * settle. MỌI provider đều phải điền; đường settle (handleEvent) so nó với giá của giao dịch (xem gateway-amount.ts).
   */
  paidAmountVnd?: string | null;
}

export interface WebhookVerifyResult {
  valid: boolean;
  /**
   * Lý do callback bị từ chối khi valid = false, với provider có phân biệt. Cho route trả đúng mã phản hồi của
   * cổng (IPN VNPay: 97 sai chữ ký, 01 không thấy đơn/merchant, 04 số tiền không hợp lệ; ZaloPay: -1 kèm
   * message) thay vì coi mọi lần từ chối là lỗi chữ ký. MERCHANT_MISMATCH = chữ ký đúng nhưng gửi cho
   * merchant/app id khác.
   */
  reason?: 'BAD_SIGNATURE' | 'MISSING_REFERENCE' | 'MERCHANT_MISMATCH' | 'CURRENCY_MISMATCH';
  normalized?: NormalizedWebhookEvent;
}

export interface RefundResult {
  success: boolean;
  providerRefundId?: string;
}

export type ProviderTxnStatus = 'PAID' | 'FAILED' | 'PENDING';

/**
 * Kết quả poll trạng thái có kèm số tiền cổng báo đã thu. pollAndSettle ưu tiên cái này hơn
 * queryTransactionStatus nếu provider có hỗ trợ, vì 'PAID' trơn không có số tiền và PAID không có số tiền
 * thì không được phép settle tiền.
 */
export interface GatewayQueryResult {
  status: ProviderTxnStatus;
  /** VNĐ nguyên mà cổng nói đã thu; null/undefined = không báo hoặc không dùng được. */
  paidAmountVnd?: string | null;
  /** Payload gốc của cổng, giữ lại cho audit. */
  raw?: Record<string, unknown>;
}

export interface PaymentProvider {
  createPaymentIntent(params: {
    transactionId: string;
    amount: number;
    orderInfo: string;
    extraData?: string;
    /** 'mobile' → deep link `fitnessassistant://` của app (chỉ ZaloPay đọc trực tiếp field này: nó nhúng
     *  URL return của mình vào chính request gửi cổng, còn VNPay quay về /vnpay/return của service này trước
     *  rồi chọn redirect cuối từ metadata đã lưu của giao dịch). */
    platform?: 'web' | 'mobile';
    /** Chỉ VNPay đọc field này, xem checkoutSchema trong internal.routes.ts. */
    returnBaseUrl?: string;
  }): Promise<PaymentIntentResult>;

  verifyWebhookSignature(rawBody: Buffer): WebhookVerifyResult;

  refund(params: {
    transactionId: string;
    providerTransactionId: string;
    amount: number;
    reason?: string;
  }): Promise<RefundResult>;

  /**
   * Tuỳ chọn: hỏi chủ động cổng về trạng thái (VNPay querydr, ZaloPay /v2/query). Cho phép deployment
   * local/dev xác nhận thanh toán bằng poll thay vì cần endpoint IPN công khai.
   */
  queryTransactionStatus?(txn: {
    id: string;
    providerTransactionId: string | null;
    amount: number;
    createdAt: Date;
    metadata?: unknown;
  }): Promise<ProviderTxnStatus>;

  /** Cùng là poll nhưng trả thêm số tiền cổng báo. Xem GatewayQueryResult. */
  queryGatewayResult?(txn: {
    id: string;
    providerTransactionId: string | null;
    amount: number;
    createdAt: Date;
    metadata?: unknown;
  }): Promise<GatewayQueryResult>;
}
