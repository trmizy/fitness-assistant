import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { Link, useLocation, type LinkProps } from "react-router";
import { ArrowRightIcon as ArrowRight } from "@phosphor-icons/react";
import "./auth-motion.css";

/** Stagger slot for a `.t-stagger-line` (see auth-motion.css): `{...reveal(2)}`. */
export const reveal = (i: number) => ({
  className: "t-stagger-line",
  style: { "--i": i } as CSSProperties,
});

/**
 * Shared shell for the two auth screens (login / register): a gym photo behind a dark scrim,
 * one glass card on top, split into the form and a green "welcome" panel with a slanted edge.
 * The panel carries the switch to the other screen; login keeps it on the right, register on
 * the left, so going from one to the other reads as the panel sliding across.
 *
 * Below lg the welcome panel is hidden — each page keeps its own one-line "Đã có / Chưa có tài
 * khoản?" link under the form, which is the same switch in less space.
 *
 * Photo: public/auth/gym-bg.webp (Unsplash, see public/auth/ATTRIBUTION.txt).
 */
/** Inputs on the glass card: a touch more opaque than elsewhere so the photo never shows through the text. */
export const authInputClass =
  "w-full px-4 py-3 border border-zinc-700/70 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-green-500/50 focus:border-green-500/60 bg-zinc-900/70 text-zinc-100 placeholder-zinc-500 transition-all";

export const authPrimaryButtonClass =
  "flex-1 w-full bg-green-500 hover:bg-green-400 disabled:opacity-50 disabled:cursor-not-allowed text-black font-bold py-3 rounded-xl transition-all flex items-center justify-center gap-2 shadow-lg shadow-green-500/25 hover:shadow-green-500/40";

/**
 * Link between the two auth screens. `viewTransition` runs the route change inside the browser's
 * View Transitions API: the welcome panel (view-transition-name auth-panel) slides from one side of
 * the card to the other and the form slides the opposite way (see auth-motion.css). The state flag
 * tells the next screen to skip its entrance animation, which would otherwise start from an empty
 * card in the transition's "new" snapshot. Browsers without the API just navigate.
 */
export function AuthSwitchLink(props: Omit<LinkProps, "viewTransition" | "state">) {
  return <Link {...props} viewTransition state={{ authSlide: true }} />;
}

type WelcomePanel = {
  title: ReactNode;
  text: string;
  /** Optional short list (icon + text) under the text. */
  items?: { icon: React.ElementType; title: string; text?: string }[];
  switchPrompt: string;
  switchLabel: string;
  switchTo: string;
};

type AuthGlassShellProps = {
  panelSide: "left" | "right";
  panel: WelcomePanel;
  children: ReactNode;
};

export function AuthGlassShell({ panelSide, panel, children }: AuthGlassShellProps) {
  const panelLeft = panelSide === "left";
  const location = useLocation();
  // Arrived by the login <-> register switch: the slide is the transition, so no entrance replay.
  const slidIn = !!(location.state as { authSlide?: boolean } | null)?.authSlide;
  // Entrance: flip .is-shown on the frame after first paint so the CSS transitions run.
  const [shown, setShown] = useState(slidIn);
  useEffect(() => {
    if (shown) return;
    const id = requestAnimationFrame(() => requestAnimationFrame(() => setShown(true)));
    return () => cancelAnimationFrame(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Warm the other screen's lazy chunk, so the first slide doesn't wait on the network.
  useEffect(() => {
    if (panelLeft) void import("../../pages/auth/LoginPage");
    else void import("../../pages/auth/RegisterPage");
  }, [panelLeft]);
  // The panel's lines follow the form's first few.
  const p = (i: number) => reveal(3 + i);

  return (
    <div className={`auth-shell ${shown ? "is-shown" : ""} relative min-h-screen flex items-stretch sm:items-center justify-center p-0 sm:p-6 overflow-hidden bg-zinc-950`}>
      {/* Photo + scrim. Decorative, so alt="" and aria-hidden. The scrim is a fixed dark tint in
          both themes: the photo is a dark gym, and the light theme only lightens the card. */}
      <div aria-hidden="true" className="absolute inset-0 pointer-events-none">
        <img
          src="/auth/gym-bg.webp"
          alt=""
          width={1600}
          height={1067}
          decoding="async"
          {...({ fetchpriority: "high" } as Record<string, string>)}
          className="auth-photo absolute inset-0 h-full w-full object-cover"
        />
        <div className="absolute inset-0 bg-black/60" />
        <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_top_left,rgba(34,197,94,0.18),transparent_55%)]" />
      </div>

      <div
        className={`auth-card glass-panel relative w-full max-w-5xl grid overflow-hidden !border-0 sm:!border sm:rounded-3xl ${
          panelLeft ? "lg:grid-cols-[1fr_1.15fr]" : "lg:grid-cols-[1.15fr_1fr]"
        }`}
      >
        {/* ── Form side ── */}
        <div
          className={`auth-vt-form relative z-10 flex flex-col justify-center px-6 py-10 sm:px-12 sm:py-12 ${
            panelLeft ? "lg:order-2" : ""
          }`}
        >
          {children}
        </div>

        {/* ── Welcome panel (lg+) — slanted edge faces the form ── */}
        <aside
          className={`auth-vt-panel on-media relative hidden lg:flex text-white bg-gradient-to-br from-emerald-700 via-green-800 to-emerald-950 ${
            panelLeft
              ? "lg:order-1 pl-12 pr-24 [clip-path:polygon(0_0,100%_0,82%_100%,0_100%)]"
              : "pl-24 pr-12 [clip-path:polygon(18%_0,100%_0,100%_100%,0_100%)]"
          }`}
        >
          <div aria-hidden="true" className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_80%_10%,rgba(255,255,255,0.14),transparent_45%)]" />

          {/* Content is its own transition layer (auth-panel-content), so during the slide the green
              ground moves on its own while the old words fade out and the new ones fade in. */}
          <div className="auth-vt-panel-content relative flex flex-1 flex-col justify-center gap-8">
          <div className="relative">
            <h2 className={`${p(0).className} text-3xl font-bold leading-tight text-white`} style={p(0).style}>{panel.title}</h2>
            <p className={`${p(1).className} mt-3 text-sm leading-relaxed text-zinc-200`} style={p(1).style}>{panel.text}</p>
          </div>

          {panel.items && (
            <ul className="relative space-y-3">
              {panel.items.map((item, i) => (
                <li key={item.title} className={`${p(2 + i).className} flex items-start gap-3`} style={p(2 + i).style}>
                  <span className="mt-0.5 flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-lg bg-white/15 ring-1 ring-white/20">
                    <item.icon aria-hidden="true" className="h-4 w-4 text-white" />
                  </span>
                  <span className="text-sm leading-snug">
                    <span className="block font-semibold text-white">{item.title}</span>
                    {item.text && <span className="block text-zinc-200">{item.text}</span>}
                  </span>
                </li>
              ))}
            </ul>
          )}

          <div className={`${p(6).className} relative`} style={p(6).style}>
            <p className="text-sm text-zinc-200">{panel.switchPrompt}</p>
            <AuthSwitchLink
              to={panel.switchTo}
              className="mt-3 inline-flex items-center gap-2 rounded-full border border-white/70 px-6 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-white hover:text-emerald-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
            >
              {panel.switchLabel}
              <ArrowRight aria-hidden="true" className="h-4 w-4" />
            </AuthSwitchLink>
          </div>
          </div>
        </aside>
      </div>
    </div>
  );
}
