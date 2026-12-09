// Lucian UX/UI Prompt #406 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#406
//
// Six-box verification code, ported from the Lucian element "Verification code": digits pop into
// their boxes and the cursor moves on, a paste fills all six, Backspace/arrow keys move between
// boxes. When the sixth digit lands the code is sent to `onComplete` (the real server check): the
// boxes wave while it runs, a wrong code shakes + clears them, the right one draws the six boxes
// together into one check. Styles: lucian-406.css.
import { useEffect, useRef, useState, type CSSProperties } from "react";
import "./lucian-tokens.css";
import "./lucian-406.css";

export type CodeCheckResult = { ok: true } | { ok: false; message: string };

type Props = {
  onComplete: (code: string) => Promise<CodeCheckResult>;
  /** Change it to empty the boxes (e.g. after "Gửi lại mã"). */
  resetKey?: number;
  autoFocus?: boolean;
};

const EMPTY = ["", "", "", "", "", ""];

export function VerificationCodeInput({ onComplete, resetKey = 0, autoFocus = true }: Props) {
  const [vals, setVals] = useState<string[]>(EMPTY);
  // A digit's glyph is re-keyed when it should pop, so its CSS animation replays.
  const [pops, setPops] = useState<number[]>([0, 0, 0, 0, 0, 0]);
  const [cur, setCur] = useState<number>(-1);
  const [phase, setPhase] = useState<"idle" | "busy" | "err" | "merge">("idle");
  const [shake, setShake] = useState(false);
  const [message, setMessage] = useState("");
  const ins = useRef<(HTMLInputElement | null)[]>([]);
  const alive = useRef(true);
  const busy = phase === "busy" || phase === "merge";

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    setVals(EMPTY);
    setPhase("idle");
    setMessage("");
    if (autoFocus) focusBox(0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetKey]);

  const focusBox = (j: number) => {
    setCur(j);
    if (j >= 0) ins.current[j]?.focus({ preventScroll: true });
  };

  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const reduced = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const check = async (code: string) => {
    setPhase("busy");
    setMessage("");
    const started = performance.now();
    let result: CodeCheckResult;
    try {
      result = await onComplete(code);
    } catch {
      result = { ok: false, message: "Không xác minh được mã. Vui lòng thử lại." };
    }
    // Let the wave be seen even when the server answers instantly (the element waits 700ms).
    const hold = (reduced() ? 200 : 700) - (performance.now() - started);
    if (hold > 0) await wait(hold);
    if (!alive.current) return;
    if (result.ok) {
      setPhase("merge");
      return;
    }
    setPhase("err");
    setMessage(result.message);
    setShake(false);
    requestAnimationFrame(() => setShake(true));
    await wait(reduced() ? 300 : 700);
    if (!alive.current) return;
    setVals(EMPTY);
    setPhase("idle");
    focusBox(0);
  };

  const fill = (i: number, text: string) => {
    const ds = text.replace(/\D/g, "").split("");
    if (!ds.length) return;
    const start = ds.length >= 6 ? 0 : i;
    const next = [...vals];
    const changed: number[] = [];
    ds.forEach((c, j) => {
      if (start + j < 6) {
        next[start + j] = c;
        changed.push(start + j);
      }
    });
    setVals(next);
    setPops((p) => p.map((n, j) => (changed.includes(j) ? n + 1 : n)));
    if (phase === "err") setPhase("idle");
    setMessage("");
    const empty = next.indexOf("");
    if (empty < 0) {
      setCur(-1);
      ins.current[5]?.blur();
      void check(next.join(""));
    } else {
      focusBox(Math.max(empty, Math.min(5, start + ds.length)));
    }
  };

  const live = phase === "busy" ? "Đang kiểm tra mã" : phase === "merge" ? "Đã xác minh" : phase === "err" ? message : "";

  return (
    <div className="ux u406">
      <div className="u406-wrap">
        <div
          className={`u406-row ${phase === "busy" ? "is-busy" : ""} ${phase === "err" ? "is-err" : ""} ${phase === "merge" ? "is-merge" : ""} ${shake ? "is-shake" : ""}`}
          role="group"
          aria-label="Mã xác nhận 6 chữ số"
          onAnimationEnd={(e) => {
            if (e.target === e.currentTarget) setShake(false);
          }}
        >
          {vals.map((v, k) => (
            <div
              key={k}
              className={`u406-b ${v ? "is-fill" : ""} ${cur === k ? "is-cur" : ""}`}
              style={{ "--i": k, "--mx": `${(2.5 - k) * 50}px`, "--d": Math.abs(2.5 - k) * 2 } as CSSProperties}
            >
              <input
                ref={(el) => {
                  ins.current[k] = el;
                }}
                id={k === 0 ? "register-otp" : undefined}
                className="u406-in"
                inputMode="numeric"
                pattern="[0-9]*"
                autoComplete={k ? "off" : "one-time-code"}
                aria-label={`Chữ số ${k + 1}`}
                value={v}
                readOnly={busy}
                onFocus={() => setCur(k)}
                onBlur={() => setCur((c) => (c === k ? -1 : c))}
                onChange={(e) => {
                  if (busy) return;
                  const raw = e.target.value.replace(/\D/g, "");
                  const old = vals[k];
                  if (!raw) {
                    setVals((s) => s.map((x, j) => (j === k ? "" : x)));
                    return;
                  }
                  let add = raw;
                  if (old && raw.length > 1) add = raw.indexOf(old) === 0 ? raw.slice(old.length) : raw.slice(0, raw.length - old.length) || raw;
                  fill(k, add);
                }}
                onPaste={(e) => {
                  const t = e.clipboardData?.getData("text");
                  if (!t) return;
                  e.preventDefault();
                  if (!busy) fill(k, t);
                }}
                onKeyDown={(e) => {
                  if (busy) return;
                  if (e.key === "Backspace") {
                    e.preventDefault();
                    if (vals[k]) {
                      setVals((s) => s.map((x, j) => (j === k ? "" : x)));
                      focusBox(k);
                    } else if (k > 0) {
                      setVals((s) => s.map((x, j) => (j === k - 1 ? "" : x)));
                      focusBox(k - 1);
                    }
                  } else if (e.key === "ArrowLeft" && k > 0) {
                    e.preventDefault();
                    focusBox(k - 1);
                  } else if (e.key === "ArrowRight" && k < 5) {
                    e.preventDefault();
                    focusBox(k + 1);
                  }
                }}
              />
              <span key={pops[k]} className={`u406-g ${v && pops[k] ? "is-pop" : ""}`} aria-hidden="true">
                {v}
              </span>
            </div>
          ))}
        </div>
        <svg className="u406-ck" viewBox="0 0 60 60" aria-hidden="true">
          <circle cx="30" cy="30" r="30" />
          <path d="M18 30.5l8 8L42.5 22" />
        </svg>
      </div>
      <p className={`u406-msg ${message ? "is-on" : ""}`}>{message}</p>
      <p className="u406-live" role="status">{live}</p>
    </div>
  );
}
