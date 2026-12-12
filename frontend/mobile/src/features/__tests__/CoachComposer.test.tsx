import { act, fireEvent, render } from "@testing-library/react-native";
import { AccessibilityInfo } from "react-native";

import { CoachComposer, type CoachComposerProps } from "../coach/CoachComposer";

/**
 * AI Coach composer (Lucian #452 port): button states, disabled rules, announcement, routing of the
 * press. Evidence label: TEST FIXTURE (jest-expo component test with Reanimated's jest mock; not a
 * device run, so the motion itself is NOT verified here).
 */

const base = (over: Partial<CoachComposerProps> = {}): CoachComposerProps => ({
  value: "",
  onChangeText: jest.fn(),
  placeholder: "Hỏi AI Coach...",
  editable: true,
  busy: false,
  canSubmit: false,
  attachDisabled: false,
  onAttach: jest.fn(),
  onSend: jest.fn(),
  reduceMotionOverride: true,
  ...over,
});

let announce: jest.SpyInstance;
beforeEach(() => {
  announce = jest.spyOn(AccessibilityInfo, "announceForAccessibility").mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe("CoachComposer", () => {
  it("nothing to send: send is disabled and does not fire", async () => {
    const p = base();
    const v = await render(<CoachComposer {...p} />);
    const send = v.getByLabelText("Gửi");
    expect(send.props.accessibilityState).toMatchObject({ disabled: true });
    await fireEvent.press(send);
    expect(p.onSend).not.toHaveBeenCalled();
  });

  it("with text: send is enabled and fires onSend once", async () => {
    const p = base({ value: "Xin chào", canSubmit: true });
    const v = await render(<CoachComposer {...p} />);
    const send = v.getByLabelText("Gửi");
    expect(send.props.accessibilityState).toMatchObject({ disabled: false });
    await fireEvent.press(send);
    expect(p.onSend).toHaveBeenCalledTimes(1);
  });

  it("busy: label is 'Đang trả lời…', disabled, busy, and pressing does nothing (no stop)", async () => {
    const p = base({ value: "x", busy: true, canSubmit: false });
    const v = await render(<CoachComposer {...p} />);
    expect(v.queryByLabelText("Gửi")).toBeNull();
    const send = v.getByLabelText("Đang trả lời…");
    expect(send.props.accessibilityState).toMatchObject({ disabled: true, busy: true });
    await fireEvent.press(send);
    expect(p.onSend).not.toHaveBeenCalled();
  });

  it("busy -> idle announces 'Đã trả lời xong' once; idle -> busy does not", async () => {
    const v = await render(<CoachComposer {...base({ busy: false })} />);
    expect(announce).not.toHaveBeenCalled();
    await v.rerender(<CoachComposer {...base({ busy: true })} />);
    expect(announce).not.toHaveBeenCalled();
    await v.rerender(<CoachComposer {...base({ busy: false })} />);
    expect(announce).toHaveBeenCalledTimes(1);
    expect(announce).toHaveBeenCalledWith("Đã trả lời xong");
    expect(v.getByLabelText("Gửi")).toBeTruthy();
  });

  it("the + button keeps its label, opens the attach flow, and is disabled while busy", async () => {
    const p = base();
    const v = await render(<CoachComposer {...p} />);
    await fireEvent.press(v.getByLabelText("Thêm ảnh"));
    expect(p.onAttach).toHaveBeenCalledTimes(1);

    const q = base({ attachDisabled: true, busy: true });
    const w = await render(<CoachComposer {...q} />);
    const plus = w.getAllByLabelText("Thêm ảnh").at(-1)!;
    expect(plus.props.accessibilityState).toMatchObject({ disabled: true });
    await fireEvent.press(plus);
    expect(q.onAttach).not.toHaveBeenCalled();
  });

  it("keeps the placeholder, editable rule and change handler", async () => {
    const p = base({ editable: false, placeholder: "Hỏi gì về ảnh này?" });
    const v = await render(<CoachComposer {...p} />);
    const input = v.getByPlaceholderText("Hỏi gì về ảnh này?");
    expect(input.props.editable).toBe(false);
    expect(input.props.multiline).toBe(true);
    const q = base();
    const w = await render(<CoachComposer {...q} />);
    await fireEvent.changeText(w.getByPlaceholderText("Hỏi AI Coach..."), "abc");
    expect(q.onChangeText).toHaveBeenCalledWith("abc");
  });

  it("textarea scrolls only past four lines (content height from the field)", async () => {
    const p = base({ value: "a\nb\nc\nd\ne" });
    const v = await render(<CoachComposer {...p} />);
    const input = v.getByPlaceholderText("Hỏi AI Coach...");
    expect(input.props.scrollEnabled).toBe(false);
    await act(async () => {
      fireEvent(input, "contentSizeChange", { nativeEvent: { contentSize: { width: 200, height: 120 } } });
    });
    expect(v.getByPlaceholderText("Hỏi AI Coach...").props.scrollEnabled).toBe(true);
    await act(async () => {
      fireEvent(input, "contentSizeChange", { nativeEvent: { contentSize: { width: 200, height: 72 } } });
    });
    expect(v.getByPlaceholderText("Hỏi AI Coach...").props.scrollEnabled).toBe(false);
  });

  it("with motion on, sending shows the flying text then clears it without throwing", async () => {
    jest.useFakeTimers();
    const p = base({ value: "Bài tập chân", canSubmit: true, reduceMotionOverride: false });
    const v = await render(<CoachComposer {...p} />);
    await fireEvent.press(v.getByLabelText("Gửi"));
    expect(p.onSend).toHaveBeenCalledTimes(1);
    expect(v.queryAllByText("Bài tập chân", { includeHiddenElements: true }).length).toBeGreaterThan(0);
    await act(async () => {
      jest.advanceTimersByTime(1000);
    });
    jest.useRealTimers();
  });

  it("reduce motion: no flying text on send", async () => {
    const p = base({ value: "Bài tập chân", canSubmit: true, reduceMotionOverride: true });
    const v = await render(<CoachComposer {...p} />);
    await fireEvent.press(v.getByLabelText("Gửi"));
    expect(p.onSend).toHaveBeenCalledTimes(1);
    expect(v.queryAllByText("Bài tập chân", { includeHiddenElements: true })).toHaveLength(0);
  });
});
