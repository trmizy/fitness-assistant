import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

/**
 * Lưu file bằng chứng trên đĩa LOCAL, CHỈ DEV / TEST, CHỈ DỮ LIỆU GIẢ (lưu trữ production và chính sách lưu giữ đang bị chặn). Bên gọi kiểm cờ fail-closed DISPUTE_CASE_EVIDENCE_STORAGE_ENABLED; module này chỉ lo các byte.
 *
 *  - Thư mục: DISPUTE_CASE_EVIDENCE_DIR, mặc định <os tmp>/gymini-dispute-evidence-test. Không bao giờ user-service/uploads (dữ liệu khác nằm ở đó): thư mục nằm trong bất kỳ thư mục `uploads` nào của service bị từ chối.
 *  - File được định danh bằng khoá mờ `<caseId>/<uuid ngẫu nhiên>.<ext>` chỉ server ghi vào DB. Khoá không bao giờ lấy từ request nên request không đặt tên được đường dẫn.
 *  - Loại file được quyết từ các BYTE (magic number) và phải khớp MIME khai báo; kích thước bị chặn.
 *  - Server tính sha256 trên các byte đã lưu; khi đọc thì tính lại và từ chối file không còn khớp (toàn vẹn).
 *  - AWS Lambda (AWS_LAMBDA_FUNCTION_NAME + USER_UPLOAD_BUCKET đều được đặt): /tmp của Lambda KHÔNG dùng chung giữa các instance và mất khi tái chế, nên file đi vào S3 (cùng bucket upload của user-service), dưới tiền tố
 *    `contracts/dispute-evidence/` (nằm trong quyền IAM `contracts/*` mà role user-lambda đã có: không cần đổi IAM). Khoá lưu trong DB vẫn là `<caseId>/<uuid>.<ext>` (mờ, không đổi); chỉ vị trí vật lý khác. Mọi kiểm tra
 *    (loại từ byte, kích thước, sha256 khi đọc lại) giữ nguyên như ở đĩa. Ngoài Lambda (dev / test / e2e) vẫn dùng đĩa local.
 */
export const MAX_EVIDENCE_BYTES = 5 * 1024 * 1024;
/** Số file bằng chứng MỘT bên được đính vào MỘT hồ sơ (tài liệu thiết kế không nêu con số; 10 x 5 MB = tối đa 50 MB mỗi bên mỗi hồ sơ). */
export const MAX_EVIDENCE_FILES_PER_PARTY = 10;
/** `source` của bằng chứng mà file do bên nộp được lưu dưới (số lượng theo từng bên được đếm trên nó). */
export const PARTY_FILE_SOURCE = "party.external_document_file";
export const ALLOWED_MIME: Readonly<Record<string, string>> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "application/pdf": "pdf" };

/** Tiền tố S3 của file bằng chứng dispute (dưới `contracts/` để dùng chính quyền IAM sẵn có của user-lambda). */
export const S3_EVIDENCE_PREFIX = "contracts/dispute-evidence";

/** Backend S3 chỉ khi đang ở trong Lambda thật VÀ bucket upload đã được cấu hình; mọi nơi khác dùng đĩa. */
export const useS3Storage = (env: NodeJS.ProcessEnv = process.env): boolean => !!env.AWS_LAMBDA_FUNCTION_NAME && !!env.USER_UPLOAD_BUCKET;

export interface EvidenceS3Port {
  put(bucket: string, key: string, body: Buffer, contentType: string): Promise<void>;
  get(bucket: string, key: string): Promise<Buffer | null>;
  del(bucket: string, key: string): Promise<void>;
}

let s3Client: S3Client | null = null;
const defaultS3: EvidenceS3Port = {
  async put(bucket, key, body, contentType) {
    s3Client ??= new S3Client({ region: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION });
    await s3Client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType }));
  },
  async get(bucket, key) {
    s3Client ??= new S3Client({ region: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION });
    try {
      const out = await s3Client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      return out.Body ? Buffer.from(await out.Body.transformToByteArray()) : null;
    } catch (e: any) {
      if (e?.name === "NoSuchKey" || e?.$metadata?.httpStatusCode === 404) return null;
      throw e;
    }
  },
  async del(bucket, key) {
    s3Client ??= new S3Client({ region: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION });
    await s3Client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
  },
};
let s3: EvidenceS3Port = defaultS3;
/** ĐIỂM CHÈN CHO TEST: thay S3 thật. */
export const __setEvidenceS3ForTests = (port: EvidenceS3Port | null): void => {
  s3 = port ?? defaultS3;
};
const s3Key = (key: string) => `${S3_EVIDENCE_PREFIX}/${key}`;

export function storageDir(env: NodeJS.ProcessEnv = process.env): string {
  const dir = path.resolve(env.DISPUTE_CASE_EVIDENCE_DIR || path.join(os.tmpdir(), "gymini-dispute-evidence-test"));
  const serviceUploads = path.resolve(__dirname, "..", "..", "..", "uploads");
  const inside = (a: string, b: string) => a === b || a.startsWith(b + path.sep);
  if (inside(dir, serviceUploads) || inside(dir, path.resolve(process.cwd(), "uploads")) || dir.split(path.sep).includes("uploads")) {
    throw Object.assign(new Error("EVIDENCE_DIR_REFUSED: the evidence directory must not be inside an 'uploads' folder"), { code: "EVIDENCE_DIR_REFUSED" });
  }
  return dir;
}

export const sha256Buffer = (b: Buffer) => createHash("sha256").update(b).digest("hex");

/** The MIME type the BYTES say they are (jpeg / png / webp / pdf), or null. */
export function sniffMime(b: Buffer): string | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (b.length >= 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  if (b.length >= 5 && b.subarray(0, 5).toString("latin1") === "%PDF-") return "application/pdf";
  return null;
}

export interface StoredFile {
  key: string;
  sha256: string;
  sizeBytes: number;
  mime: string;
}

export async function storeFile(caseId: string, bytes: Buffer, mime: string): Promise<StoredFile> {
  const ext = ALLOWED_MIME[mime];
  if (!ext) throw new Error("mime not allowed");
  const key = `${caseId}/${randomUUID()}.${ext}`;
  if (useS3Storage()) {
    await s3.put(process.env.USER_UPLOAD_BUCKET as string, s3Key(key), bytes, mime);
    return { key, sha256: sha256Buffer(bytes), sizeBytes: bytes.length, mime };
  }
  const full = path.join(storageDir(), key);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, bytes, { flag: "wx" });
  return { key, sha256: sha256Buffer(bytes), sizeBytes: bytes.length, mime };
}

const KEY_RE = /^[0-9a-f-]{36}\/[0-9a-f-]{36}\.(jpg|png|webp|pdf)$/;

/** Đọc các byte đã lưu và kiểm lại hash ghi lúc upload. Ném EVIDENCE_FILE_MISSING / EVIDENCE_FILE_INTEGRITY. */
export async function readVerified(key: string, expectedSha256: string): Promise<Buffer> {
  if (!KEY_RE.test(key)) throw Object.assign(new Error("bad storage key"), { code: "EVIDENCE_FILE_MISSING" });
  let bytes: Buffer;
  if (useS3Storage()) {
    const got = await s3.get(process.env.USER_UPLOAD_BUCKET as string, s3Key(key));
    if (!got) throw Object.assign(new Error("file missing"), { code: "EVIDENCE_FILE_MISSING" });
    bytes = got;
  } else {
    const dir = storageDir();
    const full = path.resolve(dir, key);
    if (!full.startsWith(dir + path.sep)) throw Object.assign(new Error("bad storage key"), { code: "EVIDENCE_FILE_MISSING" });
    try {
      bytes = await fs.readFile(full);
    } catch {
      throw Object.assign(new Error("file missing"), { code: "EVIDENCE_FILE_MISSING" });
    }
  }
  if (sha256Buffer(bytes) !== expectedSha256) throw Object.assign(new Error("stored file does not match its recorded sha256"), { code: "EVIDENCE_FILE_INTEGRITY" });
  return bytes;
}

export async function removeFile(key: string): Promise<void> {
  if (!KEY_RE.test(key)) return;
  if (useS3Storage()) {
    await s3.del(process.env.USER_UPLOAD_BUCKET as string, s3Key(key)).catch(() => {});
    return;
  }
  await fs.rm(path.join(storageDir(), key), { force: true }).catch(() => {});
}
