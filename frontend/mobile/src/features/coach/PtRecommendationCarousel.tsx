/* Lucian UX/UI Prompt #339 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#339 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AccessibilityInfo,
  ScrollView,
  View,
  useWindowDimensions,
  type AccessibilityActionEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";

import { useWorkspaceAccent } from "../../theme/workspace";
import { PtRecommendationCard } from "./PtRecommendationCard";
import { buildPtCardModel, positionLabel } from "./ptCardModel";
import { ptCardGeometry, ptCardMotion, ptCardTokens, type PtCardTokens } from "./ptCardTheme";
import { carouselLayout, nearestIndex, revealedCount } from "./ptCarouselLogic";
import { useReduceMotion } from "./useReduceMotion";

/**
 * #339's position indicator (.u339-pg i: width .3s), as dots: the current one stretches into a pill.
 * Also the carousel's one accessible control: "Đang xem thẻ x trên n", swipe up/down to move.
 */
function PagerDots({
  count,
  index,
  tokens,
  reduceMotion,
  onStep,
}: {
  count: number;
  index: number;
  tokens: PtCardTokens;
  reduceMotion: boolean;
  onStep: (delta: number) => void;
}) {
  return (
    <View
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel={`Đang xem ${positionLabel(index, count).toLowerCase()}`}
      accessibilityHint="Vuốt lên hoặc xuống để chuyển thẻ khác"
      accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
      onAccessibilityAction={(e: AccessibilityActionEvent) => {
        if (e.nativeEvent.actionName === "increment") onStep(1);
        if (e.nativeEvent.actionName === "decrement") onStep(-1);
      }}
      style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 5, paddingVertical: 8 }}
    >
      {Array.from({ length: count }, (_, i) => (
        <Dot key={i} active={i === index} tokens={tokens} reduceMotion={reduceMotion} />
      ))}
    </View>
  );
}

function Dot({ active, tokens, reduceMotion }: { active: boolean; tokens: PtCardTokens; reduceMotion: boolean }) {
  const p = useSharedValue(active ? 1 : 0);
  useEffect(() => {
    p.value = reduceMotion ? (active ? 1 : 0) : withTiming(active ? 1 : 0, ptCardMotion.dot);
  }, [active, reduceMotion, p]);
  const style = useAnimatedStyle(() => ({
    width: ptCardGeometry.dotSize + p.value * (ptCardGeometry.dotActiveWidth - ptCardGeometry.dotSize),
    opacity: 0.35 + p.value * 0.65,
  }));
  return <Animated.View style={[{ height: ptCardGeometry.dotSize, borderRadius: ptCardGeometry.dotSize / 2, backgroundColor: tokens.ink }, style]} />;
}

/**
 * The PT answer as a horizontal snap carousel (#339): cards in a row with the next one peeking in on
 * the right, the row follows the finger, and a fling glides as far as it was thrown before landing on
 * the nearest card. #339 does that with a hand-rolled pointer/rAF loop; natively the ScrollView's own
 * momentum is the glide and `snapToOffsets` (STEP = card + gap, the last offset clamped to maxX) is
 * the snap, so the feel is the platform's. Reduced motion drops the glide: no snap-assisted momentum,
 * the row jumps to the nearest card when the finger stops, and programmatic moves are not animated.
 */
export function PtRecommendationCarousel({
  candidates,
  onOpenProfile,
  width,
}: {
  candidates: any[];
  onOpenProfile: (id: string) => void;
  /** Viewport width override (tests, other hosts). Default: the inside of an AI Coach bubble. */
  width?: number;
}) {
  const { width: windowWidth } = useWindowDimensions();
  // ai-coach.tsx: 16px screen padding either side, bubble max-w 92%, 14px bubble padding either side.
  const viewport = width ?? Math.max(240, Math.round((windowWidth - 32) * 0.92 - 28));
  const reduceMotion = useReduceMotion();
  const accent = useWorkspaceAccent();
  const tokens = useMemo(() => ptCardTokens(accent), [accent]);
  const n = candidates.length;
  const models = useMemo(() => candidates.map((c, i) => buildPtCardModel(c, i, n)), [candidates, n]);
  const layout = useMemo(() => carouselLayout(viewport, n), [viewport, n]);

  const scrollRef = useRef<ScrollView>(null);
  const xRef = useRef(0);
  const announced = useRef(0);
  const [index, setIndex] = useState(0);
  const [revealed, setRevealed] = useState(() => revealedCount(0, viewport, layout.step, n));

  const track = useCallback(
    (x: number) => {
      xRef.current = x;
      setIndex(nearestIndex(x, layout.offsets));
      const rc = revealedCount(x, viewport, layout.step, n);
      setRevealed((prev) => Math.max(prev, rc));
    },
    [layout, viewport, n],
  );

  // Where the finger stopped: say which card it is (screen readers), and with reduced motion jump onto it.
  const settle = useCallback(() => {
    const x = xRef.current;
    const i = nearestIndex(x, layout.offsets);
    if (reduceMotion && Math.abs(layout.offsets[i] - x) > 0.5) scrollRef.current?.scrollTo({ x: layout.offsets[i], animated: false });
    if (i !== announced.current) {
      announced.current = i;
      AccessibilityInfo.announceForAccessibility(positionLabel(i, n));
    }
  }, [layout, n, reduceMotion]);

  const go = useCallback(
    (i: number) => {
      const target = Math.max(0, Math.min(layout.offsets.length - 1, i));
      scrollRef.current?.scrollTo({ x: layout.offsets[target], animated: !reduceMotion });
      track(layout.offsets[target]);
      announced.current = target;
      AccessibilityInfo.announceForAccessibility(positionLabel(target, n));
    },
    [layout, n, reduceMotion, track],
  );

  if (n === 0) return null;

  const cards = models.map((m, i) => (
    <PtRecommendationCard key={m.id || i} model={m} tokens={tokens} width={layout.cardWidth} revealed={i < revealed} reduceMotion={reduceMotion} onOpenProfile={onOpenProfile} />
  ));

  if (n === 1) return <View style={{ width: viewport }}>{cards}</View>;

  return (
    <View style={{ width: viewport }} testID="pt-carousel">
      <ScrollView
        ref={scrollRef}
        testID="pt-carousel-scroll"
        horizontal
        nestedScrollEnabled
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={{ gap: layout.gap }}
        snapToOffsets={reduceMotion ? undefined : layout.offsets}
        snapToAlignment="start"
        decelerationRate={reduceMotion ? "normal" : "fast"}
        scrollEventThrottle={16}
        onScroll={(e: NativeSyntheticEvent<NativeScrollEvent>) => track(e.nativeEvent.contentOffset.x)}
        onMomentumScrollEnd={settle}
        onScrollEndDrag={(e) => {
          if (Math.abs(e.nativeEvent.velocity?.x ?? 0) < 0.05) settle();
        }}
      >
        {cards}
      </ScrollView>
      <PagerDots count={n} index={index} tokens={tokens} reduceMotion={reduceMotion} onStep={(d) => go(index + d)} />
    </View>
  );
}
