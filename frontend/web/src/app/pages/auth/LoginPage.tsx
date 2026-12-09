import { useState, useEffect } from "react";
import { useNavigate, useLocation, Link } from "react-router";
import { useApp, UserRole } from "../../context/AppContext";
import { LightningIcon as Zap, PulseIcon as Activity, BrainIcon as Brain, BuildingsIcon as Buildings } from "@phosphor-icons/react";

import { ROLE_HOME, landingPathFor, isSafeReturnPath, isReturnPathForRole, roleOf } from "../../config/landing";
import { webStorage } from "../../services/webStorage";
import { AppLogo } from "../../components/brand/AppLogo";
import { AuthGlassShell, AuthSwitchLink, reveal } from "../../components/auth/AuthGlassShell";
import { EmailSignInForm, type SignInFieldError, type SignInStatus } from "../../components/auth/EmailSignInForm";
import { consumePersistedSessionNotice, peekPersistedSessionNotice } from "../../services/sessionEvents";

const features = [
  { icon: Activity, text: "Phân tích thành phần cơ thể InBody" },
  { icon: Brain, text: "Kế hoạch tập luyện & dinh dưỡng từ AI" },
  { icon: Zap, text: "Huấn luyện PT chuyên nghiệp với theo dõi tiến độ" },
];

export function LoginPage() {
  const { login, isAuthenticated, role } = useApp();
  const navigate = useNavigate();
  const location = useLocation();
  // Where AppShell's auth guard or a session-expiry redirect grabbed the user from, so a
  // login can drop them back where they were instead of always the role's home screen —
  // see config/landing.ts's isSafeReturnPath for why this can't be trusted as-is.
  const returnTo = (location.state as { from?: string } | null)?.from;

  // Anyone who reaches the login screen with a live session belongs inside the app.
  // Without this, a restored session that landed here for any reason (a deep link, an
  // old history entry, "/" before RootRedirect existed) left the user staring at a login
  // form and retyping a password they never needed to enter — the reported bug.
  useEffect(() => {
    if (isAuthenticated) {
      navigate(
        isSafeReturnPath(returnTo) && isReturnPathForRole(returnTo, role)
          ? returnTo
          : ROLE_HOME[role],
        { replace: true },
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAuthenticated, role, navigate]);

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  // Lucian #403 form state: busy/ok drive the button morph; a wrong field shakes (errorKey replays it).
  const [status, setStatus] = useState<SignInStatus>("idle");
  const [fieldError, setFieldError] = useState<SignInFieldError>(null);
  const [errorKey, setErrorKey] = useState(0);
  const flagField = (field: "email" | "password", message: string) => {
    setFieldError({ field, message });
    setErrorKey((k) => k + 1);
  };
  // Errors that are not about a field (rate limit, locked account, network) stay in the alert box.
  const [error, setError] = useState<string | null>(null);
  // Why the previous session ended (e.g. another device signed in), kept across a full page load and shown once.
  const [sessionNotice] = useState<string | null>(() => peekPersistedSessionNotice());
  useEffect(() => {
    consumePersistedSessionNotice();
  }, []);
  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (status !== "idle") return;
    setError(null);
    if (!/\S+@\S+\.\S+/.test(email)) {
      flagField("email", "Kiểm tra lại địa chỉ email");
      return;
    }
    if (!password) {
      flagField("password", "Nhập mật khẩu của bạn");
      return;
    }
    setFieldError(null);
    setStatus("busy");
    let signedIn = false;
    // A failure that comes back in a few ms would flash the button's shrink-and-grow; hold the
    // spinner for a beat first. Success never waits.
    const startedAt = performance.now();
    const holdSpinner = () =>
      new Promise((r) => setTimeout(r, Math.max(0, 450 - (performance.now() - startedAt))));

    try {
      const success = await login(email, password);
      if (success) {
        signedIn = true;
        setStatus("ok");
        const { value: userStr } = await webStorage.get({ key: "user" });
        const storedUser = JSON.parse(userStr || "{}");
        // Prefer the page the user was actually trying to reach (carried via router state
        // from AppShell's auth guard / a session-expiry redirect) over the generic role
        // home — otherwise a session that expires mid-flow (e.g. right after paying) strands
        // the user on their dashboard instead of the page they came back to check.
        //
        // But that captured path belongs to whoever was signed in when it was captured —
        // not necessarily the account signing in now. Logging out from /pt/dashboard (still
        // ON that page) flips isAuthenticated to false, RequireRole redirects to /login with
        // state.from: "/pt/dashboard", and a DIFFERENT account (a client) logging in right
        // after inherited that PT-only return path — a same-app relative path, so
        // isSafeReturnPath alone waved it through, landing the client on /pt/dashboard and
        // straight into RequireRole's 403. isReturnPathForRole rejects a returnTo that
        // belongs to another role's workspace before it is trusted.
        navigate(
          isSafeReturnPath(returnTo) && isReturnPathForRole(returnTo, roleOf(storedUser))
            ? returnTo
            : landingPathFor(storedUser),
          { replace: true },
        );
      } else {
        await holdSpinner();
        flagField("password", "Email hoặc mật khẩu không đúng");
      }
    } catch (err: any) {
      signedIn = false; // something after a successful login threw — give the button back
      await holdSpinner();
      // AppContext's login() rethrows anything that isn't a real 401, so this branch means
      // rate-limit / network / server error — never mistake it for a wrong password.
      const status = err?.response?.status;
      if (status === 429) {
        // Server messages differ by which layer rate-limited (gateway sends plain text,
        // auth-service's own login limiter sends `{ error }` JSON with a retry countdown) —
        // surface it when it's a readable string, otherwise fall back to a generic message.
        const serverMessage =
          typeof err.response?.data === "string"
            ? err.response.data
            : err.response?.data?.error;
        setError(
          typeof serverMessage === "string" && serverMessage.length > 0
            ? serverMessage
            : "Bạn đã thử đăng nhập quá nhiều lần. Vui lòng đợi vài phút rồi thử lại.",
        );
      } else if (status === 403) {
        // Tài khoản bị vô hiệu — đối tác bị tạm khoá hoặc chấm dứt thì auth-service khoá luôn
        // tài khoản chủ sở hữu. Câu chung "Đã xảy ra lỗi, vui lòng thử lại" mời họ thử mãi mà
        // không bao giờ vào được; server đã nói rõ lý do nên hiện đúng câu đó.
        const serverMessage = err.response?.data?.error;
        setError(
          typeof serverMessage === "string" && serverMessage.length > 0
            ? serverMessage
            : "Tài khoản này hiện không đăng nhập được. Hãy liên hệ Gymini để biết thêm.",
        );
      } else {
        setError("Đã xảy ra lỗi. Vui lòng thử lại.");
      }
    } finally {
      if (!signedIn) setStatus("idle");
    }
  };

  return (
    <AuthGlassShell
      panelSide="right"
      panel={{
        title: (
          <>
            Chào mừng
            <br />
            trở lại!
          </>
        ),
        text: "Kế hoạch tập luyện từ AI, phân tích InBody và huấn luyện viên riêng — tất cả trong một tài khoản Gymini.",
        items: features.map((f) => ({ icon: f.icon, title: f.text })),
        switchPrompt: "Lần đầu dùng Gymini?",
        switchLabel: "Tạo tài khoản",
        switchTo: "/register",
      }}
    >
      <div {...reveal(0)}>
        <AppLogo className="mb-6" imgClassName="h-14 w-28 object-left" />
      </div>

      {/* One h1 on every width. */}
      <h1 className={`${reveal(1).className} text-3xl font-bold text-zinc-100 mb-1`} style={reveal(1).style}>Đăng nhập</h1>
      <p className={`${reveal(2).className} text-zinc-400 text-sm mb-6`} style={reveal(2).style}>
        Tiếp tục vào tài khoản Gymini của bạn.
      </p>

      {sessionNotice && (
        <div
          role="status"
          data-testid="login-session-notice"
          className="mb-6 p-3 bg-amber-500/10 border border-amber-500/20 rounded-xl text-amber-400 text-sm text-center"
        >
          {sessionNotice}
        </div>
      )}

      {error && (
        <div role="alert" className="mb-6 p-3 bg-red-500/10 border border-red-500/20 rounded-xl text-red-400 text-sm text-center">
          {error}
        </div>
      )}

      <EmailSignInForm
        email={email}
        onEmailChange={setEmail}
        password={password}
        onPasswordChange={setPassword}
        onSubmit={handleLogin}
        status={status}
        fieldError={fieldError}
        errorKey={errorKey}
        onClearError={() => setFieldError(null)}
        submitLabel="Đăng nhập"
        reveal={reveal}
        revealStart={3}
        aside={
          <Link
            to="/quen-mat-khau"
            className="flex-shrink-0 pt-1.5 text-xs font-semibold text-green-400 hover:text-green-300 transition-colors"
          >
            Quên mật khẩu?
          </Link>
        }
      />

      {/* Below lg the welcome panel (and its switch button) is hidden — this line is the switch. */}
      <p className={`${reveal(7).className} lg:hidden text-center text-sm text-zinc-400 mt-5`} style={reveal(7).style}>
        Chưa có tài khoản?{" "}
        <AuthSwitchLink
          to="/register"
          className="whitespace-nowrap text-green-400 font-semibold hover:text-green-300 transition-colors"
        >
          Tạo tài khoản
        </AuthSwitchLink>
      </p>

      <div style={reveal(8).style} className="t-stagger-line mt-6 pt-4 border-t border-zinc-700/50 flex flex-wrap items-center justify-center gap-x-5 gap-y-2 text-sm">
        <Link
          to="/"
          className="inline-flex min-h-6 items-center whitespace-nowrap text-zinc-400 font-semibold hover:text-zinc-200 transition-colors"
        >
          Tìm hiểu Gymini
        </Link>
        <Link
          to="/partner/apply"
          className="inline-flex min-h-6 items-center gap-1.5 whitespace-nowrap text-green-400 font-semibold hover:text-green-300 transition-colors"
        >
          <Buildings aria-hidden="true" className="w-4 h-4" /> Đăng ký làm đối tác phòng tập
        </Link>
      </div>

    </AuthGlassShell>
  );
}
