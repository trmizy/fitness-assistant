import { logger } from '@gym-coach/shared';
import { webhookRepository } from '../repositories/webhook.repository';
import { transactionRepository } from '../repositories/transaction.repository';
import type { PaymentTransaction } from '../generated/prisma';
import { pollAndSettle } from './webhook.service';
import { postServiceJson } from '../clients/service-lambda.client';
import { refundUnactivatedContractPayment } from './contract-ledger.service';
import { releasePackagePurchase } from './training-package-ledger.service';
import { refundUnactivatedPlatformSale, releasePlatformSale } from './ai-subscription-ledger.service';
import { notifyClientOfAutoRefund } from './refund-notification.service';
import { recordJobRunIfChanged } from './reconcile.service';

const INTERVAL_MS = 5 * 60 * 1000;
const MAX_RETRIES = 10;
const NON_TOPUP_STALE_MINUTES = 10;
const TOPUP_STALE_MINUTES = Number(process.env.TOPUP_STALE_MINUTES ?? '60');

// Mua Personalized Service giờ đi qua đường checkout + webhook chung, như PT_CONTRACT/GYM_MEMBERSHIP, nên cần cách báo ai-service kích hoạt đơn khi thanh
// toán đã xác nhận (trước đây payment-service chưa từng gọi sang đó).
const INTERNAL_SERVICE_SECRET =
  process.env.INTERNAL_SERVICE_SECRET || 'dev_internal_service_secret_change_in_production';

export function startReconciliationJob(): void {
  logger.info('Reconciliation job started (interval: 5 min)');
  setInterval(() => {
    runReconciliation().catch((err) => logger.error({ error: 'Reconciliation pass failed', message: (err as Error).message }));
  }, INTERVAL_MS);
}

export async function runReconciliation(): Promise<void> {
  await reconcileTopupWebhookBookkeeping();
  await pollGatewayConfirmations();
  await reconcilePendingActivations();
  await reconcilePendingRefundCancellations();
  await sweepStaleProcessing();
  await recordBalanceRun();
}

/**
 * Một lượt của job chỉ để lại một lần chạy kiểm tra bất biến ví (trigger JOB) khi status hoặc drift khác lần chạy gần nhất, hoặc khi lần chạy JOB gần nhất đã hơn 60 phút.
 * Lỗi lịch sử (ví dụ bảng chưa được migrate) không bao giờ làm hỏng job.
 */
async function recordBalanceRun(): Promise<void> {
  try {
    await recordJobRunIfChanged();
  } catch (err) {
    logger.error({ error: 'Balance run failed', message: (err as Error).message });
  }
}

/**
 * Chủ động xác nhận mọi giao dịch mua đang PROCESSING tại chính cổng của nó trước khi sweep quá hạn kịp đánh dấu FAILED. Phải chạy trước sweepStaleProcessing: nếu
 * không, giao dịch ZaloPay (deployment này không có IPN truy cập được) luôn hết hạn ở NON_TOPUP_STALE_MINUTES kể cả khi cổng đã thu tiền thật; xem webhook.service.pollAndSettle.
 */
async function pollGatewayConfirmations(): Promise<void> {
  try {
    const processing = await transactionRepository.findProcessingNonTopup();
    if (processing.length === 0) return;
    logger.info(`[Reconciliation] Polling ${processing.length} PROCESSING transaction(s) at their gateway`);
    for (const txn of processing) {
      try {
        const result = await pollAndSettle(txn);
        if (result === 'PAID') logger.info(`[Reconciliation] Gateway confirmed ${txn.id} (${txn.provider}) as PAID`);
      } catch (err) {
        logger.error({ error: 'Gateway poll failed', transactionId: txn.id, provider: txn.provider, message: (err as Error).message });
      }
    }
  } catch (err) {
    logger.error({ error: 'Gateway confirmation polling failed', message: (err as Error).message });
  }
}

/**
 * Việc cộng ví nạp tiền và chuyển PAID xảy ra nguyên tử trong wallet.service.creditWalletAndMarkPaid, nên webhook event còn chưa xử lý ở đây chỉ nghĩa là cờ sổ sách
 * chưa được đặt, tiền đã di chuyển rồi. Hàm này chỉ bắt kịp cờ đó, không bao giờ cộng lại.
 */
async function reconcileTopupWebhookBookkeeping(): Promise<void> {
  try {
    const unprocessed = await webhookRepository.findUnprocessedPaid();
    if (unprocessed.length === 0) return;
    logger.info(`[Reconciliation] Marking ${unprocessed.length} already-PAID webhook events as processed`);
    for (const row of unprocessed) {
      await webhookRepository.markProcessed(row.id).catch((err) => {
        logger.error({ error: 'Failed to mark webhook event processed', id: row.id, message: (err as Error).message });
      });
    }
  } catch (err) {
    logger.error({ error: 'Topup webhook bookkeeping reconciliation failed', message: (err as Error).message });
  }
}

/** Các giao dịch chuyển ví GYM_MEMBERSHIP / PT_CONTRACT đã PAID nhưng chưa được kích hoạt ở service phía sau. */
async function reconcilePendingActivations(): Promise<void> {
  try {
    const pending = await transactionRepository.findPendingActivation(MAX_RETRIES);
    if (pending.length === 0) return;
    logger.info(`[Reconciliation] Retrying activation for ${pending.length} transactions`);

    for (const txn of pending) {
      try {
        await activateOrRefund(txn);
      } catch (err) {
        await transactionRepository.incrementActivationRetry(txn.id);
        logger.error({ error: 'Activation retry failed', transactionId: txn.id, message: (err as Error).message });
      }
    }
  } catch (err) {
    logger.error({ error: 'Activation reconciliation failed', message: (err as Error).message });
  }
}

/**
 * Câu trả lời DỨT KHOÁT của user-service rằng hợp đồng không thể kích hoạt bởi khoản thanh toán này: nó đã bị huỷ / từ chối / hết hạn / hoàn tất trong lúc client ở trang
 * ngân hàng, hoặc đã active bằng khoản thanh toán khác. HTTP 409 với error.code CONTRACT_NOT_ACTIVATABLE (xem activateAfterPayment trong contract.service.ts). Cố ý tách
 * khỏi mọi lỗi khác: timeout, 5xx, 404 hay 4xx khác nghĩa là "không biết" và được retry như trước; chỉ câu này nghĩa là "không, và không bao giờ" và bị biến thành hoàn tiền.
 */
export class ContractNotActivatableError extends Error {
  constructor(
    public readonly currentStatus: string | null,
    message: string,
    /** Mã máy đọc được mà service sở hữu đã trả lời; ghi vào dấu hoàn tiền. */
    public readonly reason: string = CONTRACT_NOT_ACTIVATABLE,
  ) {
    super(message);
    this.name = 'ContractNotActivatableError';
  }
}

export const CONTRACT_NOT_ACTIVATABLE = 'CONTRACT_NOT_ACTIVATABLE';

/**
 * Cùng một "không dứt khoát" cho hai loại mua còn lại được trả ở cổng trước khi service sở hữu được báo: đơn personalized-service (ai-service) hoặc membership gym
 * (gym-service) mà client đã huỷ trong lúc ở trang ngân hàng. HTTP 409 với error.code NOT_ACTIVATABLE. Giống câu trả lời của hợp đồng PT, đây là thứ DUY NHẤT biến thành
 * hoàn tiền: timeout, 5xx, 404 hay 409 với mã khác vẫn nghĩa là "không biết" và sweep sẽ retry.
 */
export const NOT_ACTIVATABLE = 'NOT_ACTIVATABLE';

/** Map câu trả lời 409 {error:{code}} của service sở hữu sang lỗi có kiểu; mọi thứ khác ném lại nguyên vẹn. */
function rethrowAsNotActivatable(e: unknown, code: string, what: string): never {
  // axios và Lambda client đều đưa câu trả lời HTTP ở err.response.{status,data}.
  const response = (e as { response?: { status?: number; data?: any } }).response;
  if (response?.status === 409 && response.data?.error?.code === code) {
    throw new ContractNotActivatableError(
      response.data.error.currentStatus ?? null,
      response.data.error.message ?? `${what} cannot be activated by this payment`,
      code,
    );
  }
  throw e;
}

/**
 * Báo cho service sở hữu rằng khoản mua đã được trả. Export để đường webhook gọi đúng các endpoint mà sweep retry gọi: hai bản của việc định tuyến này sớm muộn sẽ
 * bất đồng về service nào sở hữu loại entity nào.
 *
 * Resolve khi kích hoạt xong (hoặc phát lại idempotent của nó); ném ContractNotActivatableError cho "không dứt khoát" của một trong ba service sở hữu (hợp đồng PT,
 * membership gym, đơn personalized-service); ném nguyên lỗi transport cho mọi trường hợp khác. Caller phải đi qua activateOrRefund, nơi xử lý lỗi đó.
 */
export async function callActivateEndpoint(txn: PaymentTransaction): Promise<void> {
  const body = { transactionId: txn.id };
  const headers = { 'x-service-secret': INTERNAL_SERVICE_SECRET };

  if (txn.relatedEntityType === 'GYM_MEMBERSHIP') {
    try {
      await postServiceJson({ service: 'gym', path: `/internal/gym-memberships/${txn.relatedEntityId}/activate`, body, headers });
    } catch (e) {
      rethrowAsNotActivatable(e, NOT_ACTIVATABLE, 'Membership');
    }
  } else if (txn.relatedEntityType === 'PT_CONTRACT') {
    try {
      await postServiceJson({ service: 'user', path: `/internal/contracts/${txn.relatedEntityId}/activate-after-payment`, body, headers });
    } catch (e) {
      rethrowAsNotActivatable(e, CONTRACT_NOT_ACTIVATABLE, 'Contract');
    }
  } else if (txn.relatedEntityType === 'PERSONALIZED_SERVICE_PURCHASE') {
    try {
      await postServiceJson({ service: 'ai', path: `/internal/personalized-service/orders/${txn.relatedEntityId}/activate-after-payment`, body, headers });
    } catch (e) {
      rethrowAsNotActivatable(e, NOT_ACTIVATABLE, 'Order');
    }
  } else if (txn.relatedEntityType === 'TRAINING_PACKAGE_PURCHASE') {
    // Gói tập ở chợ kế hoạch (ai-service): cùng kiểu trả lời 409 NOT_ACTIVATABLE (purchase không còn chờ khoản này, ví dụ đã PAID bằng giao dịch khác) => hoàn đủ cho client.
    try {
      await postServiceJson({ service: 'ai', path: `/internal/training-packages/purchases/${txn.relatedEntityId}/activate-after-payment`, body, headers });
    } catch (e) {
      rethrowAsNotActivatable(e, NOT_ACTIVATABLE, 'Package purchase');
    }
  } else if (txn.relatedEntityType === 'AI_SUBSCRIPTION') {
    try {
      await postServiceJson({ service: 'ai', path: `/internal/ai-subscriptions/orders/${txn.relatedEntityId}/activate-after-payment`, body, headers });
    } catch (e) {
      rethrowAsNotActivatable(e, NOT_ACTIVATABLE, 'AI plan order');
    }
  } else {
    throw new Error(`Unknown relatedEntityType for activation: ${txn.relatedEntityType}`);
  }
}

/**
 * Nơi duy nhất hoàn tất một khoản mua đã PAID: kích hoạt nó, hoặc, khi service sở hữu (user-service cho hợp đồng PT, gym-service cho membership, ai-service cho đơn
 * personalized) trả lời rằng nó không còn kích hoạt được bằng khoản này, hoàn tiền lại cho client.
 *
 * Dùng bởi mọi caller từng tự gọi `callActivateEndpoint` + `markActivated` (settle qua webhook/poll, sweep đối soát, route admin "retry activation"), để cả ba
 * xử lý câu trả lời mới giống hệt nhau.
 *
 *  · 'ACTIVATED' - đã kích hoạt (hoặc xác nhận một lần kích hoạt giống hệt trước đó); đánh dấu ACTIVATED.
 *  · 'REFUNDED'  - không kích hoạt được; toàn bộ số tiền của giao dịch NÀY đã về ví client và giao dịch mang dấu hoàn tiền (refundUnactivatedContractPayment).
 *    KHÔNG đánh dấu ACTIVATED.
 *  · ném lỗi    - không biết kết quả kích hoạt (transport/5xx) hoặc chính việc hoàn tiền lỗi. Giao dịch giữ nguyên (activationStatus vẫn PENDING) và sweep đối soát
 *    retry: lời gọi kích hoạt idempotent và việc hoàn tiền nguyên tử, gắn khoá theo từng giao dịch, nên retry không thể kích hoạt hai lần hay hoàn hai lần.
 */
export async function activateOrRefund(txn: PaymentTransaction): Promise<'ACTIVATED' | 'REFUNDED'> {
  // Đã hoàn tiền (admin chạy lại dòng đã đóng, callback trùng muộn): không bao giờ hỏi user-service và không bao giờ kích hoạt sau đó: client đã có tiền,
  // hợp đồng không được chạy thêm.
  if ((txn.metadata as Record<string, unknown> | null)?.unactivatedRefund) {
    // Việc hoàn tiền đã commit; callback trùng / admin chạy lại cũng là điểm retry cho thông báo lần đầu gửi không được (không làm gì nếu đã gửi, vì nó được claim theo giao dịch).
    await notifyClientOfAutoRefund(txn.id);
    return 'REFUNDED';
  }

  const platformSale = txn.relatedEntityType === 'AI_SUBSCRIPTION';
  const label = `${txn.purpose} ${txn.relatedEntityId ?? txn.id}`;
  try {
    await callActivateEndpoint(txn);
  } catch (e) {
    if (!(e instanceof ContractNotActivatableError)) throw e;
    const meta = (txn.metadata ?? {}) as Record<string, any>;
    if (platformSale) {
      // No PT/gym party on a platform-only sale: the refund comes out of REVENUE's pending for this transaction only.
      if (!meta.parties?.clientUserId) throw new Error(`transaction ${txn.id} has no frozen client snapshot — cannot refund`);
      await refundUnactivatedPlatformSale({
        transactionId: txn.id,
        clientUserId: meta.parties.clientUserId,
        label,
        reason: e.reason,
        targetStatus: e.currentStatus,
      });
      await notifyClientOfAutoRefund(txn.id);
      return 'REFUNDED';
    }
    if (!meta.parties?.clientUserId || !meta.parties?.ptUserId) {
      throw new Error(`transaction ${txn.id} has no frozen party snapshot — cannot refund`);
    }
    await refundUnactivatedContractPayment({
      transactionId: txn.id,
      parties: {
        ptUserId: meta.parties.ptUserId,
        gymId: meta.parties.gymId ?? null,
        clientUserId: meta.parties.clientUserId,
      },
      label: `${txn.purpose} ${txn.relatedEntityId ?? txn.id}`,
      reason: e.reason,
      contractStatus: e.currentStatus,
    });
    // Đã commit hoàn tiền. Báo client, best-effort và ngoài transaction tiền (không bao giờ ném lỗi).
    await notifyClientOfAutoRefund(txn.id);
    return 'REFUNDED';
  }
  // Gói tập giao ngay khi kích hoạt (không có bước người mua chấp nhận như Personalized Service): nhả phần pending của PT và nền tảng
  // sang available ở đây, SAU khi ai-service đã xác nhận và TRƯỚC khi đánh dấu ACTIVATED. Nhả lỗi thì ném ra, giao dịch vẫn PENDING
  // và sweep thử lại cả hai bước (kích hoạt idempotent, nhả idempotent theo giao dịch).
  if (txn.purpose === 'TRAINING_PACKAGE_PURCHASE') {
    await releasePackagePurchase(txn);
  }
  // The AI plan is now running, so the platform has earned the price: release it from pending. Idempotent per
  // transaction, and BEFORE markActivated — a crash in between leaves activationStatus PENDING and the sweep
  // re-runs activate (idempotent at ai-service) + release (replays), never a released-but-unmarked gap.
  if (platformSale) await releasePlatformSale({ transactionId: txn.id, label });
  await transactionRepository.markActivated(txn.id);
  return 'ACTIVATED';
}

/**
 * Các giao dịch REFUND đã PAID nhưng lời gọi huỷ-sau-hoàn-tiền sang service sở hữu bị lỗi. Mỗi dòng đã mang relatedEntityType/relatedEntityId của riêng nó (sao từ
 * giao dịch gốc lúc tạo), nên không cần tra giao dịch gốc.
 */
async function reconcilePendingRefundCancellations(): Promise<void> {
  try {
    const pending = await transactionRepository.findPendingRefundCancellation(MAX_RETRIES);
    if (pending.length === 0) return;
    logger.info(`[Reconciliation] Retrying cancel-after-refund for ${pending.length} transactions`);

    for (const txn of pending) {
      try {
        await callCancelAfterRefundEndpoint(txn);
        await transactionRepository.markActivated(txn.id);
      } catch (err) {
        await transactionRepository.incrementActivationRetry(txn.id);
        logger.error({ error: 'Refund-cancellation retry failed', transactionId: txn.id, message: (err as Error).message });
      }
    }
  } catch (err) {
    logger.error({ error: 'Refund-cancellation reconciliation failed', message: (err as Error).message });
  }
}

async function callCancelAfterRefundEndpoint(refundTxn: PaymentTransaction): Promise<void> {
  const body = { originalTransactionId: refundTxn.refundOfTransactionId, refundTransactionId: refundTxn.id };
  const headers = { 'x-service-secret': INTERNAL_SERVICE_SECRET };

  if (refundTxn.relatedEntityType === 'GYM_MEMBERSHIP') {
    await postServiceJson({ service: 'gym', path: `/internal/gym-memberships/${refundTxn.relatedEntityId}/cancel-after-refund`, body, headers });
  } else if (refundTxn.relatedEntityType === 'PT_CONTRACT') {
    await postServiceJson({ service: 'user', path: `/internal/contracts/${refundTxn.relatedEntityId}/cancel-after-refund`, body, headers });
  } else {
    throw new Error(`Unknown relatedEntityType for refund cancellation: ${refundTxn.relatedEntityType}`);
  }
}

/**
 * Sweep quá hạn tách làm hai: chuyển ví/hoàn tiền resolve đồng bộ (10 phút thật sự là bị kẹt), còn WALLET_TOPUP chờ nhà cung cấp bên ngoài (mặc định 60 phút, cấu hình được).
 * Giao dịch nạp ví bị đánh dấu FAILED ở đây KHÔNG phải trạng thái cuối: webhook đến muộn vẫn có thể chuyển nó sang PAID (xem chốt chống cộng hai lần trong webhook.service.ts).
 */
async function sweepStaleProcessing(): Promise<void> {
  try {
    const [staleNonTopup, staleTopup] = await Promise.all([
      transactionRepository.findStaleProcessing('non-topup', NON_TOPUP_STALE_MINUTES),
      transactionRepository.findStaleProcessing('topup', TOPUP_STALE_MINUTES),
    ]);
    const stale = [...staleNonTopup, ...staleTopup];
    if (stale.length === 0) return;
    logger.info(`[Reconciliation] Sweeping ${stale.length} stale PROCESSING transactions to FAILED`);
    for (const row of stale) {
      await transactionRepository.markFailed(row.id).catch((err) => {
        logger.error({ error: 'Failed to mark stale transaction FAILED', id: row.id, message: (err as Error).message });
      });
    }
  } catch (err) {
    logger.error({ error: 'Stale-PROCESSING sweep failed', message: (err as Error).message });
  }
}
