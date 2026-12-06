/**
 * Một dòng lịch sử ví LÀ cái gì, dưới dạng mã máy ổn định để các app đổi thành lời thường.
 *
 * Sổ cái chỉ lưu một `description` tiếng Anh tự do ("PERSONALIZED_SERVICE_PURCHASE <uuid> — refund (contract could not be activated)"); các dòng không mang loại có cấu trúc. Thay vì bắt mọi client tự parse lại văn bản đó
 * (và lộ id cùng tên enum khi parse lỗi), response lịch sử ví thêm `category` được suy ra, bổ sung. Đó là dữ liệu trình bày CHỈ ĐỌC: không gì trong sổ cái, khoá idempotency hay luật rút tiền đọc nó, và các mô tả mà
 * các luật đó khớp theo ("refund", "compensation") không bị đụng.
 *
 * Thứ không nhận ra được là OTHER_CREDIT / OTHER_DEBIT để dòng lạ vẫn được gắn nhãn theo chiều tiền, không bao giờ theo văn bản thô của nó.
 */

export type WalletEntryCategory =
  // tiền client nhận lại
  | 'REFUND_UNACTIVATED_PERSONALIZED_SERVICE'
  | 'REFUND_UNACTIVATED_MEMBERSHIP'
  | 'REFUND_UNACTIVATED_PT_CONTRACT'
  | 'REFUND_UNACTIVATED_OTHER'
  | 'REFUND_PT_CONTRACT'
  | 'REFUND_PT_SESSION_NOT_DELIVERED'
  | 'REFUND_MEMBERSHIP'
  | 'REFUND_MEMBERSHIP_APPEAL_SUPPLEMENT'
  | 'APPEAL_SUPPLEMENT_GYM_SHARE'
  | 'REFUND_PERSONALIZED_SERVICE'
  | 'REFUND_OTHER'
  | 'COMPENSATION_PT_NO_SHOW'
  | 'COMPENSATION_PT_LATE_ARRIVAL'
  | 'COMPENSATION_PT_FAULT'
  | 'TOPUP'
  // rút tiền
  | 'WITHDRAWAL_LOCKED'
  | 'WITHDRAWAL_RESTORED'
  | 'WITHDRAWAL_PAID'
  // thu nhập đối tác (PT)
  | 'EARNING_HELD'
  | 'EARNING_RELEASED'
  | 'EARNING_MOVED_TO_AVAILABLE'
  | 'PT_CHARGE_NO_SHOW'
  | 'PT_CHARGE_LATE_ARRIVAL'
  | 'HOLDBACK_KEPT'
  | 'HOLDBACK_RELEASED'
  | 'HOLDBACK_USED_FOR_COMPENSATION'
  | 'CLAWBACK'
  | 'REFERRAL_COMMISSION'
  | 'REFERRAL_CLAWBACK'
  | 'DEBT_WITHHELD'
  | 'GYM_DEBT_RECOVERED'
  | 'PENDING_REVERSED'
  | 'OTHER_CREDIT'
  | 'OTHER_DEBIT';

export interface ClassifiableEntry {
  description: string | null;
  entryType: 'DEBIT' | 'CREDIT';
}

/** Purpose của giao dịch sở hữu, chỉ dùng khi nhãn trong mô tả không nêu tên sản phẩm. */
export interface ClassifiableTransaction {
  purpose?: string | null;
  relatedEntityType?: string | null;
}

type Product = 'PERSONALIZED_SERVICE' | 'MEMBERSHIP' | 'PT_CONTRACT' | null;

function productOf(description: string, txn: ClassifiableTransaction | null | undefined): Product {
  const label = description.split(' — ')[0];
  if (/^PERSONALIZED_SERVICE_PURCHASE\b/.test(label)) return 'PERSONALIZED_SERVICE';
  if (/^(GYM_MEMBERSHIP|Membership)\b/.test(label)) return 'MEMBERSHIP';
  if (/^(PT_CONTRACT|Contract)\b/.test(label)) return 'PT_CONTRACT';
  const t = txn?.relatedEntityType ?? txn?.purpose ?? null;
  if (t === 'PERSONALIZED_SERVICE_PURCHASE') return 'PERSONALIZED_SERVICE';
  if (t === 'GYM_MEMBERSHIP') return 'MEMBERSHIP';
  if (t === 'PT_CONTRACT') return 'PT_CONTRACT';
  return null;
}

export function classifyWalletEntry(
  entry: ClassifiableEntry,
  txn?: ClassifiableTransaction | null,
): WalletEntryCategory {
  const d = entry.description ?? '';
  const credit = entry.entryType === 'CREDIT';

  if (d === 'Wallet top-up') return 'TOPUP';

  // Rút tiền: "Withdrawal <id> approved — locked for payout" / "rejected — restored from lock" / "paid — ref X" (chân "đã chi" phía nền tảng không nằm trên ví client/PT).
  if (/^Withdrawal \S+ approved — locked for payout/.test(d)) return 'WITHDRAWAL_LOCKED';
  if (/^Withdrawal \S+ rejected — restored from lock/.test(d)) return 'WITHDRAWAL_RESTORED';
  if (/^Withdrawal \S+ paid\b/.test(d)) return 'WITHDRAWAL_PAID';

  // Nợ GYM_DEBT đang mở của gym được tự động trả từ thu nhập mới (cả hai chân đều mang mảnh này; gym-debt-recovery.ts).
  if (d.includes('— gym debt recovered from income')) return 'GYM_DEBT_RECOVERED';

  // Khoản hoàn bổ sung của kháng cáo khiếu nại gym đã thắng (membership-appeal-supplement.service.ts): khoản ghi có của hội viên và khoản ghi nợ phần của gym
  if (d.includes(' appeal supplement')) {
    if (credit && /appeal supplement - refund$/.test(d)) return 'REFUND_MEMBERSHIP_APPEAL_SUPPLEMENT';
    if (!credit && /appeal supplement - gym share$/.test(d)) return 'APPEAL_SUPPLEMENT_GYM_SHARE';
  }

  const product = productOf(d, txn);

  // --- tiền client nhận ---
  if (credit) {
    if (d.includes('— refund (contract could not be activated)')) {
      if (product === 'PERSONALIZED_SERVICE') return 'REFUND_UNACTIVATED_PERSONALIZED_SERVICE';
      if (product === 'MEMBERSHIP') return 'REFUND_UNACTIVATED_MEMBERSHIP';
      if (product === 'PT_CONTRACT') return 'REFUND_UNACTIVATED_PT_CONTRACT';
      return 'REFUND_UNACTIVATED_OTHER';
    }
    if (d.includes('— refund (unresolved session not delivered)')) return 'REFUND_PT_SESSION_NOT_DELIVERED';
    if (d.includes('— compensation for a missed session')) return 'COMPENSATION_PT_NO_SHOW';
    if (d.includes("— compensation for the PT's late arrival")) return 'COMPENSATION_PT_LATE_ARRIVAL';
    if (/— compensation for .*\(from the PT's held-back earnings\)$/.test(d)) return 'COMPENSATION_PT_FAULT';
    // Chấm dứt hợp đồng ("— refund (CLIENT_CANCELLED)") và "— refund" thường của membership / đơn.
    if (/— refund( \(|$)/.test(d)) {
      if (product === 'PT_CONTRACT') return 'REFUND_PT_CONTRACT';
      if (product === 'MEMBERSHIP') return 'REFUND_MEMBERSHIP';
      if (product === 'PERSONALIZED_SERVICE') return 'REFUND_PERSONALIZED_SERVICE';
      return 'REFUND_OTHER';
    }
  }

  // --- thu nhập đối tác và các chuyển động của nó ---
  if (d.includes('— PT no-show charge')) return 'PT_CHARGE_NO_SHOW';
  if (d.includes('— PT late-arrival charge')) return 'PT_CHARGE_LATE_ARRIVAL';
  if (d.includes('— referral commission')) return 'REFERRAL_COMMISSION';
  if (d.includes('— referral clawback')) return 'REFERRAL_CLAWBACK';
  if (d.includes('— withheld against outstanding debt')) return 'DEBT_WITHHELD';
  if (d.includes('— pending reversed (payment refunded)')) return 'PENDING_REVERSED';
  if (d.includes('— over-released, clawed back') || d.includes('— refund clawed back from available')) return 'CLAWBACK';
  if (/— (PT share|gym share|platform share)$/.test(d)) return 'EARNING_HELD';
  if (/— (session earned|order accepted|released|unresolved session delivered \(release to available\))$/.test(d)) {
    return 'EARNING_RELEASED';
  }
  if (/— (release to available|final settlement|pending released on termination|pending drained)$/.test(d)) {
    return credit ? 'EARNING_RELEASED' : 'EARNING_MOVED_TO_AVAILABLE';
  }
  if (d.includes('PT holdback used for compensation')) return 'HOLDBACK_USED_FOR_COMPENSATION';
  if (d.includes('PT holdback retained')) return 'HOLDBACK_KEPT';
  if (d.includes('PT holdback released') || d.includes('PT holdback settled')) return 'HOLDBACK_RELEASED';

  return credit ? 'OTHER_CREDIT' : 'OTHER_DEBIT';
}
