import { AccessibilityInfo } from "react-native";
import { act, fireEvent, render } from "@testing-library/react-native";
import { router } from "expo-router";

import { AgentBlock } from "../coach/AgentBlocks";
import { PtRecommendationCarousel } from "../coach/PtRecommendationCarousel";
import type { AgentChatBlock } from "../../services/api";

/**
 * AI Coach PT recommendation carousel (Lucian #339 / #054 / #044 ported natively). Candidates are the
 * shape ai-service sends (fitness-agent.service.ts PT_RECOMMENDATIONS), trimmed. TEST FIXTURE — no
 * device: scroll/gesture feel, the rolling digits and the ring fill are not observable here.
 */

jest.mock("expo-router", () => ({ router: { push: jest.fn(), replace: jest.fn() } }));

const pt = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  name: `PT ${id}`,
  photoUrl: null,
  specialties: ["Giảm mỡ"],
  yearsExperience: "5",
  availableDays: [1, 3],
  averageRating: 4.8,
  reviewCount: 23,
  location: { label: "Gym Quận 1", distanceKm: 2.3 },
  compatibility: { total: 87 },
  packages: [{ id: `${id}-p`, name: "Gói 10 buổi", sessions: 10, price: 3000000, mode: "ONLINE" }],
  why: [`Lý do của ${id}`],
  ...over,
});

const three = [pt("a"), pt("b"), pt("c")];
const W = 275;

const press = async (el: any) => {
  await act(async () => {
    fireEvent.press(el);
  });
};

beforeEach(() => jest.clearAllMocks());

describe("PtRecommendationCarousel", () => {
  it("renders one card per candidate with rank badges, the compatibility ring and stats", async () => {
    const view = await render(<PtRecommendationCarousel candidates={three} onOpenProfile={jest.fn()} width={W} />);
    expect(view.getByTestId("pt-card-a")).toBeTruthy();
    expect(view.getByTestId("pt-card-b")).toBeTruthy();
    expect(view.getByTestId("pt-card-c")).toBeTruthy();
    expect(view.getByLabelText("Thẻ 1 trên 3")).toBeTruthy();
    expect(view.getByLabelText("Thẻ 3 trên 3")).toBeTruthy();
    expect(view.getAllByLabelText("Phù hợp 87%")).toHaveLength(3);
    expect(view.getAllByLabelText("Đánh giá 4.8 trên 5, 23 lượt")).toHaveLength(3);
    expect(view.getAllByLabelText("Kinh nghiệm: 5 năm")).toHaveLength(3);
    expect(view.getAllByLabelText("Cách khoảng 2.3 km")).toHaveLength(3);
    expect(view.getAllByLabelText("Lịch rảnh: T2, T4")).toHaveLength(3);
    expect(view.getAllByText("Gói 10 buổi")).toHaveLength(3);
    expect(view.getAllByText("10 buổi · Online")).toHaveLength(3);
  });

  it("the position control reads 'thẻ x trên n', follows the scroll and announces the new card", async () => {
    const announce = jest.spyOn(AccessibilityInfo, "announceForAccessibility").mockImplementation(() => undefined);
    const view = await render(<PtRecommendationCarousel candidates={three} onOpenProfile={jest.fn()} width={W} />);
    expect(view.getByLabelText("Đang xem thẻ 1 trên 3")).toBeTruthy();
    const scroll = view.getByTestId("pt-carousel-scroll");
    await act(async () => {
      fireEvent.scroll(scroll, { nativeEvent: { contentOffset: { x: 249 } } });
      fireEvent(scroll, "momentumScrollEnd");
    });
    expect(view.getByLabelText("Đang xem thẻ 2 trên 3")).toBeTruthy();
    expect(announce).toHaveBeenCalledWith("Thẻ 2 trên 3");
    announce.mockRestore();
  });

  it("the position control can be stepped with the screen reader's increment/decrement actions", async () => {
    const announce = jest.spyOn(AccessibilityInfo, "announceForAccessibility").mockImplementation(() => undefined);
    const view = await render(<PtRecommendationCarousel candidates={three} onOpenProfile={jest.fn()} width={W} />);
    await act(async () => {
      fireEvent(view.getByLabelText("Đang xem thẻ 1 trên 3"), "accessibilityAction", { nativeEvent: { actionName: "increment" } });
    });
    expect(view.getByLabelText("Đang xem thẻ 2 trên 3")).toBeTruthy();
    expect(announce).toHaveBeenCalledWith("Thẻ 2 trên 3");
    announce.mockRestore();
  });

  it("'Xem hồ sơ & đặt lịch' opens that PT's page", async () => {
    const onOpen = jest.fn();
    const view = await render(<PtRecommendationCarousel candidates={three} onOpenProfile={onOpen} width={W} />);
    const buttons = view.getAllByText("Xem hồ sơ & đặt lịch");
    expect(buttons).toHaveLength(3);
    await press(buttons[1]);
    expect(onOpen).toHaveBeenCalledWith("b");
    expect(view.getAllByText("Đặt gói, chọn phòng gym và thanh toán trên trang PT.")).toHaveLength(3);
  });

  it("SYNTHETIC data: demo label, no booking action and no hint", async () => {
    const view = await render(<PtRecommendationCarousel candidates={[pt("a"), pt("s", { dataOrigin: "SYNTHETIC" })]} onOpenProfile={jest.fn()} width={W} />);
    expect(view.getByText("Dữ liệu demo · Kết quả synthetic")).toBeTruthy();
    expect(view.getAllByText("Xem hồ sơ & đặt lịch")).toHaveLength(1);
    expect(view.getAllByText("Đặt gói, chọn phòng gym và thanh toán trên trang PT.")).toHaveLength(1);
  });

  it("'Lý do và bằng chứng' folds closed (hidden from the screen reader) and opens on press, keeping all inner content", async () => {
    const rich = pt("r", {
      narration: { uncertainty: ["Chưa rõ tuân thủ"] },
      history: { count: 0 },
      certificates: [{ name: "NASM-CPT", issuer: "NASM" }],
    });
    const view = await render(<PtRecommendationCarousel candidates={[rich]} onOpenProfile={jest.fn()} width={W} />);
    expect(view.queryByText("• Lý do của r")).toBeNull();
    const header = view.getByRole("button", { name: "Lý do và bằng chứng" });
    expect(header.props.accessibilityState).toMatchObject({ expanded: false });
    await press(header);
    expect(view.getByRole("button", { name: "Lý do và bằng chứng" }).props.accessibilityState).toMatchObject({ expanded: true });
    expect(view.getByText("• Lý do của r")).toBeTruthy();
    expect(view.getByText("• Chưa rõ tuân thủ")).toBeTruthy();
    expect(view.getByText("Chưa đủ bằng chứng lịch sử.")).toBeTruthy();
    expect(view.getByText("NASM-CPT · NASM")).toBeTruthy();
  });

  it("a single candidate is just a card — no position dots", async () => {
    const view = await render(<PtRecommendationCarousel candidates={[pt("only")]} onOpenProfile={jest.fn()} width={W} />);
    expect(view.getByTestId("pt-card-only")).toBeTruthy();
    expect(view.queryByLabelText(/Đang xem thẻ/)).toBeNull();
  });

  it("fields the candidate lacks are not drawn", async () => {
    const bare = { id: "bare", name: "Chỉ có tên", packages: [] };
    const view = await render(<PtRecommendationCarousel candidates={[bare]} onOpenProfile={jest.fn()} width={W} />);
    expect(view.getByText("Chỉ có tên")).toBeTruthy();
    expect(view.queryByLabelText(/Phù hợp/)).toBeNull();
    expect(view.queryByLabelText(/Đánh giá/)).toBeNull();
    expect(view.queryByLabelText(/Kinh nghiệm/)).toBeNull();
    expect(view.queryByLabelText(/Lịch rảnh/)).toBeNull();
    expect(view.queryByText("Gói dịch vụ")).toBeNull();
    expect(view.queryByText("Lý do và bằng chứng")).toBeNull();
  });
});

describe("AgentBlock PT_RECOMMENDATIONS", () => {
  const block = { type: "PT_RECOMMENDATIONS", recommendationId: "rec-1", candidates: three } as AgentChatBlock;

  it("renders the carousel and the action navigates to the PT page (same route as before)", async () => {
    const view = await render(<AgentBlock block={block} onReply={jest.fn()} />);
    expect(view.getByTestId("pt-card-a")).toBeTruthy();
    await press(view.getAllByText("Xem hồ sơ & đặt lịch")[0]);
    expect(router.push).toHaveBeenCalledTimes(1);
    expect((router.push as jest.Mock).mock.calls[0][0]).toBe("/client/services/pt/a");
  });

  it("PROGRAM_RECOMMENDATIONS keeps the old list card with its 'Áp dụng kế hoạch' action", async () => {
    const program = { type: "PROGRAM_RECOMMENDATIONS", recommendationId: "rec-2", candidates: [{ id: "prg-1", name: "Chương trình A", compatibility: { total: 90 }, days: [] }] } as AgentChatBlock;
    const view = await render(<AgentBlock block={program} onReply={jest.fn()} />);
    expect(view.getByText("1. Chương trình A")).toBeTruthy();
    expect(view.getByText("Áp dụng kế hoạch")).toBeTruthy();
    expect(view.queryByTestId("pt-carousel")).toBeNull();
  });
});
