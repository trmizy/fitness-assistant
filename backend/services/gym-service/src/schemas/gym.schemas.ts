import { z } from 'zod';
import { amenitySelectionFields } from '../services/amenity-selection.schemas';
import { isValidPhoneNumber, PHONE_INVALID_MESSAGE } from '../utils/phone.util';

/**
 * Vòng 4 / Phase B — createOwned/updateOwned của gym.controller.ts từng chuyển req.body thẳng xuống gymService mà không
 * kiểm gì: name/address không có kiểm độ dài hay rỗng, email không bao giờ được kiểm có giống email không. Các schema
 * này chỉ phủ name/address/description/city/phone/email/brandId — những trường mà payload tạo/sửa phía chủ gym hiện có.
 * Phase C thêm approvedName/pendingName + operationalStatus lên trên và nằm ngoài phạm vi ở đây.
 */

const gymName = z
  .string({ required_error: 'Tên phòng gym là bắt buộc' })
  .trim()
  .min(1, 'Tên phòng gym không được để trống')
  .max(150, 'Tên phòng gym không được vượt quá 150 ký tự');

const gymAddress = z
  .string({ required_error: 'Địa chỉ phòng gym là bắt buộc' })
  .trim()
  .min(1, 'Địa chỉ phòng gym không được để trống')
  .max(300, 'Địa chỉ phòng gym không được vượt quá 300 ký tự');

const gymDescription = z
  .string()
  .trim()
  // Hiện ở đầu mục "Chi tiết" cho khách ("Thông tin giới thiệu") — ngắn gọn, đọc lướt được.
  .max(300, 'Giới thiệu phòng gym tối đa 300 ký tự')
  .optional();

const gymCity = z
  .string()
  .trim()
  .max(100, 'Tên thành phố không được vượt quá 100 ký tự')
  .optional();

// GYM_BRANCH_FORM_SPEC.md §14 — chỉ dẫn đường đi dạng văn bản tự do (tùy chọn) bổ sung cho địa chỉ chính thức.
const gymLocationNote = z
  .string()
  .trim()
  .max(300, 'Hướng dẫn vị trí không được vượt quá 300 ký tự')
  .optional();

// N13E-01 / N11A-01 (14/11/2026): số điện thoại chi nhánh là CÔNG KHAI, vậy mà "abc" / "12" / "<script>" từng được lưu.
// Cùng quy tắc với số liên hệ onboarding và hồ sơ PT (utils/phone.util.ts). Chuỗi rỗng vẫn hợp lệ để chủ gym còn xóa
// được số. Dùng chung cho chủ gym sửa, admin sửa, payload tạo và PUT chi nhánh của hồ sơ (applicationBranchSchema suy
// ra từ gymCreateSchema).
const gymPhone = z
  .string()
  .trim()
  .max(20, 'Số điện thoại không được vượt quá 20 ký tự')
  .refine((v) => v === '' || isValidPhoneNumber(v), { message: PHONE_INVALID_MESSAGE })
  .optional();

// Chuỗi rỗng vẫn hợp lệ (và khác với "bỏ trống trường") để caller vẫn xóa được email hiện có — cùng ngữ nghĩa như trước
// khi có schema này.
const gymEmail = z
  .union([z.string().trim().email('Email không đúng định dạng').max(200), z.literal('')])
  .optional();


// Tìm phòng gym theo tỉnh/thành — denormalized từ VietnamProvince/VietnamWard bên
// user-service (không FK xuyên service, cùng quy ước `ownerId`). Nullable ở DB nên
// optional().nullable() ở đây: bỏ trống nghĩa là "không xác định chi nhánh này ở đâu".
const gymProvinceCode = z.number().int().positive().optional().nullable();
const gymWardCode = z.number().int().positive().optional().nullable();
// Toạ độ chi nhánh — trình duyệt của CHỦ GYM tự lấy khi họ bấm "Dùng vị trí hiện tại" lúc
// tạo/sửa chi nhánh. Biên độ khớp với toạ độ địa lý thật (vĩ độ ±90, kinh độ ±180).
const gymLatitude = z.number().min(-90).max(90).optional().nullable();
const gymLongitude = z.number().min(-180).max(180).optional().nullable();

// GYM_BRANCH_FORM_SPEC.md, Phase 3 — Bước 4 "Tiện nghi & Dịch vụ". Phải khớp chính xác enum Prisma `GymFacility`, giữ
// dạng mảng thường ở đây (không import enum Prisma đã generate) để file schema không phụ thuộc việc đã chạy `prisma
// generate`.
export const GYM_FACILITY_VALUES = [
  'FREE_WEIGHTS', 'CARDIO_MACHINES', 'FUNCTIONAL_TRAINING_AREA', 'GROUP_CLASSES', 'YOGA_STUDIO',
  'SWIMMING_POOL', 'PERSONAL_TRAINER', 'INBODY_SCAN', 'LOCKER_ROOM', 'SHOWER', 'SAUNA',
  'TOWEL_SERVICE', 'PARKING', 'WIFI', 'AIR_CONDITIONING', 'DRINKING_WATER', 'KIDS_AREA',
  'VENDING_MACHINE',
] as const;
const gymFacilities = z
  .array(z.enum(GYM_FACILITY_VALUES, { errorMap: () => ({ message: 'Tiện ích không hợp lệ' }) }))
  .optional();

export const gymCreateSchema = z.object({
  name: gymName,
  description: gymDescription,
  address: gymAddress,
  city: gymCity,
  phone: gymPhone,
  email: gymEmail,
  // GYM_BRANCH_FORM_SPEC.md §4/§57 — cố ý không có trường brandId. Nó từng được nhận ở đây nhưng gymService.createGym
  // không bao giờ đọc (vốn đã tự suy ra brand duy nhất của chủ) — đã gỡ để schema không thể giả vờ nhận một brand do
  // client gửi.
  provinceCode: gymProvinceCode,
  wardCode: gymWardCode,
  latitude: gymLatitude,
  longitude: gymLongitude,
  locationNote: gymLocationNote,
  facilities: gymFacilities,
});

/**
 * POST /owner/gyms (tạo nhanh trên mobile): các trường của `gymCreateSchema` cộng lựa chọn tiện ích của Listing
 * Management B3 (`amenityIds` / `proposals` / `proposalIds`). Có nhận lựa chọn rỗng hay không tùy client — xem
 * legacy-compat.service.ts. Bản thân `gymCreateSchema` vẫn là phép kiểm mà bước nộp bản nháp dùng lại.
 */
export const gymQuickCreateSchema = gymCreateSchema.extend(amenitySelectionFields);

export const gymUpdateSchema = z.object({
  name: gymName.optional(),
  description: gymDescription,
  address: gymAddress.optional(),
  city: gymCity,
  phone: gymPhone,
  email: gymEmail,
  // GYM_BRANCH_FORM_SPEC.md §51/§79/§89 — cố ý KHÔNG còn brandId ở đây. Trước đây nó cho chủ gym tách chi nhánh khỏi
  // brand hoặc chuyển sang brand khác họ sở hữu (Vòng 4 / Phase C4, trước khi bất biến một-partner-một-brand tồn tại ở
  // tầng dữ liệu). Chi nhánh nay thuộc vĩnh viễn brand duy nhất của chủ — không "Đổi brand", không chi nhánh đơn lẻ, đã
  // xác nhận với người dùng trước khi gỡ trường này. Các dòng tạo theo hành vi cũ giữ nguyên; chỉ khả năng tạo mới bị
  // gỡ.
  provinceCode: gymProvinceCode,
  wardCode: gymWardCode,
  latitude: gymLatitude,
  longitude: gymLongitude,
  // GYM_BRANCH_FORM_SPEC.md §74 — sửa tự do kể cả sau khi duyệt, không chặn theo thay đổi trọng yếu.
  locationNote: gymLocationNote,
  facilities: gymFacilities,
});

// "Quản lý gym & owner" — admin sửa trực tiếp chi nhánh. Cố ý hẹp hơn gymUpdateSchema ở trên: không có brandId — chuyển
// chi nhánh sang brand khác là thao tác lớn hơn nhiều, chưa được duyệt (route này không có phạm vi ownerId nào) so với
// điều được yêu cầu ("sửa trực tiếp thông tin chi nhánh": tên/địa chỉ/SĐT/email/mô tả).
export const gymAdminUpdateSchema = z.object({
  name: gymName.optional(),
  description: gymDescription,
  address: gymAddress.optional(),
  city: gymCity,
  phone: gymPhone,
  email: gymEmail,
  // Listing Management B2 — bắt buộc (>= 10 ký tự) khi có gửi `description` (kiểm trong gymController.updateAsAdmin);
  // nó được lưu trên revision ADMIN_DIRECT. `expectedListingVersion` tùy chọn: khi có thì phải bằng listing_version
  // hiện tại của chi nhánh (nếu không 409 LISTING_STALE).
  reason: z.string().trim().max(500, 'Lý do không được vượt quá 500 ký tự').optional(),
  expectedListingVersion: z.number().int().min(0).optional(),
});

// GYM_BRANCH_FORM_SPEC.md Phase 1 — lưu bản nháp của wizard: cố ý LỎNG về giá trị (bản nháp chưa thật; kiểm đầy đủ một
// lần khi nộp — xem gym-draft.service.ts) nhưng CHẶT về khóa, để client không nhét được cột wizard không sở hữu
// (status, ownerId, listingVersion, approvedName, ...) vào lần lưu nháp. `facilities` là lựa chọn nhãn GymFacility của
// wizard; nó được ghi vào gym_amenities, không bao giờ vào cột.
export const gymDraftUpdateSchema = z
  .object(
    {
      name: z.string().optional(),
      description: z.string().nullable().optional(),
      address: z.string().optional(),
      city: z.string().nullable().optional(),
      phone: z.string().nullable().optional(),
      email: z.string().nullable().optional(),
      provinceCode: z.number().nullable().optional(),
      wardCode: z.number().nullable().optional(),
      latitude: z.number().nullable().optional(),
      longitude: z.number().nullable().optional(),
      locationNote: z.string().nullable().optional(),
      facilities: gymFacilities,
      wizardStep: z.number().optional(),
      // Listing Management B3: bước tiện ích của wizard (`amenityIds` thắng các nhãn `facilities` cũ hơn).
      ...amenitySelectionFields,
    },
    {
      errorMap: (issue, ctx) =>
        issue.code === 'unrecognized_keys'
          ? { message: `Trường không được hỗ trợ khi lưu bản nháp: ${issue.keys.join(', ')}` }
          : { message: ctx.defaultError },
    },
  )
  .strict();

// Vòng 4 / Phase C3 — công tắc mở/đóng của chủ gym. `reason` do tầng service bắt buộc với
// TEMPORARILY_CLOSED/PERMANENTLY_CLOSED (không ép ở đây vì phụ thuộc trạng thái đích được chọn — xem
// gymService.setOperationalStatus).
export const gymOperationalStatusSchema = z.object({
  operationalStatus: z.enum(['OPEN', 'TEMPORARILY_CLOSED', 'PERMANENTLY_CLOSED'], {
    errorMap: () => ({ message: 'Trạng thái hoạt động không hợp lệ' }),
  }),
  reason: z.string().trim().max(500, 'Lý do không được vượt quá 500 ký tự').optional(),
  /// GYM_MANAGEMENT master spec §61 — ngày dự kiến mở lại, chỉ có ý nghĩa khi
  /// operationalStatus là TEMPORARILY_CLOSED; bị bỏ qua ở service nếu gửi kèm target khác.
  expectedReopenAt: z.coerce.date().optional(),
});
