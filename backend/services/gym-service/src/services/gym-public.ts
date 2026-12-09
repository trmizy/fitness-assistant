import type { Request, Response } from 'express';
import type { Prisma } from '../generated/prisma';
import { prisma } from '../repositories/prisma';
import { partnerGuard } from './partner-guard.service';

/**
 * Listing Management, Phase B1 — MỘT quy tắc hiển thị công khai của chi nhánh, và MỘT DTO chi nhánh công khai.
 *
 * Chi nhánh hiển thị công khai khi TẤT CẢ đều đúng:
 *   1. status = APPROVED (admin duyệt) và operationalStatus = OPEN (công tắc của chính chủ gym) — chi nhánh đóng tạm hay vĩnh viễn vẫn bị ẩn, đúng như trước giai đoạn này;
 *   2. chủ của nó không bị ẩn khỏi khám phá công khai (partnerGuard.hiddenFromPublicOwnerUserIds: partner SUSPENDED / TERMINATED).
 *
 * Mọi lần đọc công khai đều qua `gymPublicWhere()`: GET /gyms, GET /gyms/:id, GET /gyms/:gymId/plans|trainers|reviews,
 * GET /pt/:ptUserId/gyms, GET /media/gym-photos/:photoId và GET /uploads/gym-photos/:file. Chi nhánh không hiển thị thì
 * tất cả đều trả 404 — tra theo id không né được bộ lọc của danh sách.
 */
export async function gymPublicWhere(): Promise<Prisma.GymWhereInput> {
  const hiddenOwnerIds = await partnerGuard.hiddenFromPublicOwnerUserIds();
  return {
    status: 'APPROVED',
    operationalStatus: 'OPEN',
    ...(hiddenOwnerIds.length > 0 ? { ownerId: { notIn: hiddenOwnerIds } } : {}),
  };
}

/**
 * B43 — quy tắc hiển thị CHỈ của trang CHI TIẾT (GET /gyms/:id): như gymPublicWhere() nhưng chi nhánh
 * TEMPORARILY_CLOSED vẫn vào được bằng link trực tiếp, để hội viên hay khách thấy "tạm đóng cửa" (kèm lý do và ngày dự
 * kiến mở lại nếu có) thay vì "không tìm thấy". Đóng vĩnh viễn, chưa duyệt và chi nhánh của partner bị ẩn vẫn là 404.
 * DANH SÁCH (GET /gyms) và mọi tài nguyên con (trainers, reviews, photos) giữ quy tắc chặt ở trên; GET /gyms/:id/plans
 * của chi nhánh đóng tạm trả 200 KHÔNG có gói + trạng thái đóng (C2-03, findTemporarilyClosedDetailGym), và mua gói hay
 * check-in vẫn bị chặn khi chi nhánh còn đóng.
 */
export async function gymDetailWhere(): Promise<Prisma.GymWhereInput> {
  const where = await gymPublicWhere();
  return { ...where, operationalStatus: { in: ['OPEN', 'TEMPORARILY_CLOSED'] } };
}

export async function isGymPubliclyVisible(gymId: string): Promise<boolean> {
  const where = await gymPublicWhere();
  const row = await prisma.gym.findFirst({ where: { AND: [{ id: gymId }, where] }, select: { id: true } });
  return row !== null;
}

/**
 * N15C-06: ẢNH của chi nhánh này có được phục vụ cho bất kỳ ai không? Cùng tập với trang chi tiết (gymDetailWhere): chi
 * nhánh hiển thị công khai, hoặc chi nhánh APPROVED chỉ đóng TẠM THỜI — nó vẫn là gym thật, và trang link trực tiếp (lý
 * do + ngày mở lại) nếu không sẽ hiện ảnh hỏng. Chưa duyệt, bị admin khóa-và-ẩn và đóng vĩnh viễn thì vẫn ẩn.
 */
export async function isGymPhotoVisible(gymId: string): Promise<boolean> {
  const where = await gymDetailWhere();
  const row = await prisma.gym.findFirst({ where: { AND: [{ id: gymId }, where] }, select: { id: true } });
  return row !== null;
}

/**
 * C2-03: trạng thái đóng của chi nhánh mà trang CHI TIẾT vào được (gymDetailWhere) nhưng không công khai chặt — tức chi
 * nhánh TEMPORARILY_CLOSED. null khi chi nhánh OPEN (dùng đường thường) hoặc không vào được (404).
 */
export async function findTemporarilyClosedDetailGym(gymId: string) {
  const where = await gymDetailWhere();
  const row = await prisma.gym.findFirst({
    where: { AND: [{ id: gymId }, where] },
    select: { id: true, operationalStatus: true, closureReason: true, expectedReopenAt: true },
  });
  return row && row.operationalStatus === 'TEMPORARILY_CLOSED' ? row : null;
}

/** JSON 404 cho route công khai mà chi nhánh không hiển thị (hoặc không tồn tại) — hai trường hợp cố ý không phân biệt được. */
export function sendGymNotFound(res: Response): void {
  res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Không tìm thấy phòng gym' } });
}

/** Guard cho route công khai: trả 404 và false khi chi nhánh trong `:gymId` không hiển thị công khai. */
export async function requirePubliclyVisibleGym(req: Request, res: Response, param = 'gymId'): Promise<boolean> {
  if (await isGymPubliclyVisible(req.params[param])) return true;
  sendGymNotFound(res);
  return false;
}

// ── Dòng nguồn đã xuất bản (client thấy được) ──

/**
 * URL ổn định của một ảnh chi nhánh ĐÃ XUẤT BẢN. Route media redirect / stream ở mỗi request, nên URL này không bao giờ
 * hết hạn với người xem (<img> hay expo-image cache được) trong khi byte phía sau vẫn nằm sau phép kiểm hiển thị.
 */
export function gymPhotoMediaUrl(photoId: string): string {
  return `/media/gym-photos/${photoId}`;
}

/** Thứ tự đọc của thư viện ảnh: bìa trước, rồi (sort_order, created_at, id). */
const PUBLISHED_PHOTO_ORDER: Prisma.GymPhotoOrderByWithRelationInput[] = [
  { isCover: 'desc' },
  { sortOrder: 'asc' },
  { createdAt: 'asc' },
  { id: 'asc' },
];

const publishedAmenities = {
  where: { amenity: { status: 'ACTIVE' as const } },
  include: { amenity: true },
  orderBy: [{ amenity: { sortOrder: 'asc' as const } }, { amenity: { name: 'asc' as const } }],
};

const LIST_INCLUDE = {
  brand: true,
  amenities: publishedAmenities,
  // Danh sách chỉ cần ảnh bìa: ảnh đầu tiên theo thứ tự đọc, chỉ PUBLISHED.
  photos: { where: { status: 'PUBLISHED' as const }, orderBy: PUBLISHED_PHOTO_ORDER, take: 1 },
} satisfies Prisma.GymInclude;

const DETAIL_INCLUDE = {
  brand: true,
  amenities: publishedAmenities,
  photos: { where: { status: 'PUBLISHED' as const }, orderBy: PUBLISHED_PHOTO_ORDER },
} satisfies Prisma.GymInclude;

declare const publishedBrand: unique symbol;
/**
 * Một dòng chi nhánh đọc qua repository CÔNG KHAI bên dưới: lọc bởi `gymPublicWhere()`, chỉ có tiện ích ACTIVE và chỉ
 * ảnh PUBLISHED. `toPublicGymDto` không nhận gì khác, nên revision, bản nháp hay ảnh STAGED không thể lọt vào response
 * công khai do nhầm — đơn giản là không có cách đưa chúng cho mapper.
 */
export type PublishedGymSource = Prisma.GymGetPayload<{ include: typeof DETAIL_INCLUDE }> & { readonly [publishedBrand]: true };
export type PublishedGymListSource = Prisma.GymGetPayload<{ include: typeof LIST_INCLUDE }> & { readonly [publishedBrand]: true };

export const gymPublicRepository = {
  /**
   * Mới nhất trước, y như `findApproved` trước đó (id desc chỉ phá hòa createdAt, nên ranh giới trang ổn định). `page`
   * được áp ở DB (take/skip); không có thì trả cả danh sách, như trước.
   */
  async findPublishedList(page?: { limit: number; offset: number }): Promise<PublishedGymListSource[]> {
    const where = await gymPublicWhere();
    const rows = await prisma.gym.findMany({
      where,
      include: LIST_INCLUDE,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      ...(page ? { take: page.limit, skip: page.offset } : {}),
    });
    return rows as PublishedGymListSource[];
  },

  /** Tra cứu cho trang chi tiết: chi nhánh OPEN hoặc TEMPORARILY_CLOSED (B43), xem gymDetailWhere(). */
  async findPublishedById(id: string): Promise<PublishedGymSource | null> {
    const where = await gymDetailWhere();
    const row = await prisma.gym.findFirst({ where: { AND: [{ id }, where] }, include: DETAIL_INCLUDE });
    return row as PublishedGymSource | null;
  },

  /** Nạp dữ liệu theo thứ tự cho POST /gyms/search: giữ nguyên thứ tự mảng id mà SQL của caller đã sắp. */
  async findPublishedByIds(ids: string[]): Promise<PublishedGymListSource[]> {
    if (ids.length === 0) return [];
    const where = await gymPublicWhere();
    const rows = await prisma.gym.findMany({
      where: { AND: [{ id: { in: ids } }, where] },
      include: LIST_INCLUDE,
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    return ids.map((id) => byId.get(id)).filter((r): r is NonNullable<typeof r> => Boolean(r)) as PublishedGymListSource[];
  },

  /** Mọi chi nhánh hiển thị công khai của một brand (cho bản đồ chi nhánh của brand). */
  async findPublishedBranchesOfBrand(brandId: string) {
    const where = await gymPublicWhere();
    return prisma.gym.findMany({
      where: { AND: [{ brandId }, where] },
      select: { id: true, name: true, approvedName: true, address: true, approvedAddress: true, latitude: true, longitude: true, operationalStatus: true },
      orderBy: { createdAt: 'asc' },
    });
  },
};

// ── DTO ────────────────────────────────────────────────────────────────────────────────────

export interface PublicAmenityDto {
  slug: string;
  name: string;
  category: string;
  iconKey: string;
}

export interface PublicBrandDto {
  id: string;
  name: string;
  approvedName: string | null;
  description: string | null;
  facebookUrl: string | null;
  instagramUrl: string | null;
  tiktokUrl: string | null;
  youtubeUrl: string | null;
  logoUrl?: string | null;
}

export interface PublicGymPhotoDto {
  id: string;
  category: string | null;
  isCover: boolean;
  url: string;
}

/** Cách trình bày MỘT tiện ích — dùng chung cho DTO công khai và bản xem trước của chủ gym/admin, để bản xem trước TRÔNG giống tin đăng thật. */
export function toPublicAmenityDto(a: { slug: string; name: string; category: string; iconKey: string }): PublicAmenityDto {
  return { slug: a.slug, name: a.name, category: a.category, iconKey: a.iconKey };
}

/**
 * Allowlist những gì client được thấy về một chi nhánh. Thứ không liệt kê ở đây thì KHÔNG công khai — đặc biệt lớp kiểm
 * duyệt (pendingName / pendingAddress / pendingNameNote / pendingAddressNote / changesRequested*), các cột chủ và audit
 * (ownerId, closedBy, wizardStep, closedAt, reopenedAt), các cột kế toán tin đăng/compat, và mọi cột brand ngoài những
 * cột bên dưới (pendingName, logoKey, ownerId, ...).
 *
 * `facilities` chỉ được giữ làm bản phản chiếu cho app cài trước khi có danh mục tiện ích; client mới đọc `amenities`.
 */
export function toPublicGymDto(
  g: PublishedGymSource | PublishedGymListSource,
  extra: { brandLogoUrl?: string | null } = {},
) {
  const brand = g.brand;
  const cover = g.photos[0];
  return {
    id: g.id,
    brandId: g.brandId,
    // Tên/địa chỉ đã được kiểm duyệt thay cho giá trị làm việc thô của chủ gym ở mọi bề mặt công khai.
    name: g.approvedName ?? g.name,
    approvedName: g.approvedName,
    address: g.approvedAddress ?? g.address,
    approvedAddress: g.approvedAddress,
    description: g.description,
    city: g.city,
    provinceCode: g.provinceCode,
    wardCode: g.wardCode,
    latitude: g.latitude,
    longitude: g.longitude,
    locationNote: g.locationNote,
    phone: g.phone,
    email: g.email,
    status: g.status,
    operationalStatus: g.operationalStatus,
    closureReason: g.closureReason,
    expectedReopenAt: g.expectedReopenAt,
    createdAt: g.createdAt,
    updatedAt: g.updatedAt,
    facilities: g.facilities,
    amenities: g.amenities.map((ga) => toPublicAmenityDto(ga.amenity)),
    coverPhotoUrl: cover ? gymPhotoMediaUrl(cover.id) : null,
    brand: brand
      ? ({
          id: brand.id,
          name: brand.approvedName ?? brand.name,
          approvedName: brand.approvedName,
          description: brand.description,
          facebookUrl: brand.facebookUrl,
          instagramUrl: brand.instagramUrl,
          tiktokUrl: brand.tiktokUrl,
          youtubeUrl: brand.youtubeUrl,
          ...(extra.brandLogoUrl !== undefined ? { logoUrl: extra.brandLogoUrl } : {}),
        } satisfies PublicBrandDto)
      : null,
  };
}

/** Thư viện ảnh của trang chi tiết: chỉ ảnh PUBLISHED (kiểu nguồn đảm bảo), URL ổn định, thứ tự đọc. */
export function toPublicGymPhotos(g: PublishedGymSource): PublicGymPhotoDto[] {
  return g.photos.map((p) => ({ id: p.id, category: p.category, isCover: p.isCover, url: gymPhotoMediaUrl(p.id) }));
}

export interface PublicOperatingHoursDto {
  day: 'MONDAY' | 'TUESDAY' | 'WEDNESDAY' | 'THURSDAY' | 'FRIDAY' | 'SATURDAY' | 'SUNDAY';
  type: 'OPEN' | 'CLOSED' | 'ALL_DAY';
  openMinute: number | null;
  closeMinute: number | null;
}

const WEEK_ORDER: PublicOperatingHoursDto['day'][] = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'];

/**
 * Giờ mở cửa chủ gym nhập trong wizard, định dạng cho trang chi tiết CÔNG KHAI (không id, không timestamp). Chi nhánh
 * chưa từng lưu dòng nào (cũ / seed) trả [] — "chưa biết giờ", KHÔNG phải bảy ngày đóng cửa — để client ẩn mục này thay
 * vì khẳng định gym đóng cả tuần. Ngày nào thiếu trong một bộ không đủ được điền là CLOSED; kết quả luôn từ Thứ Hai đến
 * Chủ Nhật.
 */
export function toPublicOperatingHours(
  rows: { day: string; type: string; openMinute: number | null; closeMinute: number | null }[],
): PublicOperatingHoursDto[] {
  if (!rows.length) return [];
  const byDay = new Map(rows.map((r) => [r.day, r]));
  return WEEK_ORDER.map((day) => {
    const r = byDay.get(day);
    if (!r || (r.type !== 'OPEN' && r.type !== 'ALL_DAY')) return { day, type: 'CLOSED' as const, openMinute: null, closeMinute: null };
    if (r.type === 'ALL_DAY') return { day, type: 'ALL_DAY' as const, openMinute: null, closeMinute: null };
    return { day, type: 'OPEN' as const, openMinute: r.openMinute, closeMinute: r.closeMinute };
  });
}

export interface PublicBrandBranchDto {
  id: string;
  name: string;
  address: string;
  latitude: number | null;
  longitude: number | null;
  isOpen: boolean;
  isTemporarilyClosed: boolean;
  /** Cùng hình dạng với `operatingHours` cấp cao nhất của trang chi tiết; [] = chưa có dữ liệu. */
  operatingHours: PublicOperatingHoursDto[];
}

/**
 * Một chi nhánh trong `brandBranches` của trang chi tiết công khai: toạ độ + trạng thái mở cửa + giờ mở cửa của CHÍNH
 * chi nhánh đó. `isOpen` / `isTemporarilyClosed` dùng cùng quy tắc với cờ cấp cao nhất của chi nhánh đang xem.
 */
export function toPublicBrandBranchDto(
  b: {
    id: string; name: string; approvedName: string | null; address: string; approvedAddress: string | null;
    latitude: number | null; longitude: number | null; operationalStatus: string;
  },
  hoursRows: Parameters<typeof toPublicOperatingHours>[0],
): PublicBrandBranchDto {
  return {
    id: b.id,
    name: b.approvedName ?? b.name,
    address: b.approvedAddress ?? b.address,
    latitude: b.latitude,
    longitude: b.longitude,
    isOpen: b.operationalStatus === 'OPEN',
    isTemporarilyClosed: b.operationalStatus === 'TEMPORARILY_CLOSED',
    operatingHours: toPublicOperatingHours(hoursRows),
  };
}
