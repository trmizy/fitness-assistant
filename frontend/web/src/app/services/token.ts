/**
 * Helper đọc JWT — chỉ đọc, cố ý không phụ thuộc thư viện nào để test được bằng Node
 * thuần (không cần browser, axios).
 *
 * KHÔNG bao giờ kiểm chữ ký; chỉ server làm được việc đó. Phía client chỉ cần biết
 * "token này còn đáng gửi không, hay phải refresh trước", tức là bài toán lên lịch chứ
 * không phải bảo mật — token giả vẫn bị backend từ chối.
 */

/** Coi token là hết hạn sớm hơn `exp` thật chừng này giây, để request không mang
 *  token chết giữa đường. */
export const EXPIRY_SKEW_SECONDS = 60;

export function hasUsableToken(token: string | null | undefined): token is string {
  return !!token && token !== "null" && token !== "undefined";
}

/** Giải mã payload của JWT. Trả null nếu token sai định dạng — nơi gọi phải coi null là
 *  "giả định đã hết hạn" và đi đường refresh. */
export function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;

    // base64url -> base64, rồi đệm "=" cho đủ bội số của 4.
    let base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    base64 += "=".repeat((4 - (base64.length % 4)) % 4);

    const json = atob(base64);
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * True khi token thiếu, không đọc được, không có `exp`, hoặc sắp hết hạn trong vòng
 * EXPIRY_SKEW_SECONDS. Mọi trường hợp đó đều phải đi đường refresh — token không đọc
 * được thì không thể tin dùng.
 */
export function isAccessTokenExpiringSoon(
  token: string | null | undefined,
  skewSeconds: number = EXPIRY_SKEW_SECONDS,
): boolean {
  if (!hasUsableToken(token)) return true;

  const payload = decodeJwtPayload(token);
  if (!payload) return true;

  const exp = payload.exp;
  if (typeof exp !== "number" || !Number.isFinite(exp)) return true;

  const nowSeconds = Date.now() / 1000;
  return exp - nowSeconds <= skewSeconds;
}
