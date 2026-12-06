import crypto from 'crypto';
import axios from 'axios';
import { logger } from '@gym-coach/shared';
import type {
  PaymentProvider,
  PaymentIntentResult,
  WebhookVerifyResult,
  RefundResult,
  ProviderTxnStatus,
  GatewayQueryResult,
} from './payment-provider.interface';
import { parseGatewayAmountVnd } from './amount-util';
import { safeEqualHex } from './signature-util';

// ZaloPay Open API v2, mặc định trỏ sandbox. Tài liệu: https://docs.zalopay.vn/v2/
const ENDPOINT = process.env.ZALOPAY_ENDPOINT ?? 'https://sb-openapi.zalopay.vn';
const APP_ID = process.env.ZALOPAY_APP_ID ?? '';
const KEY1 = process.env.ZALOPAY_KEY1 ?? '';
const KEY2 = process.env.ZALOPAY_KEY2 ?? '';
const FRONTEND_URL = process.env.FRONTEND_URL ?? 'http://localhost:5173';
const CALLBACK_URL = process.env.ZALOPAY_CALLBACK_URL ?? 'http://localhost:3007/payments/webhook/zalopay';

function hmac256(key: string, data: string): string {
  return crypto.createHmac('sha256', key).update(Buffer.from(data, 'utf-8')).digest('hex');
}

function yymmdd(d: Date): string {
  const t = new Date(d.getTime() + 7 * 3600 * 1000); // GMT+7
  const p = (n: number) => String(n).padStart(2, '0');
  return `${String(t.getUTCFullYear()).slice(2)}${p(t.getUTCMonth() + 1)}${p(t.getUTCDate())}`;
}

/**
 * URL mà ZaloPay đưa trình duyệt người trả về sau checkout (embed_data.redirecturl).
 * Mobile: trang gateway của ZaloPay không điều hướng sang scheme tuỳ biến (`fitnessassistant://` làm người trả
 * kẹt ở "THANH TOÁN THÀNH CÔNG"), nên nó về cầu https của mình GET /payments/zalopay/return, route này
 * 302 sang deep link (xem vnpay-return.routes.ts). Base công khai lấy cùng nguồn với return của VNPay:
 * địa chỉ request của người trả (returnBaseUrl) > ZALOPAY_RETURN_URL > base của VNPAY_RETURN_URL.
 * Web: về thẳng trang kết quả của frontend.
 */
export function buildRedirectUrl(transactionId: string, platform?: 'web' | 'mobile', returnBaseUrl?: string): string {
  if (platform === 'mobile') {
    const explicit = process.env.ZALOPAY_RETURN_URL;
    const vnpay = process.env.VNPAY_RETURN_URL;
    const bridge = returnBaseUrl
      ? `${returnBaseUrl}/payments/zalopay/return`
      : explicit || (vnpay ? vnpay.replace(/\/payments\/vnpay\/return\/?$/, '/payments/zalopay/return') : 'http://localhost:3007/payments/zalopay/return');
    return `${bridge}?txnId=${transactionId}`;
  }
  return `${returnBaseUrl ?? FRONTEND_URL}/client/payments/result?txnId=${transactionId}`;
}

export class ZaloPayProvider implements PaymentProvider {
  static configStatus(): { configured: boolean; missing: string[] } {
    const missing = ['ZALOPAY_APP_ID', 'ZALOPAY_KEY1', 'ZALOPAY_KEY2'].filter((k) => !process.env[k]);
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
      throw new Error(`ZaloPay amount must be a positive integer VND, got ${amount}`);
    }

    // app_trans_id BẮT BUỘC có dạng `yyMMdd_<duy nhất>` và duy nhất trong ngày. Suy ra từ id giao dịch của
    // mình và lưu làm providerTransactionId để callback/query luôn khớp.
    const appTransId = `${yymmdd(new Date())}_${transactionId.replace(/-/g, '').slice(0, 20)}`;
    const appTime = Date.now();
    // Khác VNPay (quay về /vnpay/return của service này trước), ZaloPay redirect thẳng tới URL nhúng ở đây
    // nên nó phải đúng ngay từ đầu. Lý do giống effectiveReturnUrl trong vnpay.provider.ts: địa chỉ mà request
    // của người trả đang đi vào (params.returnBaseUrl, từ x-public-base-url của gateway) được ưu tiên hơn
    // FRONTEND_URL tĩnh trong `.env`, vì IP LAN ghi cứng sẽ cũ ngay khi DHCP của máy dev đổi lease (đã tái hiện:
    // ZaloPay redirect tới 192.168.2.103 cũ trong khi trình duyệt người trả đang ở 192.168.1.2, bị timeout).
    const embedData = JSON.stringify({ redirecturl: buildRedirectUrl(transactionId, params.platform, params.returnBaseUrl) });
    const item = '[]';
    const appUser = 'gymcoach';

    const macData = `${APP_ID}|${appTransId}|${appUser}|${amount}|${appTime}|${embedData}|${item}`;
    const body = new URLSearchParams({
      app_id: APP_ID,
      app_trans_id: appTransId,
      app_user: appUser,
      app_time: String(appTime),
      amount: String(amount),
      item,
      embed_data: embedData,
      description: orderInfo,
      bank_code: '',
      callback_url: CALLBACK_URL,
      mac: hmac256(KEY1, macData),
    });

    const { data } = await axios.post<{ return_code: number; return_message: string; sub_return_message?: string; order_url?: string; qr_code?: string }>(
      `${ENDPOINT}/v2/create`,
      body.toString(),
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 15_000 },
    );

    if (data.return_code !== 1) {
      logger.error({ error: 'ZaloPay create failed', data });
      throw new Error(`ZaloPay error ${data.return_code}: ${data.sub_return_message ?? data.return_message}`);
    }

    return {
      providerTransactionId: appTransId,
      redirectUrl: data.order_url ?? null,
      qrCodeUrl: data.qr_code ?? null,
      metadata: { app_trans_id: appTransId, app_time: appTime },
    };
  }

  /**
   * Body callback là `{ data, mac }`; mac = HMAC-SHA256(KEY2, data), `data` là một chuỗi JSON.
   *
   * "Hợp lệ" nghĩa là: MAC đúng của mình (KEY2), đơn thuộc APP của mình (data.app_id === ZALOPAY_APP_ID) và có
   * app_trans_id. Nó KHÔNG có nghĩa "đã trả đúng số tiền": data.amount được trả ra ở `paidAmountVnd` (số tiền
   * ZaloPay là VNĐ thường, không nhân hệ số) và handleEvent sẽ so với giá giao dịch.
   *
   * ZaloPay chỉ gọi callback khi thu tiền thành công nên callback có chữ ký luôn là PAID. Hợp đồng retry của họ:
   * merchant trả return_code 1 (thành công) hoặc 2 (đã xử lý) thì họ ngừng gửi lại, trả gì khác thì gửi lại;
   * xem webhook.routes.ts về cách mỗi kết quả của mình được trả lời.
   */
  verifyWebhookSignature(rawBody: Buffer): WebhookVerifyResult {
    // Fail closed: KEY2 rỗng là một khoá HMAC ai cũng tính được, nên không bao giờ coi "chưa cấu hình"
    // là "không cần xác minh".
    if (!KEY2) {
      logger.error('[ZaloPay] ZALOPAY_KEY2 is not configured — rejecting webhook');
      return { valid: false, reason: 'BAD_SIGNATURE' };
    }
    let parsed: { data?: unknown; mac?: unknown };
    try {
      parsed = JSON.parse(rawBody.toString('utf-8'));
    } catch {
      return { valid: false, reason: 'BAD_SIGNATURE' };
    }
    if (typeof parsed.data !== 'string' || !parsed.data || typeof parsed.mac !== 'string' || !parsed.mac) {
      return { valid: false, reason: 'BAD_SIGNATURE' };
    }

    if (!safeEqualHex(hmac256(KEY2, parsed.data), parsed.mac)) {
      logger.warn('[ZaloPay] callback MAC mismatch');
      return { valid: false, reason: 'BAD_SIGNATURE' };
    }

    let inner: Record<string, unknown>;
    try {
      inner = JSON.parse(parsed.data);
    } catch {
      return { valid: false, reason: 'BAD_SIGNATURE' };
    }
    if (!inner || typeof inner !== 'object') return { valid: false, reason: 'BAD_SIGNATURE' };

    // Merchant: callback ký bằng key của mình nhưng mang app_id khác thì không phải gửi cho mình.
    if (!APP_ID || String(inner.app_id ?? '') !== APP_ID) {
      logger.error({ error: '[ZaloPay] callback is for a different app_id than ours — refusing', receivedAppId: inner.app_id ?? null, appIdConfigured: Boolean(APP_ID) });
      return { valid: false, reason: 'MERCHANT_MISMATCH' };
    }

    const appTransId = typeof inner.app_trans_id === 'string' ? inner.app_trans_id : '';
    if (!appTransId) {
      logger.warn('[ZaloPay] signed callback without app_trans_id — rejecting');
      return { valid: false, reason: 'MISSING_REFERENCE' };
    }

    return {
      valid: true,
      normalized: {
        providerEventId: `zalopay_${appTransId}_${inner.zp_trans_id ?? 'na'}`,
        providerTransactionId: appTransId,
        status: 'PAID',
        paidAmountVnd: parseGatewayAmountVnd(inner.amount),
        raw: inner,
      },
    };
  }

  /**
   * Hỏi chủ động qua /v2/query, đường xác nhận cho local/dev (không cần callback công khai). Chỉ trả 'PAID' khi
   * ZaloPay nói đơn đã trả VÀ số tiền cổng báo bằng giá giao dịch; đơn đã trả nhưng sai số tiền trả
   * 'PENDING' ở đây (không bao giờ 'PAID', cũng không bị bỏ qua lặng lẽ); đường settle
   * (pollAndSettle -> handleEvent) dùng queryGatewayResult() để ghi lại chênh lệch.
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

  /**
   * /v2/query, trả kèm số tiền cổng báo cùng status. Response của query không được ZaloPay ký (chỉ REQUEST của
   * mình mới có MAC), nên điểm tựa tin cậy duy nhất là TLS tới ZALOPAY_ENDPOINT; việc kiểm tra số tiền
   * phía sau mới là thứ chặn một con số sai được settle.
   */
  async queryGatewayResult(txn: {
    id: string;
    providerTransactionId: string | null;
    amount: number;
    createdAt: Date;
    metadata?: unknown;
  }): Promise<GatewayQueryResult> {
    const meta = (txn.metadata ?? {}) as Record<string, unknown>;
    const appTransId = String(meta.app_trans_id ?? txn.providerTransactionId ?? '');
    if (!appTransId) return { status: 'PENDING' };

    const macData = `${APP_ID}|${appTransId}|${KEY1}`;
    const body = new URLSearchParams({ app_id: APP_ID, app_trans_id: appTransId, mac: hmac256(KEY1, macData) });

    const { data } = await axios.post<{ return_code: number; sub_return_message?: string; is_processing?: boolean; amount?: unknown; zp_trans_id?: unknown }>(
      `${ENDPOINT}/v2/query`,
      body.toString(),
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 15_000 },
    );

    // return_code: 1 = thành công (đã trả), 2 = thất bại, 3 = đang xử lý/chờ.
    const raw = data as unknown as Record<string, unknown>;
    if (data.return_code === 1) return { status: 'PAID', paidAmountVnd: parseGatewayAmountVnd(data.amount), raw };
    if (data.return_code === 2) return { status: 'FAILED', raw };
    return { status: 'PENDING', raw };
  }

  async refund(params: {
    transactionId: string;
    providerTransactionId: string;
    amount: number;
    reason?: string;
  }): Promise<RefundResult> {
    const { providerTransactionId, amount, reason = 'refund' } = params;
    const timestamp = Date.now();
    const uid = `${timestamp}${Math.floor(111 + Math.random() * 888)}`;
    const mRefundId = `${yymmdd(new Date())}_${APP_ID}_${uid}`;
    // /v2/refund yêu cầu zp_trans_id (mã giao dịch phía ZaloPay), KHÔNG phải app_trans_id (mã của mình, cũng là providerTransactionId ở đây).
    // Lấy nó từ /v2/query theo app_trans_id: đúng cả khi đơn được xác nhận bằng polling (không có callback để lưu zp_trans_id) lẫn bằng callback.
    const found = await this.queryGatewayResult({ id: params.transactionId, providerTransactionId, amount, createdAt: new Date() });
    const zpTransId = found.status === 'PAID' ? String((found.raw as Record<string, unknown> | undefined)?.zp_trans_id ?? '') : '';
    if (!zpTransId) {
      logger.error({ error: 'ZaloPay refund: zp_trans_id not available', queryStatus: found.status, transactionId: params.transactionId });
      throw new Error(`ZaloPay refund refused: no zp_trans_id for a transaction ZaloPay reports as ${found.status}`);
    }
    const macData = `${APP_ID}|${zpTransId}|${amount}|${reason}|${timestamp}`;
    const body = new URLSearchParams({
      m_refund_id: mRefundId,
      app_id: APP_ID,
      zp_trans_id: zpTransId,
      amount: String(amount),
      description: reason,
      timestamp: String(timestamp),
      mac: hmac256(KEY1, macData),
    });

    const { data } = await axios.post<{ return_code: number; return_message: string; refund_id?: string }>(
      `${ENDPOINT}/v2/refund`,
      body.toString(),
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 15_000 },
    );
    if (data.return_code !== 1) {
      logger.error({ error: 'ZaloPay refund failed', data });
      throw new Error(`ZaloPay refund error ${data.return_code}: ${data.return_message}`);
    }
    return { success: true, providerRefundId: String(data.refund_id ?? mRefundId) };
  }
}
