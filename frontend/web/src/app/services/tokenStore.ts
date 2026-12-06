/**
 * Vòng 4 / Phase D3 — bản sao trong bộ nhớ của access token đã lưu ở webStorage. Trước đây
 * request interceptor của `api.ts` phải `await` đọc storage ở MỌI request; đọc biến module
 * này là đồng bộ nên không cần await.
 *
 * Đây chỉ là CACHE, nguồn gốc vẫn là webStorage (localStorage). Mọi chỗ ghi token (login,
 * register/verify, refresh) phải ghi CẢ storage lẫn store này; mọi chỗ xoá (logout) phải
 * xoá cả hai. Nếu quên ghi storage thì reload trang sẽ mất phiên (bộ nhớ về null khi tải
 * lại, token chỉ nằm ở đây sẽ biến mất ngay khi đóng app) — đúng lỗi hồi quy mà task doc
 * của phase này cảnh báo, làm hỏng bản sửa của Vòng 3. bootstrapSession nạp store này từ
 * storage lúc khởi động, trước khi có gì khác đọc nó.
 */

let accessToken: string | null = null;

export const tokenStore = {
  get(): string | null {
    return accessToken;
  },
  set(token: string | null | undefined): void {
    accessToken = token ?? null;
  },
};
