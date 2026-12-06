/**
 * Roadmap P2 "Canonical import framework"
 * (docs/features/CANONICAL_IMPORT_FRAMEWORK_IMPACT_ANALYSIS.md).
 *
 * Bộ khớp bài tập chuyên dụng, chỉ theo tên, cho import. `detectDuplicate`
 * (exercise-duplicate-detector.ts, được Custom Exercises dùng lại nguyên cho chống trùng
 * catalog) so các bản ghi bài tập đầy đủ — thiết bị, cơ, movement pattern. Một dòng CSV import chỉ
 * có một chuỗi tên thuần (vd `exercise_title` của Hevy), nên công cụ đó không áp dụng ở đây.
 * Thuần, không Prisma — unit test trực tiếp được.
 */
import { normalizeVietnamese } from "./normalizeVietnamese";

export interface MatchCandidate {
  id: string;
  name: string;
  confidence: number; // 0..1, token-Jaccard overlap
}

function normalizeName(name: string): string {
  // Dùng lại nguyên normalizeVietnamese (đã xử lý bỏ dấu NFD VÀ đ/Đ — thứ mà
  // riêng NFD KHÔNG phân rã, vì nó là một chữ cái gốc riêng, không phải cặp gốc+dấu — xem các
  // đường tìm kiếm exercise-review.service.ts/exercise.service.ts của chính codebase này về
  // cùng lý do dùng cùng helper). Phiên bản đầu của hàm này tự cài bỏ dấu bằng tay và chuẩn hóa
  // sai âm thầm mọi đ/Đ trong nhiều tên bài tập tiếng Việt của catalog này — bị chính unit
  // test của file này bắt, sửa bằng dùng lại helper có sẵn thay vì một bản thứ hai có lỗi.
  return normalizeVietnamese(name)
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenSet(name: string): Set<string> {
  return new Set(normalizeName(name).split(" ").filter(Boolean));
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  const intersection = [...a].filter((x) => b.has(x)).length;
  const union = new Set([...a, ...b]).size;
  return union === 0 ? 0 : intersection / union;
}

/** Điểm chồng token tối thiểu để một tên được đưa ra làm ứng viên — dưới mức này,
 * một tên gần với không liên quan hơn là thật sự giống, và hiện nó chỉ là nhiễu mà người
 * dùng phải bỏ qua. */
export const FUZZY_MATCH_THRESHOLD = 0.4;
/** Từ mức này trở lên, ứng viên đầu đủ tự tin để chọn sẵn (vẫn hiện cho người dùng xác
 * nhận tường minh — không bao giờ tự commit khi chưa xác nhận, theo quy tắc "không ánh xạ tự
 * động độ tin cậy thấp" của roadmap). */
export const EXACT_MATCH_THRESHOLD = 0.999;

/**
 * Xếp hạng tối đa `limit` bài tập catalog theo độ giống tên với `importedName`. Một khớp chính xác
 * (sau chuẩn hóa) luôn được 1 điểm và xếp đầu. Trả mảng rỗng khi không có gì vượt
 * FUZZY_MATCH_THRESHOLD — một "không khớp" trung thực, không bao giờ một lần đoán ép.
 */
export function matchExerciseName(
  importedName: string,
  catalog: Array<{ id: string; name: string }>,
  limit = 3,
): MatchCandidate[] {
  const importedTokens = tokenSet(importedName);
  const importedNormalized = normalizeName(importedName);

  const scored = catalog.map((c) => {
    const exact = normalizeName(c.name) === importedNormalized;
    const confidence = exact ? 1 : jaccard(importedTokens, tokenSet(c.name));
    return { id: c.id, name: c.name, confidence };
  });

  return scored
    .filter((s) => s.confidence >= FUZZY_MATCH_THRESHOLD)
    .sort((a, b) => b.confidence - a.confidence)
    .slice(0, limit);
}
