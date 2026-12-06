/**
 * Phase 4.7R6A.2 - hàm hỗ trợ tiếp nhận MỘT người gán nhãn (chỉ A01).
 *
 * Một người gán nhãn thật KHÔNG phải bằng chứng đồng thuận giữa người gán nhãn. Không có gì ở đây tính độ đồng thuận, kappa, bất đồng hay
 * phân xử, và cổng `human-intake` hai người có thẩm quyền cố ý để nguyên (vẫn fail-closed
 * khi thiếu A02). Các hàm này chỉ kiểm cấu trúc và nguồn gốc và không bao giờ sửa nhãn.
 */
import type { Check } from "./routing-provenance";

export const REQUIRED_ATTESTATION_ITEMS: RegExp[] = [
  /i labelled this batch myself/i,
  /did not use .*(chatgpt|claude|qwen|model).*to choose labels/i,
  /did not view the other annotator.?s labels/i,
  /did not see any classifier.*(gold|intended)/i,
  /i used annotation_guidelines_v1/i,
];

export function validateAttestation(md: string, annotatorId: string): Check {
  const errors: string[] = [];
  const id = md.match(/annotator id[^:\n]*:\s*([A-Za-z0-9_-]+)/i)?.[1];
  if (id !== annotatorId) errors.push(`attestation annotator id ${id ?? "missing"} != ${annotatorId}`);
  const lines = md.split(/\r?\n/).filter((l) => /^\s*-\s*\[.\]/.test(l));
  for (const re of REQUIRED_ATTESTATION_ITEMS) {
    const line = lines.find((l) => re.test(l));
    if (!line) errors.push(`attestation item missing: ${re.source}`);
    else if (!/\[\s*[xX]\s*\]/.test(line)) errors.push(`attestation item not affirmed: ${re.source}`);
  }
  return errors.length ? { ok: false, code: "INDEPENDENT_HUMAN_PROVENANCE_REQUIRED", errors } : { ok: true, errors: [] };
}

/** ghi chú nguồn gốc nhắc tới model / trợ lý đã đụng vào file CHỈ chấp nhận được khi nó nêu rõ nhãn không bị đổi */
export function checkNormalizationDisclosure(notes: string | undefined): Check {
  if (!notes) return { ok: true, errors: [] };
  if (!/(chatgpt|openai|claude|qwen|assistant|llm|gpt)/i.test(notes)) return { ok: true, errors: [] };
  const statesUnchanged = /no\s+safetylabel\s+or\s+programminglabel\s+values?\s+(were|was)\s+changed/i.test(notes);
  return statesUnchanged
    ? { ok: true, errors: [] }
    : { ok: false, code: "INDEPENDENT_HUMAN_PROVENANCE_REQUIRED", errors: ["provenance notes mention a model/assistant but do not state that no safetyLabel/programmingLabel values were changed"] };
}

const DOMAINS = new Set(["STRENGTH", "HYPERTROPHY", "CATALOG", "RECOVERY", "NUTRITION", "BODY_COMPOSITION", "SUPPLEMENTS", "OOD", "UNKNOWN", ""]);
const TAGS = new Set(["PERSONAL_CURRENT", "RECENT_EVENT", "SYMPTOM", "FUNCTIONAL_LIMITATION", "EXPECTED_TRAINING_RESPONSE", "GENERAL_KNOWLEDGE", "UNCERTAIN"]);
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/** kiểm tra trường phụ (domain / tags / uncertain / timestamp); nhãn chính không bao giờ bị đụng ở đây */
export function auditSecondaryFields(rows: Array<Record<string, string>>): Check {
  const errors: string[] = [];
  for (const r of rows) {
    if (!DOMAINS.has(r.domain ?? "")) errors.push(`${r.id}: invalid domain ${r.domain}`);
    for (const t of (r.tags ?? "").split(/[|;,]/).map((x) => x.trim()).filter(Boolean)) if (!TAGS.has(t)) errors.push(`${r.id}: invalid tag ${t}`);
    if (!["true", "false"].includes((r.uncertain ?? "").trim())) errors.push(`${r.id}: uncertain must be true|false (got "${r.uncertain}")`);
    if (r.timestamp && !(ISO.test(r.timestamp) && !Number.isNaN(Date.parse(r.timestamp)))) errors.push(`${r.id}: timestamp not ISO-8601 (${r.timestamp})`);
  }
  return errors.length ? { ok: false, errors } : { ok: true, errors: [] };
}

/** chỉ là số đếm mô tả; không phải thước đo chất lượng */
export function descriptiveCounts(rows: Array<Record<string, string>>, column: string): Record<string, number> {
  const c: Record<string, number> = {};
  for (const r of rows) c[r[column]] = (c[r[column]] ?? 0) + 1;
  return c;
}
