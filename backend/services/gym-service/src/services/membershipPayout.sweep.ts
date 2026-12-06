import { logger } from '@gym-coach/shared';
import { membershipRepository } from '../repositories/membership.repository';
import { paymentClient } from '../clients/payment.client';
import { prisma } from '../repositories/prisma';
import { membershipHolds } from './complaint-case/refund-guard';
import { isSynthetic, originOf } from './synthetic-guard';

/**
 * Money-flow plan §2.3①: phần của gym/nền tảng/PT giới thiệu trong một membership nằm ở bucket pending suốt đời
 * membership (đánh đổi có chủ ý của A1 — xem docs/money-flow.md). Thiếu sweep này, tiền đó không bao giờ chuyển sang
 * AVAILABLE: không gì khác trong hệ thống tự làm membership ACTIVE hết hạn hay tự giải phóng khoản chi trả của nó. Cùng
 * dạng chặn chạy chồng với job session-autoconfirm của user-service.
 */
const INTERVAL_MS = Number(process.env.MEMBERSHIP_PAYOUT_SWEEP_INTERVAL_MS ?? 10 * 60 * 1000);
const BATCH_SIZE = 100;
// P0 cluster E3 — cùng khoảng thời gian mà NON_TOPUP_STALE_MINUTES của payment-service dùng cho "chờ cổng xác nhận bao
// lâu thì coi lần mua là bị bỏ". Đủ rộng cho một lần thanh toán QR thật (mở app ngân hàng, quét, xác nhận) — chỉnh được
// bằng env mà không đổi code nếu thực tế thấy quá chặt hay quá lỏng.
const PENDING_PAYMENT_STALE_MINUTES = Number(process.env.GYM_MEMBERSHIP_PENDING_PAYMENT_STALE_MINUTES ?? 10);

let running = false;

/** B1: các membership mà một Gym Case đang giữ lúc này (lọc sơ bộ rẻ tiền; quyết định được làm lại dưới khóa dòng trước mỗi lần giải phóng). */
async function heldMembershipIds(): Promise<Set<string>> {
  const rows = await prisma.gymMembershipContract.findMany({ where: { status: 'EXPIRED', payoutReleasedAt: null, paymentTxnId: { not: null } }, select: { id: true }, take: 5000 });
  return new Set((await membershipHolds(prisma, rows.map((r) => r.id))).keys());
}

export function startMembershipPayoutSweep(): void {
  logger.info(`Membership payout sweep started (interval: ${Math.round(INTERVAL_MS / 60000)} min)`);
  setInterval(() => {
    void runSweep();
  }, INTERVAL_MS);
}

export async function runSweep(): Promise<{ cancelledStale: number; expired: number; released: number; failed: number; held?: number }> {
  if (running) {
    logger.info('[MembershipPayoutSweep] Previous run still in progress — skipping tick');
    return { cancelledStale: 0, expired: 0, released: 0, failed: 0 };
  }
  running = true;

  let cancelledStale = 0;
  let expired = 0;
  let released = 0;
  let held = 0;
  let failed = 0;
  try {
    // Bước 0 (P0 cluster E3): đơn PENDING_PAYMENT chưa ai trả và cũng chưa ai hủy từng nằm đó mãi — không gì làm nó hết
    // hạn. Đi qua đúng cancelIfPending mà nút "hủy đơn đang chờ" của chính client dùng, nên chỉ có một cài đặt cho việc
    // hủy một đơn chưa thanh toán.
    const cutoff = new Date(Date.now() - PENDING_PAYMENT_STALE_MINUTES * 60 * 1000);
    const stale = await membershipRepository.findStalePendingPayments(cutoff, BATCH_SIZE);
    for (const m of stale) {
      try {
        await membershipRepository.cancelIfPending(m.id);
        cancelledStale++;
      } catch (err) {
        // Cô lập theo từng dòng — một dòng lỗi không được chặn phần còn lại của lô, và nhịp sau sẽ thử lại nó (vẫn
        // PENDING_PAYMENT tới khi thành công).
        logger.error({
          error: '[MembershipPayoutSweep] cancelling one stale pending-payment order failed',
          membershipId: m.id,
          message: (err as Error).message,
        });
      }
    }
    if (cancelledStale > 0) {
      logger.info(`[MembershipPayoutSweep] Cancelled ${cancelledStale} stale PENDING_PAYMENT order(s) (never paid, past ${PENDING_PAYMENT_STALE_MINUTES}min)`);
    }

    // Bước 1: bắt các membership chưa ai đọc từ khi hết hạn (xem comment của repository).
    expired = await membershipRepository.expirePastEndDateBatch(BATCH_SIZE);
    if (expired > 0) {
      logger.info(`[MembershipPayoutSweep] Lazily expired ${expired} membership(s) past their endDate`);
    }

    // Bước 2: giải phóng khoản chi trả cho mọi membership EXPIRED còn khoản pending. B1: membership có Gym Case chưa
    // xong (hoặc một khoản hoàn đã duyệt chưa thực thi) giữ lại tiền chưa chốt CỦA CHÍNH NÓ; mọi membership khác giải
    // phóng như trước.
    const heldNow = await heldMembershipIds();
    held += heldNow.size;
    const due = await membershipRepository.findExpiredNotReleased(BATCH_SIZE, [...heldNow]);
    for (const m of due) {
      if (isSynthetic(m)) continue;
      try {
        // Quyết định "giữ hay giải phóng" dưới khóa dòng membership: mở case / kháng nghị cũng lấy cùng khóa, nên không
        // gì lọt được vào giữa phép kiểm này và lần giải phóng.
        const skipped = await prisma.$transaction(
          async (tx) => {
            await tx.$queryRaw`SELECT id FROM gym_membership_contracts WHERE id = ${m.id} FOR UPDATE`;
            const holds = await membershipHolds(tx as any, [m.id]);
            if (holds.has(m.id)) return holds.get(m.id)!;
            await paymentClient.releaseMembershipPending({
          transactionId: m.paymentTxnId!,
          gymId: m.gymId,
          clientId: m.clientId,
          ptUserId: m.referral?.referrerPtUserId ?? null,
          membershipStatus: 'EXPIRED',
          label: `Membership ${m.id} natural expiry`,
          // Cùng khóa MEMBERSHIP_RELEASE:<id> với đường admin hoàn tiền và tự hủy (plan 1.1) — điều này cũng làm một
          // nhịp sweep retry an toàn: markPayoutReleased chỉ đóng dấu SAU khi lời gọi này trả về, nên crash giữa hai
          // bước từng có nguy cơ giải phóng lần hai ở nhịp sau trước khi có khóa này.
          idempotencyKey: `MEMBERSHIP_RELEASE:${m.id}`,
          entityOrigin: originOf(m),
            });
            await tx.gymMembershipContract.update({ where: { id: m.id }, data: { payoutReleasedAt: new Date() } });
            return null;
          },
          { timeout: 30_000, maxWait: 10_000 },
        );
        if (skipped) {
          held++;
          continue;
        }
        released++;
      } catch (err) {
        failed++;
        // Cô lập theo từng dòng — một membership lỗi không được chặn phần còn lại của lô, và nhịp sau sẽ thử lại
        // (payoutReleasedAt chỉ được đóng dấu khi thành công).
        logger.error({
          error: '[MembershipPayoutSweep] release failed for one membership',
          membershipId: m.id,
          message: (err as Error).message,
        });
      }
    }
  } catch (err) {
    logger.error({ error: '[MembershipPayoutSweep] sweep failed', message: (err as Error).message });
  } finally {
    running = false;
  }
  if (held > 0) logger.info(`[MembershipPayoutSweep] Held ${held} membership(s) with an unfinished Gym Case (their money stays pending)`);
  return { cancelledStale, expired, released, failed, held };
}
