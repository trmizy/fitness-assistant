import { postServiceJson } from '../clients/service-lambda.client';

/**
 * Hoàn tiền qua POST /admin/payments/:id/refund không được LÁCH một Case tranh chấp. Trước khi ghi bất cứ gì, DỊCH VỤ SỞ HỮU entity đã trả được hỏi (route nội bộ chỉ đọc, không đổi gì ở đó):
 *   GYM_MEMBERSHIP -> gym-service   POST /internal/gym-memberships/:id/refund-guard   (refund-guard.ts của gym: có Case chưa xong hoặc quyết định đã duyệt trên membership)
 *   PT_CONTRACT    -> user-service  POST /internal/contracts/:id/refund-guard         (có Case đang mở hoặc quyết định đã duyệt trên bất kỳ buổi nào của hợp đồng)
 * 409 từ service sở hữu = từ chối với mã ổn định của nó. Service sở hữu không trả lời (mạng, 5xx, trả lời sai dạng) = TỪ CHỐI (503, fail-closed): một chốt không đọc được không bao giờ được hiểu là "không có Case".
 * Các loại thanh toán khác không có Case và không bị hỏi. Hoàn tiền độc lập của entity không có Case chạy y như trước.
 */
export class RefundGuardError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export async function assertRefundNotBypassingCase(original: { relatedEntityType: string | null; relatedEntityId: string | null }): Promise<void> {
  const type = original.relatedEntityType;
  if (type !== 'GYM_MEMBERSHIP' && type !== 'PT_CONTRACT') return;
  const id = original.relatedEntityId;
  if (!id) throw new RefundGuardError(503, 'REFUND_GUARD_UNAVAILABLE', 'Không xác định được đối tượng của khoản thanh toán để kiểm tra hồ sơ khiếu nại, nên chưa hoàn tiền');
  const headers = { 'x-service-secret': process.env.INTERNAL_SERVICE_SECRET || 'dev_internal_service_secret_change_in_production' };
  const service = type === 'GYM_MEMBERSHIP' ? 'gym' : 'user';
  const path = type === 'GYM_MEMBERSHIP' ? `/internal/gym-memberships/${encodeURIComponent(id)}/refund-guard` : `/internal/contracts/${encodeURIComponent(id)}/refund-guard`;
  let answer: any;
  try {
    answer = await postServiceJson({ service, path, body: {}, headers, timeoutMs: 5000 });
  } catch (e: any) {
    const status = e?.response?.status ?? e?.statusCode;
    const body = e?.response?.data ?? e?.body;
    const code = body?.error?.code;
    if (status === 409 && typeof code === 'string') {
      throw new RefundGuardError(409, code, body?.error?.message || 'Khoản thanh toán này thuộc một hồ sơ khiếu nại: không hoàn tiền ngoài hồ sơ', body?.error?.details);
    }
    throw new RefundGuardError(503, 'REFUND_GUARD_UNAVAILABLE', 'Không hỏi được dịch vụ sở hữu khoản thanh toán về hồ sơ khiếu nại, nên chưa hoàn tiền. Chưa ghi gì.');
  }
  if (answer?.success !== true || answer?.data?.allowed !== true) {
    throw new RefundGuardError(503, 'REFUND_GUARD_UNAVAILABLE', 'Dịch vụ sở hữu khoản thanh toán trả lời không rõ về hồ sơ khiếu nại, nên chưa hoàn tiền. Chưa ghi gì.');
  }
}
