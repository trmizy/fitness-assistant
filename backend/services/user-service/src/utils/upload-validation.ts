import path from "path";

export const ALLOWED_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "application/pdf",
]);
export const ALLOWED_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".pdf"]);

// Kiểm tên file client khai báo: chặn ký tự NUL, path traversal, đường dẫn tuyệt đối và ký tự đặc biệt của shell.
// Trả về thông báo lỗi, hoặc null nếu hợp lệ.
export function validateUploadFilename(originalname: string): string | null {
  if (originalname.includes("\0"))
    return "Filename contains invalid characters.";
  if (/\.\.[/\\]/.test(originalname))
    return "Filename contains a path traversal sequence.";
  if (path.isAbsolute(originalname))
    return "Filename must not be an absolute path.";
  if (/[;&|`$<>]/.test(originalname))
    return "Filename contains disallowed special characters.";
  return null;
}

// Kiểm MIME và đuôi file mà client khai báo (jpeg/png/pdf). Chỉ là kiểm tra khai báo, không đọc nội dung file.
export function validateUploadMime(
  mimetype: string,
  originalname: string,
): string | null {
  if (!ALLOWED_MIME_TYPES.has(mimetype)) {
    return `File type '${mimetype}' not allowed. Accepted: image/jpeg, image/png, application/pdf.`;
  }
  const ext = path.extname(originalname).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    return `File extension '${ext}' not allowed. Accepted: .jpg, .jpeg, .png, .pdf.`;
  }
  return null;
}
