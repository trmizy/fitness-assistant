import { AccessibilityInfo } from "react-native";
import { act, fireEvent, render, waitFor } from "@testing-library/react-native";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import AiCoachScreen from "../../../app/client/ai-coach";
import { coachService } from "../../services/api";
import { __resetCoachStore } from "../coach/coachStore";

/**
 * AI Coach screen wired to the Lucian #452 composer: the real coachStore + the real screen, with the
 * HTTP/stream layer mocked. Checks the old send routing and busy rules survived the restyle.
 * Evidence label: TEST FIXTURE (jest-expo component test; chatStream is a stub whose callbacks the
 * test drives) — not a device run, and the motion is not verified here.
 */

const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn(), canGoBack: () => true };
jest.mock("expo-router", () => ({
  get router() {
    return mockRouter;
  },
  useFocusEffect: () => undefined,
}));
jest.mock("../../components/ui/Toast", () => {
  const actual = jest.requireActual("../../components/ui/Toast");
  return { ...actual, useToast: () => ({ show: jest.fn() }) };
});
jest.mock("../coach/pickImage", () => ({ pickAgentImage: jest.fn() }));
jest.mock("../../context/AppContext", () => ({ useApp: () => ({ user: { id: "client-1" } }) }));
jest.mock("../../services/api", () => {
  const actual = jest.requireActual("../../services/api");
  return {
    ...actual,
    coachService: { listSessions: jest.fn(), getSessionMessages: jest.fn(), chatStream: jest.fn(), archiveSession: jest.fn(), renameSession: jest.fn() },
    inbodyService: { getHistory: jest.fn() },
    fitnessAgentService: { image: jest.fn(), imageChat: jest.fn() },
  };
});

const svc = coachService as unknown as Record<string, jest.Mock>;
type Callbacks = { onStatus: (s: string) => void; onToken: (t: string) => void; onDone: (p: any) => void; onError: (m: string, meta?: { quotaExceeded?: boolean }) => void };

const clients: QueryClient[] = [];
function mountScreen() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  clients.push(client);
  return render(
    <QueryClientProvider client={client}>
      <AiCoachScreen />
    </QueryClientProvider>,
  );
}

let callbacks: Callbacks | null = null;
let announce: jest.SpyInstance;
beforeEach(() => {
  jest.clearAllMocks();
  __resetCoachStore();
  callbacks = null;
  svc.listSessions.mockResolvedValue([]);
  svc.getSessionMessages.mockResolvedValue([]);
  svc.chatStream.mockImplementation((_q: string, cb: Callbacks) => {
    callbacks = cb;
    return () => undefined;
  });
  (require("../../services/api").inbodyService.getHistory as jest.Mock).mockResolvedValue([]);
  announce = jest.spyOn(AccessibilityInfo, "announceForAccessibility").mockImplementation(() => undefined);
});
afterEach(() => {
  clients.splice(0).forEach((c) => c.clear());
  jest.restoreAllMocks();
});

describe("AI Coach screen + composer", () => {
  it("send is disabled until text is typed, then routes the text to chatStream; busy label + announce on completion", async () => {
    const v = await mountScreen();
    const input = await v.findByPlaceholderText("Hỏi AI Coach...");
    expect(v.getByLabelText("Gửi").props.accessibilityState).toMatchObject({ disabled: true });

    await fireEvent.changeText(input, "Tập gì hôm nay?");
    expect(v.getByLabelText("Gửi").props.accessibilityState).toMatchObject({ disabled: false });

    await fireEvent.press(v.getByLabelText("Gửi"));
    expect(svc.chatStream).toHaveBeenCalledTimes(1);
    expect(svc.chatStream.mock.calls[0][0]).toBe("Tập gì hôm nay?");

    // busy: no stop — disabled, labelled "Đang trả lời…", the field is not editable, + is disabled
    const busyBtn = await v.findByLabelText("Đang trả lời…");
    expect(busyBtn.props.accessibilityState).toMatchObject({ disabled: true, busy: true });
    expect(v.getByPlaceholderText("Hỏi AI Coach...").props.editable).toBe(false);
    expect(v.getByLabelText("Thêm ảnh").props.accessibilityState).toMatchObject({ disabled: true });
    expect(announce).not.toHaveBeenCalled();

    await act(async () => {
      callbacks!.onToken("Hãy tập ngực.");
      callbacks!.onDone({ evidenceUsed: [], structuredBlocks: [] });
    });
    await waitFor(() => expect(v.getByLabelText("Gửi")).toBeTruthy());
    expect(announce).toHaveBeenCalledWith("Đã trả lời xong");
    expect(v.getByPlaceholderText("Hỏi AI Coach...").props.editable).toBe(true);
    expect(v.getByText("Hãy tập ngực.")).toBeTruthy();
  });

  it("suggestion chips still send, and the disclaimer is kept", async () => {
    const v = await mountScreen();
    await v.findByPlaceholderText("Hỏi AI Coach...");
    expect(v.getByText("Trả lời dựa trên dữ liệu của bạn, không thay thế tư vấn y tế.")).toBeTruthy();
    await fireEvent.press(await v.findByText("Phân tích InBody của tôi"));
    expect(svc.chatStream).toHaveBeenCalledTimes(1);
    expect(svc.chatStream.mock.calls[0][0]).toBe("Phân tích InBody của tôi");
  });

  it("a 402 (AI allowance used up) shows the plan sentence + a web link to the AI plan, never a useless 'Thử lại'", async () => {
    const { Linking } = require("react-native");
    const openURL = jest.spyOn(Linking, "openURL").mockResolvedValue(true);
    const v = await mountScreen();
    await fireEvent.changeText(await v.findByPlaceholderText("Hỏi AI Coach..."), "Tập gì hôm nay?");
    await fireEvent.press(v.getByLabelText("Gửi"));
    await act(async () => {
      callbacks!.onError("AI_QUOTA_EXCEEDED", { quotaExceeded: true });
    });
    expect(await v.findByText("Bạn đã dùng hết lượt AI của gói hiện tại. Xem gói AI để dùng tiếp.")).toBeTruthy();
    expect(v.queryByLabelText("Thử lại")).toBeNull();
    await fireEvent.press(v.getByTestId("ai-quota-exceeded-cta"));
    expect(openURL).toHaveBeenCalledWith(expect.stringMatching(/^https?:\/\/[^/]+\/client\/ai-plan$/));
  });

  it("an ordinary stream failure keeps the retry button and no plan link", async () => {
    const v = await mountScreen();
    await fireEvent.changeText(await v.findByPlaceholderText("Hỏi AI Coach..."), "Tập gì hôm nay?");
    await fireEvent.press(v.getByLabelText("Gửi"));
    await act(async () => {
      callbacks!.onError("Không thể kết nối AI Coach. Vui lòng thử lại.");
    });
    expect(await v.findByLabelText("Thử lại")).toBeTruthy();
    expect(v.queryByTestId("ai-quota-exceeded-cta")).toBeNull();
  });
});
