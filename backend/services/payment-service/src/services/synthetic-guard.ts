import type { Response } from 'express';
import { z } from 'zod';

/**
 * Chốt nội bộ phòng thủ nhiều lớp cho `payment-service`. Các caller service đáng tin (`user-service`, `gym-service`) chuyển tiếp `entityOrigin` đọc từ các dòng DB có thẩm quyền của họ; mọi payload `'SYNTHETIC'` bị từ chối với
 * `409 SYNTHETIC_RECORD_NOT_TRANSACTABLE` trước khi ghi sổ cái hay gọi cổng. Caller bỏ `entityOrigin` giữ hành vi cũ để test cô lập không đổi.
 */

export const SYNTHETIC_RECORD_NOT_TRANSACTABLE = 'SYNTHETIC_RECORD_NOT_TRANSACTABLE';

export const entityOriginSchema = z.enum(['REAL', 'SYNTHETIC']).optional();

export function rejectIfSyntheticOrigin(entityOrigin: string | undefined, res: Response): boolean {
  if (entityOrigin === 'SYNTHETIC') {
    res.status(409).json({
      success: false,
      error: {
        code: SYNTHETIC_RECORD_NOT_TRANSACTABLE,
        message: 'Dữ liệu mẫu (SYNTHETIC) không được phép thực hiện giao dịch tài chính',
      },
    });
    return true;
  }
  return false;
}
