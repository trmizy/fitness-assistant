/**
 * Đổi giá trị cổng đặt trong field "amount" thành chuỗi chữ số VNĐ nguyên, hoặc null khi giá trị không đáng tin
 * làm số tiền thanh toán: thiếu, âm, có phần lẻ, dạng mũ, không phải số, hoặc vượt mức số JS biểu diễn chính xác.
 * Cổng báo số tiền dạng số JSON (ZaloPay) hoặc chuỗi; nhận cả hai, không đoán gì thêm. ĐƠN VỊ là việc của
 * caller: hàm này nhận con số đã là VNĐ nguyên (số x100 của VNPay phải qua vnpayMinorToVnd trước; ZaloPay báo VNĐ thường).
 */
export function parseGatewayAmountVnd(value: unknown): string | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? String(value) : null;
  }
  if (typeof value === 'string' && /^\d{1,18}$/.test(value)) return BigInt(value).toString();
  return null;
}
