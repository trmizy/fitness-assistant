import { z } from 'zod';

/**
 * N09C-02: các message mặc định của zod ("Required", "Unrecognized key(s) in object", "Invalid enum value ...") từng
 * tới người dùng nguyên văn. Đây là error map toàn cục của gym-service: schema nào KHÔNG tự đặt message thì nay trả
 * tiếng Việt. Message riêng của schema (các câu tiếng Việt trong schema brand/gym/plan/application) luôn thắng; zod chỉ
 * gọi map này khi không có message nào.
 */
const TYPE_VI: Record<string, string> = {
  string: 'văn bản',
  number: 'số',
  integer: 'số nguyên',
  boolean: 'đúng/sai',
  array: 'danh sách',
  object: 'đối tượng',
  date: 'ngày',
};

export const viZodErrorMap: z.ZodErrorMap = (issue, ctx) => {
  switch (issue.code) {
    case z.ZodIssueCode.invalid_type:
      if (issue.received === 'undefined' || issue.received === 'null') return { message: 'Thiếu thông tin bắt buộc' };
      return { message: `Dữ liệu sai kiểu, cần ${TYPE_VI[issue.expected] ?? 'kiểu khác'}` };
    case z.ZodIssueCode.unrecognized_keys:
      return { message: 'Có trường không được hỗ trợ trong dữ liệu gửi lên' };
    case z.ZodIssueCode.invalid_enum_value:
      return { message: 'Giá trị không nằm trong các lựa chọn cho phép' };
    case z.ZodIssueCode.invalid_literal:
    case z.ZodIssueCode.invalid_union:
    case z.ZodIssueCode.invalid_union_discriminator:
      return { message: 'Giá trị không hợp lệ' };
    case z.ZodIssueCode.invalid_string:
      if (issue.validation === 'email') return { message: 'Email không đúng định dạng' };
      if (issue.validation === 'uuid') return { message: 'Mã định danh không hợp lệ' };
      if (issue.validation === 'url') return { message: 'Đường dẫn không hợp lệ' };
      return { message: 'Chuỗi ký tự không đúng định dạng' };
    case z.ZodIssueCode.too_small:
      if (issue.type === 'string') return { message: Number(issue.minimum) === 1 ? 'Không được để trống' : `Cần tối thiểu ${issue.minimum} ký tự` };
      if (issue.type === 'array') return { message: `Cần tối thiểu ${issue.minimum} mục` };
      return { message: `Giá trị tối thiểu là ${issue.minimum}` };
    case z.ZodIssueCode.too_big:
      if (issue.type === 'string') return { message: `Tối đa ${issue.maximum} ký tự` };
      if (issue.type === 'array') return { message: `Tối đa ${issue.maximum} mục` };
      return { message: `Giá trị tối đa là ${issue.maximum}` };
    case z.ZodIssueCode.custom:
      return { message: ctx.defaultError === 'Invalid input' ? 'Dữ liệu không hợp lệ' : ctx.defaultError };
    default:
      return { message: 'Dữ liệu không hợp lệ' };
  }
};

let installed = false;
/** Idempotent. app.ts gọi một lần lúc khởi động. */
export function installViZodErrorMap(): void {
  if (installed) return;
  z.setErrorMap(viZodErrorMap);
  installed = true;
}
