import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Linking, Platform } from "react-native";
import * as Notifications from "expo-notifications";
import { router, usePathname, useRootNavigationState } from "expo-router";
import { useQueryClient } from "@tanstack/react-query";

import { useApp } from "../../context/AppContext";
import { notificationService } from "../../services/api";
import { notificationPushOptions } from "../notifications/notifications";
import { notificationsKey, unreadCountKey } from "../notifications/useNotifications";
import { Preferences } from "../../services/storage";
import { registerPushToken } from "./pushDevice";
import { decidePushPermission, PUSH_ASKED_KEY } from "./pushPermission";
import { isForCurrentUser, pushTapRoute, readPushData, showsWhileOpen, type PushData } from "./pushRouting";

/** Phải khớp ANDROID_CHANNEL_ID trong user-service push.service.ts. */
const CHANNEL_ID = "default";

// Được handler foreground bên dưới đọc, vì handler đó nằm ngoài React.
let signedInUserId: string | null = null;

// Khi app đang mở, push mặc định đến mà không hiện gì. Hiển thị nó, nhưng chỉ khi nó viết cho người
// đang đăng nhập lúc này (xem isForCurrentUser).
Notifications.setNotificationHandler({
  handleNotification: async (notification) => {
    const data = readPushData(notification.request.content.data);
    // Handler này cũng chạy khi app ở nền mà JS vẫn sống (đã thấy trên emulator: push cuộc gọi biến mất sau khi
    // bấm Home), nên "đang mở" phải hiểu là thực sự đang hiện trên màn hình.
    const onScreen = AppState.currentState === "active";
    const show = isForCurrentUser(data, signedInUserId) && (!onScreen || showsWhileOpen(data));
    return { shouldShowBanner: show, shouldShowList: show, shouldPlaySound: show, shouldSetBadge: false };
  },
});

/**
 * Phase 14.2: push trên điện thoại cho tài khoản đang đăng nhập. Không render gì.
 *
 * - Đã đăng nhập: tạo notification channel, xin quyền (Android 13+ hỏi; bản cũ hơn mặc định cho phép),
 *   đăng ký FCM token cho tài khoản này, đăng ký lại mỗi khi FCM đổi token.
 * - Bấm vào thông báo (app đang mở, ở nền, hoặc cold start do bấm) mở màn tương ứng khi điều hướng đã sẵn sàng và
 *   đã có người đăng nhập; lượt bấm lúc chưa đăng nhập chờ tới khi đăng nhập, và bị bỏ nếu tài khoản khác đăng
 *   nhập (push đó không phải của họ).
 * - Đăng xuất huỷ đăng ký token và xoá thông báo trên thanh trạng thái (AppContext.logout -> pushDevice).
 */
export function PushManager() {
  const { user, role } = useApp();
  const queryClient = useQueryClient();
  // Sẵn sàng = navigator đã có VÀ app đã rời "/". Khi cold start từ một lượt bấm, app/index (RootRedirect)
  // redirect về trang chủ của vai trò sau khi khôi phục phiên; điều hướng trước lúc đó thì màn của lượt bấm
  // hiện trước rồi bị redirect thay thế (đã thấy trên bản release: thông báo được đánh dấu đã đọc nhưng
  // app dừng ở dashboard).
  const rootKey = useRootNavigationState()?.key;
  const pathname = usePathname();
  const navigationReady = !!rootKey && pathname !== "/" && pathname !== "";
  const pendingTap = useRef<PushData | null>(null);

  const userId = user?.id ?? null;
  useEffect(() => {
    signedInUserId = userId;
  }, [userId]);

  // App có được cold start bởi một deep link (vd lượt quay về từ thanh toán) không? null = chưa biết.
  const [launchedByLink, setLaunchedByLink] = useState<boolean | null>(null);
  const landingPath = useRef<string | null>(null);
  useEffect(() => {
    let alive = true;
    Linking.getInitialURL()
      .then((url) => alive && setLaunchedByLink(!!url))
      .catch(() => alive && setLaunchedByLink(false));
    return () => {
      alive = false;
    };
  }, []);
  // Màn thật đầu tiên sau redirect từ splash, tức nơi deep link đã đưa người dùng tới.
  if (landingPath.current === null && navigationReady) landingPath.current = pathname;
  const onDeepLinkLanding = launchedByLink === true && pathname === landingPath.current;

  // Quyền còn phải hỏi (chưa từng hỏi, hỏi được) nhưng chưa được phép hỏi trên màn hiện tại.
  const [promptPending, setPromptPending] = useState(false);
  const prompting = useRef(false);

  // Register this phone for the signed-in account.
  useEffect(() => {
    if (!userId || Platform.OS !== "android") return;
    let cancelled = false;
    void (async () => {
      try {
        await Notifications.setNotificationChannelAsync(CHANNEL_ID, {
          name: "Thông báo",
          importance: Notifications.AndroidImportance.HIGH,
        });
        const current = await Notifications.getPermissionsAsync();
        const asked = (await Preferences.get({ key: PUSH_ASKED_KEY })).value != null;
        if (cancelled) return;
        const decision = decidePushPermission({
          granted: current.granted,
          canAskAgain: current.canAskAgain,
          askedBefore: asked,
          pathname: "",
          onDeepLinkLanding: false,
        });
        if (decision === "register") {
          const { data } = await Notifications.getDevicePushTokenAsync();
          if (!cancelled && typeof data === "string") await registerPushToken(data);
        } else if (decision === "defer") {
          // askable and never asked — the dialog waits for a normal screen (effect below)
          setPromptPending(true);
        }
      } catch (err) {
        // No Google Play services, no network, FCM hiccup — push is a nudge, never a blocker.
        console.warn("[push] registration skipped", err);
      }
    })();
    const rotation = Notifications.addPushTokenListener(({ data }) => {
      if (typeof data === "string") void registerPushToken(data).catch(() => undefined);
    });
    return () => {
      cancelled = true;
      setPromptPending(false);
      rotation.remove();
    };
  }, [userId]);

  // Ask at most once per install, and only on a normal screen: never over the payment result or on
  // the screen a deep link cold-started us on (the dialog used to stack on top of the result on every
  // cold start). The flag is saved BEFORE the dialog so a crash/kill mid-dialog cannot make it loop.
  useEffect(() => {
    if (!userId || !promptPending || launchedByLink === null || prompting.current) return;
    const decision = decidePushPermission({
      granted: false,
      canAskAgain: true,
      askedBefore: false,
      pathname,
      onDeepLinkLanding,
    });
    if (decision !== "prompt") return;
    prompting.current = true;
    setPromptPending(false);
    void (async () => {
      try {
        await Preferences.set({ key: PUSH_ASKED_KEY, value: String(Date.now()) });
        const result = await Notifications.requestPermissionsAsync();
        if (!result.granted) return;
        const { data } = await Notifications.getDevicePushTokenAsync();
        if (typeof data === "string") await registerPushToken(data);
      } catch (err) {
        console.warn("[push] permission request skipped", err);
      } finally {
        prompting.current = false;
      }
    })();
  }, [userId, promptPending, launchedByLink, pathname, onDeepLinkLanding]);

  const openPendingTap = useCallback(() => {
    const data = pendingTap.current;
    if (!data || !navigationReady || !userId) return;
    pendingTap.current = null;
    Notifications.clearLastNotificationResponse();
    const route = pushTapRoute(data, userId, role);
    if (!route) return; // written for another account
    if (data.notificationId) {
      void notificationService
        .markRead(data.notificationId)
        .then(() => {
          void queryClient.invalidateQueries({ queryKey: notificationsKey(userId) });
          void queryClient.invalidateQueries({ queryKey: unreadCountKey(userId) });
        })
        .catch(() => undefined);
    }
    router.push(route as never, notificationPushOptions(route));
  }, [navigationReady, queryClient, role, userId]);

  // Taps: the one that cold-started the app, then every later one.
  useEffect(() => {
    const take = (response: Notifications.NotificationResponse | null) => {
      if (!response) return;
      pendingTap.current = readPushData(response.notification.request.content.data);
      openPendingTap();
    };
    take(Notifications.getLastNotificationResponse());
    const sub = Notifications.addNotificationResponseReceivedListener(take);
    return () => sub.remove();
  }, [openPendingTap]);

  // A tap that arrived before navigation or sign-in was ready.
  useEffect(() => {
    openPendingTap();
  }, [openPendingTap]);

  return null;
}
