import { createHash, randomUUID } from "node:crypto";

// Băm SHA-256 (hex), dùng làm hash nội dung để phát hiện tài liệu/chunk trùng.
export function sha256(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

// Tạo UUID ổn định (cùng input luôn ra cùng ID) từ SHA-256, gắn bit version 4 và variant RFC 4122.
// Dùng làm point ID trong vector store để ingest lại thì ghi đè đúng điểm cũ, không sinh bản sao.
export function stableUuid(input: string): string {
  const hex = sha256(input);
  const variant = ((Number.parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `${variant}${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join("-");
}

export function newId(): string {
  return randomUUID();
}
