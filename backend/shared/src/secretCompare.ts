import { createHash, timingSafeEqual } from "crypto";

/**
 * Constant-time check that `provided` equals one of the `accepted` secrets.
 *
 * A plain `===` / `Array.includes` stops at the first differing character, so response timing
 * leaks how much of a guess was right. Both sides are hashed to the same fixed length first
 * (timingSafeEqual needs equal lengths, and this also hides the real secret's length), and every
 * accepted value is compared even after a match. Empty / missing values never match.
 */
export function secretMatches(
  provided: string | null | undefined,
  accepted: ReadonlyArray<string | null | undefined>,
): boolean {
  if (typeof provided !== "string" || provided.length === 0) return false;
  const providedDigest = createHash("sha256").update(provided, "utf8").digest();
  let matched = false;
  for (const candidate of accepted) {
    if (typeof candidate !== "string" || candidate.length === 0) continue;
    const candidateDigest = createHash("sha256").update(candidate, "utf8").digest();
    if (timingSafeEqual(providedDigest, candidateDigest)) matched = true;
  }
  return matched;
}
