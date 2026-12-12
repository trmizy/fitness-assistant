import { act, render } from "@testing-library/react-native";
import { StyleSheet, Text } from "react-native";

import { ENTRANCE_SETTLE_SLACK_MS, MessageEntrance } from "../coach/MessageEntrance";
import { composerMotion } from "../coach/composerTheme";
import { newFreshTracker, trackFreshMessages } from "../coach/composerLogic";

/**
 * AI Coach message entrance. Regression: on a real phone a turn that answered fast left both bubbles
 * laid out but stuck at opacity 0 (blank gap). The contract is "a bubble ALWAYS ends up visible".
 * Evidence label: TEST FIXTURE (jest-expo component test); the motion itself is verified on the phone.
 */

const flat = (node: { props: { style?: unknown } }) => StyleSheet.flatten(node.props.style as never) as { opacity?: number; justifyContent?: string; transform?: { translateY?: number }[] };

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe("MessageEntrance", () => {
  it("not fresh (history): final state straight away, no animation", async () => {
    const v = await render(
      <MessageEntrance fresh={false} reduceMotion={false} align="end">
        <Text>hello</Text>
      </MessageEntrance>,
    );
    const wrap = v.getByText("hello").parent!;
    expect(flat(wrap).opacity).toBe(1);
    expect(flat(wrap).justifyContent).toBe("flex-end");
  });

  it("reduced motion: final state straight away even when fresh", async () => {
    const v = await render(
      <MessageEntrance fresh reduceMotion align="start">
        <Text>hello</Text>
      </MessageEntrance>,
    );
    const wrap = v.getByText("hello").parent!;
    expect(flat(wrap).opacity).toBe(1);
    expect(flat(wrap).justifyContent).toBe("flex-start");
  });

  it("fresh: starts hidden, and is fully visible once the entrance window has passed", async () => {
    const v = await render(
      <MessageEntrance fresh reduceMotion={false} align="start">
        <Text>hello</Text>
      </MessageEntrance>,
    );
    const wrap = v.getByText("hello").parent!;
    expect(flat(wrap).opacity).toBeLessThan(1);
    await act(async () => {
      jest.advanceTimersByTime(composerMotion.enter.duration + ENTRANCE_SETTLE_SLACK_MS + 50);
    });
    expect(flat(wrap).opacity).toBe(1);
    expect(flat(wrap).transform?.[0]?.translateY).toBe(0);
  });

  it("a re-render mid-entrance (what a fast answer causes) still ends visible", async () => {
    const tree = (text: string) => (
      <MessageEntrance fresh reduceMotion={false} align="start">
        <Text>{text}</Text>
      </MessageEntrance>
    );
    const v = await render(tree("a"));
    await act(async () => {
      jest.advanceTimersByTime(40);
    });
    await v.rerender(tree("a longer answer"));
    await act(async () => {
      jest.advanceTimersByTime(composerMotion.enter.duration + ENTRANCE_SETTLE_SLACK_MS + 50);
    });
    expect(flat(v.getByText("a longer answer").parent!).opacity).toBe(1);
  });

  it("an animation that never runs is rescued by the safety net", async () => {
    // Freeze the animation clock: only the settle timer can make the bubble visible.
    const spy = jest.spyOn(Date, "now").mockReturnValue(0);
    try {
      const v = await render(
        <MessageEntrance fresh reduceMotion={false} align="end">
          <Text>hello</Text>
        </MessageEntrance>,
      );
      await act(async () => {
        jest.advanceTimersByTime(composerMotion.enter.duration + ENTRANCE_SETTLE_SLACK_MS + 50);
      });
      expect(flat(v.getByText("hello").parent!).opacity).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("trackFreshMessages across the draft -> real session switch (fast answers)", () => {
  it("a key change never marks the already-shown bubbles fresh again", () => {
    const t = newFreshTracker();
    trackFreshMessages(t, "draft-1", ["greeting"]);
    expect(trackFreshMessages(t, "draft-1", ["greeting", "u1", "ai1"]).has("ai1")).toBe(true);
    const after = trackFreshMessages(t, "sess-9", ["greeting", "u1", "ai1"]);
    expect(after.size).toBe(0);
  });

  it("the thread being momentarily empty (store moved) does not make history fresh on return", () => {
    const t = newFreshTracker();
    trackFreshMessages(t, "s1", ["a", "b"]);
    trackFreshMessages(t, "s1", []);
    expect(trackFreshMessages(t, "s1", ["a", "b"]).size).toBe(0);
  });
});
