/**
 * CỜ: bật nút "Mua" gói tập PT ở chợ kế hoạch. MẶC ĐỊNH TẮT: ai-service (đối tác sở hữu) chưa triển khai endpoint mua qua cổng
 * (POST /marketplace/packages/:id/purchase trả `{ purchase, payment }` thay vì trừ ví), nên bật sớm sẽ lộ một luồng hỏng.
 * Bật bằng biến build `EXPO_PUBLIC_TRAINING_PACKAGE_PURCHASE=true` khi ai-service đã deploy. (Expo chỉ thay EXPO_PUBLIC_* khi viết
 * đúng dạng literal `process.env.EXPO_PUBLIC_X`, xem config/serverUrl.ts.)
 *
 * File riêng, không import gì, để cả module thuần (marketplace.ts) lẫn test dùng được mà không kéo theo services/api.
 */
export function isTrainingPackagePurchaseEnabled(): boolean {
  const raw = (process.env.EXPO_PUBLIC_TRAINING_PACKAGE_PURCHASE ?? "").trim().toLowerCase();
  return ["1", "true", "yes", "on"].includes(raw);
}

export const TRAINING_PACKAGE_PURCHASE_ENABLED: boolean = isTrainingPackagePurchaseEnabled();
