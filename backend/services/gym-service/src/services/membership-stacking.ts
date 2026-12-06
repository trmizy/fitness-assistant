/**
 * Xếp chồng membership ("Gia hạn", quy tắc chủ dự án 19/11/2026) — nơi DUY NHẤT quyết định kỳ của một membership đã
 * mua.
 *
 *   start = thời điểm kết thúc của membership đã trả muộn nhất của client trong cùng brand, nếu nó còn ở tương lai; nếu không thì bây giờ.
 *   end   = start + thời hạn của gói (chụp trên membership, tính theo ngày 24 giờ nguyên — Việt Nam không có giờ mùa hè).
 *
 * Nên bản gia hạn mua khi một membership còn chạy bắt đầu đúng lúc cái cũ kết thúc: không chồng, không mất ngày. Dùng
 * bởi `membershipRepository.activateIfPending` (quyết định thật, có khóa, tại lúc khoản thanh toán tới) và bởi
 * `membershipService.purchase` (bản dự kiến trả cho người mua trước khi thanh toán — bản thật chỉ có thể giống hệt hoặc
 * muộn hơn nếu membership cũ đổi trong lúc đó).
 *
 * TIỀN: không gì ở đây chuyển tiền. Giá của một membership xếp chồng nằm trong escrow / bucket PENDING của gym và nền
 * tảng từ khoản thanh toán, y như lần mua đầu, và chỉ được sweep chi trả giải phóng sau endDate CỦA CHÍNH dòng này
 * (status EXPIRED) — nên membership xếp chồng được trả khi hết kỳ CỦA NÓ, không bao giờ khi cái nó xếp sau kết thúc và
 * không bao giờ lúc mua.
 */
export const MEMBERSHIP_DAY_MS = 24 * 60 * 60 * 1000;

export function stackedPeriod(now: Date, latestEnd: Date | null | undefined, durationDays: number): { startDate: Date; endDate: Date; isRenewal: boolean } {
  const isRenewal = !!latestEnd && latestEnd.getTime() > now.getTime();
  const startDate = isRenewal ? new Date(latestEnd!.getTime()) : new Date(now.getTime());
  return { startDate, endDate: new Date(startDate.getTime() + durationDays * MEMBERSHIP_DAY_MS), isRenewal };
}
