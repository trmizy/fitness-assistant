/**
 * Pure logic of the "pick a brand" combobox in the PT -> gym collaboration dialog
 * (components/gym/BrandCombobox.tsx). Kept free of React so it can be unit-tested.
 */

/** Which body the suggestion list shows. `loading` also covers the 200 ms debounce gap after a keystroke. */
export type ComboBodyState = "loading" | "error" | "empty" | "list";

export function comboBodyState(o: { loading: boolean; error: boolean; count: number }): ComboBodyState {
  if (o.count > 0) return "list"; // never hide results we already have behind a spinner (e.g. while loading more)
  if (o.loading) return "loading";
  if (o.error) return "error";
  return "empty";
}

/** Index of the first selectable (not disabled) option, or -1. */
export function firstEnabled(disabled: readonly boolean[]): number {
  return disabled.findIndex((d) => !d);
}

/**
 * Arrow-key navigation: moves to the next/previous selectable option, wrapping around and skipping disabled
 * (already proposed) brands. `current` -1 means "nothing highlighted yet". Returns -1 when nothing is selectable.
 */
export function moveActive(current: number, delta: 1 | -1, disabled: readonly boolean[]): number {
  const n = disabled.length;
  if (n === 0) return -1;
  let i = current;
  for (let step = 0; step < n; step += 1) {
    i = i < 0 ? (delta === 1 ? 0 : n - 1) : (i + delta + n) % n;
    if (!disabled[i]) return i;
  }
  return -1;
}

/** Keeps the highlight valid after the option list changed (new search results, more pages loaded). */
export function clampActive(current: number, disabled: readonly boolean[]): number {
  if (current >= 0 && current < disabled.length && !disabled[current]) return current;
  return firstEnabled(disabled);
}

/** Infinite scroll inside the list: ask for the next page once the user is near the bottom. */
export function shouldLoadMore(
  m: { scrollTop: number; clientHeight: number; scrollHeight: number },
  hasNextPage: boolean,
  fetching: boolean,
  threshold = 48,
): boolean {
  if (!hasNextPage || fetching) return false;
  return m.scrollHeight - (m.scrollTop + m.clientHeight) <= threshold;
}

/** Stable DOM id of an option, used by aria-activedescendant. */
export const brandOptionDomId = (listId: string, index: number) => `${listId}-opt-${index}`;
