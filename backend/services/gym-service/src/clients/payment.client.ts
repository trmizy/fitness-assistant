import axios from 'axios';
import { invokeHttpLambda, throwForLambdaHttpError } from './lambda-http.client';
import type { EntityOrigin } from '../services/synthetic-guard';

const PAYMENT_SERVICE_URL = process.env.PAYMENT_SERVICE_URL || 'http://localhost:3007';
const INTERNAL_SERVICE_SECRET =
  process.env.INTERNAL_SERVICE_SECRET || 'dev_internal_service_secret_change_in_production';

const headers = { 'x-service-secret': INTERNAL_SERVICE_SECRET };

async function paymentRequest<T>(params: {
  method: 'GET' | 'POST';
  path: string;
  body?: unknown;
  timeout: number;
}): Promise<T> {
  if (process.env.PAYMENT_LAMBDA_NAME) {
    const result = await invokeHttpLambda({
      functionName: process.env.PAYMENT_LAMBDA_NAME,
      method: params.method,
      path: params.path,
      headers,
      body: params.body,
    });
    throwForLambdaHttpError(result);
    return result.body.data as T;
  }

  const url = `${PAYMENT_SERVICE_URL}${params.path}`;
  const response =
    params.method === 'GET'
      ? await axios.get(url, { headers, timeout: params.timeout })
      : await axios.post(url, params.body ?? {}, { headers, timeout: params.timeout });
  return response.data.data as T;
}

export interface WalletTransferResult {
  status: 'PAID' | 'FAILED';
  transactionId: string;
  failureReason?: string;
}

export interface CheckoutResult {
  transactionId: string;
  status: string;
  redirectUrl: string | null;
  qrCodeUrl: string | null;
  provider: string;
}

/** Câu trả lời của payment-service cho lần hoàn bù (supplementary) của membership (xem refundMembershipSupplement). */
export interface MembershipSupplementAnswer {
  refundedToClient: string;
  shortfall: string;
  gymShare?: string;
  gymDebited?: string;
  gymShortfall?: string;
  platformShare?: string;
  platformDebited?: string;
  obligationId?: string;
}

export interface GymMembershipIncomeDay {
  date: string;
  sales: number;
  grossPrice: number;
  gymShare: number;
  feeAtSale: number;
  referralCommission: number;
  adjustments: number;
  net: number;
}

/** payment-service GET /internal/gyms/:gymId/membership-income. `daily` chỉ chứa những ngày có bút toán sổ cái. */
export interface GymMembershipIncomeAnswer {
  gymId: string;
  from: string;
  to: string;
  walletFound: boolean;
  daily: GymMembershipIncomeDay[];
  totals: Omit<GymMembershipIncomeDay, 'date'>;
}

export const paymentClient = {
  /**
   * Bắt đầu checkout qua cổng thanh toán cho một membership. Client trả tiền thẳng cho cổng; membership được kích hoạt
   * nhờ webhook đã ký,
   * không bao giờ dựa vào response này.
   *
   * Membership không có phía PT, nên phần chia chỉ giữa gym và nền tảng. `ptUserId` vẫn phải điền vì sổ cái đánh khóa
   * các bucket pending của mỗi
   * hợp đồng theo bên — id của chính gym được dùng thế chỗ, giữ phần PT trong bảng tỷ lệ bằng 0 mà không cần nhánh đặc
   * biệt.
   */
  async checkout(params: {
    membershipId: string;
    gymId: string;
    clientId: string;
    amount: number;
    platformRate: string;
    idempotencyKey: string;
    provider?: string;
    orderInfo?: string;
    platform?: 'web' | 'mobile';
    returnBaseUrl?: string;
    entityOrigin?: EntityOrigin;
  }): Promise<CheckoutResult> {
    const platformRateNum = Number(params.platformRate);
    try {
      return await paymentRequest<CheckoutResult>({
        method: 'POST',
        path: '/internal/payments/checkout',
        timeout: 20_000,
        body: {
          purpose: 'GYM_MEMBERSHIP',
          relatedEntityType: 'GYM_MEMBERSHIP',
          relatedEntityId: params.membershipId,
          amount: params.amount,
          rates: {
            platformRate: params.platformRate,
            ptRate: '0',
            gymRate: (1 - platformRateNum).toFixed(4),
          },
          parties: { ptUserId: params.gymId, gymId: params.gymId, clientUserId: params.clientId },
          idempotencyKey: params.idempotencyKey,
          initiatedBy: params.clientId,
          sourceService: 'gym-service',
          provider: params.provider,
          orderInfo: params.orderInfo,
          platform: params.platform,
          returnBaseUrl: params.returnBaseUrl,
          ...(params.entityOrigin ? { entityOrigin: params.entityOrigin } : {}),
        },
      });
    } catch (e: any) {
      const code = e?.response?.data?.error?.code || 'CHECKOUT_FAILED';
      throw Object.assign(new Error(e?.response?.data?.error?.message || code), {
        code,
        status: e?.response?.status || 502,
      });
    }
  },

  async walletTransfer(params: {
    payerOwnerId: string;
    receiverOwnerId: string;
    amount: number;
    relatedEntityId: string;
    idempotencyKey: string;
    initiatedBy: string;
    gymId?: string;
    entityOrigin?: EntityOrigin;
  }): Promise<WalletTransferResult> {
    return paymentRequest<WalletTransferResult>({
      method: 'POST',
      path: '/internal/payments/wallet-transfer',
      timeout: 15_000,
      body: {
        payerOwnerType: 'CLIENT',
        payerOwnerId: params.payerOwnerId,
        receiverOwnerType: 'GYM',
        receiverOwnerId: params.receiverOwnerId,
        amount: params.amount,
        purpose: 'GYM_MEMBERSHIP',
        relatedEntityType: 'GYM_MEMBERSHIP',
        relatedEntityId: params.relatedEntityId,
        idempotencyKey: params.idempotencyKey,
        initiatedBy: params.initiatedBy,
        sourceService: 'gym-service',
        gymId: params.gymId,
        membershipId: params.relatedEntityId,
        ...(params.entityOrigin ? { entityOrigin: params.entityOrigin } : {}),
      },
    });
  },

  async markActivated(transactionId: string): Promise<void> {
    await paymentRequest<void>({
      method: 'POST',
      path: `/internal/payments/${transactionId}/mark-activated`,
      timeout: 10_000,
      body: {},
    });
  },

  /** Chuyển hoa hồng giới thiệu từ bucket pending của gym sang bucket của PT giới thiệu. */
  async settleReferral(body: { transactionId: string; gymId: string; ptUserId: string; amount: string; label: string; idempotencyKey: string; entityOrigin?: EntityOrigin }) {
    return paymentRequest<{ moved: string; shortfall: string }>({
      method: 'POST',
      path: '/internal/contracts/referral',
      timeout: 15_000,
      body,
    });
  },

  /** Thu hồi phần hoa hồng giới thiệu tương ứng khi admin hoàn tiền một membership. */
  async clawbackReferral(body: { transactionId: string; gymId: string; ptUserId: string; amount: string; label: string; idempotencyKey: string; entityOrigin?: EntityOrigin }) {
    return paymentRequest<{ recovered: string; shortfall: string }>({
      method: 'POST',
      path: '/internal/contracts/referral/clawback',
      timeout: 15_000,
      body,
    });
  },

  /** Giải phóng phần pending còn lại của membership đã kết thúc sang available của gym / nền tảng / PT giới thiệu. */
  async releaseMembershipPending(body: {
    transactionId: string;
    gymId: string;
    clientId: string;
    ptUserId?: string | null;
    refundToClient?: string;
    membershipStatus: 'CANCELLED' | 'EXPIRED' | 'PENDING_ISSUE';
    label: string;
    idempotencyKey: string;
    entityOrigin?: EntityOrigin;
  }) {
    return paymentRequest<{
      released: { gym: string; platform: string; ptReferral: string };
      refundedToClient: string;
      shortfall: string;
    }>({
      method: 'POST',
      path: '/internal/contracts/membership-release',
      timeout: 20_000,
      body,
    });
  },

  /**
   * Q5/Q1: lần hoàn BÙ cho kháng nghị sau-hoàn-tiền mà hội viên thắng — CHỈ phần chênh lệch, idempotent theo
   * `idempotencyKey` (GYM_CASE_APPEAL_SUPPLEMENT:<approvalId>).
   * Route payment-service: POST /internal/contracts/membership-appeal-supplement  { transactionId, gymId, clientId, amount, label, idempotencyKey, entityOrigin? }
   *   -> data { refundedToClient, shortfall, gymShare, gymDebited, gymShortfall, platformShare, platformDebited, obligationId? }.
   * `shortfall` là phần HỘI VIÊN còn thiếu và luôn là "0.00" (hội viên được trả đủ); `gymShortfall` là phần trong 90 %
   * của gym mà ví gym không đủ để chi —
   * nền tảng ứng trước và payment-service ghi một nghĩa vụ GYM_DEBT (obligationId). Lỗi 4xx (409 EXCEEDS_REFUNDABLE /
   * PLATFORM_FUNDS_INSUFFICIENT / MEMBERSHIP_PENDING_NOT_RELEASED ...)
   * nghĩa là chưa có tiền nào chuyển: bên thực thi ghi case là EXEC_BLOCKED (thử lại được). Nó không bao giờ tự bịa một
   * bút toán sổ cái.
   */
  async refundMembershipSupplement(body: {
    transactionId: string;
    gymId: string;
    clientId: string;
    amount: string;
    label: string;
    idempotencyKey: string;
    entityOrigin?: EntityOrigin;
  }) {
    try {
      return await paymentRequest<MembershipSupplementAnswer>({ method: 'POST', path: '/internal/contracts/membership-appeal-supplement', timeout: 20_000, body });
    } catch (e: any) {
      const status: number | undefined = e?.response?.status ?? e?.status;
      throw Object.assign(new Error(e?.response?.data?.error?.code || e?.message || 'SUPPLEMENT_REFUND_FAILED'), status ? { status } : {});
    }
  },

  /** Client tự hủy — chuyển ngay toàn bộ cho các bên, không hoàn tiền cho client. */
  async forfeitMembershipOnCancel(body: {
    transactionId: string;
    gymId: string;
    clientId: string;
    ptUserId?: string | null;
    label: string;
    idempotencyKey: string;
    entityOrigin?: EntityOrigin;
  }) {
    return paymentRequest<{
      released: { gym: string; platform: string; ptReferral: string };
      refundedToClient: string;
      shortfall: string;
    }>({
      method: 'POST',
      path: '/internal/contracts/membership-cancel-forfeit',
      timeout: 20_000,
      body: { ...body, membershipStatus: 'CANCELLED' as const },
    });
  },

  /** Hoàn tiền theo tỷ lệ (một phần) của giao dịch mua gốc của membership. */
  async refund(params: {
    originalTransactionId: string;
    refundAmount: number;
    idempotencyKey: string;
    initiatedBy: string;
    reason: string;
    entityOrigin?: EntityOrigin;
  }): Promise<{ transactionId: string; status: string; refundAmount: number; commissionAmount: number; netToReceiver: number }> {
    try {
      return await paymentRequest<{
        transactionId: string;
        status: string;
        refundAmount: number;
        commissionAmount: number;
        netToReceiver: number;
      }>({
        method: 'POST',
        path: `/internal/payments/${params.originalTransactionId}/refund`,
        timeout: 15_000,
        body: {
          refundAmount: params.refundAmount,
          idempotencyKey: params.idempotencyKey,
          initiatedBy: params.initiatedBy,
          reason: params.reason,
          ...(params.entityOrigin ? { entityOrigin: params.entityOrigin } : {}),
        },
      });
    } catch (e: any) {
      const code = e?.response?.data?.error?.code || 'REFUND_FAILED';
      throw Object.assign(new Error(code), { status: e?.response?.status || 502 });
    }
  },

  /** E3: các thao tác sổ cái đã lưu theo khóa (chỉ đọc). NÉM lỗi ở mọi thất bại: "không đọc được" không bao giờ được hiểu là "không có thao tác". */
  async lookupLedgerOperations(keys: string[]): Promise<{ operations: Array<{ key: string }>; missing: string[] }> {
    return paymentRequest<{ operations: Array<{ key: string }>; missing: string[] }>({ method: 'POST', path: '/internal/ledger-operations/lookup', body: { keys }, timeout: 10_000 });
  },

  async getTransaction(transactionId: string): Promise<any> {
    return paymentRequest<any>({
      method: 'GET',
      path: `/internal/payments/${transactionId}`,
      timeout: 10_000,
    });
  },

  /**
   * CHỈ ĐỌC: sổ cái ví gym ghi nhận gym kiếm được bao nhiêu từ bán membership theo từng ngày giờ Việt Nam, giữa hai
   * thời điểm ([start, end)). Việc tổng hợp do chủ sổ cái (payment-service) làm; gym-service không bao giờ tự tính lại
   * phần chia hay hoa hồng.
   */
  async getGymMembershipIncome(gymId: string, start: Date, end: Date): Promise<GymMembershipIncomeAnswer> {
    const qs = new URLSearchParams({ from: start.toISOString(), to: end.toISOString() });
    if (process.env.PAYMENT_LAMBDA_NAME) {
      const result = await invokeHttpLambda({
        functionName: process.env.PAYMENT_LAMBDA_NAME,
        method: 'GET',
        path: `/internal/gyms/${gymId}/membership-income`,
        queryStringParameters: Object.fromEntries(qs),
        headers,
      });
      throwForLambdaHttpError(result);
      return result.body.data as GymMembershipIncomeAnswer;
    }
    return paymentRequest<GymMembershipIncomeAnswer>({
      method: 'GET',
      path: `/internal/gyms/${gymId}/membership-income?${qs.toString()}`,
      timeout: 10_000,
    });
  },

  async getWallet(ownerType: 'GYM', ownerId: string): Promise<any> {
    return paymentRequest<any>({
      method: 'GET',
      path: `/internal/wallets/${ownerType}/${ownerId}`,
      timeout: 10_000,
    });
  },

  // Money-flow plan 5.3 — gym-service tự kiểm quyền sở hữu gym (xem /gyms/:gymId/withdrawals trong owner.routes.ts)
  // trước khi tới đây;
  // payment-service tin gymId vì lời gọi này chỉ đến qua ranh giới /internal có service-secret, không bao giờ từ trình
  // duyệt.
  // Quyết định của chủ dự án 22/11/2026: `payout.payoutInfo` là tài khoản nhận tiền ĐÃ ĐĂNG KÝ của partner do
  // gym-service đọc (không bao giờ là chữ do client gửi) và
  // `payout.requestedByUserId` là user đã xác thực; route của payment-service từ chối lời gọi thiếu `payoutSource:
  // 'REGISTERED_ACCOUNT'`.
  async requestGymWithdrawal(
    gymId: string,
    amount: string,
    payout: { payoutInfo: string; requestedByUserId: string },
    entityOrigin?: EntityOrigin,
  ): Promise<any> {
    return paymentRequest<any>({
      method: 'POST',
      path: `/internal/withdrawals/gym/${gymId}`,
      timeout: 10_000,
      body: {
        amount,
        payoutInfo: payout.payoutInfo,
        payoutSource: 'REGISTERED_ACCOUNT',
        requestedByUserId: payout.requestedByUserId,
        ...(entityOrigin ? { entityOrigin } : {}),
      },
    });
  },

  async listGymWithdrawals(gymId: string): Promise<any> {
    return paymentRequest<any>({
      method: 'GET',
      path: `/internal/withdrawals/gym/${gymId}`,
      timeout: 10_000,
    });
  },
};

