/**
 * Hàm đọc JWT: chỉ đọc, và cố ý không phụ thuộc thư viện nào để test được trong Node thuần (không cần
 * trình duyệt, React Native hay axios).
 *
 * KHÔNG bao giờ kiểm tra chữ ký; chỉ server làm được việc đó. Client chỉ cần biết "token này còn đáng gửi
 * hay nên refresh trước", là bài toán lên lịch chứ không phải bảo mật: token giả vẫn bị backend từ chối.
 *
 * Port từ services/token.ts của web. Khác biệt chính: web giải mã payload bằng `atob`, là global của trình
 * duyệt mà Hermes không có. Thay vì thêm polyfill (thêm phụ thuộc trên đường khởi động, và một nhánh code
 * mà unit test Node không chạm tới), phần giải mã base64url + UTF-8 được viết bằng JS thuần bên dưới.
 */

/** Coi token là hết hạn sớm hơn `exp` thật chừng này giây, để request không đi kèm một token
 *  chết giữa chừng. */
export const EXPIRY_SKEW_SECONDS = 60;

export function hasUsableToken(token: string | null | undefined): token is string {
  return !!token && token !== "null" && token !== "undefined";
}

const B64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** base64 (đã đổi từ base64url và đã đệm "=") -> byte thô. Trả null nếu dữ liệu sai định dạng. */
function base64ToBytes(base64: string): number[] | null {
  const bytes: number[] = [];
  let buffer = 0;
  let bitsCollected = 0;

  for (const char of base64) {
    if (char === "=") break;
    const value = B64_ALPHABET.indexOf(char);
    if (value === -1) return null;

    buffer = (buffer << 6) | value;
    bitsCollected += 6;
    if (bitsCollected >= 8) {
      bitsCollected -= 8;
      bytes.push((buffer >> bitsCollected) & 0xff);
    }
  }

  return bytes;
}

/** Byte UTF-8 -> chuỗi. Phải xử lý chuỗi nhiều byte vì JWT có thể chứa tên có dấu. */
function bytesToUtf8(bytes: number[]): string {
  let out = "";

  for (let i = 0; i < bytes.length; ) {
    const byte = bytes[i];
    let codePoint: number;
    let extraBytes: number;

    if (byte < 0x80) {
      codePoint = byte;
      extraBytes = 0;
    } else if ((byte & 0xe0) === 0xc0) {
      codePoint = byte & 0x1f;
      extraBytes = 1;
    } else if ((byte & 0xf0) === 0xe0) {
      codePoint = byte & 0x0f;
      extraBytes = 2;
    } else if ((byte & 0xf8) === 0xf0) {
      codePoint = byte & 0x07;
      extraBytes = 3;
    } else {
      return ""; // byte đầu không hợp lệ, nơi gọi coi "" là không đọc được
    }

    if (i + extraBytes >= bytes.length) return ""; // chuỗi nhiều byte bị cắt cụt
    for (let n = 1; n <= extraBytes; n++) {
      const continuation = bytes[i + n];
      if ((continuation & 0xc0) !== 0x80) return "";
      codePoint = (codePoint << 6) | (continuation & 0x3f);
    }

    out += String.fromCodePoint(codePoint);
    i += extraBytes + 1;
  }

  return out;
}

/** Giải mã payload của JWT. Trả null nếu sai định dạng; nơi gọi phải hiểu null là
 *  "coi như hết hạn" và đi đường refresh. */
export function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;

    // base64url -> base64, rồi đệm cho độ dài chia hết cho 4.
    let base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    base64 += "=".repeat((4 - (base64.length % 4)) % 4);

    const bytes = base64ToBytes(base64);
    if (!bytes || bytes.length === 0) return null;

    const json = bytesToUtf8(bytes);
    if (!json) return null;

    const parsed = JSON.parse(json);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * True khi token thiếu, không đọc được, không có `exp`, hoặc sẽ hết hạn trong vòng
 * EXPIRY_SKEW_SECONDS. Mọi trường hợp đó đều nên đưa nơi gọi sang đường refresh,
 * vì token không đọc được thì không thể tin dùng.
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
