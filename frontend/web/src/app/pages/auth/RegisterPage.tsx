import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router";
import { useApp } from "../../context/AppContext";
import { BarbellIcon as Dumbbell, ArrowRightIcon as ArrowRight, CheckIcon as Check, EnvelopeSimpleIcon as Mail, LockIcon as Lock, UserCircleIcon as UserCircle } from "@phosphor-icons/react";
import { authService } from "../../services/api";
import { toast } from "sonner";
import { authErrorMessage, isEmailAlreadyRegistered } from "../../utils/authErrors";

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
 */
const steps = ["Tài khoản", "Xác nhận"];

/** auth-service's OTP_RESEND_SECONDS default; a resend response carries the real value. */
const RESEND_AFTER_SECONDS = 60;

export function RegisterPage() {
  const { startSession } = useApp();
  const navigate = useNavigate();
  const [step, setStep] = useState(0);
  const [loading, setLoading] = useState(false);
  const [resending, setResending] = useState(false);
  const [resendIn, setResendIn] = useState(0);

  const [fullName, setFullName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [otp, setOtp] = useState("");

  useEffect(() => {
    if (resendIn <= 0) return;
    const timer = setTimeout(() => setResendIn((s) => s - 1), 1000);
    return () => clearTimeout(timer);
  }, [resendIn]);

  const handleRegister = async () => {
    if (!email || !password || !fullName) {
      toast.error("Vui lòng điền đầy đủ thông tin");
      return;
    }

    setLoading(true);
    try {
      const parts = fullName.trim().split(" ");
      const firstName = parts[0];
      // N13A-14: a one-word name has NO last name — send nothing (the backend stores null), never a placeholder dot.
      const lastName = parts.slice(1).join(" ").trim() || undefined;

      await authService.register(email, password, firstName, lastName);
      toast.success("Mã xác nhận đã được gửi đến email của bạn");
      setStep(1);
      setResendIn(RESEND_AFTER_SECONDS);
    } catch (error: any) {
      if (isEmailAlreadyRegistered(error)) {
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
      const result = await authService.resendRegistrationOtp(email);
      setOtp("");
      setResendIn(result?.resendAfterSeconds ?? RESEND_AFTER_SECONDS);
      toast.success("Đã gửi mã mới — mã cũ không còn dùng được");
    } catch (error: any) {
      toast.error(authErrorMessage(error, "Không gửi lại được mã"));
    } finally {
      setResending(false);
    }
  };

  const handleVerify = async () => {
    if (!otp) {
      toast.error("Vui lòng nhập mã xác nhận");
      return;
    }

    setLoading(true);
    try {
      const result = await authService.verifyRegistration(email, otp);
      if (result.success) {
        startSession(result.user);
        toast.success("Xác minh email thành công — hãy thiết lập hồ sơ tập luyện của bạn");
        // Straight into the ONE real onboarding flow — RequireOnboarding would have
        // forced this redirect anyway (hasCompletedOnboarding is still false for a
        // brand-new account), so going there directly instead of via /client/dashboard
        // skips a guaranteed extra redirect hop.
        navigate("/client/onboarding", { replace: true });
      }
    } catch (error: any) {
      toast.error(authErrorMessage(error, "Xác minh thất bại"));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-zinc-950 flex items-center justify-center p-4 relative overflow-hidden">
      <div className="absolute inset-0 overflow-hidden pointer-events-none">
        <div className="absolute -top-40 -right-40 w-96 h-96 bg-green-500/5 rounded-full blur-3xl" />
        <div className="absolute -bottom-40 -left-40 w-96 h-96 bg-green-500/3 rounded-full blur-3xl" />
      </div>

      <div className="relative w-full max-w-md bg-zinc-900 rounded-2xl shadow-2xl border border-zinc-800/60 overflow-hidden">
        {/* Header */}
        <div className="relative px-6 py-5 border-b border-zinc-800/60">
          <div className="absolute top-0 left-0 right-0 h-0.5 bg-green-500" />
          <div className="flex items-center gap-2 mb-4">
            <div className="w-7 h-7 bg-green-500 rounded-lg flex items-center justify-center">
              <Dumbbell className="w-4 h-4 text-black" />
            </div>
            <span className="text-white font-bold tracking-tight uppercase">
              Gymini
            </span>
          </div>

          {/* Stepper */}
          <div className="flex items-center gap-1">
            {steps.map((s, i) => (
              <div key={s} className="flex items-center gap-1 flex-1">
                <div
                  className={`w-6 h-6 rounded-full flex items-center justify-center text-[10px] font-bold flex-shrink-0 transition-all ${
                    i < step
                      ? "bg-green-500 text-black"
                      : i === step
                        ? "bg-zinc-100 text-zinc-900"
                        : "bg-zinc-700 text-zinc-500"
                  }`}
                >
                  {i < step ? <Check className="w-3 h-3" /> : i + 1}
                </div>
                {i < steps.length - 1 && (
                  <div
                    className={`flex-1 h-0.5 mx-1 rounded-full transition-all ${i < step ? "bg-green-500" : "bg-zinc-700"}`}
                  />
                )}
              </div>
            ))}
          </div>
        </div>

        <div className="p-6">
          {/* Step 0: Tài khoản */}
          {step === 0 && (
            <div className="space-y-4">
              <div className="mb-2">
                <h2 className="text-xl font-bold text-zinc-100">
                  Tạo tài khoản
                </h2>
                <p className="text-sm text-zinc-500">
                  Gia nhập cộng đồng thể dục của chúng tôi
                </p>
              </div>

              <div className="space-y-3">
                <div>
                  <label htmlFor="register-full-name" className="text-xs font-semibold text-zinc-400 mb-1.5 block uppercase tracking-wider">Họ và tên</label>
                  <div className="relative">
                  <UserCircle className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-zinc-500" />
                  <input
                    id="register-full-name"
                    autoComplete="name"
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                    className="w-full pl-10 pr-4 py-2.5 bg-zinc-800/60 border border-zinc-700/60 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-green-500/50 text-zinc-200"
                    placeholder="Ví dụ: Nguyễn Văn An"
                  />
                  </div>
                </div>
                <div>
                  <label htmlFor="register-email" className="text-xs font-semibold text-zinc-400 mb-1.5 block uppercase tracking-wider">Địa chỉ email</label>
                  <div className="relative">
                  <Mail className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-zinc-500" />
                  <input
                    id="register-email"
                    type="email"
                    autoComplete="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    className="w-full pl-10 pr-4 py-2.5 bg-zinc-800/60 border border-zinc-700/60 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-green-500/50 text-zinc-200"
                    placeholder="ten@email.com"
                  />
                  </div>
                </div>
                <div>
                  <label htmlFor="register-password" className="text-xs font-semibold text-zinc-400 mb-1.5 block uppercase tracking-wider">Mật khẩu</label>
                  <div className="relative">
                  <Lock className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-zinc-500" />
                  <input
                    id="register-password"
                    autoComplete="new-password"
                    type="password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    className="w-full pl-10 pr-4 py-2.5 bg-zinc-800/60 border border-zinc-700/60 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-green-500/50 text-zinc-200"
                    placeholder="Tạo mật khẩu của bạn"
                  />
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Step 1: Xác nhận OTP */}
          {step === 1 && (
            <div className="space-y-4 text-center">
              <div className="w-12 h-12 bg-green-500/10 rounded-full flex items-center justify-center mx-auto mb-4">
                <Mail className="w-6 h-6 text-green-500" />
              </div>
              <h2 className="text-xl font-bold text-zinc-100">
                Kiểm tra email của bạn
              </h2>
              <p className="text-sm text-zinc-500 px-4">
                Chúng tôi đã gửi mã xác nhận 6 chữ số đến{" "}
                <span className="text-zinc-200 font-semibold">{email}</span>
              </p>

              <label htmlFor="register-otp" className="sr-only">Mã xác nhận 6 chữ số</label>
              <input
                id="register-otp"
                inputMode="numeric"
                autoComplete="one-time-code"
                value={otp}
                onChange={(e) =>
                  setOtp(e.target.value.replace(/\D/g, "").slice(0, 6))
                }
                className="w-full bg-zinc-800 border-2 border-zinc-700 rounded-xl py-3 text-center text-2xl font-bold tracking-[0.5em] text-green-500 focus:border-green-500 outline-none transition-all"
                placeholder=""
              />

              <button
                onClick={handleResend}
                className="text-xs text-zinc-500 hover:text-green-500 disabled:hover:text-zinc-500 disabled:opacity-60 transition-colors"
                disabled={loading || resending || resendIn > 0}
              >
                {resendIn > 0
                  ? `Không nhận được mã? Gửi lại sau ${resendIn}s`
                  : resending
                    ? "Đang gửi mã mới..."
                    : "Không nhận được mã? Gửi lại"}
              </button>
            </div>
          )}

          {/* Navigation */}
          <div className="mt-8 flex gap-3">
            {step === 1 && (
              <button
                onClick={() => setStep(0)}
                className="px-4 py-2.5 bg-zinc-800 text-zinc-400 rounded-xl text-sm font-semibold hover:bg-zinc-700 transition-all border border-zinc-700"
              >
                Quay lại
              </button>
            )}

            {step === 0 && (
              <button
                onClick={handleRegister}
                disabled={loading}
                className="flex-1 py-2.5 bg-green-500 text-black rounded-xl font-bold hover:bg-green-400 transition-all flex items-center justify-center gap-2"
              >
                {loading ? "Đang gửi..." : "Tiếp tục"}{" "}
                <ArrowRight className="w-4 h-4" />
              </button>
            )}

            {step === 1 && (
              <button
                onClick={handleVerify}
                disabled={loading}
                className="flex-1 py-2.5 bg-green-500 text-black rounded-xl font-bold hover:bg-green-400 transition-all flex items-center justify-center gap-2"
              >
                {loading ? "Đang xác minh..." : "Xác minh mã"}{" "}
                <ArrowRight className="w-4 h-4" />
              </button>
            )}
          </div>

          {step === 0 && (
            <p className="text-center text-sm text-zinc-500 mt-6">
              Đã có tài khoản?{" "}
              <Link
                to="/login"
                className="text-green-500 font-semibold hover:underline"
              >
                Đăng nhập
              </Link>
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
