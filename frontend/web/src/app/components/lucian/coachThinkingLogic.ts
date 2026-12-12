/**
 * Pure logic behind the AI Coach "thinking" bubble (Lucian #453 header + #454 steps): maps the REAL SSE status events
 * the ai-service sends to short step labels and keeps the small state machine stored on the pending reply message.
 * No React, no DOM, no clock of its own (callers pass `now`), so it is unit-testable and cheap to persist.
 */

export interface CoachThinking {
  /** Labels of the real status events received so far, in order (deduped, capped). */
  steps: string[];
  /** Epoch ms when the question was sent. */
  startedAt: number;
  /** Epoch ms of the first answer token (or of `done` if no token came). Unset while still waiting. */
  firstTokenAt?: number;
  /** The client-side 10s "model is slow" notice fired (not a step). */
  slowNotice?: boolean;
  /** The request failed before an answer arrived. */
  failed?: boolean;
}

export type ThinkingPhase = "running" | "done" | "failed";
export type StepState = "done" | "run" | "fail";

/** Text of the client-side slow notice (services/api.ts chatStream, after 10s). Shown under the header, never as a step. */
export const COACH_SLOW_NOTICE = "AI Coach đang chuẩn bị câu trả lời, vui lòng chờ thêm một chút...";

const MAX_STEPS = 8;
const MAX_LABEL = 80;

/** Known ai-service status text (normalised: trimmed, trailing dots/ellipsis removed, lower-cased) -> short label. */
const KNOWN: Array<[string, string]> = [
  ["ai đang phân tích dữ liệu", "Phân tích dữ liệu"],
  ["ai đang đối chiếu ngữ cảnh và bằng chứng", "Đối chiếu ngữ cảnh & bằng chứng"],
  ["ai đang tạo câu trả lời cá nhân hóa", "Soạn câu trả lời cá nhân hoá"],
  ["ai đang tạo câu trả lời cá nhân hoá", "Soạn câu trả lời cá nhân hoá"],
  ["đang dùng kế hoạch an toàn đã kiểm chứng", "Dùng kế hoạch an toàn đã kiểm chứng"],
];

/** Trim whitespace and trailing dots / ellipsis characters. */
export function trimStatus(raw: string): string {
  return String(raw ?? "").replace(/[\s.…]+$/u, "").replace(/^\s+/, "");
}

const normalise = (raw: string) => trimStatus(raw).toLocaleLowerCase("vi");

export function isSlowNotice(raw: string): boolean {
  return normalise(raw) === normalise(COACH_SLOW_NOTICE);
}

/** Short label for a status message; unknown text is shown as-is (trailing dots trimmed, length capped). */
export function labelForStatus(raw: string): string {
  const trimmed = trimStatus(raw);
  const key = normalise(raw);
  const hit = KNOWN.find(([k]) => k === key);
  if (hit) return hit[1];
  return trimmed.length > MAX_LABEL ? `${trimmed.slice(0, MAX_LABEL - 1)}…` : trimmed;
}

export function startThinking(now: number): CoachThinking {
  return { steps: [], startedAt: now };
}

/** Drops the flag (the key is omitted, not set to undefined, so the stored JSON stays minimal). */
function clearSlow(t: CoachThinking): CoachThinking {
  const { slowNotice: _slow, ...rest } = t;
  return rest;
}

const settled = (t: CoachThinking) => t.firstTokenAt !== undefined || t.failed === true;

/**
 * A status event. Ignored once the answer started streaming or the request failed (late-status guard).
 * The slow notice sets a flag; a real step is appended (deduped by label) and clears the notice, since progress resumed.
 */
export function applyStatus(t: CoachThinking, raw: string): CoachThinking {
  if (settled(t)) return t;
  if (isSlowNotice(raw)) return t.slowNotice ? t : { ...t, slowNotice: true };
  const label = labelForStatus(raw);
  if (!label) return t;
  if (t.steps.includes(label)) return t;
  const steps = [...t.steps, label].slice(-MAX_STEPS);
  return { ...clearSlow(t), steps };
}

/** First answer token (or `done` without tokens). Idempotent: the first call wins. */
export function applyFirstToken(t: CoachThinking, now: number): CoachThinking {
  if (t.firstTokenAt !== undefined || t.failed) return t;
  return { ...clearSlow(t), firstTokenAt: now };
}

/** Request failed (also after a partial answer: the store then replaces the text with the error, so the header must say so). */
export function applyFailure(t: CoachThinking): CoachThinking {
  if (t.failed) return t;
  return { ...clearSlow(t), failed: true };
}

export function thinkingPhase(t: CoachThinking): ThinkingPhase {
  if (t.failed) return "failed";
  return t.firstTokenAt !== undefined ? "done" : "running";
}

/**
 * Seconds shown in "Đã suy nghĩ trong N giây": send -> first token, rounded. With real steps N is at least 1;
 * with no steps at all it is shown only when it rounds to >= 1 (null otherwise, i.e. show nothing).
 */
export function thoughtSeconds(t: CoachThinking): number | null {
  if (t.firstTokenAt === undefined) return null;
  const raw = Math.round((t.firstTokenAt - t.startedAt) / 1000);
  if (t.steps.length > 0) return Math.max(1, raw);
  return raw >= 1 ? raw : null;
}

/** Per-step visual state: running -> all but the last are done, the last spins; done -> all done; failed -> last is `fail` (unless the answer had already started). */
export function stepStates(t: CoachThinking): StepState[] {
  const phase = thinkingPhase(t);
  const last = t.steps.length - 1;
  return t.steps.map((_, i) => {
    if (phase === "done") return "done";
    if (i < last) return "done";
    if (t.firstTokenAt !== undefined) return "done"; // failed after the answer had started: every step had completed
    return phase === "failed" ? "fail" : "run";
  });
}

/** Index of the step the rail fill should reach (the running step's icon; the last step when done; the step before a failed one). */
export function railFillIndex(t: CoachThinking): number {
  const n = t.steps.length;
  if (n === 0) return 0;
  const phase = thinkingPhase(t);
  if (phase === "done") return n - 1;
  if (phase === "failed") return t.firstTokenAt !== undefined ? n - 1 : Math.max(0, n - 2);
  return n - 1;
}

export function headerText(t: CoachThinking): string | null {
  const phase = thinkingPhase(t);
  if (phase === "running") return "Đang suy nghĩ…";
  if (phase === "failed") return "Không hoàn tất";
  const n = thoughtSeconds(t);
  return n === null ? null : `Đã suy nghĩ trong ${n} giây`;
}

/**
 * Whether the bubble should render anything. `live` = this is the reply currently being produced.
 * A stored (reloaded) message that never got its first token and did not fail is stale: render nothing.
 */
export function shouldRenderThinking(t: CoachThinking | undefined, live: boolean): t is CoachThinking {
  if (!t) return false;
  const phase = thinkingPhase(t);
  if (phase === "running") return live;
  return headerText(t) !== null;
}
