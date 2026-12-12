/* Lucian UX/UI Prompt #450 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#450 */
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import "./CoachFabMorph450.css";

/** How long the close morph (card .6s spring) takes before the panel content may unmount / the FAB may hide. */
export const COACH_FAB_CLOSE_MS = 700;

const reducedMotion = () => typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

/**
 * True while `active`, and for `ms` after it turns false (the close animation). Lets a caller keep something mounted
 * until the morph back into the round button has finished. With reduced motion the extra time is skipped.
 */
export function useLinger(active: boolean, ms: number): boolean {
  const [hold, setHold] = useState(active);
  useEffect(() => {
    if (active) {
      setHold(true);
      return;
    }
    const t = window.setTimeout(() => setHold(false), reducedMotion() ? 0 : ms);
    return () => window.clearTimeout(t);
  }, [active, ms]);
  return active || hold;
}

// The panel content (AICoachFloatingPanel, mounted separately by AppShell) is portalled into the morphing card, so
// the FAB and the panel are one element that swells and shrinks. The card publishes its content layer here.
let slotEl: HTMLElement | null = null;
const slotListeners = new Set<() => void>();
function setSlot(el: HTMLElement | null) {
  if (slotEl === el) return;
  slotEl = el;
  slotListeners.forEach((l) => l());
}
function subscribeSlot(l: () => void) {
  slotListeners.add(l);
  return () => {
    slotListeners.delete(l);
  };
}
/** The element the panel content portals into, or null while the FAB is not drawn. */
export function useCoachFabSlot(): HTMLElement | null {
  return useSyncExternalStore(subscribeSlot, () => slotEl, () => null);
}

export interface CoachFabMorph450Props {
  open: boolean;
  onOpen: () => void;
  /** Accessible name of the round button (when closed). */
  openLabel: string;
  /** Accessible name of the panel (role=dialog). */
  panelLabel: string;
  /** The mascot drawn inside the round button. */
  icon: ReactNode;
  /** Drawn behind the card, outside its clipping (the one-time attention ring). */
  ring?: ReactNode;
  /** Inline `bottom` for the fixed anchor (rises with a page's sticky bottom bar). */
  bottom: string;
  buttonTestId?: string;
  /** Escape while focus is inside the open panel closes it (unless a nested control already handled the key). */
  onClose?: () => void;
}

export function CoachFabMorph450({ open, onOpen, openLabel, panelLabel, icon, ring, bottom, buttonTestId, onClose }: CoachFabMorph450Props) {
  const panelId = useId();
  const btnRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const wasOpen = useRef(open);

  // The content layer is the portal target for the panel body.
  const setContent = useCallback((el: HTMLDivElement | null) => setSlot(el), []);

  // A closed panel is out of the tab order and the accessibility tree (the source sets `inert` the same way).
  useEffect(() => {
    if (panelRef.current) panelRef.current.inert = !open;
  }, [open]);

  // Escape closes the panel when focus is inside it. Listening on document (bubble) lets nested handlers go first: one that
  // consumed the key called preventDefault (e.g. the "thinking" steps fold), and a Radix dialog/menu lives in a portal on
  // <body> with focus trapped there, so its key events never target the panel. A rename <input> in the thread list uses
  // Escape to cancel its own edit, so inputs are left alone (the composer is a <textarea> and still closes the panel).
  useEffect(() => {
    if (!open || !onClose) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
      const panel = panelRef.current;
      const target = e.target as HTMLElement | null;
      if (!panel || !target || !panel.contains(target) || target.tagName === "INPUT") return;
      e.preventDefault();
      onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  // Focus: into the composer once the panel has swollen (the source waits 320ms), back to the round button on close.
  useEffect(() => {
    if (open === wasOpen.current) return;
    wasOpen.current = open;
    if (!open) {
      const active = document.activeElement;
      if (!active || active === document.body || panelRef.current?.contains(active)) btnRef.current?.focus({ preventScroll: true });
      return;
    }
    const coarse = !!window.matchMedia?.("(pointer: coarse)").matches;
    let tries = 0;
    let poll = 0;
    const focusIn = () => {
      const root = panelRef.current;
      if (!root) return true;
      // Phones: keep the on-screen keyboard closed, focus the dialog itself; keyboards/mice: the composer.
      // The page keeps both of its views in the DOM; only the visible one can take focus (the other is display:none).
      const visible = (el: HTMLElement) => el.getClientRects().length > 0;
      const target = coarse
        ? root
        : [...root.querySelectorAll<HTMLElement>("textarea.lx-prompt-ta, [data-coach-autofocus]")].find(visible);
      if (!target) return false;
      target.focus({ preventScroll: true });
      return true;
    };
    // The page is code-split and loads its data after the morph starts, so retry until its composer exists.
    const start = window.setTimeout(function attempt() {
      if (focusIn() || ++tries > 25) return;
      poll = window.setTimeout(attempt, 100);
    }, reducedMotion() ? 0 : 320);
    return () => {
      window.clearTimeout(start);
      window.clearTimeout(poll);
    };
  }, [open]);

  return (
    <div className={`lx-coachfab${open ? " is-open" : ""}`} style={{ bottom } as CSSProperties}>
      {ring}
      <div className="lx-coachfab-card">
        <button
          ref={btnRef}
          type="button"
          className="lx-coachfab-open"
          onClick={onOpen}
          aria-label={openLabel}
          aria-expanded={open}
          aria-controls={panelId}
          data-testid={buttonTestId}
        >
          {icon}
        </button>
        <div ref={panelRef} id={panelId} className="lx-coachfab-p" role="dialog" aria-label={panelLabel} tabIndex={-1}>
          <div ref={setContent} className="lx-coachfab-in" />
        </div>
      </div>
    </div>
  );
}
