import { logger } from '@gym-coach/shared';
import { Prisma } from '../generated/prisma';
import { prisma } from '../repositories/prisma';

/**
 * Số tiền cổng báo đã thu phải bằng đúng giá của giao dịch mà nó nói là thanh toán cho.
 *
 * Lý do có file này: callback "đã trả" có chữ ký chỉ chứng minh cổng nói GÌ ĐÓ về mã tham chiếu này,
 * không chứng minh người trả đã đưa đủ giá đơn. Trước đây settle phân bổ `txn.amount` (số tiền mình yêu cầu)
 * mà không nhìn số tiền cổng báo, nên một IPN có chữ ký báo 1.000 VNĐ cho hợp đồng 5.000.000 VNĐ vẫn cộng đủ
 * 5.000.000 vào escrow và kích hoạt hợp đồng. Trả thiếu thành tiền miễn phí cho client, trả thừa thành
 * khoản sổ cái chưa từng nhận.
 *
 * Chỉ khớp CHÍNH XÁC mới settle. Mọi trường hợp khác được ghi lại bền vững trên giao dịch rồi để người xử lý,
 * vì không có chiều nào tự giải quyết được: trả thiếu là tiền mình đang giữ mà không thuộc đơn nào,
 * trả thừa cần hoàn một phần ở cổng.
 *
 * Chỉ dùng số nguyên: giá kỳ vọng đổi sang BigInt VNĐ nguyên (và bị từ chối nếu không nguyên), số cổng báo
 * đã đến ở dạng chuỗi chữ số.
 */
export type GatewayDiscrepancyKind =
  | 'AMOUNT_MISMATCH'
  | 'AMOUNT_MISSING'
  | 'PRICE_NOT_WHOLE_VND'
  // Callback "đã trả" có chữ ký cho một khoản mua mà môi trường này không ghi sổ (luồng đã ngừng). Tiền đã bị
  // thu ở cổng nhưng không có bút toán nào, nên admin phải hoàn lại ở cổng.
  | 'PURPOSE_NOT_SETTLEABLE';

export type GatewayAmountVerdict =
  | { ok: true }
  | { ok: false; kind: GatewayDiscrepancyKind; expectedAmountVnd: string; reportedAmountVnd: string | null };

export { parseGatewayAmountVnd } from '../providers/amount-util';

export function compareGatewayAmount(
  price: Prisma.Decimal | string | number,
  reportedAmountVnd: string | null | undefined,
): GatewayAmountVerdict {
  const dec = new Prisma.Decimal(price);
  if (!dec.isInteger()) {
    // Checkout của mình chỉ gửi cổng số nguyên VNĐ; giá có phần lẻ thì không thể đã được trả chính xác.
    return { ok: false, kind: 'PRICE_NOT_WHOLE_VND', expectedAmountVnd: dec.toFixed(2), reportedAmountVnd: reportedAmountVnd ?? null };
  }
  const expected = BigInt(dec.toFixed(0));
  if (reportedAmountVnd === null || reportedAmountVnd === undefined || !/^\d{1,18}$/.test(reportedAmountVnd)) {
    return { ok: false, kind: 'AMOUNT_MISSING', expectedAmountVnd: expected.toString(), reportedAmountVnd: null };
  }
  if (BigInt(reportedAmountVnd) !== expected) {
    return { ok: false, kind: 'AMOUNT_MISMATCH', expectedAmountVnd: expected.toString(), reportedAmountVnd: BigInt(reportedAmountVnd).toString() };
  }
  return { ok: true };
}

/**
 * Ghi bền vững vào `metadata.gatewayDiscrepancy` việc callback của cổng lệch với giá giao dịch, và đóng
 * checkout (PENDING/PROCESSING -> FAILED) để không còn gì tiếp tục poll hay settle nó. Một câu UPDATE nguyên tử:
 *
 *  - lần phát hiện đầu quyết định các field mô tả; các lần gửi lại cùng callback (VNPay gửi lại IPN nếu không
 *    nhận 00/02, ZaloPay gửi lại nếu không được trả lời 1) chỉ tăng `occurrences` / `lastSeenAt`,
 *    nên mỗi giao dịch chỉ có MỘT bản ghi chênh lệch;
 *  - cảnh báo cho admin (log mức error, kênh cảnh báo duy nhất của service này) chỉ bắn ở lần phát hiện ĐẦU
 *    (`firstDetection` trong kết quả). Lần lặp log mức warn để cổng gửi dồn cùng callback không làm ngập kênh;
 *  - status chỉ bị đổi khi đang ở trạng thái mở, nên giao dịch đã PAID (ví dụ callback sai số tiền đến sau
 *    callback đúng đã settle) giữ nguyên PAID và sổ cái; chênh lệch ghi cạnh đó và không có tiền nào di chuyển;
 *  - metadata gộp bằng jsonb `||` nên snapshot `rates` / `parties` đã đóng băng được giữ nguyên.
 *
 * Dùng cột sẵn có (không đổi schema). Admin xem qua GET /admin/payments/gateway-discrepancies (các dòng này
 * cũng hiện, kèm metadata, trong GET /admin/payments). `provider` trong bản ghi lấy từ cột provider của giao dịch.
 */
export async function recordGatewayDiscrepancy(input: {
  transactionId: string;
  verdict: Extract<GatewayAmountVerdict, { ok: false }>;
  source: string;
  gatewayTransactionNo?: string | null;
  /** Con số đúng như cổng gửi (VNPay: vnp_Amount đã x100; các cổng khác: số tiền thường). */
  reportedMinorUnits?: string | null;
}): Promise<{ firstDetection: boolean; occurrences: number }> {
  const { transactionId, verdict, source } = input;
  const now = new Date().toISOString();
  const detail = JSON.stringify({
    kind: verdict.kind,
    source,
    expectedAmountVnd: verdict.expectedAmountVnd,
    reportedAmountVnd: verdict.reportedAmountVnd,
    reportedMinorUnits: input.reportedMinorUnits ?? null,
    gatewayTransactionNo: input.gatewayTransactionNo ?? null,
    firstDetectedAt: now,
    resolved: false,
  });

  const rows = await prisma.$queryRaw<Array<{ occurrences: number | null; provider: string }>>(Prisma.sql`
    UPDATE payment_transactions SET
      metadata = COALESCE(NULLIF(metadata, 'null'::jsonb), '{}'::jsonb) || jsonb_build_object(
        'gatewayDiscrepancy',
        (${detail}::jsonb || jsonb_build_object('provider', provider::text) || COALESCE(metadata->'gatewayDiscrepancy', '{}'::jsonb))
          || jsonb_build_object(
               'occurrences', COALESCE((metadata->'gatewayDiscrepancy'->>'occurrences')::int, 0) + 1,
               'lastSeenAt', ${now}::text
             )
      ),
      status = CASE WHEN status IN ('PENDING', 'PROCESSING') THEN 'FAILED'::"PaymentStatus" ELSE status END,
      failed_at = CASE WHEN status IN ('PENDING', 'PROCESSING') THEN NOW() ELSE failed_at END,
      updated_at = NOW()
    WHERE id = ${transactionId}
    RETURNING (metadata->'gatewayDiscrepancy'->>'occurrences')::int AS occurrences, provider::text AS provider
  `);
  const occurrences = rows[0]?.occurrences ?? 0;
  const firstDetection = occurrences === 1;

  const fields = {
    transactionId,
    provider: rows[0]?.provider ?? null,
    kind: verdict.kind,
    source,
    expectedAmountVnd: verdict.expectedAmountVnd,
    reportedAmountVnd: verdict.reportedAmountVnd,
    gatewayTransactionNo: input.gatewayTransactionNo ?? null,
    occurrences,
  };
  if (firstDetection) {
    logger.error({
      error: '[GatewayAmount] gateway callback does not match the transaction — NOT settling; needs manual handling (admin: GET /admin/payments/gateway-discrepancies)',
      ...fields,
    });
  } else {
    logger.warn({ error: '[GatewayAmount] repeat delivery of an already-recorded gateway discrepancy (no new alert)', ...fields });
  }
  return { firstDetection, occurrences };
}
