import { webStorage } from "./webStorage";

/**
 * Đọc/ghi/xoá refresh token trên web. Tên "secure" chỉ là tên lịch sử: thực chất vẫn là
 * localStorage (qua webStorage.ts), cùng nơi lưu access token và user cache, không mã hoá.
 */

const KEY = "refreshToken";

export async function readRefreshToken(): Promise<string | null> {
  const { value } = await webStorage.get({ key: KEY });
  return value && value !== "null" && value !== "undefined" ? value : null;
}

export async function writeRefreshToken(token: string): Promise<void> {
  await webStorage.set({ key: KEY, value: token });
}

export async function clearRefreshToken(): Promise<void> {
  await webStorage.remove({ key: KEY });
}
