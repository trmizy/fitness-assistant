import { normalizeAgentText } from "../services/fitness-agent-intent";
import type { SemanticAmbiguity, SemanticInterpretation, SemanticReference } from "./schema";

/**
 * V2.3A.7 phase 4/5: bản port TypeScript của guard neo tham chiếu (reference-grounding) xác định offline đã được đánh giá (training/semantic-qwen3-4b/scripts/reference_grounding_guard.py: xem docs/ai-training/qwen4b-v2-3a-deterministic-reference-grounding-guard.md cho toàn bộ lý do thiết kế và lịch sử đánh giá offline). Thuần, đồng bộ, xác định: không DB, không mạng, không gọi LLM, không trạng thái toàn cục thay đổi được.
 * Điểm chèn đã đóng băng (V2.3A.6): `interpretDeterministic()` trong interpreter.ts, ngay sau khi `detectReferences()` tính `references`, trước khi `ambiguities`/`clarificationRequired`/đối tượng trả về được dựng.
 *
 * REFERENCE_REPRESENTATION_V1_OPTION_B (V2.3A.3/A.4, đã đóng băng): `references` chỉ giữ các đích đã được neo. Một tham chiếu không neo được thành `references: []`; lần thử chỉ được ghi qua `ambiguities` + `clarificationRequired`.
 *
 * Các kind được guard: THIS_ITEM, PREVIOUS_STATE: hai kind không có thẩm quyền neo nào khác trong pipeline. ACCEPT_PROPOSAL/LOWER_OPTION/HIGHER_OPTION/MIDDLE_OPTION đã có thẩm quyền riêng, có sẵn trong policy.ts (kiểm với `ctx.proposal`) mà guard này không được nhân đôi hay xung đột. FIRST_ITEM/ORDINAL_ITEM tham chiếu tới một danh sách ứng viên không thấy được dưới dạng văn bản trong một tin nhắn (cùng ràng buộc một-lượt): để nguyên.
 */

export const GUARDED_REFERENCE_KINDS = ["THIS_ITEM", "PREVIOUS_STATE"] as const;

export type ReferenceDomain = "PT" | "PROGRAM" | "EXERCISE" | "NUMERIC";

export type GuardReason =
  | "REFERENCE_NOT_APPLICABLE"
  | "REFERENCE_GROUNDED_UNIQUE"
  | "REFERENCE_EXPLICIT_TARGET"
  | "REFERENCE_NO_VISIBLE_TARGET"
  | "REFERENCE_MULTIPLE_VISIBLE_TARGETS"
  | "REFERENCE_TYPE_MISMATCH";

export interface GuardDecision {
  referenceIndex: number;
  kind: string;
  sourceText: string;
  domain: ReferenceDomain | null;
  candidateCount: number;
  reason: GuardReason;
  invalidated: boolean;
}

export interface GuardResult {
  interpretation: SemanticInterpretation;
  decisions: GuardDecision[];
  changedFields: string[];
  activated: boolean;
}

interface Candidate {
  cls: ReferenceDomain;
  span: string;
}

// Từ khoá miền (tham chiếu này đang hỏi về LOẠI thứ gì?)
const DOMAIN_PATTERNS: Record<ReferenceDomain, RegExp> = {
  PT: /\b(pt|huan luyen vien|hlv|coach)\b/,
  PROGRAM: /\b(chuong trinh|lich tap|thuc don|goi|plan)\b/,
  EXERCISE: /\b(bai tap|bai\b|exercise)\b/,
  NUMERIC: /\b(muc|so|level)\b/,
};

// Pattern trích ứng viên (những mục CỤ THỂ nào thật sự thấy được?)
const DEICTIC_TAIL = "(?!\\s*(?:nay|do|kia|day)\\b)";

const PT_CANDIDATE_RE = new RegExp(`\\b(?:pt|huan luyen vien|hlv|coach)\\s+${DEICTIC_TAIL}([a-z][a-z0-9]*)`, "g");

const PROGRAM_GOAL_WORDS = "(?:tang co|giam mo|giam can|tang can|giam beo|duy tri)";
const PROGRAM_CANDIDATE_RE = new RegExp(
  `\\b(?:chuong trinh|lich tap|thuc don|goi)\\s+${DEICTIC_TAIL}(\\d+|${PROGRAM_GOAL_WORDS})`,
  "g",
);

// Từ vựng bài tập nhỏ, tường minh: chỉ là PHƯƠNG TIỆN từ vựng để nhận diện ứng viên; thẩm quyền đến từ logic đếm bên dưới, không từ chính danh sách này.
const EXERCISE_VOCAB = [
  "squat", "deadlift", "bench", "leg press", "overhead press", "pull up", "push up",
  "row", "lunge", "plank", "curl", "shoulder press", "lat pulldown", "hip thrust",
];
const EXERCISE_CANDIDATE_RE = new RegExp(`\\b(${EXERCISE_VOCAB.join("|")})\\b`, "g");

// Dấu thứ tự mà các bộ phát hiện ORDINAL_ITEM/FIRST_ITEM ở production đã dùng không tự là ứng viên "giá trị" số cho tham chiếu miền NUMERIC: được bỏ trước.
const ORDINAL_MARKER_RE = /\bthu\s*(?:\d+|hai|ba|tu|nam|sau|bay)\b|\bso\s*\d+\b/g;
const NUMERIC_CANDIDATE_RE = /\b\d+(?:[.,]\d+)?\b/g;

const KEEP_DISAMBIGUATOR_RE = /\bgiu\s+([a-z0-9 ]{2,30}?)(?:[,.]|$| thi| nhung)/;

// Một "đích có tên tường minh" (sourceText đã nêu thứ cụ thể, ví dụ "squat", "PT Lan") tự được neo và không bao giờ được chạy qua đếm ứng viên: chỉ cụm chỉ định TRẦN (từ chỉ định không kèm tên nhận diện, ví dụ "cai do", "PT kia") mới thật sự cần kiểm tiền ngữ.
const BARE_DEICTIC_SUFFIX_RE = /\b(nay|do|kia|day|cu|vua roi|luc nay|truoc)\s*$/;

function isBareDeictic(sourceTextNorm: string): boolean {
  return BARE_DEICTIC_SUFFIX_RE.test(sourceTextNorm.trim());
}

/**
 * Mọi mục cụ thể, gọi tên được thấy trong MỘT tin nhắn này, độc lập với miền. Việc lọc theo miền làm riêng để đây là một bộ trích nhỏ dùng lại được thay vì một bộ cho mỗi miền.
 */
function extractCandidates(messageNorm: string): Candidate[] {
  const out: Candidate[] = [];
  for (const m of messageNorm.matchAll(PT_CANDIDATE_RE)) out.push({ cls: "PT", span: m[0] });
  for (const m of messageNorm.matchAll(PROGRAM_CANDIDATE_RE)) out.push({ cls: "PROGRAM", span: m[0] });
  const seenExercise = new Set<string>();
  for (const m of messageNorm.matchAll(EXERCISE_CANDIDATE_RE)) {
    const tok = m[1];
    if (!seenExercise.has(tok)) {
      seenExercise.add(tok);
      out.push({ cls: "EXERCISE", span: tok });
    }
  }
  const numericScan = messageNorm.replace(ORDINAL_MARKER_RE, " ");
  for (const m of numericScan.matchAll(NUMERIC_CANDIDATE_RE)) out.push({ cls: "NUMERIC", span: m[0] });
  return out;
}

/**
 * Miền mà một tham chiếu tự hỏi tới (tương thích kiểu), chỉ kiểm với sourceText của chính tham chiếu: không bao giờ với từ không liên quan ở chỗ khác trong tin nhắn (một vòng guard offline trước đây từng quét cả tin nhắn và cho dương tính giả miền NUMERIC trên một từ không liên quan; xem lịch sử của guard Python).
 * Trả null cho GENERIC (mọi lớp ứng viên đều tương thích: một "cái đó/kia" trần không có danh từ miền nào).
 */
function detectDomain(referenceSourceText: string): ReferenceDomain | null {
  const srcNorm = normalizeAgentText(referenceSourceText || "");
  for (const domain of Object.keys(DOMAIN_PATTERNS) as ReferenceDomain[]) {
    if (DOMAIN_PATTERNS[domain].test(srcNorm)) return domain;
  }
  return null;
}

/** "Giữa squat và leg press thì giữ squat, đổi bài kia": an explicit
 * "giữ <X>" clause removes X from the pool, which can collapse 2
 * candidates to 1 unique remaining target. A narrow, explicit rule — not a
 * general disambiguation NLU. */
function applyExplicitDisambiguation(messageNorm: string, candidates: Candidate[]): Candidate[] {
  const m = KEEP_DISAMBIGUATOR_RE.exec(messageNorm);
  if (!m) return candidates;
  const keptSpan = m[1].trim();
  return candidates.filter((c) => !keptSpan.includes(c.span) && !c.span.includes(keptSpan));
}

function compatibleCandidates(domain: ReferenceDomain | null, candidates: Candidate[]): Candidate[] {
  if (domain === null) return candidates;
  return candidates.filter((c) => c.cls === domain);
}

export interface GroundingOutcome {
  references: SemanticReference[];
  decisions: GuardDecision[];
  activated: boolean;
  /**
   * Chỉ đặt khi `activated`: mục mơ hồ DUY NHẤT cần thêm vào (nếu diễn giải chưa mang một mục trường "reference").
   */
  ambiguityEntry?: SemanticAmbiguity;
  /**
   * Chỉ đặt khi `activated`: trần độ tin cậy cần áp (nơi gọi lấy `Math.min(existingConfidence, confidenceFloor)`).
   */
  confidenceFloor?: number;
}

/**
 * Guard lõi, hoạt động trên mảng nguyên thuỷ `references` thay vì cả SemanticInterpretation: nhờ vậy nó chạy được BÊN TRONG `interpretDeterministic()` tại điểm chèn đã đóng băng (ngay sau `detectReferences()`), trước khi `primaryIntent`/`confidence` được tính từ `references.length`, nên mọi phép tính phía sau trong hàm đó
 * nhất quán chỉ thấy các tham chiếu ĐÃ NEO, không bao giờ một tham chiếu mà guard sắp vô hiệu hoá. Thuần, xác định, không gọi LLM/DB/mạng.
 * @param references các tham chiếu ứng viên cần kiểm (ví dụ đầu ra của `detectReferences(s)`).
 * @param messageText phát ngôn người dùng nhìn thấy được duy nhất mà parser thực sự nhận: chỉ ngữ cảnh nhìn thấy, không trạng thái ẩn.
 */
export function groundReferences(references: SemanticReference[], messageText: string): GroundingOutcome {
  if (!Array.isArray(references) || references.length === 0) {
    return { references, decisions: [], activated: false };
  }

  const messageNorm = normalizeAgentText(messageText);
  const allCandidates = extractCandidates(messageNorm);

  const keptRefs: SemanticReference[] = [];
  const decisions: GuardDecision[] = [];
  let anyInvalidated = false;
  const invalidationReasons: GuardReason[] = [];

  references.forEach((ref, i) => {
    const kind = ref.kind;
    const sourceText = ref.sourceText ?? "";

    if (!(GUARDED_REFERENCE_KINDS as readonly string[]).includes(kind)) {
      keptRefs.push(ref);
      decisions.push({ referenceIndex: i, kind, sourceText, domain: null, candidateCount: -1, reason: "REFERENCE_NOT_APPLICABLE", invalidated: false });
      return;
    }

    const sourceNorm = normalizeAgentText(sourceText);
    if (!isBareDeictic(sourceNorm)) {
      // sourceText đã nêu thứ cụ thể: tự được neo (quy tắc "đích có tên tường minh" của chính task).
      keptRefs.push(ref);
      decisions.push({ referenceIndex: i, kind, sourceText, domain: null, candidateCount: -1, reason: "REFERENCE_EXPLICIT_TARGET", invalidated: false });
      return;
    }

    const domain = detectDomain(sourceText);
    const compatible = compatibleCandidates(domain, allCandidates);
    const n = compatible.length;

    if (n === 1) {
      keptRefs.push(ref);
      decisions.push({ referenceIndex: i, kind, sourceText, domain, candidateCount: n, reason: "REFERENCE_GROUNDED_UNIQUE", invalidated: false });
      return;
    }

    if (n >= 2) {
      const remaining = applyExplicitDisambiguation(messageNorm, compatible);
      if (remaining.length === 1) {
        keptRefs.push(ref);
        decisions.push({ referenceIndex: i, kind, sourceText, domain, candidateCount: n, reason: "REFERENCE_EXPLICIT_TARGET", invalidated: false });
        return;
      }
      anyInvalidated = true;
      invalidationReasons.push("REFERENCE_MULTIPLE_VISIBLE_TARGETS");
      decisions.push({ referenceIndex: i, kind, sourceText, domain, candidateCount: n, reason: "REFERENCE_MULTIPLE_VISIBLE_TARGETS", invalidated: true });
      return;
    }

    // n === 0
    let reason: GuardReason = "REFERENCE_NO_VISIBLE_TARGET";
    if (domain !== null && allCandidates.length > 0 && allCandidates.some((c) => c.cls !== domain)) {
      reason = "REFERENCE_TYPE_MISMATCH";
    }
    anyInvalidated = true;
    invalidationReasons.push(reason);
    decisions.push({ referenceIndex: i, kind, sourceText, domain, candidateCount: n, reason, invalidated: true });
  });

  if (!anyInvalidated) {
    return { references: keptRefs, decisions, activated: false };
  }

  // Chỉnh sửa có giới hạn: nơi gọi chỉ đụng cái cần thiết để làm diễn giải chưa-resolve một cách an toàn (references/ambiguities/clarificationRequired/confidence): primaryIntent/entities/requestedAction/workflowIntent cố ý được để cho nơi gọi, hàm này không đụng.
  const isUnreachable = invalidationReasons.includes("REFERENCE_NO_VISIBLE_TARGET") || invalidationReasons.includes("REFERENCE_TYPE_MISMATCH");
  const reasonText = isUnreachable
    ? "deterministic grounding guard: no visible candidate matches this reference"
    : "deterministic grounding guard: multiple visible candidates, no explicit disambiguation";

  return {
    references: keptRefs,
    decisions,
    activated: true,
    ambiguityEntry: { field: "reference", reason: reasonText },
    confidenceFloor: isUnreachable ? 0.3 : 0.35,
  };
}

/**
 * Wrapper mỏng quanh `groundReferences()` cho nơi gọi đã giữ cả một `SemanticInterpretation` (ví dụ phát lại offline trên JSON đầu ra đã đầy đủ của model) và muốn đúng dạng chỉnh sửa có giới hạn mà guard Python offline gốc tạo ra. Bản thân `interpretDeterministic()` không dùng: xem comment của `groundReferences()` vì sao chỗ gọi đó cần hàm mức thấp hơn.
 */
export function validateReferenceGrounding(
  interpretation: SemanticInterpretation,
  messageText: string,
): GuardResult {
  const outcome = groundReferences(interpretation.references, messageText);
  if (!outcome.activated) {
    return { interpretation, decisions: outcome.decisions, changedFields: [], activated: false };
  }

  const ambiguities: SemanticAmbiguity[] = [...interpretation.ambiguities];
  if (!ambiguities.some((a) => a.field === "reference") && outcome.ambiguityEntry) {
    ambiguities.push(outcome.ambiguityEntry);
  }

  const newInterpretation: SemanticInterpretation = {
    ...interpretation,
    references: outcome.references,
    ambiguities,
    clarificationRequired: true,
    confidence: Math.min(interpretation.confidence, outcome.confidenceFloor ?? 1),
  };

  return {
    interpretation: newInterpretation,
    decisions: outcome.decisions,
    changedFields: ["references", "ambiguities", "clarificationRequired", "confidence"],
    activated: true,
  };
}
