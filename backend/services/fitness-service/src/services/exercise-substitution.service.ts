/**
 * Thay thế bài tập có tính đến thiết bị — gym-onboarding project §17, tinh chỉnh ở bước
 * tiếp theo để movementPattern là tín hiệu chi phối giờ đã được điền (xem prisma/seed_movement_patterns.ts).
 *
 * Cố ý KHÔNG chỉ khớp theo tên cơ: ứng viên được chấm điểm theo bằng nhau về
 * movement-pattern (trọng số cao nhất — một bài đẩy nên ưu tiên bài đẩy khác trước một bài
 * ép ngực/fly, một bài kéo dọc nên ưu tiên bài kéo dọc khác trước một bài chèo ngang), mức
 * trùng nhóm cơ, cơ chế (compound/isolation), loại hoạt động, và vùng cơ thể (chỉ là tín hiệu
 * mềm — xem bên dưới), và bị lọc cứng theo thiết bị thật có sẵn (equipment-availability.util.ts)
 * và theo danh sách loại trừ do caller truyền vào — service này không bao giờ ghi đè một loại
 * trừ về chấn thương/an toàn, nó chỉ chọn trong những gì caller đã xác nhận là an toàn.
 *
 * bodyPart cố ý KHÔNG là bộ lọc cứng (phiên bản trước từng từ chối mọi ứng viên có bodyPart
 * khác bodyPart của đích) — enum BodyPart 4 giá trị quá thô và một số bài hợp lệ được gắn
 * FULL_BODY dù tập cùng cơ/pattern với một đích UPPER_BODY (vd "Seated Cable Rows"). Bằng nhau
 * movementPattern + trùng cơ là cổng chính xác hơn hẳn; bodyPart giờ chỉ là một tín hiệu chấm
 * điểm trong số nhiều tín hiệu.
 */
import { prisma } from "../repositories/prisma";
import {
  isExerciseAvailable,
  type ExerciseEquipmentLink,
} from "../utils/equipment-availability.util";

export type SubstitutionCandidate = {
  id: string;
  exerciseName: string;
  bodyPart: string;
  typeOfActivity: string;
  type: string;
  mechanics: string | null;
  movementPattern: string | null;
  muscleGroupsActivated: string[];
};

export type ScoredSubstitute = SubstitutionCandidate & {
  score: number;
  reason: string; // short human-readable explanation, e.g. "Same movement · Same primary muscle"
};

const SELECT_FIELDS = {
  id: true,
  exerciseName: true,
  bodyPart: true,
  typeOfActivity: true,
  type: true,
  mechanics: true,
  movementPattern: true,
  muscleGroupsActivated: true,
} as const;

function jaccard(a: string[], b: string[]): number {
  const setA = new Set(a.map((s) => s.toLowerCase()));
  const setB = new Set(b.map((s) => s.toLowerCase()));
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersection = 0;
  for (const item of setA) if (setB.has(item)) intersection++;
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/** True chỉ khi CẢ HAI phía có giá trị mechanics đã biết và bằng nhau. "Cả hai
 * null" hay "một bên null" đều không bao giờ được đọc là tương đồng cơ sinh học —
 * một giá trị không biết không phải bằng chứng của sự khớp, nên điểm cộng bên dưới
 * bị giữ lại thay vì mặc định dùng phép so `===` dễ dãi (sẽ coi `null === null` là true).
 * Hardening pass §12/§13 — được khóa bởi các case "null mechanics" của exercise-substitution.test.ts. */
export function mechanicsKnownAndEqual(a: string | null, b: string | null): boolean {
  if (a === null || b === null) return false;
  return a === b;
}

function scoreCandidate(
  target: SubstitutionCandidate,
  candidate: SubstitutionCandidate,
): { score: number; sameMovementPattern: boolean; sameMuscle: boolean } {
  const muscleOverlap = jaccard(target.muscleGroupsActivated, candidate.muscleGroupsActivated);
  const sameMovementPattern =
    !!target.movementPattern && target.movementPattern === candidate.movementPattern;
  const sameMuscle = muscleOverlap > 0;

  // Loại hẳn — không có quan hệ có ý nghĩa nào. Giữ cho pool không bao giờ đưa ra
  // vd một bài nhón gót như "bài thay thế" cho bench press chỉ vì cả hai tình cờ là STRENGTH/PUSH.
  if (!sameMovementPattern && !sameMuscle && candidate.bodyPart !== target.bodyPart) {
    return { score: 0, sameMovementPattern, sameMuscle };
  }

  let score = 0;
  if (sameMovementPattern) score += 5; // dominant signal — see file header
  score += muscleOverlap * 3;
  if (mechanicsKnownAndEqual(target.mechanics, candidate.mechanics)) score += 1.5;
  if (candidate.bodyPart === target.bodyPart) score += 0.5;
  if (candidate.typeOfActivity === target.typeOfActivity) score += 0.5;
  if (candidate.type === target.type) score += 0.25;
  return { score, sameMovementPattern, sameMuscle };
}

function explainMatch(sameMovementPattern: boolean, sameMuscle: boolean, sameMechanics: boolean): string {
  const parts: string[] = [];
  if (sameMovementPattern) parts.push("Cùng kiểu chuyển động");
  if (sameMuscle) parts.push("Cùng nhóm cơ chính");
  if (sameMechanics) parts.push("Cùng mức độ phối hợp cơ");
  return parts.length > 0 ? parts.join(" · ") : "Gần giống nhất trong nhóm cơ bạn có thể tập";
}

async function candidatePool(target: SubstitutionCandidate, excludeIds: Set<string>) {
  const or: any[] = [{ bodyPart: target.bodyPart }];
  if (target.movementPattern) or.push({ movementPattern: target.movementPattern });
  // Phase 3 R2 (phát hiện H1 qua live-HTTP) — thiếu cái này, một bài STAGING có thể
  // được xếp hạng và trả về như một "bài thay thế", rồi bản nháp AI mang nó đi tận bước xác nhận,
  // nơi ánh xạ exercise-master của /workouts/from-ai-plan từ chối đúng ("not_found" — nó chỉ ánh
  // xạ các dòng PUBLISHED) và toàn bộ việc xác nhận thất bại vĩnh viễn cho bản nháp đó với một
  // lỗi khó hiểu. Cùng bất biến như mọi nơi khác một bài do AI sinh/thay thế được đưa cho người
  // dùng (gymini-ai-workout-grounding: không bao giờ đưa bài không PUBLISHED vào plan thật).
  const where: any = { id: { notIn: Array.from(excludeIds) }, OR: or, status: "PUBLISHED" };
  return prisma.exercise.findMany({
    where,
    select: SELECT_FIELDS,
    // Thứ tự đầu vào tất định quan trọng: nhiều ứng viên hợp lệ hòa điểm (vd cả chục biến
    // thể push-up/press có cùng {chest,shoulders,triceps} + HORIZONTAL_PUSH + compound), và
    // Array.prototype.sort là ổn định — nên một thứ tự gốc theo bảng chữ cái làm các hòa điểm
    // được giải quyết theo bảng chữ cái/tái lập được thay vì phụ thuộc thứ tự tùy ý mà Postgres trả.
    orderBy: { exerciseName: "asc" },
    take: 500, // bounded — same movementPattern/bodyPart rarely exceeds this
  });
}

async function linksByExerciseId(exerciseIds: string[]): Promise<Map<string, ExerciseEquipmentLink[]>> {
  const links = await prisma.exerciseEquipment.findMany({
    where: { exerciseId: { in: exerciseIds } },
    select: { exerciseId: true, equipmentId: true, requirementType: true },
  });
  const map = new Map<string, ExerciseEquipmentLink[]>();
  for (const link of links) {
    const arr = map.get(link.exerciseId) ?? [];
    arr.push({ equipmentId: link.equipmentId, requirementType: link.requirementType });
    map.set(link.exerciseId, arr);
  }
  return map;
}

export const exerciseSubstitutionService = {
  /**
     * Trả bài thay thế tốt nhất có sẵn cho `exerciseId` theo thiết bị người dùng sở
     * hữu, hoặc null nếu không tìm được bài phù hợp.
     */
  async findSubstitute(
    exerciseId: string,
    ownedEquipmentIds: Set<string>,
    options?: { excludeExerciseIds?: string[] },
  ): Promise<SubstitutionCandidate | null> {
    const ranked = await this.rankSubstitutes(exerciseId, ownedEquipmentIds, { ...options, limit: 1 });
    return ranked[0] ?? null;
  },

  /**
     * Trả tối đa `limit` bài thay thế đã xếp hạng, có sẵn, tương thích thiết bị, kèm lý do
     * khớp đọc được — dùng cho UI "Đổi bài" để cho người dùng thấy nhiều hơn một lựa chọn.
     */
  async rankSubstitutes(
    exerciseId: string,
    ownedEquipmentIds: Set<string>,
    options?: { excludeExerciseIds?: string[]; limit?: number },
  ): Promise<ScoredSubstitute[]> {
    const target = await prisma.exercise.findUnique({ where: { id: exerciseId }, select: SELECT_FIELDS });
    if (!target) return [];

    const exclude = new Set([exerciseId, ...(options?.excludeExerciseIds ?? [])]);
    const pool = await candidatePool(target, exclude);
    if (pool.length === 0) return [];

    const links = await linksByExerciseId(pool.map((p) => p.id));

    const scored: ScoredSubstitute[] = [];
    for (const candidate of pool) {
      if (!isExerciseAvailable(links.get(candidate.id) ?? [], ownedEquipmentIds)) continue;
      const { score, sameMovementPattern, sameMuscle } = scoreCandidate(target, candidate);
      if (score <= 0) continue;
      const sameMechanics = mechanicsKnownAndEqual(target.mechanics, candidate.mechanics);
      scored.push({ ...candidate, score, reason: explainMatch(sameMovementPattern, sameMuscle, sameMechanics) });
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, options?.limit ?? 5);
  },
};
