/* Lucian UX/UI Prompt #452 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#452 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AccessibilityInfo, Pressable, Text, TextInput, View, type LayoutChangeEvent, type NativeSyntheticEvent, type TextInputContentSizeChangeEventData } from "react-native";
import Svg, { Path } from "react-native-svg";
import Animated, {
  cancelAnimation,
  interpolate,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";

import { useWorkspaceAccent } from "../../theme/workspace";
import { ComposerRunningLight } from "./ComposerRunningLight";
import { composerGeometry as G, composerMotion as M, composerTokens } from "./composerTheme";
import { DONE_ANNOUNCEMENT, LINE_HEIGHT, MAX_HEIGHT, bumpFor, composerHeight, sendState, shouldAnnounceDone } from "./composerLogic";
import { useReduceMotion } from "./useReduceMotion";

export type CoachComposerProps = {
  value: string;
  onChangeText: (text: string) => void;
  placeholder: string;
  /** TextInput `editable` (the screen turns it off while a streamed answer is in flight). */
  editable: boolean;
  /** The screen's real loading flag: a streamed answer or an image analysis in flight. */
  busy: boolean;
  /** The screen's rule for "there is something to send"; already includes `!busy`. */
  canSubmit: boolean;
  /** Disables the "+" (the screen turns it off while busy). */
  attachDisabled: boolean;
  onAttach: () => void;
  /** Called on a press of an enabled send button. The screen decides what "send" means (text vs staged photo). */
  onSend: () => void;
  /** Test hook: force the reduce-motion decision instead of asking the OS. */
  reduceMotionOverride?: boolean;
};

/**
 * The AI Coach composer — a native port of Lucian UX/UI Prompt #452 "AI prompt box": a rounded box
 * whose textarea grows line by line (max 4, then scrolls), a "+" and a send button below; the send
 * button wakes with a bump, the sent text flies up, and while the coach answers a thin light runs
 * round the border and the arrow turns into a rounded square. Unlike the original there is no stop
 * (the user's decision): the busy button is disabled, and the model pill is dropped.
 *
 * Fully controlled — it owns no message logic. Placeholders, disabled rules and the send routing
 * stay in the screen.
 */
export function CoachComposer({
  value,
  onChangeText,
  placeholder,
  editable,
  busy,
  canSubmit,
  attachDisabled,
  onAttach,
  onSend,
  reduceMotionOverride,
}: CoachComposerProps) {
  const accent = useWorkspaceAccent();
  const t = useMemo(() => composerTokens(accent), [accent]);
  const osReduce = useReduceMotion();
  const reduce = reduceMotionOverride ?? osReduce;

  const inputRef = useRef<TextInput>(null);
  const [focused, setFocused] = useState(false);
  const [box, setBox] = useState({ w: 0, h: 0 });
  const [inputW, setInputW] = useState(0);
  const [contentH, setContentH] = useState(LINE_HEIGHT);
  const [fly, setFly] = useState<{ id: number; text: string } | null>(null);
  const flyId = useRef(0);

  // ── growth: whole lines, 1..4, animated height ─────────────────────────────
  const { height: targetH, scrolls } = composerHeight(value === "" ? LINE_HEIGHT : contentH);
  const taH = useSharedValue(LINE_HEIGHT);
  useEffect(() => {
    taH.value = reduce ? targetH : withTiming(targetH, M.grow);
  }, [targetH, reduce, taH]);
  const taStyle = useAnimatedStyle(() => ({ height: taH.value }));
  const onContentSizeChange = useCallback((e: NativeSyntheticEvent<TextInputContentSizeChangeEventData>) => {
    setContentH(e.nativeEvent.contentSize.height);
  }, []);

  // ── send button: state, bump, morph ────────────────────────────────────────
  const state = sendState(busy, canSubmit);
  const prev = useRef({ busy, canSubmit });
  const bumpP = useSharedValue(1);
  const bumpK = useSharedValue(1);
  const press = useSharedValue(1);
  const attachPress = useSharedValue(1);
  const morph = useSharedValue(busy ? 1 : 0);
  const morphFade = useSharedValue(busy ? 1 : 0);

  useEffect(() => {
    const was = prev.current;
    prev.current = { busy, canSubmit };
    if (was.busy === busy && was.canSubmit === canSubmit) return;
    if (shouldAnnounceDone(was.busy, busy)) void AccessibilityInfo.announceForAccessibility(DONE_ANNOUNCEMENT);
    const k = bumpFor(was, { busy, canSubmit });
    if (k !== null && !reduce) {
      // keyframes 1 → k @ .35 → 1.06 @ .7 → 1, eased as a whole (WAAPI `easing` option)
      bumpK.value = k;
      bumpP.value = 0;
      bumpP.value = withTiming(1, M.bump);
    }
  }, [busy, canSubmit, reduce, bumpP, bumpK]);

  useEffect(() => {
    const to = busy ? 1 : 0;
    if (reduce) {
      cancelAnimation(morph);
      cancelAnimation(morphFade);
      morph.value = to;
      morphFade.value = to;
    } else {
      morph.value = withTiming(to, M.morph);
      morphFade.value = withTiming(to, M.morphFade);
    }
  }, [busy, reduce, morph, morphFade]);

  const sendStyle = useAnimatedStyle(() => {
    const b = interpolate(bumpP.value, [0, 0.35, 0.7, 1], [1, bumpK.value, 1.06, 1]);
    return { transform: [{ scale: b * press.value }] };
  });
  const arrowStyle = useAnimatedStyle(() => ({
    opacity: 1 - morphFade.value,
    transform: [{ translateY: interpolate(morph.value, [0, 1], [0, -7]) }, { scale: interpolate(morph.value, [0, 1], [1, 0.3]) }],
  }));
  const squareStyle = useAnimatedStyle(() => ({
    opacity: morphFade.value,
    transform: [{ scale: interpolate(morph.value, [0, 1], [0.2, 1]) }, { rotate: `${interpolate(morph.value, [0, 1], [-90, 0])}deg` }],
  }));

  const pressIn = (v: typeof press, to: number) => {
    if (!reduce) v.value = withTiming(to, M.pressIn);
  };
  const pressOut = (v: typeof press) => {
    v.value = reduce ? 1 : withTiming(1, M.pressOut);
  };
  const attachStyle = useAnimatedStyle(() => ({ transform: [{ scale: attachPress.value }] }));

  const submit = () => {
    if (state.disabled) return;
    const text = value;
    if (!reduce && text.trim()) setFly({ id: ++flyId.current, text });
    onSend();
  };

  const onBoxLayout = (e: LayoutChangeEvent) => setBox({ w: e.nativeEvent.layout.width, h: e.nativeEvent.layout.height });
  const clearFly = useCallback((id: number) => setFly((f) => (f && f.id === id ? null : f)), []);

  return (
    <View
      onLayout={onBoxLayout}
      style={{
        borderRadius: G.radius,
        backgroundColor: t.box,
        paddingTop: G.padding.top,
        paddingRight: G.padding.right,
        paddingBottom: G.padding.bottom,
        paddingLeft: G.padding.left,
        boxShadow: [
          { offsetX: 0, offsetY: 0, blurRadius: 0, spreadDistance: 1, color: focused ? t.lineFocus : t.line2 },
          { offsetX: 0, offsetY: 18, blurRadius: 38, spreadDistance: -22, color: t.shadowStrong },
          { offsetX: 0, offsetY: 2, blurRadius: 6, spreadDistance: -3, color: t.shadow },
        ],
      }}
    >
      <ComposerRunningLight width={box.w} height={box.h} active={busy} reduceMotion={reduce} accent={t.accent} accent2={t.accent2} />

      <Pressable accessible={false} onPress={() => inputRef.current?.focus()}>
        <Animated.View
          onLayout={(e) => setInputW(e.nativeEvent.layout.width)}
          style={[{ overflow: "hidden", paddingRight: G.inputPadRight }, taStyle]}
        >
          <TextInput
            ref={inputRef}
            value={value}
            onChangeText={onChangeText}
            onContentSizeChange={onContentSizeChange}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            placeholder={placeholder}
            placeholderTextColor={t.placeholder}
            multiline
            scrollEnabled={scrolls}
            editable={editable}
            style={{
              height: MAX_HEIGHT,
              padding: 0,
              margin: 0,
              color: t.ink,
              fontSize: G.fontSize,
              lineHeight: LINE_HEIGHT,
              letterSpacing: -0.15,
              textAlignVertical: "top",
            }}
          />
        </Animated.View>
      </Pressable>

      <View style={{ flexDirection: "row", alignItems: "center", gap: G.barGap, marginTop: G.barMarginTop, marginLeft: G.barMarginLeft }}>
        <Animated.View style={attachStyle}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Thêm ảnh"
            accessibilityState={{ disabled: attachDisabled }}
            disabled={attachDisabled}
            onPress={onAttach}
            onPressIn={() => pressIn(attachPress, 0.92)}
            onPressOut={() => pressOut(attachPress)}
            style={{
              width: G.buttonSize,
              height: G.buttonSize,
              borderRadius: G.buttonSize / 2,
              alignItems: "center",
              justifyContent: "center",
              borderWidth: 1,
              borderColor: t.line2,
              opacity: attachDisabled ? 0.4 : 1,
            }}
          >
            <Svg width={16} height={16} viewBox="0 0 24 24" fill="none" stroke={t.ink2} strokeWidth={2} strokeLinecap="round">
              <Path d="M12 5v14M5 12h14" />
            </Svg>
          </Pressable>
        </Animated.View>

        <View style={{ marginLeft: "auto" }}>
          <Animated.View style={sendStyle}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={state.label}
              accessibilityState={{ disabled: state.disabled, busy: state.generating }}
              disabled={state.disabled}
              onPress={submit}
              onPressIn={() => pressIn(press, 0.88)}
              onPressOut={() => pressOut(press)}
              testID="coach-send"
              style={{
                width: G.buttonSize,
                height: G.buttonSize,
                borderRadius: G.buttonSize / 2,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: state.dimmed ? t.surface3 : t.ink,
              }}
            >
              <Animated.View style={[{ position: "absolute" }, arrowStyle]}>
                <Svg width={18} height={18} viewBox="0 0 24 24" fill="none" stroke={state.dimmed ? t.ink3 : t.onInk} strokeWidth={2.3} strokeLinecap="round" strokeLinejoin="round">
                  <Path d="M12 19V5.5M6 11l6-6 6 6" />
                </Svg>
              </Animated.View>
              <Animated.View
                testID="coach-send-square"
                style={[{ position: "absolute", width: 11, height: 11, borderRadius: 3, backgroundColor: t.onInk }, squareStyle]}
              />
            </Pressable>
          </Animated.View>
        </View>
      </View>

      {fly ? <FlyingText key={fly.id} id={fly.id} text={fly.text} width={inputW} color={t.ink} onDone={clearFly} /> : null}
    </View>
  );
}

/** The sent text lifting off the textarea: translateY -22, scale .97, fade, 420ms (the original's blur(3px) has no RN equivalent). */
function FlyingText({ id, text, width, color, onDone }: { id: number; text: string; width: number; color: string; onDone: (id: number) => void }) {
  const p = useSharedValue(0);
  useEffect(() => {
    p.value = withTiming(1, { duration: M.fly.duration, easing: M.fly.easing }, (finished) => {
      if (finished) runOnJS(onDone)(id);
    });
    return () => cancelAnimation(p);
  }, [p, id, onDone]);
  const style = useAnimatedStyle(() => ({
    opacity: 1 - p.value,
    transform: [{ translateY: p.value * M.fly.rise }, { scale: 1 + p.value * (M.fly.scaleTo - 1) }],
  }));
  return (
    <Animated.View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={[{ position: "absolute", left: G.padding.left, top: G.padding.top, width: Math.max(0, width - G.inputPadRight) }, style]}>
      <Text numberOfLines={4} style={{ color, fontSize: G.fontSize, lineHeight: LINE_HEIGHT, letterSpacing: -0.15 }}>
        {text}
      </Text>
    </Animated.View>
  );
}
