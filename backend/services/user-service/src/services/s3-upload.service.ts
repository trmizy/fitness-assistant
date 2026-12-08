import { randomUUID } from "crypto";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

let s3Client: S3Client | null = null;

function getS3Client(): S3Client {
  if (!s3Client) {
    s3Client = new S3Client({
      region: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION,
    });
  }
  return s3Client;
}

export const UPLOAD_BUCKET_ENV = "USER_UPLOAD_BUCKET";
export const DEFAULT_PRESIGN_EXPIRY_SECONDS = 300;
export const PROFILE_PHOTO_PREFIX = "profile-photos";
export const PT_APPLICATION_PREFIX = "pt-applications";
export const CONTRACT_PREFIX = "contracts";

const ALLOWED_PROFILE_PHOTO_CONTENT_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
]);

const ALLOWED_PT_DOCUMENT_CONTENT_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "application/pdf",
]);

const EXTENSION_BY_CONTENT_TYPE: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "application/pdf": "pdf",
};

export interface PresignedUploadTarget {
  uploadUrl: string;
  key: string;
  url: string;
  previewUrl: string;
  expiresInSeconds: number;
  maxBytes?: number;
}

export interface ProfilePhotoUploadTarget {
  uploadUrl: string;
  key: string;
  photoUrl: string;
  previewUrl: string;
  expiresInSeconds: number;
  maxBytes: number;
}

export const UPLOAD_STORAGE_NOT_CONFIGURED = "UPLOAD_STORAGE_NOT_CONFIGURED";

function getUploadBucket(): string {
  const bucket = process.env[UPLOAD_BUCKET_ENV];
  if (!bucket) {
    // Môi trường không có bucket upload là "dịch vụ không khả dụng" (503), không phải lỗi nội bộ, và mã máy đọc được cho phép client
    // chuyển sang cách khác (mobile chuyển sang route multipart). Giữ nguyên câu tiếng Anh "... is not configured" vì
    // đường dự phòng của mobile vẫn khớp theo chuỗi này.
    throw {
      status: 503,
      code: UPLOAD_STORAGE_NOT_CONFIGURED,
      message: `${UPLOAD_BUCKET_ENV} is not configured`,
    };
  }
  return bucket;
}

// Từ chối key S3 rỗng, bắt đầu bằng "/", chứa "\" hoặc có đoạn rỗng/"."/".." (chống path traversal).
export function assertSafeS3Key(key: string): void {
  if (
    !key ||
    key.startsWith("/") ||
    key.includes("\\") ||
    key.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    throw { status: 400, message: "Invalid S3 object key" };
  }
}

export function s3RefForKey(key: string): string {
  assertSafeS3Key(key);
  return `s3://${key}`;
}

export function isS3Ref(value: string | null | undefined): value is string {
  return typeof value === "string" && value.startsWith("s3://");
}

export function keyFromS3Ref(ref: string): string {
  if (!isS3Ref(ref)) {
    throw { status: 400, message: "Invalid S3 reference" };
  }
  const key = ref.slice("s3://".length);
  assertSafeS3Key(key);
  return key;
}

// Key phải an toàn và nằm dưới "<prefix>/"; dùng để kiểm một key có thuộc về user (prefix chứa userId) hay không.
export function isKeyWithinPrefix(key: string, prefix: string): boolean {
  try {
    assertSafeS3Key(key);
    return key.startsWith(`${prefix}/`);
  } catch {
    return false;
  }
}

// Link PUT presigned (client upload thẳng lên S3); hết hạn sau DEFAULT_PRESIGN_EXPIRY_SECONDS (300 giây) nếu không truyền.
export async function createPresignedPutObject(params: {
  key: string;
  contentType: string;
  expiresInSeconds?: number;
}): Promise<string> {
  assertSafeS3Key(params.key);
  const command = new PutObjectCommand({
    Bucket: getUploadBucket(),
    Key: params.key,
    ContentType: params.contentType,
  });
  return getSignedUrl(getS3Client(), command, {
    expiresIn: params.expiresInSeconds ?? DEFAULT_PRESIGN_EXPIRY_SECONDS,
  });
}

export async function createPresignedGetObject(params: {
  key: string;
  expiresInSeconds?: number;
}): Promise<string> {
  assertSafeS3Key(params.key);
  const command = new GetObjectCommand({
    Bucket: getUploadBucket(),
    Key: params.key,
  });
  return getSignedUrl(getS3Client(), command, {
    expiresIn: params.expiresInSeconds ?? DEFAULT_PRESIGN_EXPIRY_SECONDS,
  });
}

export async function putPrivateObject(params: {
  key: string;
  body: Buffer | Uint8Array | string;
  contentType: string;
}): Promise<string> {
  assertSafeS3Key(params.key);
  await getS3Client().send(
    new PutObjectCommand({
      Bucket: getUploadBucket(),
      Key: params.key,
      Body: params.body,
      ContentType: params.contentType,
    }),
  );
  return s3RefForKey(params.key);
}

// Object có tồn tại trong bucket upload không (HEAD). "Không có" (404/NotFound/NoSuchKey) trả false. S3 trả 403 (không phải 404) cho key vắng khi role không có
// s3:ListBucket (role Lambda user hiện chỉ có Get/Put/Delete theo prefix) nên 403 cũng coi là "không đọc được" = false; hệ quả an toàn là sinh lại PDF.
// Lỗi khác (mạng, 5xx) ném lên.
export async function privateObjectExists(key: string): Promise<boolean> {
  assertSafeS3Key(key);
  try {
    await getS3Client().send(
      new HeadObjectCommand({ Bucket: getUploadBucket(), Key: key }),
    );
    return true;
  } catch (e: any) {
    if (
      e?.name === "NotFound" ||
      e?.name === "NoSuchKey" ||
      e?.name === "Forbidden" ||
      e?.name === "AccessDenied" ||
      e?.$metadata?.httpStatusCode === 404 ||
      e?.$metadata?.httpStatusCode === 403
    ) {
      return false;
    }
    throw e;
  }
}

export async function deletePrivateObject(key: string): Promise<void> {
  assertSafeS3Key(key);
  await getS3Client().send(
    new DeleteObjectCommand({
      Bucket: getUploadBucket(),
      Key: key,
    }),
  );
}

// Cấp link upload ảnh đại diện: chỉ jpeg/png/webp, key nằm dưới profile-photos/<userId>/, tối đa 5 MB (maxBytes trả cho client, không được S3 ép ở link).
export async function createProfilePhotoUploadUrl(
  userId: string,
  contentType: string,
): Promise<ProfilePhotoUploadTarget> {
  if (!ALLOWED_PROFILE_PHOTO_CONTENT_TYPES.has(contentType)) {
    throw {
      status: 400,
      message: "contentType must be one of: image/jpeg, image/png, image/webp",
    };
  }

  const extension = EXTENSION_BY_CONTENT_TYPE[contentType];
  const key = `${PROFILE_PHOTO_PREFIX}/${userId}/${randomUUID()}.${extension}`;
  const [uploadUrl, previewUrl] = await Promise.all([
    createPresignedPutObject({ key, contentType }),
    createPresignedGetObject({ key }),
  ]);

  return {
    uploadUrl,
    key,
    photoUrl: s3RefForKey(key),
    previewUrl,
    expiresInSeconds: DEFAULT_PRESIGN_EXPIRY_SECONDS,
    maxBytes: 5 * 1024 * 1024,
  };
}

export function isOwnProfilePhotoKey(userId: string, key: string): boolean {
  return isKeyWithinPrefix(key, `${PROFILE_PHOTO_PREFIX}/${userId}`);
}

export function profilePhotoUrlForKey(key: string): string {
  return s3RefForKey(key);
}

export async function toSignedProfilePhotoUrl(
  photoUrl: string | null | undefined,
): Promise<string | null> {
  if (!photoUrl) return photoUrl ?? null;
  if (!isS3Ref(photoUrl)) return photoUrl;
  const key = keyFromS3Ref(photoUrl);
  if (!isKeyWithinPrefix(key, PROFILE_PHOTO_PREFIX)) return photoUrl;
  return createPresignedGetObject({ key });
}

/**
 * Giống toSignedProfilePhotoUrl, dùng cho ảnh của user KHÁC nằm trong response danh sách/chi tiết.
 * Khác biệt có chủ đích (để một giá trị lưu bất thường không làm hỏng hay làm lộ dữ liệu trong response của người khác):
 *  - ref `s3://` không nằm dưới `profile-photos/` (hoặc sai dạng) thành null: không ký và không trả nguyên ref lưu trữ thô;
 *  - ký thất bại (vd thiếu biến env bucket) thành null thay vì ném lỗi làm hỏng cả danh sách;
 *  - đường dẫn cũ `/uploads/...` và URL http(s) giữ nguyên.
 * Presign (getSignedUrl) chỉ là phép tính HMAC cục bộ, không gọi S3 nên ký hàng loạt rất rẻ.
 */
export async function toSignedOtherUserPhotoUrl(
  photoUrl: string | null | undefined,
): Promise<string | null> {
  if (!photoUrl) return photoUrl ?? null;
  if (!isS3Ref(photoUrl)) return photoUrl;
  try {
    const key = keyFromS3Ref(photoUrl);
    if (!isKeyWithinPrefix(key, PROFILE_PHOTO_PREFIX)) return null;
    return await createPresignedGetObject({ key });
  } catch {
    return null;
  }
}

// Cấp link upload giấy tờ ứng tuyển PT: chỉ jpeg/png/pdf, key nằm dưới pt-applications/<userId>/, tối đa 10 MB (maxBytes chỉ báo cho client).
export async function createPtApplicationDocumentUploadUrl(
  userId: string,
  contentType: string,
): Promise<PresignedUploadTarget> {
  if (!ALLOWED_PT_DOCUMENT_CONTENT_TYPES.has(contentType)) {
    throw {
      status: 400,
      message: "contentType must be one of: image/jpeg, image/png, application/pdf",
    };
  }

  const extension = EXTENSION_BY_CONTENT_TYPE[contentType];
  const key = `${PT_APPLICATION_PREFIX}/${userId}/${randomUUID()}.${extension}`;
  const [uploadUrl, previewUrl] = await Promise.all([
    createPresignedPutObject({ key, contentType }),
    createPresignedGetObject({ key }),
  ]);

  return {
    uploadUrl,
    key,
    url: s3RefForKey(key),
    previewUrl,
    expiresInSeconds: DEFAULT_PRESIGN_EXPIRY_SECONDS,
    maxBytes: 10 * 1024 * 1024,
  };
}

// True nếu key nằm dưới pt-applications/<userId>/ của chính user này (chặn dùng key của người khác).
export function isOwnPtApplicationDocumentKey(
  userId: string,
  key: string,
): boolean {
  return isKeyWithinPrefix(key, `${PT_APPLICATION_PREFIX}/${userId}`);
}

export function ptApplicationDocumentUrlForKey(key: string): string {
  if (!isKeyWithinPrefix(key, PT_APPLICATION_PREFIX)) {
    throw { status: 400, message: "Invalid PT application document key" };
  }
  return s3RefForKey(key);
}

export function contractPdfKey(contractId: string): string {
  return `${CONTRACT_PREFIX}/${contractId}/contract.pdf`;
}
