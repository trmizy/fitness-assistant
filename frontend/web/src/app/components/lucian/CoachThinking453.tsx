// Lucian UX/UI Prompt #453 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#453
// Lucian UX/UI Prompt #454 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#454
import { useEffect, useId, useRef, useState } from "react";
import "./CoachThinking453.css";

import {
  COACH_SLOW_NOTICE,
  headerText,
  railFillIndex,
  shouldRenderThinking,
  stepStates,
  thinkingPhase,
  type CoachThinking,
} from "./coachThinkingLogic";

const SPIN = 2400;
const ROW = 38; // px, matches --lx-think-row in the CSS

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(
    () => typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches,
  );
  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    if (!mq) return;
    const on = () => setReduced(mq.matches);
    on();
    mq.addEventListener?.("change", on);
    return () => mq.removeEventListener?.("change", on);
  }, []);
  return reduced;
}

export interface CoachThinking453Props {
  thinking: CoachThinking | undefined;
  /** True while this reply is the one currently being produced (session processing). A stored, never-finished one is hidden. */
  live: boolean;
}

/**
 * Header (#453): "Đang suy nghĩ…" with a sweeping light and a turning star; after the first token it crossfades to
 * "Đã suy nghĩ trong N giây", folds itself and stays re-openable. Body (#454): the REAL status events received so far as a
 * vertical step list. Not expandable until at least one step exists.
 */
export function CoachThinking453({ thinking, live }: CoachThinking453Props) {
  if (!shouldRenderThinking(thinking, live)) return null;
  return <CoachThinkingInner thinking={thinking} />;
}

function CoachThinkingInner({ thinking }: { thinking: CoachThinking }) {
  const panelId = useId();
  const reduced = usePrefersReducedMotion();
  const icRef = useRef<SVGSVGElement>(null);
  const [open, setOpen] = useState(false);

  const phase = thinkingPhase(thinking);
  const text = headerText(thinking) ?? "";
  const expandable = thinking.steps.length > 0;
  const states = stepStates(thinking);
  const fillPx = railFillIndex(thinking) * ROW;
  const trackPx = Math.max(0, thinking.steps.length - 1) * ROW;

  // Auto-fold when the answer arrives (or the request fails), as #453 folds itself when done; re-openable afterwards.
  const prevPhase = useRef(phase);
  useEffect(() => {
    if (prevPhase.current === "running" && phase !== "running") setOpen(false);
    prevPhase.current = phase;
  }, [phase]);
  useEffect(() => {
    if (!expandable) setOpen(false);
  }, [expandable]);

  // The star turns and breathes while running; when it stops it eases to the nearest quarter turn (#453's settle).
  useEffect(() => {
    const ic = icRef.current;
    if (!ic || phase !== "running" || reduced || !ic.animate) return;
    ic.getAnimations?.().forEach((a) => a.cancel());
    const spin = ic.animate(
      [
        { transform: "rotate(0deg) scale(1)" },
        { transform: "rotate(180deg) scale(.78)" },
        { transform: "rotate(360deg) scale(1)" },
      ],
      { duration: SPIN, iterations: Infinity },
    );
    return () => {
      const p = (((spin.currentTime as number) || 0) % SPIN) / SPIN;
      const deg = p * 360;
      const s = p < 0.5 ? 1 - 0.44 * p : 0.78 + 0.44 * (p - 0.5);
      spin.cancel();
      if (!ic.isConnected) return;
      ic.animate(
        [
          { transform: `rotate(${deg}deg) scale(${s})` },
          { transform: `rotate(${Math.ceil((deg + 25) / 90) * 90}deg) scale(1)` },
        ],
        { duration: 750, easing: "cubic-bezier(.3,1.45,.5,1)", fill: "forwards" },
      );
    };
  }, [phase, reduced]);

  const toggle = () => setOpen((v) => !v);

  return (
    <div className={`lx-think is-${phase}`}>
      <button
        type="button"
        className="lx-think-h"
        disabled={!expandable}
        aria-expanded={expandable ? open : undefined}
        aria-controls={expandable ? panelId : undefined}
        onClick={toggle}
        onKeyDown={(e) => {
          // Escape folds the steps first (as #453); stopping it here keeps it from also closing the whole panel.
          if (e.key === "Escape" && open) {
            e.preventDefault();
            e.stopPropagation();
            setOpen(false);
          }
        }}
      >
        <span className="lx-think-ic" aria-hidden="true">
          <svg ref={icRef} viewBox="0 0 24 24">
            <path d="M12 1.6c.8 5.3 5.1 9.6 10.4 10.4-5.3.8-9.6 5.1-10.4 10.4C11.2 17.1 6.9 12.8 1.6 12 6.9 11.2 11.2 6.9 12 1.6Z" />
          </svg>
        </span>
        <span className="lx-think-tx">
          <span className="lx-think-a" aria-hidden={phase !== "running"}>
            Đang suy nghĩ…
          </span>
          {/* While running the done text is a hidden placeholder, so the header keeps one width when it crossfades. */}
          <span className="lx-think-b" aria-hidden={phase !== "done"}>
            {phase === "done" ? text : "Đã suy nghĩ trong 00 giây"}
          </span>
          <span className="lx-think-c" aria-hidden={phase !== "failed"}>
            {phase === "failed" ? text : ""}
          </span>
        </span>
        {expandable && (
          <svg className="lx-think-cv" viewBox="0 0 24 24" aria-hidden="true">
            <path d="m9.5 6 6 6-6 6" />
          </svg>
        )}
      </button>
      {phase === "running" && thinking.slowNotice && (
        <p className="lx-think-slow" role="status">
          {COACH_SLOW_NOTICE}
        </p>
      )}
      {expandable && (
        <div className="lx-think-pn" id={panelId}>
          <div className="lx-think-in">
            <div className="lx-think-card">
              <ol className="lx-think-l" aria-label="Các bước xử lý của AI Coach">
                {trackPx > 0 && (
                  <i className="lx-think-tr" aria-hidden="true" style={{ height: trackPx }}>
                    <i style={{ height: fillPx }} />
                  </i>
                )}
                {thinking.steps.map((label, i) => (
                  <li
                    key={label}
                    className="lx-think-s"
                    data-s={states[i]}
                    aria-current={states[i] === "run" ? "step" : undefined}
                  >
                    <span className="lx-think-sic" aria-hidden="true">
                      <i className="lx-think-d" />
                      <i className="lx-think-sp" />
                      <span className="lx-think-ck">
                        <svg viewBox="0 0 24 24">
                          <path d="m6 12.5 4 4 8-9" />
                        </svg>
                      </span>
                    </span>
                    <span className="lx-think-t">{label}</span>
                  </li>
                ))}
              </ol>
            </div>
          </div>
        </div>
      )}
      <p className="lx-think-live" role="status">
        {phase === "running" ? "Đang suy nghĩ" : text}
      </p>
    </div>
  );
}
