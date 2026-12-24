import { logger } from '@gym-coach/shared';
import { webhookRepository } from '../repositories/webhook.repository';
import { transactionRepository } from '../repositories/transaction.repository';
import { PaymentProviderType, Prisma } from '../generated/prisma';
import type { PaymentTransaction } from '../generated/prisma';
import type { ProviderTxnStatus } from '../providers/payment-provider.interface';
import { walletService } from './wallet.service';
import { settleContractPayment } from './contract-ledger.service';
import { getProvider, isRemovedProvider } from './payment.service';
import { compareGatewayAmount, recordGatewayDiscrepancy } from './gateway-amount';
import { isGatewayEnabledForRealMoney, isLegacyWalletTopupSettlementAllowed, productionVerificationEnvName } from './gateway-policy';

interface IncomingWebhookEvent {
  provider: string;
  providerEventId: string;
  providerTransactionId: string;
  payload: Record<string, unknown>;
  status: 'PAID' | 'FAILED';
  /**
   * Số tiền (VNĐ nguyên) mà cổng báo đã thu, xem NormalizedWebhookEvent.paidAmountVnd.
   * Event PAID của provider nào cũng BẮT BUỘC có; handleEvent chỉ settle khi số này đúng bằng giá của
   * giao dịch. Thiếu (undefined/null) thì bị từ chối với kind AMOUNT_MISSING.
   */
  paidAmountVnd?: string | null;
  /** Event đi vào bằng cửa nào ('IPN' | 'RETURN' | 'POLL'); được lưu lại trong bản ghi chênh lệch. */
  source?: string;
}

/**
 * Kết quả handleEvent trả về, để caller phản hồi cổng cho đúng: hợp đồng IPN của VNPay phân biệt
 * "đã xác nhận", "đã xác nhận trước đó", "không thấy đơn" và "số tiền sai". Caller nào bỏ qua giá trị trả về
 * thì không bị ảnh hưởng.
 */
export type HandleEventOutcome =
  | 'SETTLED'            // tiền đã di chuyển (hoặc với bản trùng đồng thời thì vừa được di chuyển) cho event PAID này
  | 'ALREADY_PAID'       // giao dịch đã PAID từ trước, không di chuyển gì
  | 'DUPLICATE_EVENT'    // đúng event này của cổng đã xử lý rồi, không di chuyển gì
  | 'NOT_PAID_EVENT'     // event báo thất bại, không di chuyển gì
  | 'NOT_FOUND'          // không có giao dịch nào của provider này với mã tham chiếu đó
  | 'PROVIDER_MISMATCH'  // (không tới được qua lookup đã giới hạn provider; giữ lại như lớp phòng thủ dự phòng)
  | 'AMOUNT_MISMATCH'    // số tiền cổng báo khác giá đơn: đã ghi nhận, không di chuyển gì
  | 'GATEWAY_DISABLED'   // provider này chưa được phép thu tiền thật ở môi trường này (gateway-policy.ts): không di chuyển gì, retry được
  | 'NOT_PAYABLE';       // giao dịch ở trạng thái cuối mà thanh toán không được làm sống lại (REFUNDED), hoặc thuộc luồng đã ngừng

/** Mã giao dịch phía cổng (mỗi cổng một tên field), ghi vào bản ghi chênh lệch. */
function gatewayTransactionNoOf(provider: PaymentProviderType, payload: Record<string, unknown> | undefined): string | null {
  const p = payload ?? {};
  const pick = (k: string) => (typeof p[k] === 'string' || typeof p[k] === 'number' ? String(p[k]) : null);
  switch (provider) {
    case 'VNPAY': return pick('vnp_TransactionNo');
    case 'ZALOPAY': return pick('zp_trans_id');
    default: return null;
  }
}

/** Số tiền đúng như cổng gửi (VNPay là x100), ghi vào bản ghi chênh lệch. */
function rawReportedAmountOf(provider: PaymentProviderType, payload: Record<string, unknown> | undefined): string | null {
  const v = (payload ?? {})[provider === 'VNPAY' ? 'vnp_Amount' : 'amount'];
  return typeof v === 'string' || typeof v === 'number' ? String(v) : null;
}

/**
 * Xử lý event từ cổng thanh toán (IPN / return / poll) và settle giao dịch tương ứng.
 * Thứ tự kiểm tra: trùng event -> tìm giao dịch theo provider -> khớp provider -> khớp số tiền ->
 * cổng được phép thu tiền thật -> trạng thái giao dịch. Mọi đường vào settle đều đi qua hàm này.
 * Nhánh WALLET_TOPUP chỉ còn cho dữ liệu cũ; các purpose khác settle qua settlePurchase.
 */
export async function handleEvent(event: IncomingWebhookEvent): Promise<HandleEventOutcome> {
  const providerEnum = event.provider as PaymentProviderType;

  // Idempotency: upsert bản ghi event; nếu đã processedAt thì bỏ qua.
  const webhookRecord = await webhookRepository.upsert({
    provider: providerEnum,
    providerEventId: event.providerEventId,
    providerTransactionId: event.providerTransactionId,
    payload: event.payload as Prisma.InputJsonValue,
  });

  if (webhookRecord.processedAt) {
    logger.info(`[WebhookService] Event ${event.providerEventId} already processed — skipping`);
    return 'DUPLICATE_EVENT';
  }

  if (event.status !== 'PAID') {
    await webhookRepository.markProcessed(webhookRecord.id);
    return 'NOT_PAID_EVENT';
  }

  const txn = await transactionRepository.findByProviderTransactionId(event.providerTransactionId, providerEnum);
  if (!txn) {
    // Cố ý KHÔNG fallback sang tìm không giới hạn provider: event của provider này không được phép
    // khớp với giao dịch tạo ở provider khác dù trùng id. Nếu có giao dịch ở provider khác với id này thì
    // hoặc cấu hình tên provider sai, hoặc event giả/lệch; cả hai đều phải bị từ chối chứ không được ghép bừa.
    logger.warn(`[WebhookService] No ${providerEnum} transaction found for providerTxnId=${event.providerTransactionId}`);
    // KHÔNG đánh dấu processed: callback thật cho một mã tham chiếu mà mình chưa tìm thấy (ví dụ đơn đã tạo
    // ở cổng nhưng insert dòng của mình lỗi rồi được sửa tay) thì khi cổng gửi lại không được trả lời
    // "đã xử lý". Để event ở trạng thái chưa xử lý thì lần retry sẽ được đánh giá lại từ đầu.
    return 'NOT_FOUND';
  }

  // Provider của event PHẢI trùng provider của giao dịch. Thiếu bước này, một webhook qua được xác thực
  // của cổng yếu nhất có thể hoàn tất giao dịch VNPay/ZaloPay thật nếu kẻ tấn công biết
  // providerTransactionId, tức là cộng ví mà không có tiền thật. Không bao giờ credit chéo provider.
  if (String(event.provider).toUpperCase() !== String(txn.provider).toUpperCase()) {
    logger.warn(`[WebhookService] Provider mismatch for txn ${txn.id}: event=${event.provider} txn=${txn.provider} — rejecting`);
    await webhookRepository.markProcessed(webhookRecord.id);
    return 'PROVIDER_MISMATCH';
  }

  // Kiểm tra số tiền TRƯỚC mọi thứ khác (kể cả xét "đã PAID"), đúng thứ tự hướng dẫn của VNPay:
  // đơn tồn tại -> số tiền -> trạng thái. Callback có chữ ký chỉ chứng minh cổng nói gì đó về mã này;
  // số tiền cổng báo phải bằng đúng giá đơn thì mới được di chuyển tiền (xem gateway-amount.ts).
  // Thiếu số tiền cũng bị từ chối vì "cổng không nói thu bao nhiêu" thì không thể settle một mức giá.
  // Kiểm tra ở đây chứ không chỉ ở route HTTP để mọi đường vào settle (IPN, return trên trình duyệt,
  // poll querydr, /sync) cùng một luật, caller mới sau này không thể quên.
  //
  // Áp dụng cho MỌI provider (VNPay, ZaloPay): mỗi provider tự đổi định dạng/đơn vị của mình về VNĐ
  // nguyên trước khi gọi vào đây (VNPay x100, ZaloPay là VNĐ thường).
  {
    const verdict = compareGatewayAmount(txn.amount, event.paidAmountVnd);
    if (!verdict.ok) {
      await recordGatewayDiscrepancy({
        transactionId: txn.id,
        verdict,
        source: event.source ?? 'UNKNOWN',
        gatewayTransactionNo: gatewayTransactionNoOf(providerEnum, event.payload),
        reportedMinorUnits: rawReportedAmountOf(providerEnum, event.payload),
      });
      await webhookRepository.markProcessed(webhookRecord.id);
      return 'AMOUNT_MISMATCH';
    }
  }

  // Cổng chưa được xác minh trên hệ thống production thì không được ghi nhận tiền thật (xem gateway-policy.ts).
  // Event KHÔNG bị đánh dấu processed và giao dịch giữ nguyên: khi vận hành đã xác minh cổng và bật cờ,
  // lần gửi lại của cổng (hoặc poll) sẽ settle bình thường.
  if (!isGatewayEnabledForRealMoney(providerEnum)) {
    logger.error({
      error: `[WebhookService] ${providerEnum} is not enabled for production payments (${productionVerificationEnvName(providerEnum)}) — NOT settling transaction`,
      transactionId: txn.id,
      providerEventId: event.providerEventId,
    });
    return 'GATEWAY_DISABLED';
  }

  // Giao dịch REFUNDED đã settle rồi hoàn lại; thanh toán đến sau không được đẩy nó về PAID và cộng
  // escrow lần nữa. (CANCELLED/FAILED thì khác: tiền chưa từng được ghi sổ, nên khoản thanh toán đúng số
  // tiền vẫn settle, và nếu đơn không còn kích hoạt được thì activateOrRefund hoàn đủ cho client.)
  if (txn.status === 'REFUNDED') {
    logger.warn(`[WebhookService] Transaction ${txn.id} is REFUNDED — ignoring payment event ${event.providerEventId}`);
    await webhookRepository.markProcessed(webhookRecord.id);
    return 'NOT_PAYABLE';
  }

  // Mua hàng trả thẳng qua cổng nên webhook có thể đang settle một hợp đồng chứ không chỉ top-up.
  // Cả hai cùng đi qua handler idempotent này, chỉ khác cách phân bổ tiền. (WALLET_TOPUP chỉ còn cho
  // dòng cũ; luồng top-up đã bỏ.)
  if (txn.purpose !== 'WALLET_TOPUP') {
    if (txn.status === 'PAID') {
      logger.info(`[WebhookService] Transaction ${txn.id} already settled — skipping`);
      await webhookRepository.markProcessed(webhookRecord.id);
      return 'ALREADY_PAID';
    }
    try {
      await settlePurchase(txn);
    } catch (err) {
      logger.error({ error: '[WebhookService] purchase settlement failed', transactionId: txn.id, message: (err as Error).message });
      // Để webhook ở trạng thái chưa xử lý để sweep đối soát thử lại: khoản client đã trả thật
      // không được rơi mất chỉ vì một lần phân bổ bị lỗi.
      throw err;
    }
    await webhookRepository.markProcessed(webhookRecord.id);
    return 'SETTLED';
  }

  // Chống credit hai lần: webhook gửi trùng, hoặc gửi muộn sau khi giao dịch đã bị sweep PROCESSING quá hạn
  // chuyển FAILED (xem reconciliation.service.ts), đều không được cộng ví hai lần. Chỉ bỏ qua khi đã PAID;
  // dòng FAILED thì KHÔNG bỏ qua, vì webhook "thực ra đã thành công" đến muộn vẫn phải đẩy được về PAID
  // và credit đúng một lần.
  if (txn.status === 'PAID') {
    logger.info(`[WebhookService] Transaction ${txn.id} already PAID — skipping duplicate credit`);
    await webhookRepository.markProcessed(webhookRecord.id);
    return 'ALREADY_PAID';
  }

  // Luồng top-up đã ngừng và khoản credit của nó không có chân escrow (làm lệch escrow == tổng các claim).
  // Callback muộn của dòng top-up cũ không được tạo số dư ví ở production; ghi lại để admin hoàn tiền
  // ở cổng.
  if (!isLegacyWalletTopupSettlementAllowed()) {
    await recordGatewayDiscrepancy({
      transactionId: txn.id,
      verdict: { ok: false, kind: 'PURPOSE_NOT_SETTLEABLE', expectedAmountVnd: new Prisma.Decimal(txn.amount).toFixed(0), reportedAmountVnd: event.paidAmountVnd ?? null },
      source: event.source ?? 'UNKNOWN',
      gatewayTransactionNo: gatewayTransactionNoOf(providerEnum, event.payload),
      reportedMinorUnits: rawReportedAmountOf(providerEnum, event.payload),
    });
    await webhookRepository.markProcessed(webhookRecord.id);
    return 'NOT_PAYABLE';
  }

  if (!txn.receiverWalletId) {
    logger.error(`[WebhookService] WALLET_TOPUP transaction ${txn.id} has no receiverWalletId`);
    await webhookRepository.markProcessed(webhookRecord.id);
    return 'NOT_PAYABLE';
  }

  try {
    await walletService.creditWalletAndMarkPaid(txn.receiverWalletId, new Prisma.Decimal(txn.amount), txn.id, 'Wallet top-up');
    await webhookRepository.markProcessed(webhookRecord.id);
    logger.info(`[WebhookService] Wallet ${txn.receiverWalletId} credited for top-up ${txn.id}`);
    return 'SETTLED';
  } catch (err) {
    await webhookRepository.incrementRetry(webhookRecord.id);
    logger.error({ error: '[WebhookService] Failed to credit wallet for top-up', txnId: txn.id, message: (err as Error).message });
    throw err;
  }
}

/**
 * Khách đã trả ở cổng: đưa giá vào escrow, phân bổ cho pending của ba bên (PT, gym, nền tảng),
 * rồi báo service sở hữu đơn để kích hoạt.
 *
 * Bảng tỷ lệ và các bên đọc lại từ metadata của chính giao dịch, đã đóng băng lúc bắt đầu checkout.
 * Tính lại bây giờ sẽ áp điều khoản hiện hành, sai ở hai điểm: client đã đồng ý điều khoản cũ, và
 * webhook replay lúc đối soát vài ngày sau sẽ phân bổ khác lần đầu.
 */
async function settlePurchase(txn: {
  id: string;
  amount: Prisma.Decimal;
  purpose: string;
  relatedEntityType: string | null;
  relatedEntityId: string | null;
  metadata: unknown;
}): Promise<void> {
  const meta = (txn.metadata ?? {}) as Record<string, any>;
  if (!meta.rates || !meta.parties) {
    throw new Error(`transaction ${txn.id} has no frozen rate/party snapshot — cannot allocate`);
  }

  // A Gymini AI plan is a platform-only sale: no PT/gym to allocate to (ai-subscription-ledger.service.ts).
  if (txn.relatedEntityType === 'AI_SUBSCRIPTION') {
    const { settlePlatformSale } = await import('./ai-subscription-ledger.service');
    const r = await settlePlatformSale({
      transactionId: txn.id,
      price: new Prisma.Decimal(txn.amount),
      label: `${txn.purpose} ${txn.relatedEntityId ?? txn.id}`,
    });
    logger.info(`[WebhookService] Settled ${txn.purpose} ${txn.id}: escrow=${r.escrowAfter} revenue pending=${r.revenuePendingAfter}`);
    await activateAfterSettlement(txn.id);
    return;
  }
  const rates = {
    platformRate: new Prisma.Decimal(meta.rates.platformRate),
    ptRate: new Prisma.Decimal(meta.rates.ptRate),
    gymRate: new Prisma.Decimal(meta.rates.gymRate),
  };

  const result = await settleContractPayment({
    transactionId: txn.id,
    price: new Prisma.Decimal(txn.amount),
    rates,
    parties: {
      ptUserId: meta.parties.ptUserId,
      gymId: meta.parties.gymId ?? null,
      clientUserId: meta.parties.clientUserId,
    },
    label: `${txn.purpose} ${txn.relatedEntityId ?? txn.id}`,
  });

  logger.info(
    `[WebhookService] Settled ${txn.purpose} ${txn.id}: escrow=${result.escrowAfter} pending pt=${result.pending.pt} gym=${result.pending.gym} platform=${result.pending.platform}`,
  );

  await activateAfterSettlement(txn.id);
}

/**
 * Kích hoạt là việc của service sở hữu đơn (hợp đồng, membership, gói AI, ...) và sweep đối soát sẽ thử lại
 * nếu lỗi, nên sự cố ở bước này không bao giờ hoàn tác tiền đã nhận thật.
 */
async function activateAfterSettlement(transactionId: string): Promise<void> {
  const txn = { id: transactionId };
  try {
    const { activateOrRefund } = await import('./reconciliation.service');
    const fresh = await transactionRepository.findById(txn.id);
    if (fresh) {
      // Kích hoạt, hoặc nếu user-service trả lời hợp đồng không còn kích hoạt được bằng khoản này thì
      // hoàn đủ cho client. Các lỗi khác (transport, 5xx, hoàn tiền lỗi) rơi vào catch bên dưới
      // và sweep sẽ thử lại.
      await activateOrRefund(fresh);
    } else {
      await transactionRepository.markActivated(txn.id);
    }
  } catch (e) {
    logger.warn({ error: 'activation callback failed; reconciliation will retry', transactionId: txn.id, message: (e as Error).message });
  }
}

/**
 * Khi cổng KÝ xác nhận thất bại dứt khoát (ví dụ return của VNPay với vnp_ResponseCode 24 khi người
 * trả bấm huỷ), đóng giao dịch ngay thay vì để PENDING đến lúc sweep, tránh trang kết quả báo
 * "Đang chờ xác nhận" cho khoản đã kết thúc. Dùng cùng cách tìm theo provider và luật khớp provider như
 * handleEvent, và chỉ chuyển từ PENDING/PROCESSING (markFailedIfOpen). PAID thật đến sau vẫn settle được
 * giao dịch FAILED (handleEvent chỉ bỏ qua dòng PAID) nên không thể làm mất khoản thanh toán thật.
 * Caller phải tự xác minh chữ ký của provider trước.
 */
export async function failFromSignedGatewayResult(event: {
  provider: string;
  providerTransactionId: string;
}): Promise<boolean> {
  const providerEnum = event.provider as PaymentProviderType;
  const txn = await transactionRepository.findByProviderTransactionId(event.providerTransactionId, providerEnum);
  if (!txn) return false;
  if (String(event.provider).toUpperCase() !== String(txn.provider).toUpperCase()) return false;
  const moved = await transactionRepository.markFailedIfOpen(txn.id);
  if (moved) logger.info(`[WebhookService] ${event.provider} reported a definitive failure — transaction ${txn.id} → FAILED`);
  return moved;
}

/**
 * Chủ động hỏi cổng về một giao dịch chưa kết thúc (VNPay querydr, ZaloPay /v2/query) thay vì chờ webhook.
 * Gọi từ sweep đối soát cho mọi giao dịch mua còn mở, và từ POST /me/payments/:id/sync để kiểm tra ngay.
 *
 * Hàm này chỉ cung cấp tín hiệu "PAID"; việc settle thật vẫn đi qua handleEvent nên poll cũng qua đúng
 * các chốt như webhook (khớp provider, khớp số tiền, chống PAID hai lần, phân bổ theo snapshot đã đóng băng).
 */
export async function pollAndSettle(txn: PaymentTransaction): Promise<'PAID' | 'FAILED' | 'PENDING' | 'UNSUPPORTED'> {
  // Giao dịch mua trực tiếp qua cổng được tạo ở PENDING và không bao giờ sang PROCESSING (chỉ luồng top-up cũ
  // dùng PROCESSING). Nếu chỉ poll PROCESSING thì mọi giao dịch mua thật đều bị bỏ qua và đơn PENDING chưa
  // trả sẽ bị báo FAILED mà không hỏi cổng. Nên mọi trạng thái chưa kết thúc đều đáng poll.
  const TERMINAL = new Set(['PAID', 'FAILED', 'CANCELLED', 'REFUNDED']);
  if (TERMINAL.has(txn.status)) return txn.status === 'PAID' ? 'PAID' : 'FAILED';

  // Dòng của cổng đã gỡ (MOCK / MOMO / PAYOS) không còn ai để hỏi: bỏ qua thay vì để getProvider() ném lỗi
  // mỗi chu kỳ đối soát / mỗi lần /sync. Sweep quá hạn vẫn đóng dòng đó theo tuổi.
  if (isRemovedProvider(txn.provider)) return 'UNSUPPORTED';

  // Cổng chưa được phép thu tiền thật thì cũng không hỏi (gateway-policy.ts).
  if (!isGatewayEnabledForRealMoney(txn.provider)) return 'UNSUPPORTED';

  const provider = getProvider(txn.provider);
  if (!provider.queryTransactionStatus) return 'UNSUPPORTED';

  const query = {
    id: txn.id,
    providerTransactionId: txn.providerTransactionId,
    amount: Number(txn.amount),
    createdAt: txn.createdAt,
    metadata: txn.metadata,
  };

  // Provider báo kèm số tiền đã thu (VNPay querydr) thì hỏi qua queryGatewayResult để số tiền tới được
  // bước kiểm tra của handleEvent; 'PAID' trơn từ nó cũng sẽ bị từ chối.
  let result: ProviderTxnStatus;
  let paidAmountVnd: string | null | undefined;
  let raw: Record<string, unknown> = {};
  if (provider.queryGatewayResult) {
    const gw = await provider.queryGatewayResult(query);
    result = gw.status;
    paidAmountVnd = gw.paidAmountVnd;
    raw = gw.raw ?? {};
  } else {
    result = await provider.queryTransactionStatus(query);
  }

  if (result === 'PAID') {
    const outcome = await handleEvent({
      provider: txn.provider,
      providerEventId: `poll_${txn.id}_${Date.now()}`,
      providerTransactionId: txn.providerTransactionId ?? txn.id,
      payload: raw,
      status: 'PAID',
      paidAmountVnd,
      source: 'POLL',
    });
    // Cổng nói "đã trả" nhưng sai số tiền: giao dịch CHƯA được settle, nên không báo cho caller (log đối soát,
    // response /sync) là đã settle.
    if (outcome === 'AMOUNT_MISMATCH') return 'FAILED';
    if (outcome === 'GATEWAY_DISABLED') return 'PENDING';
  }
  return result;
}
