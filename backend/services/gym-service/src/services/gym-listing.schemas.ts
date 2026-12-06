/**
 * Quản lý tin đăng chi nhánh (Listing Management B2) — các dạng mà một revision tin đăng được tạo thành.
 *
 * `payload` của một revision là TRẠNG THÁI MONG MUỐN ĐẦY ĐỦ của phần sửa được trong tin đăng công khai của chi nhánh:
 *
 *   { description, amenityIds, proposalIds, photoIds, coverPhotoId }
 *
 * Nó là thay thế toàn bộ, không phải patch: transaction apply so nó với thứ đã xuất bản và ghi phần khác biệt. Mọi
 * schema đều `.strict()` — khóa lạ là 400, không bao giờ bị lặng lẽ bỏ hay lưu (plan §3). Cùng cấu trúc với
 * pt-listing.schemas.ts của user-service (bản tham chiếu đã commit).
 */
import { z } from 'zod';
import { AMENITY_CATEGORIES } from './amenity-catalog';

// ── giới hạn ──
/** Ảnh công khai mỗi chi nhánh (quyết định của chủ dự án: 20 ảnh mỗi chi nhánh). */
export const MAX_GYM_PHOTOS = 20;
/** Số ảnh được ở trạng thái STAGED cùng lúc cho mỗi chi nhánh (plan B5 mục 6; quyết định của chủ dự án: 40). */
export const MAX_STAGED_PHOTOS = 40;
/** Một revision đã đóng chỉ được sao thành bản nháp mới trong chừng này thời gian sau khi đóng (plan §12.13 mục 5). */
export const COPY_FROM_CLOSED_DAYS = 30;
/** Giới hạn mô tả đã có sẵn trên chi nhánh (`gymDescription` trong gym.schemas.ts). */
export const MAX_DESCRIPTION_LENGTH = 300;
export const MAX_AMENITIES_PER_GYM = 60;
export const MAX_PROPOSALS_PER_REVISION = 10;
/** Lý do admin đưa ra cho một lần sửa trực tiếp (quyết định của chủ dự án: >= 10 ký tự, được lưu). */
export const MIN_ADMIN_REASON_LENGTH = 10;

// ── lỗi ──
export class ListingError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'ListingError';
  }
}

// ── schema payload ──
const descriptionField = z
  .string()
  .trim()
  .max(MAX_DESCRIPTION_LENGTH, `Giới thiệu phòng gym tối đa ${MAX_DESCRIPTION_LENGTH} ký tự`)
  .nullable()
  .transform((v) => (v === null || v === '' ? null : v));

const uuidList = (max: number) =>
  z
    .array(z.string().uuid())
    .max(max)
    .transform((arr) => [...new Set(arr)]);

/** Id danh mục là văn bản tự do, không phải UUID: 18 dòng SYSTEM là 'amenity-sys-<slug>' (seed của migration). */
const catalogId = z.string().trim().min(1).max(100);
const catalogIdList = (max: number) => z.array(catalogId).max(max).transform((arr) => [...new Set(arr)]);

export const gymListingPayloadSchema = z
  .object({
    description: descriptionField,
    amenityIds: catalogIdList(MAX_AMENITIES_PER_GYM),
    proposalIds: uuidList(MAX_PROPOSALS_PER_REVISION),
    // Trần (20) là 422 PHOTO_LIMIT từ validateRefs, không phải 400 ở đây; giới hạn này chỉ chặn kích thước request.
    photoIds: z.array(z.string().uuid()).max(100),
    coverPhotoId: z.string().uuid().nullable(),
  })
  .strict();

export type GymListingPayload = z.infer<typeof gymListingPayloadSchema>;

export const saveDraftBodySchema = z
  .object({
    expectedDraftVersion: z.number().int().min(1),
    payload: gymListingPayloadSchema,
    ownerNote: z.string().trim().max(1000).optional(),
  })
  .strict();

export const createDraftBodySchema = z.object({ copyFromRevisionId: z.string().uuid().optional() }).strict();
export const expectedDraftBodySchema = z
  .object({ expectedDraftVersion: z.number().int().min(1).optional(), ownerNote: z.string().trim().max(1000).optional() })
  .strict();
export const submitBodySchema = z
  .object({ expectedDraftVersion: z.number().int().min(1), ownerNote: z.string().trim().max(1000).optional() })
  .strict();
export const emptyBodySchema = z.object({}).strict();

export const presignBodySchema = z.object({ contentType: z.enum(['image/jpeg', 'image/png', 'image/webp']) }).strict();
export const reorderPhotosBodySchema = z.object({ photoIds: z.array(z.string().uuid()).min(1).max(100) }).strict();
export const confirmBodySchema = z.object({ uploadId: z.string().uuid() }).strict();

// ── admin: revision ──
export const adminApproveBodySchema = z
  .object({
    note: z.string().trim().max(1000).optional(),
    /** "Duyệt bản sửa, bỏ tiện ích bị từ chối" (B12): cũng bỏ đề xuất trong payload đã bị REJECTED / CANCELLED. */
    dropRejectedAmenities: z.boolean().optional(),
    /** "Duyệt và bỏ tiện ích đã tắt" (§12.3): bỏ các tiện ích danh mục đã bị DISABLED từ khi revision được nộp. */
    dropDisabledAmenities: z.boolean().optional(),
  })
  .strict();
export const adminNoteRequiredBodySchema = z
  .object({ note: z.string().trim().min(1, 'Cần nhập ghi chú').max(1000) })
  .strict();

const adminReason = z.string().trim().min(MIN_ADMIN_REASON_LENGTH, `Lý do tối thiểu ${MIN_ADMIN_REASON_LENGTH} ký tự`).max(1000);

export const adminDirectEditBodySchema = z
  .object({
    description: descriptionField.optional(),
    amenityIds: catalogIdList(MAX_AMENITIES_PER_GYM).optional(),
    photoIds: z.array(z.string().uuid()).max(100).optional(),
    coverPhotoId: z.string().uuid().nullable().optional(),
    reason: adminReason,
    expectedListingVersion: z.number().int().min(0),
  })
  .strict();

export const adminRetireBodySchema = z.object({ reason: adminReason, purge: z.boolean().optional() }).strict();

// ── tiện ích ──
const amenityCategory = z.enum(AMENITY_CATEGORIES);

export const proposalNameField = z.string().trim().min(2, 'Tên tiện ích tối thiểu 2 ký tự').max(40, 'Tên tiện ích tối đa 40 ký tự');

export const ownerProposalBodySchema = z
  .object({
    gymId: z.string().uuid(),
    name: proposalNameField,
    suggestedCategory: amenityCategory,
    note: z.string().trim().max(500).optional(),
  })
  .strict();

export const ownerProposalPatchBodySchema = z
  .object({
    name: proposalNameField.optional(),
    suggestedCategory: amenityCategory.optional(),
    note: z.string().trim().max(500).nullable().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: 'Không có gì để cập nhật' });

export const adminAmenityCreateBodySchema = z
  .object({
    name: proposalNameField,
    category: amenityCategory,
    iconKey: z.string().trim().min(1).max(40),
    sortOrder: z.number().int().min(0).max(100000).optional(),
  })
  .strict();

export const adminAmenityPatchBodySchema = z
  .object({
    name: proposalNameField.optional(),
    category: amenityCategory.optional(),
    iconKey: z.string().trim().min(1).max(40).optional(),
    sortOrder: z.number().int().min(0).max(100000).optional(),
    status: z.enum(['ACTIVE', 'DISABLED']).optional(),
    reason: z.string().trim().max(500).optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).filter((k) => k !== 'reason').length > 0, { message: 'Không có gì để cập nhật' });

const proposalIdList = z.array(z.string().uuid()).min(1).max(200);

export const adminProposalApproveBodySchema = z
  .object({
    proposalIds: proposalIdList,
    /** Mặc định: nhóm do chủ gym gợi ý / tên của đề xuất đầu tiên. */
    category: amenityCategory.optional(),
    iconKey: z.string().trim().min(1).max(40).optional(),
    sortOrder: z.number().int().min(0).max(100000).optional(),
    name: proposalNameField.optional(),
    /** Câu trả lời tường minh "bật lại X và gộp" cho 409 AMENITY_EXISTS_DISABLED. Không bao giờ ngầm hiểu. */
    reenableAndMerge: z.boolean().optional(),
  })
  .strict();

export const adminProposalRejectBodySchema = z
  .object({ proposalIds: proposalIdList, reason: z.string().trim().min(3, 'Cần nhập lý do').max(500) })
  .strict();

export const adminProposalMergeBodySchema = z
  .object({
    proposalIds: proposalIdList,
    targetAmenityId: catalogId,
    reenableAndMerge: z.boolean().optional(),
  })
  .strict();

// ── hàm hỗ trợ ──
// Parse bằng schema; thất bại là 400 VALIDATION_FAILED với vấn đề đầu tiên đọc được bằng tiếng Việt.
export function parseOrThrow<T extends z.ZodTypeAny>(schema: T, input: unknown): z.infer<T> {
  const result = schema.safeParse(input ?? {});
  if (!result.success) {
    const issue = result.error.issues[0];
    const where = issue?.path?.length ? ` (${issue.path.join('.')})` : '';
    throw new ListingError(400, 'VALIDATION_FAILED', `Dữ liệu không hợp lệ${where}: ${issue?.message ?? 'sai định dạng'}`, {
      issues: result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
  }
  return result.data;
}
