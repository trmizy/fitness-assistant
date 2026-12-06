/**
 * Listing Management (M2): header báo "tôi là client mới" và đúng những request nào phải mang header đó.
 *
 * gym-service (legacy-compat.service.ts) đọc hai header:
 *  - `X-Gymini-Listing-Flow: <số nguyên >= 2>` cho biết đây là client MỚI (biết bước chọn tiện ích). Thiếu header,
 *    server coi request như từ APK cũ: chấp nhận chi nhánh/hồ sơ không có tiện ích, và
 *    `GET /owner/application` không đưa AMENITIES vào `missing`.
 *  - `X-Gymini-Client: mobile/<expo version>/<build>` chỉ để thống kê, không quyết định hành vi.
 *
 * Header chỉ có ý nghĩa với các route server liệt kê là compat (COMPAT_ROUTES) và lệnh đọc hồ sơ, nên được gắn cho
 * đúng các request đó bằng request interceptor (xem vùng gymListingService trong api.ts) thay vì gắn toàn cục:
 * mọi request khác giữ nguyên như trước.
 *
 * Hàm thuần: không import React Native/Expo, chạy được dưới `tsx --test`.
 */
export const LISTING_FLOW_HEADER = "X-Gymini-Listing-Flow";
export const CLIENT_HEADER = "X-Gymini-Client";
/** Phiên bản flow đầu tiên của client mới (có bước tiện ích). */
export const LISTING_FLOW_VERSION = "2";

/** `mobile/<version>/<build>`: giá trị gym-service lưu vào client_header (server giới hạn 120 ký tự). */
export function clientHeaderValue(version: string | null | undefined, build: string | number | null | undefined): string {
  const v = String(version ?? "").trim() || "0";
  const b = String(build ?? "").trim() || "0";
  return `mobile/${v}/${b}`.slice(0, 120);
}

function pathOf(url: string | null | undefined): string {
  const raw = String(url ?? "");
  const noOrigin = raw.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, "");
  return noOrigin.split("?")[0].replace(/\/+$/, "") || "/";
}

/**
 * Request có phải loại mà server xử lý khác đi với client mới hay không:
 *  - mọi lệnh dưới /owner/application (lệnh đọc chỉ liệt kê AMENITIES trong `missing` cho client mới;
 *    các lệnh ghi lưu lại phiên bản flow),
 *  - POST /owner/gyms (tạo nhanh, trả 422 AMENITIES_REQUIRED nếu thiếu tiện ích),
 *  - POST /owner/gyms/draft, PATCH /owner/gyms/:id/draft, POST /owner/gyms/:id/submit (wizard).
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

/**
 * U2 (discovery): `X-Gymini-Client` gắn vào MỌI request tới gateway để server đếm phiên bản client nào còn gọi
 * endpoint cũ (`client_compat_events`). Chỉ để đo, không đổi hành vi. Khác `listingFlowHeaders` (chỉ route compat),
 * hàm này gắn vô điều kiện.
 */
export function clientIdentityHeaders(client: {
  version: string | null | undefined;
  build: string | number | null | undefined;
}): Record<string, string> {
  return { [CLIENT_HEADER]: clientHeaderValue(client.version, client.build) };
}

/** Các header cần thêm, hoặc null nếu request không thuộc listing flow. */
export function listingFlowHeaders(
  method: string | null | undefined,
  url: string | null | undefined,
  client: { version: string | null | undefined; build: string | number | null | undefined },
): Record<string, string> | null {
  if (!isListingFlowRequest(method, url)) return null;
  return { [LISTING_FLOW_HEADER]: LISTING_FLOW_VERSION, [CLIENT_HEADER]: clientHeaderValue(client.version, client.build) };
}
