// Client gọi payment-service (nơi giữ sổ cái). user-service không tự tính số tiền nào: chỉ gửi bảng tỷ lệ và các bộ đếm, rồi ghi lại kết quả payment-service trả về. Mỗi lệnh tiền mang khoá idempotency để gọi lại không trả hai lần.
import axios from 'axios';
import { installLambdaAdapter, serviceBaseUrl } from "./lambda-http.client";
import type { EntityOrigin } from '../services/synthetic-guard.util';

installLambdaAdapter();
// AWS: PAYMENT_LAMBDA_NAME -> lambda://<fn> (gọi Lambda trực tiếp); dev/compose/test: PAYMENT_SERVICE_URL như trước.
const PAYMENT_SERVICE_URL = serviceBaseUrl('PAYMENT', 'http://localhost:3007');
const INTERNAL_SERVICE_SECRET =
  process.env.INTERNAL_SERVICE_SECRET || 'dev_internal_service_secret_change_in_production';

const headers = { 'x-service-secret': INTERNAL_SERVICE_SECRET };

function withEntityOrigin(body: Record<string, unknown>, opts?: { entityOrigin?: EntityOrigin }): Record<string, unknown> {
  return opts?.entityOrigin ? { ...body, entityOrigin: opts.entityOrigin } : body;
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

/**
 * Một bước tiền do lỗi PT thực sự chi được bao nhiêu từ tiền CỦA CHÍNH hợp đồng. `owed` là số công thức đòi, `paid` là số đã ghi có cho client (và là con số DUY NHẤT được báo là đã trả), `unpaid` là phần còn lại,
 * một nghĩa vụ MỞ (`obligationId`), không bao giờ là nợ của PT. Vắng ở kết quả lưu trước đây (coi như paid = owed).
 */
export interface MoneyOutcomeFigures {
  owed?: string;
  paid?: string;
  unpaid?: string;
  obligationId?: string;
}

/** Một thao tác sổ cái đã lưu, như `GET /internal/ledger-operations/:key` và `/lookup` trả về. */
export interface LedgerOperationRecord {
  key: string;
  /** RELEASE_SESSION | NO_SHOW | LATE_ARRIVAL | TERMINATE | RESOLVE_UNRESOLVED | RELEASE_HOLDBACK | ... (null nếu không biết). */
  kind: string | null;
  transactionId: string | null;
  /** Kết quả mà payment-service đã lưu và phát lại cho khoá này. */
  result: Record<string, unknown>;
  createdAt: string;
  /** false với các dòng ghi trước khi có dấu vân tay của request. */
  fingerprinted: boolean;
  /**
   * Có khi `result.obligationId` trỏ tới một nghĩa vụ chưa trả: trạng thái SỐNG của nó. OPEN = vẫn còn nợ; RESOLVED = đã xử lý ngoài sổ cái kèm tham chiếu; WAIVED = chủ quyết định không truy đòi (client không được trả).
   */
  obligation?: { id: string; status: 'OPEN' | 'RESOLVED' | 'WAIVED' | 'PAID_VIA_LEDGER' | string; owed: string; paid: string; unpaid: string };
}

export const paymentClient = {
  /**
   * Bắt đầu checkout ở một cổng thanh toán cho một hợp đồng. Client trả thẳng cho cổng, không nạp ví trước, và sổ cái không có gì di chuyển tới khi payment-service nhận webhook có chữ ký, khi đó mới chia giá vào ký quỹ và ba bucket pending.
   *
   * Bảng tỷ lệ đi cùng request và được đóng băng vào giao dịch, nên lần chia sau dùng điều khoản lúc ký chứ không phải điều khoản hiện hành lúc tất toán.
   */
  async checkout(params: {
    relatedEntityId: string;
    amount: number;
    rates: { platformRate: string; ptRate: string; gymRate: string };
    parties: { ptUserId: string; gymId?: string | null; clientUserId: string };
    idempotencyKey: string;
    initiatedBy: string;
    provider?: string;
    orderInfo?: string;
    platform?: 'web' | 'mobile';
    returnBaseUrl?: string;
    entityOrigin?: EntityOrigin;
  }): Promise<CheckoutResult> {
    try {
      const { data } = await axios.post(
        `${PAYMENT_SERVICE_URL}/internal/payments/checkout`,
        {
          purpose: 'PT_CONTRACT',
          relatedEntityType: 'PT_CONTRACT',
          relatedEntityId: params.relatedEntityId,
          amount: params.amount,
          rates: params.rates,
          parties: params.parties,
          idempotencyKey: params.idempotencyKey,
          initiatedBy: params.initiatedBy,
          sourceService: 'user-service',
          provider: params.provider,
          orderInfo: params.orderInfo,
          platform: params.platform,
          returnBaseUrl: params.returnBaseUrl,
          ...(params.entityOrigin ? { entityOrigin: params.entityOrigin } : {}),
        },
        { headers, timeout: 20_000 },
      );
      return data.data as CheckoutResult;
    } catch (e: any) {
      const code = e?.response?.data?.error?.code || 'CHECKOUT_FAILED';
      throw Object.assign(new Error(e?.response?.data?.error?.message || code), {
        code,
        status: e?.response?.status || 502,
      });
    }
  },

  /** Các dòng tiền của một hợp đồng, tất cả do payment-service sở hữu. */
  async releaseSession(body: Record<string, unknown>, opts?: { entityOrigin?: EntityOrigin }): Promise<any> {
    const { data } = await axios.post(`${PAYMENT_SERVICE_URL}/internal/contracts/release-session`, withEntityOrigin(body, opts), { headers, timeout: 15_000 });
    return data.data;
  },

  async noShow(body: Record<string, unknown>, opts?: { entityOrigin?: EntityOrigin }): Promise<any> {
    const { data } = await axios.post(`${PAYMENT_SERVICE_URL}/internal/contracts/no-show`, withEntityOrigin(body, opts), { headers, timeout: 15_000 });
    return data.data;
  },

  /** CHỈ ĐỌC: sổ cái đang giữ gì cho nghĩa vụ đến muộn `PT_LATE_ARRIVAL:<sessionId>` của một hợp đồng. Không ghi gì. */
  async readLateOpenState(body: { transactionId: string; lateKey: string; parties: Record<string, unknown> }, opts?: { entityOrigin?: EntityOrigin }): Promise<{
    contractEnded: boolean;
    lateOperation: { exists: boolean; chargedTotal: string | null };
    obligation: null | { id: string; key: string; kind: string; status: string; owed: string; paid: string; unpaid: string; verifiedPaid: string; externallyPaid: string; openPayments: number };
    ownPending: { pt: string; gym: string | null; platform: string };
  }> {
    const { data } = await axios.post(`${PAYMENT_SERVICE_URL}/internal/contracts/late-open-state`, withEntityOrigin(body as Record<string, unknown>, opts), { headers, timeout: 15_000 });
    return data.data;
  },

  /** Buổi online dạng phòng mở: PT vào sau khoảng ân hạn (bằng một nửa mức của một lần no-show). */
  async lateArrival(body: Record<string, unknown>, opts?: { entityOrigin?: EntityOrigin }): Promise<any> {
    const { data } = await axios.post(`${PAYMENT_SERVICE_URL}/internal/contracts/late-arrival`, withEntityOrigin(body, opts), { headers, timeout: 15_000 });
    return data.data;
  },

  /**
   * D77, CHỈ GHI NHẬN: khoản đền khi đến muộn của một buổi chưa từng được sổ cái thực hiện và hợp đồng đang kết thúc. payment-service ghi nó thành một nghĩa vụ chưa trả MỞ đối với client dưới khoá GỐC `PT_LATE_ARRIVAL:<sessionId>`
   * (owed = công thức đến muộn, paid = 0, `reason` bằng lời). KHÔNG CÓ TIỀN DI CHUYỂN. Idempotent theo khoá; nếu khoản đền thực ra đã được thực hiện thì kết quả thật đã lưu được trả về (không có `recordedOnly: true`).
   */
  async recordLateArrivalObligation(body: Record<string, unknown>, opts?: { entityOrigin?: EntityOrigin }): Promise<any> {
    const { data } = await axios.post(`${PAYMENT_SERVICE_URL}/internal/contracts/late-arrival-obligation`, withEntityOrigin(body, opts), { headers, timeout: 15_000 });
    return data.data;
  },

  /**
   * Đền PT no-show CHỈ GHI NHẬN (cùng hợp đồng với {@link recordLateArrivalObligation}): bước `PT_NO_SHOW:<sessionId>` chưa từng được sổ cái thực hiện và hợp đồng đã kết thúc. Một nghĩa vụ chưa trả MỞ loại NO_SHOW (owed = giá trị một buổi, paid 0)
   * dưới khoá GỐC; không tiền nào di chuyển. Idempotent theo khoá.
   */
  async recordNoShowObligation(body: Record<string, unknown>, opts?: { entityOrigin?: EntityOrigin }): Promise<any> {
    const { data } = await axios.post(`${PAYMENT_SERVICE_URL}/internal/contracts/no-show-obligation`, withEntityOrigin(body, opts), { headers, timeout: 15_000 });
    return data.data;
  },

  /**
   * Một buổi mà payment-service GIỮ giá trị lúc kết thúc (`unresolvedSessions` trong lệnh terminate) đã được quyết định: DELIVERED giải ngân cho PT/gym/nền tảng như buổi đã hoàn thành, NOT_DELIVERED hoàn cho client.
   * Idempotent theo `UNRESOLVED_SESSION:<sessionId>`; một buổi không bao giờ được giải quyết hai lần hoặc theo cả hai hướng.
   */
  async resolveUnresolvedSession(body: Record<string, unknown>, opts?: { entityOrigin?: EntityOrigin }): Promise<any> {
    const { data } = await axios.post(`${PAYMENT_SERVICE_URL}/internal/contracts/resolve-unresolved-session`, withEntityOrigin(body, opts), { headers, timeout: 15_000 });
    return data.data;
  },

  /**
   * Nghĩa vụ CHÍNH THỨC sau một kháng cáo thắng mà phát hiện đã duyệt ĐÃ XÁC LẬP số tiền và bên chịu trách nhiệm. Idempotent theo hệ quả (APPEAL_OBLIGATION:<consequenceId>); không di chuyển tiền.
   */
  async createAppealObligation(body: Record<string, unknown>, opts?: { entityOrigin?: EntityOrigin }): Promise<any> {
    const { data } = await axios.post(`${PAYMENT_SERVICE_URL}/internal/contracts/appeal-obligation`, withEntityOrigin(body, opts), { headers, timeout: 15_000 });
    return data.data;
  },

  /** Chỉ đọc: nghĩa vụ sống đã tạo cho một hệ quả ({found:false} khi chưa có). */
  async readAppealObligation(consequenceId: string): Promise<any> {
    const { data } = await axios.get(`${PAYMENT_SERVICE_URL}/internal/contracts/appeal-obligation/${encodeURIComponent(consequenceId)}`, { headers, timeout: 10_000 });
    return data.data;
  },

  async terminate(body: Record<string, unknown>, opts?: { entityOrigin?: EntityOrigin }): Promise<any> {
    const { data } = await axios.post(`${PAYMENT_SERVICE_URL}/internal/contracts/terminate`, withEntityOrigin(body, opts), { headers, timeout: 20_000 });
    return data.data;
  },

  /** Hợp đồng nhàn rỗi: trả PT số tiền đã giữ lại trên nó (payment-service tự đọc số tiền từ sổ cái). */
  async releaseHoldback(body: Record<string, unknown>, opts?: { entityOrigin?: EntityOrigin }): Promise<any> {
    const { data } = await axios.post(`${PAYMENT_SERVICE_URL}/internal/contracts/release-holdback`, withEntityOrigin(body, opts), { headers, timeout: 15_000 });
    return data.data;
  },

  /**
   * Chỉ đọc: payment-service đã thực hiện thao tác với khoá idempotency này chưa, và với kết quả gì? Trả null khi chưa (404). Mọi lỗi khác (payment-service không tới được, 5xx) ném lỗi:
   * "không biết" không bao giờ được đọc là "chưa làm".
   */
  async lookupLedgerOperation(key: string): Promise<LedgerOperationRecord | null> {
    try {
      const { data } = await axios.get(`${PAYMENT_SERVICE_URL}/internal/ledger-operations/${encodeURIComponent(key)}`, { headers, timeout: 10_000 });
      return data.data as LedgerOperationRecord;
    } catch (e: any) {
      if (e?.response?.status === 404) return null;
      throw e;
    }
  },

  /** Chỉ đọc: tối đa 100 khoá một lần. `missing` là các khoá payment-service không có bản ghi. */
  async lookupLedgerOperations(keys: string[]): Promise<{ operations: LedgerOperationRecord[]; missing: string[] }> {
    if (keys.length === 0) return { operations: [], missing: [] };
    if (keys.length > 100) throw new Error('lookupLedgerOperations: at most 100 keys per call');
    const { data } = await axios.post(`${PAYMENT_SERVICE_URL}/internal/ledger-operations/lookup`, { keys }, { headers, timeout: 15_000 });
    return data.data as { operations: LedgerOperationRecord[]; missing: string[] };
  },

  async moneyBreakdown(body: Record<string, unknown>, opts?: { entityOrigin?: EntityOrigin }): Promise<any> {
    const { data } = await axios.post(`${PAYMENT_SERVICE_URL}/internal/contracts/money-breakdown`, withEntityOrigin(body, opts), { headers, timeout: 10_000 });
    return data.data;
  },

  async walletTransfer(params: {
    payerOwnerId: string;
    receiverPtId: string;
    amount: number;
    relatedEntityId: string;
    idempotencyKey: string;
    initiatedBy: string;
    ptId: string;
    entityOrigin?: EntityOrigin;
  }): Promise<WalletTransferResult> {
    const { data } = await axios.post(
      `${PAYMENT_SERVICE_URL}/internal/payments/wallet-transfer`,
      {
        payerOwnerType: 'CLIENT',
        payerOwnerId: params.payerOwnerId,
        receiverOwnerType: 'PT',
        receiverOwnerId: params.receiverPtId,
        amount: params.amount,
        purpose: 'PT_CONTRACT',
        relatedEntityType: 'PT_CONTRACT',
        relatedEntityId: params.relatedEntityId,
        idempotencyKey: params.idempotencyKey,
        initiatedBy: params.initiatedBy,
        sourceService: 'user-service',
        ptId: params.ptId,
        ptContractId: params.relatedEntityId,
        ...(params.entityOrigin ? { entityOrigin: params.entityOrigin } : {}),
      },
      { headers, timeout: 15_000 },
    );
    return data.data as WalletTransferResult;
  },

  async markActivated(transactionId: string): Promise<void> {
    await axios.post(`${PAYMENT_SERVICE_URL}/internal/payments/${transactionId}/mark-activated`, {}, { headers, timeout: 10_000 });
  },

  async getTransaction(transactionId: string): Promise<any> {
    const { data } = await axios.get(`${PAYMENT_SERVICE_URL}/internal/payments/${transactionId}`, { headers, timeout: 10_000 });
    return data.data;
  },

  /**
   * Hoàn tiền theo tỷ lệ cho một khoản thanh toán hợp đồng PT. payment-service sở hữu sổ cái: nó đảo các bút toán, thu hồi hoa hồng của nền tảng theo tỷ lệ và đổi trạng thái giao dịch gốc; không cái nào được cài lại ở đây.
   *
   * Ném lỗi kèm `code` để bên gọi phân biệt một khoản hoàn không đủ khả năng chi (ví của PT không còn đủ tiền) với một lỗi thật.
   */
  async refund(params: {
    originalTransactionId: string;
    refundAmount: number;
    idempotencyKey: string;
    initiatedBy: string;
    reason: string;
  }): Promise<{ transactionId: string; status: string; refundAmount: number }> {
    try {
      const { data } = await axios.post(
        `${PAYMENT_SERVICE_URL}/internal/payments/${params.originalTransactionId}/refund`,
        {
          refundAmount: params.refundAmount,
          idempotencyKey: params.idempotencyKey,
          initiatedBy: params.initiatedBy,
          reason: params.reason,
        },
        { headers, timeout: 15_000 },
      );
      return data.data;
    } catch (e: any) {
      const code = e?.response?.data?.error?.code || 'REFUND_FAILED';
      throw Object.assign(new Error(code), {
        code,
        status: e?.response?.status || 502,
      });
    }
  },
};
