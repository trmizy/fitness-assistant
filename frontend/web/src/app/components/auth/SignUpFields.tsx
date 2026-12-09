// Lucian UX/UI Prompt #403 · #404 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#404
//
// Sign-up form parts ported from Lucian elements:
//  - FloatingField: the floating-label field of #403 "Email sign-in form" (focus ring, red underline
//    + shake on a wrong value).
//  - SignUpPasswordField: #404 "Sign-up password" — strength bar, rules that tick off with a bounce,
//    eye that opens/closes. The rules are Gymini's real sign-up rule, passed in by the page.
//  - WakeButton: #404's sleeping submit button that wakes up when the form is ready, plus a busy
//    spinner (#403) because here it really sends a request.
// Styles: lucian-tokens.css, lucian-403.css, lucian-404.css.
import { useEffect, useState, type InputHTMLAttributes, type RefObject } from "react";
import "./lucian-tokens.css";
import "./lucian-403.css";
import "./lucian-404.css";

/** Shake on every new `shakeKey` (> 0). State, not a hand-added class: a re-render would wipe that. */
function useShake(shakeKey: number) {
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (!shakeKey) return;
    setOn(false);
    const id = requestAnimationFrame(() => setOn(true));
    return () => cancelAnimationFrame(id);
  }, [shakeKey]);
  return { shaking: on, stop: () => setOn(false) };
}

type FloatingFieldProps = {
  id: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
  /** Message when this field is wrong; null when fine. */
  error: string | null;
  /** Bump to shake + focus this field. */
  shakeKey: number;
  inputRef?: RefObject<HTMLInputElement | null>;
} & Pick<InputHTMLAttributes<HTMLInputElement>, "type" | "autoComplete" | "inputMode" | "spellCheck">;

export function FloatingField({ id, label, value, onChange, error, shakeKey, inputRef, ...input }: FloatingFieldProps) {
  const [focused, setFocused] = useState(false);
  const { shaking, stop } = useShake(shakeKey);
  const msgId = `${id}-msg`;
  return (
    <div className="ux u403">
      <div
        className={`u403-f ${focused ? "is-f" : ""} ${focused || value ? "is-up" : ""} ${error ? "is-err" : ""} ${shaking ? "is-shake" : ""}`}
        onAnimationEnd={stop}
      >
        <input
          ref={inputRef}
          id={id}
          className="u403-in"
          value={value}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onChange={(e) => onChange(e.target.value)}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? msgId : undefined}
          {...input}
        />
        <label htmlFor={id}>{label}</label>
      </div>
      <p id={msgId} className={`u403-msg ${error ? "is-on" : ""}`} aria-live="polite">
        {error ?? ""}
      </p>
    </div>
  );
}

export type PasswordRule = { label: string; test: (p: string) => boolean };
const LEVELS = ["", "Yếu", "Trung bình", "Mạnh", "Rất mạnh"];

/** #404's 0–4 score, on Gymini's rules: each rule passed + 1 for length ≥ 12 or a symbol. */
function score(v: string, rules: PasswordRule[]) {
  if (!v) return 0;
  const passed = rules.filter((r) => r.test(v)).length;
  const bonus = v.length >= 12 || /[^A-Za-z0-9\s]/.test(v) ? 1 : 0;
  return Math.min(4, Math.max(1, passed + bonus));
}

type PasswordFieldProps = {
  id: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
  rules: PasswordRule[];
  error: string | null;
  shakeKey: number;
  inputRef?: RefObject<HTMLInputElement | null>;
};

export function SignUpPasswordField({ id, label, value, onChange, rules, error, shakeKey, inputRef }: PasswordFieldProps) {
  const [focused, setFocused] = useState(false);
  const [show, setShow] = useState(false);
  const { shaking, stop } = useShake(shakeKey);
  const lv = score(value, rules);
  const ruleIds = rules.map((_, k) => `${id}-r${k}`);
  return (
    <div className="ux u404" data-lv={lv}>
      <div className="u404-w">
        <div
          className={`u404-f ${focused ? "is-f" : ""} ${focused || value ? "is-up" : ""} ${error ? "is-err" : ""} ${shaking ? "is-shake" : ""}`}
          onAnimationEnd={(e) => {
            if (e.target === e.currentTarget) stop();
          }}
        >
          <input
            ref={inputRef}
            id={id}
            className="u404-in"
            type={show ? "text" : "password"}
            autoComplete="new-password"
            value={value}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            onChange={(e) => onChange(e.target.value)}
            aria-invalid={error ? true : undefined}
            aria-describedby={ruleIds.join(" ")}
          />
          <label htmlFor={id}>{label}</label>
          <button
            type="button"
            className="u404-eye"
            aria-label={show ? "Ẩn mật khẩu" : "Hiện mật khẩu"}
            aria-pressed={show}
            onClick={() => setShow((s) => !s)}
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
        <div className="u404-st">
          <div
            className="u404-bars"
            role="meter"
            aria-label="Độ mạnh mật khẩu"
            aria-valuemin={0}
            aria-valuemax={4}
            aria-valuenow={lv}
            aria-valuetext={LEVELS[lv] || "Chưa nhập"}
          >
            {[0, 1, 2, 3].map((k) => (
              <i key={k} className={k < lv ? "is-on" : ""} />
            ))}
          </div>
          <em>{LEVELS[lv]}</em>
        </div>
        <ul className="u404-rules">
          {rules.map((r, k) => {
            const ok = r.test(value);
            return (
              <li key={r.label} id={ruleIds[k]} className={ok ? "is-ok" : ""}>
                <svg viewBox="0 0 18 18" aria-hidden="true">
                  <circle cx="9" cy="9" r="8" />
                  <path d="M5.6 9.3l2.3 2.3 4.6-4.8" />
                </svg>
                <span>
                  {r.label}
                  <span className="sr-only">{ok ? " (đã đạt)" : " (chưa đạt)"}</span>
                </span>
              </li>
            );
          })}
        </ul>
        {error && (
          <p className="u404-msg is-on" aria-live="polite">
            {error}
          </p>
        )}
      </div>
    </div>
  );
}

type WakeButtonProps = { label: string; ready: boolean; busy: boolean };

/** #404's sleeping submit button. It stays clickable while asleep: a click then points at what is missing. */
export function WakeButton({ label, ready, busy }: WakeButtonProps) {
  return (
    <div className="ux u404">
      <button
        type="submit"
        className={`u404-go ${ready ? "is-awake" : ""} ${busy ? "is-busy" : ""}`}
        aria-busy={busy || undefined}
        disabled={busy}
      >
        <span>{label}</span>
        <i aria-hidden="true" />
      </button>
      <p className="u404-live" role="status">
        {busy ? "Đang gửi mã xác nhận" : ready ? "Sẵn sàng tạo tài khoản" : ""}
      </p>
    </div>
  );
}
