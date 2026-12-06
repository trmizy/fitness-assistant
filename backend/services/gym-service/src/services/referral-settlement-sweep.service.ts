import { logger } from '@gym-coach/shared';
import { referralRepository } from '../repositories/referral.repository';
import { paymentClient } from '../clients/payment.client';
import { isSynthetic, originOf } from './synthetic-guard';

/**
 * P0 cluster E4 — bước chốt giới thiệu của activateViaTransaction từng nuốt lỗi payment-service mà không có gì thử lại,
 * khiến hoa hồng của PT giới thiệu kẹt mãi ở bucket pending của gym mà không có dấu vết nào của vấn đề. Nay nó đánh dấu
 * dòng FAILED (membership.service.ts); sweep này mới là thứ thực sự thử lại. Phản chiếu
 * session-settlement-sweep.service.ts (user-service): thăm dò theo chu kỳ, chặn chạy chồng, mỗi dòng lỗi được cô lập để
 * không chặn phần còn lại của lô.
 */
const INTERVAL_MS = Number(process.env.REFERRAL_SETTLEMENT_SWEEP_INTERVAL_MS ?? 10 * 60 * 1000);

let running = false;

export function startReferralSettlementSweepJob(): void {
  logger.info(`Referral settlement sweep started (interval: ${Math.round(INTERVAL_MS / 60000)} min)`);
  setInterval(() => {
    void runReferralSettlementSweep();
  }, INTERVAL_MS);
}

export async function runReferralSettlementSweep(): Promise<{ scanned: number; settled: number }> {
  if (running) {
    logger.info('[ReferralSettlementSweep] Previous run still in progress — skipping tick');
    return { scanned: 0, settled: 0 };
  }
  running = true;

  let scanned = 0;
  let settled = 0;
  try {
    const failed = await referralRepository.listFailed();
    scanned = failed.length;
    if (scanned === 0) return { scanned, settled };

    logger.info(`[ReferralSettlementSweep] ${scanned} failed referral settlement(s) to retry`);
    for (const referral of failed) {
      if (isSynthetic(referral.membershipContract)) continue;
      try {
        // Membership phải thực sự đã kích hoạt (paymentTxnId được đặt) thì mới có gì để chốt — phép kiểm phòng thủ,
        // không dự kiến lỗi trong thực tế vì markFailed chỉ được gọi sau khi kích hoạt thành công.
        if (!referral.membershipContract.paymentTxnId) {
          logger.warn(`[ReferralSettlementSweep] referral ${referral.id} has no paymentTxnId — skipping`);
          continue;
        }
        await paymentClient.settleReferral({
          transactionId: referral.membershipContract.paymentTxnId,
          gymId: referral.gymId,
          ptUserId: referral.referrerPtUserId,
          amount: referral.amount.toString(),
          label: `Membership ${referral.membershipContractId} referral (retry)`,
          idempotencyKey: `MEMBERSHIP_REFERRAL:${referral.membershipContractId}`,
          entityOrigin: originOf(referral.membershipContract),
        });
        await referralRepository.markReleased(referral.membershipContractId);
        settled++;
      } catch (err) {
        logger.error({
          error: '[ReferralSettlementSweep] retry failed for one referral — stays FAILED for the next tick',
          referralId: referral.id,
          membershipId: referral.membershipContractId,
          message: (err as Error).message,
        });
      }
    }

    logger.info(`[ReferralSettlementSweep] Settled ${settled}/${scanned} referral(s)`);
    return { scanned, settled };
  } catch (err) {
    logger.error({ error: '[ReferralSettlementSweep] sweep failed', message: (err as Error).message });
    return { scanned, settled };
  } finally {
    running = false;
  }
}
