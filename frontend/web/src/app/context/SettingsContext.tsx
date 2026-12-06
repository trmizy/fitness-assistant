import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";

// Settings Center → Appearance (docs/features/PRODUCT_COMPLETENESS_IMPACT_ANALYSIS.md
// §7) thêm "system" làm giá trị lưu thứ ba (thật) — trước đó chỉ có lựa chọn dark/light
// tường minh. `effectiveTheme` mới là giá trị thực sự áp lên DOM; nút ThemeToggle nhanh
// ở Topbar vẫn chỉ đặt dark/light tường minh (không bao giờ đặt "system"), nên vẫn chạy
// như cũ với người chưa từng mở Settings.
export type AppTheme = "dark" | "light" | "system";
export type AppLanguage = "en" | "vi";

type SettingsContextValue = {
  theme: AppTheme;
  effectiveTheme: "dark" | "light";
  language: AppLanguage;
  setTheme: (theme: AppTheme) => void;
  setLanguage: (language: AppLanguage) => void;
  toggleTheme: () => void;
  /**
   * Một workspace (hiện chỉ có shell admin) có thể xin theme khác KHI NGƯỜI DÙNG CHƯA TỪNG
   * CHỌN theme nào. Lựa chọn tường minh (ThemeToggle / Settings) luôn thắng, và nếu không
   * đăng ký thì các role khác không đổi gì. Trả về hàm huỷ đăng ký.
   */
  registerDefaultTheme: (theme: "dark" | "light") => () => void;
};

const THEME_STORAGE_KEY = "fitness-assistant.theme";
const LANGUAGE_STORAGE_KEY = "fitness-assistant.language";

const SettingsContext = createContext<SettingsContextValue | undefined>(
  undefined,
);

function readStoredTheme(): AppTheme | null {
  try {
    const value = localStorage.getItem(THEME_STORAGE_KEY);
    return value === "light" || value === "dark" || value === "system"
      ? value
      : null;
  } catch {
    return null;
  }
}

function readStoredLanguage(): AppLanguage {
  const value = localStorage.getItem(LANGUAGE_STORAGE_KEY);
  return value === "en" || value === "vi" ? value : "vi";
}

function readSystemPrefersDark(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches
  );
}

export function SettingsProvider({ children }: { children: ReactNode }) {
  // Giá trị lưu `null` = người dùng chưa từng chọn theme (mặc định chỉ được ghi vào storage khi
  // họ chọn), nhờ đó workspace mới có thể cung cấp theme mặc định riêng.
  const [storedTheme] = useState<AppTheme | null>(() => readStoredTheme());
  const [chosenTheme, setChosenTheme] = useState<AppTheme | null>(storedTheme);
  const [scopedDefault, setScopedDefault] = useState<"dark" | "light" | null>(
    null,
  );
  const theme: AppTheme = chosenTheme ?? scopedDefault ?? "dark";
  const [systemPrefersDark, setSystemPrefersDark] = useState<boolean>(() =>
    readSystemPrefersDark(),
  );
  const [language, setLanguageState] = useState<AppLanguage>(() =>
    readStoredLanguage(),
  );

  const effectiveTheme: "dark" | "light" =
    theme === "system" ? (systemPrefersDark ? "dark" : "light") : theme;

  // Chỉ lắng nghe khi theme === "system" — lựa chọn dark/light tường minh không được tự đổi
  // sau khi đã chọn, kể cả khi cài đặt của hệ điều hành đổi sau đó.
  useEffect(() => {
    if (theme !== "system" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (e: MediaQueryListEvent) => setSystemPrefersDark(e.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, [theme]);

  // Dùng layout effect: theme mặc định của workspace đăng ký lúc mount phải tới DOM trước lần
  // paint đầu, nếu không shell admin sẽ nháy tối rồi mới đổi sang sáng.
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = effectiveTheme;
    document.documentElement.classList.toggle("dark", effectiveTheme === "dark");
    document.documentElement.style.colorScheme = effectiveTheme;
    const logoHref =
      effectiveTheme === "dark"
        ? "/brand/gymini-logo-dark-180.png" // Batch 0a: icon-sized PNG (apple-touch-icon must be PNG), not the 1.14 MB original
        : "/brand/gymini-logo-light-180.png";
    document
      .querySelectorAll<HTMLLinkElement>('link[rel="icon"], link[rel="apple-touch-icon"]')
      .forEach((link) => {
        link.href = logoHref;
      });
    // Chỉ lưu lựa chọn tường minh (xem `chosenTheme`).
    if (chosenTheme) {
      try {
        localStorage.setItem(THEME_STORAGE_KEY, chosenTheme);
      } catch {
        /* storage bị chặn — theme vẫn áp dụng cho phiên này */
      }
    }
  }, [chosenTheme, effectiveTheme]);

  useEffect(() => {
    document.documentElement.lang = language;
    localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
  }, [language]);

  const setTheme = useCallback((nextTheme: AppTheme) => {
    setChosenTheme(nextTheme);
  }, []);

  const registerDefaultTheme = useCallback((next: "dark" | "light") => {
    setScopedDefault(next);
    return () => setScopedDefault((current) => (current === next ? null : current));
  }, []);

  const setLanguage = useCallback((nextLanguage: AppLanguage) => {
    setLanguageState(nextLanguage);
  }, []);

  // Nút đổi nhanh ở Topbar — luôn chọn dark/light tường minh dựa trên giao diện đang hiển thị,
  // kể cả khi giá trị lưu là "system"; nó không bao giờ tự đặt "system" (chỉ Settings làm được).
  const toggleTheme = useCallback(() => {
    setChosenTheme(effectiveTheme === "dark" ? "light" : "dark");
  }, [effectiveTheme]);

  const value = useMemo(
    () => ({
      theme,
      effectiveTheme,
      language,
      setTheme,
      setLanguage,
      toggleTheme,
      registerDefaultTheme,
    }),
    [
      effectiveTheme,
      language,
      registerDefaultTheme,
      setLanguage,
      setTheme,
      theme,
      toggleTheme,
    ],
  );

  return (
    <SettingsContext.Provider value={value}>
      {children}
    </SettingsContext.Provider>
  );
}

export function useSettings() {
  const value = useContext(SettingsContext);
  if (!value) {
    throw new Error("useSettings must be used inside SettingsProvider.");
  }
  return value;
}
