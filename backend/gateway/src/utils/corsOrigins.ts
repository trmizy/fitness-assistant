import { publicWebOrigin } from "./publicWebOrigin";

// Any http(s)://localhost:<port> or 127.0.0.1:<port> is allowed outright —
// covers Vite (5173), the gateway itself (3000), and Expo's web
// dev server (8081 by default, but the port can change across SDK versions/
// config) without needing to hardcode every port. Native app requests
// (Expo Go, iOS/Android) send no Origin header at all — `cors`/`socket.io`
// both call this with `origin === undefined` in that case, which must be
// allowed too (mobile-app-friendly, not a bug to "fix").
const LOCALHOST_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
// Bare "localhost" with NO port. A real browser always has a port in dev (localhost:5173), so this
// only matches the fixed `Origin: http://localhost` that the Expo app sets by hand on checkout
// requests (frontend/mobile/src/services/api.ts MOBILE_CHECKOUT) — and the same shape on legacy
// capacitor:// / ionic:// webview origins, which an old CORS_ORIGIN entry could still let through.
const PORTLESS_LOCALHOST_ORIGIN_RE = /^(https?|capacitor|ionic):\/\/localhost\/?$/i;

// A phone/tablet on the same WiFi, or a desktop browser opened via the LAN IP instead of
// "localhost", reaches this stack at http://<private-ip>:5173 — and that IP is a DHCP
// lease that changes on its own schedule, not on the developer's. Hardcoding one snapshot
// of it into CORS_ORIGIN (what this used to require) breaks the moment the lease renews,
// exactly the same recurring failure already fixed for VNPAY_RETURN_URL/FRONTEND_URL
// (see payment-service's return-URL fix) — confirmed reproducing here too: a real login
// from http://192.168.1.2:5173 got a 500 "Not allowed by CORS" from this gateway while
// CORS_ORIGIN still held yesterday's LAN IP, with no code change needed to fix it except
// this. Matching on the RFC1918 private ranges (same trust boundary as localhost: only
// something already inside this network could ever present one of these as its real page
// origin) removes the need to keep that value in sync by hand at all.
const PRIVATE_LAN_ORIGIN_RE =
  /^https?:\/\/(192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})(:\d+)?$/;

// VS Code Dev Tunnels / port forwarding serves the frontend at
// https://<tunnel-id>-<port>.<region>.devtunnels.ms — the tunnel id and
// region change per session/user, so match the stable Microsoft-owned
// domain suffix rather than any one hostname.
//
// NOTE this middleware still runs (and can still reject) even when the frontend proxies
// same-origin through Vite (frontend/web/vite.config.ts): the browser itself doesn't
// enforce CORS for that case (it never sees a cross-origin request), but the browser
// still SENDS its real Origin header on the request, Vite's proxy forwards it unchanged
// (`changeOrigin` there only rewrites the outgoing Host header, not Origin), and THIS
// gateway validates whatever Origin arrives regardless of how the request reached it.
// Confirmed directly: a same-origin, Vite-proxied login from http://192.168.1.2:5173
// still got a 500 "Not allowed by CORS" from here, because the Origin header on that
// proxied request was still "http://192.168.1.2:5173" and nothing above matched it yet
// (before PRIVATE_LAN_ORIGIN_RE existed). So every one of these patterns is live for the
// primary dev setup too, not just for someone bypassing the proxy with an absolute
// VITE_API_URL — that case just makes it additionally visible as a real browser-side
// CORS block on top of this gateway's own rejection.
// Real hostnames have 2+ dot-separated labels before the domain itself,
// e.g. "abc123-5173.asse.devtunnels.ms" (tunnel id + region) — allow any
// number of labels, not just one.
const DEV_TUNNEL_ORIGIN_RE = /^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*\.devtunnels\.ms$/i;

function envOrigins(): string[] {
  return (process.env.CORS_ORIGIN || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

export function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return true; // native mobile clients, curl, server-to-server
  // Tunnel web công khai hiện tại (utils/publicWebOrigin.ts) — khớp CHÍNH XÁC, không mở cả *.trycloudflare.com.
  const publicOrigin = publicWebOrigin();
  if (publicOrigin && origin.replace(/\/$/, "") === publicOrigin) return true;
  if (LOCALHOST_ORIGIN_RE.test(origin)) return true;
  if (PRIVATE_LAN_ORIGIN_RE.test(origin)) return true;
  if (DEV_TUNNEL_ORIGIN_RE.test(origin)) return true;
  return envOrigins().includes(origin);
}

/**
 * Host cho link trong email: địa chỉ web công khai (tunnel) nếu đang mở, nếu không thì Origin tin cậy
 * của trình duyệt. Gateway đặt kết quả vào `x-trusted-web-origin`; auth-service/gym-service dựng link
 * từ header đó, không có thì dùng FRONTEND_URL.
 */
export function emailLinkOrigin(origin: string | undefined, host?: string): string | null {
  return publicWebOrigin() ?? trustedWebOrigin(origin) ?? lanWebOriginFromHost(host);
}

/**
 * The web origin that emailed links (password reset, partner invites) may point at — or null.
 *
 * Only a PRESENT Origin that passes the same trust policy as CORS qualifies. `isAllowedOrigin`
 * deliberately lets a missing Origin through (native apps, curl); that must not qualify here,
 * because there is no web page to send anyone back to — callers fall back to FRONTEND_URL.
 *
 * Why this and not x-public-base-url: that header's host comes from X-Forwarded-Host, which any
 * caller can set, so a link built from it can be steered to an attacker's domain (password-reset
 * poisoning). An Origin can be forged too, but it only passes here if it is an origin this stack
 * already trusts — the worst a forger achieves is a link to a legitimate host. It still follows the
 * machine's current LAN address or tunnel, which a static FRONTEND_URL cannot.
 */
export function trustedWebOrigin(origin: string | undefined): string | null {
  if (!origin || origin === "null") return null;
  // `Origin: http://localhost` KHÔNG cổng là dấu hiệu "app mobile" mà app Expo tự đặt khi gọi checkout
  // (frontend/mobile MOBILE_CHECKOUT; các service gym/user/ai đọc nó để chọn deep link trả về).
  // Đó không phải trang web nào mở được từ email — link sẽ trỏ vào chính chiếc điện thoại. Bỏ qua để
  // rơi về địa chỉ web công khai / FRONTEND_URL. (Web dev thật luôn có cổng: localhost:5173.)
  if (PORTLESS_LOCALHOST_ORIGIN_RE.test(origin)) return null;
  // *.devtunnels.ms vẫn được CORS cho qua (để duyệt web qua VS Code Dev Tunnels), nhưng KHÔNG được làm
  // host cho link email: ai cũng tạo được một tên miền devtunnels.ms, nên một Origin như vậy do người gọi
  // tự đặt có thể lái link đặt lại mật khẩu về máy họ (password-reset poisoning). Muốn link qua tunnel
  // thì dùng tệp địa chỉ công khai (utils/publicWebOrigin.ts) — do chính máy chạy stack ghi.
  if (DEV_TUNNEL_ORIGIN_RE.test(origin)) return null;
  return isAllowedOrigin(origin) ? origin.replace(/\/$/, "") : null;
}

/**
 * Dự phòng khi không có tunnel web và request không mang Origin tin cậy — điển hình là app Android gọi
 * thẳng gateway qua IP LAN (`http://192.168.x.x:3000`). Trang web trên cùng máy nằm ở cùng IP, cổng Vite.
 * Tin ngang mức Origin LAN ở trên (chỉ người trong mạng nội bộ mới đặt được một IP private); đọc Host gốc
 * (KHÔNG phải X-Forwarded-Host). Tắt ở production. Thay cho FRONTEND_URL cố định — thứ lỗi thời mỗi lần đổi mạng.
 */
export function lanWebOriginFromHost(host: string | undefined): string | null {
  if (!host || process.env.NODE_ENV === "production") return null;
  const ip = host.replace(/:\d+$/, "");
  if (!PRIVATE_LAN_ORIGIN_RE.test(`http://${ip}`)) return null;
  return `http://${ip}:${process.env.WEB_DEV_PORT || 5173}`;
}
