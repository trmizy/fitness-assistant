import { Router, Request, Response } from 'express';
import { logger } from '@gym-coach/shared';
import { getProvider } from '../services/payment.service';
import { handleEvent, type HandleEventOutcome } from '../services/webhook.service';
import { handleVnpayCallback } from '../services/vnpay-callback.service';
import { transactionRepository } from '../repositories/transaction.repository';

const router = Router();

// GET /payments/webhook/vnpay: IPN của VNPay là GET, payload nằm trong query string.
// Xác minh đồng bộ để trả đúng hợp đồng {RspCode} mà VNPay chờ. MỌI kiểm tra (chữ ký, merchant, tiền tệ, đơn
// tồn tại, số tiền CHÍNH XÁC, chưa xác nhận) nằm trong handleVnpayCallback để route return trên trình duyệt chịu
// đúng cùng luật; bảng mã xem vnpay-callback.service.ts:
// 00 đã xác nhận · 01 không biết đơn/merchant · 02 đã xác nhận trước đó · 04 số tiền không hợp lệ · 97 sai chữ ký ·
// 99 lỗi bất ngờ (VNPay sẽ gửi lại, đúng ý khi bản thân việc settle chưa hoàn thành được).
router.get('/vnpay', async (req: Request, res: Response) => {
  try {
    const rawQuery = req.originalUrl.split('?')[1] ?? '';
    const result = await handleVnpayCallback(rawQuery, 'IPN');
    return res.json({ RspCode: result.rspCode, Message: result.message });
  } catch (err) {
    logger.error({ error: '[Webhook] VNPay IPN processing failed', message: (err as Error).message });
    return res.json({ RspCode: '99', Message: 'Unknown error' });
  }
});

/**
 * Kết quả của một callback không phải VNPay, theo các khái niệm mà định dạng phản hồi của từng cổng dựa vào.
 *
 *   SETTLED / DUPLICATE   callback xác thực và đã xử lý xong (ghi sổ lần này, hoặc đã ghi từ trước)
 *   REFUSED_*             đọc được nhưng không ghi sổ gì: sai chữ ký, merchant của người khác, đơn không biết,
 *                         số tiền không bằng giá, cổng chưa được phép thu tiền thật ở đây, hoặc lỗi xử lý
 */
type WebhookResult =
  | { kind: 'SETTLED' }
  | { kind: 'DUPLICATE' }
  | { kind: 'IGNORED' } // thông báo thất bại xác thực: ack, không có gì để ghi sổ
  | { kind: 'REFUSED'; reason: 'BAD_SIGNATURE' | 'MERCHANT_MISMATCH' | 'MISSING_REFERENCE' | 'ORDER_NOT_FOUND' | 'AMOUNT_MISMATCH' | 'GATEWAY_DISABLED' | 'ERROR' };

const ZALOPAY_MESSAGES: Record<string, string> = {
  BAD_SIGNATURE: 'mac not equal',
  MERCHANT_MISMATCH: 'app_id not equal',
  MISSING_REFERENCE: 'app_trans_id missing',
  ORDER_NOT_FOUND: 'order not found',
  AMOUNT_MISMATCH: 'invalid amount',
  GATEWAY_DISABLED: 'gateway not enabled',
  ERROR: 'internal error',
};

// POST /payments/webhook/:provider  (chỉ ZaloPay)
// Mount với express.raw() trong app.ts nên rawBody là Buffer.
// VNPay CỐ Ý không phục vụ ở đây: IPN của nó là GET ở trên và kết quả xác minh là query string, không phải JSON body.
// Tên khác không phải cổng hợp lệ: MOCK, MOMO, PAYOS đã ngừng (dòng DB còn đọc được nhưng không còn gì xác minh
// hay ghi sổ callback của chúng), STRIPE / MANUAL_BANK_TRANSFER chưa từng có bộ xác minh.
const POST_GATEWAYS = new Set(['ZALOPAY']);
const RETIRED_GATEWAYS = new Set(['MOCK', 'MOMO', 'PAYOS']);

router.post('/:provider', async (req: Request, res: Response) => {
  const providerName = req.params.provider.toUpperCase();
  const rawBody = req.body as Buffer;

  if (!POST_GATEWAYS.has(providerName)) {
    // Từ chối trước mọi bước xác minh hay truy cập DB, bằng đúng câu trả lời mọi tên lạ nhận được. Cổng đã ngừng
    // chỉ được nêu tên trong log để vận hành thấy được một lần gửi muộn lạc đến.
    if (RETIRED_GATEWAYS.has(providerName)) {
      logger.warn(`[Webhook] Callback for retired gateway ${providerName} refused — nothing processed`);
    }
    return res.status(404).json({ success: false, error: { code: 'UNKNOWN_WEBHOOK_PROVIDER' } });
  }

  // ZaloPay chờ một body phản hồi cụ thể nên xử lý đồng bộ.
  const result = await processWebhook(providerName, rawBody);
  // ZaloPay: return_code 1 = thành công, 2 = đã xử lý (hai mã này không bị gửi lại); mã khác thì bị gửi lại.
  // Callback mình từ chối trả -1 kèm lý do, để cổng giữ nó hiển thị và thử lại một ít (gửi trùng không gây hại:
  // chỉ một bản ghi chênh lệch, một cảnh báo; xem recordGatewayDiscrepancy).
  if (result.kind === 'SETTLED' || result.kind === 'IGNORED') return res.json({ return_code: 1, return_message: 'success' });
  if (result.kind === 'DUPLICATE') return res.json({ return_code: 2, return_message: 'order already processed' });
  return res.json({ return_code: -1, return_message: ZALOPAY_MESSAGES[result.reason] ?? 'refused' });
});

function fromOutcome(outcome: HandleEventOutcome): WebhookResult {
  switch (outcome) {
    case 'SETTLED':
      return { kind: 'SETTLED' };
    case 'ALREADY_PAID':
    case 'DUPLICATE_EVENT':
    case 'NOT_PAYABLE': // REFUNDED / luồng đã ngừng: đã xử lý, cổng không cần gửi lại
      return { kind: 'DUPLICATE' };
    case 'NOT_PAID_EVENT':
      return { kind: 'IGNORED' };
    case 'NOT_FOUND':
    case 'PROVIDER_MISMATCH':
      return { kind: 'REFUSED', reason: 'ORDER_NOT_FOUND' };
    case 'AMOUNT_MISMATCH':
      return { kind: 'REFUSED', reason: 'AMOUNT_MISMATCH' };
    case 'GATEWAY_DISABLED':
      return { kind: 'REFUSED', reason: 'GATEWAY_DISABLED' };
  }
}

async function processWebhook(providerName: string, rawBody: Buffer): Promise<WebhookResult> {
  try {
    const provider = getProvider(providerName);
    const { valid, reason, normalized } = provider.verifyWebhookSignature(rawBody);

    if (!valid) {
      logger.warn(`[Webhook] Refused ${providerName} callback: ${reason ?? 'invalid signature'}`);
      return { kind: 'REFUSED', reason: reason === 'MERCHANT_MISMATCH' || reason === 'MISSING_REFERENCE' ? reason : 'BAD_SIGNATURE' };
    }

    // Provider xác minh được mà không trả event chuẩn hoá là lỗi code chứ không phải một khoản thanh toán; không
    // được tự dựng event từ body request chưa xác minh.
    if (!normalized) {
      logger.warn(`[Webhook] ${providerName} verified but returned no event — ignoring`);
      return { kind: 'REFUSED', reason: 'ERROR' };
    }

    const outcome = await handleEvent({
      provider: providerName,
      providerEventId: normalized.providerEventId,
      providerTransactionId: normalized.providerTransactionId,
      payload: normalized.raw ?? {},
      status: normalized.status,
      paidAmountVnd: normalized.paidAmountVnd,
      source: 'IPN',
    });
    // Đúng callback này đã được xử lý trước đó. Nếu lần đó TỪ CHỐI vì số tiền thì phải trả lời lại như vậy: retry của
    // callback sai số tiền phải nghe đúng điều lần đầu nghe (và không được báo "đã xử lý" vì điều đó đọc như thành
    // công). Giống IPN VNPay, nơi retry của mã 04 cũng được trả lời 04.
    if (outcome === 'DUPLICATE_EVENT') {
      const txn = await transactionRepository.findByProviderTransactionId(normalized.providerTransactionId, providerName as never);
      const flagged = (txn?.metadata as Record<string, unknown> | null)?.gatewayDiscrepancy;
      if (txn && flagged && txn.status !== 'PAID') return { kind: 'REFUSED', reason: 'AMOUNT_MISMATCH' };
    }
    return fromOutcome(outcome);
  } catch (err) {
    logger.error({ error: `[Webhook] Processing failed for ${providerName}`, message: (err as Error).message });
    return { kind: 'REFUSED', reason: 'ERROR' };
  }
}

export default router;
