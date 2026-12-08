// serverless-http chỉ base64-hoá body khi content-type khớp danh sách này (API Gateway HTTP API payload v2).
// Thiếu danh sách -> Buffer nhị phân bị stringify UTF-8 (EF BF BD) và file tải về hỏng. JSON/text không nằm trong
// danh sách nên vẫn trả nguyên văn.
export const LAMBDA_BINARY_CONTENT_TYPES: string[] = [
  "image/*",
  "audio/*",
  "video/*",
  "application/pdf",
  "application/octet-stream",
  "application/zip",
];
