/**
 * Mở trang thanh toán của cổng thanh toán: chuyển chính tab hiện tại sang cổng; cổng sẽ tự
 * redirect (`${FRONTEND_URL}/client/payments/result`) để đưa người dùng quay lại.
 *
 * Không coi nội dung trên return URL là bằng chứng đã thanh toán: `?success=true` chỉ là
 * chuỗi ai cũng tự gõ được. Thứ DUY NHẤT quyết định giao dịch có thành công hay không là câu
 * trả lời của server — PaymentResultPage luôn gọi `POST /me/payments/:id/sync` và chỉ báo
 * thành công khi server trả PAID. Webhook của cổng vẫn là nguồn sự thật duy nhất, đúng như
 * backend đang giả định.
 */
export function openPaymentGateway(url: string): void {
  window.location.href = url;
}
