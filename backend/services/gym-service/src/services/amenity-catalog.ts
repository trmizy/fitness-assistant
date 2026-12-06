/**
 * Listing Management, Phase B1 — các hằng số phía code của danh mục tiện ích.
 *
 * `SYSTEM_AMENITY_SEEDS` là MỘT mô tả của 18 dòng SYSTEM mà migration `*_amenity_catalog_listing_revisions` chèn (mỗi
 * giá trị enum `GymFacility` một dòng, slug = nhãn enum nguyên văn). SQL migration viết tay, nên
 * `amenity-facility-contract.test.ts` là thứ giữ file này, enum Prisma, các dòng seed của migration và các bảng
 * FACILITY_LABEL của web/mobile không lệch nhau.
 *
 * ⚠ `category`, `iconKey` và `sortOrder` của các seed này là lựa chọn TẠM (plan cố định bốn nhóm và nói "icon từ
 * allowlist ~30 khóa" nhưng không gán cho 18 dòng) — xem báo cáo Phase B1, mục "QUESTIONS FOR NGÀI".
 */

export const AMENITY_CATEGORIES = ['FACILITY', 'TRAINING_ZONE', 'SERVICE', 'RECOVERY'] as const;
export type AmenityCategoryValue = (typeof AMENITY_CATEGORIES)[number];

export interface SystemAmenitySeed {
  /** Đúng nhãn enum `GymFacility`. */
  slug: string;
  /** Tên hiển thị tiếng Việt — cùng văn bản với FACILITY_LABEL trên web và mobile. */
  name: string;
  category: AmenityCategoryValue;
  iconKey: string;
  sortOrder: number;
}

export const SYSTEM_AMENITY_SEEDS: readonly SystemAmenitySeed[] = [
  { slug: 'FREE_WEIGHTS', name: 'Tạ tự do', category: 'TRAINING_ZONE', iconKey: 'dumbbell', sortOrder: 10 },
  { slug: 'CARDIO_MACHINES', name: 'Máy cardio', category: 'TRAINING_ZONE', iconKey: 'heart-pulse', sortOrder: 20 },
  { slug: 'FUNCTIONAL_TRAINING_AREA', name: 'Khu tập functional', category: 'TRAINING_ZONE', iconKey: 'activity', sortOrder: 30 },
  { slug: 'GROUP_CLASSES', name: 'Lớp tập nhóm', category: 'SERVICE', iconKey: 'users', sortOrder: 40 },
  { slug: 'YOGA_STUDIO', name: 'Phòng Yoga', category: 'TRAINING_ZONE', iconKey: 'flower', sortOrder: 50 },
  { slug: 'SWIMMING_POOL', name: 'Hồ bơi', category: 'TRAINING_ZONE', iconKey: 'waves', sortOrder: 60 },
  { slug: 'PERSONAL_TRAINER', name: 'Huấn luyện viên cá nhân', category: 'SERVICE', iconKey: 'user-check', sortOrder: 70 },
  { slug: 'INBODY_SCAN', name: 'Máy đo InBody', category: 'SERVICE', iconKey: 'scan-line', sortOrder: 80 },
  { slug: 'LOCKER_ROOM', name: 'Phòng thay đồ / tủ khoá', category: 'FACILITY', iconKey: 'lock', sortOrder: 90 },
  { slug: 'SHOWER', name: 'Phòng tắm', category: 'FACILITY', iconKey: 'shower-head', sortOrder: 100 },
  { slug: 'SAUNA', name: 'Xông hơi', category: 'RECOVERY', iconKey: 'flame', sortOrder: 110 },
  { slug: 'TOWEL_SERVICE', name: 'Dịch vụ khăn tắm', category: 'SERVICE', iconKey: 'shirt', sortOrder: 120 },
  { slug: 'PARKING', name: 'Bãi đỗ xe', category: 'FACILITY', iconKey: 'car', sortOrder: 130 },
  { slug: 'WIFI', name: 'Wifi miễn phí', category: 'FACILITY', iconKey: 'wifi', sortOrder: 140 },
  { slug: 'AIR_CONDITIONING', name: 'Máy lạnh', category: 'FACILITY', iconKey: 'snowflake', sortOrder: 150 },
  { slug: 'DRINKING_WATER', name: 'Nước uống miễn phí', category: 'FACILITY', iconKey: 'droplets', sortOrder: 160 },
  { slug: 'KIDS_AREA', name: 'Khu vui chơi trẻ em', category: 'FACILITY', iconKey: 'baby', sortOrder: 170 },
  { slug: 'VENDING_MACHINE', name: 'Máy bán hàng tự động', category: 'SERVICE', iconKey: 'cup-soda', sortOrder: 180 },
] as const;

/** Mỗi giá trị enum `GymFacility` một slug — test hợp đồng so sánh nó với enum Prisma. */
export const SYSTEM_AMENITY_SLUGS: readonly string[] = SYSTEM_AMENITY_SEEDS.map((s) => s.slug);

/**
 * Allowlist icon (AMENITY_ICON_KEYS, 30 khóa) mà admin được chọn cho một tiện ích trong danh mục; web và mobile ánh xạ
 * mỗi khóa sang bộ icon riêng. 18 khóa đầu là các khóa mà dòng SYSTEM dùng; 12 khóa sau là bổ sung dùng chung (Phase B2
 * follow-up). Mỗi khóa là một tên icon lucide (đã kiểm với lucide-react-native 1.47, bộ mà mobile phát hành).
 */
export const AMENITY_ICON_KEYS: readonly string[] = [
  ...SYSTEM_AMENITY_SEEDS.map((s) => s.iconKey),
  'bike',
  'coffee',
  'sparkles',
  'sun',
  'music',
  'star',
  'footprints',
  'trophy',
  'timer',
  'zap',
  'medal',
  'utensils',
];

/**
 * Dạng chuẩn của tên tiện ích cho cột unique `name_normalized`: tách Unicode, bỏ dấu (đ → d), chữ thường, gộp khoảng
 * trắng. "Phòng boxing" và "phong BOXING" chuẩn hóa ra cùng một chuỗi. Các dòng seed của migration mang giá trị do hàm
 * này sinh ra (test hợp đồng suy ra lại chúng).
 */
export function normalizeAmenityName(name: string): string {
  return name
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}
