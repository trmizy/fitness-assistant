/* Lucian UX/UI Prompt #440 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#440 */
import type { CSSProperties, ReactNode } from "react";
import "./CoachSessions440.css";

const stagger = (i: number) => ({ "--i": i }) as CSSProperties;

/** Row stagger index: capped so a long list never waits more than ~0.5 s. */
export const rowStagger = (index: number) => stagger(Math.min(index, 8));

export interface CoachSessionsEmptyProps {
  icon: ReactNode;
  title: string;
  hint: string;
  /** Starter questions; pressing one starts a new chat with it. */
  suggestions: string[];
  onAsk: (text: string) => void;
}

/** First-run empty state for the conversation list (Lucian #440, adapted). */
export function CoachSessionsEmpty440({ icon, title, hint, suggestions, onAsk }: CoachSessionsEmptyProps) {
  return (
    <div className="lx-empty">
      <div className="lx-empty-il" aria-hidden="true" style={stagger(0)}>
        <span className="lx-empty-sh" />
        <span className="lx-empty-ic">{icon}</span>
      </div>
      <b className="lx-empty-h" style={stagger(1)}>
        {title}
      </b>
      <p className="lx-empty-p" style={stagger(2)}>
        {hint}
      </p>
      {suggestions.length > 0 && (
        <div className="lx-empty-chips" style={stagger(3)}>
          {suggestions.map((s) => (
            <button key={s} type="button" className="lx-chip" onClick={() => onAsk(s)}>
              {s}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
