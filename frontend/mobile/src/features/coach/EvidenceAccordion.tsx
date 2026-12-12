/* Lucian UX/UI Prompt #044 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#044 */
import { useEffect, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import Animated, { interpolateColor, useAnimatedStyle, useSharedValue, withDelay, withTiming } from "react-native-reanimated";

import { ptCardGeometry, ptCardMotion, type PtCardTokens } from "./ptCardTheme";

/**
 * One #044 accordion row. Press the header: the body's height opens over .5s on --ux-ease while its
 * content fades in (.25s, after a .12s delay) and settles from -8px on the spring curve; one stroke
 * of the plus lies down to become a minus (the second bar turns 90° → 180°) and the round button
 * fills with ink; the whole row lifts 2px. Built for a single row, so the original's "only one open
 * at a time" is moot. Reduced motion: every property jumps to its final value.
 *
 * Height: the original animates `grid-template-rows: 0fr → 1fr`, which RN has no equivalent for, so the
 * content is laid out once in an absolutely positioned wrapper (measured with onLayout) and the clip
 * window's height animates 0 → that measure.
 */
export function EvidenceAccordion({
  title,
  tokens,
  reduceMotion,
  children,
}: {
  title: string;
  tokens: PtCardTokens;
  reduceMotion: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [contentH, setContentH] = useState(0);
  const height = useSharedValue(0);
  const fade = useSharedValue(0);
  const rise = useSharedValue<number>(ptCardMotion.accordionRise.from);
  const p = useSharedValue(0);

  useEffect(() => {
    const goal = open ? 1 : 0;
    const h = open ? contentH : 0;
    if (reduceMotion) {
      height.value = h;
      fade.value = goal;
      rise.value = open ? 0 : ptCardMotion.accordionRise.from;
      p.value = goal;
      return;
    }
    const delay = open ? ptCardMotion.accordionDelay : 0;
    height.value = withTiming(h, ptCardMotion.accordionHeight);
    fade.value = withDelay(delay, withTiming(goal, ptCardMotion.accordionFade));
    rise.value = withDelay(delay, withTiming(open ? 0 : ptCardMotion.accordionRise.from, ptCardMotion.accordionRise));
    p.value = withTiming(goal, ptCardMotion.accordionIcon);
  }, [open, contentH, reduceMotion, height, fade, rise, p]);

  const itemStyle = useAnimatedStyle(() => ({
    borderColor: interpolateColor(p.value, [0, 1], [tokens.line, tokens.line2]),
    transform: [{ translateY: p.value * ptCardMotion.accordionLift.to }],
  }));
  const discStyle = useAnimatedStyle(() => ({ backgroundColor: interpolateColor(p.value, [0, 1], [tokens.surface2, tokens.ink]) }));
  const barStyle = useAnimatedStyle(() => ({ backgroundColor: interpolateColor(p.value, [0, 1], [tokens.ink, tokens.page]) }));
  const bar2Style = useAnimatedStyle(() => ({
    backgroundColor: interpolateColor(p.value, [0, 1], [tokens.ink, tokens.page]),
    transform: [{ rotate: `${90 + p.value * 90}deg` }],
  }));
  const windowStyle = useAnimatedStyle(() => ({ height: height.value }));
  const bodyStyle = useAnimatedStyle(() => ({ opacity: fade.value, transform: [{ translateY: rise.value }] }));

  const disc = ptCardGeometry.accordionIcon;
  const bar = { position: "absolute", left: "50%", top: "50%", width: 11, height: 2, marginLeft: -5.5, marginTop: -1, borderRadius: 2 } as const;

  return (
    <Animated.View style={[{ borderRadius: 18, borderWidth: 1, backgroundColor: tokens.surface }, itemStyle]}>
      <Pressable
        onPress={() => setOpen((v) => !v)}
        accessibilityRole="button"
        accessibilityLabel={title}
        accessibilityState={{ expanded: open }}
        style={({ pressed }) => ({ minHeight: ptCardGeometry.accordionMinHeight, flexDirection: "row", alignItems: "center", gap: 10, paddingLeft: 14, paddingRight: 10, opacity: pressed ? 0.85 : 1 })}
      >
        <Text style={{ flex: 1, color: tokens.ink }} className="font-body-semibold text-[13px]">
          {title}
        </Text>
        <Animated.View style={[{ width: disc, height: disc, borderRadius: disc / 2 }, discStyle]}>
          <Animated.View style={[bar, barStyle]} />
          <Animated.View style={[bar, bar2Style]} />
        </Animated.View>
      </Pressable>
      <Animated.View
        style={[{ overflow: "hidden" }, windowStyle]}
        accessibilityElementsHidden={!open}
        importantForAccessibility={open ? "auto" : "no-hide-descendants"}
      >
        <View
          style={{ position: "absolute", left: 0, right: 0, top: 0 }}
          onLayout={(e) => {
            const h = Math.ceil(e.nativeEvent.layout.height);
            if (h !== contentH) setContentH(h);
          }}
        >
          <Animated.View style={[{ paddingHorizontal: 14, paddingBottom: 12, gap: 4 }, bodyStyle]}>{children}</Animated.View>
        </View>
      </Animated.View>
    </Animated.View>
  );
}
