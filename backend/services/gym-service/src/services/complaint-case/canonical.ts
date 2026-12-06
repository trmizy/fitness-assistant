import { createHash } from "node:crypto";

/**
 * JSON chuẩn tắc để băm bằng chứng (DISPUTE CASE slice 1): khóa sắp xếp đệ quy, bỏ `undefined`, Date / Prisma.Decimal
 * (mọi thứ có toJSON) được đổi sang dạng JSON của chúng trước. Hai payload cùng nội dung nhưng khác thứ tự khóa, hoặc
 * đọc lại từ cột jsonb, băm ra cùng giá trị; nhờ đó "thu thập lại" phân biệt được thay đổi thật với việc chỉ đọc lại.
 */
export function canonicalize(value: unknown): unknown {
  if (value === null) return null;
  if (typeof value === "undefined") return undefined;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "object" && typeof (value as { toJSON?: unknown }).toJSON === "function") {
    return canonicalize((value as { toJSON: () => unknown }).toJSON());
  }
  if (Array.isArray(value)) return value.map((v) => (typeof v === "undefined" ? null : canonicalize(v)));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as object).sort()) {
      const v = canonicalize((value as Record<string, unknown>)[key]);
      if (typeof v !== "undefined") out[key] = v;
    }
    return out;
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value) ?? null);
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** sha256 (hex) của JSON chuẩn tắc của một payload: `contentHash` của một dòng bằng chứng / lời khai. */
export function contentHashOf(payload: unknown): string {
  return sha256Hex(canonicalJson(payload));
}
