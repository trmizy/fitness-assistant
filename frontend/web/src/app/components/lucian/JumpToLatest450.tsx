/* Lucian UX/UI Prompt #450 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#450 */
import { useCallback, useEffect, useRef, useState } from "react";
import "./JumpToLatest450.css";

import { isAwayFromLatest, readingProgress } from "./coachScrollMath";

const reducedMotion = () => typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

export interface JumpToLatest450Props {
  /** The scrolling message list. Null until it mounts. */
  scroller: HTMLElement | null;
  /** Scroll the list to the latest message (smooth unless the user asked for less motion). */
  onJump: (behavior: ScrollBehavior) => void;
  /** Changes whenever content is added, so the position is re-read even without a scroll event. */
  watch?: unknown;
  label?: string;
}

export function JumpToLatest450({ scroller, onJump, watch, label = "Xuống tin nhắn mới nhất" }: JumpToLatest450Props) {
  const btnRef = useRef<HTMLButtonElement>(null);
  const [away, setAway] = useState(false);
  // The source's is-hide: after a jump it stays tucked away until the list settles at the end.
  const [tucked, setTucked] = useState(false);
  const jumping = useRef(false);
  const genRef = useRef(0);
  const timers = useRef<number[]>([]);

  const setP = useCallback((v: number, ms = 800) => {
    const b = btnRef.current;
    if (!b) return;
    b.style.setProperty("--pd", `${ms}ms`);
    b.style.setProperty("--p", v.toFixed(3));
  }, []);

  const read = useCallback(() => {
    if (!scroller) return;
    const { scrollTop, scrollHeight, clientHeight } = scroller;
    if (!jumping.current) {
      setP(readingProgress(scrollTop, scrollHeight, clientHeight));
      setAway(isAwayFromLatest(scrollTop, scrollHeight, clientHeight));
    }
  }, [scroller, setP]);

  useEffect(() => {
    if (!scroller) return;
    read();
    scroller.addEventListener("scroll", read, { passive: true });
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(read) : null;
    ro?.observe(scroller);
    return () => {
      scroller.removeEventListener("scroll", read);
      ro?.disconnect();
    };
  }, [scroller, read]);

  // Content changed (a message arrived / the thread switched) without the user scrolling.
  useEffect(() => {
    read();
  }, [watch, read]);

  useEffect(
    () => () => {
      timers.current.forEach((t) => window.clearTimeout(t));
    },
    [],
  );

  function later(fn: () => void, ms: number) {
    const g = genRef.current;
    timers.current.push(
      window.setTimeout(() => {
        if (g === genRef.current) fn();
      }, ms),
    );
  }

  function jump() {
    const b = btnRef.current;
    if (!b) return;
    const rm = reducedMotion();
    genRef.current += 1;
    jumping.current = true;
    b.classList.remove("is-fly");
    void b.offsetWidth;
    b.classList.add("is-fly");
    setP(1, rm ? 1 : 700);
    onJump(rm ? "auto" : "smooth");
    // The keyboard user pressed the button that is about to tuck away: hand focus to the composer.
    if (document.activeElement === b) b.closest<HTMLElement>(".lx-chat")?.querySelector<HTMLElement>("textarea.lx-prompt-ta")?.focus({ preventScroll: true });
    later(() => setTucked(true), rm ? 300 : 850);
    later(() => {
      b.classList.remove("is-fly");
      jumping.current = false;
      setTucked(false);
      read();
    }, rm ? 600 : 1500);
  }

  return (
    <button ref={btnRef} type="button" className={`lx-jump${away && !tucked ? " is-on" : ""}`} onClick={jump} aria-label={label}>
      <svg className="rg" viewBox="0 0 44 44" aria-hidden="true">
        <circle className="tr" cx="22" cy="22" r="19.5" />
        <circle className="pr" cx="22" cy="22" r="19.5" />
      </svg>
      <svg className="ar" viewBox="0 0 18 18" aria-hidden="true">
        <path d="M9 3.5V14M4.5 10 9 14.5 13.5 10" />
      </svg>
    </button>
  );
}
