/* Lucian UX/UI Prompt #054 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#054 */
/* Lucian UX/UI Prompt #058 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#058 */
/* Lucian UX/UI Prompt #044 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#044 */
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { PtDisclosure044 } from "./PtDisclosure044";
import type { PtCardModel, PtCardStat } from "./ptCardModel";
import "./PtProfileCard054.css";

const prefersReducedMotion = (): boolean =>
  typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** True once the element has been on screen (>= 25% visible) for the first time. Immediately true under reduced motion or without IntersectionObserver. */
function useAppearedOnce(ref: React.RefObject<HTMLElement | null>): boolean {
  const [appeared, setAppeared] = useState(() => prefersReducedMotion() || typeof IntersectionObserver === "undefined");
  useEffect(() => {
    if (appeared) return;
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver(entries => {
      if (entries.some(e => e.isIntersecting)) {
        setAppeared(true);
        io.disconnect();
      }
    }, { threshold: 0.25 });
    io.observe(el);
    return () => io.disconnect();
  }, [appeared, ref]);
  return appeared;
}

/** Odometer from #054: every digit is a 0-9 column that slides to its value (--d), non-digits stay put. Columns rest on 0 until `active`. */
function RollingNumber054({ text, active, className = "" }: { text: string; active: boolean; className?: string }) {
  return (
    <span className={`lx-od ${className}`.trim()}>
      <span className="lx-sr">{text}</span>
      {text.split("").map((ch, i) =>
        ch >= "0" && ch <= "9" ? (
          <span key={i} className="lx-od-col" aria-hidden="true" style={{ "--d": active ? ch : "0" } as CSSProperties}>
            {[0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(n => <span key={n}>{n}</span>)}
          </span>
        ) : (
          <span key={i} aria-hidden="true">{ch}</span>
        ),
      )}
    </span>
  );
}

/** Ring from #058 (48-box, r=20, pathLength 100, stroke 4, round cap), filled by --p; the number inside rolls (#054). */
function CompatibilityRing058({ value, active }: { value: number; active: boolean }) {
  return (
    <div className="lx-ring-wrap">
      <div className="lx-ring" role="img" aria-label={`Mức phù hợp ${value}/100`} style={{ "--p": active ? value / 100 : 0 } as CSSProperties}>
        <svg viewBox="0 0 48 48" aria-hidden="true">
          <circle className="t" cx="24" cy="24" r="20" />
          <circle className="p" cx="24" cy="24" r="20" pathLength={100} />
        </svg>
        <span className="lx-ring-n" aria-hidden="true"><RollingNumber054 text={String(value)} active={active} /></span>
      </div>
      <span className="lx-ring-cap" aria-hidden="true">Phù hợp</span>
    </div>
  );
}

function Stat({ stat, active }: { stat: PtCardStat; active: boolean }) {
  return (
    <div className="lx-stat">
      <span className="lx-stat-v">
        {stat.kind === "rolling" ? (
          <>
            {stat.prefix && <span>{stat.prefix}</span>}
            <RollingNumber054 text={stat.text} active={active} />
            {stat.suffix && <span className="lx-stat-u">{stat.suffix}</span>}
          </>
        ) : (
          <span>{stat.prefix}{stat.text}{stat.suffix}</span>
        )}
      </span>
      <span className="lx-stat-l">{stat.label}</span>
    </div>
  );
}

/**
 * PT recommendation card in the style of Lucian #054 (profile card: gradient cover, ringed avatar, odometer stats), with the
 * compatibility ring of #058 and the #044 accordion for the reasons. #054's follow button, "recent posts" and "similar people"
 * panes are not used (no data behind them). Avatar and action come in as slots so the Link / choose handler stay in the caller.
 */
export function PtProfileCard054({ model, avatar, action, hint }: { model: PtCardModel; avatar: ReactNode; action: ReactNode; hint?: ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  const appeared = useAppearedOnce(ref);
  const r = model.reasons;
  return (
    <article ref={ref} className={`lx-ptc-card${appeared ? " is-in" : ""}`} aria-label={`${model.rankLabel} ${model.name}`}>
      <div className="lx-ptc-cover">
        <span className="lx-ptc-cover-fx" aria-hidden="true"><i /><i /></span>
        <span className="lx-ptc-rank" aria-label={`Xếp hạng ${model.rankLabel.slice(1)}`}>{model.rankLabel}</span>
      </div>
      <div className="lx-ptc-head">
        <span className="lx-ptc-av"><span className="lx-ptc-av-in">{avatar}</span></span>
        {model.compatibility != null && <CompatibilityRing058 value={model.compatibility} active={appeared} />}
      </div>
      <div className="lx-ptc-body">
        <h3 className="lx-ptc-name">{model.name}</h3>
        {model.isSynthetic && <p className="lx-ptc-demo">Dữ liệu demo · Kết quả synthetic</p>}
        {model.specialties.length > 0 && <ul className="lx-chips" aria-label="Chuyên môn">{model.specialties.map((s, i) => <li key={i}>{s}</li>)}</ul>}
        {model.stats.length > 0 && <div className="lx-stats">{model.stats.map(s => <Stat key={s.key} stat={s} active={appeared} />)}</div>}
        {model.dayLabels.length > 0 && <div className="lx-days"><span className="lx-sub">Lịch</span><ul aria-label="Ngày có lịch">{model.dayLabels.map((d, i) => <li key={i}>{d}</li>)}</ul></div>}
        {model.locationLabel && (
          <p className="lx-loc">
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 14.2s4.6-4.1 4.6-7.7a4.6 4.6 0 1 0-9.2 0c0 3.6 4.6 7.7 4.6 7.7z" /><circle cx="8" cy="6.5" r="1.7" /></svg>
            <span>{model.locationLabel}</span>
          </p>
        )}
        {model.packages.length > 0 && (
          <div className="lx-pk">
            <span className="lx-sub">Gói dịch vụ</span>
            <ul>{model.packages.map(p => (
              <li key={p.id}>
                <span className="lx-pk-main"><b>{p.name}</b>{p.meta && <small>{p.meta}</small>}</span>
                {p.price && <span className="lx-pk-price">{p.price}</span>}
              </li>
            ))}</ul>
          </div>
        )}
        {r && (
          <PtDisclosure044 title="Lý do và bằng chứng">
            {r.why.length > 0 && <ul className="lx-why">{r.why.map((w, i) => <li key={i}>{w}</li>)}</ul>}
            {r.uncertainty.length > 0 && (
              <div className="lx-note"><p>Lưu ý:</p><ul>{r.uncertainty.map((u, i) => <li key={i}>{u}</li>)}</ul></div>
            )}
            {r.history && <div className="lx-hist">{r.history.lines.map((l, i) => <p key={i}>{l}</p>)}{r.history.note && <p>{r.history.note}</p>}</div>}
            {r.certificates.map((cert, i) => <p className="lx-cert" key={i}>{cert}</p>)}
            {r.days.map((d, i) => <div className="lx-day" key={i}><strong>{d.title}</strong>{d.lines.map((l, j) => <p key={j}>{l}</p>)}</div>)}
          </PtDisclosure044>
        )}
        <div className="lx-ptc-act">{action}</div>
        {hint}
      </div>
    </article>
  );
}
