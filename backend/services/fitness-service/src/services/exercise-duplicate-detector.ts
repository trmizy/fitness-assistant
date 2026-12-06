/**
 * Gate 3 — phát hiện trùng/biến thể bài tập đa tín hiệu.
 *
 * Yêu cầu gốc mà module này tồn tại để thỏa: chỉ khớp theo tên chính là điều mà các ví
 * dụ của task cảnh báo — "Bench Press" và "Dumbbell Bench Press" KHÔNG phải cùng một bài
 * và không bao giờ được lặng lẽ gộp chỉ vì tên chồng nhau. Module này là bộ phân loại
 * thuần, tất định, unit test được hoàn toàn — không LLM, không hộp đen tương đồng ML mờ — nên
 * mọi quyết định đều giải thích và tái lập được. Nó KHÔNG BAO GIỜ ghi vào database; caller quyết
 * định làm gì với quyết định trả về (tự liên kết, xếp hàng review, hay để riêng biệt).
 *
 * Thứ tự ưu tiên khóa khớp (theo spec của task, kiểm tra lần lượt):
 *   1. source + externalId               -> EXACT_SAME_SOURCE
 *   2. canonicalSlug                      -> EXACT_SAME_SOURCE (khi slug đã tồn tại)
 *   3. normalizedName + equipment + movementPattern -> EXACT_CROSS_SOURCE (nếu không có xung đột biến thể)
 *   4. normalizedName + primaryMuscles + equipment   -> EXACT_CROSS_SOURCE (nếu không có xung đột biến thể)
 * Dưới mức đó: heuristic chồng token phân biệt LIKELY_DUPLICATE (có khả năng cùng một bài,
 * đưa đi review) với POSSIBLE_VARIANT (liên quan nhưng là một bài khác thật — danh sách không-gộp tường minh).
 *
 * Tự liên kết chỉ được trả cho EXACT_SAME_SOURCE hoặc một kết quả EXACT_CROSS_SOURCE không
 * xung đột — LIKELY_DUPLICATE và POSSIBLE_VARIANT luôn vào hàng đợi review, không bao giờ tự
 * gộp, theo quy tắc tường minh của task.
 */

export type DuplicateDecision =
  | "EXACT_SAME_SOURCE"
  | "EXACT_CROSS_SOURCE"
  | "LIKELY_DUPLICATE"
  | "POSSIBLE_VARIANT"
  | "DISTINCT"
  | "MANUAL_REVIEW";

export interface ExerciseMatchCandidate {
  id: string;
  name: string;
  source: string; // e.g. "free_exercise_db" | "curated_vi" | "wger"
  externalId?: string | null;
  canonicalSlug?: string | null;
  equipment: string[]; // normalized equipment tokens, e.g. ["barbell","bench"]
  primaryMuscles: string[];
  secondaryMuscles?: string[];
  movementPattern?: string | null;
  mechanics?: "compound" | "isolation" | null;
  isUnilateral?: boolean | null;
}

export interface DuplicateMatchResult {
  decision: DuplicateDecision;
  confidence: number; // 0-1
  matchedFields: string[];
  conflictingFields: string[];
  proposedAction: string;
  affectedForeignKeys: string[]; // which of the two candidate ids would be affected if merged/linked
}

// ── Chuẩn hóa tên ───────────────────────────────────────────────────

const STOPWORDS = new Set(["a", "an", "the", "with", "on", "using", "and"]);

export function normalizeExerciseName(name: string): string {
  return name
    .toLowerCase()
    .replace(/đ/g, "d") // Vietnamese đ/Đ is a distinct precomposed character, NOT a base+combining-mark pair — NFD below does not decompose it, so it must be handled explicitly (same fix already applied in ai-service's nutrition_engine.ts).
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "") // strip remaining combining diacritics (Vietnamese tone marks, horn/breve, etc.)
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/[\s-]+/)
    .filter((tok) => tok.length > 0 && !STOPWORDS.has(tok))
    .join(" ")
    .trim();
}

function tokenSet(name: string): Set<string> {
  return new Set(normalizeExerciseName(name).split(" ").filter(Boolean));
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  const intersection = [...a].filter((x) => b.has(x)).length;
  const union = new Set([...a, ...b]).size;
  return union === 0 ? 0 : intersection / union;
}

// ── Các chiều phân biệt biến thể cứng ───────────────────────────────────────
// Mọi chồng token tên giữa hai bài khác nhau ở MỘT trong các nhóm này là hai bài
// riêng thật — không bao giờ tự gộp, thậm chí không bao giờ lặng lẽ phân loại là "likely
// duplicate". Mã hóa trực tiếp các ví dụ không-gộp tường minh của task (bench vs dumbbell
// bench, flat vs incline, back vs front squat, conventional vs Romanian deadlift, cable
// row vs barbell row, đơn phương trái/phải, machine vs free-weight).
const VARIANT_GROUPS: string[][] = [
  ["barbell", "dumbbell", "machine", "cable", "kettlebell", "bodyweight", "band", "smith", "trap", "ez", "bar"],
  ["incline", "decline", "flat"],
  ["front", "back", "box", "goblet", "hack", "split", "bulgarian", "sumo", "conventional", "romanian", "deficit", "stiff", "zercher"],
  ["left", "right", "unilateral", "single", "one", "alternating"],
  ["close", "wide", "underhand", "overhand", "neutral", "reverse", "supinated", "pronated"],
  ["seated", "standing", "lying", "kneeling"],
];

/** Kiểm tra token tên CỦA CẢ HAI bài VÀ mảng thiết bị của chúng để tìm xung đột phân
 * biệt biến thể cứng — một khác biệt chỉ hiện ở dữ liệu thiết bị có cấu trúc (vd "Bench
 * Press" thường so với "Dumbbell Bench Press" mà chỉ trường thiết bị, không nhất thiết mọi
 * tên, mang từ phân biệt) phải được bắt đáng tin như khi nó được ghi rõ trong cả hai tên. */
function variantConflicts(
  nameA: string,
  nameB: string,
  equipmentA: string[],
  equipmentB: string[],
): string[] {
  const tokensA = new Set([...tokenSet(nameA), ...equipmentA.map((e) => e.toLowerCase())]);
  const tokensB = new Set([...tokenSet(nameB), ...equipmentB.map((e) => e.toLowerCase())]);
  const conflicts: string[] = [];
  for (const group of VARIANT_GROUPS) {
    const inA = group.find((g) => tokensA.has(g));
    const inB = group.find((g) => tokensB.has(g));
    if (inA && inB && inA !== inB) {
      conflicts.push(`variant:${inA}!=${inB}`);
    }
  }
  return conflicts;
}

/** Chồng token tên tính SAU khi bỏ các từ phân biệt biến thể ở cả hai phía —
 * "back squat" và "front squat" chia sẻ động tác cơ bản thật ("squat") khi bỏ "back"/
 * "front", nhưng jaccard thuần trên token thô đếm thiếu phần chồng đó vì chính các từ
 * phân biệt bị tính ngược lại. Đây là thứ cho phép kiểm tra xung đột bên dưới kích hoạt
 * trên một cặp thật sự liên quan thay vì hai tên tình cờ không chia sẻ từ nhóm biến thể nào. */
function baseNameOverlap(nameA: string, nameB: string): number {
  const variantWords = new Set(VARIANT_GROUPS.flat());
  const stripVariants = (tokens: Set<string>) => new Set([...tokens].filter((t) => !variantWords.has(t)));
  return jaccard(stripVariants(tokenSet(nameA)), stripVariants(tokenSet(nameB)));
}

function equipmentOverlap(a: string[], b: string[]): { overlap: number; matches: boolean } {
  const setA = new Set(a.map((e) => e.toLowerCase()));
  const setB = new Set(b.map((e) => e.toLowerCase()));
  const overlap = jaccard(setA, setB);
  return { overlap, matches: overlap >= 0.5 };
}

function muscleOverlap(a: string[], b: string[]): { overlap: number; matches: boolean } {
  const setA = new Set(a.map((m) => m.toLowerCase()));
  const setB = new Set(b.map((m) => m.toLowerCase()));
  const overlap = jaccard(setA, setB);
  return { overlap, matches: overlap >= 0.5 };
}

export function detectDuplicate(
  a: ExerciseMatchCandidate,
  b: ExerciseMatchCandidate,
): DuplicateMatchResult {
  const affectedForeignKeys = [a.id, b.id];

  // 1. source + externalId
  if (a.source === b.source && a.externalId && b.externalId && a.externalId === b.externalId) {
    return {
      decision: "EXACT_SAME_SOURCE",
      confidence: 1,
      matchedFields: ["source", "externalId"],
      conflictingFields: [],
      proposedAction: "Auto-link — identical source record, safe to treat as the same row.",
      affectedForeignKeys,
    };
  }

  // 2. canonicalSlug
  if (a.canonicalSlug && b.canonicalSlug && a.canonicalSlug === b.canonicalSlug) {
    return {
      decision: "EXACT_SAME_SOURCE",
      confidence: 1,
      matchedFields: ["canonicalSlug"],
      conflictingFields: [],
      proposedAction: "Auto-link — identical canonical slug.",
      affectedForeignKeys,
    };
  }

  const normA = normalizeExerciseName(a.name);
  const normB = normalizeExerciseName(b.name);
  const nameIdentical = normA === normB && normA.length > 0;
  const conflicts = variantConflicts(a.name, b.name, a.equipment, b.equipment);
  const equip = equipmentOverlap(a.equipment, b.equipment);
  const muscles = muscleOverlap(a.primaryMuscles, b.primaryMuscles);
  const movementMatches =
    a.movementPattern != null &&
    b.movementPattern != null &&
    a.movementPattern.toLowerCase() === b.movementPattern.toLowerCase();

  // Một xung đột biến thể cứng (vd "incline" vs "flat", hay "barbell" vs
  // "dumbbell" chỉ lộ ra qua trường thiết bị) mang tính quyết định bất kể mọi thứ khác —
  // đúng trường hợp task nói không bao giờ được tự gộp, kể cả khi động tác cơ bản khớp mạnh.
  // baseNameOverlap (tính SAU khi bỏ chính các từ biến thể đang so) là tín hiệu liên quan
  // đúng ở đây — jaccard token thô sẽ đếm thiếu "back squat"/"front squat" vì chính các từ
  // phân biệt bị tính ngược lại.
  if (conflicts.length > 0 && (nameIdentical || baseNameOverlap(a.name, b.name) >= 0.5 || equip.overlap >= 0.5)) {
    return {
      decision: "POSSIBLE_VARIANT",
      confidence: 0.6,
      matchedFields: [
        ...(nameIdentical ? ["normalizedName"] : ["nameTokenOverlap"]),
        ...(equip.matches ? ["equipment"] : []),
        ...(muscles.matches ? ["primaryMuscles"] : []),
      ],
      conflictingFields: conflicts,
      proposedAction:
        "DO NOT MERGE — related movement but a distinguishing variant dimension differs (equipment/angle/unilaterality/grip/stance). Keep as distinct exercises; consider an explicit 'variant of' relationship if the canonical schema supports it, never a single merged row.",
      affectedForeignKeys,
    };
  }

  // 3. normalizedName + equipment + movementPattern
  if (nameIdentical && equip.matches && movementMatches) {
    return {
      decision: "EXACT_CROSS_SOURCE",
      confidence: 0.95,
      matchedFields: ["normalizedName", "equipment", "movementPattern"],
      conflictingFields: [],
      proposedAction:
        "Auto-link as the same exercise across sources — add the second source as an ExerciseSource/alias record on the canonical (older/higher-quality) row, never delete either row.",
      affectedForeignKeys,
    };
  }

  // 4. normalizedName + primaryMuscles + equipment
  if (nameIdentical && muscles.matches && equip.matches) {
    return {
      decision: "EXACT_CROSS_SOURCE",
      confidence: 0.9,
      matchedFields: ["normalizedName", "primaryMuscles", "equipment"],
      conflictingFields: [],
      proposedAction:
        "Auto-link as the same exercise across sources — add the second source as an ExerciseSource/alias record on the canonical row, never delete either row.",
      affectedForeignKeys,
    };
  }

  // Tên giống hệt nhưng có xung đột tín hiệu thật (vd tên khớp nhưng movement
  // pattern / cơ bất đồng) — mơ hồ, cần con người xem.
  if (nameIdentical && !equip.matches) {
    return {
      decision: "MANUAL_REVIEW",
      confidence: 0.5,
      matchedFields: ["normalizedName"],
      conflictingFields: ["equipment"],
      proposedAction:
        "Same name but equipment signals disagree (e.g. a name-only catalog inconsistency, or two genuinely different exercises that happen to share a name) — needs human review, not an automatic decision either way.",
      affectedForeignKeys,
    };
  }

  const nameOverlap = jaccard(tokenSet(a.name), tokenSet(b.name));
  if (nameOverlap >= 0.6 && (equip.matches || muscles.matches) && conflicts.length === 0) {
    return {
      decision: "LIKELY_DUPLICATE",
      confidence: Math.round(((nameOverlap + (equip.matches ? 1 : 0) + (muscles.matches ? 1 : 0)) / 3) * 100) / 100,
      matchedFields: [
        "nameTokenOverlap",
        ...(equip.matches ? ["equipment"] : []),
        ...(muscles.matches ? ["primaryMuscles"] : []),
      ],
      conflictingFields: [],
      proposedAction:
        "Send to review queue — strong but not deterministic overlap. A human must confirm before any link/merge; never auto-merged.",
      affectedForeignKeys,
    };
  }

  if (nameOverlap >= 0.3 && conflicts.length === 0) {
    return {
      decision: "MANUAL_REVIEW",
      confidence: Math.round(nameOverlap * 100) / 100,
      matchedFields: nameOverlap > 0 ? ["partialNameOverlap"] : [],
      conflictingFields: [],
      proposedAction: "Some name overlap but insufficient corroborating signal — needs human judgment.",
      affectedForeignKeys,
    };
  }

  return {
    decision: "DISTINCT",
    confidence: 1 - nameOverlap,
    matchedFields: [],
    conflictingFields: conflicts,
    proposedAction: "No meaningful overlap — treat as unrelated exercises.",
    affectedForeignKeys,
  };
}
