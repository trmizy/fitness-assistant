import { Prisma } from '../generated/prisma';
import { prisma } from './prisma';

export const referralRepository = {
  async create(data: { membershipContractId: string; gymId: string; referrerPtUserId: string; rate: number; amount: Prisma.Decimal }) {
    return prisma.gymMembershipReferral.create({ data });
  },

  /** Accumulates `clawedBack`; called after payment-service confirms a reclaim actually moved. */
  async recordClawback(membershipContractId: string, recoveredAmount: string) {
    return prisma.gymMembershipReferral.update({
      where: { membershipContractId },
      data: { clawedBack: { increment: recoveredAmount } },
    });
  },

  async markReleased(membershipContractId: string) {
    return prisma.gymMembershipReferral.update({
      where: { membershipContractId },
      data: { status: 'RELEASED', releasedAt: new Date() },
    });
  },

  /**
   * P0 cluster E4 — settleReferral lỗi sau khi chính membership đã kích hoạt. Khác PENDING (chưa từng thử) để
   * referral-settlement-sweep.service.ts tìm đúng các dòng cần thử lại, không phải mọi dòng còn chưa chốt.
   */
  async markFailed(membershipContractId: string) {
    return prisma.gymMembershipReferral.update({
      where: { membershipContractId },
      data: { status: 'FAILED' },
    });
  },

  /** The set referral-settlement-sweep.service.ts retries every tick. */
  async listFailed() {
    return prisma.gymMembershipReferral.findMany({
      where: { status: 'FAILED' },
      include: { membershipContract: { select: { id: true, paymentTxnId: true, status: true, dataOrigin: true } } },
    });
  },

  /**
   * P0 cluster E2 — membership chưa từng kích hoạt, nên settleReferral chưa chạy và không hoa hồng nào chuyển cho PT
   * giới thiệu. Vô hiệu dòng PENDING để nó không nằm đó như chưa giải quyết mãi (dù sao cũng không gì sẽ động tới nó —
   * không có sweep nào chốt bù một referral PENDING; đây là dọn sổ sách, không phải chuyển tiền).
   */
  async markVoided(membershipContractId: string) {
    return prisma.gymMembershipReferral.update({
      where: { membershipContractId },
      data: { status: 'VOIDED' },
    });
  },
};
