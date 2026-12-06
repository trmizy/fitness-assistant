import crypto from "crypto";
import { logger } from "@gym-coach/shared";

/**
 * Link ký HMAC, sống ngắn, cho giấy tờ trong hồ sơ ứng tuyển PT (CCCD mặt trước/sau, ảnh chân dung, chứng chỉ, media khác).
 *
 * Vì sao dùng link ký mà không dùng endpoint yêu cầu Bearer token: các giấy tờ này hiển thị bằng thẻ `<img src=...>` thường
 * trong trang admin duyệt hồ sơ và màn xem lại của chính ứng viên, mà `<img>` của trình duyệt không gửi được header
 * Authorization. Vì vậy việc kiểm quyền (chủ hồ sơ / ADMIN) phải làm lúc SINH link (trong getMe/getById/listApplications,
 * vốn đã nằm sau authMiddleware và các route chỉ cho chủ đơn hoặc ADMIN), không phải lúc tải ảnh. Chữ ký là bằng chứng mang theo
 * rằng việc sinh link đã được cấp quyền; link hết hạn nhanh để giảm rủi ro nếu bị lộ (ảnh chụp màn hình, lịch sử trình duyệt, log proxy...).
 */

const SECRET = process.env.PT_DOCUMENT_URL_SECRET || process.env.INTERNAL_SERVICE_SECRET || "";
const IS_PRODUCTION = process.env.NODE_ENV === "production";

if (IS_PRODUCTION && (!SECRET || SECRET.length < 32)) {
  logger.error(
    "PT_DOCUMENT_URL_SECRET/INTERNAL_SERVICE_SECRET missing or under 32 chars in production — PT document links will be rejected.",
  );
}

// Secret dự phòng chỉ cho dev/test để chạy local không cần cấu hình thêm. Production đáng lẽ luôn có secret thật (lúc khởi động
// đã log lỗi nếu secret thiếu hoặc dưới 32 ký tự); đoạn mã này không tự chặn việc dùng secret dự phòng trong production.
const EFFECTIVE_SECRET = SECRET || "dev-only-insecure-pt-doc-secret-change-me";

const TTL_MS = 5 * 60 * 1000; // 5 phút: đủ để dựng xong một trang, ngắn nếu link bị lộ
const PT_APPLICATIONS_PREFIX = "/uploads/pt-applications/";
const PT_APPLICATIONS_S3_REF_PREFIX = "s3://pt-applications/";

// Chữ ký HMAC-SHA256 của "tên file:hạn". Dùng cho giấy tờ lưu trên đĩa local.
function sign(filename: string, exp: number): string {
  return crypto.createHmac("sha256", EFFECTIVE_SECRET).update(`${filename}:${exp}`).digest("hex");
}

function signedUrlFor(filename: string): string {
  const exp = Date.now() + TTL_MS;
  const sig = sign(filename, exp);
  return `/pt-applications/documents/${encodeURIComponent(filename)}?exp=${exp}&sig=${sig}`;
}

// Dùng cho giấy tờ lưu trên S3: tiền tố "s3:" trong chuỗi ký để chữ ký của file local và của S3 không dùng lẫn cho nhau được.
function signS3Key(key: string, exp: number): string {
  return crypto
    .createHmac("sha256", EFFECTIVE_SECRET)
    .update(`s3:${key}:${exp}`)
    .digest("hex");
}

// Key S3 hợp lệ phải nằm dưới pt-applications/ và không có đoạn rỗng, "." hay ".." (chống path traversal).
function isSafeS3PtApplicationKey(key: string): boolean {
  return (
    key.startsWith("pt-applications/") &&
    !key.startsWith("/") &&
    !key.includes("\\") &&
    !key.split("/").some((part) => part === "" || part === "." || part === "..")
  );
}

function signedS3UrlFor(key: string): string {
  const exp = Date.now() + TTL_MS;
  const sig = signS3Key(key, exp);
  return `/pt-applications/documents/s3?key=${encodeURIComponent(key)}&exp=${exp}&sig=${sig}`;
}

/** Đổi URL lưu trong DB (`/uploads/pt-applications/<filename>` hoặc `s3://pt-applications/...`) thành link ký có hạn ngắn.
 * Giá trị không khớp (null, URL bên ngoài, ...) được trả nguyên; ref S3 có key không an toàn thì trả null. */
export function toSignedPtDocumentUrl(storedUrl: string | null | undefined): string | null {
  if (!storedUrl) return storedUrl ?? null;
  if (storedUrl.startsWith(PT_APPLICATIONS_S3_REF_PREFIX)) {
    const key = storedUrl.slice("s3://".length);
    if (!isSafeS3PtApplicationKey(key)) return null;
    return signedS3UrlFor(key);
  }
  if (!storedUrl.startsWith(PT_APPLICATIONS_PREFIX)) return storedUrl;
  const filename = storedUrl.slice(PT_APPLICATIONS_PREFIX.length);
  return signedUrlFor(filename);
}

// Kiểm link file local: phải có exp + sig, chưa hết hạn, và chữ ký khớp (so sánh timingSafeEqual).
export function verifyDocumentUrl(filename: string, exp?: string, sig?: string): boolean {
  if (!exp || !sig) return false;
  const expNum = Number(exp);
  if (!Number.isFinite(expNum) || Date.now() > expNum) return false;
  const expected = sign(filename, expNum);
  const expectedBuf = Buffer.from(expected, "utf-8");
  const sigBuf = Buffer.from(sig, "utf-8");
  if (expectedBuf.length !== sigBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, sigBuf);
}

// Giống verifyDocumentUrl nhưng cho key S3; key không an toàn bị loại ngay trước khi kiểm chữ ký.
export function verifyDocumentS3Key(key: string, exp?: string, sig?: string): boolean {
  if (!isSafeS3PtApplicationKey(key)) return false;
  if (!exp || !sig) return false;
  const expNum = Number(exp);
  if (!Number.isFinite(expNum) || Date.now() > expNum) return false;
  const expected = signS3Key(key, expNum);
  const expectedBuf = Buffer.from(expected, "utf-8");
  const sigBuf = Buffer.from(sig, "utf-8");
  if (expectedBuf.length !== sigBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, sigBuf);
}

const SIGNED_DOCUMENT_PREFIX = "/pt-applications/documents/";

/**
 * Đưa URL tài liệu về dạng chuẩn, ổn định trước khi ghi DB, dù frontend gửi lại đường dẫn gốc
 * `/uploads/pt-applications/<filename>` hay link ký `/pt-applications/documents/<filename>?exp=...&sig=...` nhận được từ lần đọc trước.
 * Nếu không làm vậy, lưu nháp sẽ ghi luôn một link sắp hết hạn thành giá trị lưu vĩnh viễn. Hàm này được dùng ở mọi đường ghi
 * (saveDraft/certificates/media) để nguyên tắc "ký khi đọc, chuẩn hoá khi ghi" đúng bất kể client gửi lại dạng nào.
 */
export function canonicalizePtDocumentUrl(url: string | null | undefined): string | null | undefined {
  if (!url) return url;
  if (url.startsWith(PT_APPLICATIONS_S3_REF_PREFIX)) return url;
  if (url.startsWith("/pt-applications/documents/s3?")) {
    const parsed = new URL(url, "http://internal.local");
    const key = parsed.searchParams.get("key");
    if (key && isSafeS3PtApplicationKey(key)) return `s3://${key}`;
    return null;
  }
  if (!url.startsWith(SIGNED_DOCUMENT_PREFIX)) return url;
  const withoutPrefix = url.slice(SIGNED_DOCUMENT_PREFIX.length);
  const filename = decodeURIComponent(withoutPrefix.split("?")[0]);
  return `/uploads/pt-applications/${filename}`;
}

/** Ký lại mọi trường URL tài liệu đã biết trên một hồ sơ PT (kể cả mảng certificates/media lồng bên trong).
 * Làm việc trên một bản sao nông, không sửa object gốc/dòng DB. */
export function signPtApplicationDocumentUrls<T extends Record<string, any>>(app: T): T {
  if (!app) return app;
  const result: any = { ...app };
  if ("idCardFrontUrl" in result) result.idCardFrontUrl = toSignedPtDocumentUrl(result.idCardFrontUrl);
  if ("idCardBackUrl" in result) result.idCardBackUrl = toSignedPtDocumentUrl(result.idCardBackUrl);
  if ("portraitPhotoUrl" in result) result.portraitPhotoUrl = toSignedPtDocumentUrl(result.portraitPhotoUrl);
  if (Array.isArray(result.certificates)) {
    result.certificates = result.certificates.map((c: any) => ({
      ...c,
      certificateFileUrl: toSignedPtDocumentUrl(c.certificateFileUrl),
    }));
  }
  if (Array.isArray(result.media)) {
    result.media = result.media.map((m: any) => ({
      ...m,
      fileUrl: toSignedPtDocumentUrl(m.fileUrl),
    }));
  }
  return result;
}
