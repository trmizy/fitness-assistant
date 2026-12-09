/**
 * Khoá tuyến đường dùng để biết "trang phía sau AI Coach đã đổi chưa". AICoachPage ghi `?sessionId=` vào URL khi mở/tạo một
 * cuộc trò chuyện; đó chỉ là trạng thái nội bộ của chính panel, không phải điều hướng của người dùng, nên không được tính.
 */
export function aiCoachRouteKey(pathname: string, search: string): string {
  const params = new URLSearchParams(search);
  params.delete("sessionId");
  const rest = params.toString();
  return rest ? `${pathname}?${rest}` : pathname;
}
