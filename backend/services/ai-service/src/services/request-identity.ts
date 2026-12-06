import { AsyncLocalStorage } from "node:async_hooks";
import type { Request, Response, NextFunction } from "express";

/**
 * Định danh ổn định của MỘT ý định người dùng (một lần gửi chat), do client tạo trước khi gửi và dùng lại cho
 * mọi lần thử lại của lần gửi đó (vd refresh token 401 rồi gửi lại). Nó đi trong trường `clientRequestId` của body
 * /ai/ask và /ai/ask/stream hiện có (không thêm header mới: không phải đụng cấu hình CORS của API Gateway).
 *
 * Đây KHÔNG phải xác thực/phân quyền: nó chỉ đặt tên cho một request nằm trong không gian riêng của người gọi đã
 * được xác thực (thao tác sinh là duy nhất theo cặp actor đã xác thực + key) và được gắn với fingerprint của request,
 * nên dùng lại cùng key với input khác sẽ bị từ chối. Client không gửi (bản cũ) thì dùng cách suy ra cũ, yếu hơn,
 * mô tả trong fitness-agent.service.ts.
 */
export type RequestIdentity = { clientRequestId: string | null };

// Lưu clientRequestId theo từng request bằng AsyncLocalStorage để tầng sâu đọc được mà không phải truyền tham số.
// Danh tính người dùng KHÔNG nằm ở đây: nó đến từ token đã xác thực (requireAuth), không phải từ nội dung request.
const storage = new AsyncLocalStorage<RequestIdentity>();

// Chỉ nhận id gồm chữ/số/gạch ngang dài 8-64 ký tự; giá trị khác bị coi như không gửi (null) chứ không báo lỗi.
const SAFE_ID = /^[A-Za-z0-9-]{8,64}$/;

/** Gắn SAU requireAuth và bước validate body. */
export function bindRequestIdentity(req: Request, _res: Response, next: NextFunction): void {
  const raw = (req.body as { clientRequestId?: unknown } | undefined)?.clientRequestId;
  const clientRequestId = typeof raw === "string" && SAFE_ID.test(raw) ? raw : null;
  storage.run({ clientRequestId }, () => next());
}

export function currentClientRequestId(): string | null {
  return storage.getStore()?.clientRequestId ?? null;
}

/** Điểm tiêm cho test: chạy `fn` như thể đang xử lý một request mang `clientRequestId`. */
export function withClientRequestId<T>(clientRequestId: string | null, fn: () => T): T {
  return storage.run({ clientRequestId }, fn);
}
