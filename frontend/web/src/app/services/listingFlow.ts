/**
 * Listing Management (Phase D2) — các header "tôi là client mới" và chính xác những request nào mang chúng.
 *
 * gym-service (legacy-compat.service.ts) đọc hai header:
 *  - `X-Gymini-Listing-Flow: <số nguyên >= 2>` — client MỚI (biết bước chọn tiện ích). Thiếu header này, server coi request
 *    là từ app cũ: chấp nhận chi nhánh / hồ sơ không có tiện ích (khi LISTING_LEGACY_CLIENT_COMPAT đang bật), ghi một sự kiện
 *    legacy-compat, và `GET /owner/application` không liệt kê AMENITIES trong `missing`.
 *  - `X-Gymini-Client: web/<version>` — chỉ để đo đếm (client_header), không quyết định hành vi.
 *
 * Axios instance không đặt header nào toàn cục (chỉ Content-Type + token). Header được gắn bởi một request interceptor
 * (services/listingFlowHeaders.ts) cho các route mà server xử lý khác với client mới — wizard đăng ký đối tác và các route
 * tạo / nháp / nộp chi nhánh — và không gắn cho gì khác, nên mọi request còn lại giữ nguyên.
 *
 * Hàm thuần: không axios, không API trình duyệt — chạy được bằng `npx tsx --test`.
 */
export const LISTING_FLOW_HEADER = "X-Gymini-Listing-Flow";
export const CLIENT_HEADER = "X-Gymini-Client";
/** Phiên bản flow đầu tiên của client mới (có bước tiện ích). */
export const LISTING_FLOW_VERSION = "2";
/** Khớp `version` trong package.json (app không có hằng số dùng chung; HelpAboutSection hard-code cùng chuỗi này). */
export const WEB_CLIENT_VERSION = "0.0.1";

/** `web/<version>` — giá trị gym-service lưu vào client_header (tối đa 120 ký tự phía server). */
export function clientHeaderValue(version: string | null | undefined = WEB_CLIENT_VERSION): string {
  const v = String(version ?? "").trim() || "0";
  return `web/${v}`.slice(0, 120);
}

function pathOf(url: string | null | undefined): string {
  const raw = String(url ?? "");
  const noOrigin = raw.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, "");
  // Axios instance dùng chung có baseURL "/api" và truyền path tương đối; URL tuyệt đối thì cũng mang prefix này.
  return noOrigin.split("?")[0].replace(/^\/api(?=\/)/, "").replace(/\/+$/, "") || "/";
}

/**
 * Request này có thuộc loại server xử lý khác với client mới hay không:
 *  - mọi lời gọi dưới /owner/application (lệnh đọc chỉ liệt kê AMENITIES trong `missing` cho client mới; lệnh ghi lưu lại flow),
 *  - POST /owner/gyms (dialog tạo nhanh của MyGymsPage, có bước tiện ích — thiếu thì 422 AMENITIES_REQUIRED),
 *  - POST /owner/gyms/draft, PATCH /owner/gyms/:id/draft, POST /owner/gyms/:id/submit (wizard thêm chi nhánh).
 */
export function isListingFlowRequest(method: string | null | undefined, url: string | null | undefined): boolean {
  const m = String(method ?? "get").toUpperCase();
  const path = pathOf(url);
  if (/^\/owner\/application(\/|$)/.test(path)) return true;
  if (m === "POST" && (path === "/owner/gyms" || path === "/owner/gyms/draft")) return true;
  if (m === "PATCH" && /^\/owner\/gyms\/[^/]+\/draft$/.test(path)) return true;
  if (m === "POST" && /^\/owner\/gyms\/[^/]+\/submit$/.test(path)) return true;
  return false;
}

/** Các header cần thêm, hoặc null nếu request không thuộc listing flow. */
export function listingFlowHeaders(
  method: string | null | undefined,
  url: string | null | undefined,
  clientVersion: string | null | undefined = WEB_CLIENT_VERSION,
): Record<string, string> | null {
  if (!isListingFlowRequest(method, url)) return null;
  return { [LISTING_FLOW_HEADER]: LISTING_FLOW_VERSION, [CLIENT_HEADER]: clientHeaderValue(clientVersion) };
}
