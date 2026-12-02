/**
 * Tiny async key/value wrapper over `localStorage` — the storage behind the access token,
 * refresh token and cached user.
 *
 * It replaces `@capacitor/preferences`, whose web implementation was exactly this. The
 * `CapacitorStorage.` key prefix is kept on purpose: it is what every already-logged-in
 * browser has in localStorage today, so dropping or renaming it would sign everyone out
 * (and vite.config.ts's login-chunk preload check reads the same key). Do not "clean it up".
 *
 * Async on purpose so call sites (api.ts, session.ts, ...) keep their existing await shape.
 */
const KEY_PREFIX = "CapacitorStorage.";

export const webStorage = {
  async get({ key }: { key: string }): Promise<{ value: string | null }> {
    return { value: localStorage.getItem(KEY_PREFIX + key) };
  },
  async set({ key, value }: { key: string; value: string }): Promise<void> {
    localStorage.setItem(KEY_PREFIX + key, value);
  },
  async remove({ key }: { key: string }): Promise<void> {
    localStorage.removeItem(KEY_PREFIX + key);
  },
};
