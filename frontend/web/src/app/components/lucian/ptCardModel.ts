/**
 * View-model for the AI Coach PT recommendation card (Lucian #054 profile card). Pure: turns one raw `PT_RECOMMENDATIONS` candidate
 * (the `any` shape the ai-service sends, see FitnessAgentBlocks) into exactly what the card shows. Nothing is invented: a stat is
 * only present when the candidate carries the data for it, and the same wording the old flat card used is kept.
 */

export type PtStatKey = "rating" | "years" | "distance";

export interface PtCardStat {
  key: PtStatKey;
  /** "rolling": `text` is a number whose digits roll on appear. "text": shown as is (e.g. a free-form "5+ năm"). */
  kind: "rolling" | "text";
  prefix: string;
  text: string;
  suffix: string;
  label: string;
}

export interface PtCardPackage {
  id: string;
  name: string;
  /** "10 buổi" / "10 buổi · Online"; empty when the package has no session count. */
  meta: string;
  price: string;
}

export interface PtCardReasons {
  why: string[];
  uncertainty: string[];
  history: { lines: string[]; note: string } | null;
  certificates: string[];
  days: Array<{ title: string; lines: string[] }>;
}

export type PtCardAction = "profile-link" | "choose-plan" | "none";

export interface PtCardModel {
  id: string;
  name: string;
  rankLabel: string;
  isSynthetic: boolean;
  /** Integer 0-100, or null when the candidate has no compatibility score (the ring is then not drawn). */
  compatibility: number | null;
  stats: PtCardStat[];
  specialties: string[];
  dayLabels: string[];
  locationLabel: string | null;
  packages: PtCardPackage[];
  reasons: PtCardReasons | null;
  /** Same decision the old card made: packages present -> link to the PT page (hidden for synthetic data), otherwise "Áp dụng plan". */
  action: PtCardAction;
  /** "Đặt gói, chọn phòng gym và thanh toán trên trang PT." shows exactly when the profile link shows. */
  showProfileHint: boolean;
}

export const formatMoneyVnd = (n: number): string => new Intl.NumberFormat("vi-VN", { style: "currency", currency: "VND" }).format(n);

/** Day numbers use the old card's mapping: 7 = CN, otherwise `T${d + 1}` (1 -> T2 ... 6 -> T7). Anything outside 1..7 (0, 8, non-integers) is skipped. */
export function dayLabel(d: unknown): string | null {
  if (typeof d !== "number" || !Number.isInteger(d) || d < 1 || d > 7) return null;
  return d === 7 ? "CN" : `T${d + 1}`;
}

export function packageModeLabel(mode: unknown): string {
  if (!mode) return "";
  return mode === "ONLINE" ? "Online" : mode === "OFFLINE" ? "Trực tiếp" : "Kết hợp";
}

function nonEmptyStrings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((s): s is string => typeof s === "string" && s.trim().length > 0) : [];
}

function oneDecimal(n: number): string {
  return Number.isInteger(n) ? String(n) : (Math.round(n * 10) / 10).toFixed(1);
}

function yearsStat(raw: unknown): PtCardStat | null {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (!s) return null;
  // "4", "4.5", "3 năm", "5 years" -> a number that can roll; anything else ("5+ năm", "hơn 10 năm") is shown verbatim.
  const m = s.match(/^(\d+(?:[.,]\d+)?)\s*(?:năm|nam|years?|yrs?)?$/i);
  if (m) return { key: "years", kind: "rolling", prefix: "", text: m[1].replace(",", "."), suffix: " năm", label: "Kinh nghiệm" };
  return { key: "years", kind: "text", prefix: "", text: s, suffix: "", label: "Kinh nghiệm" };
}

function ratingStat(c: any): PtCardStat | null {
  const count = Number(c?.reviewCount);
  const rating = Number(c?.averageRating);
  if (!(count > 0) || !Number.isFinite(rating)) return null;
  return { key: "rating", kind: "rolling", prefix: "★ ", text: rating.toFixed(1), suffix: "", label: `${count} đánh giá` };
}

function distanceStat(c: any): PtCardStat | null {
  const km = c?.location?.distanceKm;
  if (typeof km !== "number" || !Number.isFinite(km)) return null;
  return { key: "distance", kind: "rolling", prefix: "~", text: oneDecimal(km), suffix: " km", label: "Khoảng cách" };
}

function buildReasons(c: any): PtCardReasons | null {
  const why = nonEmptyStrings(c?.why);
  const uncertainty = nonEmptyStrings(c?.narration?.uncertainty);
  let history: PtCardReasons["history"] = null;
  const h = c?.history;
  if (h && typeof h === "object") {
    const lines = [h.count > 0 ? `${h.count} hành trình tương đồng` : "Chưa đủ bằng chứng lịch sử."];
    if (h.medianTrainingAdherence != null) lines.push(`Tuân thủ tập trung vị: ${Math.round(h.medianTrainingAdherence * 100)}%`);
    if (h.medianWeightChange != null) lines.push(`Thay đổi cân nặng trung vị: ${Number(h.medianWeightChange).toFixed(1)} kg / ${h.medianDurationWeeks} tuần`);
    history = { lines, note: typeof h.note === "string" ? h.note : "" };
  }
  const certificates = Array.isArray(c?.certificates) ? c.certificates.map((cert: any) => `${cert?.name} · ${cert?.issuer} · ${cert?.verificationStatus}`) : [];
  const days = Array.isArray(c?.days)
    ? c.days.map((day: any, n: number) => ({
        title: `Buổi ${n + 1}`,
        lines: Array.isArray(day?.exercises) ? day.exercises.map((e: any) => `${e?.name}: ${e?.sets} × ${e?.reps}`) : [],
      }))
    : [];
  if (!why.length && !uncertainty.length && !history && !certificates.length && !days.length) return null;
  return { why, uncertainty, history, certificates, days };
}

export function buildPtCardModel(c: any, index: number): PtCardModel {
  const isSynthetic = c?.dataOrigin === "SYNTHETIC";
  const total = Number(c?.compatibility?.total);
  const stats = [ratingStat(c), yearsStat(c?.yearsExperience), distanceStat(c)].filter((s): s is PtCardStat => s !== null);
  const packages: PtCardPackage[] = Array.isArray(c?.packages)
    ? c.packages.map((p: any) => ({
        id: String(p?.id ?? p?.name),
        name: String(p?.name ?? ""),
        meta: [p?.sessions != null ? `${p.sessions} buổi` : "", packageModeLabel(p?.mode)].filter(Boolean).join(" · "),
        price: typeof p?.price === "number" ? formatMoneyVnd(p.price) : "",
      }))
    : [];
  const action: PtCardAction = c?.packages ? (isSynthetic ? "none" : "profile-link") : "choose-plan";
  return {
    id: String(c?.id),
    name: String(c?.name ?? ""),
    rankLabel: `#${index + 1}`,
    isSynthetic,
    compatibility: c?.compatibility?.total != null && Number.isFinite(total) ? Math.max(0, Math.min(100, Math.round(total))) : null,
    stats,
    specialties: nonEmptyStrings(c?.specialties),
    dayLabels: Array.isArray(c?.availableDays) ? c.availableDays.map(dayLabel).filter((l: string | null): l is string => l !== null) : [],
    locationLabel: typeof c?.location?.label === "string" && c.location.label.trim() ? c.location.label : null,
    packages,
    reasons: buildReasons(c),
    action,
    showProfileHint: action === "profile-link",
  };
}
