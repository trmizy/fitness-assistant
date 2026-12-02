import { webStorage } from "./webStorage";

/**
 * Storage for the refresh token, on the web: the same localStorage-backed key/value store
 * as the access token and cached user (see webStorage.ts).
 */

const KEY = "refreshToken";

export async function readRefreshToken(): Promise<string | null> {
  const { value } = await webStorage.get({ key: KEY });
  return value && value !== "null" && value !== "undefined" ? value : null;
}

export async function writeRefreshToken(token: string): Promise<void> {
  await webStorage.set({ key: KEY, value: token });
}

export async function clearRefreshToken(): Promise<void> {
  await webStorage.remove({ key: KEY });
}
