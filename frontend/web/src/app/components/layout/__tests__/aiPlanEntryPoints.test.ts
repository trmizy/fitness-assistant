/**
 * The AI plan page must be reachable: a "Gói AI" nav entry for Client and PT, and the plan pill next to the
 * avatar. CODE AUDIT only (reads source text); the rendered result was checked in a real browser against the
 * mock gateway at 360/375/390/412 in dark and light.
 * Run: npx tsx --test src/app/components/layout/__tests__/aiPlanEntryPoints.test.ts (from frontend/web)
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const appDir = resolve(here, "..", "..", "..");
const code = (rel: string) => readFileSync(resolve(appDir, rel), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");

describe("AI plan entry points", () => {
  it("Client and PT nav both link to their AI plan page", () => {
    const sidebar = code("components/layout/Sidebar.tsx");
    assert.match(sidebar, /label: "Gói AI", icon: GyminiAiPlanIcon, to: "\/client\/ai-plan"/);
    assert.match(sidebar, /label: "Gói AI", icon: GyminiAiPlanIcon, to: "\/pt\/ai-plan"/);
  });

  it("the routes the nav points at exist", () => {
    const routes = code("routes.tsx");
    assert.equal((routes.match(/\{ path: "ai-plan", Component: AIPlanPage \}/g) ?? []).length, 2);
  });

  it("the plan pill sits next to the avatar in the top bar and the sidebar user card", () => {
    assert.match(code("components/layout/Topbar.tsx"), /<AiPlanBadge \/>\s*(\{\}\s*)?<AccountMenu408/);
    assert.match(code("components/layout/Sidebar.tsx"), /<AiPlanBadge size="sm" \/>/);
  });

  it("the pill is identity-scoped, Client/PT only, and shows nothing until the plan is known", () => {
    const badge = code("components/layout/AiPlanBadge.tsx");
    assert.match(badge, /queryKey: aiPlanKeys\.mine\(user\?\.id\)/);
    assert.match(badge, /role === "client" \|\| role === "pt"/);
    assert.match(badge, /if \(!eligible \|\| !tier\) return null;/);
    assert.match(badge, /FREE: "Free", VIP: "VIP", PT_PRO: "PT Pro"/);
  });
});
