// Lucian UX/UI Prompt #403 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#403
//
// Email + password sign-in form ported from the Lucian element "Email sign-in form": floating
// labels, an eye that opens/closes, a field shake + red underline on a wrong value, and a submit
// button that shrinks into a spinner and then a round check. Styles: lucian-403.css (see its header
// for what was adapted). The element's demo script is replaced by React state; this component only
// renders — the caller owns the values, the submit, and decides which field (if any) is wrong.
import { useEffect, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from "react";
import "./lucian-tokens.css";
import "./lucian-403.css";

export type SignInStatus = "idle" | "busy" | "ok";
export type SignInFieldError = { field: "email" | "password"; message: string } | null;

type Props = {
  email: string;
  onEmailChange: (v: string) => void;
  password: string;
  onPasswordChange: (v: string) => void;
  onSubmit: (e: FormEvent) => void;
  status: SignInStatus;
  /** Wrong field + message. Changing `errorKey` replays the shake even for the same field. */
  fieldError: SignInFieldError;
  errorKey: number;
  /** Called when the user edits the field that is in error (the caller clears `fieldError`). */
  onClearError: () => void;
  /** Rendered on the message row, right side (e.g. "Quên mật khẩu?"). */
  aside?: ReactNode;
  submitLabel: string;
  /** Spread onto each block for the entrance stagger: (slotIndex) => { className, style }. */
  reveal?: (i: number) => { className: string; style: CSSProperties };
  revealStart?: number;
};

export function EmailSignInForm({
  email, onEmailChange, password, onPasswordChange, onSubmit, status,
  fieldError, errorKey, onClearError, aside, submitLabel, reveal, revealStart = 0,
}: Props) {
  const [focused, setFocused] = useState<"email" | "password" | null>(null);
  const [showPw, setShowPw] = useState(false);
  const emailRef = useRef<HTMLInputElement>(null);
  const pwRef = useRef<HTMLInputElement>(null);
  // Which field is shaking. Kept in React state, not toggled on the DOM: the focus() below re-renders
  // the field (is-f), and React rewriting className would wipe a class added by hand.
  const [shake, setShake] = useState<"email" | "password" | null>(null);

  // Shake + focus the wrong field. Clear for one frame, then set, so it replays every time.
  useEffect(() => {
    if (!fieldError) return;
    const field = fieldError.field;
    setShake(null);
    const id = requestAnimationFrame(() => setShake(field));
    (field === "email" ? emailRef.current : pwRef.current)?.focus({ preventScroll: true });
    return () => cancelAnimationFrame(id);
  }, [errorKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // A successful sign-in resets the eye, like the element does.
  useEffect(() => {
    if (status === "ok") setShowPw(false);
  }, [status]);

  const slot = (i: number) => (reveal ? reveal(revealStart + i) : { className: "", style: undefined });
  const fieldClass = (name: "email" | "password", value: string) =>
    [
      "u403-f",
      name === "password" ? "u403-pw" : "",
      focused === name ? "is-f" : "",
      focused === name || value ? "is-up" : "",
      fieldError?.field === name ? "is-err" : "",
      shake === name ? "is-shake" : "",
    ].join(" ");

  const busy = status === "busy";
  const ok = status === "ok";
  const live = busy ? "Đang kiểm tra" : ok ? "Đăng nhập thành công" : "";

  return (
    <div className="ux u403">
      <form className="u403-form" noValidate onSubmit={onSubmit} aria-busy={busy}>
        <div className={slot(0).className} style={slot(0).style}>
          <div
            className={fieldClass("email", email)}
            onAnimationEnd={() => setShake(null)}
          >
            <input
              ref={emailRef}
              id="login-email"
              className="u403-in"
              type="email"
              autoComplete="username"
              spellCheck={false}
              value={email}
              onFocus={() => setFocused("email")}
              onBlur={() => setFocused(null)}
              onChange={(e) => {
                if (fieldError?.field === "email") onClearError();
                onEmailChange(e.target.value);
              }}
              aria-invalid={fieldError?.field === "email" || undefined}
              aria-describedby={fieldError?.field === "email" ? "login-field-msg" : undefined}
            />
            <label htmlFor="login-email">Địa chỉ email</label>
          </div>
        </div>

        <div className={slot(1).className} style={slot(1).style}>
          <div
            className={`${fieldClass("password", password)} mt-2.5`}
            onAnimationEnd={() => setShake(null)}
          >
            <input
              ref={pwRef}
              id="login-password"
              className="u403-in"
              type={showPw ? "text" : "password"}
              autoComplete="current-password"
              value={password}
              onFocus={() => setFocused("password")}
              onBlur={() => setFocused(null)}
              onChange={(e) => {
                if (fieldError?.field === "password") onClearError();
                onPasswordChange(e.target.value);
              }}
              aria-invalid={fieldError?.field === "password" || undefined}
              aria-describedby={fieldError?.field === "password" ? "login-field-msg" : undefined}
            />
            <label htmlFor="login-password">Mật khẩu</label>
            <button
              type="button"
              className="u403-eye"
              aria-label={showPw ? "Ẩn mật khẩu" : "Hiện mật khẩu"}
              aria-pressed={showPw}
              onClick={() => setShowPw((v) => !v)}
            >
              <svg viewBox="0 0 20 20" aria-hidden="true">
                <g className="lid">
                  <path d="M2 10s3-5.2 8-5.2S18 10 18 10s-3 5.2-8 5.2S2 10 2 10z" />
                  <circle cx="10" cy="10" r="2.4" />
                </g>
                <g className="lash">
                  <path d="M3 10.4c2 2.4 4.4 3.4 7 3.4s5-1 7-3.4M6 13l-1 1.6M10 14v1.8M14 13l1 1.6" />
                </g>
              </svg>
            </button>
          </div>
        </div>

        <div className={`${slot(2).className} u403-row`} style={slot(2).style}>
          <p id="login-field-msg" className={`u403-msg ${fieldError ? "is-on" : ""}`} aria-live="polite">
            {fieldError?.message ?? ""}
          </p>
          {aside}
        </div>

        <div className={slot(3).className} style={slot(3).style}>
          <button
            type="submit"
            className={`u403-go ${busy ? "is-busy" : ""} ${ok ? "is-ok" : ""}`}
            aria-busy={busy || undefined}
            disabled={busy || ok}
          >
            <span>{submitLabel}</span>
            <i aria-hidden="true" />
            <svg viewBox="0 0 22 22" aria-hidden="true">
              <path d="M5.5 11.5l4 4L17 7.5" />
            </svg>
          </button>
        </div>
      </form>
      <p className="u403-live" role="status">{live}</p>
    </div>
  );
}
