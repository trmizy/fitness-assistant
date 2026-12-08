/**
 * Mua gói tập PT ở chợ kế hoạch qua cổng thanh toán (VNPay / ZaloPay) — cùng đường với mua dịch vụ cá nhân hoá và gói hội viên:
 * server trả `{ purchase, payment }`, app mở `payment.redirectUrl` (xem features/payments/useGatewayCheckout.ts); quyền dùng gói chỉ
 * có khi webhook của cổng xác nhận, màn kết quả luôn hỏi lại server.
 *
 * Nằm ở file riêng (không thêm vào services/api.ts) để thay đổi này không dính vào các thay đổi khác đang mở trong api.ts.
 */
import { api, MOBILE_CHECKOUT } from "../../services/api";

export { TRAINING_PACKAGE_PURCHASE_ENABLED, isTrainingPackagePurchaseEnabled } from "./packagePurchaseFlag";

/** Bắt đầu checkout ở cổng cho một gói. Trả nguyên body để useGatewayCheckout đọc `payment` (readCheckout). */
export async function startTrainingPackageCheckout(packageId: string, provider: string) {
  const { data } = await api.post<{
    success: boolean;
    data: {
      purchase: { id: string; packageId: string; status: "PENDING" | "PAID" | "FAILED" };
      payment: { transactionId: string; status: string; redirectUrl: string | null; qrCodeUrl: string | null; provider: string };
    };
  }>(`/marketplace/packages/${packageId}/purchase`, { provider }, MOBILE_CHECKOUT);
  return data.data;
}
