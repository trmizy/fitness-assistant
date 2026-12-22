import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { useApp } from "../../context/AppContext";
import {
  CheckIcon as Check,
  EnvelopeSimpleIcon as Mail,
  UserCircleIcon as UserCircle,
  BrainIcon as Brain,
} from "@phosphor-icons/react";
import { authService } from "../../services/api";
import { toast } from "sonner";
import { authErrorMessage, isEmailAlreadyRegistered } from "../../utils/authErrors";
import { AppLogo } from "../../components/brand/AppLogo";
import { AuthGlassShell, AuthSwitchLink, reveal } from "../../components/auth/AuthGlassShell";
import { FloatingField, SignUpPasswordField, WakeButton, type PasswordRule } from "../../components/auth/SignUpFields";
import { VerificationCodeInput, type CodeCheckResult } from "../../components/auth/VerificationCodeInput";

/**
 * Onboarding/Safety redesign — docs/ONBOARDING_PT_INTAKE_SAFETY_REDESIGN.md §3.1.
 * Used to have 5 steps (Tài khoản → OTP → Hồ sơ → Mục tiêu → Xong): the "Hồ sơ"/"Mục
 * tiêu" steps collected age/gender/height/weight/goal/activityLevel through their own
 * incomplete, buggy copy of what OnboardingWizardPage already asks properly (missing
 * experienceLevel entirely, activityLevel silently hard-coded to LIGHTLY_ACTIVE with no
 * UI to change it, and "ATHLETIC_PERFORMANCE" mislabeled "Cải thiện sức khỏe" — contradicting
 * OnboardingWizardPage's correct "Hiệu suất thể thao" for the same enum value) — AND never
 * set `hasCompletedOnboarding`, so `RequireOnboarding` redirected straight to
 * OnboardingWizardPage immediately afterward regardless, making every new user click through
 * two back-to-back wizards (up to 11 screens) before ever reaching the dashboard. Now just
 * account creation + OTP verification; OnboardingWizardPage is the SINGLE place that collects
 * the profile, once, correctly.
 *
 * Same AuthGlassShell as LoginPage (photo + glass card + slanted welcome panel), with the panel on
 * the left here and on the right there; switching between the two slides the panel across.
 * Form parts are ported Lucian UX/UI elements: #403 fields, #404 password + wake button, #406 code.
 */
const steps = ["Tài khoản", "Xác nhận email"];

/** auth-service's OTP_RESEND_SECONDS default; a resend response carries the real value. */
const RESEND_AFTER_SECONDS = 60;

/** Same rule as auth-service registerSchema (auth.models.ts): ≥8 chars, upper, lower, digit. */
const passwordRules: PasswordRule[] = [
  { label: "Ít nhất 8 ký tự", test: (p) => p.length >= 8 },
  { label: "Có chữ hoa và chữ thường", test: (p) => /[a-z]/.test(p) && /[A-Z]/.test(p) },
  { label: "Có ít nhất một chữ số", test: (p) => /\d/.test(p) },
];

const EMAIL_RE = /\S+@\S+\.\S+/;

/** What happens after this form — the real flow: OTP here, then the onboarding wizard. */
const nextSteps = [
  { icon: Mail, title: "Xác nhận email", text: "Nhập mã 6 chữ số chúng tôi gửi vào hộp thư." },
  { icon: UserCircle, title: "Thiết lập hồ sơ", text: "Chiều cao, cân nặng, mục tiêu và lịch tập của bạn." },
  { icon: Brain, title: "Nhận kế hoạch đầu tiên", text: "AI Coach gợi ý kế hoạch tập và dinh dưỡng phù hợp." },
];

type Field = "name" | "email" | "password";

/** UI preview helpers (see `demoMode` below). */
const demoCode = () => String(Math.floor(100000 + Math.random() * 900000));
const demoDelay = <T,>(value: T, ms = 700) => new Promise<T>((r) => setTimeout(() => r(value), ms));

export function RegisterPage() {
  const { startSession } = useApp();
  const navigate = useNavigate();
  const location = useLocation();
  // UI preview, dev builds only: /register?demo walks the whole flow with NO backend call — "sending"
  // the code just makes one up and shows it in the dev box, the code step checks against it, and a
  // right code plays the check, then returns to step 1 instead of signing anyone in.
  const demoMode = import.meta.env.DEV && new URLSearchParams(location.search).has("demo");
  const [step, setStep] = useState(0);
  // Set once the user has moved between steps, so the new step plays its own short entrance.
  const [switched, setSwitched] = useState(false);
  const [loading, setLoading] = useState(false);
  const [resending, setResending] = useState(false);
  const [resendIn, setResendIn] = useState(0);
  const [codeReset, setCodeReset] = useState(0);
  // Local dev only: with no SMTP configured, auth-service (non-production) returns the code as
  // `devOtp` instead of emailing it. Shown on the code step so a dev/demo run can finish sign-up.
  // Double-gated — a production build never shows it, and the server never sends it there.
  const [devOtp, setDevOtp] = useState<string | null>(null);
  const [devOtpCopied, setDevOtpCopied] = useState(false);
  const takeDevOtp = (res: unknown) => {
    const code = (res as { devOtp?: unknown } | null)?.devOtp;
    setDevOtp(import.meta.env.DEV && typeof code === "string" ? code : null);
    setDevOtpCopied(false);
  };

  const [fullName, setFullName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");

  const [fieldError, setFieldError] = useState<{ field: Field; message: string } | null>(null);
  const [shakeKey, setShakeKey] = useState(0);
  const refs = {
    name: useRef<HTMLInputElement>(null),
    email: useRef<HTMLInputElement>(null),
    password: useRef<HTMLInputElement>(null),
  };
  const flag = (field: Field, message: string) => {
    setFieldError({ field, message });
    setShakeKey((k) => k + 1);
    refs[field].current?.focus({ preventScroll: true });
  };
  const errorFor = (field: Field) => (fieldError?.field === field ? fieldError.message : null);
  const shakeFor = (field: Field) => (fieldError?.field === field ? shakeKey : 0);
  const edit = (field: Field, set: (v: string) => void) => (v: string) => {
    if (fieldError?.field === field) setFieldError(null);
    set(v);
  };

  useEffect(() => {
    if (resendIn <= 0) return;
    const timer = setTimeout(() => setResendIn((s) => s - 1), 1000);
    return () => clearTimeout(timer);
  }, [resendIn]);

  const passwordOk = passwordRules.every((r) => r.test(password));
  const ready = !!fullName.trim() && EMAIL_RE.test(email) && passwordOk;

  const goToStep = (n: number) => {
    setSwitched(true);
    setStep(n);
  };

  const handleRegister = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (loading) return;
    // The button stays clickable while "asleep" (#404): a click points at what is still missing.
    if (!fullName.trim()) return flag("name", "Nhập họ và tên của bạn");
    if (!EMAIL_RE.test(email)) return flag("email", "Kiểm tra lại địa chỉ email");
    if (!passwordOk) return flag("password", "Mật khẩu chưa đạt các điều kiện bên trên");
    setFieldError(null);

    setLoading(true);
    const startedAt = performance.now();
    const holdSpinner = () =>
      new Promise((r) => setTimeout(r, Math.max(0, 450 - (performance.now() - startedAt))));
    try {
      const parts = fullName.trim().split(/\s+/);
      const firstName = parts[0];
      // N13A-14: a one-word name has NO last name — send nothing (the backend stores null), never a placeholder dot.
      const lastName = parts.slice(1).join(" ").trim() || undefined;

      const res = demoMode
        ? await demoDelay({ devOtp: demoCode() })
        : await authService.register(email, password, firstName, lastName);
      takeDevOtp(res);
      toast.success(demoMode ? "Demo: mã xác nhận hiện ở hộp vàng bên dưới" : "Mã xác nhận đã được gửi đến email của bạn");
      goToStep(1);
      setResendIn(RESEND_AFTER_SECONDS);
    } catch (error: any) {
      await holdSpinner();
      if (isEmailAlreadyRegistered(error)) {
        flag("email", "Email này đã được đăng ký");
        toast.error("Email này đã được đăng ký. Bạn có muốn đăng nhập không?", {
          action: {
            label: "Đăng nhập ngay",
            onClick: () => navigate("/login"),
          },
          duration: 5000,
        });
      } else {
        toast.error(authErrorMessage(error, "Đăng ký thất bại"));
      }
    } finally {
      setLoading(false);
    }
  };

  /**
   * GAP-5: a real resend. This used to call handleRegister again — re-submitting the whole
   * account form, which was throttled by the same 60s cooldown with no countdown, so a click too
   * early just failed with an English "OTP recently sent" error. The pending sign-up keeps the
   * password and name from step one; only the code changes, so the typed code is cleared.
   */
  const handleResend = async () => {
    if (resending || resendIn > 0) return;
    setResending(true);
    try {
      const result = demoMode
        ? await demoDelay({ devOtp: demoCode(), resendAfterSeconds: 15 }, 500)
        : await authService.resendRegistrationOtp(email);
      takeDevOtp(result);
      setCodeReset((k) => k + 1);
      setResendIn(result?.resendAfterSeconds ?? RESEND_AFTER_SECONDS);
      toast.success("Đã gửi mã mới — mã cũ không còn dùng được");
    } catch (error: any) {
      toast.error(authErrorMessage(error, "Không gửi lại được mã"));
    } finally {
      setResending(false);
    }
  };

  /** #406 calls this when the sixth digit lands; its answer drives the check / shake. */
  const verifyCode = async (code: string): Promise<CodeCheckResult> => {
    if (demoMode) {
      await demoDelay(null, 300);
      if (code !== devOtp) return { ok: false, message: "Mã không đúng — dùng mã trong hộp vàng" };
      setTimeout(() => {
        toast.success("Demo: xác minh thành công — bản thật sẽ chuyển sang bước thiết lập hồ sơ");
        setDevOtp(null);
        goToStep(0);
      }, 1600);
      return { ok: true };
    }
    try {
      const result = await authService.verifyRegistration(email, code);
      if (!result?.success) return { ok: false, message: "Mã xác nhận không đúng" };
      // Let the six boxes draw into the check before leaving the page.
      const leaveIn = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 300 : 1100;
      setTimeout(() => {
        startSession(result.user);
        toast.success("Xác minh email thành công — hãy thiết lập hồ sơ tập luyện của bạn");
        // Straight into the ONE real onboarding flow — RequireOnboarding would have
        // forced this redirect anyway (hasCompletedOnboarding is still false for a
        // brand-new account), so going there directly instead of via /client/dashboard
        // skips a guaranteed extra redirect hop.
        navigate("/client/onboarding", { replace: true });
      }, leaveIn);
      return { ok: true };
    } catch (error: any) {
      return { ok: false, message: authErrorMessage(error, "Mã xác nhận không đúng") };
    }
  };

  const stepEnter = switched ? "auth-step-enter" : "";

  return (
    <AuthGlassShell
      panelSide="left"
      panel={{
        title: (
          <>
            Bắt đầu hành trình
            <br />
            tập luyện của bạn
          </>
        ),
        text: "Tạo tài khoản, xác nhận email rồi thiết lập hồ sơ — Gymini dựa vào đó để gợi ý kế hoạch cho riêng bạn.",
        items: nextSteps,
        switchPrompt: "Đã có tài khoản Gymini?",
        switchLabel: "Đăng nhập",
        switchTo: "/login",
      }}
    >
      <div {...reveal(0)}>
        <AppLogo className="mb-6" imgClassName="h-14 w-28 object-left" />
      </div>

      {/* Stepper: labelled, full width, current step in brand green */}
      <ol style={reveal(1).style} className="t-stagger-line flex items-center gap-3 mb-8" aria-label="Các bước đăng ký">
        {steps.map((s, i) => {
          const done = i < step;
          const current = i === step;
          return (
            <li key={s} className="flex items-center gap-3 flex-1 last:flex-none" aria-current={current ? "step" : undefined}>
              <span className="flex items-center gap-2 flex-shrink-0">
                <span
                  className={`w-6 h-6 rounded-full flex items-center justify-center text-xs font-bold transition-colors duration-300 ${
                    done || current ? "bg-green-500 text-black" : "bg-zinc-800 text-zinc-500 border border-zinc-700"
                  }`}
                >
                  {done ? <Check className="w-3.5 h-3.5" aria-hidden="true" /> : i + 1}
                </span>
                <span className={`text-sm font-medium ${current ? "text-zinc-100" : done ? "text-zinc-400" : "text-zinc-500"}`}>
                  {s}
                </span>
              </span>
              {i < steps.length - 1 && (
                <span aria-hidden="true" className="relative flex-1 h-px bg-zinc-700 overflow-hidden">
                  <span className={`auth-step-line absolute inset-0 bg-green-500 ${done ? "is-done" : ""}`} />
                </span>
              )}
            </li>
          );
        })}
      </ol>

      {/* Step 0: Tài khoản */}
      {step === 0 && (
        <div key="account" className={stepEnter}>
          <h1 style={reveal(2).style} className="t-stagger-line text-3xl font-bold text-zinc-100 mb-1">Tạo tài khoản</h1>
          <p style={reveal(3).style} className="t-stagger-line text-zinc-400 text-sm mb-6">Gia nhập cộng đồng tập luyện Gymini.</p>

          <form onSubmit={handleRegister} aria-busy={loading} noValidate>
            <div {...reveal(4)}>
              <FloatingField
                id="register-full-name"
                label="Họ và tên"
                autoComplete="name"
                value={fullName}
                onChange={edit("name", setFullName)}
                error={errorFor("name")}
                shakeKey={shakeFor("name")}
                inputRef={refs.name}
              />
            </div>
            <div {...reveal(5)}>
              <FloatingField
                id="register-email"
                label="Email"
                type="email"
                autoComplete="email"
                spellCheck={false}
                value={email}
                onChange={edit("email", setEmail)}
                error={errorFor("email")}
                shakeKey={shakeFor("email")}
                inputRef={refs.email}
              />
            </div>
            <div {...reveal(6)}>
              <SignUpPasswordField
                id="register-password"
                label="Mật khẩu"
                value={password}
                onChange={edit("password", setPassword)}
                rules={passwordRules}
                error={errorFor("password")}
                shakeKey={shakeFor("password")}
                inputRef={refs.password}
              />
            </div>
            <div {...reveal(7)}>
              <WakeButton label={loading ? "Đang gửi mã..." : "Tiếp tục"} ready={ready} busy={loading} />
            </div>
          </form>

          {/* Below lg the welcome panel (and its switch button) is hidden — this line is the switch. */}
          <p style={reveal(8).style} className="t-stagger-line lg:hidden text-center text-sm text-zinc-400 mt-5">
            Đã có tài khoản?{" "}
            <AuthSwitchLink to="/login" className="whitespace-nowrap text-green-400 font-semibold hover:text-green-300 transition-colors">
              Đăng nhập
            </AuthSwitchLink>
          </p>
        </div>
      )}

      {/* Step 1: Xác nhận OTP */}
      {step === 1 && (
        <div key="code" className={stepEnter}>
          <h1 className="text-3xl font-bold text-zinc-100 mb-1">Kiểm tra email của bạn</h1>
          <p className="text-zinc-400 text-sm mb-7">
            Chúng tôi đã gửi mã xác nhận 6 chữ số đến{" "}
            <span className="text-zinc-200 font-semibold break-all">{email}</span>. Nhập hoặc dán mã — Gymini tự kiểm tra khi đủ 6 số.
          </p>

          {devOtp && (
            <div
              data-testid="register-dev-otp"
              className="mb-5 flex items-center justify-between gap-3 rounded-xl border border-dashed border-amber-500/40 bg-amber-500/10 px-4 py-3"
            >
              <div className="min-w-0">
                <p className="text-[11px] font-semibold text-amber-400">
                  {demoMode ? "Mã demo · chế độ xem thử, không gửi email" : "Mã demo · chỉ hiện ở bản dev (chưa cấu hình email)"}
                </p>
                <p className="mt-0.5 font-mono text-xl font-bold tracking-[0.3em] text-zinc-100">{devOtp}</p>
              </div>
              <button
                type="button"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(devOtp);
                    setDevOtpCopied(true);
                  } catch {
                    setDevOtpCopied(false);
                  }
                }}
                className="flex-shrink-0 rounded-lg border border-amber-500/40 px-3 py-1.5 text-xs font-semibold text-amber-300 hover:bg-amber-500/15 transition-colors"
              >
                {devOtpCopied ? "Đã chép — dán vào ô" : "Sao chép"}
              </button>
            </div>
          )}

          <VerificationCodeInput onComplete={verifyCode} resetKey={codeReset} />

          <div className="mt-4 flex flex-wrap items-center justify-center gap-x-5 gap-y-2 text-sm">
            <button
              type="button"
              onClick={() => goToStep(0)}
              className="font-semibold text-zinc-400 hover:text-zinc-200 transition-colors"
            >
              Đổi email
            </button>
            <span aria-hidden="true" className="text-zinc-700">·</span>
            <button
              type="button"
              onClick={handleResend}
              className="text-zinc-400 hover:text-green-400 disabled:hover:text-zinc-400 disabled:opacity-60 transition-colors"
              disabled={resending || resendIn > 0}
            >
              {resendIn > 0
                ? `Gửi lại mã sau ${resendIn}s`
                : resending
                  ? "Đang gửi mã mới..."
                  : "Không nhận được mã? Gửi lại"}
            </button>
          </div>
        </div>
      )}
    </AuthGlassShell>
  );
}
