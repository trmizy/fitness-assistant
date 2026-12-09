/**
 * CL-09's pure parts: the gym directory, a brand's membership plans, and what the client already
 * holds.
 *
 * The rules here are the ones `02-luong-hoi-vien-phong-gym.md` and gym-service agree on, and they
 * are not presentation choices:
 *
 *  - a gym has TWO independent status axes — approval (`status`) and operation
 *    (`operationalStatus`). Both must pass before anything may be sold, and the webhook re-checks
 *    them again at activation (a gym that closes mid-checkout lands the membership in
 *    PENDING_ISSUE). A screen that reads only one axis will happily sell a membership at a gym
 *    that is closed;
 *  - plans belong to the BRAND, not the branch — the one-owner-one-brand invariant. Buying is still
 *    done at a branch, which is why the purchase call takes both;
 *  - a plan is only purchasable while ACTIVE **and** inside its sale window; both dates null (the
 *    common case) means always on sale.
 */

import { isInVietnam } from "../../utils/geo";
import type { HoursDay } from "./gymHours";

export type GymRow = {
  id: string;
  brandId: string;
  brandName: string;
  name: string;
  city: string | null;
  address: string | null;
  description: string | null;
  /** Legacy mirror of the amenities (enum codes) — kept for old payloads; read `amenities`. */
  facilities: string[];
  /** Listing Management: the branch's ACTIVE amenities as the server publishes them (slug, name, category, iconKey). */
  amenities: PublicAmenity[];
  /** The cover photo (a /media/gym-photos/:id path), or null. */
  coverPhotoUrl: string | null;
  rating: number | null;
  reviewCount: number;
  fromPrice: number | null;
  /** `POST /gyms/search` only: km from the viewer's point (GPS or ward centre); null / absent when the server gave none. */
  distanceKm?: number | null;
  status: string;
  operationalStatus: string;
  closureReason: string | null;
  expectedReopenAt: string | null;
  phone: string | null;
  // ── Chi tiết (GET /gyms/:id) — thêm 21/9, CL-09 vá theo web (xem MOBILE_MIGRATION_MANIFEST.md) ──
  email: string | null;
  locationNote: string | null;
  provinceCode: number | null;
  wardCode: number | null;
  latitude: number | null;
  longitude: number | null;
  brandDescription: string | null;
  brandLogoUrl: string | null;
  socials: Partial<Record<SocialKey, string>>;
  /** Ảnh cơ sở đã duyệt (link ký tạm, bìa trước) — chỉ có ở chi tiết. */
  photos: GymPhoto[];
  /** Mọi chi nhánh đang mở của cùng thương hiệu (kể cả chi nhánh này) — cho bản đồ/danh sách chi nhánh. */
  brandBranches: BranchPin[];
};

export type PublicAmenity = { slug: string; name: string; category: string; iconKey: string };
export type SocialKey = "facebookUrl" | "instagramUrl" | "tiktokUrl" | "youtubeUrl";
export type GymPhoto = { id: string; url: string; category: string | null };
export type BranchPin = {
  id: string;
  name: string;
  address: string;
  latitude: number | null;
  longitude: number | null;
  /** Server-computed "open now" (gym-service). Optional: absent on an older backend. Not used for the map badge — see branchMapModel. */
  isOpen?: boolean;
  isTemporarilyClosed?: boolean;
  /** Same 7-row shape as the gym's own `operatingHours` (GET /gyms/:id); [] / absent = no data. */
  operatingHours?: HoursDay[];
};

function text(value: any): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function normalizeGym(raw: any): GymRow {
  return {
    id: String(raw?.id ?? ""),
    brandId: String(raw?.brandId ?? raw?.brand?.id ?? ""),
    // `approvedName` is what the public may see; `name` can hold an edit still awaiting approval.
    brandName: String(raw?.brand?.approvedName ?? raw?.brand?.name ?? "Thương hiệu"),
    name: String(raw?.approvedName ?? raw?.name ?? "Phòng gym"),
    city: text(raw?.city),
    address: text(raw?.approvedAddress ?? raw?.address),
    description: text(raw?.description),
    facilities: Array.isArray(raw?.facilities) ? raw.facilities.map((f: any) => String(f)) : [],
    amenities: normalizeAmenities(raw),
    coverPhotoUrl: text(raw?.coverPhotoUrl),
    rating: typeof raw?.averageRating === "number" && raw.averageRating > 0 ? raw.averageRating : null,
    reviewCount: Number(raw?.reviewCount) || 0,
    fromPrice: raw?.fromPrice != null ? Number(raw.fromPrice) : null,
    distanceKm: typeof raw?.distanceKm === "number" && Number.isFinite(raw.distanceKm) ? raw.distanceKm : null,
    status: String(raw?.status ?? ""),
    operationalStatus: String(raw?.operationalStatus ?? (raw?.isTemporarilyClosed === true ? "TEMPORARILY_CLOSED" : "")),
    closureReason: text(raw?.closureReason),
    expectedReopenAt: raw?.expectedReopenAt ?? null,
    phone: text(raw?.phone),
    email: text(raw?.email),
    locationNote: text(raw?.locationNote),
    provinceCode: num(raw?.provinceCode),
    wardCode: num(raw?.wardCode),
    latitude: num(raw?.latitude),
    longitude: num(raw?.longitude),
    brandDescription: text(raw?.brand?.description),
    brandLogoUrl: text(raw?.brand?.logoUrl),
    socials: Object.fromEntries(
      SOCIALS.map((s) => [s.key, text(raw?.brand?.[s.key])]).filter(([, v]) => v),
    ) as Partial<Record<SocialKey, string>>,
    photos: Array.isArray(raw?.photos)
      ? raw.photos
          .filter((p: any) => text(p?.url))
          .map((p: any) => ({ id: String(p.id), url: String(p.url), category: text(p.category) }))
      : [],
    brandBranches: Array.isArray(raw?.brandBranches)
      ? raw.brandBranches.map((b: any) => ({
          id: String(b.id),
          name: String(b.name ?? ""),
          address: String(b.address ?? ""),
          latitude: num(b.latitude),
          longitude: num(b.longitude),
          ...(typeof b.isOpen === "boolean" ? { isOpen: b.isOpen } : {}),
          ...(typeof b.isTemporarilyClosed === "boolean" ? { isTemporarilyClosed: b.isTemporarilyClosed } : {}),
          ...(Array.isArray(b.operatingHours) ? { operatingHours: b.operatingHours as HoursDay[] } : {}),
        }))
      : [],
  };
}

/**
 * The public amenities of a gym (gym-public.ts#toPublicAmenityDto: slug, name, category, iconKey). Only when the server did
 * not send `amenities` at all (an older gateway / cached answer) are the `facilities` enum codes turned into amenities, from the
 * 18 SYSTEM amenities' own names / categories / icons. An empty `amenities` array is an answer: no amenities, no fallback.
 */
export function normalizeAmenities(raw: any): PublicAmenity[] {
  if (Array.isArray(raw?.amenities)) {
    return raw.amenities
      .filter((a: any) => a && typeof a.name === "string" && a.name.trim())
      .map((a: any) => ({ slug: String(a.slug ?? a.name), name: a.name.trim(), category: String(a.category ?? ""), iconKey: String(a.iconKey ?? "") }));
  }
  const codes: string[] = Array.isArray(raw?.facilities) ? raw.facilities.map((f: any) => String(f)) : [];
  return codes.flatMap((c) => (SYSTEM_AMENITY_FALLBACK[c] ? [{ slug: c, ...SYSTEM_AMENITY_FALLBACK[c] }] : []));
}

/** Mirror of the 18 SYSTEM rows of gym-service amenity-catalog.ts (name / category / icon) — used ONLY by the `facilities` fallback. */
export const SYSTEM_AMENITY_FALLBACK: Record<string, Omit<PublicAmenity, "slug">> = {
  FREE_WEIGHTS: { name: "Tạ tự do", category: "TRAINING_ZONE", iconKey: "dumbbell" },
  CARDIO_MACHINES: { name: "Máy cardio", category: "TRAINING_ZONE", iconKey: "heart-pulse" },
  FUNCTIONAL_TRAINING_AREA: { name: "Khu tập functional", category: "TRAINING_ZONE", iconKey: "activity" },
  GROUP_CLASSES: { name: "Lớp tập nhóm", category: "SERVICE", iconKey: "users" },
  YOGA_STUDIO: { name: "Phòng Yoga", category: "TRAINING_ZONE", iconKey: "flower" },
  SWIMMING_POOL: { name: "Hồ bơi", category: "TRAINING_ZONE", iconKey: "waves" },
  PERSONAL_TRAINER: { name: "Huấn luyện viên cá nhân", category: "SERVICE", iconKey: "user-check" },
  INBODY_SCAN: { name: "Máy đo InBody", category: "SERVICE", iconKey: "scan-line" },
  LOCKER_ROOM: { name: "Phòng thay đồ / tủ khoá", category: "FACILITY", iconKey: "lock" },
  SHOWER: { name: "Phòng tắm", category: "FACILITY", iconKey: "shower-head" },
  SAUNA: { name: "Xông hơi", category: "RECOVERY", iconKey: "flame" },
  TOWEL_SERVICE: { name: "Dịch vụ khăn tắm", category: "SERVICE", iconKey: "shirt" },
  PARKING: { name: "Bãi đỗ xe", category: "FACILITY", iconKey: "car" },
  WIFI: { name: "Wifi miễn phí", category: "FACILITY", iconKey: "wifi" },
  AIR_CONDITIONING: { name: "Máy lạnh", category: "FACILITY", iconKey: "snowflake" },
  DRINKING_WATER: { name: "Nước uống miễn phí", category: "FACILITY", iconKey: "droplets" },
  KIDS_AREA: { name: "Khu vui chơi trẻ em", category: "FACILITY", iconKey: "baby" },
  VENDING_MACHINE: { name: "Máy bán hàng tự động", category: "SERVICE", iconKey: "cup-soda" },
};

/** A public gym route answered 404: the branch is not (or no longer) publicly visible — hidden, closed or gone. */
export function isGymGone(error: unknown): boolean {
  return (error as any)?.response?.status === 404;
}

/** The chips a directory card shows: the first `max` amenities and how many more there are. */
export function amenityChips(gym: Pick<GymRow, "amenities">, max = 4): { shown: PublicAmenity[]; more: number } {
  return { shown: gym.amenities.slice(0, max), more: Math.max(0, gym.amenities.length - max) };
}

function num(value: any): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Giới hạn "Thông tin giới thiệu" — trùng ABOUT_MAX của web và giới hạn ở gym-service. */
export const ABOUT_MAX = 300;

/**
 * "Thông tin giới thiệu": của chi nhánh, chưa có thì của thương hiệu. Dữ liệu cũ dài hơn giới hạn
 * (trước khi có giới hạn) được cắt ở khoảng trắng gần nhất + "…" — cùng quy tắc với web.
 */
export function aboutText(gym: Pick<GymRow, "description" | "brandDescription">): string | null {
  const raw = (gym.description || gym.brandDescription || "").trim();
  if (!raw) return null;
  if (raw.length <= ABOUT_MAX) return raw;
  const cut = raw.slice(0, ABOUT_MAX);
  const space = cut.lastIndexOf(" ");
  return `${(space > ABOUT_MAX - 40 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

const ADMIN_PREFIX = /^(tinh|thanh pho|tp|xa|phuong|thi tran|quan|huyen)\s+/;
/** Lowercase, no diacritics, punctuation -> single spaces: "Xã Tân Hội," and "xa tan hoi" compare equal. */
const fold = (v: string) =>
  v
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/đ/gi, "d")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/** Does `haystack` already name (a bare numeric ward such as "Phường 1" needs the full name: "Số 1 Nguyễn Huệ" does not name it) this ward/province — with or without its "Xã/Phường/Tỉnh/Thành phố" prefix? */
function alreadyNames(haystack: string, part: string): boolean {
  const h = ` ${fold(haystack)} `;
  const full = fold(part);
  if (!full) return true;
  const bare = full.replace(ADMIN_PREFIX, "");
  return h.includes(` ${full} `) || (/[a-z]{3}/.test(bare) && h.includes(` ${bare} `));
}

/**
 * Số nhà/đường + phường/xã + tỉnh/thành (tên tra từ mã; thiếu tên tỉnh thì dùng `city` cũ).
 *
 * N15M-13: nhiều chi nhánh đã lưu địa chỉ ĐẦY ĐỦ ("..., Xã Tân Hội, Tỉnh An Giang") trong dòng `address`, nên nối thêm
 * phường/xã + tỉnh lại in hai lần. Phần nào dòng địa chỉ đã có thì bỏ; đoạn lặp liền nhau trong chính dòng địa chỉ cũng bỏ.
 */
export function fullAddress(
  gym: Pick<GymRow, "address" | "city">,
  names: { ward?: string | null; province?: string | null },
): string {
  const street = (gym.address ?? "").trim();
  const parts = street ? [street] : [];
  for (const extra of [names.ward, names.province ?? gym.city]) {
    if (extra && !alreadyNames(parts.join(", "), extra)) parts.push(extra.trim());
  }
  const seen = new Set<string>();
  return parts
    .join(", ")
    .split(",")
    .map((seg) => seg.trim())
    .filter((seg) => {
      const key = fold(seg);
      if (!key) return false;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .join(", ");
}

/** Mở Google Maps chỉ đường tới toạ độ chi nhánh (app Maps nếu có, không thì trình duyệt). */
export function directionsUrl(gym: Pick<GymRow, "latitude" | "longitude">): string | null {
  return isInVietnam(gym.latitude, gym.longitude)
    ? `https://www.google.com/maps/dir/?api=1&destination=${gym.latitude},${gym.longitude}`
    : null;
}

export const SOCIALS: { key: SocialKey; label: string }[] = [
  { key: "facebookUrl", label: "Facebook" },
  { key: "instagramUrl", label: "Instagram" },
  { key: "tiktokUrl", label: "TikTok" },
  { key: "youtubeUrl", label: "YouTube" },
];

/** Chỉ link https — server đã kiểm tên miền từng mạng, đây là chốt cuối trước khi mở link ngoài. */
export function socialLinks(gym: Pick<GymRow, "socials">): { key: SocialKey; label: string; url: string }[] {
  return SOCIALS.filter((s) => gym.socials[s.key]?.startsWith("https://")).map((s) => ({
    ...s,
    url: gym.socials[s.key]!,
  }));
}

export const PHOTO_CATEGORY_LABEL: Record<string, string> = {
  EXTERIOR: "Mặt tiền",
  MAIN_TRAINING_AREA: "Khu tập chính",
  EQUIPMENT: "Trang thiết bị",
  CARDIO: "Khu cardio",
  CHANGING_ROOM: "Phòng thay đồ",
  AMENITIES: "Tiện ích",
  OTHER: "Khác",
};

export function normalizeGyms(raw: any): GymRow[] {
  const list = Array.isArray(raw?.data) ? raw.data : Array.isArray(raw) ? raw : [];
  return list.map(normalizeGym).filter((gym: GymRow) => gym.id);
}

/** Both axes, in the user's words. `null` means the gym is open for business. */
export function gymBlockedReason(gym: GymRow): string | null {
  if (gym.status !== "APPROVED") return "Phòng gym này chưa được duyệt.";
  if (gym.operationalStatus === "TEMPORARILY_CLOSED") {
    return gym.closureReason
      ? `Đang tạm đóng cửa: ${gym.closureReason}`
      : "Phòng gym đang tạm đóng cửa.";
  }
  if (gym.operationalStatus === "PERMANENTLY_CLOSED") return "Phòng gym đã đóng cửa vĩnh viễn.";
  if (gym.operationalStatus !== "OPEN") return "Phòng gym hiện không nhận hội viên mới.";
  return null;
}

export type BrandGroup = { brandId: string; brandName: string; branches: GymRow[] };

/**
 * The design groups branches under their brand — which is also the truth of the data model, not a
 * layout flourish: one owner, one brand, many branches.
 */
export function groupByBrand(gyms: GymRow[]): BrandGroup[] {
  const groups = new Map<string, BrandGroup>();
  for (const gym of gyms) {
    const key = gym.brandId || gym.brandName;
    const existing = groups.get(key);
    if (existing) existing.branches.push(gym);
    else groups.set(key, { brandId: gym.brandId, brandName: gym.brandName, branches: [gym] });
  }
  return [...groups.values()].sort((a, b) => a.brandName.localeCompare(b.brandName, "vi"));
}

/** Name, brand or city — the three things someone types when looking for a gym. */
export function searchGyms(gyms: GymRow[], query: string): GymRow[] {
  const q = query.trim().toLowerCase();
  if (!q) return gyms;
  return gyms.filter((gym) =>
    [gym.name, gym.brandName, gym.city ?? ""].some((field) => field.toLowerCase().includes(q)),
  );
}

export type PlanRow = {
  id: string;
  name: string;
  description: string | null;
  price: number;
  durationDays: number;
  visitLimit: number | null;
  status: string;
  saleStartAt: string | null;
  saleEndAt: string | null;
};

export function normalizePlan(raw: any): PlanRow {
  return {
    id: String(raw?.id ?? ""),
    name: String(raw?.name ?? "Gói hội viên"),
    description: text(raw?.description),
    // The API sends a Decimal as a STRING ("300000"); Number() here, never string concatenation.
    price: Number(raw?.price) || 0,
    durationDays: Number(raw?.durationDays) || 0,
    visitLimit: raw?.visitLimit != null ? Number(raw.visitLimit) : null,
    status: String(raw?.status ?? ""),
    saleStartAt: raw?.saleStartAt ?? null,
    saleEndAt: raw?.saleEndAt ?? null,
  };
}

export function normalizePlans(raw: any): PlanRow[] {
  const list = Array.isArray(raw?.data) ? raw.data : Array.isArray(raw) ? raw : [];
  return list.map(normalizePlan).filter((plan: PlanRow) => plan.id);
}

/**
 * On sale right now? The sale window is about BUYING, not about how long a membership lasts — a
 * window closing never shortens a membership already sold.
 */
export function planOnSale(plan: PlanRow, now: Date = new Date()): boolean {
  if (plan.status !== "ACTIVE") return false;
  const at = now.getTime();
  if (plan.saleStartAt && Date.parse(plan.saleStartAt) > at) return false;
  if (plan.saleEndAt && Date.parse(plan.saleEndAt) < at) return false;
  return true;
}

export function planDurationLabel(plan: PlanRow): string {
  if (plan.durationDays % 30 === 0 && plan.durationDays >= 30) {
    return `${plan.durationDays / 30} tháng`;
  }
  return `${plan.durationDays} ngày`;
}

export function planVisitsLabel(plan: PlanRow): string {
  return plan.visitLimit == null ? "Không giới hạn lượt tập" : `${plan.visitLimit} lượt tập`;
}

export type MembershipRow = {
  id: string;
  gymId: string;
  /** The gym's public name, sent on the membership itself (D2) so the list never reads the whole gym directory. */
  gymName?: string | null;
  planId: string;
  status: string;
  price: number;
  durationDays: number;
  totalVisits: number | null;
  usedVisits: number;
  startDate: string | null;
  endDate: string | null;
  createdAt: string | null;
  /** Paid, but its period has not begun: a stacked renewal queued behind the current membership ("Sắp bắt đầu"). */
  isUpcoming?: boolean;
};

export function normalizeMembership(raw: any): MembershipRow {
  return {
    id: String(raw?.id ?? ""),
    gymId: String(raw?.gymId ?? ""),
    gymName: text(raw?.gymName),
    planId: String(raw?.planId ?? ""),
    status: String(raw?.status ?? ""),
    price: Number(raw?.priceAtPurchase) || 0,
    durationDays: Number(raw?.durationDaysSnapshot) || 0,
    totalVisits: raw?.totalVisits != null ? Number(raw.totalVisits) : null,
    usedVisits: Number(raw?.usedVisits) || 0,
    startDate: raw?.startDate ?? null,
    endDate: raw?.endDate ?? null,
    createdAt: raw?.createdAt ?? null,
    isUpcoming: raw?.isUpcoming === true,
  };
}

export function normalizeMemberships(raw: any): MembershipRow[] {
  const list = Array.isArray(raw?.data) ? raw.data : Array.isArray(raw) ? raw : [];
  return list
    .map(normalizeMembership)
    .filter((m: MembershipRow) => m.id)
    .sort((a: MembershipRow, b: MembershipRow) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")));
}

export const MEMBERSHIP_STATUS: Record<string, { label: string; tone: "success" | "warning" | "danger" | "neutral" }> = {
  PENDING_PAYMENT: { label: "Chờ thanh toán", tone: "warning" },
  ACTIVE: { label: "Đang hiệu lực", tone: "success" },
  EXPIRED: { label: "Đã hết hạn", tone: "neutral" },
  CANCELLED: { label: "Đã huỷ", tone: "neutral" },
  // The gym was suspended or closed between checkout and the payment webhook: money moved, the
  // membership never activated, and an admin has to resolve it. Saying "đã huỷ" here would be a lie.
  PENDING_ISSUE: { label: "Đang chờ xử lý", tone: "danger" },
};

export function membershipStatusLabel(status: string) {
  return MEMBERSHIP_STATUS[status] ?? { label: status || "Không rõ", tone: "neutral" as const };
}

/** Like membershipStatusLabel, but a paid renewal that has not begun reads "Sắp bắt đầu" instead of "Đang hiệu lực". */
export function membershipDisplayLabel(m: Pick<MembershipRow, "status" | "isUpcoming">) {
  return m.status === "ACTIVE" && m.isUpcoming ? { label: "Sắp bắt đầu", tone: "warning" as const } : membershipStatusLabel(m.status);
}

/** Days left on an active membership — null when it has no end date yet (never activated). */
export function daysRemaining(membership: MembershipRow, now: Date = new Date()): number | null {
  if (!membership.endDate) return null;
  const end = Date.parse(membership.endDate);
  if (!Number.isFinite(end)) return null;
  return Math.max(0, Math.ceil((end - now.getTime()) / 86_400_000));
}

/**
 * SH-07 — a member may report a problem while the membership is ACTIVE, or within 30 days after it
 * EXPIRED (the same window gym-service's complaintService.submitAsMember enforces; web's
 * GymMembershipsPage shows the button under the same rule).
 */
export function canReportMembership(membership: MembershipRow, now: Date = new Date()): boolean {
  if (membership.status === "ACTIVE") return true;
  if (membership.status !== "EXPIRED" || !membership.endDate) return false;
  const end = Date.parse(membership.endDate);
  return Number.isFinite(end) && (now.getTime() - end) / 86_400_000 <= 30;
}

export type MultiGymWarning = { gymId: string; gymName: string; endDate: string };

export function normalizeWarnings(raw: any): MultiGymWarning[] {
  const list = Array.isArray(raw?.data) ? raw.data : Array.isArray(raw) ? raw : [];
  return list
    .map((row: any) => ({
      gymId: String(row?.gymId ?? ""),
      gymName: String(row?.gymName ?? "phòng gym khác"),
      endDate: String(row?.endDate ?? ""),
    }))
    .filter((w: MultiGymWarning) => w.gymId);
}

/**
 * The warning WARNS, it never blocks (money-flow §2.6) — the client may well want two gyms. The
 * confirmation is recorded on the purchase as `multiGymWarned`, which is the evidence that they
 * were told.
 */
export function multiGymWarningText(warnings: MultiGymWarning[]): string {
  const held = warnings
    .map((w) => {
      const until = formatWarningDate(w.endDate);
      return `${w.gymName}${until ? ` (đến ${until})` : ""}`;
    })
    .join("; ");
  return `Bạn đang có gói hội viên còn hạn ở ${held}. Vẫn mua thêm?`;
}

function formatWarningDate(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
}

/** B43 — the branch is closed for now: shown with a banner, nothing sold, plans/reviews not requested. */
export function isTemporarilyClosed(gym: Pick<GymRow, "operationalStatus">): boolean {
  return gym.operationalStatus === "TEMPORARILY_CLOSED";
}

/** "Dự kiến mở lại 01/12/2026" or null. */
export function reopenLabel(gym: Pick<GymRow, "expectedReopenAt">): string | null {
  const d = formatWarningDate(gym.expectedReopenAt);
  return d ? `Dự kiến mở lại: ${d}` : null;
}

/** Why "Mua gói" is off. null means it is on. */
export function purchaseBlockedReason(
  gym: GymRow,
  plan: PlanRow | null,
  memberships: MembershipRow[],
): string | null {
  const gymReason = gymBlockedReason(gym);
  if (gymReason) return gymReason;
  // Stacked renewal (owner rule 19/11/2026): a running membership no longer blocks - the new plan starts when it ends ("Gia hạn").
  // Only an UNPAID order at this gym still does (one checkout at a time; the DB's partial unique index on PENDING_PAYMENT).
  const pending = memberships.find((m) => m.gymId === gym.id && m.status === "PENDING_PAYMENT");
  if (pending) return "Bạn đang có một gói chờ thanh toán tại phòng gym này.";
  if (!plan) return "Chọn một gói hội viên để tiếp tục.";
  if (!planOnSale(plan)) return "Gói này hiện không mở bán.";
  return null;
}

/**
 * Tên tiện ích cho người dùng — cùng bảng với web (`AddBranchWizard/StepFacilities.tsx` FACILITY_LABEL).
 * Không bao giờ hiện mã nội bộ (DRINKING_WATER…): mã lạ chưa có tên thì bỏ qua thay vì lộ enum.
 */
export const FACILITY_LABEL: Record<string, string> = {
  FREE_WEIGHTS: "Tạ tự do",
  CARDIO_MACHINES: "Máy cardio",
  FUNCTIONAL_TRAINING_AREA: "Khu tập functional",
  GROUP_CLASSES: "Lớp tập nhóm",
  YOGA_STUDIO: "Phòng Yoga",
  SWIMMING_POOL: "Hồ bơi",
  PERSONAL_TRAINER: "Huấn luyện viên cá nhân",
  INBODY_SCAN: "Máy đo InBody",
  LOCKER_ROOM: "Phòng thay đồ / tủ khoá",
  SHOWER: "Phòng tắm",
  SAUNA: "Xông hơi",
  TOWEL_SERVICE: "Dịch vụ khăn tắm",
  PARKING: "Bãi đỗ xe",
  WIFI: "Wifi miễn phí",
  AIR_CONDITIONING: "Máy lạnh",
  DRINKING_WATER: "Nước uống miễn phí",
  KIDS_AREA: "Khu vui chơi trẻ em",
  VENDING_MACHINE: "Máy bán hàng tự động",
};

export function facilityLabels(codes: string[]): string[] {
  return codes.map((c) => FACILITY_LABEL[c]).filter((l): l is string => !!l);
}
