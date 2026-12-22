import React, {
  createContext,
  useContext,
  useState,
  useCallback,
  useEffect,
  useRef,
} from "react";
import { ActivityIndicator, Alert, AppState, View } from "react-native";
import { usePathname } from "expo-router";
import * as Notifications from "expo-notifications";
import { useQueryClient } from "@tanstack/react-query";

import { Preferences } from "../services/storage";
import { clearReturnPath, clearSignedOutOnPurpose, markSignedOutOnPurpose } from "../config/returnPath";
import { clearPendingCheckout } from "../features/payments/pendingCheckout";
import { clearCoachStore } from "../features/coach/coachStore";
import { User } from "../types";
import { authService } from "../services/api";
import { bootstrapSession, ensureFreshAccessToken } from "../services/session";
import { sessionGuard } from "../services/sessionGuard";
import { onSessionExpired, takeSessionNotice } from "../services/sessionEvents";
import { unregisterPushToken } from "../features/push/pushDevice";
import { darkColors } from "../theme/colors";
import { normalizeEmail } from "../lib/email";

/** Báo cho người dùng lý do bị đăng xuất (vd máy khác vừa đăng nhập), đúng một lần. Không làm gì nếu không có thông báo chờ. */
function announceSessionNotice(): void {
  const notice = takeSessionNotice();
  if (notice) Alert.alert("Đã đăng xuất", notice);
}

// Money-flow plan 5.1: đã bỏ "gym_staff", xem phần gán `role` bên dưới.
export type UserRole = "client" | "pt" | "gym_owner" | "admin";
export type WorkspaceView = "client" | "pt";

interface AppContextType {
  user: User | null;
  role: UserRole;
  isPT: boolean;
  isAdmin: boolean;
  activeView: WorkspaceView;
  setActiveView: (view: WorkspaceView) => void;
  isAuthenticated: boolean;
  // Chỉ resolve `false` khi sai email/mật khẩu thật (401). Mọi lỗi khác (rate limit, mạng, lỗi server)
  // đều reject, để nơi gọi hiện đúng chuyện đã xảy ra thay vì báo chung chung "sai mật khẩu".
  login: (email: string, password: string) => Promise<boolean>;
  logout: () => void;
  setUser: (user: User | null) => void;
  updateUser: (updates: Partial<User>) => void;
}

const AppContext = createContext<AppContextType | undefined>(undefined);

export function AppProvider({ children }: { children: React.ReactNode }) {
  const queryClient = useQueryClient();
  const pathname = usePathname();
  const [isInitializing, setIsInitializing] = useState(true);
  const [isAuthenticated, setIsAuth] = useState(false);
  const [activeView, setActiveView] = useState<WorkspaceView>("client");
  const [user, setUser] = useState<User | null>(null);

  // `sidebarOpen` của web cố ý không port: nó điều khiển sidebar desktop, thiết kế mobile không có
  // (dùng tab bar và sheet).

  // Khôi phục phiên TRƯỚC khi render bất cứ thứ gì. Phần bên dưới không bao giờ thấy trạng thái auth
  // nửa vời, vốn là nguyên nhân làm màn đăng nhập chớp ở mỗi lần cold start trên web
  // (xem services/session.ts).
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const result = await bootstrapSession();
      if (cancelled) return;
      if (result.status === "superseded") { setIsInitializing(false); return; }
      if (result.status === "authenticated") {
        setUser(result.user);
        setIsAuth(true);
      } else {
        setUser(null);
        setIsAuth(false);
        announceSessionNotice();
      }
      setIsInitializing(false);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // services/api.ts nằm ngoài cây React nên khi quyết định phiên đã hết, nó phát sự kiện chứ không điều hướng.
  // Ở đây xoá trạng thái đăng nhập và toàn bộ cache React Query (để dữ liệu của người dùng cũ không còn hiện).
  // Việc đưa người dùng về màn đăng nhập do các guard theo vai trò (RequireRole) làm khi thấy
  // `isAuthenticated` thành false.
  useEffect(() => {
    return onSessionExpired(() => {
      setIsAuth(false);
      setUser(null);
      setActiveView("client");
      queryClient.clear();
      announceSessionNotice();
    });
  }, [queryClient]);

  // App resume sau nhiều giờ ở nền không nên đợi request đầu tiên thất bại mới biết access token đã chết.
  // Refresh ngay khi quay lại foreground, dùng AppState của RN.
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active" || !isAuthenticated) return;
      void (async () => {
        const generation = sessionGuard.current();
        const stillValid = await ensureFreshAccessToken();
        if (generation !== sessionGuard.current()) return;
        // Chỉ false khi server chủ động từ chối refresh token; server không với tới thì trả true,
        // nên mạng yếu không bao giờ đăng xuất ai.
        if (!stillValid) {
          setIsAuth(false);
          setUser(null);
          queryClient.clear();
          announceSessionNotice();
        }
      })();
    });
    return () => subscription.remove();
  }, [isAuthenticated, queryClient]);

  // Vai trò suy ra từ `user.role` (và `isPT`). Money-flow plan 5.1: đã bỏ GYM_STAFF, chủ gym tự vận hành mọi thứ.
  // Đây chỉ để chọn giao diện; quyền thật do backend kiểm tra.
  const role: UserRole =
    user?.role === "ADMIN"
      ? "admin"
      : user?.role === "GYM_OWNER"
        ? "gym_owner"
        : user?.isPT || user?.role === "PT"
          ? "pt"
          : "client";
  const isPT = role === "pt";
  const isAdmin = role === "admin";

  // Chỉ đặt view mặc định theo vai trò ở lần nạp đầu, không đặt lại mỗi khi user đổi: trên web, chạy lại
  // đoạn này làm PT bị đưa về view "pt" ngay cả khi đang xem workspace client. Sau lần đầu, route layout
  // mới là nơi quyết định activeView.
  const viewInitializedRef = useRef(false);
  useEffect(() => {
    if (user && !viewInitializedRef.current) {
      viewInitializedRef.current = true;
      if (user.isPT || user.role === "PT") {
        setActiveView(pathname.startsWith("/client") ? "client" : "pt");
      } else {
        setActiveView("client");
      }
    }
  }, [user, pathname]);

  const login = async (email: string, password: string) => {
    try {
      // C1-01: dù màn nào gọi (login, auto-login của luồng mời/xác minh đối tác), email gửi đi
      // luôn đã được trim và chuyển chữ thường.
      const res = await authService.login(normalizeEmail(email), password);
      if (res.success && res.user) {
        if (res.sessionGeneration !== undefined) sessionGuard.assertCurrent(res.sessionGeneration);
        // Xoá cache của tài khoản trước để dữ liệu người dùng cũ không lộ sang tài khoản vừa đăng nhập.
        queryClient.clear();
        clearSignedOutOnPurpose();
        setUser(res.user);
        setIsAuth(true);
        return true;
      }
      return false;
    } catch (err: any) {
      console.error("Login failed:", err);
      // Chỉ 401 thật (sai email/mật khẩu) mới thành `false`. Lỗi khác (429 rate limit, mất mạng, 5xx) được ném
      // lại để nơi gọi nói đúng chuyện đã xảy ra thay vì đổ oan cho thông tin đăng nhập; lỗi này từng gặp ở
      // QA mobile của web, khi PT bị rate limit lại thấy cùng thông báo "sai mật khẩu" như sai thật.
      if (err?.response?.status === 401) return false;
      throw err;
    }
  };

  const logout = async () => {
    // Phase 14.2: gỡ máy này khỏi tài khoản (huỷ đăng ký push token) khi phiên còn đủ quyền gọi,
    // và xoá thông báo trên thanh trạng thái để tài khoản kế tiếp không thấy thông báo của người trước.
    await unregisterPushToken();
    void Notifications.dismissAllNotificationsAsync().catch(() => undefined);
    // Web xoá cả store các tác vụ AI đang chờ ở bước này: ở đây là các cuộc chat AI Coach đang giữ trong bộ nhớ,
    // nếu không đăng nhập lại cùng tài khoản sẽ thấy lại cuộc chat cũ (kể cả sau "Xoá dữ liệu hồ sơ").
    clearCoachStore();
    queryClient.clear();
    // Link cold start đã nhớ thuộc về người đã mở nó, không bao giờ thuộc tài khoản kế tiếp.
    clearReturnPath();
    // AWS-MOB-ISO-01: đăng xuất không được mang màn hình đang rời đi sang lần đăng nhập kế tiếp, và một
    // checkout cổng thanh toán đang chờ được tiếp tục chỉ thuộc về tài khoản này.
    markSignedOutOnPurpose();
    await clearPendingCheckout().catch(() => undefined);
    // Thu hồi refresh token ở server, xoá storage cục bộ, rồi phát sự kiện "session expired".
    await authService.logout();
    setIsAuth(false);
    setUser(null);
    setActiveView("client");
  };

  // User được đưa vào từ bên ngoài file này (bước OTP của đăng ký, vừa lưu token của tài khoản đó) LÀ một
  // phiên đã đăng nhập. Trước đây xuất thẳng setter trạng thái khiến `isAuthenticated` vẫn false, nên guard
  // đá tài khoản vừa xác minh từ onboarding về màn đăng nhập (máy thật, 6/10). Xoá cache giống như login().
  const adoptUser = useCallback(
    (next: User | null) => {
      if (next) {
        queryClient.clear();
        clearSignedOutOnPurpose();
      }
      setUser(next);
      setIsAuth(!!next);
    },
    [queryClient],
  );

  const updateUser = useCallback(
    async (updates: Partial<User>) => {
      if (!user) return;
      const next = { ...user, ...updates };
      setUser(next);
      await Preferences.set({ key: "user", value: JSON.stringify(next) });
    },
    [user],
  );

  if (isInitializing) {
    return (
      <View
        style={{
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: darkColors.background,
        }}
      >
        <ActivityIndicator size="large" color={darkColors.primary} />
      </View>
    );
  }

  return (
    <AppContext.Provider
      value={{
        user,
        role,
        isPT,
        isAdmin,
        activeView,
        setActiveView,
        isAuthenticated,
        login,
        logout,
        setUser: adoptUser,
        updateUser,
      }}
    >
      {children}
    </AppContext.Provider>
  );
}

export function useApp() {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error("useApp must be used inside AppProvider");
  return ctx;
}
