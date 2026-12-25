import { logger } from '@gym-coach/shared';
import { prisma } from '../repositories/prisma';
import { postServiceJson } from '../clients/service-lambda.client';

/**
 * Báo cho client trong app rằng một khoản thanh toán MUỘN cho đơn personalized / membership gym / hợp đồng PT đã bị huỷ trước đó đã được hoàn vào ví của họ, kèm đúng số tiền đã hoàn.
 *
 * Dùng lại đúng một đường thông báo mà các service khác đã dùng: `POST /internal/notifications` của user-service (cùng lời gọi gym-service dùng cho quyết định listing và fitness-service cho nhắc nhở): nó lưu một
 * thông báo chuông liệt kê được và đẩy realtime. Trước đây payment-service không có code thông báo.
 *
 * Quy tắc của file này:
 *  - SAU KHI hoàn tiền đã commit, không bao giờ bên trong transaction tiền: được gọi bởi activateOrRefund sau khi refundUnactivatedContractPayment trả về, và nó không thể làm hỏng hay rollback khoản hoàn (không bao giờ ném lỗi).
 *  - Best-effort: user-service sự cố, timeout hay user-service cũ không có loại event này thì ghi log rồi bỏ; khoản hoàn và sổ cái không bị đụng.
 *  - Một lần cho mỗi GIAO DỊCH. Dấu hoàn tiền (`metadata.unactivatedRefund`) là bản ghi bền vững duy nhất theo từng giao dịch, nên thông báo được claim nguyên tử trên nó (`notificationClaimedAt`, một UPDATE
 *    chỉ khớp dấu chưa claim) trước khi gửi và đóng dấu (`notifiedAt`) sau khi gửi. Webhook retry, sweep, admin chạy lại hay hai caller đồng thời vì vậy chỉ gửi một lần; gửi lỗi thì nhả claim để lần retry sau thử lại,
 *    còn claim mà bên gửi đã chết (chưa đóng dấu) hết hạn sau 5 phút.
 */

/** Thời gian dài nhất caller (webhook của cổng) chờ thông báo trước khi đi tiếp. Việc gửi vẫn tiếp tục chạy. */
const CALLER_WAIT_MS = 2500;
const SEND_TIMEOUT_MS = 3000;

const INTERNAL_SERVICE_SECRET =
  process.env.INTERNAL_SERVICE_SECRET || 'dev_internal_service_secret_change_in_production';

export const PAYMENT_AUTO_REFUNDED = 'PAYMENT_AUTO_REFUNDED';

const WHAT_WAS_BOUGHT: Record<string, string> = {
  PERSONALIZED_SERVICE_PURCHASE: 'đơn dịch vụ cá nhân hóa',
  TRAINING_PACKAGE_PURCHASE: 'gói tập',
  GYM_MEMBERSHIP: 'gói hội viên',
  PT_CONTRACT: 'hợp đồng PT',
  AI_SUBSCRIPTION: 'gói AI Gymini',
};

export function formatVnd(amount: string): string {
  const n = Number(amount);
  return `${new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 0 }).format(Number.isFinite(n) ? n : 0)}đ`;
}

/** Nội dung thông báo: số tiền đã hoàn chính xác, hoàn cho cái gì và, khi hoàn một phần, phần còn mở. */
export function autoRefundNoticeText(params: { relatedEntityType: string | null; refunded: string; unpaid?: string | null }): string {
  const what = (params.relatedEntityType && WHAT_WAS_BOUGHT[params.relatedEntityType]) || 'đơn hàng';
  const base = `Thanh toán của bạn đến sau khi ${what} đã bị hủy nên hệ thống đã hoàn ${formatVnd(params.refunded)} vào ví của bạn.`;
  const unpaid = Number(params.unpaid ?? 0);
  return unpaid > 0 ? `${base} Phần còn lại ${formatVnd(params.unpaid!)} đang được bộ phận hỗ trợ xử lý.` : base;
}

type Outcome = 'SENT' | 'ALREADY_SENT' | 'NOTHING_TO_SEND' | 'FAILED';

const inFlight = new Set<Promise<unknown>>();

/** Hook cho test: resolve khi mọi thông báo đã bắt đầu đến giờ đã xong (gửi được hoặc lỗi). */
export async function drainRefundNotifications(): Promise<void> {
  while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
}

async function claim(transactionId: string): Promise<boolean> {
  const claimed = await prisma.$executeRaw`
    UPDATE payment_transactions
       SET metadata = jsonb_set(metadata, '{unactivatedRefund,notificationClaimedAt}', to_jsonb(now()::text), true)
     WHERE id = ${transactionId}
       AND metadata->'unactivatedRefund' IS NOT NULL
       AND metadata->'unactivatedRefund'->>'notifiedAt' IS NULL
       AND (
         metadata->'unactivatedRefund'->>'notificationClaimedAt' IS NULL
         OR (metadata->'unactivatedRefund'->>'notificationClaimedAt')::timestamptz < now() - interval '5 minutes'
       )`;
  return claimed === 1;
}

async function stampSent(transactionId: string): Promise<void> {
  await prisma.$executeRaw`
    UPDATE payment_transactions
       SET metadata = jsonb_set(metadata, '{unactivatedRefund,notifiedAt}', to_jsonb(now()::text), true)
     WHERE id = ${transactionId} AND metadata->'unactivatedRefund' IS NOT NULL`;
}

async function releaseClaim(transactionId: string): Promise<void> {
  await prisma.$executeRaw`
    UPDATE payment_transactions
       SET metadata = metadata #- '{unactivatedRefund,notificationClaimedAt}'
     WHERE id = ${transactionId}
       AND metadata->'unactivatedRefund' IS NOT NULL
       AND metadata->'unactivatedRefund'->>'notifiedAt' IS NULL`;
}

async function sendOnce(transactionId: string): Promise<Outcome> {
  const txn = await prisma.paymentTransaction.findUnique({ where: { id: transactionId } });
  const meta = (txn?.metadata ?? null) as Record<string, any> | null;
  const refund = meta?.unactivatedRefund as Record<string, any> | undefined;
  if (!txn || !refund) return 'NOTHING_TO_SEND';
  if (refund.notifiedAt) return 'ALREADY_SENT';

  const refunded = String(refund.amount ?? '0');
  const clientUserId: string | undefined = meta?.parties?.clientUserId;
  // Không có gì được ghi có (tiền riêng của giao dịch không tài trợ nổi) hoặc không có ai để báo: không thông báo.
  if (!clientUserId || !(Number(refunded) > 0)) return 'NOTHING_TO_SEND';

  if (!(await claim(transactionId))) return 'ALREADY_SENT';
  try {
    await postServiceJson({
      service: 'user',
      path: '/internal/notifications',
      headers: { 'x-service-secret': INTERNAL_SERVICE_SECRET },
      timeoutMs: SEND_TIMEOUT_MS,
      body: {
        userId: clientUserId,
        text: autoRefundNoticeText({ relatedEntityType: txn.relatedEntityType, refunded, unpaid: refund.unpaid }),
        eventType: PAYMENT_AUTO_REFUNDED,
        entityType: 'PAYMENT',
        entityId: txn.id,
        link: '/client/wallet',
      },
    });
  } catch (e) {
    await releaseClaim(transactionId).catch(() => undefined);
    logger.warn(
      { err: (e as Error).message, transactionId, eventType: PAYMENT_AUTO_REFUNDED },
      '[Refund] the client was refunded but the notification could not be sent (best-effort, will retry on the next pass)',
    );
    return 'FAILED';
  }
  await stampSent(transactionId).catch((e) =>
    logger.warn({ err: (e as Error).message, transactionId }, '[Refund] notification sent but could not be stamped'),
  );
  return 'SENT';
}

/**
 * Gửi thông báo "đã hoàn tiền" cho client của một giao dịch được hoàn tự động, đúng một lần. Không bao giờ ném lỗi. Chờ tối đa CALLER_WAIT_MS để user-service chậm không làm đứng webhook của cổng; việc gửi vẫn tiếp tục.
 */
export async function notifyClientOfAutoRefund(transactionId: string): Promise<void> {
  const work = sendOnce(transactionId).catch((e) => {
    logger.warn({ err: (e as Error).message, transactionId }, '[Refund] auto-refund notification failed');
    return 'FAILED' as Outcome;
  });
  inFlight.add(work);
  void work.finally(() => inFlight.delete(work));
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([work, new Promise<void>((resolve) => { timer = setTimeout(resolve, CALLER_WAIT_MS); })]);
  if (timer) clearTimeout(timer);
}
