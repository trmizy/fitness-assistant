import { randomUUID } from 'crypto';
import { logger } from '@gym-coach/shared';
import { Prisma } from '../generated/prisma';
import { membershipRepository } from '../repositories/membership.repository';
import { referralRepository } from '../repositories/referral.repository';
import { planRepository } from '../repositories/plan.repository';
import { gymRepository } from '../repositories/gym.repository';
import { profileClient } from '../clients/profile.client';
import { gymService } from './gym.service';
import { collaborationService } from './collaboration.service';
import { paymentClient } from '../clients/payment.client';
import { assertRefundNotBypassingCase } from './complaint-case/refund-guard';
import { proratedRefundAmount } from './complaint-case/rules';
import { isPlanOnSale } from './plan.service';
import { partnerGuard } from './partner-guard.service';
import { commissionRateService } from './commission-rate.service';
import { assertNotSynthetic, isSynthetic, originOf } from './synthetic-guard';
import { stackedPeriod } from './membership-stacking';
import { authClient } from '../clients/auth.client';

function err(message: string, status: number) {
  return Object.assign(new Error(message), { status });
}

/** Danh sách membership của chủ gym: số dòng mỗi trang khi caller không nói (caller cũ không gửi tham số) và mức tối đa được phép xin. */
export const MEMBERSHIP_LIST_DEFAULT_LIMIT = 200;
export const MEMBERSHIP_LIST_MAX_LIMIT = 500;

const MEMBERSHIP_LIST_STATUSES = ['PENDING_PAYMENT', 'ACTIVE', 'EXPIRED', 'CANCELLED', 'PENDING_ISSUE'] as const;

function invalidQuery(message: string) {
  return Object.assign(new Error(message), { status: 400, code: 'INVALID_QUERY' });
}

/** Tìm hội viên (?q=): độ dài từ khóa, số id mỗi lần gọi auth-service, số client khác nhau tối đa một chi nhánh được tìm, và số lần gọi mỗi user mỗi phút. */
export const MEMBER_SEARCH_MIN_LENGTH = 2;
export const MEMBER_SEARCH_MAX_LENGTH = 64;
const MEMBER_SEARCH_CHUNK = 500;
export const MEMBER_SEARCH_MAX_CANDIDATES = 5000;
export const MEMBER_SEARCH_PER_MINUTE = 30;

const memberSearchHits = new Map<string, number[]>();
export function __resetMemberSearchLimiter() {
  memberSearchHits.clear();
}
/** Cửa sổ theo từng process (cùng cách với bộ giới hạn tìm kiếm của quầy lễ tân): làm chậm việc dò tên hàng loạt, không phải hạn mức toàn cục. */
export function consumeMemberSearchQuota(userId: string, now = Date.now()) {
  const recent = (memberSearchHits.get(userId) ?? []).filter((t) => now - t < 60_000);
  if (recent.length >= MEMBER_SEARCH_PER_MINUTE) {
    memberSearchHits.set(userId, recent);
    throw Object.assign(new Error('SEARCH_RATE_LIMITED'), { status: 429, code: 'SEARCH_RATE_LIMITED' });
  }
  recent.push(now);
  memberSearchHits.set(userId, recent);
}

function parseMemberSearchQuery(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  // ?q= rỗng hoặc toàn khoảng trắng là 400: không bao giờ được rơi về danh sách không lọc.
  if (typeof raw !== 'string') throw invalidQuery('q không hợp lệ');
  const q = raw.trim();
  const visible = q.normalize('NFD').replace(/\p{M}+/gu, '').replace(/\s+/g, ' ').trim();
  if (visible.length < MEMBER_SEARCH_MIN_LENGTH || q.length > MEMBER_SEARCH_MAX_LENGTH) {
    throw invalidQuery(`q phải có từ ${MEMBER_SEARCH_MIN_LENGTH} đến ${MEMBER_SEARCH_MAX_LENGTH} ký tự`);
  }
  return q;
}

export function encodeMembershipCursor(row: { createdAt: Date; id: string }): string {
  return Buffer.from(`${row.createdAt.toISOString()}|${row.id}`, 'utf8').toString('base64url');
}

function decodeMembershipCursor(raw: string): { createdAt: Date; id: string } {
  const [iso, id] = Buffer.from(raw, 'base64url').toString('utf8').split('|');
  const createdAt = new Date(iso ?? '');
  if (!id || Number.isNaN(createdAt.getTime())) throw invalidQuery('cursor không hợp lệ');
  return { createdAt, id };
}

/** Kiểm ?limit&cursor&status&expiringBefore của GET /owner/gyms/:gymId/memberships. Sai định dạng thì 400, không bao giờ bị bỏ qua. */
export function parseMembershipListQuery(query: Record<string, unknown>) {
  const one = (v: unknown, name: string): string | undefined => {
    if (v === undefined || v === '') return undefined;
    if (typeof v !== 'string') throw invalidQuery(`${name} không hợp lệ`);
    return v;
  };
  const rawLimit = one(query.limit, 'limit');
  const rawCursor = one(query.cursor, 'cursor');
  // KHÔNG có limit VÀ không có cursor = lời gọi cũ không phân trang (lấy tất cả, vd tổng của trang tài chính); quy tắc
  // phân trang chỉ áp khi caller chủ động chọn.
  let limit: number | null = rawLimit === undefined && rawCursor === undefined ? null : MEMBERSHIP_LIST_DEFAULT_LIMIT;
  if (rawLimit !== undefined) {
    if (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1) throw invalidQuery('limit phải là số nguyên dương');
    limit = Math.min(Number(rawLimit), MEMBERSHIP_LIST_MAX_LIMIT);
  }
  const rawStatus = one(query.status, 'status');
  if (rawStatus !== undefined && !(MEMBERSHIP_LIST_STATUSES as readonly string[]).includes(rawStatus)) {
    throw invalidQuery(`status phải là một trong ${MEMBERSHIP_LIST_STATUSES.join(', ')}`);
  }
  const rawExpiring = one(query.expiringBefore, 'expiringBefore');
  let expiringBefore: Date | null = null;
  if (rawExpiring !== undefined) {
    expiringBefore = new Date(rawExpiring);
    if (Number.isNaN(expiringBefore.getTime())) throw invalidQuery('expiringBefore phải là ngày/giờ ISO hợp lệ');
  }
  return {
    limit,
    cursor: rawCursor ? decodeMembershipCursor(rawCursor) : null,
    status: rawStatus as (typeof MEMBERSHIP_LIST_STATUSES)[number] | undefined,
    expiringBefore,
    q: parseMemberSearchQuery(query.q),
  };
}

/**
 * N13E-02 (14/11/2026): các cổng thanh toán checkout membership được dùng — hai cổng còn chạy
 * (payment-service/payment.service.ts: VNPAY, ZALOPAY; MOCK/MOMO/PAYOS đã gỡ 2026-11-11). Kiểm TRƯỚC khi tạo dòng
 * membership nào, nên cổng bị từ chối không bao giờ để lại membership PENDING_PAYMENT. Không truyền provider = mặc định
 * của server (VNPAY).
 */
export const SUPPORTED_CHECKOUT_PROVIDERS = ['VNPAY', 'ZALOPAY'] as const;
export function assertSupportedProvider(provider: string | undefined): void {
  if (provider === undefined || provider === '') return;
  if (!(SUPPORTED_CHECKOUT_PROVIDERS as readonly string[]).includes(provider.toUpperCase())) {
    throw Object.assign(new Error('Cổng thanh toán không được hỗ trợ — hãy chọn VNPay hoặc ZaloPay'), { status: 400, code: 'INVALID_PAYMENT_PROVIDER' });
  }
}

/** B47 (chủ dự án chốt): hiện client không được hủy membership ACTIVE. Đọc ở thời điểm GỌI để test (hoặc vận hành) bật tắt được. */
function clientCancelActiveEnabled(): boolean {
  return (process.env.GYM_CLIENT_CANCEL_ACTIVE_ENABLED ?? '').trim().toLowerCase() === 'true';
}

/**
 * Mã máy đọc được của câu trả lời 409 khi activate: membership không kích hoạt được bằng khoản thanh toán vừa tới (đã
 * hủy lúc client đang ở ngân hàng, hoặc đã thuộc về một khoản thanh toán khác). payment-service khớp theo mã này để
 * hoàn tiền đầy đủ cho client — giữ đồng bộ với reconciliation.service.ts của nó (NOT_ACTIVATABLE).
 */
export const NOT_ACTIVATABLE = 'NOT_ACTIVATABLE';
function notActivatable(currentStatus: string) {
  return Object.assign(err(`Membership cannot be activated by this payment (status ${currentStatus})`, 409), {
    code: NOT_ACTIVATABLE,
    currentStatus,
  });
}

/**
 * Phần của PT trong một giao dịch bán membership mà họ giới thiệu — tách ra từ phần của GYM, không bao giờ từ phần của
 * nền tảng (money-flow plan §2.5/A3).
 */
const REFERRAL_RATE = (() => {
  const raw = Number(process.env.GYM_MEMBERSHIP_REFERRAL_RATE ?? '0.10');
  return Number.isFinite(raw) && raw >= 0 && raw <= 1 ? raw : 0.1;
})();

/**
 * Chỉ ba lý do admin được hoàn tiền một membership (money-flow plan §2.4). Lý do tự do sẽ cho phép "khách xin khéo"
 * lặng lẽ thành lý do thứ tư chưa được duyệt.
 */
export const ADMIN_REFUND_REASONS = ['GYM_VIOLATION_SUSPENDED', 'GYM_CLOSED', 'TRANSACTION_ERROR'] as const;
export type AdminRefundReason = (typeof ADMIN_REFUND_REASONS)[number];

/**
 * Bắt đầu thanh toán cho một membership qua cổng người mua chọn.
 *
 * Trả về một redirect chứ không phải khoản thanh toán đã chốt. Membership chỉ được kích hoạt khi payment-service nhận
 * webhook đã ký của cổng và đã đưa giá vào escrow — kích hoạt dựa trên response này nghĩa là tin trình duyệt về việc
 * tiền đã chuyển hay chưa.
 */
async function attemptPayment(
  contract: { id: string; gymId: string; planId: string; priceAtPurchase: any; status: string; paymentTxnId: string | null; dataOrigin?: string | null },
  clientId: string,
  provider?: string,
  platform?: 'web' | 'mobile',
  returnBaseUrl?: string,
) {
  assertNotSynthetic(contract);
  if (contract.status === 'ACTIVE' || contract.paymentTxnId) {
    throw err('ALREADY_PAID', 409);
  }

  // Khóa mới cho mỗi lần thử: một checkout bị bỏ dở không được chặn client thử lại.
  const attemptId = randomUUID();
  const idempotencyKey = `gym-membership:${contract.id}:attempt:${attemptId}`;

  // Phase 5 mục 5.3 — chụp ảnh mức hoa hồng NGAY tại đây, đúng lúc khách bấm thanh toán.
  // payment-service đóng băng con số này vào metadata của giao dịch (xem checkout route's
  // doc comment) — sau đây không ai đọc lại cấu hình để tính lại nữa, kể cả khi mức chung
  // đổi trước lúc webhook xác nhận về.
  const gymForRate = await gymRepository.findById(contract.gymId);
  assertNotSynthetic(gymForRate);
  const platformRate = await commissionRateService.resolveEffectiveRateForOwner(gymForRate!.ownerId);
  const plan = await planRepository.findById(contract.planId);

  const result = await paymentClient.checkout({
    membershipId: contract.id,
    gymId: contract.gymId,
    clientId,
    amount: Number(contract.priceAtPurchase),
    platformRate,
    idempotencyKey,
    provider,
    orderInfo: membershipOrderInfo(plan?.name, gymForRate!.approvedName ?? gymForRate!.name),
    platform,
    returnBaseUrl,
    entityOrigin: isSynthetic(contract) || isSynthetic(gymForRate) ? 'SYNTHETIC' : 'REAL',
  });

  logger.info(`[Membership] Checkout started for ${contract.id} via ${result.provider}`);
  return { membership: await membershipRepository.findById(contract.id), payment: result };
}

/**
 * B25 — thứ người trả thấy trên trang cổng (thông tin đơn MoMo/VNPay/ZaloPay): gói và chi nhánh, không bao giờ là id.
 * payment-service đổi sang ASCII và cắt còn 100 ký tự; việc cắt được lặp lại ở đây để đoạn văn ta gửi là bản cuối.
 */
export function membershipOrderInfo(planName: string | null | undefined, gymName: string | null | undefined): string {
  const parts = ['Gói hội viên', planName?.trim(), gymName?.trim()].filter((p): p is string => !!p);
  const [head, ...rest] = parts;
  return (rest.length > 0 ? `${head} ${rest.join(' - ')}` : head).slice(0, 100);
}

/** Gia hạn xếp chồng đã trả (ACTIVE) mà kỳ chưa bắt đầu: hiện là "Sắp bắt đầu", chưa bao giờ là một membership dùng được. */
function isUpcomingRow(row: { status: string; startDate: Date | null }): boolean {
  return row.status === 'ACTIVE' && row.startDate != null && row.startDate > new Date();
}

export const membershipService = {
  /**
   * Mua lần đầu tại một gym. `referralCode`, nếu có, ghi công cho một PT đã đưa client này tới — xem các bước kiểm có
   * thứ tự của §2.5: tất cả phải qua trước khi tạo dòng GymMembershipReferral, nên mã bị từ chối không bao giờ để lại
   * rác.
   */
  async purchase(
    gymId: string,
    planId: string,
    clientId: string,
    provider?: string,
    referralCode?: string,
    acknowledgedMultiGymWarning?: boolean,
    platform?: 'web' | 'mobile',
    returnBaseUrl?: string,
  ) {
    assertSupportedProvider(provider); // before ANY write: a refused gateway must not leave a PENDING_PAYMENT membership
    // Money-flow plan 2.5 — chốt chặn trạng thái thứ nhất trong ba chốt: gym không APPROVED (đang duyệt, bị từ chối,
    // hoặc bị khóa vì vi phạm) không được nhận tiền mới. Thiếu chốt này thì "bị khóa" chỉ là hình thức trên luồng mua.
    // Vòng 4 / Phase C3: gym cũng có thể APPROVED nhưng bị chính chủ đóng tạm/vĩnh viễn — trục đó độc lập với `status`
    // và cũng phải chặn ở đây.
    const gym = await gymRepository.findById(gymId);
    if (!gym) {
      throw err('Phòng tập hiện không hoạt động, không thể mua gói', 409);
    }
    assertNotSynthetic(gym);
    if (gym.status !== 'APPROVED' || gym.operationalStatus !== 'OPEN') {
      throw err('Phòng tập hiện không hoạt động, không thể mua gói', 409);
    }
    // Phase 5 mục 5.1 — đối tác bị tạm khoá thì ngừng bán gói mới, dù bản thân gym vẫn
    // APPROVED/OPEN (tạm khoá không đổi trạng thái từng chi nhánh).
    await partnerGuard.assertAcceptsNewMoney(gym.ownerId);

    // Gói thuộc cấp thương hiệu (một chủ sở hữu, một brand — xem doc của GymMembershipPlan trong schema): client
    // checkout qua gym NÀY, nhưng gói chỉ cần thuộc CÙNG brand, không cần đúng chi nhánh này — nhờ vậy membership mua
    // xong dùng được ở mọi chi nhánh (kiểm điều kiện của checkin.service.ts join cùng cách). Gym không có brand (gym
    // đơn lẻ cũ) không bao giờ khớp gói nào.
    const plan = await planRepository.findById(planId);
    if (!plan || !gym.brandId || plan.brandId !== gym.brandId || plan.status !== 'ACTIVE') {
      throw err('Plan not found or inactive', 404);
    }
    // Kiểm lại ở server: client có thể đang mở gói này trong một tab từ trước khi khung khuyến mãi đóng. Không bao giờ
    // tin thứ trình duyệt đang hiển thị còn đúng.
    if (!isPlanOnSale(plan)) throw err('Gói này hiện không còn trong thời gian mở bán', 409);

    // Gia hạn xếp chồng (quy tắc chủ dự án 19/11/2026): membership ACTIVE (hoặc đang xếp hàng) không còn chặn lần mua
    // mới — cái mới bắt đầu khi cái hiện có muộn nhất kết thúc (membership-stacking.ts, quyết định lúc thanh toán). Chỉ
    // đơn CHƯA THANH TOÁN tại gym này còn chặn (mỗi lần một checkout; unique index một phần của DB bảo vệ race bên
    // dưới).
    const pending = await membershipRepository.findPendingByClientAndGym(clientId, gymId);
    if (pending) {
      const e = err('ALREADY_HAS_PENDING_MEMBERSHIP', 409);
      throw Object.assign(e, { membershipId: pending.id });
    }
    const latestEnd = await membershipRepository.latestActiveEndForBrand(clientId, gym.brandId);
    const renewal = stackedPeriod(new Date(), latestEnd, plan.durationDays);

    const referral = referralCode ? await this.resolveReferral(referralCode, gymId, clientId) : null;

    // A4: ghi bằng chứng đã cảnh báo CHỈ khi thật sự có điều để cảnh báo và client đã bấm qua — không bao giờ mặc định
    // true, và cả hai trường hợp đều không chặn mua (§2.6: "cảnh báo, không chặn").
    const others = await membershipRepository.findOtherActiveMemberships(clientId, gymId);
    const multiGymWarned = others.length > 0 && Boolean(acknowledgedMultiGymWarning);

    let contract;
    try {
      contract = await membershipRepository.create({
        gym: { connect: { id: gymId } },
        plan: { connect: { id: planId } },
        clientId,
        priceAtPurchase: plan.price,
        durationDaysSnapshot: plan.durationDays,
        totalVisits: plan.visitLimit,
        multiGymWarned,
      });
    } catch {
      // Race ở unique index — ràng buộc DB (mỗi client+gym một PENDING_PAYMENT) mới là chốt thật chống hai request mua
      // đồng thời cùng lọt qua bước kiểm trước ở tầng app.
      throw err('ALREADY_HAS_PENDING_MEMBERSHIP', 409);
    }

    if (referral) {
      const amount = new Prisma.Decimal(plan.price).mul(REFERRAL_RATE).toDecimalPlaces(0, Prisma.Decimal.ROUND_DOWN);
      await referralRepository.create({
        membershipContractId: contract.id,
        gymId,
        referrerPtUserId: referral.ptUserId,
        rate: REFERRAL_RATE,
        amount,
      });
    }

    const started = await attemptPayment(contract, clientId, provider, platform, returnBaseUrl);
    // Dự kiến hiển thị cho người mua ("Gia hạn: bắt đầu <ngày>, hết hạn <ngày>"); ngày ràng buộc được đặt khi khoản
    // thanh toán tới.
    return { ...started, renewal: { isRenewal: renewal.isRenewal, startsAt: renewal.startDate.toISOString(), endsAt: renewal.endDate.toISOString() } };
  },

  /**
   * §2.5 — mọi bước kiểm phải qua, theo thứ tự, trước khi mã giới thiệu được nhận. Bị từ chối ở bước nào thì KHÔNG tạo
   * dòng GymMembershipReferral; việc mua vẫn thành công (giới thiệu là phần thưởng cho PT, không bao giờ cản client).
   */
  async resolveReferral(code: string, gymId: string, clientId: string): Promise<{ ptUserId: string } | null> {
    const ptUserId = await profileClient.resolveReferralCode(code);
    if (!ptUserId) throw err('REFERRAL_CODE_NOT_FOUND', 400);

    if (ptUserId === clientId) throw err('CANNOT_REFER_YOURSELF', 400);

    // A2: mã chỉ được trả thưởng trong quan hệ PT↔gym đã được chấp nhận — gym là bên trả tiền nên gym phải là bên đã
    // đồng ý.
    const collab = await collaborationService.activeRates(gymId, ptUserId);
    if (!collab) throw err('REFERRAL_NOT_APPLICABLE_AT_THIS_GYM', 400);

    // A2: chỉ membership đầu tiên — nếu không PT có thể đưa mã cho người đang gia hạn, chẳng giới thiệu được ai.
    const hadOne = await membershipRepository.hasEverHadMembershipAt(clientId, gymId);
    if (hadOne) throw err('REFERRAL_ONLY_FOR_FIRST_MEMBERSHIP', 400);

    return { ptUserId };
  },

  async retryPay(
    membershipId: string, clientId: string, provider?: string, platform?: 'web' | 'mobile', returnBaseUrl?: string,
  ) {
    assertSupportedProvider(provider);
    const contract = await membershipRepository.findById(membershipId);
    if (!contract) throw err('Membership not found', 404);
    if (contract.clientId !== clientId) throw err('Not authorized', 403);
    assertNotSynthetic(contract);
    if (contract.status === 'ACTIVE' || contract.paymentTxnId) throw err('ALREADY_PAID', 409);
    if (contract.status !== 'PENDING_PAYMENT') throw err(`Cannot pay for membership in ${contract.status} status`, 400);
    // P0 cluster E1: purchase() kiểm gym APPROVED lúc tạo đơn, nhưng điều đó chỉ đúng tại thời điểm đó — gym có thể bị
    // khóa (vi phạm, đóng cửa) bất cứ lúc nào giữa đó và lần thử lại này. Không kiểm lại ở đây thì client vẫn có thể
    // trả tiền vào (và kích hoạt membership tại) gym không còn được nhận tiền.
    // Vòng 4 / Phase C3: cùng cổng OPEN như purchase() ở trên.
    const gym = await gymRepository.findById(contract.gymId);
    if (!gym) {
      throw err('Phòng tập hiện không hoạt động, không thể thanh toán', 409);
    }
    assertNotSynthetic(gym);
    if (gym.status !== 'APPROVED' || gym.operationalStatus !== 'OPEN') {
      throw err('Phòng tập hiện không hoạt động, không thể thanh toán', 409);
    }
    // Gia hạn/thanh toán lại = bán mới — cùng cổng chặn với purchase() ở trên.
    await partnerGuard.assertAcceptsNewMoney(gym.ownerId);
    return attemptPayment(contract, clientId, provider, platform, returnBaseUrl);
  },

  async cancelPending(membershipId: string, clientId: string) {
    const contract = await membershipRepository.findById(membershipId);
    if (!contract) throw err('Membership not found', 404);
    if (contract.clientId !== clientId) throw err('Not authorized', 403);
    assertNotSynthetic(contract);
    if (contract.status !== 'PENDING_PAYMENT') throw err(`Cannot cancel membership in ${contract.status} status`, 400);
    const after = await membershipRepository.cancelIfPending(membershipId);
    // FH-5: việc hủy là ghi có điều kiện. Nếu thua race với khoản thanh toán vừa kích hoạt (hoặc giữ) membership thì nó
    // đã được trả — không bao giờ báo là đã hủy, và không bao giờ ghi đè khi chưa hoàn tiền.
    if (after && after.status !== 'CANCELLED') {
      throw err('Gói đã được thanh toán, vui lòng tải lại', 409);
    }
    return after;
  },

  /** Tính khoản hoàn theo tỷ lệ (theo số ngày còn lại, làm tròn xuống 1.000 VND) cho một membership ACTIVE, không thay đổi dữ liệu. */
  quoteRefund(contract: { priceAtPurchase: any; durationDaysSnapshot: number; startDate: Date | null; endDate: Date | null }, at: Date = new Date()) {
    const now = at.getTime();
    const totalMs = contract.durationDaysSnapshot * 24 * 60 * 60 * 1000;
    const end = contract.endDate ? contract.endDate.getTime() : now;
    // Thời gian chưa dùng không bao giờ vượt quá độ dài của chính membership: gói gia hạn xếp chồng chưa bắt đầu
    // (startDate ở tương lai) có TOÀN BỘ kỳ chưa dùng -> hoàn đủ giá, không phải "kỳ + thời gian chờ sau membership
    // hiện tại".
    const remainingMs = Math.min(totalMs, Math.max(0, end - now));
    const fraction = totalMs > 0 ? Math.min(1, remainingMs / totalMs) : 0;
    // Cùng quy tắc với unusedValueAt (complaint-case/rules.ts): làm tròn XUỐNG 1.000 VND, hoàn đủ giá khi cả kỳ chưa
    // dùng.
    const refundAmount = proratedRefundAmount(Number(contract.priceAtPurchase), fraction);
    const remainingDays = Math.ceil(remainingMs / (24 * 60 * 60 * 1000));
    return { refundAmount, remainingDays, fraction };
  },

  /**
   * Client tự hủy membership ACTIVE của mình. Money-flow plan §2.4: KHÔNG hoàn tiền — phần chưa dùng bị mất, hết. (Hành
   * vi cũ — hoàn theo tỷ lệ khi client yêu cầu — đã bỏ; nay là `refundByAdmin`, chỉ cho ba lý do ngoại lệ.)
   *
   * Lời gọi payment-service chạy TRƯỚC khi trạng thái nội bộ lật sang CANCELLED, có chủ đích: nếu nó lỗi thì membership
   * vẫn ACTIVE và client cứ hủy lại được, thay vì bị để ở CANCELLED với tiền kẹt vĩnh viễn ở pending. Endpoint forfeit
   * tự nó idempotent (membership không còn gì pending là no-op an toàn) nên gọi hai lần khi retry cũng vô hại.
   */
  async cancelByClient(membershipId: string, clientId: string) {
    const contract = await membershipRepository.findByIdWithReferral(membershipId);
    if (!contract) throw err('Membership not found', 404);
    if (contract.clientId !== clientId) throw err('Not authorized', 403);
    assertNotSynthetic(contract);
    if (contract.status === 'ACTIVE' && contract.endDate && contract.endDate < new Date()) {
      await membershipRepository.expireIfPastEndDate(contract);
      throw err('Membership has already expired', 409);
    }
    if (contract.status !== 'ACTIVE') throw err(`Cannot cancel a membership in ${contract.status} status`, 409);
    // Gia hạn xếp chồng chưa bắt đầu: client tự hủy sẽ mất tiền (không hoàn) và giải phóng toàn bộ giá cho gym cho một
    // kỳ chưa từng bắt đầu — bị từ chối bất kể cờ bên dưới. Lối ra duy nhất là admin hoàn tiền (refundByAdmin, đủ giá
    // vì chưa dùng gì) qua bộ phận hỗ trợ.
    if (contract.startDate && contract.startDate > new Date()) {
      throw Object.assign(
        new Error('Gói gia hạn chưa bắt đầu nên không thể tự huỷ. Nếu cần hỗ trợ hãy liên hệ Gymini.'),
        { status: 409, code: 'MEMBERSHIP_UPCOMING_CANCEL_DISABLED' },
      );
    }
    // B47 (chủ dự án chốt): hiện tại client KHÔNG được hủy membership ACTIVE — phần chưa dùng sẽ mất mà không có xem
    // trước thiệt hại. Hủy đơn PENDING_PAYMENT (POST /me/gym-memberships/:id/cancel) không bị ảnh hưởng.
    // GYM_CLIENT_CANCEL_ACTIVE_ENABLED=true bật lại hành vi mất-phần-chưa-dùng cũ mà không cần đổi code.
    if (!clientCancelActiveEnabled()) {
      throw Object.assign(
        new Error('Hiện chưa hỗ trợ tự huỷ gói hội viên đang hiệu lực. Gói sẽ dùng đến hết hạn; nếu cần hỗ trợ hãy liên hệ Gymini.'),
        { status: 409, code: 'MEMBERSHIP_CANCEL_DISABLED' },
      );
    }

    if (contract.paymentTxnId) {
      await paymentClient.forfeitMembershipOnCancel({
        transactionId: contract.paymentTxnId,
        gymId: contract.gymId,
        clientId,
        ptUserId: contract.referral?.referrerPtUserId ?? null,
        label: `Membership ${contract.id} client self-cancel`,
        // Cùng khóa MEMBERSHIP_RELEASE:<id> với đường admin hoàn tiền và đường hết hạn tự nhiên — một membership chỉ
        // chạm MỘT trong ba tác nhân giải phóng cuối, không bao giờ nhiều hơn, nên khóa dùng chung không gộp nhầm hai
        // sự kiện thật khác nhau.
        idempotencyKey: `MEMBERSHIP_RELEASE:${contract.id}`,
        entityOrigin: originOf(contract),
      });
    }

    const { contract: cancelled } = await membershipRepository.cancelByClient(membershipId);
    if (contract.paymentTxnId) await membershipRepository.markPayoutReleased(membershipId);
    return { membership: cancelled };
  },

  /**
   * Hoàn tiền ngoại lệ, chỉ admin (money-flow plan §2.4): gym bị khóa vì vi phạm, đóng cửa khi client còn thời gian,
   * hoặc giao dịch gốc đơn giản là sai. `reason` phải là một trong `ADMIN_REFUND_REASONS` — được zod schema của route
   * kiểm trước khi hàm này được gọi.
   *
   * Money-flow plan 1.7 (đóng một KNOWN GAP trước đây ở đây — xem "Quyết định phát sinh" trong docs/money-flow.md): sổ
   * sách NỘI BỘ của bước clawback (`GymMembershipReferral.clawedBack`) tự nó không idempotent, dù lời gọi
   * payment-service phía sau đã idempotent (plan 1.1) — retry sau khi bước release sau đó lỗi sẽ vào lại nhánh clawback
   * và tăng `clawedBack` lần hai cho khoản tiền chỉ chuyển một lần. `contract.refundClawbackDone` chặn điều đó: đặt
   * ngay sau khi ghi nội bộ của bước clawback được commit, kiểm trước khi vào nhánh đó lần nữa. Ngoài ra thao tác này
   * vẫn là hành động thủ công, ít xảy ra, chỉ admin — lỗi hiện ra thành 5xx để admin điều tra qua GET
   * /admin/payments/reconciliation trước khi thử lại bằng tay; điều được đảm bảo chỉ là bản thân việc retry nay an
   * toàn, không phải lỗi trở nên vô hình.
   */
  async refundByAdmin(membershipId: string, adminId: string, reason: AdminRefundReason, opts: { caseDecisionId?: string; fixedAmount?: number } = {}) {
    if (!ADMIN_REFUND_REASONS.includes(reason)) throw err('INVALID_REFUND_REASON', 400);
    // Q21: hoàn tiền độc lập vẫn được phép; cái nào sẽ né một Gym Case đang mở / mâu thuẫn với quyết định đã duyệt thì
    // bị từ chối (409, mã ổn định).
    await assertRefundNotBypassingCase(membershipId, opts);

    const contract = await membershipRepository.findByIdWithReferral(membershipId);
    if (!contract) throw err('Membership not found', 404);
    assertNotSynthetic(contract);
    const fixed = opts.fixedAmount;
    if (fixed === undefined) {
      if (contract.status === 'ACTIVE' && contract.endDate && contract.endDate < new Date()) {
        await membershipRepository.expireIfPastEndDate(contract);
        throw err('Membership has already expired', 409);
      }
      if (contract.status !== 'ACTIVE') throw err(`Cannot refund a membership in ${contract.status} status`, 409);
      if (!contract.paymentTxnId) throw err('No payment on record to refund', 409);
    } else {
      // E1: hoàn tiền TỪ MỘT CASE với số tiền cố định theo ngày khiếu nại. Chỉ bên thực thi case được dùng (id quyết
      // định được guard ở trên kiểm); chạy trên số tiền còn đang giữ cho membership NÀY, nên membership ACTIVE hoặc
      // EXPIRED (chưa giải phóng) đều được. Không bao giờ vượt số đã trả; không lấy gì từ nơi khác.
      if (!opts.caseDecisionId) throw err('FIXED_AMOUNT_NEEDS_CASE_DECISION', 400);
      if (contract.status !== 'ACTIVE' && contract.status !== 'EXPIRED') throw err(`Cannot refund a membership in ${contract.status} status`, 409);
      if (!contract.paymentTxnId) throw err('No payment on record to refund', 409);
      if (contract.payoutReleasedAt) throw err('MEMBERSHIP_PAYOUT_ALREADY_RELEASED', 409);
      if (!(fixed >= 0) || fixed > Number(contract.priceAtPurchase)) throw err('FIXED_AMOUNT_ABOVE_PAID', 409);
    }

    const { refundAmount, remainingDays } = fixed === undefined ? this.quoteRefund(contract) : { refundAmount: fixed, remainingDays: 0 };
    const price = Number(contract.priceAtPurchase);

    let clawback: { recovered: string; shortfall: string } | null = null;
    if (contract.referral && refundAmount > 0 && !contract.refundClawbackDone) {
      const remainingCommission = Number(contract.referral.amount) - Number(contract.referral.clawedBack);
      if (remainingCommission > 0) {
        const clawbackAmount = Math.round((refundAmount / price) * remainingCommission * 100) / 100;
        if (clawbackAmount > 0) {
          clawback = await paymentClient.clawbackReferral({
            transactionId: contract.paymentTxnId,
            gymId: contract.gymId,
            ptUserId: contract.referral.referrerPtUserId,
            amount: String(clawbackAmount),
            label: `Membership ${contract.id} admin refund (${reason})`,
            idempotencyKey: `REFERRAL_CLAWBACK:${contract.id}`,
            entityOrigin: originOf(contract),
          });
          await referralRepository.recordClawback(contract.id, clawback.recovered);
        }
      }
      // Đặt bất kể số tiền có thật sự chuyển hay không (remainingCommission hoặc clawbackAmount có thể hợp lệ bằng 0) —
      // BƯỚC đã xong trong cả hai trường hợp, và retry không được đánh giá lại nó.
      await membershipRepository.markClawbackDone(contract.id);
    }

    const release = await paymentClient.releaseMembershipPending({
      transactionId: contract.paymentTxnId,
      gymId: contract.gymId,
      clientId: contract.clientId,
      ptUserId: contract.referral?.referrerPtUserId ?? null,
      refundToClient: String(refundAmount),
      membershipStatus: 'CANCELLED',
      label: `Membership ${contract.id} admin refund (${reason})`,
      idempotencyKey: `MEMBERSHIP_RELEASE:${contract.id}`,
      entityOrigin: originOf(contract),
    });

    const cancelled = await membershipRepository.cancelAfterRefund(contract.id);
    await membershipRepository.markPayoutReleased(contract.id);

    logger.info(`[Membership] Admin ${adminId} refunded ${contract.id}: ${refundAmount}đ (${reason})`);
    return { membership: cancelled, refundAmount, remainingDays, clawback, release };
  },

  async listForClient(clientId: string) {
    const list = await membershipRepository.findByClient(clientId);
    const result = [];
    for (const m of list) {
      const { gym, plan, ...rest } = m;
      const row = (await membershipRepository.expireIfPastEndDate(rest)) ?? rest;
      result.push({
        ...row,
        brandId: plan.brandId,
        gymName: gym.approvedName ?? gym.name,
        isUpcoming: isUpcomingRow(row),
      });
    }
    return result;
  },

  async getForClient(membershipId: string, clientId: string) {
    const m = await membershipRepository.findByIdWithGymName(membershipId);
    if (!m) throw err('Membership not found', 404);
    if (m.clientId !== clientId) throw err('Not authorized', 403);
    const { gym, plan, ...rest } = m;
    const row = (await membershipRepository.expireIfPastEndDate(rest)) ?? rest;
    return {
      ...row,
      brandId: plan.brandId,
      gymName: gym.approvedName ?? gym.name,
      isUpcoming: isUpcomingRow(row),
    };
  },

  async listForOwner(gymId: string, ownerId: string) {
    await gymService.getOwnedGym(gymId, ownerId);
    return membershipRepository.findByGym(gymId);
  },

  /**
   * Một trang danh sách membership của chủ gym (mới nhất trước). Là phần cộng thêm trên listForOwner: caller không gửi
   * tham số (không limit, không cursor) vẫn nhận TẤT CẢ như trước; `limit`/`cursor` là chọn phân trang (mặc định 200,
   * tối đa 500). `meta` cho biết còn nữa không và mang cursor của trang kế.
   */
  async listPageForOwner(gymId: string, ownerId: string, query: Record<string, unknown>, now: Date = new Date()) {
    await gymService.getOwnedGym(gymId, ownerId);
    const q = parseMembershipListQuery(query);
    let clientIds: string[] | undefined;
    if (q.q !== undefined) {
      const candidates = await membershipRepository.distinctClientIdsForGym(gymId, { status: q.status, expiringBefore: q.expiringBefore, max: MEMBER_SEARCH_MAX_CANDIDATES }, now);
      if (candidates.length > MEMBER_SEARCH_MAX_CANDIDATES) {
        throw Object.assign(new Error('MEMBER_SEARCH_TOO_BROAD'), { status: 422, code: 'MEMBER_SEARCH_TOO_BROAD' });
      }
      clientIds = [];
      try {
        for (let i = 0; i < candidates.length; i += MEMBER_SEARCH_CHUNK) {
          clientIds.push(...(await authClient.searchUserIdsByName(candidates.slice(i, i + MEMBER_SEARCH_CHUNK), q.q)));
        }
      } catch (e) {
        // "Không hỏi được" không phải "không khớp" cũng không phải "tất cả".
        logger.error({ err: (e as Error).message, gymId }, 'member search: name lookup failed');
        throw Object.assign(new Error('MEMBER_SEARCH_UNAVAILABLE'), { status: 503, code: 'MEMBER_SEARCH_UNAVAILABLE' });
      }
    }
    const rows = await membershipRepository.pageForGym(gymId, { limit: q.limit, cursor: q.cursor, status: q.status, expiringBefore: q.expiringBefore, clientIds }, now);
    const hasMore = q.limit !== null && rows.length > q.limit;
    const items = hasMore ? rows.slice(0, q.limit!) : rows;
    const last = items[items.length - 1];
    return { items, meta: { limit: q.limit, hasMore, nextCursor: hasMore && last ? encodeMembershipCursor(last) : null } };
  },

  /**
   * A4: các gym mà client này đã có membership ACTIVE, cho cảnh báo "bạn đã có membership ở nơi khác" hiện trước khi
   * xác nhận lần mua mới.
   */
  async warnOtherActiveMemberships(clientId: string, gymId: string) {
    const others = await membershipRepository.findOtherActiveMemberships(clientId, gymId);
    return others.map((m) => ({ gymId: m.gymId, gymName: m.gym.approvedName ?? m.gym.name, endDate: m.endDate }));
  },

  /**
   * Được endpoint nội bộ /activate gọi — kiểm giao dịch trước khi kích hoạt.
   *
   * P0 cluster E2: gym có thể bị khóa/đóng bất cứ lúc nào giữa checkout và webhook này — tiền đã vào escrow + pending
   * của gym/nền tảng (settleContractPayment đã chạy ở payment-service trước khi nó gọi endpoint này), nên kích hoạt
   * membership tại gym không còn được vận hành là sai. Thay vào đó hoàn toàn bộ ra (chưa giao gì). Nếu chính việc hoàn
   * tiền lỗi thì lỗi KHÔNG bị nuốt — nó nổi lên qua controller để sweep retry kích hoạt của payment-service
   * (reconcilePendingActivations trong reconciliation.service.ts, đã có, đã retry theo lịch) tiếp tục gọi lại endpoint
   * này theo nhịp sẵn có; ca thật sự kẹt vẫn vào hàng đợi admin (listPendingIssues/resolvePendingIssueByAdmin bên dưới)
   * khi sweep đó bỏ cuộc.
   */
  async activateViaTransaction(membershipId: string, transactionId: string) {
    const before = await membershipRepository.findById(membershipId);
    if (before) assertNotSynthetic(before);

    const txn = await paymentClient.getTransaction(transactionId);
    if (!txn || txn.status !== 'PAID' || txn.relatedEntityType !== 'GYM_MEMBERSHIP' || txn.relatedEntityId !== membershipId) {
      throw err('Transaction verification failed', 400);
    }

    if (!before) throw err('Membership not found', 404);

    // Retry (sweep ở trên, hoặc webhook gửi trùng) của một membership mà lần thử hoàn tiền đầu đã lỗi — thử hoàn lại.
    // An toàn: khóa idempotency của releaseMembershipPending ổn định theo membership, và không có gì khác ở đây chạy
    // lại.
    if (before.status === 'PENDING_ISSUE') {
      await this.refundPendingIssue(before, transactionId);
      return membershipRepository.findById(membershipId);
    }
    if (before.status !== 'PENDING_PAYMENT') {
      // FH-5 / R2: payment-service ĐÃ đưa giá vào escrow trước khi gọi tới đây, nên "ok" cho một membership mà khoản
      // thanh toán này không kích hoạt sẽ làm tiền của client kẹt. paymentTxnId chỉ được ghi bởi một lần kích hoạt thật
      // (activateIfPending) hoặc đường hoàn PENDING_ISSUE, nên:
      //  - cùng giao dịch -> phát lại idempotent (ACTIVE, hoặc CANCELLED sau khi hoàn PENDING_ISSUE): ok;
      //  - CANCELLED mà không có khoản thanh toán nào ghi nhận -> client hủy lúc đang ở ngân hàng: 409 NOT_ACTIVATABLE;
      //  - một giao dịch KHÁC đã sở hữu nó -> khoản thanh toán thứ hai này không bao giờ kích hoạt được: 409.
      // Mọi trường hợp khác (vd dòng ACTIVE/EXPIRED cũ không ghi txn) giữ "ok" như cũ — không bao giờ hoàn tiền theo
      // phỏng đoán.
      if (before.paymentTxnId === transactionId) return before;
      if ((before.status === 'CANCELLED' && !before.paymentTxnId) || (before.paymentTxnId && before.paymentTxnId !== transactionId)) {
        throw notActivatable(before.status);
      }
      return before;
    }

    // Vòng 4 / Phase C3: mở rộng chốt chặn SẴN CÓ này thay vì thêm chốt mới — gym mà chủ đã đóng (TEMPORARILY_CLOSED
    // hoặc PERMANENTLY_CLOSED) giữa checkout và webhook này phải được đối xử y hệt gym bị SUSPENDED trong cùng khoảng:
    // membership sang PENDING_ISSUE và được hoàn toàn bộ, không bao giờ lặng lẽ kích hoạt.
    const gym = await gymRepository.findById(before.gymId);
    assertNotSynthetic(gym);
    if (!gym || gym.status !== 'APPROVED' || gym.operationalStatus !== 'OPEN') {
      const { affected, contract: marked } = await membershipRepository.markPendingIssueIfPending(membershipId, transactionId);
      if (affected === 0 || !marked) {
        // Thua race. Một lời gọi activate khác có thể đang xử lý chính khoản thanh toán NÀY (ổn), nhưng nếu việc hủy
        // của client thắng thì khoản thanh toán này không thể được tôn trọng: 409 để payment-service hoàn tiền thay vì
        // đánh dấu ACTIVATED.
        const current = await membershipRepository.findById(membershipId);
        if (current?.status === 'PENDING_ISSUE' || current?.paymentTxnId === transactionId) return current;
        throw notActivatable(current?.status ?? 'NOT_FOUND');
      }
      logger.warn(`[Membership] ${membershipId} could not activate — gym ${before.gymId} is ${gym?.status ?? 'missing'}/${gym?.operationalStatus ?? 'missing'}, refunding in full`);
      await this.refundPendingIssue(marked, transactionId);
      return membershipRepository.findById(membershipId);
    }

    const { affected, contract } = await membershipRepository.activateIfPending(membershipId, transactionId);
    // Thua race với việc hủy của client giữa lần đọc ở trên và lần ghi: không được kích hoạt bởi khoản thanh toán này.
    if (affected === 0 && !(contract?.status === 'ACTIVE' && contract.paymentTxnId === transactionId)) {
      throw notActivatable(contract?.status ?? 'NOT_FOUND');
    }

    // P0 cluster E4: hoa hồng giới thiệu chuyển từ bucket pending của gym sang của PT ngay khi membership thật sự kích
    // hoạt — không phải lúc mua, khi client còn có thể bỏ thanh toán. Trước đây nuốt lỗi ở đây mà không có gì retry;
    // nay đánh dấu dòng FAILED để referral-settlement-sweep.service.ts tìm và thử lại — cùng kỷ luật với mọi sweep
    // chuyển tiền khác trong codebase.
    const withReferral = await membershipRepository.findByIdWithReferral(membershipId);
    if (withReferral?.referral && withReferral.referral.status === 'PENDING') {
      try {
        await paymentClient.settleReferral({
          transactionId,
          gymId: withReferral.gymId,
          ptUserId: withReferral.referral.referrerPtUserId,
          amount: withReferral.referral.amount.toString(),
          label: `Membership ${membershipId} referral`,
          // Money-flow redesign plan 1.1: một membership chỉ chốt hoa hồng giới thiệu tối đa một lần, mãi mãi — retry
          // sau khi lần này đã commit nhưng caller không ghi nhận được (vd markReleased bên dưới ném lỗi) không được
          // chuyển hoa hồng hai lần.
          idempotencyKey: `MEMBERSHIP_REFERRAL:${membershipId}`,
          entityOrigin: originOf(before),
        });
        await referralRepository.markReleased(membershipId);
      } catch (e) {
        logger.error({
          error: '[Membership] referral settlement failed after activation — marked FAILED for the retry sweep',
          membershipId,
          message: (e as Error).message,
        });
        await referralRepository.markFailed(membershipId).catch(() => {});
      }
    }

    return contract;
  },

  /**
   * P0 cluster E2 — hoàn toàn bộ giá của membership PENDING_ISSUE về cho client và đánh dấu CANCELLED. Được gọi cả từ
   * nhánh phát hiện mới trong activateViaTransaction lẫn nhánh retry của nó (membership PENDING_ISSUE đã thấy lại) —
   * cùng một hàm nên hai đường không lệch nhau. Cố ý để lỗi của releaseMembershipPending nổi lên — xem doc của
   * activateViaTransaction vì sao đó là cách đúng (sweep reconciliation có sẵn của payment-service là cơ chế tự retry;
   * resolvePendingIssueByAdmin là đường thủ công khi sweep bỏ cuộc).
   */
  async refundPendingIssue(
    contract: { id: string; gymId: string; clientId: string; priceAtPurchase: any; dataOrigin?: string | null },
    transactionId: string,
  ) {
    assertNotSynthetic(contract);
    await paymentClient.releaseMembershipPending({
      transactionId,
      gymId: contract.gymId,
      clientId: contract.clientId,
      // Hoa hồng giới thiệu không bao giờ được chốt trước khi kích hoạt thành công (xem khối ở trên) — membership chưa
      // từng kích hoạt thì không có gì nằm trong bucket pending của PT để đụng tới, nên không có bên giới thiệu nào để
      // nêu ở đây.
      ptUserId: null,
      refundToClient: String(contract.priceAtPurchase),
      membershipStatus: 'PENDING_ISSUE',
      label: `Membership ${contract.id} could not activate — gym unavailable`,
      idempotencyKey: `MEMBERSHIP_RELEASE:${contract.id}`,
      entityOrigin: originOf(contract),
    });
    await membershipRepository.cancelAfterRefund(contract.id);
    await membershipRepository.markPayoutReleased(contract.id);

    const withReferral = await membershipRepository.findByIdWithReferral(contract.id);
    if (withReferral?.referral && withReferral.referral.status === 'PENDING') {
      await referralRepository.markVoided(contract.id).catch(() => {});
    }
  },

  /**
   * Hàng đợi admin cho membership PENDING_ISSUE mà việc tự hoàn tiền cứ lỗi quá số lần retry của sweep reconciliation
   * bên payment-service.
   */
  async listPendingIssues() {
    return membershipRepository.listPendingIssues();
  },

  /**
   * Admin thử lại thủ công đúng lần hoàn tiền mà nhánh retry của activateViaTransaction tự thử — cho ca hiếm membership
   * sống lâu hơn số lần retry của payment-service (10 lần, ~50 phút) và cần người đẩy lại sau.
   */
  async resolvePendingIssueByAdmin(membershipId: string, adminId: string) {
    const contract = await membershipRepository.findById(membershipId);
    if (!contract) throw err('Membership not found', 404);
    assertNotSynthetic(contract);
    if (contract.status !== 'PENDING_ISSUE') throw err(`Membership is not PENDING_ISSUE (status ${contract.status})`, 409);
    if (!contract.paymentTxnId) throw err('No payment transaction on record — cannot refund', 409);

    await this.refundPendingIssue(contract, contract.paymentTxnId);
    logger.info(`[Membership] Admin ${adminId} manually resolved PENDING_ISSUE membership ${membershipId}`);
    return membershipRepository.findById(membershipId);
  },

  /** Được endpoint nội bộ /cancel-after-refund gọi — kiểm cả hai giao dịch trước. */
  async cancelAfterRefundViaTransaction(membershipId: string, originalTransactionId: string, refundTransactionId: string) {
    const [original, refund] = await Promise.all([
      paymentClient.getTransaction(originalTransactionId),
      paymentClient.getTransaction(refundTransactionId),
    ]);
    if (!original || original.status !== 'REFUNDED' || original.relatedEntityId !== membershipId) {
      throw err('Original transaction verification failed', 400);
    }
    if (!refund || refund.status !== 'PAID' || refund.refundOfTransactionId !== originalTransactionId) {
      throw err('Refund transaction verification failed', 400);
    }
    // Q21 cửa 6: payment-service đã chuyển tiền rồi. Ghi nó vào case đang mở của hội viên (audit); không bao giờ từ
    // chối callback.
    await recordDirectRefundOnCase(membershipId, refundTransactionId).catch(() => undefined);
    return membershipRepository.cancelAfterRefund(membershipId);
  },
};

async function recordDirectRefundOnCase(membershipId: string, refundTransactionId: string) {
  const { prisma } = await import('../repositories/prisma');
  const cases = await prisma.gymComplaintCase.findMany({ where: { membershipId, status: { not: 'REJECTED_INTAKE' } }, select: { id: true, status: true, execStatus: true } });
  for (const c of cases) {
    if (c.status === 'DECISION_APPROVED' && c.execStatus === 'BUSINESS_DONE') continue;
    await prisma.gymCaseEvent.create({
      data: { caseId: c.id, actorUserId: 'payment-service', actorRole: 'SYSTEM', action: 'DIRECT_REFUND_OBSERVED', note: 'Gói hội viên được hoàn tiền ngoài hồ sơ qua payment-service', payload: { refundTransactionId, status: c.status, execStatus: c.execStatus } },
    });
  }
}
