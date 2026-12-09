/**
 * Pure logic behind the full-screen branch map (Lucian #262 "store locator synced with a list"):
 * open-now badge, distance, list rows, and the two message shapes between the native list and the
 * Leaflet WebView. No React / no native modules, so it runs under `tsx --test`.
 */
import { isInVietnam } from "../../utils/geo";
import type { BranchPin } from "./gymDirectory";
import { openNowStatus } from "./gymHours";

/* ───────────────────────── Open-now badge ───────────────────────── */

export type OpenBadge = { state: "open" | "closed" | "temp"; text: string };

/**
 * Badge for one branch. Rules (agreed with the backend contract):
 *  - temporarily closed                          → "Tạm đóng cửa"
 *  - else operating hours present                → open now in Vietnam time (Asia/Ho_Chi_Minh, UTC+7):
 *      "Đang mở · đến HH:mm" / "Đang mở · 24 giờ" / "Đã đóng · mở lại HH:mm[ ngày mai| Thứ n]"
 *  - else                                        → null (no badge, never a guess)
 *
 * The open/closed decision (day types OPEN/CLOSED/ALL_DAY, overnight shifts, next opening) is the one the
 * gym detail's hours card already uses — `openNowStatus` — and only its wording is shortened here.
 * The server's own `isOpen` is deliberately not consulted: the hours are the single source of the badge.
 */
export function branchOpenBadge(
  branch: Pick<BranchPin, "isTemporarilyClosed" | "operatingHours">,
  now: Date = new Date(),
): OpenBadge | null {
  if (branch.isTemporarilyClosed === true) return { state: "temp", text: "Tạm đóng cửa" };
  const status = openNowStatus(branch.operatingHours, now);
  if (status.state === "unknown") return null;
  const time = /(\d{2}:\d{2})/.exec(status.label)?.[1];
  if (status.state === "open") {
    return { state: "open", text: time ? `Đang mở · đến ${time}` : "Đang mở · 24 giờ" };
  }
  if (!time) return { state: "closed", text: "Đã đóng" };
  const when = /mở lại \d{2}:\d{2} (.+)$/.exec(status.label)?.[1];
  return { state: "closed", text: `Đã đóng · mở lại ${time}${when && when !== "hôm nay" ? ` ${when}` : ""}` };
}

/* ───────────────────────── Distance ───────────────────────── */

const EARTH_RADIUS_KM = 6371;

export function haversineKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** "1,2 km" (Vietnamese decimal comma); one decimal under 100 km, whole km above; "< 0,1 km" when very close. */
export function formatDistanceKm(km: number): string {
  if (!Number.isFinite(km) || km < 0) return "";
  if (km < 0.1) return "< 0,1 km";
  if (km >= 100) return `${Math.round(km)} km`;
  return `${km.toFixed(1).replace(".", ",")} km`;
}

/* ───────────────────────── List rows ───────────────────────── */

export interface BranchRow {
  id: string;
  /** 1-based number shown in the badge. */
  number: number;
  name: string;
  address: string;
  /** Has usable coordinates (inside Vietnam) → has a pin and can be selected on the map. */
  hasPin: boolean;
  latitude: number | null;
  longitude: number | null;
  isCurrent: boolean;
  badge: OpenBadge | null;
  distanceKm: number | null;
  distanceLabel: string | null;
}

export function buildBranchRows(
  branches: BranchPin[],
  opts: { currentId: string; now?: Date; me?: { lat: number; lng: number } | null },
): BranchRow[] {
  const now = opts.now ?? new Date();
  return branches.map((b, i) => {
    const hasPin = isInVietnam(b.latitude, b.longitude);
    const distanceKm =
      opts.me && hasPin ? haversineKm(opts.me, { lat: b.latitude as number, lng: b.longitude as number }) : null;
    return {
      id: b.id,
      number: i + 1,
      name: b.name,
      address: b.address,
      hasPin,
      latitude: b.latitude,
      longitude: b.longitude,
      isCurrent: b.id === opts.currentId,
      badge: branchOpenBadge(b, now),
      distanceKm,
      distanceLabel: distanceKm == null ? null : formatDistanceKm(distanceKm) || null,
    };
  });
}

/** What the WebView needs per pin. `off` = known to be not open now (temporarily closed / closed); unknown hours are not "off". */
export interface MapPin {
  id: string;
  name: string;
  lat: number;
  lng: number;
  off: boolean;
  badge: OpenBadge | null;
}

export function pinsFromRows(rows: BranchRow[]): MapPin[] {
  return rows
    .filter((r) => r.hasPin)
    .map((r) => ({
      id: r.id,
      name: r.name,
      lat: r.latitude as number,
      lng: r.longitude as number,
      off: r.badge != null && r.badge.state !== "open",
      badge: r.badge,
    }));
}

/* ───────────────────────── WebView ⇄ native messages ───────────────────────── */

export type MapMessage =
  | { type: "ready" }
  | { type: "error" }
  | { type: "pick"; id: string }
  | { type: "directions"; id: string };

/** Parses `ReactNativeWebView.postMessage` data. Accepts the legacy bare "ready" string; anything unknown → null. */
export function parseMapMessage(data: unknown): MapMessage | null {
  if (data === "ready") return { type: "ready" };
  if (typeof data !== "string") return null;
  let m: any;
  try {
    m = JSON.parse(data);
  } catch {
    return null;
  }
  if (!m || typeof m !== "object") return null;
  if (m.type === "ready" || m.type === "error") return { type: m.type };
  if ((m.type === "pick" || m.type === "directions") && typeof m.id === "string" && m.id) {
    return { type: m.type, id: m.id };
  }
  return null;
}

/** JS for `injectJavaScript`: select a branch in the WebView (fly there, open its bubble). `silent` = no bounce, instant bubble. */
export function selectCommand(id: string, opts: { fly?: boolean; silent?: boolean } = {}): string {
  return `window.__sel&&window.__sel(${JSON.stringify(id)},${JSON.stringify({ fly: opts.fly !== false, silent: !!opts.silent })});true;`;
}

/** JS for `injectJavaScript`: draw the blue "you are here" dot. */
export function meCommand(lat: number, lng: number): string {
  return `window.__me&&window.__me(${Number(lat)},${Number(lng)});true;`;
}
