import { prisma } from '../repositories/prisma';
import { resolvePartnerId } from './gym-listing.helpers';

/**
 * Gym Owner handoff mục 1 (quyết định của chủ dự án 22/11/2026): một lần rút tiền của GYM LUÔN trả vào tài khoản nhận
 * tiền ĐÃ ĐĂNG KÝ của partner.
 *
 * Nơi nhận được đọc ở đây từ `GymPartner.payoutBank*` (tài khoản chủ gym khai ở onboarding / hồ sơ partner, mỗi thay
 * đổi đã ghi một dòng PartnerAuditLog và gửi email cho chủ), không bao giờ từ body request. Văn bản dựng ở đây là thứ
 * payment-service lưu làm `payoutInfo` (kèm `payoutSource = REGISTERED_ACCOUNT`) và là thứ admin đọc trước khi chuyển
 * tiền.
 */

export const PAYOUT_SOURCE_REGISTERED = 'REGISTERED_ACCOUNT' as const;

export interface RegisteredPayoutAccount {
  bankName: string;
  accountNumber: string;
  accountHolder: string;
}

type PartnerPayoutRow = {
  payoutBankName: string | null;
  payoutBankAccountNumber: string | null;
  payoutBankAccountHolder: string | null;
} | null;

/** Các trường nhận tiền của một dòng partner thành MỘT tài khoản ĐẦY ĐỦ, hoặc null khi thiếu / trống bất kỳ trường nào trong ba trường. Hàm thuần. */
export function registeredPayoutFrom(partner: PartnerPayoutRow): RegisteredPayoutAccount | null {
  if (!partner) return null;
  const bankName = partner.payoutBankName?.trim();
  const accountNumber = partner.payoutBankAccountNumber?.trim();
  const accountHolder = partner.payoutBankAccountHolder?.trim();
  if (!bankName || !accountNumber || !accountHolder) return null;
  return { bankName, accountNumber, accountHolder };
}

/** Văn bản admin thấy ở "Nhận tiền vào" — cùng dạng mà giao diện chủ gym dùng cho tài khoản đã lưu ("Ngân hàng — số tài khoản — chủ tài khoản"). */
export function formatRegisteredPayout(account: RegisteredPayoutAccount): string {
  return `${account.bankName} — ${account.accountNumber} — ${account.accountHolder}`;
}

export class PayoutAccountRequiredError extends Error {
  readonly status = 409;
  readonly code = 'PAYOUT_ACCOUNT_REQUIRED';
  constructor() {
    super('Chưa có tài khoản nhận tiền đã đăng ký. Hãy khai báo tài khoản nhận tiền trong Hồ sơ đối tác rồi gửi lại yêu cầu rút.');
  }
}

export interface PayoutDb {
  gymPartnerAccount: { findUnique(args: any): Promise<{ partnerId: string } | null> };
  gymPartner: {
    findFirst(args: any): Promise<{ id: string } | null>;
    findUnique(args: any): Promise<PartnerPayoutRow>;
  };
}

/**
 * Tài khoản nhận tiền đã đăng ký của partner sở hữu chi nhánh này, dưới dạng văn bản để lưu. Ném
 * PayoutAccountRequiredError (409 PAYOUT_ACCOUNT_REQUIRED) khi chi nhánh không có hồ sơ partner hoặc partner chưa khai
 * tài khoản đầy đủ.
 */
export async function resolveRegisteredPayoutInfo(
  gym: { ownerId: string; brandId?: string | null },
  db: PayoutDb = prisma as unknown as PayoutDb,
): Promise<{ payoutInfo: string; account: RegisteredPayoutAccount }> {
  const partnerId = await resolvePartnerId(db as any, gym);
  if (!partnerId) throw new PayoutAccountRequiredError();
  const partner = await db.gymPartner.findUnique({
    where: { id: partnerId },
    select: { payoutBankName: true, payoutBankAccountNumber: true, payoutBankAccountHolder: true },
  });
  const account = registeredPayoutFrom(partner);
  if (!account) throw new PayoutAccountRequiredError();
  return { payoutInfo: formatRegisteredPayout(account), account };
}
