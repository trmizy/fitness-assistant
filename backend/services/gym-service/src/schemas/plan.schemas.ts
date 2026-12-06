import { z } from 'zod';

/**
 * Vòng 4 / Phase B — createPlan/updatePlan của plan.service.ts từng truyền price/durationDays/visitLimit thẳng xuống
 * Prisma mà không kiểm khoảng giá trị nào (chỉ saleStartAt<=saleEndAt từng được kiểm, trong assertSaleWindowValid).
 * Không gì chặn price=-100000 hay durationDays=0.
 *
 * Phép refine saleStartAt<=saleEndAt bên dưới chỉ là kiểm sớm trong cùng request — nó không thấy saleStartAt/saleEndAt
 * ĐÃ LƯU của gói khi update chỉ gửi một trong hai, nên assertSaleWindowValid của plan.service.ts (gộp với dòng đã lưu)
 * vẫn là chốt thật cho ca cập nhật từng phần đó và không được gỡ.
 */

const planName = z
  .string({ required_error: 'Tên gói tập là bắt buộc' })
  .trim()
  .min(2, 'Tên gói tập phải có ít nhất 2 ký tự')
  .max(100, 'Tên gói tập không được vượt quá 100 ký tự');

const planDescription = z
  .string()
  .trim()
  .max(2000, 'Mô tả gói tập không được vượt quá 2000 ký tự')
  .optional();

// Decimal(12,2) trong DB cho phép lớn hơn nhiều — trần ở đây là kiểm tỉnh táo chống nhập nhầm/độc hại (vd thừa một hai
// số 0), không phải giới hạn của chính cột.
const PRICE_CEILING = 1_000_000_000;
const planPrice = z
  .number({ required_error: 'Giá gói tập là bắt buộc', invalid_type_error: 'Giá gói tập phải là một số' })
  .positive('Giá gói tập phải lớn hơn 0')
  .max(PRICE_CEILING, `Giá gói tập không được vượt quá ${PRICE_CEILING.toLocaleString('vi-VN')}đ`);

const planDurationDays = z
  .number({ required_error: 'Thời hạn gói tập là bắt buộc', invalid_type_error: 'Thời hạn gói tập phải là một số' })
  .int('Thời hạn gói tập phải là số nguyên (số ngày)')
  .min(1, 'Thời hạn gói tập phải ít nhất 1 ngày')
  .max(3650, 'Thời hạn gói tập không được vượt quá 3650 ngày');

const planVisitLimit = z
  .number({ invalid_type_error: 'Giới hạn lượt vào phải là một số' })
  .int('Giới hạn lượt vào phải là số nguyên')
  .positive('Giới hạn lượt vào phải lớn hơn 0')
  .nullable()
  .optional();

// Cố ý khai báo kiểu lỏng — tầng service làm new Date(str) trên các giá trị này; siết thành z.string().datetime() có
// nguy cơ từ chối một định dạng đang chạy tốt mà schema này chưa từng thấy.
const planSaleStartAt = z.string().trim().min(1).nullable().optional();
const planSaleEndAt = z.string().trim().min(1).nullable().optional();

const planStatus = z.enum(['ACTIVE', 'INACTIVE'], {
  errorMap: () => ({ message: 'Trạng thái gói tập không hợp lệ (chỉ nhận ACTIVE hoặc INACTIVE)' }),
});

function saleWindowStillValid(data: { saleStartAt?: string | null; saleEndAt?: string | null }) {
  if (!data.saleStartAt || !data.saleEndAt) return true;
  const start = new Date(data.saleStartAt);
  const end = new Date(data.saleEndAt);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return true; // let the service's own Date parsing surface a bad string
  return start <= end;
}

const saleWindowRefinement = {
  message: 'Thời gian bắt đầu mở bán (saleStartAt) phải trước hoặc bằng thời gian kết thúc (saleEndAt)',
  path: ['saleEndAt'],
};

export const planCreateSchema = z
  .object({
    name: planName,
    description: planDescription,
    price: planPrice,
    durationDays: planDurationDays,
    visitLimit: planVisitLimit,
    saleStartAt: planSaleStartAt,
    saleEndAt: planSaleEndAt,
  })
  .refine(saleWindowStillValid, saleWindowRefinement);

export const planUpdateSchema = z
  .object({
    name: planName.optional(),
    description: planDescription,
    price: planPrice.optional(),
    durationDays: planDurationDays.optional(),
    visitLimit: planVisitLimit,
    status: planStatus.optional(),
    saleStartAt: planSaleStartAt,
    saleEndAt: planSaleEndAt,
  })
  .refine(saleWindowStillValid, saleWindowRefinement);
