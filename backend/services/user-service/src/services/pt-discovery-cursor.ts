// Con trỏ phân trang cho danh sách khám phá PT: payload (vị trí trang kế, epoch xếp hạng, hash bộ lọc) được mã hoá AES-256-GCM thành token mờ `v1.<iv>.<tag>.<ciphertext>` (base64url).
// Client không đọc hay sửa được con trỏ; sai định dạng / sai tag / sai payload đều là INVALID_CURSOR (400). Khoá lấy từ PT_DISCOVERY_CURSOR_SECRET hoặc INTERNAL_SERVICE_SECRET.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

// Phiên bản định dạng token; đổi định dạng thì đổi hằng này để con trỏ cũ bị từ chối.
const CURSOR_VERSION = "v1";
// Secret cố định chỉ dùng khi NODE_ENV === "test" (xem resolveDiscoveryCursorKey).
const TEST_ONLY_CURSOR_SECRET = "gymini-test-only-discovery-cursor-key-v1";

export type DiscoveryDistanceBasis = "GPS" | "WARD_CENTER" | null;
export type DiscoveryScope = "near" | "province" | "national";
export type DiscoveryMode = "ANY" | "ONLINE" | "OFFLINE" | "HYBRID";
export type DiscoverySortKey =
  | "default"
  | "distance"
  | "ratingDesc"
  | "ratingAsc"
  | "priceAsc"
  | "priceDesc"
  | "nameAsc";

export interface DiscoveryFilterFingerprintInput {
  mode: DiscoveryMode;
  appliedScope: DiscoveryScope;
  sortBy: DiscoverySortKey;
  areaProvince: number | null;
  areaWard: number | null;
  pLat: number | null;
  pLng: number | null;
  distanceBasis: DiscoveryDistanceBasis;
  radiusKm: number | null;
  q: string | null;
  specialties: string[] | null;
  minPrice: number | null;
  maxPrice: number | null;
  gymId: string | null;
  viewerGymIds: string[];
}

// Nội dung con trỏ: epoch + filterHash để biết trang kế còn khớp danh sách và bộ lọc lúc lấy trang đầu không; phần còn lại (tier, isAccepting, bucket, sameGym, giá trị sắp xếp, userId) là khoá để lấy tiếp ngay SAU PT cuối của trang trước (keyset, không dùng offset).
export interface DiscoveryCursorPayload {
  v: 1;
  epoch: number;
  filterHash: string;
  tier: number;
  isAccepting: boolean;
  bucket: number;
  sameGym: boolean;
  sortKind: DiscoverySortKey;
  sortNum: number | null;
  sortStr: string | null;
  userId: string;
  /**
   * Chỉ cho sắp xếp mặc định: vị trí xen kẽ (luồng PT đã có chỗ đứng 1-4, luồng PT mới 5, lặp lại) trong nhóm (tier, isAccepting), và mốc "PT mới" đã đóng băng (thời điểm ISO) mà trang đầu được xếp hạng theo,
   * để một PT vượt mốc 30 ngày giữa chừng không nhảy luồng gây lặp hoặc sót.
   */
  rank?: number;
  newCutoff?: string;
}

// Không có secret nào để dựng khoá (ngoài môi trường test): 503, không bao giờ rơi về secret cứng.
export class CursorSecretUnavailableError extends Error {
  readonly status = 503;
  readonly code = "CURSOR_SECRET_UNAVAILABLE";
  constructor() {
    super("PT discovery cursor secret is not configured");
  }
}

// Con trỏ hỏng, bị sửa, sai phiên bản hoặc sai kiểu: 400.
export class InvalidCursorError extends Error {
  readonly status = 400;
  readonly code = "INVALID_CURSOR";
  constructor(message = "Con trỏ phân trang không hợp lệ") {
    super(message);
  }
}

// Con trỏ hợp lệ nhưng danh sách đã được dựng lại (epoch khác): 409, client phải tải lại từ đầu.
export class CursorExpiredError extends Error {
  readonly status = 409;
  readonly code = "CURSOR_EXPIRED";
  constructor(message = "Danh sách đã cập nhật") {
    super(message);
  }
}

// Con trỏ được dùng với bộ lọc / sắp xếp / vị trí khác với lúc tạo (hash không khớp): 409.
export class CursorFilterMismatchError extends Error {
  readonly status = 409;
  readonly code = "CURSOR_FILTER_MISMATCH";
  constructor(message = "Bộ lọc tìm kiếm đã thay đổi, vui lòng tải lại từ đầu") {
    super(message);
  }
}

/**
 * Dựng khoá AES-GCM 256 bit bằng SHA-256 của PT_DISCOVERY_CURSOR_SECRET (ưu tiên) hoặc INTERNAL_SERVICE_SECRET. Ngoài NODE_ENV === "test" thì không bao giờ dùng secret cứng: thiếu secret là ném CursorSecretUnavailableError.
 */
export function resolveDiscoveryCursorKey(env: NodeJS.ProcessEnv = process.env): Buffer {
  const configured = env.PT_DISCOVERY_CURSOR_SECRET || env.INTERNAL_SERVICE_SECRET;
  if (configured && configured.trim().length > 0) {
    return createHash("sha256").update(configured, "utf8").digest();
  }
  if (env.NODE_ENV === "test") {
    return createHash("sha256").update(TEST_ONLY_CURSOR_SECRET, "utf8").digest();
  }
  throw new CursorSecretUnavailableError();
}

/**
 * Dấu vân tay một chiều của mọi đầu vào truy vấn ảnh hưởng tới tập kết quả và thứ tự. Toạ độ thật của người xem được băm SHA-256 và không bao giờ nằm dạng rõ trong con trỏ.
 * Danh sách chuyên môn / phòng gym được khử trùng và sắp xếp; bán kính chỉ tính khi phạm vi là "near".
 */
export function computeDiscoveryFilterHash(input: DiscoveryFilterFingerprintInput): string {
  const normalized = {
    mode: input.mode,
    appliedScope: input.appliedScope,
    sortBy: input.sortBy,
    areaProvince: input.areaProvince,
    areaWard: input.areaWard,
    pLat: input.pLat,
    pLng: input.pLng,
    distanceBasis: input.distanceBasis,
    radiusKm: input.appliedScope === "near" ? input.radiusKm : null,
    q: input.q,
    specialties: input.specialties ? [...new Set(input.specialties)].sort() : null,
    minPrice: input.minPrice,
    maxPrice: input.maxPrice,
    gymId: input.gymId,
    viewerGymIds: input.sortBy === "default" ? [...new Set(input.viewerGymIds)].sort() : [],
  };
  return createHash("sha256").update(JSON.stringify(normalized), "utf8").digest("hex");
}

// Mã hoá con trỏ: IV ngẫu nhiên 12 byte mỗi lần, AES-256-GCM, đính kèm auth tag 16 byte (chống sửa).
export function encodeDiscoveryCursor(
  payload: DiscoveryCursorPayload,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const key = resolveDiscoveryCursorKey(env);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${CURSOR_VERSION}.${iv.toString("base64url")}.${tag.toString("base64url")}.${encrypted.toString("base64url")}`;
}

// Giải mã và kiểm: giới hạn độ dài 4096, đúng 4 phần và đúng phiên bản, IV 12 byte, tag 16 byte; tag sai (bị sửa) hoặc payload sai dạng đều ra InvalidCursorError.
export function decodeDiscoveryCursor(
  token: string,
  env: NodeJS.ProcessEnv = process.env,
): DiscoveryCursorPayload {
  if (typeof token !== "string" || token.length === 0 || token.length > 4096) {
    throw new InvalidCursorError();
  }
  const key = resolveDiscoveryCursorKey(env);
  const parts = token.split(".");
  if (parts.length !== 4 || parts[0] !== CURSOR_VERSION) {
    throw new InvalidCursorError();
  }

  let parsed: unknown;
  try {
    const iv = Buffer.from(parts[1], "base64url");
    const tag = Buffer.from(parts[2], "base64url");
    const ciphertext = Buffer.from(parts[3], "base64url");
    if (iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) {
      throw new InvalidCursorError();
    }
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    parsed = JSON.parse(decrypted.toString("utf8"));
  } catch (err) {
    if (err instanceof InvalidCursorError) throw err;
    throw new InvalidCursorError();
  }

  if (!isValidCursorPayload(parsed)) {
    throw new InvalidCursorError();
  }
  return parsed;
}

const VALID_SORT_KEYS = new Set<string>([
  "default",
  "distance",
  "ratingDesc",
  "ratingAsc",
  "priceAsc",
  "priceDesc",
  "nameAsc",
]);

// Kiểm kỹ từng trường của payload sau khi giải mã (kiểu, khoảng giá trị, bucket 0-7, tier 0/1, hash đúng 64 ký tự hex): dữ liệu đã được xác thực bằng GCM nhưng vẫn không tin dạng của nó.
function isValidCursorPayload(val: unknown): val is DiscoveryCursorPayload {
  if (!val || typeof val !== "object") return false;
  const p = val as Record<string, unknown>;
  return (
    p.v === 1 &&
    typeof p.epoch === "number" &&
    Number.isInteger(p.epoch) &&
    p.epoch >= 0 &&
    typeof p.filterHash === "string" &&
    /^[0-9a-f]{64}$/.test(p.filterHash) &&
    typeof p.tier === "number" &&
    (p.tier === 0 || p.tier === 1) &&
    typeof p.isAccepting === "boolean" &&
    typeof p.bucket === "number" &&
    Number.isInteger(p.bucket) &&
    p.bucket >= 0 &&
    p.bucket <= 7 &&
    typeof p.sameGym === "boolean" &&
    typeof p.sortKind === "string" &&
    VALID_SORT_KEYS.has(p.sortKind) &&
    (p.sortNum === null || (typeof p.sortNum === "number" && Number.isFinite(p.sortNum))) &&
    (p.sortStr === null || typeof p.sortStr === "string") &&
    typeof p.userId === "string" &&
    p.userId.length > 0 &&
    (p.rank === undefined || (typeof p.rank === "number" && Number.isInteger(p.rank) && p.rank >= 1)) &&
    (p.newCutoff === undefined || (typeof p.newCutoff === "string" && Number.isFinite(Date.parse(p.newCutoff))))
  );
}

