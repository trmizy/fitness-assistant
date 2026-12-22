/**
 * View-model for one AI Coach PT recommendation card. Pure (no React) so the rules — which stats
 * appear, how days/packages read, when the booking action is hidden — are testable without a
 * renderer. Reads the candidate exactly as ai-service sends it (fitness-agent.service.ts: the PT
 * record plus `compatibility`, `why`, `narration`); a field that is missing is simply not shown,
 * never filled in.
 */
import { formatVND } from "../../utils/currency";
import { dayLabel } from "./coach";

/** Same hint the card always carried: booking, gym choice and payment all happen on the normal PT page. */
export const PT_ACTION_HINT = "Đặt gói, chọn phòng gym và thanh toán trên trang PT.";
export const PT_ACTION_LABEL = "Xem hồ sơ & đặt lịch";
export const PT_SYNTHETIC_LABEL = "Dữ liệu demo · Kết quả synthetic";
export const PT_MAX_PACKAGES = 3;

export interface PtCardStat {
  key: "rating" | "experience" | "distance";
  /** Text before / after the number, drawn static. */
  prefix: string;
  suffix: string;
  /** The number's text. When `roll` is true it is digits and "." only, and every digit rolls. */
  value: string;
  /** false → `value` is free text (e.g. "Nhiều năm") and is drawn as is. */
  roll: boolean;
  caption: string;
  /** Spoken label for the whole stat. */
  a11y: string;
}

export interface PtCardDay {
  day: number;
  label: string;
  on: boolean;
}

export interface PtCardPackage {
  id: string;
  name: string;
  priceLabel: string;
  /** "10 buổi" or "10 buổi · Online" */
  meta: string;
  modeLabel: string | null;
}

export interface PtCardEvidence {
  why: string[];
  uncertainty: string[];
  history: string[];
  certificates: string[];
}

export interface PtCardModel {
  id: string;
  name: string;
  photoUrl: string | null;
  /** 1-based position in the answer. */
  rank: number;
  rankLabel: string;
  /** "Thẻ 1 trên 3" */
  positionLabel: string;
  synthetic: boolean;
  /** Share 0..100 for the ring, or null when the candidate carries no score. */
  compatibility: number | null;
  locationLabel: string | null;
  stats: PtCardStat[];
  specialties: string[];
  /** All seven weekdays (T2..CN) with the PT's available ones lit, or null when no schedule came. */
  days: PtCardDay[] | null;
  packages: PtCardPackage[];
  hiddenPackageCount: number;
  evidence: PtCardEvidence;
  hasEvidence: boolean;
  /** The booking action + its hint are hidden for demo (SYNTHETIC) data. */
  showAction: boolean;
}

export const positionLabel = (index: number, total: number) => `Thẻ ${index + 1} trên ${total}`;

export const packageModeLabel = (mode: unknown): string | null =>
  !mode ? null : mode === "ONLINE" ? "Online" : mode === "OFFLINE" ? "Trực tiếp" : "Kết hợp";

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === "string" && s.trim() !== "") : []);

/** 4.84 → "4.8" */
export const formatRating = (v: number) => v.toFixed(1);

/** 2.30 → "2.3", 2 → "2" (one decimal at most, like the "~2.3 km" the card always showed). */
export const formatDistance = (km: number) => String(Math.round(km * 10) / 10);

/**
 * `yearsExperience` is free text from the PT record ("5", "3 năm", "Hơn 10 năm"). A leading number is
 * rolled and the rest kept as the suffix ("5" → 5 + " năm"); text without a number is shown as is.
 */
export function experienceStat(raw: unknown): PtCardStat | null {
  const text = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim() : "";
  if (!text) return null;
  // A range ("5-10", "5 - 10 năm") reads as one phrase: rolling only its first number printed "5 -10 Kinh nghiệm" (22/12).
  const range = /^(\d+(?:[.,]\d+)?)\s*[-–—]\s*(\d+(?:[.,]\d+)?)\s*(.*)$/.exec(text);
  if (range) {
    const unit = range[3].trim() || "năm";
    const value = `${range[1]}–${range[2]} ${unit}`;
    return { key: "experience", prefix: "", suffix: "", value, roll: false, caption: "Kinh nghiệm", a11y: `Kinh nghiệm: ${value}` };
  }
  const m = /^(\d+(?:\.\d+)?)\s*(.*)$/.exec(text.replace(",", "."));
  if (!m) return { key: "experience", prefix: "", suffix: "", value: text, roll: false, caption: "Kinh nghiệm", a11y: `Kinh nghiệm: ${text}` };
  const rest = m[2].trim();
  const plus = rest.startsWith("+"); // "10+ năm" keeps its plus next to the number
  const suffix = `${plus ? "+" : ""} ${rest.replace(/^\+\s*/, "") || "năm"}`;
  return { key: "experience", prefix: "", suffix, value: m[1], roll: true, caption: "Kinh nghiệm", a11y: `Kinh nghiệm: ${m[1]}${suffix}` };
}

export function ratingStat(averageRating: unknown, reviewCount: unknown): PtCardStat | null {
  const n = Number(reviewCount);
  const r = Number(averageRating);
  if (!(n > 0) || !Number.isFinite(r)) return null;
  const value = formatRating(r);
  return {
    key: "rating",
    prefix: "★ ",
    suffix: ` (${n})`,
    value,
    roll: true,
    caption: "Đánh giá",
    a11y: `Đánh giá ${value} trên 5, ${n} lượt`,
  };
}

export function distanceStat(distanceKm: unknown): PtCardStat | null {
  if (!isNum(distanceKm)) return null;
  const value = formatDistance(distanceKm);
  return { key: "distance", prefix: "~", suffix: " km", value, roll: true, caption: "Khoảng cách", a11y: `Cách khoảng ${value} km` };
}

/** All seven weekdays in T2..CN order; `on` for the ones in `availableDays` (1..7, 7 = Sunday). null when there is no usable list. */
export function dayPills(availableDays: unknown): PtCardDay[] | null {
  if (!Array.isArray(availableDays)) return null;
  const set = new Set(availableDays.filter((d): d is number => Number.isInteger(d) && d >= 1 && d <= 7));
  if (set.size === 0) return null;
  return [1, 2, 3, 4, 5, 6, 7].map((day) => ({ day, label: dayLabel(day), on: set.has(day) }));
}

export function packageModels(raw: unknown): { shown: PtCardPackage[]; hidden: number } {
  const list: any[] = Array.isArray(raw) ? raw : [];
  const all = list.map((p) => {
    const modeLabel = packageModeLabel(p?.mode);
    const sessions = isNum(p?.sessions) ? `${p.sessions} buổi` : "";
    return {
      id: String(p?.id ?? p?.name ?? ""),
      name: String(p?.name ?? "Gói"),
      priceLabel: formatVND(isNum(p?.price) ? p.price : null),
      meta: [sessions, modeLabel].filter(Boolean).join(" · "),
      modeLabel,
    };
  });
  return { shown: all.slice(0, PT_MAX_PACKAGES), hidden: Math.max(0, all.length - PT_MAX_PACKAGES) };
}

export function evidenceModel(c: any): PtCardEvidence {
  const h = c?.history;
  const history: string[] = [];
  if (h) {
    history.push(h.count > 0 ? `${h.count} hành trình tương đồng` : "Chưa đủ bằng chứng lịch sử.");
    if (h.medianTrainingAdherence != null) history.push(`Tuân thủ tập trung vị: ${Math.round(h.medianTrainingAdherence * 100)}%`);
    if (h.medianWeightChange != null) history.push(`Thay đổi cân nặng trung vị: ${Number(h.medianWeightChange).toFixed(1)} kg / ${h.medianDurationWeeks} tuần`);
    if (h.note) history.push(String(h.note));
  }
  const certificates = (Array.isArray(c?.certificates) ? c.certificates : []).map((cert: any) => [cert?.name, cert?.issuer].filter(Boolean).join(" · ")).filter(Boolean);
  return { why: strings(c?.why), uncertainty: strings(c?.narration?.uncertainty), history, certificates };
}

export function buildPtCardModel(c: any, index: number, total: number): PtCardModel {
  const synthetic = c?.dataOrigin === "SYNTHETIC";
  const stats = [ratingStat(c?.averageRating, c?.reviewCount), experienceStat(c?.yearsExperience), distanceStat(c?.location?.distanceKm)].filter((s): s is PtCardStat => !!s);
  const evidence = evidenceModel(c);
  const pk = packageModels(c?.packages);
  const label = typeof c?.location?.label === "string" && c.location.label.trim() ? c.location.label : null;
  const photo = typeof c?.photoUrl === "string" && c.photoUrl.trim() ? c.photoUrl : null;
  return {
    id: String(c?.id ?? ""),
    name: String(c?.name ?? ""),
    photoUrl: photo,
    rank: index + 1,
    rankLabel: `#${index + 1}`,
    positionLabel: positionLabel(index, total),
    synthetic,
    compatibility: isNum(c?.compatibility?.total) ? Math.min(100, Math.max(0, c.compatibility.total)) : null,
    locationLabel: label,
    stats,
    specialties: strings(c?.specialties),
    days: dayPills(c?.availableDays),
    packages: pk.shown,
    hiddenPackageCount: pk.hidden,
    evidence,
    hasEvidence: evidence.why.length + evidence.uncertainty.length + evidence.history.length + evidence.certificates.length > 0,
    showAction: !synthetic,
  };
}
