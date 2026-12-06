/**
 * Wrapper async mỏng quanh `localStorage` — nơi lưu access token, refresh token và user cache.
 * Đây là localStorage thường (không mã hoá), script cùng origin đọc được.
 *
 * Thay cho `@capacitor/preferences` (bản web của nó cũng chính là localStorage). Giữ nguyên
 * prefix key `CapacitorStorage.` có chủ đích: các trình duyệt đã đăng nhập đang lưu key theo
 * prefix này, đổi/bỏ đi là mọi người bị đăng xuất (vite.config.ts cũng đọc cùng key để kiểm
 * tra preload chunk login). Đừng "dọn" prefix này.
 *
 * Để async cho các nơi gọi (api.ts, session.ts, ...) giữ nguyên kiểu await cũ.
 */
const KEY_PREFIX = "CapacitorStorage.";

export const webStorage = {
  async get({ key }: { key: string }): Promise<{ value: string | null }> {
    return { value: localStorage.getItem(KEY_PREFIX + key) };
  },
  async set({ key, value }: { key: string; value: string }): Promise<void> {
    localStorage.setItem(KEY_PREFIX + key, value);
  },
  async remove({ key }: { key: string }): Promise<void> {
    localStorage.removeItem(KEY_PREFIX + key);
  },
};
