/**
 * Tham chiếu media từ API -> thứ mà component ảnh tải được. Bản triển khai dùng storage trả URL tuyệt đối (đã ký);
 * bản dùng đĩa trả một đường dẫn trên gateway ("/uploads/profile-photos/…"). Web tự ghép đường dẫn đó với origin của
 * nó; image view native không có origin, nên đường dẫn không tải được gì và avatar vừa tải lên hiện thành vòng tròn
 * trống (máy thật, 7/10). `base` là địa chỉ gateway đang dùng.
 */
export function resolveMediaUri(uri: string | null | undefined, base: string): string | null {
  const value = uri?.trim();
  if (!value) return null;
  if (/^(https?|file|content|data|blob):/i.test(value)) return value;
  return `${base.replace(/\/+$/, "")}/${value.replace(/^\/+/, "")}`;
}
