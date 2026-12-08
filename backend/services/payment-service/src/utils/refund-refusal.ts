/** Body từ chối cho giao dịch gốc không có tham chiếu ví (trả ở cổng, hoặc là nạp ví). */
export function noWalletRefundRefusal(original: { purpose?: string | null; relatedEntityType?: string | null }): { code: string; message: string } {
  if (original.purpose === 'PT_CONTRACT' || original.relatedEntityType === 'PT_CONTRACT') {
    return {
      code: 'NOT_REFUNDABLE_CONTRACT_PAYMENT',
      message: 'Đây là khoản thanh toán hợp đồng PT qua cổng thanh toán nên không hoàn bằng nút này. Tiền hợp đồng được hoàn khi kết thúc hợp đồng hoặc khi xử lý hồ sơ khiếu nại.',
    };
  }
  if (original.purpose === 'GYM_MEMBERSHIP' || original.relatedEntityType === 'GYM_MEMBERSHIP') {
    return {
      code: 'NOT_REFUNDABLE_MEMBERSHIP_PAYMENT',
      message: 'Đây là khoản thanh toán gói hội viên qua cổng thanh toán nên không hoàn bằng nút này. Hãy hoàn qua quy trình hoàn gói hội viên của phòng gym.',
    };
  }
  if (original.purpose === 'TRAINING_PACKAGE_PURCHASE' || original.relatedEntityType === 'TRAINING_PACKAGE_PURCHASE') {
    return {
      code: 'NOT_REFUNDABLE_PACKAGE_PAYMENT',
      message: 'Đây là khoản thanh toán gói tập qua cổng thanh toán nên không hoàn bằng nút này. Gói tập chưa hỗ trợ hoàn tiền; cần xử lý thủ công với cổng thanh toán.',
    };
  }
  if (original.purpose === 'WALLET_TOPUP') {
    return { code: 'NOT_REFUNDABLE', message: 'Đây là khoản nạp ví, không phải khoản mua nên không hoàn bằng nút này.' };
  }
  return { code: 'NOT_REFUNDABLE', message: 'Giao dịch này không đi qua ví nên không hoàn được bằng nút này.' };
}
