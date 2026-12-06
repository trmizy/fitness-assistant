/**
 * Cổng nào được phép di chuyển tiền THẬT ở môi trường này.
 *
 * VNPay là cổng đã được kiểm tra đầu cuối phần xử lý callback (chữ ký, merchant, đơn, số tiền chính xác,
 * trạng thái, gửi trùng và gửi đồng thời, chữ ký phản hồi querydr). ZaloPay đã được thêm các kiểm tra tương
 * tự nhưng mới chạy với traffic giả lập; chưa ai chạy chúng với hệ thống production của cổng. Đến khi vận
 * hành làm việc đó và bật cờ, môi trường production (NODE_ENV=production) vừa không MỞ checkout vừa không
 * SETTLE khoản thanh toán từ ZaloPay:
 *
 *   ZALOPAY_PRODUCTION_VERIFIED=true
 *
 * Ngoài production (dev, test, endpoint sandbox mà mọi cổng mặc định dùng) không có gì đổi: chạy bằng
 * tiền giả như cũ.
 *
 * Env đọc tại thời điểm gọi chứ không phải lúc import, để test (hoặc đổi env khi restart) luôn có hiệu lực.
 */
const NEEDS_EXPLICIT_PRODUCTION_VERIFICATION = new Set(['ZALOPAY']);

function isProduction(): boolean {
  return (process.env.NODE_ENV ?? '').toLowerCase() === 'production';
}

export function productionVerificationEnvName(provider: string): string {
  return `${provider.toUpperCase()}_PRODUCTION_VERIFIED`;
}

export function isGatewayEnabledForRealMoney(provider: string): boolean {
  const name = provider.toUpperCase();
  if (!isProduction()) return true;
  if (name === 'VNPAY') return true;
  if (NEEDS_EXPLICIT_PRODUCTION_VERIFICATION.has(name)) {
    return (process.env[productionVerificationEnvName(name)] ?? '').toLowerCase() === 'true';
  }
  // MOCK / MOMO / PAYOS (đã gỡ), STRIPE, MANUAL_BANK_TRANSFER, hay giá trị lạ: ở đây không bao giờ là cổng thanh toán production.
  return false;
}

/**
 * Luồng nạp ví cũ cộng vào bucket AVAILABLE của ví mà không có chân escrow, làm vỡ bất biến
 * escrow == tổng các claim. Route nạp ví trả 410 và schema checkout không còn nhận purpose này, nên không
 * có gì hợp lệ tạo ra được nữa; hàm này chặn callback muộn của dòng top-up CŨ cộng tiền ở production.
 * Đặt LEGACY_WALLET_TOPUP_SETTLEMENT=true để chủ động cho phép lại.
 */
export function isLegacyWalletTopupSettlementAllowed(): boolean {
  if (!isProduction()) return true;
  return (process.env.LEGACY_WALLET_TOPUP_SETTLEMENT ?? '').toLowerCase() === 'true';
}
