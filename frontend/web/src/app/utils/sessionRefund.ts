/**
 * DQ-2(a) - buổi NO_SHOW (lỗi của PT) nói gì về việc hoàn tiền cho client. Buổi NO_SHOW là "không diễn ra": đã đóng, vẫn
 * tính là đã dùng, PT không được trả tiền cho nó và KHÔNG BAO GIỜ hiển thị là đã diễn ra / hoàn thành. Tiền đã về hay chưa là
 * một sự thật riêng do server suy ra từ sổ cái (`refundState`, `refundedAmount`, `refundPendingAmount` trên buổi):
 *
 *   FULL     hoàn đủ toàn bộ giá trị               -> "đã hoàn tiền"
 *   PARTIAL  hoàn một phần, phần còn lại đang MỞ    -> "đã hoàn một phần, còn Xđ đang chờ xử lý"
 *   PENDING  chưa hoàn gì / chưa xác nhận           -> "chưa hoàn, đang chờ xử lý"
 *   (không)  server không xác định được              -> không khẳng định gì
 * Phần còn lại đang mở không bao giờ được ghi là đã trả. Phần còn lại mà chủ đã đóng mà không trả (`refundPendingAmount` = 0 và
 * không phải FULL) thì nói đúng điều đó thay vì "đang chờ xử lý".
 */

export type RefundState = "FULL" | "PARTIAL" | "PENDING";

export interface SessionRefundFields {
  status?: string;
  refundState?: RefundState | null;
  refundedAmount?: string | null;
  refundPendingAmount?: string | null;
}

const vnd = (v: string | null | undefined): string | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 0 }).format(Math.round(n)) : null;
};

const isClosedWithoutMore = (s: SessionRefundFields) => s.refundPendingAmount !== null && s.refundPendingAmount !== undefined && Number(s.refundPendingAmount) === 0;

/** Nhãn phía client của buổi NO_SHOW. */
export function noShowLabelForClient(s: SessionRefundFields): string {
  const base = "Không diễn ra";
  switch (s.refundState) {
    case "FULL":
      return `${base} — đã hoàn tiền`;
    case "PARTIAL": {
      if (isClosedWithoutMore(s)) return `${base} — đã hoàn một phần, phần còn lại đã được đóng`;
      const rest = vnd(s.refundPendingAmount);
      return rest ? `${base} — đã hoàn một phần, còn ${rest}đ đang chờ xử lý` : `${base} — đã hoàn một phần, phần còn lại đang chờ xử lý`;
    }
    case "PENDING":
      return isClosedWithoutMore(s) ? `${base} — không hoàn thêm (đã đóng)` : `${base} — chưa hoàn, đang chờ xử lý`;
    default:
      return base;
  }
}

/** Nhãn phía PT của cùng buổi đó: lỗi thuộc về PT, không phải học viên, và nói rõ việc hoàn tiền cho client đã ra sao. */
export function noShowLabelForPt(s: SessionRefundFields): string {
  const base = "Không diễn ra";
  switch (s.refundState) {
    case "FULL":
      return `${base} — đã hoàn tiền cho khách`;
    case "PARTIAL": {
      if (isClosedWithoutMore(s)) return `${base} — hoàn một phần cho khách, phần còn lại đã đóng`;
      const rest = vnd(s.refundPendingAmount);
      return rest ? `${base} — hoàn một phần cho khách, còn ${rest}đ đang chờ xử lý` : `${base} — hoàn một phần cho khách, phần còn lại đang chờ xử lý`;
    }
    case "PENDING":
      return isClosedWithoutMore(s) ? `${base} — không hoàn thêm cho khách (đã đóng)` : `${base} — hoàn tiền cho khách đang chờ xử lý`;
    default:
      return base;
  }
}

/** Thay nhãn của buổi NO_SHOW bằng nhãn có xét hoàn tiền; mọi buổi khác giữ nhãn của nó. */
export function withRefundLabel<T extends { label: string }>(cfg: T, s: SessionRefundFields, audience: "CLIENT" | "PT"): T {
  if (s.status !== "NO_SHOW") return cfg;
  return { ...cfg, label: audience === "PT" ? noShowLabelForPt(s) : noShowLabelForClient(s) };
}
