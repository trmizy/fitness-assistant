/* Lucian UX/UI Prompt #054 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#054 */
import { useEffect } from "react";
import { Text, View } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue, withDelay, withTiming } from "react-native-reanimated";

import { ptCardMotion } from "./ptCardTheme";

const DIGITS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
const isDigit = (ch: string) => ch >= "0" && ch <= "9";

/** #054 .u054-od: line box 22px for a 17px font. */
export const rollLineHeight = (fontSize: number) => Math.round((fontSize * 22) / 17);

/**
 * One odometer column (#054 .u054-col): the digits 0-9 stacked, the window one line tall and clipped,
 * translateY = -digit × line height. Starts on 0 and rolls to `digit` when `revealed` first turns
 * true; with reduced motion it sits on `digit` straight away.
 */
function DigitColumn({
  digit,
  fontSize,
  lineHeight,
  color,
  revealed,
  reduceMotion,
  delay,
}: {
  digit: number;
  fontSize: number;
  lineHeight: number;
  color: string;
  revealed: boolean;
  reduceMotion: boolean;
  delay: number;
}) {
  const d = useSharedValue(reduceMotion ? digit : 0);
  useEffect(() => {
    if (reduceMotion) {
      d.value = digit;
      return;
    }
    if (!revealed) return;
    d.value = withDelay(delay, withTiming(digit, ptCardMotion.odometer));
  }, [digit, revealed, reduceMotion, delay, d]);
  const style = useAnimatedStyle(() => ({ transform: [{ translateY: -d.value * lineHeight }] }));
  return (
    <View style={{ height: lineHeight, overflow: "hidden" }}>
      <Animated.View style={style}>
        {DIGITS.map((n) => (
          <Text
            key={n}
            style={{ height: lineHeight, lineHeight, fontSize, color, fontVariant: ["tabular-nums"], includeFontPadding: false }}
            className="font-display"
          >
            {n}
          </Text>
        ))}
      </Animated.View>
    </View>
  );
}

/**
 * A number whose digits roll like #054's follower count. `value` is the number's text ("4.8", "12");
 * every digit is its own column, the "." and the `prefix`/`suffix` stay still. The whole thing is one
 * accessibility element reading `label`, so a screen reader never meets ten stacked digits.
 */
export function RollingText({
  prefix = "",
  value,
  suffix = "",
  roll = true,
  fontSize,
  color,
  mutedColor,
  revealed,
  reduceMotion,
  label,
  startDelay = 0,
}: {
  prefix?: string;
  value: string;
  suffix?: string;
  /** false → draw `value` as plain text. */
  roll?: boolean;
  fontSize: number;
  color: string;
  /** Colour of the prefix / suffix (defaults to `color`). */
  mutedColor?: string;
  revealed: boolean;
  reduceMotion: boolean;
  label: string;
  startDelay?: number;
}) {
  const lineHeight = rollLineHeight(fontSize);
  const text = { fontSize, lineHeight, includeFontPadding: false } as const;
  return (
    <View accessible accessibilityLabel={label} style={{ flexDirection: "row", alignItems: "flex-start", height: lineHeight }}>
      <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ flexDirection: "row", alignItems: "flex-start" }}>
        {prefix ? (
          <Text style={{ ...text, color: mutedColor ?? color }} className="font-display">
            {prefix}
          </Text>
        ) : null}
        {roll ? (
          value.split("").map((ch, i) =>
            isDigit(ch) ? (
              <DigitColumn
                key={i}
                digit={Number(ch)}
                fontSize={fontSize}
                lineHeight={lineHeight}
                color={color}
                revealed={revealed}
                reduceMotion={reduceMotion}
                delay={startDelay + i * ptCardMotion.odometerStagger}
              />
            ) : (
              <Text key={i} style={{ ...text, color }} className="font-display">
                {ch}
              </Text>
            ),
          )
        ) : (
          <Text style={{ ...text, color }} className="font-display">
            {value}
          </Text>
        )}
        {suffix ? (
          <Text style={{ ...text, color: mutedColor ?? color }} className="font-body-semibold">
            {suffix}
          </Text>
        ) : null}
      </View>
    </View>
  );
}
