/**
 * Bản sao trong bộ nhớ của access token (bản lưu bền nằm ở `Preferences`, tức AsyncStorage, xem
 * storage.ts). Request interceptor của `api.ts` trước đây phải `await Preferences.get(...)` (một lượt qua
 * native bridge) cho MỌI request; đọc biến cấp module này thì đồng bộ, không cần await.
 *
 * Đây là CACHE, không phải nguồn sự thật: nguồn vẫn là Preferences. Mọi chỗ ghi (login, register/verify,
 * refresh) phải ghi CẢ storage lẫn store này; mọi chỗ xoá (logout) phải xoá cả hai. Nếu chỉ ghi vào đây
 * mà quên storage thì phiên mất khi khởi động lại app (process mới thì bộ nhớ về null). bootstrapSession
 * là nơi nạp store này từ storage lúc khởi động, trước khi có gì khác đọc nó.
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
