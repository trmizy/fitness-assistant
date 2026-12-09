/**
 * Liên kết sâu mở hồ sơ PT trên trang Tìm PT (`?ptId=`), ví dụ nút "Xem hồ sơ & đặt lịch" trong thẻ gợi ý của AI Coach.
 * Trang Tìm PT thường đã được mount sẵn nên chỉ đọc `ptId` lúc khởi tạo là không đủ: phải phản ứng với mỗi lần
 * `ptId` đổi, và khi đóng hồ sơ phải xoá `ptId` khỏi URL để lần bấm lại cùng PT vẫn là một thay đổi thật.
 */

/** Tham số do liên kết sâu/luồng quay lại thanh toán ghi vào URL của trang Tìm PT. */
const PT_DEEP_LINK_KEYS = ["ptId", "resume", "packageId", "gymId"] as const;

/** `ptId` hiện có trong URL, hoặc null nếu không có/rỗng. */
export function readPtDeepLinkId(params: URLSearchParams): string | null {
  const id = params.get("ptId");
  return id ? id : null;
}

/**
 * Bản sao của `params` đã bỏ các tham số liên kết sâu PT, giữ nguyên mọi tham số khác (vd. `tab`).
 * Trả về chính `params` khi không có gì để xoá, để người gọi có thể bỏ qua việc cập nhật URL.
 */
export function stripPtDeepLinkParams(params: URLSearchParams): URLSearchParams {
  if (!PT_DEEP_LINK_KEYS.some((k) => params.has(k))) return params;
  const next = new URLSearchParams(params);
  for (const k of PT_DEEP_LINK_KEYS) next.delete(k);
  return next;
}
