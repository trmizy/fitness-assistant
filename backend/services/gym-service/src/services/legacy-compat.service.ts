import { randomUUID } from 'node:crypto';
import type { Request } from 'express';
import { Prisma } from '../generated/prisma';
import { prisma } from '../repositories/prisma';
import { withCompatWriter } from '../repositories/compat-writer';
import { logger } from '@gym-coach/shared';
import type { NextFunction, Response } from 'express';
import { clientHeaderOf } from './client-compat.service';

/**
 * Listing Management B3 — cài đặt DUY NHẤT của plan mục 4 / 12.8 / 12.14 mục 4 / 12.15 mục 3-4: cách nhận ra, chấp nhận
 * hay từ chối một request từ client có trước bước tiện ích ("APK cũ"), và cách mỗi request như vậy để lại bằng chứng
 * trong `legacy_compat_events`.
 *
 *  - MỘT cờ: LISTING_LEGACY_CLIENT_COMPAT, mặc định TRUE ở mọi môi trường. Nó chỉ quyết định hồ sơ / chi nhánh đến từ client cũ KHÔNG có tiện ích thì được nhận (true) hay bị từ chối 422 AMENITIES_REQUIRED (false).
 *  - MỘT header: `X-Gymini-Listing-Flow: <số nguyên >= 2>` = client mới ("2" hiện nay, "3" sau này...). Thiếu, "1" hoặc bất cứ thứ gì không phải số nguyên thuần = client cũ. Giá trị thô được lưu làm flow_header; giá trị số làm flow version của thực thể. `X-Gymini-Client` chỉ được đo (client_header), không bao giờ quyết định hành vi.
 *  - Sự kiện ACCEPTED: ghi trong CÙNG transaction với lần ghi nghiệp vụ, và `legacy_client_at` của thực thể đặt bằng đúng `now()` của `occurred_at` của sự kiện (hai câu lệnh chạy trong một transaction nên now() là một thời điểm) — sự bằng nhau đó là thứ truy vấn đối soát của báo cáo compat dựa vào.
 *  - Sự kiện REJECTED_422: ghi trong transaction RIÊNG của nó (transaction nghiệp vụ đã rollback), không cập nhật thực thể.
 *  - Sự kiện REJECTED_OTHER: mọi lần từ chối 4xx KHÁC với request của client cũ trên route compat (validation, bị khóa, cấm, không tìm thấy...) — do legacyCompatRefusalGuard ghi, trong transaction riêng, TRƯỚC khi response được gửi. Nếu insert lỗi thì lỗi được log ở mức error và response lỗi gốc vẫn được trả.
 *  - Request CÓ header mới không bao giờ ghi sự kiện (nhật ký chỉ đo client cũ).
 */

export const LISTING_FLOW_HEADER = 'x-gymini-listing-flow';
/** Flow version đầu tiên của "client mới" (bước tiện ích). */
export const NEW_CLIENT_MIN_FLOW = 2;

/** Một số nguyên >= 2 (1-4 chữ số). "1", "", "abc", "2.5", "-3" và số dài vô lý KHÔNG phải client mới. */
export function flowVersionOf(flowHeader: string | null | undefined): number | null {
  if (typeof flowHeader !== 'string' || !/^\d{1,4}$/.test(flowHeader)) return null;
  const n = Number(flowHeader);
  return n >= NEW_CLIENT_MIN_FLOW ? n : null;
}
export const isNewClientFlowHeader = (flowHeader: string | null | undefined) => flowVersionOf(flowHeader) !== null;

export const AMENITIES_REQUIRED = 'AMENITIES_REQUIRED';
export const AMENITIES_REQUIRED_NEW_CLIENT_MESSAGE = 'Hãy chọn ít nhất một tiện ích cho chi nhánh trước khi gửi duyệt.';
export const AMENITIES_REQUIRED_LEGACY_MESSAGE =
  'Phiên bản ứng dụng này không còn hỗ trợ gửi hồ sơ hoặc chi nhánh thiếu tiện ích. Hãy cập nhật ứng dụng để thêm tiện ích.';

export type LegacyCompatAction =
  | 'APPLICATION_BOOTSTRAP'
  | 'APPLICATION_SAVE_STEP'
  | 'APPLICATION_SUBMIT'
  | 'APPLICATION_RESUBMIT'
  | 'BRANCH_CREATE_QUICK'
  | 'BRANCH_DRAFT_CREATE'
  | 'BRANCH_DRAFT_SAVE'
  | 'BRANCH_DRAFT_SUBMIT';

export type LegacyCompatEntityType = 'GYM_PARTNER' | 'GYM';

/** Request nói gì về client của nó. Controller dựng một lần cho mỗi request rồi đưa cho service. */
export interface ListingCompat {
  /** true khi `X-Gymini-Listing-Flow` là số nguyên >= 2 */
  newClient: boolean;
  /** số nguyên đó (thứ application_flow_version / created_flow_version lưu), hoặc null với client cũ */
  flowVersion: number | null;
  /** giá trị header thô, hoặc null khi vắng (ghi vào flow_header) */
  flowHeader: string | null;
  /** `X-Gymini-Client`, hoặc null (ghi vào client_header) */
  clientHeader: string | null;
}

export function listingCompatOf(req: Pick<Request, 'headers'>): ListingCompat {
  const raw = req.headers?.[LISTING_FLOW_HEADER];
  const v = Array.isArray(raw) ? raw[0] : raw;
  const flowHeader = typeof v === 'string' && v.trim() ? v.trim().slice(0, 40) : null;
  const flowVersion = flowVersionOf(flowHeader);
  return { newClient: flowVersion !== null, flowVersion, flowHeader, clientHeader: clientHeaderOf(req) };
}

/** Ngữ cảnh compat của caller không phải một HTTP request (test, script): một client MỚI. */
export const NEW_CLIENT_COMPAT: ListingCompat = { newClient: true, flowVersion: 2, flowHeader: '2', clientHeader: null };

/** LISTING_LEGACY_CLIENT_COMPAT: mặc định TRUE ở mọi nơi; chỉ "false" / "0" tường minh mới tắt. Đọc ở mỗi lần gọi. */
export function isLegacyCompatEnabled(): boolean {
  const v = (process.env.LISTING_LEGACY_CLIENT_COMPAT ?? '').trim().toLowerCase();
  return !(v === 'false' || v === '0');
}

/**
 * Request này có phải mang >= 1 tiện ích không: client mới luôn phải; thực thể đã tạo bởi flow 2 luôn phải; client cũ
 * chỉ khi cờ compat đã tắt.
 */
export function amenitiesRequired(compat: ListingCompat, entityFlowVersion: number | null | undefined): boolean {
  return compat.newClient || (entityFlowVersion ?? 0) >= NEW_CLIENT_MIN_FLOW || !isLegacyCompatEnabled();
}

export function amenitiesRequiredError(compat: ListingCompat): Error {
  const message = compat.newClient ? AMENITIES_REQUIRED_NEW_CLIENT_MESSAGE : AMENITIES_REQUIRED_LEGACY_MESSAGE;
  return Object.assign(new Error(message), { status: 422, code: AMENITIES_REQUIRED });
}

type Tx = Prisma.TransactionClient;

export interface LegacyCompatEventInput {
  action: LegacyCompatAction;
  entityType: LegacyCompatEntityType;
  entityId: string;
  actorUserId: string | null;
  flowHeader: string | null;
  clientHeader: string | null;
  outcome: 'ACCEPTED' | 'REJECTED_422' | 'REJECTED_OTHER';
  /** Chỉ ACCEPTED: trạng thái "đến mà không có tiện ích" hiện tại của thực thể (giữ nguyên khi undefined). */
  legacyNoAmenities?: boolean;
}

/**
 * Ghi bằng chứng legacy-compat cho MỘT request, trong transaction của caller.
 *
 *  - Không làm gì (trả false) khi request mang `X-Gymini-Listing-Flow` của client mới (số nguyên >= 2).
 *  - ACCEPTED: INSERT sự kiện VÀ `UPDATE <entity> SET legacy_client_at = now()` (+ legacy_no_amenities khi có) trong transaction của caller — cùng một now(). Transaction được đánh dấu là writer có ghi sự kiện trước (nó UPDATE gyms / gym_partners), nên trigger database không bao giờ ghi WRITER_ABSENT cho nó.
 *  - REJECTED_422: chỉ dòng sự kiện; dùng recordLegacyRejectedEvent (transaction riêng) cho kết quả đó.
 */
export async function recordLegacyCompatTx(tx: Tx, e: LegacyCompatEventInput): Promise<boolean> {
  if (isNewClientFlowHeader(e.flowHeader)) return false;
  await withCompatWriter(tx);
  await tx.$executeRaw(Prisma.sql`
    INSERT INTO legacy_compat_events (id, occurred_at, outcome, action, entity_type, entity_id, actor_user_id, flow_header, client_header)
    VALUES (${randomUUID()}, now(), ${e.outcome}::"LegacyCompatOutcome", ${e.action}, ${e.entityType}::"LegacyCompatEntityType",
            ${e.entityId}, ${e.actorUserId}, ${e.flowHeader}, ${e.clientHeader})`);
  if (e.outcome === 'ACCEPTED') {
    const noAmenities = e.legacyNoAmenities ?? null;
    if (e.entityType === 'GYM_PARTNER') {
      await tx.$executeRaw(Prisma.sql`
        UPDATE gym_partners SET legacy_client_at = now(), legacy_no_amenities = COALESCE(${noAmenities}::boolean, legacy_no_amenities)
         WHERE id = ${e.entityId}`);
    } else {
      await tx.$executeRaw(Prisma.sql`
        UPDATE gyms SET legacy_client_at = now(), legacy_no_amenities = COALESCE(${noAmenities}::boolean, legacy_no_amenities)
         WHERE id = ${e.entityId}`);
    }
  }
  return true;
}

/**
 * REJECTED_422 / REJECTED_OTHER: transaction nghiệp vụ đã rollback (hoặc chưa bắt đầu), nên sự kiện có transaction
 * riêng và thực thể không bị đụng. Insert lỗi thì được log ở mức ERROR và nuốt: caller sắp trả lỗi GỐC cho client và
 * vẫn phải làm vậy.
 */
export async function recordLegacyRejectedEvent(
  e: Omit<LegacyCompatEventInput, 'outcome' | 'legacyNoAmenities'>,
  outcome: 'REJECTED_422' | 'REJECTED_OTHER' = 'REJECTED_422',
): Promise<boolean> {
  if (isNewClientFlowHeader(e.flowHeader)) return false;
  try {
    return await prisma.$transaction((tx) => recordLegacyCompatTx(tx, { ...e, outcome }));
  } catch (error) {
    logger.error({ err: (error as Error)?.message, action: e.action, entityId: e.entityId, outcome }, '[LegacyCompat] could not record the refusal event');
    return false;
  }
}

/** `application_flow_version` = flow version của request (không bao giờ hạ xuống) trên partner, khi request đến từ client mới. */
export async function markApplicationFlowTx(tx: Tx, partnerId: string, compat: ListingCompat): Promise<void> {
  if (compat.flowVersion === null) return;
  await withCompatWriter(tx);
  await tx.$executeRaw(Prisma.sql`
    UPDATE gym_partners SET application_flow_version = ${compat.flowVersion}
     WHERE id = ${partnerId} AND (application_flow_version IS NULL OR application_flow_version < ${compat.flowVersion})`);
}

/** Ngữ cảnh compat của caller không truyền gì (lời gọi nội bộ, test cũ): request KHÔNG có header = client cũ. */
export const LEGACY_NO_HEADER: ListingCompat = { newClient: false, flowVersion: null, flowHeader: null, clientHeader: null };

/** `{ createdFlowVersion }` khi tạo chi nhánh, hoặc không gì với client cũ. */
export const createdFlowVersionData = (compat: ListingCompat) => (compat.flowVersion !== null ? { createdFlowVersion: compat.flowVersion } : {});

/** `legacy_no_amenities` mô tả trạng thái HIỆN TẠI: khi thực thể đã có tiện ích thì không còn là "không có tiện ích". */
export async function clearLegacyNoAmenitiesTx(tx: Tx, entityType: LegacyCompatEntityType, entityId: string): Promise<void> {
  await withCompatWriter(tx);
  if (entityType === 'GYM_PARTNER') {
    await tx.$executeRaw(Prisma.sql`UPDATE gym_partners SET legacy_no_amenities = false WHERE id = ${entityId} AND legacy_no_amenities`);
  } else {
    await tx.$executeRaw(Prisma.sql`UPDATE gyms SET legacy_no_amenities = false WHERE id = ${entityId} AND legacy_no_amenities`);
  }
}

// ═══ mọi lần từ chối request của client cũ trên route compat đều để lại một sự kiện ═══

interface CompatRoute {
  method: string;
  pattern: RegExp;
  action: LegacyCompatAction;
  /** id mà sự kiện mang: hồ sơ partner của caller, hoặc chi nhánh trong URL (capture group 1) */
  entity: 'PARTNER' | 'GYM_IN_URL';
}

/** Các route mà plan 12.14 mục 4 liệt kê. Đường dẫn là đường gateway chuyển tiếp nguyên vẹn (/owner/...). */
const COMPAT_ROUTES: CompatRoute[] = [
  { method: 'POST', pattern: /^\/owner\/application\/bootstrap\/?$/, action: 'APPLICATION_BOOTSTRAP', entity: 'PARTNER' },
  {
    method: 'PUT',
    pattern: /^\/owner\/application\/(representative|business-scale|brand|branch|social|legal|amenities|photos\/reorder)\/?$/,
    action: 'APPLICATION_SAVE_STEP',
    entity: 'PARTNER',
  },
  { method: 'POST', pattern: /^\/owner\/application\/submit\/?$/, action: 'APPLICATION_SUBMIT', entity: 'PARTNER' },
  { method: 'POST', pattern: /^\/owner\/application\/resubmit\/?$/, action: 'APPLICATION_RESUBMIT', entity: 'PARTNER' },
  { method: 'POST', pattern: /^\/owner\/gyms\/?$/, action: 'BRANCH_CREATE_QUICK', entity: 'PARTNER' },
  { method: 'POST', pattern: /^\/owner\/gyms\/draft\/?$/, action: 'BRANCH_DRAFT_CREATE', entity: 'PARTNER' },
  { method: 'PATCH', pattern: /^\/owner\/gyms\/([^/]+)\/draft\/?$/, action: 'BRANCH_DRAFT_SAVE', entity: 'GYM_IN_URL' },
  { method: 'POST', pattern: /^\/owner\/gyms\/([^/]+)\/submit\/?$/, action: 'BRANCH_DRAFT_SUBMIT', entity: 'GYM_IN_URL' },
];

/** Route compat mà request thuộc về, hoặc null. */
export function compatRouteOf(method: string, url: string): { route: CompatRoute; gymId: string | null } | null {
  const pathname = url.split('?')[0];
  for (const route of COMPAT_ROUTES) {
    if (route.method !== method) continue;
    const m = route.pattern.exec(pathname);
    if (m) return { route, gymId: route.entity === 'GYM_IN_URL' ? decodeURIComponent(m[1]) : null };
  }
  return null;
}

/**
 * Express middleware (mount ở cấp app, trước body parser và các router): với request KHÔNG có header client mới trên
 * một route compat, response 4xx (trừ 401, vì chưa có danh tính để gán, và trừ 422 AMENITIES_REQUIRED mà service tự ghi
 * là REJECTED_422) trước hết ghi một sự kiện REJECTED_OTHER — transaction riêng, được await trước khi response gửi đi —
 * rồi gửi response GỐC không đổi. Insert lỗi chỉ được log ở mức error. Nó móc vào res.send (res.json gọi nó), nên các
 * lần từ chối từ body parser, validator, guard auth / partner và handler đều được thấy.
 */
export function legacyCompatRefusalGuard(req: Request, res: Response, next: NextFunction): void {
  const hit = compatRouteOf(req.method, req.originalUrl || req.url);
  if (!hit) return next();
  const compat = listingCompatOf(req);
  if (compat.newClient) return next();

  const original = res.send.bind(res);
  let intercepted = false;
  res.send = ((body?: unknown) => {
    const status = res.statusCode;
    const text = typeof body === 'string' ? body : '';
    const selfRecorded = status === 422 && text.includes('"AMENITIES_REQUIRED"');
    if (intercepted || status < 400 || status >= 500 || status === 401 || selfRecorded || !req.user?.userId) return original(body as never);
    intercepted = true;
    void (async () => {
      try {
        const userId = req.user!.userId;
        let entityType: LegacyCompatEntityType = 'GYM';
        let entityId = hit.gymId;
        if (!entityId) {
          entityType = 'GYM_PARTNER';
          entityId =
            req.partner?.partnerId ??
            (await prisma.gymPartnerAccount.findUnique({ where: { userId }, select: { partnerId: true } }))?.partnerId ??
            userId; // no partner record yet (e.g. a bootstrap that was refused): the caller's user id stands in
        }
        await recordLegacyRejectedEvent(
          { action: hit.route.action, entityType, entityId, actorUserId: userId, flowHeader: compat.flowHeader, clientHeader: compat.clientHeader },
          'REJECTED_OTHER',
        );
      } catch (error) {
        logger.error({ err: (error as Error)?.message, action: hit.route.action }, '[LegacyCompat] could not record the refusal event');
      } finally {
        original(body as never);
      }
    })();
    return res;
  }) as typeof res.send;
  next();
}
