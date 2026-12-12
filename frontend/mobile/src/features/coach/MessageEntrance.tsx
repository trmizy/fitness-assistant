/* Lucian UX/UI Prompt #452 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#452 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Animated, Easing } from "react-native";

import { composerMotion } from "./composerTheme";
import { newFreshTracker, trackFreshMessages } from "./composerLogic";

/** Ids of the bubbles appended after the thread `key` first showed messages (see trackFreshMessages). */
export function useFreshMessageIds(key: string, ids: string[]): Set<string> {
  const [tracker] = useState(newFreshTracker);
  return trackFreshMessages(tracker, key, ids);
}

/** Slack after the entrance duration before the safety net forces the final (visible) state. */
export const ENTRANCE_SETTLE_SLACK_MS = 200;

// `--ux-ease` = cubic-bezier(.2,.8,.2,1), as a React Native (not Reanimated) easing.
const enterEasing = Easing.bezier(0.2, 0.8, 0.2, 1);

/**
 * A short entrance for a newly appended chat bubble: rises 8px and fades in over 300ms on the
 * `--ux-ease` curve. `fresh=false` (a bubble that was already part of the loaded thread) and reduced
 * motion render the final state straight away. Decided at mount, so a re-render never replays it.
 *
 * Why this is not a Reanimated shared value starting at 0: on a real device (Samsung SM-G990E, release
 * build) a turn that answered fast left both bubbles laid out but stuck at opacity 0 — the animated
 * style's initial `opacity: 0` is also what React hands the view on every re-render, and nothing ever
 * pulled it back to 1. Here the animated value is a plain React Native `Animated.Value`, driven from
 * JS, so every commit carries the CURRENT value; and a timer guarantees the final state (opacity 1,
 * no offset) even if the animation never runs or is interrupted. The wrapper also takes no NativeWind
 * `className` — its few layout styles are static — so there is no interop layer between the animated
 * style and the view.
 */
export function MessageEntrance({ fresh, reduceMotion, align, children }: { fresh: boolean; reduceMotion: boolean; align: "start" | "end"; children: ReactNode }) {
  const animate = fresh && !reduceMotion;
  const p = useRef(new Animated.Value(animate ? 0 : 1)).current;
  useEffect(() => {
    if (!animate) return;
    p.setValue(0);
    const run = Animated.timing(p, { toValue: 1, duration: composerMotion.enter.duration, easing: enterEasing, useNativeDriver: false });
    run.start();
    // Safety net: whatever happened to the animation, end fully visible.
    const settle = setTimeout(() => {
      run.stop();
      p.setValue(1);
    }, composerMotion.enter.duration + ENTRANCE_SETTLE_SLACK_MS);
    return () => {
      clearTimeout(settle);
      run.stop();
      p.setValue(1);
    };
    // mount-only: the entrance plays once
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <Animated.View
      style={{
        flexDirection: "row",
        justifyContent: align === "end" ? "flex-end" : "flex-start",
        opacity: p,
        transform: [{ translateY: p.interpolate({ inputRange: [0, 1], outputRange: [composerMotion.enter.rise, 0] }) }],
      }}
    >
      {children}
    </Animated.View>
  );
}
