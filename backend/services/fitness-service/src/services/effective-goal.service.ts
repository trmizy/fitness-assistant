/**
 * Effective goal — MỘT câu trả lời duy nhất cho "mục tiêu cơ thể của người dùng này lúc này là gì?" với các engine tính calo
 * và đánh giá cycle (docs/goal-coherence/GOAL_COHERENCE_AUDIT_AND_DESIGN_20261121.md, quyết định của chủ sản phẩm 21/11:
 * "phase hiện tại của roadmap ACTIVE thắng; mục tiêu profile là ý định dài hạn").
 *
 * Suy ra lúc đọc, không bao giờ lưu: không có cột mới và không có nguồn sự thật thứ hai. Một roadmap trải nhiều
 * phase (giảm mỡ -> duy trì -> tăng nạc), điều mà một enum profile không biểu diễn được; các engine trước đây chỉ đọc
 * UserProfile.goal, nên profile MUSCLE_GAIN dưới roadmap FAT_LOSS bị tính calo thặng dư (phát hiện qua một lần chạy thật).
 *
 * Dự phòng luôn là mục tiêu profile, nên người dùng không có roadmap ACTIVE hành xử đúng như trước.
 */
import { prisma } from "../repositories/prisma";
import type { Goal } from "./nutrition-bootstrap.engine";

export type EffectiveGoalSource = "ROADMAP_PHASE" | "PROFILE" | "NONE";

export interface EffectiveGoal {
  goal: Goal | null;
  source: EffectiveGoalSource;
  /** phase active đã quyết định (chỉ với ROADMAP_PHASE) */
  phaseType: string | null;
  roadmapId: string | null;
}

/**
 * RoadmapPhaseType -> Goal của engine. Nghịch đảo của mapGoalTypeToFallbackPhaseType trong fitness-roadmap.service.
 * Các phase trung tính về năng lượng ánh xạ về MAINTENANCE (không thâm hụt, không thặng dư). RECOMPOSITION là MAINTENANCE
 * như mặc định thận trọng (quyết định còn mở với chủ sản phẩm): nó không bao giờ được lặng lẽ thành thâm hụt hay thặng dư.
 * Giá trị không biết ánh xạ về MAINTENANCE, không bao giờ về thâm hụt/thặng dư.
 */
export function goalForPhaseType(phaseType: string | null | undefined): Goal {
  switch (phaseType) {
    case "FAT_LOSS":
    case "MINI_CUT":
      return "WEIGHT_LOSS";
    case "LEAN_GAIN":
      return "MUSCLE_GAIN";
    case "PERFORMANCE":
      return "ATHLETIC_PERFORMANCE";
    case "MAINTENANCE":
    case "DIET_BREAK":
    case "RECOVERY":
    case "RECOMPOSITION":
    default:
      return "MAINTENANCE";
  }
}

type Db = Pick<typeof prisma, "roadmapPhase">;

/** Mục tiêu hiệu lực của người dùng: phase ACTIVE của roadmap ACTIVE của họ, không thì mục tiêu profile. */
export async function resolveEffectiveGoal(userId: string, profileGoal: string | null | undefined, db: Db = prisma): Promise<EffectiveGoal> {
  const phase = await db.roadmapPhase.findFirst({
    where: { status: "ACTIVE", roadmap: { userId, status: "ACTIVE", archivedAt: null } },
    select: { phaseType: true, roadmapId: true },
  });
  if (phase) return { goal: goalForPhaseType(phase.phaseType), source: "ROADMAP_PHASE", phaseType: phase.phaseType, roadmapId: phase.roadmapId };
  if (profileGoal) return { goal: profileGoal as Goal, source: "PROFILE", phaseType: null, roadmapId: null };
  return { goal: null, source: "NONE", phaseType: null, roadmapId: null };
}

/**
 * Mục tiêu mà một cycle nên được đánh giá theo. Cycle gắn roadmap theo phase của chính nó (điều này cũng sửa các cycle
 * đã snapshot từ profile trước khi có cơ chế này); cycle cũ/thủ công giữ snapshot riêng của nó.
 */
export async function resolveCycleGoal(cycle: { goal: string | null; roadmapPhaseId?: string | null }, db: Db = prisma): Promise<string | null> {
  if (cycle.roadmapPhaseId) {
    const phase = await db.roadmapPhase.findUnique({ where: { id: cycle.roadmapPhaseId }, select: { phaseType: true } });
    if (phase) return goalForPhaseType(phase.phaseType);
  }
  return cycle.goal;
}
