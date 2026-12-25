/**
 * Luật riêng của từng loại mua mà checkout chung (POST /internal/payments/checkout) phải tự kiểm, không tin service gọi.
 *
 * TRAINING_PACKAGE_PURCHASE (gói tập ở chợ kế hoạch, ai-service): tiền chỉ chia giữa PT và nền tảng (không có gym), người mua không phải
 * chính PT bán, và loại thực thể phải khớp loại mua để activateOrRefund định tuyến về đúng service. Sàn hoa hồng nền tảng và tổng tỷ lệ = 1
 * đã do assertRatesValid (contract-money.ts) kiểm ở bước dựng bảng tỷ lệ; ở đây chỉ thêm các luật theo loại.
 *
 * Trả `null` khi hợp lệ, hoặc `{ code, message }` để route trả 400.
 */
export interface CheckoutGuardInput {
  purpose: string;
  relatedEntityType: string;
  rates: { gymRate: { greaterThan(n: number): boolean } };
  // ptUserId là tuỳ chọn chỉ vì khoản bán của riêng nền tảng (AI_SUBSCRIPTION) không có PT; checkoutSchema vẫn bắt buộc nó với mọi loại khác.
  parties: { ptUserId?: string; clientUserId: string; gymId?: string | null };
}

export function checkoutPurposeViolation(d: CheckoutGuardInput): { code: string; message: string } | null {
  if (d.purpose !== 'TRAINING_PACKAGE_PURCHASE') return null;
  if (d.relatedEntityType !== 'TRAINING_PACKAGE_PURCHASE') {
    return { code: 'INVALID_CHECKOUT', message: 'relatedEntityType must equal purpose for TRAINING_PACKAGE_PURCHASE' };
  }
  if (d.rates.gymRate.greaterThan(0) || d.parties.gymId) {
    return { code: 'INVALID_RATE_TABLE', message: 'A training package purchase has no gym share' };
  }
  if (d.parties.ptUserId === d.parties.clientUserId) {
    return { code: 'INVALID_CHECKOUT', message: 'A seller cannot buy their own package' };
  }
  return null;
}
