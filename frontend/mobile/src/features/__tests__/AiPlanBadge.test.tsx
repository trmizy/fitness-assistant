import { Linking } from "react-native";
import { fireEvent, render, waitFor } from "@testing-library/react-native";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { AiPlanBadge, AvatarWithAiPlan } from "../aiPlan/AiPlanBadge";
import { aiPlanKeys, aiPlanPageUrl, isAiTier } from "../aiPlan/aiPlan";
import { aiSubscriptionService } from "../../services/api";

/**
 * AI plan badge next to the avatar (mobile twin of web's AiPlanBadge).
 * Evidence label: TEST FIXTURE (jest-expo component test; /ai/subscription/me is a stub) — not a device run.
 */

let mockApp: { user?: { id: string }; role: string } = { user: { id: "client-1" }, role: "client" };
jest.mock("../../context/AppContext", () => ({ useApp: () => mockApp }));
jest.mock("../../services/api", () => {
  const actual = jest.requireActual("../../services/api");
  return { ...actual, aiSubscriptionService: { mine: jest.fn() } };
});

const mine = aiSubscriptionService.mine as jest.Mock;
const clients: QueryClient[] = [];
async function mount(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  clients.push(client);
  const view = await render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
  return Object.assign(view, { client });
}

let openURL: jest.SpyInstance;
beforeEach(() => {
  jest.clearAllMocks();
  mockApp = { user: { id: "client-1" }, role: "client" };
  openURL = jest.spyOn(Linking, "openURL").mockResolvedValue(true as never);
});
afterEach(() => {
  clients.splice(0).forEach((c) => c.clear());
  jest.restoreAllMocks();
});

describe("AiPlanBadge", () => {
  it("client on VIP: shows VIP and opens the client plan page on the web", async () => {
    mine.mockResolvedValue({ tier: "VIP" });
    const v = await mount(<AiPlanBadge />);
    const badge = await v.findByTestId("ai-plan-badge");
    expect(v.getByText("VIP")).toBeTruthy();
    expect(badge.props.accessibilityLabel).toBe("Gói AI: VIP. Mở trang gói AI trên web");
    await fireEvent.press(badge);
    expect(openURL).toHaveBeenCalledTimes(1);
    expect(openURL.mock.calls[0][0]).toMatch(/^https?:\/\/[^/]+\/client\/ai-plan$/);
  });

  it("PT on PT Pro: shows PT Pro (one unbreakable line) and opens the PT plan page", async () => {
    mockApp = { user: { id: "pt-1" }, role: "pt" };
    mine.mockResolvedValue({ tier: "PT_PRO" });
    const v = await mount(<AiPlanBadge variant="avatar" />);
    await fireEvent.press(await v.findByTestId("ai-plan-badge"));
    expect(v.getByText("PT\u00A0Pro")).toBeTruthy();
    expect(openURL.mock.calls[0][0]).toMatch(/\/pt\/ai-plan$/);
  });

  it("gym owner / admin: never asks for a plan and shows nothing", async () => {
    for (const role of ["gym_owner", "admin"]) {
      mockApp = { user: { id: "u-1" }, role };
      const v = await mount(<AiPlanBadge />);
      await waitFor(() => expect(v.queryByTestId("ai-plan-badge")).toBeNull());
      await v.unmount();
    }
    expect(mine).not.toHaveBeenCalled();
  });

  it("shows nothing rather than guessing Free when the request fails or the tier is unknown", async () => {
    mine.mockRejectedValueOnce(new Error("503"));
    const a = await mount(<AiPlanBadge />);
    await waitFor(() => expect(mine).toHaveBeenCalledTimes(1));
    expect(a.queryByTestId("ai-plan-badge")).toBeNull();
    await a.unmount();

    mine.mockResolvedValueOnce({ tier: "ENTERPRISE" });
    const b = await mount(<AiPlanBadge />);
    await waitFor(() => expect(mine).toHaveBeenCalledTimes(2));
    expect(b.queryByTestId("ai-plan-badge")).toBeNull();
  });

  it("caches under the signed-in user's id, so another account never sees this plan", async () => {
    mine.mockResolvedValue({ tier: "VIP" });
    const v = await mount(<AiPlanBadge />);
    await v.findByTestId("ai-plan-badge");
    expect(v.client.getQueryData(aiPlanKeys.mine("client-1"))).toEqual({ tier: "VIP" });
    expect(v.client.getQueryData(aiPlanKeys.mine("someone-else"))).toBeUndefined();
  });

  it("AvatarWithAiPlan keeps the avatar when there is no plan to show", async () => {
    mine.mockResolvedValue({ tier: "FREE" });
    const v = await mount(<AvatarWithAiPlan name="Lan Anh" />);
    expect(v.getByLabelText("Lan Anh")).toBeTruthy();
    expect(await v.findByText("Free")).toBeTruthy();
  });
});

describe("aiPlan helpers", () => {
  it("builds the plan page URL per role and trims a trailing slash", () => {
    expect(aiPlanPageUrl("https://gymini.vn/", "client")).toBe("https://gymini.vn/client/ai-plan");
    expect(aiPlanPageUrl("https://gymini.vn", "pt")).toBe("https://gymini.vn/pt/ai-plan");
  });
  it("accepts only the three known tiers", () => {
    expect(["FREE", "VIP", "PT_PRO"].every(isAiTier)).toBe(true);
    expect([undefined, null, "PRO", "vip"].some(isAiTier)).toBe(false);
  });
});
