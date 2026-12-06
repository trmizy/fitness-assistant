import { logger } from '@gym-coach/shared';

/**
 * payment-service không bao giờ đưa `err.message` thô (văn bản Prisma, tên host, SQL, gợi ý stack) vào body HTTP. Mọi mã lỗi mà các route internal / payment / wallet có thể trả đều map sang MỘT câu tiếng Việt cố định ở đây; thông điệp thật chỉ
 * vào log. Status HTTP, `code` và phong bì `{ success:false, error:{ code, message } }` do route quyết định và file này không đụng.
 */
export const GENERIC_FAILURE_MESSAGE = 'Hệ thống gặp lỗi khi xử lý. Hãy thử lại sau.';

const MESSAGES: Record<string, string> = {
  GATEWAY_ERROR: 'Cổng thanh toán đang gặp sự cố, vui lòng thử lại hoặc chọn cổng khác.',
  PROVIDER_NOT_CONFIGURED: 'Cổng thanh toán này chưa sẵn sàng - hãy chọn cổng thanh toán khác.',
  SYNC_FAILED: 'Chưa kiểm tra được trạng thái giao dịch với cổng thanh toán. Hãy thử lại sau.',
  INVALID_RATE_TABLE: 'Bảng tỷ lệ chia tiền không hợp lệ.',
  INVALID_INPUT: 'Dữ liệu tính tiền không hợp lệ.',
  RELEASE_FAILED: 'Không giải ngân được khoản tiền. Hãy thử lại sau.',
  REFUND_FAILED: 'Không hoàn được khoản tiền. Hãy thử lại sau.',
  COMPENSATION_FAILED: 'Không ghi nhận được khoản bồi thường. Hãy thử lại sau.',
  OBLIGATION_RECORD_FAILED: 'Không ghi nhận được khoản nghĩa vụ. Hãy thử lại sau.',
  LATE_OPEN_STATE_FAILED: 'Không đọc được trạng thái buổi tập mở muộn. Hãy thử lại sau.',
  TERMINATION_FAILED: 'Không kết thúc được hợp đồng về phần tiền. Hãy thử lại sau.',
  APPEAL_OBLIGATION_FAILED: 'Không ghi nhận được khoản nghĩa vụ sau khiếu nại. Hãy thử lại sau.',
  APPEAL_OBLIGATION_READ_FAILED: 'Không đọc được khoản nghĩa vụ sau khiếu nại. Hãy thử lại sau.',
  RESOLVE_UNRESOLVED_FAILED: 'Không xử lý được buổi tập chưa xác định. Hãy thử lại sau.',
  HOLDBACK_RELEASE_FAILED: 'Không giải ngân được khoản giữ lại. Hãy thử lại sau.',
  REFERRAL_SETTLE_FAILED: 'Không ghi nhận được hoa hồng giới thiệu. Hãy thử lại sau.',
  REFERRAL_CLAWBACK_FAILED: 'Không thu hồi được hoa hồng giới thiệu. Hãy thử lại sau.',
  MEMBERSHIP_RELEASE_FAILED: 'Không giải ngân được tiền gói tập. Hãy thử lại sau.',
  MEMBERSHIP_SUPPLEMENT_FAILED: 'Không hoàn thêm được tiền cho hội viên. Hãy thử lại sau.',
  INTERNAL_ERROR: GENERIC_FAILURE_MESSAGE,
};

/** Câu cố định dành cho client của một mã lỗi (câu chung cho mã lạ). */
export function failureMessage(code: string): string {
  return MESSAGES[code] ?? GENERIC_FAILURE_MESSAGE;
}

/** Thông điệp của lỗi 4xx do service sở hữu (một `{ status 400..499 }` được ném kèm văn bản tiếng Việt riêng) được giữ; mọi thứ khác nhận câu cố định. */
export function withdrawalErrorResponse(e: unknown, context: string): { status: number; body: { success: false; error: { code: string; message: string } } } {
  const err = (e ?? {}) as { status?: unknown; code?: unknown; message?: unknown };
  const status = typeof err.status === 'number' ? err.status : 500;
  const code = typeof err.code === 'string' && err.code ? err.code : 'INTERNAL_ERROR';
  const serviceOwned = status >= 400 && status < 500 && typeof err.message === 'string';
  if (!serviceOwned) {
    logger.error({ err: (e as Error | null)?.message, context }, '[payment-service] withdrawal request failed');
  }
  return {
    status,
    body: { success: false, error: { code, message: serviceOwned ? (err.message as string) : failureMessage(code) } },
  };
}
