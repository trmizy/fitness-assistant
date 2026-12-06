/**
 * So khớp tên cho route tìm hội viên nội bộ (internal-user-search.controller.ts).
 *
 * Làm trong code ứng dụng, trên tập id (có giới hạn) do nơi gọi gửi; không cần extension DB (unaccent / pg_trgm) và không cần migration.
 * Hỗ trợ: khớp CHUỖI CON không phân biệt hoa/thường trong tên hiển thị ("firstName lastName", đúng chuỗi mà gym-service hiển thị),
 * không phân biệt dấu cả hai chiều ("Nguyễn" tìm ra "nguyen" và "nguyen" tìm ra "Nguyễn"), đ/Đ gộp thành d, đầu vào NFC/NFD như nhau
 * và chuỗi khoảng trắng liên tiếp gộp thành một. KHÔNG hỗ trợ: chịu lỗi gõ sai, không phụ thuộc thứ tự từ, tìm theo email / số điện thoại.
 * Không dùng SQL LIKE nên `%` và `_` chỉ là ký tự thường.
 */
export function foldVietnamese(input: string): string {
  return input
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function displayNameOf(u: { firstName: string | null; lastName: string | null }): string {
  return [u.firstName, u.lastName].filter((x) => typeof x === 'string' && x.trim()).join(' ').trim();
}

/** True khi chuỗi truy vấn đã chuẩn hoá nằm trong tên hiển thị đã chuẩn hoá. User không có tên thì không bao giờ khớp. */
export function nameMatchesQuery(u: { firstName: string | null; lastName: string | null }, foldedQuery: string): boolean {
  const name = displayNameOf(u);
  if (!name || !foldedQuery) return false;
  return foldVietnamese(name).includes(foldedQuery);
}
