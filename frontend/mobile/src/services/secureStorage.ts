import * as SecureStore from "expo-secure-store";

import { Preferences } from "./storage";

/**
 * Nơi lưu refresh token, thông tin xác thực duy nhất cần bảo vệ khi lưu trên máy.
 *
 * Port từ services/secureStorage.ts của web, cùng lý do: AsyncStorage bền nhưng KHÔNG mã hoá. Trên
 * Android nó là file thường trong thư mục dữ liệu của app, đọc được trên máy root, bản debug hoặc qua
 * ADB backup. Refresh token sống lâu và dùng để cấp access token mới, nên đặt trong keystore của hệ điều
 * hành (`expo-secure-store` -> Android Keystore / iOS Keychain).
 *
 * Access token cố ý để ở storage thường: sống ngắn, vốn đã được gửi trong mọi request, và để ngoài
 * keystore tránh một lượt gọi keystore trên đường đi nóng.
 *
 * Bản web rẽ nhánh theo `Capacitor.isNativePlatform()`; nhánh đó đã bỏ vì app này chỉ chạy native. Phần
 * giữ lại là đường lùi khi lỗi: keystore không dùng được hoặc ném lỗi (chính sách thiết bị, entry hỏng) thì
 * lưu tạm vào storage thường thay vì ném lỗi, vì lỗi lưu trữ không được phép khoá người dùng ngoài app.
 * Vì vậy lúc đọc phải xét cả hai nơi, và lúc đăng xuất phải xoá cả hai.
 */

const KEY = "refreshToken";

function usable(value: string | null | undefined): string | null {
  return value && value !== "null" && value !== "undefined" ? value : null;
}

async function fromPlainStorage(): Promise<string | null> {
  const { value } = await Preferences.get({ key: KEY });
  return usable(value);
}

export async function readRefreshToken(): Promise<string | null> {
  try {
    const secure = await SecureStore.getItemAsync(KEY);
    if (usable(secure)) return secure;
  } catch {
    // Keystore unreadable — fall through to the fallback location below.
  }

  // Chỉ có giá trị khi lần ghi trước đó đã rơi vào đường lùi do keystore lỗi.
  const plain = await fromPlainStorage();
  if (!plain) return null;

  // Thử chuyển nó về lại keystore; nếu keystore vẫn hỏng thì giữ bản ở storage thường để phiên không mất.
  try {
    await SecureStore.setItemAsync(KEY, plain);
    await Preferences.remove({ key: KEY });
  } catch {
    // Keep the plain copy — the session still works.
  }
  return plain;
}

export async function writeRefreshToken(token: string): Promise<void> {
  try {
    await SecureStore.setItemAsync(KEY, token);
    // Clear any fallback copy so the token does not linger in plain storage.
    await Preferences.remove({ key: KEY });
  } catch {
    await Preferences.set({ key: KEY, value: token });
  }
}

export async function clearRefreshToken(): Promise<void> {
  // Always clear BOTH locations: a device that fell back after a keystore error can
  // legitimately hold a copy in either place. Logging out must leave nothing behind.
  try {
    await SecureStore.deleteItemAsync(KEY);
  } catch {
    // Nothing stored, or keystore unavailable — the plain removal below still runs.
  }
  await Preferences.remove({ key: KEY });
}
