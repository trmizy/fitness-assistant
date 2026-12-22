import { useEffect, type RefObject } from "react";
import { findNodeHandle, Keyboard, TextInput, type ScrollView } from "react-native";

/**
 * When the keyboard opens over a form, bring what the user needs back into view: with `toEnd` the bottom of the
 * form (its submit button — "Tiếp tục" of the sign-up form sat half under the keyboard, 22/12), otherwise the field
 * being typed into. The Android window resizes for the keyboard but a ScrollView does not follow the focused input
 * by itself.
 */
export function useKeyboardScroll(ref: RefObject<ScrollView | null>, opts: { toEnd?: boolean } = {}) {
  const toEnd = !!opts.toEnd;
  useEffect(() => {
    const sub = Keyboard.addListener("keyboardDidShow", () => {
      const scroll = ref.current;
      if (!scroll) return;
      if (toEnd) {
        setTimeout(() => scroll.scrollToEnd({ animated: true }), 50);
        return;
      }
      const input: any = TextInput.State.currentlyFocusedInput?.();
      const inner: any = (scroll as any).getInnerViewRef?.() ?? (scroll as any).getInnerViewNode?.();
      const relativeTo = inner ? findNodeHandle(inner) : null;
      if (!input?.measureLayout || relativeTo == null) return;
      input.measureLayout(
        relativeTo,
        (_x: number, y: number) => scroll.scrollTo({ y: Math.max(0, y - 140), animated: true }),
        () => undefined,
      );
    });
    return () => sub.remove();
  }, [ref, toEnd]);
}
