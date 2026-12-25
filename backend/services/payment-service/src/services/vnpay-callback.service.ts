import { logger } from '@gym-coach/shared';
import { transactionRepository } from '../repositories/transaction.repository';
import { isDefinitiveVnpayFailure } from '../providers/vnpay.provider';
import { getProvider } from './payment.service';
import { compareGatewayAmount, recordGatewayDiscrepancy } from './gateway-amount';
import { failFromSignedGatewayResult, handleEvent } from './webhook.service';

/** Kết quả xử lý một callback VNPay (xem handleVnpayCallback). */
export type VnpayCallbackOutcome =
  | 'BAD_SIGNATURE'
  | 'ORDER_NOT_FOUND'
  | 'MERCHANT_MISMATCH'
  | 'AMOUNT_MISMATCH'
  | 'ALREADY_CONFIRMED'
  | 'SETTLED'
  | 'PAYMENT_NOT_SUCCESSFUL';

export interface VnpayCallbackResult {
  outcome: VnpayCallbackOutcome;
  rspCode: '00' | '01' | '02' | '04' | '97';
  message: string;
  /** Status chỉ để hiển thị cho redirect return; UI không tin nó mà hỏi lại server. */
  uiStatus: 'success' | 'failed' | 'invalid';
  /** Id giao dịch của mình (vnp_TxnRef) khi callback nêu một mã tồn tại. */
  transactionId?: string;
}

// Các purpose được trả qua checkout cổng. Giao dịch VNPAY với purpose khác (hiện không có) không bao giờ được
// settle bằng callback.
const GATEWAY_PURPOSES = new Set([
  'WALLET_TOPUP',
  'PT_CONTRACT',
  'GYM_MEMBERSHIP',
  'TRAINING_PACKAGE_PURCHASE',
  'PERSONALIZED_SERVICE_PURCHASE',
  'AI_SUBSCRIPTION',
]);

/**
 * Cửa duy nhất cho callback VNPay đến qua HTTP: IPN server-to-server (GET /payments/webhook/vnpay) và
 * trình duyệt người trả quay về (GET /payments/vnpay/return).
 *
 * Hai đường mang cùng query string có chữ ký và phải chịu đúng cùng luật, vì return trên trình duyệt không phải
 * cửa yếu hơn: nếu thiếu một kiểm tra thì ai cũng replay hoặc tự dựng được một query. Nên cả hai đi qua đây,
 * chỉ khác cách caller trình bày kết quả (IPN: JSON {RspCode, Message}; return: redirect sang trang kết quả).
 *
 * Các kiểm tra theo thứ tự tài liệu tích hợp của VNPay, đều fail-closed:
 *   1. chữ ký (HMAC-SHA512 trên các tham số đã sắp xếp, secret của mình)        -> 97
 *   2. callback có mã tham chiếu, đúng merchant code của mình, và là VNĐ        -> 01 / 04
 *   3. mã tham chiếu là một giao dịch VNPay tồn tại ở đây                       -> 01
 *   4. callback PAID mang đúng giá của giao dịch                                -> 04 (ghi lại, không di chuyển tiền)
 *   5. giao dịch chưa được settle                                               -> 02
 *   6. đến đây mới settle qua handleEvent.
 * Thanh toán thất bại (response code hoặc transaction status khác "00") không di chuyển tiền và vẫn trả 00 vì
 * VNPay cũng chờ ack cho loại này; thất bại dứt khoát thì đóng checkout.
 *
 * RspCode là của VNPay: 00 đã xác nhận, 01 không thấy đơn, 02 đã xác nhận trước đó, 04 số tiền không hợp lệ,
 * 97 sai chữ ký, 99 lỗi không xác định (route trả 99 nếu có gì ở đây ném lỗi, để VNPay gửi lại khi việc
 * settle chưa hoàn thành được).
 */
export async function handleVnpayCallback(rawQuery: string, source: 'IPN' | 'RETURN'): Promise<VnpayCallbackResult> {
  const verified = getProvider('VNPAY').verifyWebhookSignature(Buffer.from(rawQuery, 'utf-8'));

  if (!verified.valid || !verified.normalized) {
    switch (verified.reason) {
      case 'MERCHANT_MISMATCH':
        return { outcome: 'MERCHANT_MISMATCH', rspCode: '01', message: 'Order not found', uiStatus: 'invalid' };
      case 'MISSING_REFERENCE':
        return { outcome: 'ORDER_NOT_FOUND', rspCode: '01', message: 'Order not found', uiStatus: 'invalid' };
      case 'CURRENCY_MISMATCH':
        return { outcome: 'AMOUNT_MISMATCH', rspCode: '04', message: 'Invalid amount', uiStatus: 'invalid' };
      default:
        return { outcome: 'BAD_SIGNATURE', rspCode: '97', message: 'Invalid signature', uiStatus: 'invalid' };
    }
  }
  const event = verified.normalized;
  const raw = (event.raw ?? {}) as Record<string, string>;

  const txn = await transactionRepository.findByProviderTransactionId(event.providerTransactionId, 'VNPAY');
  if (!txn || txn.provider !== 'VNPAY' || !GATEWAY_PURPOSES.has(txn.purpose)) {
    logger.warn(`[VNPayCallback] ${source}: no payable VNPay transaction for vnp_TxnRef=${event.providerTransactionId}`);
    return { outcome: 'ORDER_NOT_FOUND', rspCode: '01', message: 'Order not found', uiStatus: 'invalid' };
  }

  // ── Thanh toán không thành công: không di chuyển tiền. ──────────────────────────────────────
  if (event.status !== 'PAID') {
    // Ghi nhận event + (với thất bại dứt khoát: người trả huỷ, hết hạn, thẻ bị từ chối, ...) đóng checkout ngay
    // thay vì để PENDING đến lúc sweep. Cả hai chỉ tác động lên giao dịch đang MỞ nên thông báo thất bại không bao
    // giờ hạ được giao dịch đã PAID. Callback PAID thật, đúng số tiền đến sau vẫn settle được giao dịch FAILED.
    await handleEvent({
      provider: 'VNPAY',
      providerEventId: `vnpay_${source.toLowerCase()}:${event.providerEventId}`,
      providerTransactionId: event.providerTransactionId,
      payload: raw,
      status: 'FAILED',
      source,
    });
    if (isDefinitiveVnpayFailure(raw.vnp_ResponseCode)) {
      await failFromSignedGatewayResult({ provider: 'VNPAY', providerTransactionId: event.providerTransactionId });
    }
    if (txn.status === 'PAID') {
      return { outcome: 'ALREADY_CONFIRMED', rspCode: '02', message: 'Order already confirmed', uiStatus: 'success', transactionId: txn.id };
    }
    return { outcome: 'PAYMENT_NOT_SUCCESSFUL', rspCode: '00', message: 'Confirm Success', uiStatus: 'failed', transactionId: txn.id };
  }

  // ── Cổng nói đã thu tiền: phải đúng bằng giá. ─────────────────────────────────────────────
  // Kiểm ở đây (để trả 04 chính xác, và trước lối tắt "đã xác nhận") rồi kiểm lại trong handleEvent, nơi thật sự
  // chặn việc settle cho mọi caller.
  const verdict = compareGatewayAmount(txn.amount, event.paidAmountVnd);
  if (!verdict.ok) {
    await recordGatewayDiscrepancy({
      transactionId: txn.id,
      verdict,
      source,
      gatewayTransactionNo: raw.vnp_TransactionNo ?? null,
      reportedMinorUnits: raw.vnp_Amount ?? null,
    });
    return { outcome: 'AMOUNT_MISMATCH', rspCode: '04', message: 'Invalid amount', uiStatus: 'failed', transactionId: txn.id };
  }

  // Từ đây số tiền đã đúng.
  if (txn.status === 'PAID' || txn.status === 'REFUNDED') {
    return { outcome: 'ALREADY_CONFIRMED', rspCode: '02', message: 'Order already confirmed', uiStatus: 'success', transactionId: txn.id };
  }

  const outcome = await handleEvent({
    provider: 'VNPAY',
    // Khoá theo cả nguồn VÀ số giao dịch VNPay: IPN và return của cùng một khoản là hai lần gửi khác nhau (lần sau
    // thấy giao dịch đã PAID nên không di chuyển gì), còn retry của CÙNG một IPN là cùng event. Nếu dùng chung một
    // khoá cho mỗi mã tham chiếu thì thông báo FAILED đến trước sẽ che mất PAID thật đến sau.
    providerEventId: `vnpay_${source.toLowerCase()}:${event.providerEventId}`,
    providerTransactionId: event.providerTransactionId,
    payload: raw,
    status: 'PAID',
    paidAmountVnd: event.paidAmountVnd,
    source,
  });

  switch (outcome) {
    case 'AMOUNT_MISMATCH':
      return { outcome: 'AMOUNT_MISMATCH', rspCode: '04', message: 'Invalid amount', uiStatus: 'failed', transactionId: txn.id };
    case 'NOT_FOUND':
    case 'PROVIDER_MISMATCH':
      return { outcome: 'ORDER_NOT_FOUND', rspCode: '01', message: 'Order not found', uiStatus: 'invalid' };
    case 'ALREADY_PAID':
    case 'NOT_PAYABLE':
      return { outcome: 'ALREADY_CONFIRMED', rspCode: '02', message: 'Order already confirmed', uiStatus: 'success', transactionId: txn.id };
    case 'DUPLICATE_EVENT': {
      // Đúng callback này đã được xử lý (VNPay gửi lại). Trả lời theo kết quả của lần trước.
      const fresh = await transactionRepository.findById(txn.id);
      return fresh?.status === 'PAID'
        ? { outcome: 'ALREADY_CONFIRMED', rspCode: '02', message: 'Order already confirmed', uiStatus: 'success', transactionId: txn.id }
        : { outcome: 'PAYMENT_NOT_SUCCESSFUL', rspCode: '00', message: 'Confirm Success', uiStatus: 'failed', transactionId: txn.id };
    }
    default:
      return { outcome: 'SETTLED', rspCode: '00', message: 'Confirm Success', uiStatus: 'success', transactionId: txn.id };
  }
}
