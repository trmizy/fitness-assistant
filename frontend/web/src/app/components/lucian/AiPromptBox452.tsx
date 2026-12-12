/* Lucian UX/UI Prompt #452 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#452 */
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import "./AiPromptBox452.css";

const LH = 24;
const MAX = 4 * LH;

const reducedMotion = () => typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

export interface AiPromptBox452Props {
  value: string;
  onChange: (value: string) => void;
  /** Called on Enter / send click when there is something to send. The parent decides what "send" means. */
  onSubmit: () => void;
  /** True when there is something sendable (typed text or a staged attachment). */
  canSend: boolean;
  /** The reply is being generated: glow runs, arrow morphs into a square, the button is inert (there is no real stop). */
  busy: boolean;
  /** When `busy` ends, say it failed instead of "done" (and skip the done bump). */
  failed?: boolean;
  /** Typing is blocked (the old composer disabled its input while the AI was answering). Keeps focus, unlike `disabled`. */
  readOnly?: boolean;
  placeholder: string;
  onFocus?: () => void;
  onAttach: () => void;
  attachDisabled?: boolean;
  attachLabel?: string;
  sendLabel?: string;
  busyLabel?: string;
  doneText?: string;
  failedText?: string;
}

export function AiPromptBox452({
  value,
  onChange,
  onSubmit,
  canSend,
  busy,
  failed = false,
  readOnly = false,
  placeholder,
  onFocus,
  onAttach,
  attachDisabled = false,
  attachLabel = "Thêm ảnh",
  sendLabel = "Gửi tin nhắn",
  busyLabel = "Đang trả lời…",
  doneText = "Đã trả lời xong",
  failedText = "Gửi không thành công",
}: AiPromptBox452Props) {
  const boxRef = useRef<HTMLDivElement>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const sendRef = useRef<HTMLButtonElement>(null);
  const flyHostRef = useRef<HTMLDivElement>(null);
  const animsRef = useRef<Set<Animation>>(new Set());
  const bumpRef = useRef<Animation | null>(null);
  const prevBusy = useRef(busy);
  const prevCan = useRef(canSend);
  const [live, setLive] = useState("");

  function bump(k: number) {
    const send = sendRef.current;
    if (reducedMotion() || !send?.animate) return;
    bumpRef.current?.cancel();
    bumpRef.current = send.animate(
      [{ transform: "scale(1)" }, { transform: `scale(${k})`, offset: 0.35 }, { transform: "scale(1.06)", offset: 0.7 }, { transform: "scale(1)" }],
      { duration: 460, easing: "ease-out" },
    );
  }

  // Grows the textarea line by line (min 1, max 4 lines, then scroll), with the source's measure-and-restore trick.
  function grow() {
    const ta = taRef.current;
    if (!ta) return;
    const h0 = ta.offsetHeight;
    ta.style.transition = "none";
    ta.style.height = "0px";
    const sh = ta.scrollHeight;
    const h = Math.max(LH, Math.min(MAX, sh));
    ta.style.height = `${h0}px`;
    void ta.offsetHeight;
    ta.style.transition = "";
    ta.style.height = `${h}px`;
    ta.style.overflowY = sh > MAX ? "auto" : "hidden";
  }

  useLayoutEffect(grow, [value]);

  // Re-measure when the column gets wider/narrower (rotation, panel resize), not on the height transition itself.
  useEffect(() => {
    const ta = taRef.current;
    if (!ta || typeof ResizeObserver === "undefined") return;
    let w = ta.clientWidth;
    const ro = new ResizeObserver(() => {
      if (ta.clientWidth !== w) {
        w = ta.clientWidth;
        grow();
      }
    });
    ro.observe(ta);
    return () => ro.disconnect();
  }, []);

  // The send button wakes (bump) when text appears.
  useEffect(() => {
    if (canSend && !prevCan.current && !busy) bump(0.86);
    prevCan.current = canSend;
  }, [canSend, busy]);

  // Generating state is driven by the real `busy`: bump on start, bump + announcement when it returns to idle.
  useEffect(() => {
    const was = prevBusy.current;
    prevBusy.current = busy;
    if (busy && !was) {
      bump(0.82);
      setLive(busyLabel);
    } else if (!busy && was) {
      if (!failed) bump(0.9);
      setLive(failed ? failedText : doneText);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [busy]);

  useEffect(() => {
    const anims = animsRef.current;
    return () => {
      bumpRef.current?.cancel();
      anims.forEach((a) => a.cancel());
      anims.clear();
      flyHostRef.current?.replaceChildren();
    };
  }, []);

  // The typed text flies up and fades (420ms, blur) as it is sent.
  function fly(text: string) {
    const host = flyHostRef.current;
    const ta = taRef.current;
    const box = boxRef.current;
    if (reducedMotion() || !host || !ta || !box || !ta.animate) return;
    const f = document.createElement("div");
    f.className = "lx-prompt-fly";
    f.textContent = text;
    f.style.left = `${box.offsetLeft + ta.offsetLeft}px`;
    f.style.top = `${box.offsetTop + ta.offsetTop}px`;
    f.style.width = `${ta.clientWidth}px`;
    host.appendChild(f);
    const a = f.animate(
      [
        { opacity: 1, transform: "none", filter: "blur(0)" },
        { opacity: 0, transform: "translateY(-22px) scale(.97)", filter: "blur(3px)" },
      ],
      { duration: 420, easing: "cubic-bezier(.3,.6,.3,1)", fill: "forwards" },
    );
    animsRef.current.add(a);
    a.onfinish = () => {
      animsRef.current.delete(a);
      f.remove();
    };
  }

  function submit() {
    if (busy || !canSend) return;
    if (value.trim()) fly(value);
    onSubmit();
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      submit();
    }
  }

  function onBoxMouseDown(e: MouseEvent<HTMLDivElement>) {
    if (e.target === boxRef.current) {
      e.preventDefault();
      taRef.current?.focus({ preventScroll: true });
    }
  }

  return (
    <div className={`lx-prompt${busy ? " is-gen" : ""}`}>
      <div className="lx-prompt-box" ref={boxRef} onMouseDown={onBoxMouseDown}>
        <i className="lx-prompt-glow" aria-hidden="true" />
        <textarea
          ref={taRef}
          className="lx-prompt-ta"
          rows={1}
          value={value}
          readOnly={readOnly}
          aria-label={placeholder}
          placeholder={placeholder}
          spellCheck={false}
          enterKeyHint="send"
          onChange={(e) => onChange(e.target.value)}
          onFocus={onFocus}
          onKeyDown={onKeyDown}
        />
        <div className="lx-prompt-bar">
          <button type="button" className="lx-prompt-add" aria-label={attachLabel} disabled={attachDisabled} onClick={onAttach}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M12 5v14M5 12h14" />
            </svg>
          </button>
          <button
            type="button"
            ref={sendRef}
            className="lx-prompt-send"
            aria-label={busy ? busyLabel : sendLabel}
            aria-disabled={busy || !canSend ? "true" : "false"}
            onClick={submit}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M12 19V5.5M6 11l6-6 6 6" />
            </svg>
            <i className="lx-prompt-sq" aria-hidden="true" />
          </button>
        </div>
      </div>
      <div className="lx-prompt-fly-host" ref={flyHostRef} aria-hidden="true" />
      <p className="lx-prompt-live" role="status">
        {live}
      </p>
    </div>
  );
}
