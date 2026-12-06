/**
 * Seed-discovery Dot X — chốt chặn tài chính / thay đổi dùng chung cho bản ghi gym & membership TỔNG HỢP (SYNTHETIC).
 * Đọc `dataOrigin` từ dòng DB đáng tin (`Gym` / `GymMembershipContract` / `GymReview`), fail closed với HTTP 409
 * `SYNTHETIC_RECORD_NOT_TRANSACTABLE` trước mọi lần ghi, lời gọi payment-service hay lần gửi khiếu nại.
 */

export const SYNTHETIC_RECORD_NOT_TRANSACTABLE = 'SYNTHETIC_RECORD_NOT_TRANSACTABLE';

export type EntityOrigin = 'REAL' | 'SYNTHETIC';

type WithDataOrigin = { dataOrigin?: string | null } | null | undefined;

/** Trả `'REAL'` hoặc `'SYNTHETIC'` chuẩn từ một dòng DB (vắng/null mặc định `'REAL'`). */
export function originOf(record: WithDataOrigin): EntityOrigin {
  return record?.dataOrigin === 'SYNTHETIC' ? 'SYNTHETIC' : 'REAL';
}

/** True khi một dòng gym, membership hoặc review được đánh dấu `SYNTHETIC`. */
export function isSynthetic(record: WithDataOrigin): boolean {
  return record?.dataOrigin === 'SYNTHETIC';
}

/** Dựng một Error 409 có mã để controller trả ra response. */
export function syntheticNotTransactableError(
  message = 'Dữ liệu mẫu (SYNTHETIC) chỉ dùng để hiển thị, không thể thực hiện giao dịch hoặc thay đổi trạng thái',
): Error & { status: number; code: string } {
  return Object.assign(new Error(message), {
    status: 409,
    code: SYNTHETIC_RECORD_NOT_TRANSACTABLE,
  });
}

/** Ném `409 SYNTHETIC_RECORD_NOT_TRANSACTABLE` nếu bản ghi truyền vào có `dataOrigin === 'SYNTHETIC'`. */
export function assertNotSynthetic(record: WithDataOrigin, message?: string): void {
  if (isSynthetic(record)) {
    throw syntheticNotTransactableError(message);
  }
}
