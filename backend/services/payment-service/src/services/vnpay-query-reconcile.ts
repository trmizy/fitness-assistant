/**
 * Đối chiếu cổng <-> Gymini, mức L3 CHỈ CHO VNPAY, CHỈ ĐỌC.
 *
 * L3 hỏi CHÍNH VNPay, từng giao dịch một, qua API tra cứu giao dịch (command=querydr), rồi so câu trả lời với những gì Gymini đã lưu. Cách này độc lập với các webhook đã lưu mà L2 dùng.
 * Các cổng khác KHÔNG được bao phủ.
 *
 * LUẬT CỨNG của file này:
 *   - Không bao giờ ghi: lời gọi database duy nhất là `paymentTransaction.findMany`. KHÔNG dùng đường poll/settle (VNPayProvider.queryGatewayResult / pollAndSettle), vì chúng settle hoặc
 *     làm hỏng checkout; L3 chỉ đọc và báo cáo.
 *   - querydr là một POST tới VNPay nhưng là tra cứu thuần (không đổi gì ở cả hai phía).
 *   - Các lời gọi hoàn toàn tuần tự, có khoảng nghỉ giữa chúng, timeout cho mỗi lời gọi, trần 50 giao dịch mỗi lần chạy (cũ nhất trước, `truncated` báo còn nữa) và tổng ngân sách thời
 *     gian; sau 5 lần tra cứu lỗi liên tiếp thì lượt chạy ngừng hỏi và đánh dấu phần còn lại QUERY_FAILED (VNPay giới hạn tốc độ / sự cố) thay vì dồn dập vào cổng.
 *   - Câu trả lời của VNPay chỉ đáng tin khi vnp_SecureHash của nó xác minh được (`isQuerydrResponseSigned` của chính provider), nêu đúng merchant code VÀ mã tham chiếu của mình. Mọi thứ khác,
 *     và mọi lỗi mạng / timeout / response code bất ngờ, là QUERY_FAILED; tra cứu lỗi KHÔNG BAO GIỜ được đếm là lệch.
 *   - Thông tin xác thực: VNPAY_TMN_CODE / VNPAY_HASH_SECRET / VNPAY_API_URL, đọc đúng như providers/vnpay.provider.ts đọc. Thiếu TMN code + secret thì không gọi gì (`configured: false`).
 *
 * Phân loại (mỗi giao dịch, theo thứ tự này):
 *   NOT_FOUND_AT_VNPAY  VNPay trả "không thấy giao dịch" (vnp_ResponseCode 91). Bình thường với checkout của Gymini chưa từng được trả; là vấn đề khi Gymini nói PAID / REFUNDED.
 *   STATUS_MISMATCH     Gymini PAID nhưng vnp_TransactionStatus của VNPay không phải thành công ('00'); Gymini REFUNDED nhưng VNPay chưa từng nhận tiền (không phải '00' / '04' đã đảo / '05' / '06'
 *                       các trạng thái hoàn); hoặc VNPay thành công ('00') trong khi Gymini không PAID / REFUNDED (PENDING, PROCESSING, FAILED).
 *   AMOUNT_MISMATCH     Số tiền VNPay (vnp_Amount / 100, số nguyên) khác transaction.amount.
 *   MATCHED             mọi thứ khớp. Trạng thái VNPay không thành công với Gymini PENDING / PROCESSING / FAILED được tính là khớp.
 *   QUERY_FAILED        không hỏi được, không xác minh được, hoặc câu trả lời không dùng được.
 */
import axios from 'axios';
import crypto, { randomUUID } from 'crypto';
import { z } from 'zod';
import { Prisma } from '../generated/prisma';
import { prisma } from '../repositories/prisma';
import { VNPayProvider, isQuerydrResponseSigned, vnpayMinorToVnd } from '../providers/vnpay.provider';
import { GatewayWindowError, gatewayIsoDate } from './admin-gateway-reconciliation.service';

export const L3_ITEM_CAP = 50;
export const L3_DEFAULT_WINDOW_DAYS = 7;
export const L3_MAX_WINDOW_DAYS = 31;
const DAY_MS = 24 * 60 * 60 * 1000;
const CALL_TIMEOUT_MS = 8_000;
const CALL_DELAY_MS = 300;
const TOTAL_BUDGET_MS = 100_000;
const CONSECUTIVE_FAILURE_LIMIT = 5;

// Cùng môi trường và giá trị mặc định với providers/vnpay.provider.ts (đọc một lần lúc load, như provider).
const API_URL = process.env.VNPAY_API_URL ?? 'https://sandbox.vnpayment.vn/merchant_webapi/api/transaction';
const TMN_CODE = process.env.VNPAY_TMN_CODE ?? '';
const HASH_SECRET = process.env.VNPAY_HASH_SECRET ?? '';

export const vnpayL3QuerySchema = z.object({ from: gatewayIsoDate.optional(), to: gatewayIsoDate.optional() }).strict();
export type VnpayL3Query = z.output<typeof vnpayL3QuerySchema>;

/** Cửa sổ: from bao gồm, to không bao gồm, mặc định 7 ngày gần nhất kết thúc lúc này, tối đa 31 ngày. */
export function resolveL3Window(q: VnpayL3Query, now: Date): { from: Date; to: Date } {
  const to = q.to ?? now;
  const from = q.from ?? new Date(to.getTime() - L3_DEFAULT_WINDOW_DAYS * DAY_MS);
  if (!(from < to)) throw new GatewayWindowError('from phải trước to');
  if (to.getTime() - from.getTime() > L3_MAX_WINDOW_DAYS * DAY_MS) throw new GatewayWindowError(`khoảng thời gian tối đa ${L3_MAX_WINDOW_DAYS} ngày`);
  return { from, to };
}

export type VnpayL3Result = 'MATCHED' | 'NOT_FOUND_AT_VNPAY' | 'STATUS_MISMATCH' | 'AMOUNT_MISMATCH' | 'QUERY_FAILED';

export interface VnpayL3Item {
  transactionId: string;
  providerTransactionId: string | null;
  gyminiStatus: string;
  /** Số tiền đã lưu, "123456.00". */
  gyminiAmount: string;
  /** vnp_TransactionStatus của VNPay ('00' = thành công); null khi VNPay không cho câu trả lời dùng được. */
  vnpayStatusCode: string | null;
  /** Số tiền của VNPay theo VNĐ nguyên kèm ".00" (vnp_Amount / 100); null khi vắng hoặc không dùng được. */
  vnpayAmount: string | null;
  result: VnpayL3Result;
  note: string;
}

export interface VnpayL3Report {
  scope: 'L3';
  provider: 'VNPAY';
  from: string;
  to: string;
  generatedAt: string;
  counts: {
    checked: number;
    matched: number;
    notFoundAtVnpay: number;
    statusMismatch: number;
    amountMismatch: number;
    queryFailed: number;
  };
  items: VnpayL3Item[];
  truncated: boolean;
  configured: boolean;
}

/** Câu trả lời thô của một lời gọi querydr. `data` là JSON nào đó VNPay trả về (không bao giờ tin trước khi xác minh). */
export type QuerydrAnswer = Record<string, unknown>;
export interface QuerydrClient {
  query(input: { txnRef: string; transactionDate: string }, timeoutMs: number): Promise<QuerydrAnswer>;
}

export interface L3Txn {
  id: string;
  providerTransactionId: string | null;
  status: string;
  amount: Prisma.Decimal;
  createdAt: Date;
  metadata: unknown;
}
/** Bề mặt database DUY NHẤT mà L3 chạm: một lần đọc. Test truyền một recorder báo lỗi nếu có gì khác. */
export interface L3Db {
  paymentTransaction: {
    findMany(args: {
      where: Record<string, unknown>;
      orderBy: Array<Record<string, 'asc' | 'desc'>>;
      take: number;
      select: Record<string, true>;
    }): Promise<L3Txn[]>;
  };
}

export interface L3Deps {
  db?: L3Db;
  client?: QuerydrClient;
  sleep?: (ms: number) => Promise<void>;
  /** Ghi đè cho test. */
  delayMs?: number;
  timeoutMs?: number;
  budgetMs?: number;
  nowMs?: () => number;
  /** Test ghi đè việc kiểm tra thông tin xác thực; production dùng VNPayProvider.configStatus(). */
  configured?: boolean;
}

/** yyyyMMddHHmmss theo GMT+7 (giống hàm định dạng riêng của provider). */
function formatVnpDate(d: Date): string {
  const t = new Date(d.getTime() + 7 * 60 * 60 * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${t.getUTCFullYear()}${p(t.getUTCMonth() + 1)}${p(t.getUTCDate())}${p(t.getUTCHours())}${p(t.getUTCMinutes())}${p(t.getUTCSeconds())}`;
}

/** Body request querydr, ký đúng như providers/vnpay.provider.ts (các field nối bằng '|', HMAC-SHA512). */
export function buildQuerydrBody(input: { txnRef: string; transactionDate: string }, now: Date = new Date()): Record<string, string> {
  const requestId = randomUUID().replace(/-/g, '').slice(0, 32);
  const createDate = formatVnpDate(now);
  const orderInfo = `querydr ${input.txnRef}`;
  const ipAddr = '127.0.0.1';
  const hashData = [requestId, '2.1.0', 'querydr', TMN_CODE, input.txnRef, input.transactionDate, createDate, ipAddr, orderInfo].join('|');
  return {
    vnp_RequestId: requestId,
    vnp_Version: '2.1.0',
    vnp_Command: 'querydr',
    vnp_TmnCode: TMN_CODE,
    vnp_TxnRef: input.txnRef,
    vnp_OrderInfo: orderInfo,
    vnp_TransactionDate: input.transactionDate,
    vnp_CreateDate: createDate,
    vnp_IpAddr: ipAddr,
    vnp_SecureHash: crypto.createHmac('sha512', HASH_SECRET).update(Buffer.from(hashData, 'utf-8')).digest('hex'),
  };
}

/** Client thật: một POST tới API giao dịch của VNPay. Chỉ tra cứu. */
export const httpQuerydrClient: QuerydrClient = {
  async query(input, timeoutMs) {
    const { data } = await axios.post<QuerydrAnswer>(API_URL, buildQuerydrBody(input), { timeout: timeoutMs });
    return data;
  },
};

const sleepReal = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const money2 = (d: Prisma.Decimal): string => new Prisma.Decimal(d).toFixed(2);
const asStr = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

// Các trạng thái Gymini mà L3 xét; trạng thái chưa từng tới cổng (CANCELLED) nằm ngoài phạm vi.
const L3_STATUSES = ['PAID', 'REFUNDED', 'PENDING', 'PROCESSING', 'FAILED'] as const;
const STATUS_VI: Record<string, string> = {
  PENDING: 'đang chờ thanh toán',
  PROCESSING: 'đang xử lý',
  FAILED: 'thất bại',
  PAID: 'đã thanh toán',
  REFUNDED: 'đã hoàn tiền',
};
const statusVi = (s: string) => STATUS_VI[s] ?? 'không rõ';
// vnp_TransactionStatus trong câu trả lời querydr: 00 thành công, 01 chưa hoàn tất, 02 lỗi, 04 đã đảo, 05/06 đang xử lý/đã gửi hoàn tiền, 07 nghi ngờ, 09 hoàn tiền bị từ chối.
const VNPAY_STATUS_VI: Record<string, string> = {
  '00': 'giao dịch thành công',
  '01': 'giao dịch chưa hoàn tất',
  '02': 'giao dịch bị lỗi',
  '04': 'giao dịch đã đảo (hoàn)',
  '05': 'đang xử lý hoàn tiền',
  '06': 'đã gửi yêu cầu hoàn tiền',
  '07': 'nghi ngờ gian lận',
  '09': 'hoàn tiền bị từ chối',
};
const vnpayStatusVi = (code: string) => VNPAY_STATUS_VI[code] ?? `mã trạng thái ${code}`;
const REFUND_CONSISTENT_CODES = new Set(['00', '04', '05', '06']);

function failed(t: L3Txn, note: string): VnpayL3Item {
  return base(t, { result: 'QUERY_FAILED', vnpayStatusCode: null, vnpayAmount: null, note });
}
function base(t: L3Txn, o: Pick<VnpayL3Item, 'result' | 'vnpayStatusCode' | 'vnpayAmount' | 'note'>): VnpayL3Item {
  return {
    transactionId: t.id,
    providerTransactionId: t.providerTransactionId,
    gyminiStatus: t.status,
    gyminiAmount: money2(t.amount),
    ...o,
  };
}

/** Map một câu trả lời của VNPay (có thể giả / lạ) thành kết quả cho giao dịch. Thuần; export cho test. */
export function classifyQuerydrAnswer(t: L3Txn, txnRef: string, data: QuerydrAnswer): VnpayL3Item {
  const code = asStr(data.vnp_ResponseCode);
  // Câu trả lời LỖI (mã khác 00 / 91) không bao giờ dùng để quyết định khớp / lệch, nên được giải thích bằng mã của nó (và thông điệp ngắn) kể cả khi không có chữ ký: sandbox trả 99
  // "Unexpected error" không có vnp_SecureHash khi API querydr chưa được bật cho merchant. Chỉ mã 00 và 91 (có quyết định điều gì đó) mới phải mang chữ ký hợp lệ.
  if (code !== null && code !== '00' && code !== '91') {
    const message = typeof data.vnp_Message === 'string' ? data.vnp_Message.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 100) : '';
    return failed(t, `VNPay trả về mã lỗi ${code.slice(0, 20)}${message ? ` (${message})` : ''} nên chưa đối chiếu được.`);
  }
  // Không đọc gì khác trong câu trả lời trước khi chữ ký xác minh được: không "không thấy", không trạng thái, không số tiền.
  if (!isQuerydrResponseSigned(data as Record<string, unknown>)) {
    return failed(t, 'Phản hồi của VNPay không có chữ ký hợp lệ nên không dùng để đối chiếu.');
  }
  if (code === '91') {
    const paidLike = t.status === 'PAID' || t.status === 'REFUNDED';
    return base(t, {
      result: 'NOT_FOUND_AT_VNPAY',
      vnpayStatusCode: null,
      vnpayAmount: null,
      note: paidLike
        ? `Gymini ghi giao dịch "${statusVi(t.status)}" nhưng VNPay báo không tìm thấy giao dịch này. Cần kiểm tra thủ công với VNPay.`
        : `VNPay không có giao dịch này; Gymini ghi "${statusVi(t.status)}". Thường gặp khi khách chưa vào trang thanh toán của VNPay.`,
    });
  }
  if (code !== '00') {
    return failed(t, `VNPay trả về mã lỗi ${code ?? 'không rõ'} nên chưa đối chiếu được.`);
  }
  if (asStr(data.vnp_TmnCode) !== TMN_CODE || asStr(data.vnp_TxnRef) !== txnRef) {
    return failed(t, 'VNPay trả lời cho một mã merchant hoặc mã tham chiếu khác nên không dùng để đối chiếu.');
  }
  const statusCode = asStr(data.vnp_TransactionStatus);
  if (!statusCode) return failed(t, 'Phản hồi của VNPay thiếu trạng thái giao dịch.');
  const vnd = vnpayMinorToVnd(data.vnp_Amount);
  const vnpayAmount = vnd === null ? null : `${vnd}.00`;
  const success = statusCode === '00';

  let statusMismatch: string | null = null;
  if (t.status === 'PAID' && !success) {
    statusMismatch = `Gymini ghi "${statusVi(t.status)}" nhưng VNPay báo ${vnpayStatusVi(statusCode)}.`;
  } else if (t.status === 'REFUNDED' && !REFUND_CONSISTENT_CODES.has(statusCode)) {
    statusMismatch = `Gymini ghi "${statusVi(t.status)}" nhưng VNPay báo ${vnpayStatusVi(statusCode)}, không thấy khoản tiền đã thu.`;
  } else if (success && t.status !== 'PAID' && t.status !== 'REFUNDED') {
    statusMismatch = `VNPay báo ${vnpayStatusVi(statusCode)} nhưng Gymini đang ghi "${statusVi(t.status)}".`;
  }
  if (statusMismatch) return base(t, { result: 'STATUS_MISMATCH', vnpayStatusCode: statusCode, vnpayAmount, note: statusMismatch });

  if (success && vnd === null) {
    // VNPay nói "đã trả" nhưng không đọc chắc được số tiền: không thể nói số tiền khớp, và cũng không được gọi là lệch.
    return failed(t, 'VNPay báo thành công nhưng không đọc được số tiền trong phản hồi nên chưa đối chiếu được.');
  }
  if (vnd !== null && !new Prisma.Decimal(t.amount).equals(new Prisma.Decimal(vnd))) {
    return base(t, {
      result: 'AMOUNT_MISMATCH',
      vnpayStatusCode: statusCode,
      vnpayAmount,
      note: `Số tiền VNPay ghi nhận (${vnd} đ) khác số tiền giao dịch của Gymini (${money2(t.amount)}).`,
    });
  }
  return base(t, {
    result: 'MATCHED',
    vnpayStatusCode: statusCode,
    vnpayAmount,
    note: `Khớp: Gymini "${statusVi(t.status)}", VNPay ${vnpayStatusVi(statusCode)}.`,
  });
}

function emptyReport(from: Date, to: Date, now: Date, configured: boolean): VnpayL3Report {
  return {
    scope: 'L3',
    provider: 'VNPAY',
    from: from.toISOString(),
    to: to.toISOString(),
    generatedAt: now.toISOString(),
    counts: { checked: 0, matched: 0, notFoundAtVnpay: 0, statusMismatch: 0, amountMismatch: 0, queryFailed: 0 },
    items: [],
    truncated: false,
    configured,
  };
}

const COUNT_KEY: Record<VnpayL3Result, keyof VnpayL3Report['counts']> = {
  MATCHED: 'matched',
  NOT_FOUND_AT_VNPAY: 'notFoundAtVnpay',
  STATUS_MISMATCH: 'statusMismatch',
  AMOUNT_MISMATCH: 'amountMismatch',
  QUERY_FAILED: 'queryFailed',
};

export const vnpayQueryReconcileService = {
  async run(q: VnpayL3Query, now: Date = new Date(), deps: L3Deps = {}): Promise<VnpayL3Report> {
    const { from, to } = resolveL3Window(q, now);
    const configured = deps.configured ?? VNPayProvider.configStatus().configured;
    const report = emptyReport(from, to, now, configured);
    if (!configured) return report; // no credentials: no database read, no call to VNPay

    const db = deps.db ?? (prisma as unknown as L3Db);
    const client = deps.client ?? httpQuerydrClient;
    const sleep = deps.sleep ?? sleepReal;
    const delayMs = deps.delayMs ?? CALL_DELAY_MS;
    const timeoutMs = deps.timeoutMs ?? CALL_TIMEOUT_MS;
    const budgetMs = deps.budgetMs ?? TOTAL_BUDGET_MS;
    const clock = deps.nowMs ?? Date.now;

    const rows = await db.paymentTransaction.findMany({
      where: { provider: 'VNPAY', status: { in: [...L3_STATUSES] }, createdAt: { gte: from, lt: to } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: L3_ITEM_CAP + 1,
      select: { id: true, providerTransactionId: true, status: true, amount: true, createdAt: true, metadata: true },
    });
    report.truncated = rows.length > L3_ITEM_CAP;
    const txns = rows.slice(0, L3_ITEM_CAP);

    const startedAt = clock();
    let consecutiveFailures = 0;
    let stopped: string | null = null;
    for (let i = 0; i < txns.length; i++) {
      const t = txns[i];
      let item: VnpayL3Item;
      if (stopped === null && clock() - startedAt > budgetMs) stopped = 'Đã hết thời gian cho lần chạy này, chưa hỏi VNPay giao dịch này.';
      if (stopped !== null) {
        item = failed(t, stopped);
      } else {
        if (i > 0) await sleep(delayMs);
        // Cùng luật mã tham chiếu / ngày như provider: vnp_TxnRef và vnp_CreateDate đã gửi lúc thanh toán, createdAt chỉ là phương án dự phòng.
        const meta = (t.metadata ?? {}) as Record<string, unknown>;
        const txnRef = String(meta.vnp_TxnRef ?? t.providerTransactionId ?? t.id);
        const transactionDate = String(meta.vnp_CreateDate ?? formatVnpDate(t.createdAt));
        try {
          item = classifyQuerydrAnswer(t, txnRef, await client.query({ txnRef, transactionDate }, timeoutMs));
        } catch {
          item = failed(t, 'Không hỏi được VNPay (lỗi mạng, quá thời gian chờ hoặc VNPay từ chối).');
        }
        consecutiveFailures = item.result === 'QUERY_FAILED' ? consecutiveFailures + 1 : 0;
        if (consecutiveFailures >= CONSECUTIVE_FAILURE_LIMIT && stopped === null) {
          stopped = `Đã dừng hỏi VNPay sau ${CONSECUTIVE_FAILURE_LIMIT} lần lỗi liên tiếp để tránh quá tải (có thể bị giới hạn tốc độ).`;
        }
      }
      report.items.push(item);
      report.counts.checked += 1;
      report.counts[COUNT_KEY[item.result]] += 1;
    }
    return report;
  },
};
