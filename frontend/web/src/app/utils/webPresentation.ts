/**
 * Web presentation gate for the navigation design-system prototype.
 *
 * Always true in a normal build. The only way to get `false` is DEV-only: `?ui=legacy`
 * previews the previous (pre-prototype) markup that the `WEB_UI === false` branches still
 * carry, in a normal browser.
 */
export function isWebPresentation(): boolean {
  if (import.meta.env?.DEV && typeof window !== "undefined" && new URLSearchParams(window.location.search).get("ui") === "legacy") return false;
  return true;
}
