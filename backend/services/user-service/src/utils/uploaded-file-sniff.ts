import fs from "node:fs/promises";
import type { NextFunction, Request, Response } from "express";
import { sniffMime } from "../services/dispute-case/evidence-storage";

/**
 * fileFilter của multer chỉ thấy thứ client KHAI BÁO (tên file + Content-Type). Middleware này chạy SAU khi multer đã ghi file xuống đĩa
 * và xét các byte thật (magic number, dùng chung `sniffMime` với luồng upload bằng chứng dispute): chỉ JPEG / PNG / WEBP / PDF.
 * File không thuộc danh sách `allowed` bị xoá khỏi đĩa và trả 400 bằng tiếng Việt; controller không bao giờ thấy file đó.
 */
export type SniffedType = "image/jpeg" | "image/png" | "image/webp" | "application/pdf";

/** Đọc 16 byte đầu của file đã lưu và trả về loại file theo BYTE thật (hoặc null nếu không nhận ra / không đọc được). */
export async function sniffFileOnDisk(filePath: string): Promise<string | null> {
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(filePath, "r");
    const head = Buffer.alloc(16);
    const { bytesRead } = await handle.read(head, 0, 16, 0);
    return sniffMime(head.subarray(0, bytesRead));
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

export function requireRealFileType(allowed: readonly SniffedType[], message: string, code: string) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const file = (req as Request & { file?: { path?: string } }).file;
    // không có file: để controller tự trả lỗi "chưa chọn tệp"
    if (!file?.path) return next();
    const real = await sniffFileOnDisk(file.path);
    if (real && (allowed as readonly string[]).includes(real)) return next();
    await fs.rm(file.path, { force: true }).catch(() => {});
    res.status(400).json({ error: message, code });
  };
}

export const requireRealAvatarImage = requireRealFileType(
  ["image/jpeg", "image/png", "image/webp"],
  "Ảnh đại diện không hợp lệ: chỉ nhận ảnh JPG, PNG hoặc WEBP thật (nội dung tệp phải đúng định dạng ảnh)",
  "INVALID_IMAGE_FILE",
);

export const requireRealPtDocument = requireRealFileType(
  ["image/jpeg", "image/png", "application/pdf"],
  "Tệp không hợp lệ: chỉ nhận ảnh JPG, PNG hoặc PDF thật (nội dung tệp phải đúng định dạng)",
  "INVALID_DOCUMENT_FILE",
);
