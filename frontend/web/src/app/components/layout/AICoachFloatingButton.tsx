import { useEffect, useState } from "react";
import { motion, useReducedMotion } from "motion/react";
import { useLocation } from "react-router";
import { useApp } from "../../context/AppContext";
import { GyminiMonkeyMark } from "../icons/gymini/mascot";
import { CoachFabMorph450, COACH_FAB_CLOSE_MS, useLinger } from "../lucian/CoachFabMorph450";
import { AI_FAB_LIFT_VAR, isAiCoachFabHiddenOn } from "./aiCoachFab";

/**
 * Global, always-visible entry point to AI Coach — replaces the old "AI
 * Coach" tab inside the Chat page (see AICoachFloatingPanel, ChatCoachPage
 * removal). Rendered once in AppShell, same placement pattern as
 * CallOverlay, so it persists across every client route instead of only
 * existing on /client/chat.
 *
 * Lucian #450: the round button and the panel are ONE element (CoachFabMorph450). Opening swells the button in place
 * into the panel; closing shrinks it back. This component owns when the element is drawn and the one-time intro ring;
 * AICoachFloatingPanel portals the chat into the swelling card.
 */
// Batch 3 — the button used to pulse its scale and box-shadow forever (repeat: Infinity): a
// repaint on every frame of every page, motion that never stops (WCAG 2.2.2), and no reduced-
// motion branch. It now plays ONE short ring intro per app session, then rests. The resting
// look (green hairline, green shadow, mascot) is unchanged, so the button reads the same.
let introPlayedThisSession = false;

export function AICoachFloatingButton() {
  const { isAuthenticated, role, isAiCoachOpen, openAiCoach, closeAiCoach } = useApp();
  const { pathname } = useLocation();
  const reduceMotion = useReducedMotion();
  // Stays drawn while the panel is open and through the close morph (it IS the panel), even on a route that hides the button.
  const drawn = useLinger(isAiCoachOpen, COACH_FAB_CLOSE_MS);

  // AI Coach is a client-side feature only (AICoachPage lives under
  // /client/...). AppShell is shared by client, pt, gym_owner AND admin
  // (see routes.tsx's 4 separate RequireRole blocks) — a plain `isPT`
  // check does nothing for gym_owner/admin (isPT is false for both), so
  // it would have wrongly shown this to roles that have no client
  // workspace at all. Show only for an actual client, or a PT currently
  // viewing their own client-style workspace.
  // A PT also gets it in their own workspace: the PT Copilot (roster overview, drafted client proposals) is the same chat.
  const inClientContext = role === "client" || role === "pt";
  if (!isAuthenticated || !inClientContext) return null;
  // Not on the chat screens (it covered "Gửi" and the "Thử lại" link) nor on AI Coach's own page.
  if (isAiCoachFabHiddenOn(pathname) && !drawn) return null;

  return <AICoachFab open={isAiCoachOpen} onOpen={openAiCoach} onClose={closeAiCoach} reduceMotion={!!reduceMotion} />;
}

function AICoachFab({ open, onOpen, onClose, reduceMotion }: { open: boolean; onOpen: () => void; onClose: () => void; reduceMotion: boolean }) {
  // Decided once per mount (StrictMode-safe: the flag is set after commit, not during render).
  const [playIntro, setPlayIntro] = useState(() => !reduceMotion && !introPlayedThisSession);
  useEffect(() => { introPlayedThisSession = true; }, []);

  return (
    <CoachFabMorph450
      open={open}
      onOpen={onOpen}
      onClose={onClose}
      openLabel="Mở AI Coach"
      panelLabel="AI Coach"
      buttonTestId="ai-coach-fab"
      // bottom rises with a page's sticky bottom bar (--ai-fab-lift, set by StickyActionBar) so it never sits on its buttons.
      bottom={`calc(1.25rem + var(${AI_FAB_LIFT_VAR}, 0px))`}
      icon={<GyminiMonkeyMark size={28} className="text-green-400" />}
      ring={
        playIntro && !open ? (
          // One attention ring, twice, ~2.6 s total; transform + opacity only, then removed from the tree.
          <motion.span
            aria-hidden
            data-testid="ai-coach-fab-intro"
            className="pointer-events-none absolute inset-0 rounded-full border-2 border-green-400"
            initial={{ scale: 1, opacity: 0.55 }}
            animate={{ scale: 1.45, opacity: 0 }}
            transition={{ duration: 1.2, ease: "easeOut", repeat: 1, repeatDelay: 0.2, delay: 0.3 }}
            onAnimationComplete={() => setPlayIntro(false)}
          />
        ) : null
      }
    />
  );
}
