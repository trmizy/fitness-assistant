/* Lucian UX/UI Prompt #452 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#452 */
import { useEffect, useMemo } from "react";
import { StyleSheet } from "react-native";
import Svg, { Rect } from "react-native-svg";
import Animated, {
  cancelAnimation,
  useAnimatedProps,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";

import { composerGeometry, composerMotion } from "./composerTheme";
import { mixHex, roundedRectPerimeter, tailSegments } from "./composerLogic";

const AnimatedRect = Animated.createAnimatedComponent(Rect);

/**
 * The thin light that runs round the border while the coach is answering. The original is a
 * `conic-gradient` on a 1.5px mask ring, spun by animating an `@property` angle. React Native has
 * neither conic gradients nor animatable custom properties, so the same picture is drawn with
 * react-native-svg (already a dependency): the ring is a rounded `<Rect>` stroke, and the gradient
 * (transparent 0-58%, accent-2 76%, accent 88%, transparent 100%) is built from `TAIL_SEGMENTS`
 * consecutive dashed arcs of that one rect, each with its own colour and alpha. One progress value
 * (0 → 1 over 2.4s, linear, repeating) slides every dash along the outline on the UI thread.
 */
export function ComposerRunningLight({
  width,
  height,
  active,
  reduceMotion,
  accent,
  accent2,
}: {
  /** Size of the box this ring wraps (the ring overhangs it by 1px on every side, like the original). */
  width: number;
  height: number;
  active: boolean;
  reduceMotion: boolean;
  accent: string;
  accent2: string;
}) {
  const { glowInset: inset, glowStroke: stroke, radius } = composerGeometry;
  const w = width + inset * 2;
  const h = height + inset * 2;
  const rw = w - stroke;
  const rh = h - stroke;
  const perimeter = roundedRectPerimeter(rw, rh, radius);

  const opacity = useSharedValue(0);
  const progress = useSharedValue(0);

  useEffect(() => {
    if (active) {
      opacity.value = reduceMotion ? 1 : withTiming(1, composerMotion.glowFade);
      if (reduceMotion) {
        cancelAnimation(progress);
        progress.value = 0;
      } else {
        progress.value = 0;
        progress.value = withRepeat(withTiming(1, composerMotion.glowSpin), -1, false);
      }
    } else if (reduceMotion) {
      opacity.value = 0;
      cancelAnimation(progress);
    } else {
      // Let the light fade out while it is still moving, then stop the spin.
      opacity.value = withTiming(0, composerMotion.glowFade, (finished) => {
        if (finished) cancelAnimation(progress);
      });
    }
    return () => cancelAnimation(progress);
  }, [active, reduceMotion, opacity, progress]);

  const segments = useMemo(
    () => tailSegments().map((s) => ({ ...s, color: mixHex(accent2, accent, s.mix) })),
    [accent, accent2],
  );

  const fade = useAnimatedStyle(() => ({ opacity: opacity.value }));

  if (width <= 0 || height <= 0) return null;
  const tailLen = perimeter * 0.42;
  const segLen = tailLen / segments.length;

  return (
    <Animated.View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={[styles.ring, { left: -inset, top: -inset, width: w, height: h }, fade]}>
      <Svg width={w} height={h}>
        {segments.map((s) => (
          <Segment
            key={s.index}
            x={stroke / 2}
            y={stroke / 2}
            width={rw}
            height={rh}
            radius={radius}
            stroke={stroke}
            color={s.color}
            alpha={s.alpha}
            perimeter={perimeter}
            progress={progress}
            // dash start, measured from the tail end (t = 58%) forward
            lead={(s.fromT - 1) * perimeter}
            len={segLen}
          />
        ))}
      </Svg>
    </Animated.View>
  );
}

function Segment({
  x,
  y,
  width,
  height,
  radius,
  stroke,
  color,
  alpha,
  perimeter,
  progress,
  lead,
  len,
}: {
  x: number;
  y: number;
  width: number;
  height: number;
  radius: number;
  stroke: number;
  color: string;
  alpha: number;
  perimeter: number;
  progress: SharedValue<number>;
  lead: number;
  len: number;
}) {
  // A hair of overlap so antialiasing leaves no seam between neighbouring arcs.
  const dash = len + 0.75;
  const animatedProps = useAnimatedProps(
    () => ({
      // Dash starts `lead` behind the head; shifting the pattern by -start slides it forward.
      strokeDashoffset: -(progress.value * perimeter + lead),
    }),
    [perimeter, lead],
  );
  return (
    <AnimatedRect
      x={x}
      y={y}
      width={width}
      height={height}
      rx={radius}
      ry={radius}
      fill="none"
      stroke={color}
      strokeOpacity={alpha}
      strokeWidth={stroke}
      strokeDasharray={[dash, Math.max(1, perimeter - dash)]}
      animatedProps={animatedProps}
    />
  );
}

const styles = StyleSheet.create({
  ring: { position: "absolute" },
});
