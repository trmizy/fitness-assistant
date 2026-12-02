import { useCallback, useEffect, useMemo, useRef, type PointerEvent, type UIEvent } from "react";

/**
 * Drives the `.scroll-overlay` scrollbar (styles/gymini-web-ui.css). Spread the returned props on the scroll container:
 *  - `data-scrolling` is set on scroll and removed `hideAfterMs` (~800 ms) after the last scroll event;
 *  - `data-hover` is set while a mouse/pen pointer is over the container. Chromium does not restyle the scrollbar
 *    thumb from the owner's `:hover` (verified in a real browser), so hover is mirrored as an attribute; touch
 *    pointers are ignored, they keep the native overlay scrollbar.
 * Attributes are written to the DOM node directly, so scrolling/hovering never re-renders the component.
 * One hook call per scroll container.
 */
export function useScrollOverlay<T extends HTMLElement = HTMLDivElement>(hideAfterMs = 800) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const node = useRef<T | null>(null);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
      node.current?.removeAttribute("data-scrolling");
      node.current?.removeAttribute("data-hover");
    },
    [],
  );

  const onScroll = useCallback(
    (event: UIEvent<T>) => {
      const el = event.currentTarget;
      node.current = el;
      el.setAttribute("data-scrolling", "");
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => el.removeAttribute("data-scrolling"), hideAfterMs);
    },
    [hideAfterMs],
  );

  const onPointerEnter = useCallback((event: PointerEvent<T>) => {
    if (event.pointerType === "touch") return;
    node.current = event.currentTarget;
    event.currentTarget.setAttribute("data-hover", "");
  }, []);

  const onPointerLeave = useCallback((event: PointerEvent<T>) => {
    event.currentTarget.removeAttribute("data-hover");
  }, []);

  return useMemo(() => ({ onScroll, onPointerEnter, onPointerLeave }), [onScroll, onPointerEnter, onPointerLeave]);
}
