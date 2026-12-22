import React, {
  createContext,
  useContext,
  useState,
  useCallback,
  useEffect,
  useRef,
} from "react";
import { useNavigate } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { User } from "../types";
import { authService } from "../services/api";
import { bootstrapSession, ensureFreshAccessToken } from "../services/session";
import { sessionGuard } from "../services/sessionGuard";
import { webStorage } from "../services/webStorage";
import { onSessionExpired, takeSessionNotice } from "../services/sessionEvents";
import { clearPendingAiState } from "../stores/pendingAiTasks";

/** Báo cho người dùng biết vì sao bị đăng xuất (vd. máy khác vừa đăng nhập), đúng một lần. Không làm gì nếu không có thông báo chờ. */
function announceSessionNotice(): void {
  const notice = takeSessionNotice();
  if (notice) toast.error(notice, { duration: 12000 });
}

// Money-flow plan 5.1: đã bỏ "gym_staff" — xem phép gán `role` bên dưới.
// Đây là role suy ra ở frontend chỉ để chọn giao diện/điều hướng; quyền thật do backend kiểm tra ở từng API.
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
  // Chỉ resolve `false` khi sai email/mật khẩu thật (401). Mọi lỗi khác — rate limit, mạng,
  // lỗi server — sẽ reject, để nơi gọi hiển thị đúng chuyện đã xảy ra thay vì cứ báo "sai mật khẩu".
  login: (email: string, password: string) => Promise<boolean>;
  logout: () => void;
  setUser: (user: User | null) => void;
  // Đăng ký xong (register/verify đã lưu token): đưa người dùng vào trạng thái đã đăng nhập giống `login`. Trước đây trang đăng ký chỉ
  // gọi setUser nên isAuthenticated vẫn false và route guard đá về /login ngay sau khi vào onboarding.
  startSession: (user: User) => void;
  sidebarOpen: boolean;
  setSidebarOpen: (open: boolean) => void;
  updateUser: (updates: Partial<User>) => void;
  // Panel AI Coach nổi (xem AICoachFloatingButton/Panel) — để ở cấp global để trang nào
  // (vd. nút "hỏi AI coach" của NutritionPage) cũng mở được mà không phải rời trang hiện tại.
  isAiCoachOpen: boolean;
  openAiCoach: () => void;
  closeAiCoach: () => void;
}

const AppContext = createContext<AppContextType | undefined>(undefined);

export function AppProvider({ children }: { children: React.ReactNode }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [isInitializing, setIsInitializing] = useState(true);
  const [isAuthenticated, setIsAuth] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [isAiCoachOpen, setIsAiCoachOpen] = useState(false);
  const openAiCoach = useCallback(() => setIsAiCoachOpen(true), []);
  const closeAiCoach = useCallback(() => setIsAiCoachOpen(false), []);
  const [activeView, setActiveView] = useState<WorkspaceView>("client");
  const [user, setUser] = useState<User | null>(null);

  // Panel AI Coach nổi là overlay toàn cục do provider NÀY sở hữu, và provider tồn tại qua mọi lần đăng nhập/đăng xuất/đổi
  // tài khoản (được mount phía trên router). Vì vậy cờ "đang mở" từng sống sót qua việc đổi danh tính: panel vẫn mở
  // cho tài khoản kế tiếp, hiện danh sách phiên chat đè lên dashboard. Đóng nó mỗi khi danh tính đã xác thực thay đổi
  // (đăng nhập, đăng xuất, hết phiên, đổi tài khoản, đăng ký). Điều chỉnh ngay trong lúc render (không dùng effect) để
  // tài khoản mới không bao giờ thấy dù chỉ một frame panel đang mở của tài khoản trước.
  const aiCoachOwnerId = user?.id ?? null;
  const [panelOwnerId, setPanelOwnerId] = useState<string | null>(aiCoachOwnerId);
  if (panelOwnerId !== aiCoachOwnerId) {
    setPanelOwnerId(aiCoachOwnerId);
    setIsAiCoachOpen(false);
  }

  // Khôi phục phiên TRƯỚC khi router render bất cứ thứ gì (isInitializing hiện spinner đến lúc xong).
  // Nhờ vậy phần bên dưới không bao giờ thấy trạng thái auth nửa vời — thứ từng làm nháy màn
  // login ở mỗi lần khởi động nguội (xem lý do đầy đủ ở services/session.ts).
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

  // services/api.ts nằm ngoài cây React, nên khi nó quyết định phiên đã hết thì phát sự kiện
  // thay vì gán window.location (sẽ tải lại cả app). Ở đây, trong cây React, sự kiện đó trở
  // thành một lần điều hướng router bình thường. Cũng được phát khi chủ động đăng xuất.
  useEffect(() => {
    return onSessionExpired(() => {
      setIsAuth(false);
      setUser(null);
      setActiveView("client");
      announceSessionNotice();
      // gymini-account-session-isolation — huỷ các fetch đang bay của người dùng cũ trước khi
      // xoá cache: request của phiên sắp rời đi mà chưa xong thì không được phép resolve vào
      // bất kỳ query nào đang tồn tại cho dữ liệu của phiên kế tiếp. queryClient.clear() xoá
      // toàn bộ cache React Query của người dùng trước.
      void queryClient.cancelQueries();
      queryClient.clear();
      // Ở đây không dùng được useLocation() (callback này chạy ngoài lúc render route) nên đọc
      // URL hiện tại trực tiếp — cùng cách "đăng nhập xong quay lại trang cũ" như guard của AppShell.
      navigate("/login", {
        replace: true,
        state: { from: window.location.pathname + window.location.search },
      });
    });
  }, [navigate, queryClient]);

  // Tab quay lại foreground sau nhiều giờ không được đợi request đầu tiên thất bại mới biết
  // access token đã chết. Refresh trước, ngay lúc quay lại.
  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.hidden || !isAuthenticated) return;
      void (async () => {
        const generation = sessionGuard.current();
        const stillValid = await ensureFreshAccessToken();
        if (generation !== sessionGuard.current()) return;
        // Chỉ false khi server chủ động từ chối refresh token — server không với tới được thì
        // trả true, nên mạng xấu không bao giờ làm ai bị đăng xuất.
        if (!stillValid) {
          setIsAuth(false);
          setUser(null);
          void queryClient.cancelQueries();
          queryClient.clear();
          announceSessionNotice();
        }
      })();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [isAuthenticated, queryClient]);

  // Money-flow plan 5.1: đã bỏ GYM_STAFF — chủ gym tự vận hành mọi thứ.
  // Role dưới đây chỉ phục vụ UI (menu, route nào hiện); backend vẫn kiểm tra quyền thật ở mỗi request.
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

  // Chọn view mặc định theo role CHỈ ở lần tải đầu (không chạy lại mỗi khi user đổi).
  // Sau đó AppShell đồng bộ activeView từ URL thật nên URL là nguồn quyết định. Chạy lại
  // effect này mỗi lần user đổi từng làm view bị reset về "pt" dù PT đang xem workspace client.
  const viewInitializedRef = useRef(false);
  useEffect(() => {
    if (user && !viewInitializedRef.current) {
      viewInitializedRef.current = true;
      const path = window.location.pathname;
      // Với PT, dùng URL hiện tại để chọn view mặc định cho đúng
      if (user.isPT || user.role === "PT") {
        setActiveView(path.startsWith("/client") ? "client" : "pt");
      } else {
        setActiveView("client");
      }
    }
  }, [user]);

  const login = async (email: string, password: string) => {
    try {
      const res = await authService.login(email, password);
      if (res.success && res.user) {
        if (res.sessionGeneration !== undefined) sessionGuard.assertCurrent(res.sessionGeneration);
        // gymini-account-session-isolation — cùng lý do với listener hết phiên ở trên: huỷ trước
        // rồi mới xoá, để request còn bay của người đăng nhập trước đó không thể đổ kết quả
        // vào màn hình của tài khoản mới. clear() xoá cache của tài khoản cũ khi đổi tài khoản.
        void queryClient.cancelQueries();
        queryClient.clear();
        setUser(res.user);
        setIsAuth(true);
        return true;
      }
      return false;
    } catch (err: any) {
      console.error("Login failed:", err);
      // Chỉ 401 thật (sai email/mật khẩu) mới thu về `false` — LoginPage hiện thông báo
      // "Email hoặc mật khẩu không đúng" cho trường hợp đó. Mọi lỗi khác (429 rate-limit, lỗi
      // mạng, 5xx) được ném lại để LoginPage báo đúng chuyện đã xảy ra thay vì đổ oan cho
      // thông tin đăng nhập (phát hiện lúc QA mobile: PT bị rate-limit lại thấy đúng thông báo
      // "sai mật khẩu" như khi sai thật).
      if (err?.response?.status === 401) return false;
      throw err;
    }
  };

  const startSession = useCallback((nextUser: User) => {
    void queryClient.cancelQueries();
    queryClient.clear();
    setUser(nextUser);
    setIsAuth(true);
  }, [queryClient]);

  const logout = async () => {
    if (user?.id) {
      clearPendingAiState(user.id);
    }
    void queryClient.cancelQueries();
    queryClient.clear();
    // Thu hồi refresh token phía server, xoá token đã lưu, rồi phát sự kiện "hết phiên" —
    // listener ở trên biến nó thành điều hướng router. Cache React Query và state AI đang chờ
    // của người dùng này đã được xoá ngay phía trên, trước khi gọi server.
    await authService.logout();
    setIsAuth(false);
    setUser(null);
    setActiveView("client");
  };

  const updateUser = useCallback(async (updates: Partial<User>) => {
    if (!user) return;
    const next = { ...user, ...updates };
    setUser(next);
    await webStorage.set({ key: "user", value: JSON.stringify(next) });
  }, [user]);

  if (isInitializing) {
    return (
      <div className="flex h-screen w-full items-center justify-center bg-black">
        <div className="w-8 h-8 border-4 border-green-500 border-t-transparent rounded-full animate-spin"></div>
      </div>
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
        setUser,
        startSession,
        sidebarOpen,
        setSidebarOpen,
        updateUser,
        isAiCoachOpen,
        openAiCoach,
        closeAiCoach,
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
