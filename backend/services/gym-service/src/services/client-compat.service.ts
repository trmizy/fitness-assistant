import type { Request, Response } from 'express';
import { logger } from '@gym-coach/shared';
import { prisma } from '../repositories/prisma';

/**
 * Listing Management B1 — telemetry + các câu trả lời dùng chung cho client cũ trên các route mà luồng tin đăng đã thay
 * thế. Cùng dạng với client-compat.service.ts của user-service (plan 12.13 mục 10).
 *
 * `client_compat_events` chỉ là bằng chứng cố-gắng-hết-sức (đo lưu lượng còn đến từ client có trước luồng tin đăng); nó
 * không bao giờ quyết định response. Bằng chứng chính là `legacy_compat_events`.
 */
export type ClientCompatOutcome =
  | 'LEGACY_ACCEPTED'
  | 'REVIEW_REQUIRED_409'
  | 'UPLOAD_RETIRED_410'
  | 'PACKAGE_VERSION_MISSING'
  | 'LEGACY_GET_GYMS_READ';

export const LISTING_REVIEW_REQUIRED_MESSAGE = 'Thay đổi này cần gửi duyệt. Hãy cập nhật ứng dụng để dùng mục Tin đăng.';
export const UPLOAD_ROUTE_RETIRED_MESSAGE = 'Cách tải ảnh này đã ngừng hoạt động. Hãy cập nhật ứng dụng để tải ảnh trong mục Tin đăng.';

/** Header `X-Gymini-Client` (web/<gitsha> hoặc mobile/<version>/<build>), hoặc null khi client không gửi. */
export function clientHeaderOf(req: Pick<Request, 'headers'>): string | null {
  const raw = req.headers?.['x-gymini-client'];
  const v = Array.isArray(raw) ? raw[0] : raw;
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, 120) : null;
}

/**
 * Insert cố-gắng-hết-sức: lỗi được log và nuốt, nên request kích hoạt nó không bao giờ bị ảnh hưởng. Resolve khi lần
 * ghi đã xong (test await nó).
 */
export async function recordClientCompatEvent(event: {
  route: string;
  actorUserId?: string | null;
  clientHeader?: string | null;
  outcome: ClientCompatOutcome;
}): Promise<void> {
  try {
    await prisma.clientCompatEvent.create({
      data: {
        route: event.route.slice(0, 200),
        actorUserId: event.actorUserId ?? null,
        clientHeader: event.clientHeader ?? null,
        outcome: event.outcome,
      },
    });
  } catch (error) {
    logger.warn({ message: (error as Error)?.message, outcome: event.outcome }, '[ClientCompat] could not record event');
  }
}

/** Đánh dấu lỗi mà service sửa-của-chủ-gym chủ động ném khi một thay đổi phải đi qua revision đã duyệt. */
export const LISTING_REVIEW_REQUIRED = 'LISTING_REVIEW_REQUIRED';

export function listingReviewRequiredError(): Error {
  return Object.assign(new Error(LISTING_REVIEW_REQUIRED_MESSAGE), { status: 409, code: LISTING_REVIEW_REQUIRED });
}

/**
 * 409 LISTING_REVIEW_REQUIRED: thay đổi thuộc về một revision đã duyệt, không phải ghi trực tiếp. Dạng body là dạng mà
 * các bản mobile cũ đã đọc được (`message`, và `error.message`), giống hệt user-service. Telemetry: một dòng
 * client_compat_events (cố-gắng-hết-sức, không bao giờ ảnh hưởng response).
 */
export async function sendListingReviewRequired(req: Request, res: Response): Promise<void> {
  await recordClientCompatEvent({
    route: `${req.method} ${req.baseUrl}${req.route?.path ?? req.path}`,
    actorUserId: req.user?.userId ?? null,
    clientHeader: clientHeaderOf(req),
    outcome: 'REVIEW_REQUIRED_409',
  });
  res.status(409).json({
    success: false,
    error: { code: LISTING_REVIEW_REQUIRED, message: LISTING_REVIEW_REQUIRED_MESSAGE },
    message: LISTING_REVIEW_REQUIRED_MESSAGE,
  });
}

/**
 * 410 UPLOAD_ROUTE_RETIRED: các route ảnh ghi đĩa đã mất với mọi trạng thái gym (ảnh STAGED không bao giờ nằm trên đĩa
 * công khai). Cùng dạng body như trên.
 */
export async function sendUploadRouteRetired(req: Request, res: Response): Promise<void> {
  await recordClientCompatEvent({
    route: `${req.method} ${req.baseUrl}${req.route?.path ?? req.path}`,
    actorUserId: req.user?.userId ?? null,
    clientHeader: clientHeaderOf(req),
    outcome: 'UPLOAD_RETIRED_410',
  });
  res.status(410).json({
    success: false,
    error: { code: 'UPLOAD_ROUTE_RETIRED', message: UPLOAD_ROUTE_RETIRED_MESSAGE },
    message: UPLOAD_ROUTE_RETIRED_MESSAGE,
  });
}
