import { Prisma, WalletOwnerType } from '../generated/prisma';
import { withdrawalRepository } from '../repositories/withdrawal.repository';
import { prisma } from '../repositories/prisma';
import { gymDebtUnpaid } from './gym-debt-recovery';

/**
 * MỘT công thức duy nhất cho "ví này có thể rút bao nhiêu ngay bây giờ".
 *
 * Cả `withdrawalService.requestWithdrawal` (bước kiểm tra từ chối bằng EXCEEDS_WITHDRAWABLE_BALANCE) và DTO ví GYM (`GET /internal/wallets/GYM/:id` -> `withdrawable`, `reservedPending`, hiện là "Có thể rút") đều gọi
 * `computeWithdrawable`, nên con số trên màn hình theo cấu trúc chính là con số mà yêu cầu được kiểm tra.
 *
 *   không phải CLIENT : available - SUM(yêu cầu PENDING)
 *                (yêu cầu APPROVED đã rời `available` sang LOCKED trong approve(), nên KHÔNG trừ lần nữa)
 *   CLIENT     : khoản ghi có nguồn hoàn tiền - đã chi - đang mở (PENDING + APPROVED)      (dựa trên sổ cái, xem lịch sử requestWithdrawal)
 *   luôn luôn  : không bao giờ vượt available - SUM(PENDING)
 *   GYM        : và không bao giờ vượt available - SUM(PENDING) - nợ nền tảng đang mở (GYM_DEBT; thu nhập mới tự trả nó)
 *   kết quả    : chặn dưới ở 0 (gym nợ sâu rút được 0, không phải số âm)
 */
export interface WithdrawableInputs {
  ownerType: WalletOwnerType;
  /** wallet.availableBalance */
  available: Prisma.Decimal;
  /** SUM các yêu cầu rút PENDING trên ví này */
  pendingReserved: Prisma.Decimal;
  /** Chỉ CLIENT: refundSourcedCredits - paidOut - open. Bỏ qua với các loại chủ ví khác. */
  clientRefundNet?: Prisma.Decimal | null;
  /** Chỉ GYM: nợ nền tảng chưa trả. Bỏ qua với các loại chủ ví khác. */
  gymDebt?: Prisma.Decimal | null;
}

export interface WithdrawableBreakdown {
  withdrawable: Prisma.Decimal;
  reservedPending: Prisma.Decimal;
  gymDebt: Prisma.Decimal;
}

const ZERO = new Prisma.Decimal(0);

/** Phép tính thuần của công thức trên: không I/O, có unit test riêng. */
export function withdrawableFromParts(input: WithdrawableInputs): WithdrawableBreakdown {
  const ceiling = input.available.minus(input.pendingReserved);
  let withdrawable = input.ownerType === 'CLIENT' ? (input.clientRefundNet ?? ZERO) : ceiling;
  withdrawable = Prisma.Decimal.min(withdrawable, ceiling);

  let gymDebt = ZERO;
  if (input.ownerType === 'GYM') {
    gymDebt = input.gymDebt ?? ZERO;
    if (gymDebt.greaterThan(0)) withdrawable = Prisma.Decimal.min(withdrawable, ceiling.minus(gymDebt));
  }
  return { withdrawable: Prisma.Decimal.max(withdrawable, ZERO), reservedPending: input.pendingReserved, gymDebt };
}

/** Đọc từ database những gì công thức cần cho ví này rồi áp dụng. */
export async function computeWithdrawable(
  ownerType: WalletOwnerType,
  ownerId: string,
  wallet: { id: string; availableBalance: Prisma.Decimal },
): Promise<WithdrawableBreakdown> {
  // sumPendingAmount (chỉ PENDING) là phần còn nằm trong availableBalance và chưa được giữ ở đâu.
  const pendingReserved = await withdrawalRepository.sumPendingAmount(wallet.id);

  let clientRefundNet: Prisma.Decimal | null = null;
  if (ownerType === 'CLIENT') {
    // Ví client chỉ được rút tiền có nguồn hoàn tiền/bồi thường.
    const refundSourced = await withdrawalRepository.sumRefundSourcedCredits(wallet.id);
    const alreadyPaidOut = await withdrawalRepository.sumPaidAmount(wallet.id);
    const alreadyOpen = await withdrawalRepository.sumOpenAmount(wallet.id);
    clientRefundNet = refundSourced.minus(alreadyPaidOut).minus(alreadyOpen);
  }

  // Gym không được rút số tiền cần để trang trải khoản nợ nền tảng (GYM_DEBT đang mở). Quy tắc RÒNG, không phải chặn toàn bộ.
  const gymDebt = ownerType === 'GYM' ? await gymDebtUnpaid(prisma, ownerId) : null;

  return withdrawableFromParts({ ownerType, available: wallet.availableBalance, pendingReserved, clientRefundNet, gymDebt });
}
