import AsyncStorage from "@react-native-async-storage/async-storage";

/**
 * Lớp bọc AsyncStorage thay cho `@capacitor/preferences`, cố ý giữ NGUYÊN hình dạng gọi
 * (`get({key}) -> {value}`, `set({key, value})`, `remove({key})`) thay vì một API gọn hơn.
 *
 * Lý do giữ hình dạng này: `services/api.ts` và `services/session.ts` được port gần như từng dòng từ
 * app web và cần so sánh (diff) được với web. Khớp cách gọi của Preferences thì hai file đó chỉ khác web
 * ở dòng import, nên sửa lỗi bên nào cũng chuyển sang bên kia bằng mắt được.
 *
 * Bên dưới là AsyncStorage: bền, riêng từng app, KHÔNG mã hoá. Phù hợp cho dữ liệu lưu ở đây (access
 * token, user đã cache, địa chỉ server tự đặt) nhưng không dành cho refresh token, xem services/secureStorage.ts.
 */

type KeyOptions = { key: string };
type SetOptions = { key: string; value: string };

export const Preferences = {
  async get({ key }: KeyOptions): Promise<{ value: string | null }> {
    try {
      return { value: await AsyncStorage.getItem(key) };
    } catch {
      // Lỗi đọc storage không được làm người dùng không dùng được app; mọi nơi gọi
      // đều coi null là "chưa lưu".
      return { value: null };
    }
  },

  async set({ key, value }: SetOptions): Promise<void> {
    try {
      await AsyncStorage.setItem(key, value);
    } catch (err) {
      console.error("[storage] write failed", key, err);
    }
  },

  async remove({ key }: KeyOptions): Promise<void> {
    try {
      await AsyncStorage.removeItem(key);
    } catch (err) {
      console.error("[storage] remove failed", key, err);
    }
  },
};
