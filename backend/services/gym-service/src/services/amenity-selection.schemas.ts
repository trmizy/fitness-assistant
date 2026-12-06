import { z } from 'zod';
import { AMENITY_CATEGORIES } from './amenity-catalog';
import { MAX_AMENITIES_PER_GYM, proposalNameField } from './gym-listing.schemas';

/**
 * Listing Management B3 — các trường zod dùng chung cho mọi body mang lựa chọn tiện ích của một chi nhánh chưa có tin
 * đăng công khai: PUT /owner/application/amenities, POST /owner/gyms (tạo nhanh) và PATCH /owner/gyms/:id/draft. Thuần
 * (không database), nên việc kiểm request và unit test import thoải mái.
 */
export const MAX_INLINE_PROPOSALS = 10;

/** `proposals: [{ name, suggestedCategory, note? }]` */
export const inlineProposalSchema = z
  .object({
    name: proposalNameField,
    suggestedCategory: z.enum(AMENITY_CATEGORIES),
    note: z.string().trim().max(500).optional(),
  })
  .strict();

/**
 * `amenityIds` (id danh mục, là chuẩn khi có; 18 dòng SYSTEM là 'amenity-sys-<slug>' nên không phải UUID), `proposals`
 * (đề xuất tự đặt mới) và `proposalIds` (đề xuất PENDING của chính mình, UUID, muốn giữ).
 */
export const amenitySelectionFields = {
  amenityIds: z.array(z.string().trim().min(1).max(100)).max(MAX_AMENITIES_PER_GYM).optional(),
  proposals: z.array(inlineProposalSchema).max(MAX_INLINE_PROPOSALS).optional(),
  proposalIds: z.array(z.string().uuid()).max(MAX_INLINE_PROPOSALS * 5).optional(),
};

export const applicationAmenitiesSchema = z.object(amenitySelectionFields).strict();
