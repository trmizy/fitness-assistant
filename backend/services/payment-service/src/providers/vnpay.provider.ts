import crypto from 'crypto';
import { randomUUID } from 'crypto';
import axios from 'axios';
import { logger } from '@gym-coach/shared';
import { safeEqualHex } from './signature-util';
import type {
  PaymentProvider,
  PaymentIntentResult,
  WebhookVerifyResult,
  RefundResult,
  ProviderTxnStatus,
  GatewayQueryResult,
} from './payment-provider.interface';

// VNPay v2.1.0, mặc định trỏ sandbox. Tài liệu: https://sandbox.vnpayment.vn/apis/
const PAY_URL = process.env.VNPAY_URL ?? 'https://sandbox.vnpayment.vn/paymentv2/vpcpay.html';
const API_URL = process.env.VNPAY_API_URL ?? 'https://sandbox.vnpayment.vn/merchant_webapi/api/transaction';
const TMN_CODE = process.env.VNPAY_TMN_CODE ?? '';
const HASH_SECRET = process.env.VNPAY_HASH_SECRET ?? '';
const RETURN_URL = process.env.VNPAY_RETURN_URL ?? 'http://localhost:3007/payments/vnpay/return';
// Chế độ demo: bỏ qua trang checkout của VNPay (cần merchant đã kích hoạt) và đưa trình duyệt sang một trang
// checkout giả lập chạy local. Mọi bước còn lại (ký, xác minh return URL, cộng tiền, chống cộng hai lần) vẫn
// chạy code THẬT; chỉ cần có HASH_SECRET nào đó để ký/xác minh nội bộ nhất quán, không cần merchant hợp lệ.
//
// Lưu ý an toàn: trang giả lập ký một return "thanh toán thành công" bằng chính hash secret của mình cho bất
// kỳ ai mở trang, tức là về bản chất nó là nút in tiền. Vì vậy nó không bao giờ được bật ở production
// (Dockerfile đặt NODE_ENV=production) dù VNPAY_SIMULATE là gì. Triển khai nào đòi bật ở production sẽ bị log
// lỗi to lúc khởi động và vẫn dùng trang VNPay thật.
const SIMULATE_REQUESTED = (process.env.VNPAY_SIMULATE ?? 'false').toLowerCase() === 'true';
const IS_PRODUCTION = (process.env.NODE_ENV ?? '').toLowerCase() === 'production';
const SIMULATE = SIMULATE_REQUESTED && !IS_PRODUCTION;
if (SIMULATE_REQUESTED && IS_PRODUCTION) {
  logger.error('[VNPay] VNPAY_SIMULATE=true is IGNORED because NODE_ENV=production — the simulated checkout would let anyone mark a payment as paid');
}

/** True chỉ khi checkout demo được phép tồn tại (không bao giờ ở production). Dùng chung với route /vnpay/sim. */
export function isVnpaySimulateEnabled(): boolean {
  return SIMULATE;
}

/**
 * Merchant code mà callback thật phải mang. Checkout giả lập đóng dấu 'DEMO' khi chưa cấu hình merchant
 * (xem buildSimulatedReturnQuery), nên 'DEMO' chỉ được chấp nhận khi đang simulate.
 * Rỗng = không biết merchant nào, khi đó callback PAID bị từ chối (fail closed).
 */
function expectedTmnCode(): string {
  return TMN_CODE || (SIMULATE ? 'DEMO' : '');
}

/**
 * vnp_Amount của VNPay là giá VNĐ nhân 100 (đơn vị nhỏ của họ; checkout của mình gửi `BigInt(amount) * 100n`).
 * Hàm này là phép ngược chính xác, chỉ dùng số nguyên: trả số VNĐ nguyên dạng chuỗi chữ số, hoặc null khi giá trị
 * thiếu, không thuần chữ số, hoặc không phải số VNĐ nguyên (phần dư khi chia 100 thì checkout của mình không bao
 * giờ tạo ra).
 */
export function vnpayMinorToVnd(vnpAmount: unknown): string | null {
  if (typeof vnpAmount !== 'string' || !/^\d{1,18}$/.test(vnpAmount)) return null;
  const minor = BigInt(vnpAmount);
  if (minor % 100n !== 0n) return null;
  return (minor / 100n).toString();
}

/**
 * Các field VNPay ký trong response của querydr, theo đúng thứ tự trong tài liệu tích hợp (nối bằng '|', field
 * thiếu là chuỗi rỗng, HMAC-SHA512 bằng hash secret của merchant, gửi lại ở vnp_SecureHash). Công thức này
 * khác với cách ký query string của IPN/return ở dưới.
 */
const QUERYDR_RESPONSE_SIGNED_FIELDS = [
  'vnp_ResponseId', 'vnp_Command', 'vnp_ResponseCode', 'vnp_Message', 'vnp_TmnCode', 'vnp_TxnRef', 'vnp_Amount',
  'vnp_BankCode', 'vnp_PayDate', 'vnp_TransactionNo', 'vnp_TransactionType', 'vnp_TransactionStatus', 'vnp_OrderInfo',
  'vnp_PromotionCode', 'vnp_PromotionAmount',
] as const;

/** True chỉ khi response querydr có vnp_SecureHash đúng của mình (HMAC-SHA512 trên các field ở trên). */
export function isQuerydrResponseSigned(data: Record<string, unknown>): boolean {
  if (!HASH_SECRET) return false;
  const hashData = QUERYDR_RESPONSE_SIGNED_FIELDS.map((f) => (data[f] === undefined || data[f] === null ? '' : String(data[f]))).join('|');
  return safeEqualHex(hmac512(hashData), data.vnp_SecureHash);
}

const PUBLIC_BASE = process.env.PAYMENT_PUBLIC_URL ?? 'http://localhost:3007';

function hmac512(data: string): string {
  return crypto.createHmac('sha512', HASH_SECRET).update(Buffer.from(data, 'utf-8')).digest('hex');
}

/** yyyyMMddHHmmss theo GMT+7 (VNPay yêu cầu giờ Việt Nam bất kể timezone của server). */
function formatVnpDate(d: Date): string {
  const t = new Date(d.getTime() + 7 * 60 * 60 * 1000);
  const p = (n: number, l = 2) => String(n).padStart(l, '0');
  return `${t.getUTCFullYear()}${p(t.getUTCMonth() + 1)}${p(t.getUTCDate())}${p(t.getUTCHours())}${p(t.getUTCMinutes())}${p(t.getUTCSeconds())}`;
}

/**
 * Cùng một query VNPay có hai cách encode ngoài thực tế:
 *  - 'uri-component': encodeURIComponent, khoảng trắng thành '+'. Giữ nguyên ! ' ( ) * . Đây là cách mình GỬI khi
 *    tạo checkout (sandbox VNPay chấp nhận, kể cả OrderInfo có ngoặc).
 *  - 'urlencode': urlencode kiểu PHP (RFC 1738), encode thêm ! ' ( ) * thành %21 %27 %28 %29 %2A. Đây là cách VNPay
 *    ký return / IPN của chính họ, nên vnp_OrderInfo như "Truc tiep 4 buoi (dia diem rieng)" chỉ xác minh được
 *    bằng cách này.
 * Đã gặp trường hợp VNPay trả ResponseCode 00 nhưng mình tính hash theo 'uri-component' nên không bao giờ khớp,
 * trang báo status=invalid và tiền không được ghi nhận. Phần tạo checkout giữ nguyên; phần xác minh chấp nhận cả hai.
 */
export type VnpEncoding = 'uri-component' | 'urlencode';
export function encodeUrlencode(s: string): string {
  return encodeURIComponent(s)
    .replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
    .replace(/%20/g, '+');
}

/**
 * Encode query theo chuẩn tham chiếu của VNPay: key sắp xếp theo alphabet, key/value qua encodeURIComponent
 * với khoảng trắng thành '+'. CÙNG một chuỗi này vừa dùng để ký vừa dùng dựng query redirect (theo demo Node
 * chính thức của VNPay). Field rỗng/undefined/null bị bỏ trước khi ký.
 */
export function buildSignedQuery(
  params: Record<string, string>,
  encoding: VnpEncoding = 'uri-component',
): { query: string; signature: string } {
  const enc = encoding === 'urlencode' ? encodeUrlencode : (s: string) => encodeURIComponent(s).replace(/%20/g, '+');
  const query = Object.keys(params)
    .filter((k) => params[k] !== undefined && params[k] !== null && params[k] !== '')
    .sort()
    .map((k) => `${enc(k)}=${enc(params[k])}`)
    .join('&');
  return { query, signature: hmac512(query) };
}

/**
 * Các vnp_ResponseCode nghĩa là "lần thanh toán này đã không thành và sẽ không bao giờ thành":
 * 24 = người trả huỷ, 11 = hết hạn thanh toán, 09/10/12/13/79 = lỗi thẻ/tài khoản/OTP/mật khẩu,
 * 51 = không đủ số dư, 65 = vượt hạn mức ngày, 75 = ngân hàng đang bảo trì. Cố ý KHÔNG đưa vào:
 * 07 (đã trừ tiền nhưng bị nghi ngờ, không phải thất bại) và 99 (không xác định); hai mã này để mở cho
 * querydr/đối soát quyết định.
 */
const VNPAY_DEFINITIVE_FAILURE_CODES = new Set(['09', '10', '11', '12', '13', '24', '51', '65', '75', '79']);

export function isDefinitiveVnpayFailure(responseCode: unknown): boolean {
  return typeof responseCode === 'string' && VNPAY_DEFINITIVE_FAILURE_CODES.has(responseCode);
}

/**
 * CHỈ DÙNG CHO DEMO. Dựng query return-URL của VNPay ký bằng HASH_SECRET của chính mình, giống hệt cái VNPay
 * gửi sau checkout. Handler /payments/vnpay/return thật sẽ xác minh nó bằng cùng secret rồi cộng tiền, nên
 * checkout giả lập chạy qua đúng đường xác minh + cộng tiền thật mà không cần merchant thật.
 */
export function buildSimulatedReturnQuery(input: { txnRef: string; amount: number; success: boolean }): string {
  const vnpParams: Record<string, string> = {
    vnp_Version: '2.1.0',
    vnp_TmnCode: TMN_CODE || 'DEMO',
    vnp_Amount: (BigInt(input.amount) * 100n).toString(),
    vnp_BankCode: 'NCB',
    vnp_BankTranNo: `SIM${Date.now()}`,
    vnp_CardType: 'ATM',
    vnp_OrderInfo: 'Wallet top-up',
    vnp_PayDate: formatVnpDate(new Date()),
    vnp_ResponseCode: input.success ? '00' : '24',
    vnp_TransactionNo: String(Math.floor(10_000_000 + Math.random() * 89_999_999)),
    vnp_TransactionStatus: input.success ? '00' : '02',
    vnp_TxnRef: input.txnRef,
  };
  const { query, signature } = buildSignedQuery(vnpParams);
  return `${query}&vnp_SecureHash=${signature}`;
}

export class VNPayProvider implements PaymentProvider {
  static configStatus(): { configured: boolean; missing: string[] } {
    const missing: string[] = [];
    if (!TMN_CODE) missing.push('VNPAY_TMN_CODE');
    if (!HASH_SECRET) missing.push('VNPAY_HASH_SECRET');
    return { configured: missing.length === 0, missing };
  }

  async createPaymentIntent(params: {
    transactionId: string;
    amount: number;
    orderInfo: string;
    extraData?: string;
    platform?: 'web' | 'mobile';
    returnBaseUrl?: string;
  }): Promise<PaymentIntentResult> {
    const { transactionId, amount, orderInfo } = params;
    if (!Number.isInteger(amount) || amount <= 0) {
      // VND không có đơn vị nhỏ; vnp_Amount phải là số nguyên x100 chính xác, không dùng số thực.
      throw new Error(`VNPay amount must be a positive integer VND, got ${amount}`);
    }

    // Địa chỉ mà request của người trả đang đi vào lúc này được ưu tiên hơn giá trị `.env` tĩnh: đó là cửa
    // duy nhất chắc chắn truy cập được từ trình duyệt hoàn tất checkout (xem x-public-base-url trong app.ts:
    // IP LAN ghi cứng trong `.env` không tới được từ điện thoại qua tunnel cloudflared hay ngoài LAN, giống
    // như "localhost" mặc định không tới được từ emulator).
    const effectiveReturnUrl = params.returnBaseUrl
      ? `${params.returnBaseUrl}/payments/vnpay/return`
      : RETURN_URL;

    const now = new Date();
    const vnpCreateDate = formatVnpDate(now);
    const vnpExpireDate = formatVnpDate(new Date(now.getTime() + 15 * 60 * 1000));

    const vnpParams: Record<string, string> = {
      vnp_Version: '2.1.0',
      vnp_Command: 'pay',
      vnp_TmnCode: TMN_CODE,
      vnp_Amount: (BigInt(amount) * 100n).toString(),
      vnp_CurrCode: 'VND',
      vnp_TxnRef: transactionId,
      vnp_OrderInfo: orderInfo,
      vnp_OrderType: 'other',
      vnp_Locale: 'vn',
      vnp_ReturnUrl: effectiveReturnUrl,
      vnp_IpAddr: '127.0.0.1',
      vnp_CreateDate: vnpCreateDate,
      vnp_ExpireDate: vnpExpireDate,
    };

    const { query, signature } = buildSignedQuery(vnpParams);
    const realUrl = `${PAY_URL}?${query}&vnp_SecureHash=${signature}`;
    // Chế độ demo thì redirect sang checkout giả lập local; ngược lại dùng trang VNPay thật.
    const redirectUrl = SIMULATE ? `${PUBLIC_BASE}/payments/vnpay/sim?txnId=${transactionId}` : realUrl;

    return {
      // providerTransactionId === vnp_TxnRef === id giao dịch của mình. Return/IPN/sync đều tra theo
      // đúng giá trị này nên findByProviderTransactionId luôn khớp.
      providerTransactionId: transactionId,
      redirectUrl,
      qrCodeUrl: null,
      // querydr sau này cần đúng chuỗi vnp_CreateDate ORIGINAL (định dạng spec, GMT+7), nên lưu trên giao
      // dịch thay vì suy ra lại từ createdAt.
      metadata: { vnp_TxnRef: transactionId, vnp_CreateDate: vnpCreateDate },
    };
  }

  /**
   * Xác minh callback return-URL / IPN của VNPay. Cả hai là GET có query string làm payload, nên caller
   * truyền nguyên query string thô vào buffer.
   *
   * "Hợp lệ" nghĩa là: có chữ ký đúng (HMAC-SHA512 trên các tham số đã sắp xếp), có mã tham chiếu giao dịch,
   * phát hành cho đúng merchant code của mình (vnp_TmnCode), và nếu có thì tiền tệ là VND. Nó KHÔNG có nghĩa
   * "thanh toán đúng": số tiền đã trả được trả ra ở `paidAmountVnd` và đường settle phải so với giá giao dịch
   * (gateway-amount.ts).
   *
   * status là PAID chỉ khi CẢ vnp_ResponseCode và vnp_TransactionStatus đều là "00", theo tài liệu tích hợp
   * của VNPay. Chỉ xét response code là không đủ: ResponseCode 00 với TransactionStatus 01/02 mô tả một khoản
   * thanh toán chưa hoàn tất.
   */
  verifyWebhookSignature(rawBody: Buffer): WebhookVerifyResult {
    // Fail closed: HASH_SECRET rỗng là một khoá HMAC ai cũng tính được, nên không bao giờ coi "chưa cấu hình"
    // là "không cần xác minh". Triển khai cấu hình thiếu phải từ chối mọi webhook chứ không được lặng lẽ chấp
    // nhận hàng giả.
    if (!HASH_SECRET) {
      logger.error('[VNPay] VNPAY_HASH_SECRET is not configured — rejecting webhook');
      return { valid: false, reason: 'BAD_SIGNATURE' };
    }
    const search = new URLSearchParams(rawBody.toString('utf-8'));
    const params: Record<string, string> = {};
    for (const [k, v] of search.entries()) params[k] = v;

    const receivedHash = (params.vnp_SecureHash ?? '').toLowerCase();
    delete params.vnp_SecureHash;
    delete params.vnp_SecureHashType;
    if (!receivedHash) return { valid: false, reason: 'BAD_SIGNATURE' };

    // So sánh hằng thời gian hai digest hex cùng độ dài (khác độ dài thì coi là không bằng). Chấp nhận hash của
    // MỘT TRONG HAI cách encode (xem VnpEncoding): cả hai đều là HMAC bằng secret của mình trên cùng tham số.
    const recvBuf = Buffer.from(receivedHash, 'utf-8');
    const matches = (['urlencode', 'uri-component'] as const).map((enc) => {
      const sigBuf = Buffer.from(buildSignedQuery(params, enc).signature.toLowerCase(), 'utf-8');
      return sigBuf.length === recvBuf.length && crypto.timingSafeEqual(sigBuf, recvBuf);
    });
    if (!matches.some(Boolean)) {
      logger.warn({ error: 'VNPay signature mismatch', txnRef: params.vnp_TxnRef });
      return { valid: false, reason: 'BAD_SIGNATURE' };
    }

    if (!params.vnp_TxnRef) {
      logger.warn('[VNPay] signed callback without vnp_TxnRef — rejecting');
      return { valid: false, reason: 'MISSING_REFERENCE' };
    }

    const paid = params.vnp_ResponseCode === '00' && params.vnp_TransactionStatus === '00';

    // Kiểm tra merchant. Khi đã cấu hình TMN_CODE thì mọi callback phải mang đúng nó; khi chưa cấu hình (chỉ
    // xảy ra ở local/test, vì checkout không cho bắt đầu nếu thiếu) thì callback sẽ SETTLE tiền bị từ chối,
    // còn thông báo thất bại vẫn được phép đóng checkout.
    const expectedTmn = expectedTmnCode();
    if (expectedTmn ? params.vnp_TmnCode !== expectedTmn : paid) {
      logger.error({
        error: '[VNPay] callback is for a different merchant code than ours — refusing',
        txnRef: params.vnp_TxnRef,
        receivedTmnCode: params.vnp_TmnCode ?? null,
        merchantConfigured: Boolean(expectedTmn),
      });
      return { valid: false, reason: 'MERCHANT_MISMATCH' };
    }

    // Checkout của mình luôn gửi vnp_CurrCode=VND. IPN/return thường không có field này, nên chỉ giá trị có
    // mặt mà khác VND mới là vấn đề.
    if (params.vnp_CurrCode !== undefined && params.vnp_CurrCode !== 'VND') {
      logger.error({ error: '[VNPay] callback currency is not VND — refusing', txnRef: params.vnp_TxnRef, currency: params.vnp_CurrCode });
      return { valid: false, reason: 'CURRENCY_MISMATCH' };
    }

    return {
      valid: true,
      normalized: {
        // vnp_TransactionNo (số của VNPay) chỉ phục vụ đối soát; khoá khớp giao dịch luôn là vnp_TxnRef
        // của mình.
        providerEventId: `vnpay_${params.vnp_TxnRef}_${params.vnp_TransactionNo ?? params.vnp_ResponseCode ?? 'na'}`,
        providerTransactionId: params.vnp_TxnRef,
        status: paid ? 'PAID' : 'FAILED',
        paidAmountVnd: vnpayMinorToVnd(params.vnp_Amount),
        raw: params,
      },
    };
  }

  /**
   * Hỏi chủ động trạng thái qua querydr, để local/dev xác nhận được mà không cần URL IPN công khai.
   *
   * Chỉ trả 'PAID' khi cổng nói đã hoàn tất, VÀ đúng merchant của mình, VÀ số tiền cổng báo bằng giá giao
   * dịch. Khoản đã hoàn tất nhưng sai số tiền trả về 'PENDING' ở đây (không bao giờ 'PAID', cũng không bị bỏ qua
   * lặng lẽ); đường settle (pollAndSettle -> handleEvent) dùng queryGatewayResult() để ghi lại chênh lệch.
   */
  async queryTransactionStatus(txn: {
    id: string;
    providerTransactionId: string | null;
    amount: number;
    createdAt: Date;
    metadata?: unknown;
  }): Promise<ProviderTxnStatus> {
    const result = await this.queryGatewayResult(txn);
    if (result.status !== 'PAID') return result.status;
    return Number.isInteger(txn.amount) && result.paidAmountVnd === String(txn.amount) ? 'PAID' : 'PENDING';
  }

  /** querydr, trả kèm số tiền cổng báo cùng status (xem GatewayQueryResult). */
  async queryGatewayResult(txn: {
    id: string;
    providerTransactionId: string | null;
    amount: number;
    createdAt: Date;
    metadata?: unknown;
  }): Promise<GatewayQueryResult> {
    const meta = (txn.metadata ?? {}) as Record<string, unknown>;
    const txnRef = String(meta.vnp_TxnRef ?? txn.providerTransactionId ?? txn.id);
    // Spec yêu cầu đúng vnp_CreateDate đã gửi lúc tạo thanh toán; createdAt chỉ là phương án dự phòng.
    const transactionDate = String(meta.vnp_CreateDate ?? formatVnpDate(txn.createdAt));

    const requestId = randomUUID().replace(/-/g, '').slice(0, 32);
    const createDate = formatVnpDate(new Date());
    const orderInfo = `querydr ${txnRef}`;
    const ipAddr = '127.0.0.1';

    // Hash của querydr: các field nối bằng '|' theo thứ tự spec, HMAC-SHA512.
    const hashData = [
      requestId, '2.1.0', 'querydr', TMN_CODE, txnRef, transactionDate, createDate, ipAddr, orderInfo,
    ].join('|');

    const body = {
      vnp_RequestId: requestId,
      vnp_Version: '2.1.0',
      vnp_Command: 'querydr',
      vnp_TmnCode: TMN_CODE,
      vnp_TxnRef: txnRef,
      vnp_OrderInfo: orderInfo,
      vnp_TransactionDate: transactionDate,
      vnp_CreateDate: createDate,
      vnp_IpAddr: ipAddr,
      vnp_SecureHash: hmac512(hashData),
    };

    const { data } = await axios.post<Record<string, string>>(API_URL, body, { timeout: 15_000 });

    if (data.vnp_ResponseCode !== '00') {
      // Lỗi ở cấp request (không tìm thấy / sai checksum / ...) nên chưa kết luận được: giữ PENDING.
      logger.warn({ error: 'VNPay querydr non-00 response', txnRef, code: data.vnp_ResponseCode, message: data.vnp_Message });
      return { status: 'PENDING' };
    }
    // Câu trả lời chỉ đáng tin bằng chữ ký của nó. Không hành động theo bất kỳ gì trong đó ("đã trả", "thất
    // bại", số tiền) nếu vnp_SecureHash không xác minh được: response bị giả hoặc sửa trên đường đi (API_URL
    // bị đầu độc, man-in-the-middle ở endpoint cấu hình sai) không được settle tiền hay đóng checkout.
    if (!isQuerydrResponseSigned(data)) {
      logger.error({ error: '[VNPay] querydr response is unsigned or its vnp_SecureHash does not verify — ignoring it', txnRef });
      return { status: 'PENDING' };
    }
    if (data.vnp_TransactionStatus === '01') return { status: 'PENDING', raw: data }; // chưa hoàn tất
    if (data.vnp_TransactionStatus !== '00') return { status: 'FAILED', raw: data };

    // Khoản đã hoàn tất thì phải là của merchant mình và đúng mã tham chiếu của mình. Khác thì không phải xác
    // nhận cho giao dịch này, dù field status ghi gì.
    if (data.vnp_TmnCode !== TMN_CODE || (data.vnp_TxnRef !== undefined && data.vnp_TxnRef !== txnRef)) {
      logger.error({
        error: '[VNPay] querydr answered for a different merchant/reference — not treating as paid',
        txnRef,
        answeredTmnCode: data.vnp_TmnCode ?? null,
        answeredTxnRef: data.vnp_TxnRef ?? null,
      });
      return { status: 'PENDING', raw: data };
    }
    return { status: 'PAID', paidAmountVnd: vnpayMinorToVnd(data.vnp_Amount), raw: data };
  }

  /** Hoàn tiền best-effort (command=refund). Sandbox hỗ trợ hạn chế. */
  async refund(params: {
    transactionId: string;
    providerTransactionId: string;
    amount: number;
    reason?: string;
  }): Promise<RefundResult> {
    const { transactionId, amount, reason = 'refund' } = params;
    const requestId = randomUUID().replace(/-/g, '').slice(0, 32);
    const createDate = formatVnpDate(new Date());
    const transactionType = '02'; // loại 02: hoàn toàn bộ
    const createBy = 'system';
    const transactionNo = '0'; // không biết → VNPay tự tra qua TxnRef + TransactionDate
    const transactionDate = createDate; // cố gắng hết sức vì chỗ gọi này không có metadata đã lưu
    const vnpAmount = (BigInt(amount) * 100n).toString();

    const hashData = [
      requestId, '2.1.0', 'refund', TMN_CODE, transactionType, transactionId,
      vnpAmount, transactionNo, transactionDate, createBy, createDate, '127.0.0.1', reason,
    ].join('|');

    const body = {
      vnp_RequestId: requestId,
      vnp_Version: '2.1.0',
      vnp_Command: 'refund',
      vnp_TmnCode: TMN_CODE,
      vnp_TransactionType: transactionType,
      vnp_TxnRef: transactionId,
      vnp_Amount: vnpAmount,
      vnp_TransactionNo: transactionNo,
      vnp_TransactionDate: transactionDate,
      vnp_CreateBy: createBy,
      vnp_CreateDate: createDate,
      vnp_IpAddr: '127.0.0.1',
      vnp_OrderInfo: reason,
      vnp_SecureHash: hmac512(hashData),
    };

    const { data } = await axios.post<Record<string, string>>(API_URL, body, { timeout: 15_000 });
    if (data.vnp_ResponseCode !== '00') {
      logger.error({ error: 'VNPay refund failed', txnRef: transactionId, code: data.vnp_ResponseCode, message: data.vnp_Message });
      throw new Error(`VNPay refund error ${data.vnp_ResponseCode}: ${data.vnp_Message ?? ''}`);
    }
    return { success: true, providerRefundId: String(data.vnp_TransactionNo ?? requestId) };
  }
}
