import { Link } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { useApp } from "../../context/AppContext";
import { aiPlanKeys, aiSubscriptionService, type AiTier } from "../../services/aiSubscription";

/** Short plan names for the badge next to the avatar (the plan page itself uses the full names). */
export const AI_PLAN_BADGE_LABEL: Record<AiTier, string> = { FREE: "Free", VIP: "VIP", PT_PRO: "PT Pro" };

const TONE: Record<AiTier, string> = {
  FREE: "border-zinc-700 bg-zinc-800/60 text-zinc-400 hover:text-zinc-200",
  VIP: "border-amber-500/40 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20",
  PT_PRO: "border-green-500/40 bg-green-500/10 text-green-400 hover:bg-green-500/20",
};

// "md" is the top bar: a notch smaller on phones, where the bar is already full (search, alerts, avatar).
const SIZE = { md: "h-5 px-1.5 text-[10px] sm:h-6 sm:px-2 sm:text-[11px]", sm: "h-5 px-1.5 text-[10px]" } as const;

/**
 * The user's AI plan as a small pill next to their avatar ("Free" / "VIP" / "PT Pro"); a link to the plan page.
 * Client and PT only. Shares the plan page's query key (scoped by user id), so it never shows the previous
 * account's plan after a switch and opening the page afterwards is instant. Renders nothing while loading or
 * on error rather than guessing "Free".
 */
export function AiPlanBadge({ size = "md" }: { size?: keyof typeof SIZE }) {
  const { user, role } = useApp();
  const eligible = role === "client" || role === "pt";
  const mine = useQuery({
    queryKey: aiPlanKeys.mine(user?.id),
    queryFn: aiSubscriptionService.mine,
    enabled: !!user?.id && eligible,
    staleTime: 60_000,
  });
  const tier = mine.data?.tier;
  if (!eligible || !tier) return null;
  const label = AI_PLAN_BADGE_LABEL[tier];
  return (
    <Link
      to={role === "pt" ? "/pt/ai-plan" : "/client/ai-plan"}
      aria-label={`Gói AI: ${label}. Xem gói AI`}
      title="Gói AI"
      data-testid="ai-plan-badge"
      data-tier={tier}
      className={`inline-flex shrink-0 items-center rounded-full border font-semibold leading-none tracking-wide transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-green-500/60 ${SIZE[size]} ${TONE[tier]}`}
    >
      {label}
    </Link>
  );
}
