/* Lucian UX/UI Prompt #452 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#452 */
import { useEffect, useState, type ReactNode } from "react";
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";

import { composerMotion } from "./composerTheme";
import { newFreshTracker, trackFreshMessages } from "./composerLogic";

/** Ids of the bubbles appended after the thread `key` first showed messages (see trackFreshMessages). */
export function useFreshMessageIds(key: string, ids: string[]): Set<string> {
  const [tracker] = useState(newFreshTracker);
  return trackFreshMessages(tracker, key, ids);
}

/**
 * A short entrance for a newly appended chat bubble: rises 8px and fades in over 300ms on the
 * `--ux-ease` curve. `fresh=false` (a bubble that was already part of the loaded thread) and reduced
 * motion render the final state straight away. Decided at mount, so a re-render never replays it.
 */
export function MessageEntrance({ fresh, reduceMotion, className, children }: { fresh: boolean; reduceMotion: boolean; className?: string; children: ReactNode }) {
  const animate = fresh && !reduceMotion;
  const p = useSharedValue(animate ? 0 : 1);
  useEffect(() => {
    if (animate) p.value = withTiming(1, { duration: composerMotion.enter.duration, easing: composerMotion.enter.easing });
    // mount-only: the entrance plays once
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const style = useAnimatedStyle(() => ({
    opacity: p.value,
    transform: [{ translateY: (1 - p.value) * composerMotion.enter.rise }],
  }));
  return (
    <Animated.View className={className} style={style}>
      {children}
    </Animated.View>
  );
}
