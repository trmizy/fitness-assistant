import * as Notifications from "expo-notifications";
import { notificationService } from "../../services/api";
import { Preferences } from "../../services/storage";
import { staleCallNoticeIds } from "./pushRouting";

/**
 * Phase 14.2: FCM token của điện thoại này trên server (user-service `push_devices`).
 *
 * Token đã đăng ký gần nhất được nhớ lại để lúc đăng xuất gỡ nó khỏi tài khoản đã đăng ký, khi phiên còn
 * hợp lệ, vì huỷ đăng ký là một lệnh gọi có xác thực. Cả hai chiều đều best-effort: đăng ký lỗi sẽ thử lại ở
 * lần khởi động kế tiếp hoặc khi token xoay vòng, còn huỷ đăng ký lỗi sẽ được sửa ngay khi tài khoản khác đăng
 * nhập trên máy này (server chuyển dòng đó sang tài khoản mới theo token).
 */
const KEY = "push.registeredToken";

export async function registerPushToken(token: string): Promise<void> {
  await notificationService.registerDevice(token);
  await Preferences.set({ key: KEY, value: token });
}

export async function unregisterPushToken(): Promise<void> {
  const { value } = await Preferences.get({ key: KEY });
  if (!value) return;
  try {
    await notificationService.unregisterDevice(value);
  } catch {
    // offline hoặc phiên đã mất: bỏ qua là an toàn, lý do ở comment đầu file
  }
  await Preferences.remove({ key: KEY });
}

/**
 * E2 / NE-08: thông báo "đang gọi" của một cuộc gọi trên thanh trạng thái hết giá trị khi cuộc gọi đã được
 * nhận, từ chối, huỷ, kết thúc hoặc nhỡ. Best-effort: mục đó thuộc về hệ thống, và không tìm thấy không phải lỗi.
 */
export async function dismissCallPush(callSessionId: string): Promise<void> {
  await dismiss({ endedCallSessionId: callSessionId });
}

/**
 * NE-08: các cuộc gọi kết thúc lúc app đang đóng không bao giờ tới app dưới dạng sự kiện, nên thông báo của
 * chúng dồn lại. Gọi khi app lên foreground: xoá mọi thông báo cuộc gọi, trừ cuộc đang diễn ra (nếu có).
 */
export async function dismissStaleCallPushes(activeCallSessionId: string | null): Promise<void> {
  await dismiss({ activeCallSessionId });
}

async function dismiss(opts: { endedCallSessionId?: string; activeCallSessionId?: string | null }): Promise<void> {
  try {
    const shown = await Notifications.getPresentedNotificationsAsync();
    const ids = staleCallNoticeIds(
      shown.map((n) => ({ identifier: n.request.identifier, body: n.request.content.body, data: n.request.content.data })),
      opts,
    );
    await Promise.all(ids.map((id) => Notifications.dismissNotificationAsync(id)));
  } catch {
    // không có gì để dọn
  }
}
