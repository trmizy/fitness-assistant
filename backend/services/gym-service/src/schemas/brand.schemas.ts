import { z } from 'zod';
import { socialLinksSchema } from './application.schemas';

/**
 * Vòng 4 / Phase B — updateBrand của brand.service.ts (và phép kiểm tối thiểu `if (!data.name?.trim())` của
 * createBrand) từng để req.body tới Prisma mà không giới hạn độ dài và không kiểm description gì. Các schema này chạy ở
 * tầng route (owner.routes.ts) trước khi controller/service thấy body.
 */

const brandName = z
  .string({ required_error: 'Tên thương hiệu là bắt buộc' })
  .trim()
  .min(1, 'Tên thương hiệu không được để trống')
  .max(100, 'Tên thương hiệu không được vượt quá 100 ký tự');

const brandDescription = z
  .string()
  .trim()
  // Dùng làm "Thông tin giới thiệu" khi chi nhánh chưa có giới thiệu riêng — cùng giới hạn 300.
  .max(300, 'Giới thiệu thương hiệu tối đa 300 ký tự')
  .optional();

export const brandCreateSchema = z.object({
  name: brandName,
  description: brandDescription,
});

// Link mạng xã hội sửa tự do sau khi duyệt (như mô tả) — cùng một bộ kiểm https + tên miền với wizard.
export const brandUpdateSchema = z
  .object({
    name: brandName.optional(),
    description: brandDescription,
  })
  .merge(socialLinksSchema);
