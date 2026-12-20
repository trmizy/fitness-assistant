/**
 * Phase 3 Batch 4 — honest handling of an exercise-swap phrase ("Đổi Bulgarian Split Squat luôn")
 * when there is NO pending CREATE_WORKOUT_PLAN draft for it to apply to. Confirmed again this batch
 * (same finding as Batch 3 §10): no fitness-service endpoint exists for "replace exercise X in my
 * ACTIVE program going forward." Falling through to generic chat here is exactly the documented
 * hallucination risk (claims a change that never happened) — this guard answers truthfully instead.
 *
 * Only fires when ALL of: an explicit swap/exclusion cue is literally in the message, a known
 * exercise-revision keyword is extracted, no pending workout draft exists, AND the message carries no
 * ordinal list-reference ("người thứ hai" — that combination almost always means a PT/PROGRAM
 * candidate exclusion, a different domain entirely, not a named exercise).
 *
 * Phase 3 Batch 5 defect (found by the unified-coach E2E suite, journey 1): the ordinal-reference
 * check alone was not enough. extractExerciseRevisionKeyword's own carrier-word stripping was only
 * ever designed to be safe when a pending draft already grounds the call (its sole original call
 * site, tryReviseWorkoutPlanDraft) — called standalone on arbitrary free text, it returns a non-null
 * leftover string for nearly any sufficiently long message (e.g. "Tạo cho tôi lịch giảm mỡ 4 buổi, tôi
 * tập ở nhà." strips down to a non-empty residue, because its carrier list treats "nhà" the same as
 * the colloquial particle "nha"/"nhé" after diacritic-stripping) — which made this guard wrongly
 * intercept a plain workout-CREATION request with no exclusion/swap cue at all. Fixed by also
 * requiring SWAP_CUE_RE: an explicit đổi/thay/không muốn/tránh/kiêng/loại bỏ/bỏ token in the raw text.
 *
 * extractExerciseRevisionKeyword is injected (not imported) because fitness-agent.service.ts is this
 * module's own caller — a direct import back would be circular, same constraint/fix as every other
 * Batch 3/4 revision module in this directory.
 */
import type { AgentBlock } from "../fitness-agent.service";
import { resolveOrdinalReference } from "./reference-resolution";
import { normalizeAgentText } from "../fitness-agent-intent";

const LIMITATION_ANSWER = "Mình chưa thể thay đổi vĩnh viễn bài tập trong chương trình đang áp dụng qua chat — bạn có thể dùng tính năng đổi bài ngay trong buổi tập, hoặc nói \"tạo lịch tập mới\" để mình đề xuất một lịch thay thế.";
const SWAP_CUE_RE = /\b(doi|thay the|thay|khong (?:co|muon|dung|the|thich|can)|tranh|kieng|loai bo|bo)\b/;

export function tryExplainUnsupportedPermanentSwap(
  question: string, hasPendingWorkoutDraft: boolean, extractExerciseRevisionKeyword: (text: string) => string | null,
): { answer: string; blocks: AgentBlock[] } | null {
  if (hasPendingWorkoutDraft) return null;
  const s = normalizeAgentText(question);
  if (!SWAP_CUE_RE.test(s)) return null;
  // A QUESTION about whether to drop an exercise ("Vậy tôi có nên bỏ squat không?") asks for advice, not a plan edit; it was
  // answered with "can't change your program via chat" (eval B4-44, 2026-11-11). Let the coach answer it.
  if (/\bco nen\b.*\bkhong\b|\bco can\b.*\bkhong\b|\bnen .*\bhay khong\b|\bco duoc khong\b|\?\s*$/.test(s) && !/\b(hay|giup|xin)\s+(doi|thay|bo)\b/.test(s)) return null;
  if (resolveOrdinalReference(question) !== null) return null;
  if (!extractExerciseRevisionKeyword(question)) return null;
  return { answer: LIMITATION_ANSWER, blocks: [] };
}

/**
 * Same hallucination class, ADD instead of swap (found live on AWS DEV, 2026-12-12): "kiểm tra lịch tập ngày mai" got the real
 * deterministic schedule answer, then "tăng thêm 1 bài đi" carried no đổi/thay/bỏ cue, so the swap guard above stayed silent and
 * the turn fell through to generic LLM chat. It answered with a whole made-up "Lịch tập mới" (pull exercises filed under "Upper
 * Push", invented days, "5 ngày/tuần" for a 6-day program) presented as the user's new schedule — nothing was saved, and
 * fitness-service has no endpoint to add an exercise to the ACTIVE program (only PATCH/DELETE of existing rows).
 *
 * Fires only when ALL of: no pending CREATE_WORKOUT_PLAN draft (tryReviseWorkoutPlanDraft / workout-adjustment-constraints own
 * "thêm bài" on a draft), an explicit add cue next to the word "bài" ("thêm/bổ sung … bài", "tăng thêm … bài", "tăng số bài"),
 * not a reading/lesson ("bài viết/học/báo/hát"), and the turn is a request rather than a question about whether to add one.
 */
const ADD_LIMITATION_ANSWER = "Mình chưa thể thêm bài vĩnh viễn vào chương trình đang áp dụng qua chat, nên lịch tập của bạn vẫn giữ nguyên. Bạn có thể bấm “Thêm bài tập” ngay trong buổi tập ở trang Tập luyện, hoặc nói “tạo lịch tập mới” để mình đề xuất một lịch có nhiều bài hơn cho bạn xem trước.";
const ADD_EXERCISE_RE = /\b(?:them|bo sung)\b(?:\s+\S+){0,3}?\s+bai\b|\btang\s+(?:them\s+)?(?:so\s+)?(?:luong\s+)?bai\b|\btang them\b(?:\s+\S+){0,2}?\s+bai\b/;
const NOT_EXERCISE_BAI_RE = /\bbai\s+(?:viet|hoc|bao|hat|giang|thuyet trinh)\b/;

export function tryExplainUnsupportedPermanentAdd(
  question: string, hasPendingWorkoutDraft: boolean,
): { answer: string; blocks: AgentBlock[] } | null {
  if (hasPendingWorkoutDraft) return null;
  const s = normalizeAgentText(question);
  if (!ADD_EXERCISE_RE.test(s) || NOT_EXERCISE_BAI_RE.test(s)) return null;
  // "Có nên thêm bài vai không?" asks for advice, not an edit: let the coach answer it (same rule as the swap guard).
  if (/\bco nen\b.*\bkhong\b|\bco can\b.*\bkhong\b|\bnen .*\bhay khong\b|\bco duoc khong\b|\?\s*$/.test(s) && !/\b(hay|giup|xin)\s+(them|bo sung|tang)\b/.test(s)) return null;
  return { answer: ADD_LIMITATION_ANSWER, blocks: [] };
}
