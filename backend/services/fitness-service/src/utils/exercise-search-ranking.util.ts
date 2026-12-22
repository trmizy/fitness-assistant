/**
 * Xếp hạng + khử trùng kết quả tìm bài tập (QA 2026-12-22: "squat" ra "Ankle Circles", "bench" ra "Curl", mỗi bài hiện 2 lần).
 *
 * Nguyên nhân gốc (exercise.service.ts::listExercises trước đây): `search` khớp OR trên exerciseName, instructions (chữ tự do — "squat"/"bench" xuất hiện
 * trong hướng dẫn của rất nhiều bài khác), bodyPart/equipment/activity enum và muscleGroups; rồi sắp XẾP THEO TÊN A-Z, không theo độ liên quan, và catalog có
 * nhiều dòng PUBLISHED cùng tên (ví dụ "Ab Crunch") nên mỗi bài hiện hai lần.
 *
 * Quy tắc: hạng khớp tên (đúng hệt 0 > bắt đầu bằng 1 > bắt đầu một từ 2 > chứa / đủ mọi từ 3) > khớp meta có cấu trúc (nhóm cơ/bodyPart/thiết bị 4) > chỉ khớp trong
 * instructions 5. Có ít nhất một khớp tên/meta thì các dòng chỉ-khớp-hướng-dẫn bị loại. Cùng tên chuẩn hóa VÀ cùng thiết bị chỉ giữ MỘT dòng; cùng tên nhưng khác thiết bị (Goblet Squat kettlebell vs dumbbell) vẫn hiện riêng (không xóa dòng nào khỏi catalog).
 */

export type SearchableExercise = {
  id: string;
  exerciseName: string;
  typeOfEquipment?: string | null;
  videoUrl?: string | null;
  movementPattern?: string | null;
};

export type MatchTier = 0 | 1 | 2 | 3 | 4 | 5;

export function normalizeSearchText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/gi, "d")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Hạng khớp TÊN của một bài với truy vấn; null nếu tên không khớp. */
export function nameMatchTier(exerciseName: string, query: string): MatchTier | null {
  const name = normalizeSearchText(exerciseName);
  const q = normalizeSearchText(query);
  if (!q) return null;
  if (name === q) return 0;
  if (name.startsWith(`${q} `) || name.startsWith(q)) return 1;
  const words = name.split(" ");
  const qWords = q.split(" ");
  if (words.some((word, index) => index > 0 && word.startsWith(qWords[0]) && words.slice(index).join(" ").startsWith(q))) return 2;
  if (name.includes(q)) return 3;
  if (qWords.length > 1 && qWords.every((token) => words.some((word) => word.startsWith(token)))) return 3;
  return null;
}

export type RankInput<T extends SearchableExercise> = {
  rows: T[];
  query: string;
  /** Khớp meta có cấu trúc (nhóm cơ / bodyPart / thiết bị / loại hoạt động) — quyết định ở service từ chính dòng. */
  isStructuredMatch: (row: T) => boolean;
};

function preferRow<T extends SearchableExercise>(a: T, b: T): T {
  const score = (r: T) => (r.videoUrl ? 2 : 0) + (r.movementPattern ? 1 : 0);
  const diff = score(b) - score(a);
  if (diff !== 0) return diff > 0 ? b : a;
  return a.id <= b.id ? a : b;
}

/** Khử trùng theo (tên chuẩn hóa + thiết bị) (giữ dòng đầy đủ nhất, ổn định theo id). Thứ tự xuất hiện đầu tiên của mỗi tên được giữ nguyên. */
export function dedupeByNormalizedName<T extends SearchableExercise>(rows: T[]): T[] {
  const order: string[] = [];
  const best = new Map<string, T>();
  for (const row of rows) {
    const key = `${normalizeSearchText(row.exerciseName)}|${row.typeOfEquipment ?? ""}`;
    const current = best.get(key);
    if (!current) {
      order.push(key);
      best.set(key, row);
    } else {
      best.set(key, preferRow(current, row));
    }
  }
  return order.map((key) => best.get(key)!);
}

export function rankExerciseSearch<T extends SearchableExercise>({ rows, query, isStructuredMatch }: RankInput<T>): T[] {
  const tiered = rows.map((row) => {
    const byName = nameMatchTier(row.exerciseName, query);
    const tier: MatchTier = byName ?? (isStructuredMatch(row) ? 4 : 5);
    return { row, tier };
  });
  const bestTier = tiered.reduce<number>((min, item) => Math.min(min, item.tier), 5);
  const kept = bestTier <= 4 ? tiered.filter((item) => item.tier <= 4) : tiered;
  kept.sort((a, b) => a.tier - b.tier || a.row.exerciseName.localeCompare(b.row.exerciseName, "en", { sensitivity: "base" }) || a.row.id.localeCompare(b.row.id));
  return dedupeByNormalizedName(kept.map((item) => item.row));
}
