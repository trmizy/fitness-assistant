/* Lucian UX/UI Prompt #054 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#054 */
import { useEffect } from "react";
import { Text, View } from "react-native";
import Animated, { useAnimatedProps, useSharedValue, withTiming } from "react-native-reanimated";
import Svg, { Circle } from "react-native-svg";

import { RollingText } from "./RollingText";
import { ptCardGeometry, ptCardMotion, type PtCardTokens } from "./ptCardTheme";

const AnimatedCircle = Animated.createAnimatedComponent(Circle);

/**
 * "Phù hợp" ring: a circle whose stroke-dashoffset runs from the full circumference down to
 * `c × (1 - value/100)` the first time the card appears (same SVG technique as ui/ProgressRing, but
 * driven by `revealed` instead of mount, and with reduced motion landing on the end state at once).
 * The percentage in the middle rolls like the stats.
 */
export function CompatibilityRing({
  percent,
  tokens,
  revealed,
  reduceMotion,
}: {
  /** 0..100 */
  percent: number;
  tokens: PtCardTokens;
  revealed: boolean;
  reduceMotion: boolean;
}) {
  const { ringSize: size, ringStroke: stroke } = ptCardGeometry;
  const radius = (size - stroke) / 2;
  const circumference = 2 * Math.PI * radius;
  const target = circumference * (1 - percent / 100);
  const offset = useSharedValue(reduceMotion ? target : circumference);
  useEffect(() => {
    if (reduceMotion) {
      offset.value = target;
      return;
    }
    if (revealed) offset.value = withTiming(target, ptCardMotion.ring);
  }, [revealed, reduceMotion, target, offset]);
  const animatedProps = useAnimatedProps(() => ({ strokeDashoffset: offset.value }));
  const shown = String(Math.round(percent));
  return (
    <View style={{ alignItems: "center", gap: 3 }} accessible accessibilityLabel={`Phù hợp ${shown}%`}>
      <View style={{ width: size, height: size }} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <Svg width={size} height={size} style={{ transform: [{ rotate: "-90deg" }] }}>
          <Circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke={tokens.line2} strokeWidth={stroke} />
          <AnimatedCircle
            cx={size / 2}
            cy={size / 2}
            r={radius}
            fill="none"
            stroke={tokens.accent}
            strokeWidth={stroke}
            strokeLinecap="round"
            strokeDasharray={circumference}
            animatedProps={animatedProps}
          />
        </Svg>
        <View style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0, alignItems: "center", justifyContent: "center" }}>
          <RollingText value={shown} fontSize={15} color={tokens.ink} revealed={revealed} reduceMotion={reduceMotion} label={shown} />
        </View>
      </View>
      <Text style={{ color: tokens.ink3 }} className="font-body-semibold text-[11px]">
        Phù hợp
      </Text>
    </View>
  );
}
