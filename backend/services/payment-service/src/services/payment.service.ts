import type { PaymentProvider } from '../providers/payment-provider.interface';
import { VNPayProvider } from '../providers/vnpay.provider';
import { ZaloPayProvider } from '../providers/zalopay.provider';
import { isGatewayEnabledForRealMoney, productionVerificationEnvName } from './gateway-policy';

/**
 * Chọn provider thanh toán. Mặc định VNPAY; cổng nào cũng chạy ở môi trường sandbox của nó với tiền giả.
 *
 * Provider MOCK đã bỏ: nó tự đánh dấu PAID sau 500ms mà không có tiền nào di chuyển, và
 * verifyWebhookSignature() trả valid cho mọi chuỗi byte, tức là cách in tiền vào ví chỉ cách production
 * một biến môi trường, đồng thời khiến đường thanh toán không được test đúng chỗ cần (ký, redirect, return có
 * chữ ký, querydr). Cổng sandbox kiểm tra được hết những thứ đó.
 *
 * MOCK vẫn là một giá trị của enum PaymentProviderType trong DB vì giao dịch tạo trước khi gỡ còn tham chiếu
 * nó và phải đọc được. Không còn gì tạo ra nó nữa.
 *
 * MOMO và PAYOS đã ngừng theo cùng cách (quyết định của chủ dự án 2026-11-11): code provider đã xoá, giá
 * trị enum giữ lại để dòng cũ (và webhook event của chúng) còn đọc được, và chúng bị từ chối ở đây.
 * Cổng đang chạy là VNPAY và ZALOPAY.
 */
export const DEFAULT_PROVIDER = 'VNPAY';

const REMOVED_PROVIDERS = new Set(['MOCK', 'MOMO', 'PAYOS']);

function removedMessage(name: string): string {
  return `Payment provider ${name} has been removed — use VNPAY or ZALOPAY`;
}

export function getProvider(override?: string): PaymentProvider {
  const name = (override ?? process.env.PAYMENT_PROVIDER ?? DEFAULT_PROVIDER).toUpperCase();
  if (REMOVED_PROVIDERS.has(name)) {
    throw Object.assign(new Error(removedMessage(name)), { status: 400 });
  }
  switch (name) {
    case 'VNPAY':   return new VNPayProvider();
    case 'ZALOPAY': return new ZaloPayProvider();
    default: throw new Error(`Unknown payment provider: ${name}`);
  }
}

/**
 * Kiểm tra cấu hình có đủ không để caller trả 400 với thông báo rõ ràng, thay vì để provider cấu hình
 * dở dang nổ giữa request thành 500.
 */
export function providerConfigStatus(name: string): { configured: boolean; missing: string[] } {
  const upper = name.toUpperCase();
  if (REMOVED_PROVIDERS.has(upper)) {
    return { configured: false, missing: [removedMessage(upper)] };
  }
  // Cổng chưa được xác minh trên hệ thống production thì không được mở checkout thật (xem gateway-policy.ts).
  if (!isGatewayEnabledForRealMoney(upper)) {
    return {
      configured: false,
      missing: [`${upper} is not enabled for production payments yet (set ${productionVerificationEnvName(upper)}=true once it has been verified)`],
    };
  }
  switch (upper) {
    case 'VNPAY':
      return VNPayProvider.configStatus();
    case 'ZALOPAY':
      return ZaloPayProvider.configStatus();
    default:
      return { configured: false, missing: [`unknown provider ${name}`] };
  }
}

/** True với cổng đã ngừng (MOCK, MOMO, PAYOS): dòng DB cũ vẫn đọc được nhưng không được gọi cổng đó nữa. */
export function isRemovedProvider(name: string): boolean {
  return REMOVED_PROVIDERS.has(name.toUpperCase());
}
