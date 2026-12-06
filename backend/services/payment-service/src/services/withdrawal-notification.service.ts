import { logger } from '@gym-coach/shared';
import { postServiceJson } from '../clients/service-lambda.client';
import { listActiveAdminIdsInternal } from '../clients/auth-service.client';
import { formatVnd } from './refund-notification.service';

/**
 * Thông báo trong app cho luồng rút tiền thủ công, qua đúng đường thông báo mà payment-service đã dùng (refund-notification.service.ts): `POST /internal/notifications` của user-service,
 * lưu một thông báo chuông liệt kê được và đẩy realtime.
 *
 *   - NGƯỜI RÚT được báo khi yêu cầu được duyệt, đã chi hoặc bị từ chối;
 *   - mọi ADMIN đang hoạt động khác được báo khi một yêu cầu lớn (>= ngưỡng bốn mắt) đã được một admin duyệt và đang chờ admin thứ hai xác nhận khoản chi (người duyệt bị loại: họ không
 *     làm được bước đó).
 *
 * Quy tắc (giống thông báo hoàn tiền): gửi SAU KHI transaction tiền đã commit, không bao giờ bên trong; best-effort và không bao giờ ném lỗi, để sự cố user-service / auth-service không
 * làm hỏng hay rollback một lần approve / pay / reject; caller chỉ gửi một thông báo cho mỗi chuyển trạng thái THẬT (approve/pay/reject phát lại mà không đổi gì thì không gửi gì).
 *
 * Rút tiền của GYM: ownerId là id CHI NHÁNH chứ không phải user, nên người nhận được xác định lúc báo: gym-service (`POST /internal/gyms/:gymId/withdrawal-recipients`, service duy nhất biết ai sở hữu
 * đối tác của một chi nhánh) trả (các) tài khoản CHỦ đang hoạt động của đối tác của chi nhánh, và người đã tạo yêu cầu (withdrawal_requests.requested_by_user_id, khi biết) được thêm vào. Xác định sau
 * quyết định, không đóng băng lúc yêu cầu, nên chủ được thêm hay bớt ở giữa vẫn đúng. Nếu gym-service không trả lời được thì chỉ báo người tạo yêu cầu (best-effort, không bao giờ ném lỗi).
 */
const INTERNAL_SERVICE_SECRET =
  process.env.INTERNAL_SERVICE_SECRET || 'dev_internal_service_secret_change_in_production';
const SEND_TIMEOUT_MS = 3000;
const CALLER_WAIT_MS = 2500;

export const WITHDRAWAL_AWAITING_SECOND_ADMIN = 'WITHDRAWAL_AWAITING_SECOND_ADMIN';
export const WITHDRAWAL_APPROVED = 'WITHDRAWAL_APPROVED';
export const WITHDRAWAL_PAID = 'WITHDRAWAL_PAID';
export const WITHDRAWAL_REJECTED = 'WITHDRAWAL_REJECTED';

export interface WithdrawalNoticeRequest {
  id: string;
  ownerType: string;
  ownerId: string;
  amount: { toString(): string };
  /** Ai yêu cầu (null với dòng tạo trước khi có cột và với dòng PT / CLIENT). */
  requestedByUserId?: string | null;
}

export interface GymWithdrawalRecipients {
  userIds: string[];
  gymName: string | null;
}

const ADMIN_LINK = '/admin/finance/withdrawals';
const OWNER_LINK: Record<string, string> = { CLIENT: '/client/wallet', PT: '/pt/wallet' };
/** Ví của yêu cầu GYM nằm ở trang chi nhánh (bảng rút tiền + lịch sử), cùng trang mà các thông báo vòng đời chi nhánh mở ra. */
export function gymWithdrawalLink(gymId: string): string {
  return `/gym-owner/gyms/${gymId}`;
}

export function withdrawalOwnerNoticeText(
  kind: 'APPROVED' | 'PAID' | 'REJECTED',
  amount: string,
  extra?: { reason?: string | null; bankReference?: string | null; ownerType?: string; gymName?: string | null },
): string {
  const amt = formatVnd(amount);
  const gym = extra?.ownerType === 'GYM';
  const name = extra?.gymName?.trim();
  const whose = gym ? `của chi nhánh${name ? ` ${name}` : ''}` : 'của bạn';
  if (kind === 'APPROVED') {
    return `Yêu cầu rút ${amt} ${whose} đã được duyệt. Khoản tiền đang được chuẩn bị chuyển vào ${gym ? 'tài khoản nhận đã đăng ký của đối tác' : 'tài khoản nhận của bạn'}.`;
  }
  if (kind === 'PAID') {
    const ref = extra?.bankReference?.trim();
    return `Yêu cầu rút ${amt} ${whose} đã được chuyển khoản${ref ? ` (mã tham chiếu ${ref})` : ''}.`;
  }
  const reason = extra?.reason?.trim();
  return `Yêu cầu rút ${amt} ${whose} đã bị từ chối${reason ? `. Lý do: ${reason.slice(0, 200)}` : ''}. Số tiền vẫn nằm trong ví ${gym ? 'chi nhánh' : 'của bạn'}.`;
}

/** Những người cần báo về một lần rút của GYM: (các) chủ đối tác của chi nhánh từ gym-service cộng người yêu cầu, mỗi người một lần. Thuần, có unit test. */
export function mergeGymRecipients(ownerUserIds: ReadonlyArray<unknown>, requestedByUserId?: string | null): string[] {
  const out = new Set<string>();
  for (const id of ownerUserIds) if (typeof id === 'string' && id.trim()) out.add(id.trim());
  if (typeof requestedByUserId === 'string' && requestedByUserId.trim()) out.add(requestedByUserId.trim());
  return [...out];
}

/** Câu trả lời của gym-service (POST chỉ đọc, có khoá secret) về ai sở hữu đối tác của chi nhánh này. Ném lỗi với mọi sự cố transport / dạng dữ liệu. */
async function fetchGymRecipients(gymId: string): Promise<GymWithdrawalRecipients> {
  const res = await postServiceJson({
    service: 'gym',
    path: `/internal/gyms/${encodeURIComponent(gymId)}/withdrawal-recipients`,
    headers: { 'x-service-secret': INTERNAL_SERVICE_SECRET },
    timeoutMs: SEND_TIMEOUT_MS,
    body: {},
  });
  const data = res?.data;
  return {
    userIds: Array.isArray(data?.userIds) ? data.userIds.filter((x: unknown): x is string => typeof x === 'string') : [],
    gymName: typeof data?.gymName === 'string' ? data.gymName : null,
  };
}

export type GymRecipientResolver = (gymId: string) => Promise<GymWithdrawalRecipients>;

/**
 * Người nhận + tên chi nhánh cho một yêu cầu GYM. Resolver lỗi thì ghi log và hạ xuống chỉ báo người yêu cầu (không bao giờ ném lỗi), để quyết định admin vừa làm không bị ảnh hưởng và
 * người yêu cầu đã biết vẫn được báo.
 */
export async function resolveGymWithdrawalRecipients(
  request: Pick<WithdrawalNoticeRequest, 'id' | 'ownerId' | 'requestedByUserId'>,
  resolver: GymRecipientResolver = fetchGymRecipients,
): Promise<{ userIds: string[]; gymName: string | null }> {
  let owners: GymWithdrawalRecipients = { userIds: [], gymName: null };
  try {
    owners = await resolver(request.ownerId);
  } catch (e) {
    logger.warn({ err: (e as Error).message, withdrawalId: request.id }, '[Withdrawal] could not resolve the gym owners (the requester alone is told)');
  }
  return { userIds: mergeGymRecipients(owners.userIds, request.requestedByUserId), gymName: owners.gymName };
}

export function withdrawalAdminNoticeText(amount: string): string {
  return `Khoản rút ${formatVnd(amount)} đã được một quản trị viên duyệt và đang chờ một quản trị viên khác xác nhận đã chi.`;
}

const inFlight = new Set<Promise<unknown>>();

/** Hook cho test: thay cách tra chủ gym (mặc định: gym-service). Truyền null để khôi phục. */
let gymRecipientResolver: GymRecipientResolver | undefined;
export function setGymRecipientResolverForTest(resolver: GymRecipientResolver | null): void {
  gymRecipientResolver = resolver ?? undefined;
}

/** Hook cho test: resolve khi mọi thông báo đã bắt đầu đến giờ đã xong (gửi được hoặc lỗi). */
export async function drainWithdrawalNotifications(): Promise<void> {
  while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
}

async function send(body: { userId: string; text: string; eventType: string; entityId: string; link: string }): Promise<void> {
  await postServiceJson({
    service: 'user',
    path: '/internal/notifications',
    headers: { 'x-service-secret': INTERNAL_SERVICE_SECRET },
    timeoutMs: SEND_TIMEOUT_MS,
    body: { ...body, entityType: 'WITHDRAWAL_REQUEST' },
  });
}

/** Chạy `work` best-effort: không bao giờ ném lỗi, chờ tối đa CALLER_WAIT_MS để user-service chậm không làm đứng cú bấm của admin. */
async function bestEffort(label: string, withdrawalId: string, work: () => Promise<void>): Promise<void> {
  const p = work().catch((e) => {
    logger.warn({ err: (e as Error).message, withdrawalId, notice: label }, '[Withdrawal] notification could not be sent (best-effort, the withdrawal itself is unaffected)');
  });
  inFlight.add(p);
  void p.finally(() => inFlight.delete(p));
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([p, new Promise<void>((resolve) => { timer = setTimeout(resolve, CALLER_WAIT_MS); })]);
  if (timer) clearTimeout(timer);
}

export async function notifyWithdrawalOwner(
  kind: 'APPROVED' | 'PAID' | 'REJECTED',
  request: WithdrawalNoticeRequest,
  extra?: { reason?: string | null; bankReference?: string | null },
): Promise<void> {
  if (request.ownerType === 'GYM') {
    await bestEffort(`gym-owners:${kind}`, request.id, async () => {
      const { userIds, gymName } = await resolveGymWithdrawalRecipients(request, gymRecipientResolver);
      const text = withdrawalOwnerNoticeText(kind, request.amount.toString(), { ...extra, ownerType: 'GYM', gymName });
      const results = await Promise.allSettled(
        userIds.map((userId) => send({ userId, text, eventType: `WITHDRAWAL_${kind}`, entityId: request.id, link: gymWithdrawalLink(request.ownerId) })),
      );
      const failed = results.filter((r) => r.status === 'rejected').length;
      if (failed > 0) logger.warn({ withdrawalId: request.id, failed, total: userIds.length }, '[Withdrawal] some gym-owner notifications could not be sent');
    });
    return;
  }
  const link = OWNER_LINK[request.ownerType];
  if (!link) return;
  await bestEffort(`owner:${kind}`, request.id, () =>
    send({
      userId: request.ownerId,
      text: withdrawalOwnerNoticeText(kind, request.amount.toString(), extra),
      eventType: `WITHDRAWAL_${kind}`,
      entityId: request.id,
      link,
    }),
  );
}

/** Báo mọi admin đang hoạt động trừ người duyệt rằng khoản rút (lớn) đã duyệt này đang chờ admin thứ hai. */
export async function notifyAdminsAwaitingSecondApproval(request: WithdrawalNoticeRequest, approverId: string): Promise<void> {
  await bestEffort('admins:awaiting-second', request.id, async () => {
    const adminIds = (await listActiveAdminIdsInternal()).filter((id) => id !== approverId);
    const text = withdrawalAdminNoticeText(request.amount.toString());
    const results = await Promise.allSettled(
      adminIds.map((userId) => send({ userId, text, eventType: WITHDRAWAL_AWAITING_SECOND_ADMIN, entityId: request.id, link: ADMIN_LINK })),
    );
    const failed = results.filter((r) => r.status === 'rejected').length;
    if (failed > 0) logger.warn({ withdrawalId: request.id, failed, total: adminIds.length }, '[Withdrawal] some admin notifications could not be sent');
  });
}
