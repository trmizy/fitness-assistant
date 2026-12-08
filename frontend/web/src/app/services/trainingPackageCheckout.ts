/**
 * Mua gói tập PT ở chợ kế hoạch qua cổng thanh toán (VNPay / ZaloPay), cùng đường với mua dịch vụ cá nhân hoá
 * (`personalizedServiceApi.purchase`): server trả `{ purchase, payment }`, người mua được chuyển sang
 * `payment.redirectUrl`; quyền dùng gói chỉ có khi webhook của cổng xác nhận (không bao giờ dựa vào response này).
 *
 * Nằm ở file riêng (không thêm vào services/api.ts) để thay đổi này không dính vào các thay đổi khác đang mở trong api.ts.
 */
import { api, type TrainingPackage } from "./api";

/**
 * CỜ: bật nút "Mua" gói tập. MẶC ĐỊNH TẮT: ai-service (đối tác sở hữu) chưa triển khai endpoint mua qua cổng
 * (POST /marketplace/packages/:id/purchase trả `{ purchase, payment }` thay vì trừ ví), nên bật sớm sẽ lộ một luồng hỏng.
 * Bật bằng biến build `VITE_TRAINING_PACKAGE_PURCHASE=true` khi ai-service đã deploy.
 */
export const TRAINING_PACKAGE_PURCHASE_ENABLED: boolean = (() => {
  // @ts-ignore - ImportMeta.env is provided by Vite
  const raw = String(import.meta.env?.VITE_TRAINING_PACKAGE_PURCHASE ?? "").trim().toLowerCase();
  return ["1", "true", "yes", "on"].includes(raw);
})();

export interface TrainingPackageCheckoutPayment {
  transactionId: string;
  status: string;
  redirectUrl: string | null;
  qrCodeUrl: string | null;
  provider: string;
}

export interface TrainingPackageCheckout {
  purchase: { id: string; packageId: string; status: "PENDING" | "PAID" | "FAILED" };
  payment: TrainingPackageCheckoutPayment;
}

export const trainingPackageCheckoutApi = {
  /** Bắt đầu checkout ở cổng cho một gói; `provider` do người dùng chọn trong PaymentMethodDialog. */
  start: async (pkg: Pick<TrainingPackage, "id">, provider?: string) => {
    const { data } = await api.post<{ success: boolean; data: TrainingPackageCheckout }>(
      `/marketplace/packages/${pkg.id}/purchase`,
      provider ? { provider } : {},
    );
    return data.data;
  },
};
