// Service của FitnessRoadmap (hành trình dài hạn) và RoadmapPhase (phase chiến lược): tạo/kích hoạt/chuyển phase/rebuild/hủy.
// Roadmap không tự tập luyện: mỗi phase sinh TrainingCycle (khối thực thi); program gắn vào cycle qua WorkoutSchedule.trainingCycleId.
// Quyết định chuyển phase dựa trên CycleAssessment (KEEP/PROGRESS/ADJUST/DELOAD/REBUILD); forecast chỉ là kịch bản không ràng buộc.
import { logger } from "@gym-coach/shared";
import { Prisma } from "../generated/prisma";
import { prisma } from "../repositories/prisma";
import { trainingCycleService } from "./training-cycle.service";
import { generateRoadmapDraftSafe } from "../clients/ai.client";
import { fetchLatestInBodyOnOrBefore, fetchUserProfile } from "../clients/user.client";
import { RoadmapPhaseTypeSchema } from "../models/fitness-roadmap.models";
import { APP_SCHEDULE_TIME_ZONE, calendarDateLabel } from "../utils/schedule-lock.util";
import { nutritionBootstrapScreening } from "./nutrition-bootstrap-screening";
import {
  computeEnergyBreakdown,
  computeFfmi,
  assessTargetRealism,
  buildDiagnosisReasoning,
} from "./fitness-diagnosis.engine";
import { deriveStrategyGroups, forecastPhaseSequence } from "./fitness-roadmap-forecast.engine";
import { goalForPhaseType } from "./effective-goal.service";
import { reconcilePhase, buildForecastChangeExplanation, type ForecastChangeReasonCode } from "./fitness-roadmap-reconciliation.engine";
import type { Gender, ActivityLevel, Goal } from "./nutrition-bootstrap.engine";
import type {
  AcceptAiRoadmapDraftInput,
  ActivatePhaseInput,
  ApplyRoadmapRebuildInput,
  CreateFitnessRoadmapInput,
  CreateRoadmapPhaseInput,
  FitnessDiagnosisInput,
  GenerateAiRoadmapDraftInput,
  RoadmapPhaseForecastInput,
  RoadmapPhaseObjective,
  RoadmapPhaseTransitionRules,
} from "../models/fitness-roadmap.models";

type Db = typeof prisma | Prisma.TransactionClient;

const ROADMAP_ENGINE_VERSION = "fitness-roadmap-v1";

// Parse chuỗi ngày thành Date, báo lỗi theo tên field nếu không hợp lệ.
function parseDate(value: string, field: string): Date {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? new Date(`${value}T00:00:00.000Z`)
    : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw { status: 400, message: `${field} must be a valid date` };
  }
  return date;
}

function assertDateRange(start: Date, end?: Date | null) {
  if (end && end.getTime() <= start.getTime()) {
    throw { status: 400, message: "plannedEndAt must be after plannedStartAt" };
  }
}

function isUniqueConstraintError(err: unknown) {
  return typeof err === "object" && err != null && (err as { code?: string }).code === "P2002";
}

interface EffectiveDiagnosisContext {
  weightKg: number | null;
  heightCm: number | null;
  age: number | null;
  gender: Gender | null;
  activityLevel: ActivityLevel | null;
  experienceLevel: "BEGINNER" | "INTERMEDIATE" | "ADVANCED" | null;
  measuredBmr: number | null;
  bodyFatPct: number | null;
  bodyFatMethod: string | null;
  /** thời điểm đo của bản ghi InBody cung cấp bodyFatPct/measuredBmr (null nếu không có) */
  inbodyMeasuredAt: string | null;
  /** CHỈ là kết quả rà soát sàng lọc sức khỏe (cờ / gợi ý theo dõi) — khác safety.professionalReviewRequired ở chỗ không tính quy tắc tuổi vị thành niên,
     * vì quy tắc đó phụ thuộc tuổi do caller truyền vào (wizard có thể gửi tuổi chưa lưu) */
  healthReviewRequired: boolean;
  profileGoal: Goal | null;
  safety: ReturnType<typeof nutritionBootstrapScreening>;
}

// Dùng chung cho getDiagnosis và getPhaseForecast (phase Roadmap Projection
// Hardening) — lấy profile/InBody thật đã lưu của người gọi, giá trị do wizard
// truyền vào thì ưu tiên theo từng field. Logic không bị nhân đôi giữa hai nơi
// gọi, nên không bao giờ lệch nhau về việc giá trị nào thắng (design doc §13).
export async function resolveEffectiveDiagnosisContext(
  userId: string,
  input: {
    weightKg?: number;
    heightCm?: number;
    age?: number;
    gender?: string;
    activityLevel?: string;
    bodyFatPct?: number;
    bodyFatMethod?: string;
  },
): Promise<EffectiveDiagnosisContext> {
  const now = new Date();
  const [profile, inbody] = await Promise.all([
    fetchUserProfile(userId).catch(() => null),
    fetchLatestInBodyOnOrBefore(userId, now).catch(() => null),
  ]);

  const weightKg = input.weightKg ?? inbody?.weight ?? profile?.currentWeight ?? null;
  const heightCm = input.heightCm ?? profile?.heightCm ?? null;
  const age = input.age ?? profile?.age ?? null;
  const gender = (input.gender ?? profile?.gender ?? null) as Gender | null;
  const activityLevel = (input.activityLevel ?? profile?.activityLevel ?? null) as ActivityLevel | null;
  const experienceLevel = profile?.experienceLevel ?? null;
  const measuredBmr = inbody?.bmr ?? null;

  // Body-fat %: số đo InBody thật luôn ưu tiên hơn ước lượng thủ công/bằng mắt
  // của wizard — cùng thứ tự "đo thật thắng ước lượng" mà ngữ cảnh bodyComposition
  // của generateAiRoadmapDraft đã áp dụng.
  let bodyFatPct: number | null = null;
  let bodyFatMethod: string | null = null;
  if (inbody?.bodyFatPct != null) {
    bodyFatPct = inbody.bodyFatPct;
    bodyFatMethod = "inbody";
  } else if (input.bodyFatPct != null) {
    bodyFatPct = input.bodyFatPct;
    bodyFatMethod = input.bodyFatMethod ?? "manual";
  }

  return {
    weightKg,
    heightCm,
    age,
    gender,
    activityLevel,
    experienceLevel,
    measuredBmr,
    bodyFatPct,
    bodyFatMethod,
    inbodyMeasuredAt: inbody?.date ?? null,
    healthReviewRequired: profile?.safetyScreeningStatus === "FOLLOW_UP_SUGGESTED" || (profile?.safetyScreeningFlags?.length ?? 0) > 0,
    profileGoal: (profile?.goal as Goal | undefined) ?? null,
    safety: nutritionBootstrapScreening(profile),
  };
}

// Khóa advisory theo user trong transaction: mọi thay đổi vòng đời roadmap của cùng một người dùng được xếp tuần tự.
async function lockRoadmapUser(tx: Prisma.TransactionClient, userId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"fitness-roadmap:" + userId}, 0))`;
}

// Chặn hai phase của cùng roadmap có khoảng ngày chồng nhau (excludePhaseId để bỏ qua chính phase đang sửa).
async function assertPhaseDatesDoNotOverlap(
  db: Db,
  roadmapId: string,
  start: Date,
  end: Date,
  excludePhaseId?: string,
) {
  const overlap = await db.roadmapPhase.findFirst({
    where: {
      roadmapId,
      ...(excludePhaseId ? { id: { not: excludePhaseId } } : {}),
      plannedStartAt: { lt: end },
      plannedEndAt: { gt: start },
    },
    select: { id: true },
  });
  if (overlap) {
    throw { status: 409, message: "Roadmap phase dates must not overlap" };
  }
}

// Số thứ tự của cycle tiếp theo trong phase (cycle lớn nhất hiện có + 1, bắt đầu từ 1).
async function getNextSequenceInPhase(db: Db, phaseId: string) {
  const latest = await db.trainingCycle.findFirst({
    where: { roadmapPhaseId: phaseId },
    orderBy: { sequenceInPhase: "desc" },
    select: { sequenceInPhase: true },
  });
  return (latest?.sequenceInPhase ?? 0) + 1;
}

// Kích hoạt một phase: kiểm tra phase thuộc roadmap, rồi tạo/gắn TrainingCycle đầu tiên của phase đó (cùng transaction với caller).
async function activatePhaseInTransaction(
  tx: Prisma.TransactionClient,
  userId: string,
  roadmapId: string,
  phaseId: string,
  input: ActivatePhaseInput = {},
) {
  const roadmap = await tx.fitnessRoadmap.findFirst({
    where: { id: roadmapId, userId, archivedAt: null },
  });
  if (!roadmap) throw { status: 404, message: "Fitness roadmap not found" };

  // Phải kiểm tra phase có thật sự thuộc roadmap trước mọi kiểm tra trạng thái
  // nghiệp vụ, để cặp roadmapId/phaseId không khớp luôn ra 404 bất kể trạng thái
  // của roadmap đích.
  const phase = await tx.roadmapPhase.findFirst({ where: { id: phaseId, roadmapId } });
  if (!phase) throw { status: 404, message: "Roadmap phase not found" };

  if (roadmap.status !== "ACTIVE") {
    throw { status: 409, message: "Roadmap must be ACTIVE before a phase can be activated" };
  }
  if (["COMPLETED", "CANCELLED", "SKIPPED"].includes(phase.status)) {
    throw { status: 409, message: "Cannot activate a closed roadmap phase" };
  }

  const activeOther = await tx.roadmapPhase.findFirst({
    where: { roadmapId, status: "ACTIVE", id: { not: phaseId } },
    select: { id: true },
  });
  if (activeOther) throw { status: 409, message: "Another phase is already ACTIVE" };

  const now = new Date();
  const activatedPhase =
    phase.status === "ACTIVE"
      ? phase
      : await tx.roadmapPhase.update({
          where: { id: phaseId },
          data: { status: "ACTIVE", actualStartAt: phase.actualStartAt ?? now },
        });

  const activeCycle = await tx.trainingCycle.findFirst({
    where: { userId, status: "ACTIVE", archivedAt: null },
    orderBy: { startDate: "desc" },
  });

  if (activeCycle) {
    if (activeCycle.roadmapPhaseId && activeCycle.roadmapPhaseId !== phaseId) {
      throw { status: 409, message: "Active cycle already belongs to another roadmap phase" };
    }
    if (!activeCycle.roadmapPhaseId) {
      throw {
        status: 409,
        message: "An active legacy cycle already exists; close it before activating a roadmap phase",
      };
    }
    if (activeCycle.roadmapPhaseId === phaseId && activeCycle.sequenceInPhase) {
      return { phase: activatedPhase, cycle: activeCycle, reusedExistingCycle: true };
    }
  }

  const phaseDurationDays = Math.max(
    1,
    Math.ceil((phase.plannedEndAt.getTime() - phase.plannedStartAt.getTime()) / 86_400_000),
  );
  const durationDays = input.durationDays ?? Math.min(30, phaseDurationDays);
  const sequenceInPhase = await getNextSequenceInPhase(tx, phaseId);
  const cycle = await trainingCycleService.startCycle(
    userId,
    null,
    // Ngày bắt đầu dự kiến của phase là một instant thật; ngày lịch mà người dùng thấy là ngày
    // theo múi giờ của app, không phải ngày UTC — từng có lần kích hoạt lúc 02:02 ngày 07/10 làm cycle
    // bắt đầu ngày 06/10 trong khi roadmap lại ghi "Bắt đầu 07/10".
    input.startDate ?? calendarDateLabel(phase.plannedStartAt, APP_SCHEDULE_TIME_ZONE),
    durationDays,
    {
      name: input.name ?? phase.name,
      status: "ACTIVE",
      targetMetrics: input.targetMetrics,
      configuration: input.configuration ?? {
        roadmapPhaseType: phase.phaseType,
        roadmapPhaseId: phase.id,
      },
    },
    undefined,
    tx,
  );
  const linked = await tx.trainingCycle.update({
    where: { id: cycle.id },
    // Cycle được chụp snapshot từ mục tiêu của profile bởi startCycle; cycle gắn roadmap thì theo mục tiêu của phase.
    data: { roadmapPhaseId: phaseId, sequenceInPhase, goal: goalForPhaseType(phase.phaseType) },
  });

  await tx.recommendationAudit.create({
    data: {
      userId,
      cycleId: linked.id,
      engineVersion: ROADMAP_ENGINE_VERSION,
      decision: "ACTIVATE_PHASE",
      reasonCodes: ["ROADMAP_PHASE_ACTIVATED"],
      metricsSnapshot: {
        roadmapId,
        phaseId,
        phaseType: phase.phaseType,
        sequenceInPhase,
      },
    },
  });

  return { phase: activatedPhase, cycle: linked, reusedExistingCycle: false };
}

// Assessment có cần người dùng/PT review trước khi roadmap được đi tiếp không (thiếu, INSUFFICIENT_DATA, đang PENDING/REJECTED, hoặc dinh dưỡng chưa xác nhận).
function assessmentRequiresReview(assessment: any) {
  if (!assessment) return true;
  if (assessment.decision === "INSUFFICIENT_DATA") return true;
  if (assessment.userDecision === "PENDING") return true;
  if (assessment.userDecision === "REJECTED") return true;
  if (assessment.nutritionRequiresConfirmation && assessment.nutritionUserDecision === "PENDING") return true;
  return false;
}

// Phase đã đạt mục tiêu chưa: objective.completed, hoặc đủ maxCycles, hoặc (nếu transitionRules cho phép) đã tới ngày kết thúc dự kiến.
function objectiveReached(phase: any, cycleCount: number, now: Date) {
  const objective = (phase.objective ?? {}) as RoadmapPhaseObjective;
  const transitionRules = (phase.transitionRules ?? {}) as RoadmapPhaseTransitionRules;
  if (objective.completed === true) return true;
  if (typeof objective.maxCycles === "number" && cycleCount >= objective.maxCycles) return true;
  return transitionRules.completeOnPlannedEndDate === true && phase.plannedEndAt.getTime() <= now.getTime();
}

// Ánh xạ dự phòng tất định theo mục tiêu (phản chiếu mapGoalTypeToFallbackPhaseType
// của ai-service — hai bên cố ý giữ đồng bộ độc lập, cùng lý do tách rời khiến
// RoadmapPhaseTypeSchema được khai báo lại ở mỗi bên). Người dùng có mục tiêu
// MUSCLE_GAIN/MAINTENANCE/ATHLETIC_PERFORMANCE không bao giờ được tự nhiên nhận
// phase dự phòng FAT_LOSS. Giá trị mục tiêu không nhận ra thì ra MAINTENANCE
// (an toàn/trung tính), không bao giờ là FAT_LOSS.
function mapGoalTypeToFallbackPhaseType(goalType: string): string {
  switch (goalType) {
    case "WEIGHT_LOSS":
      return "FAT_LOSS";
    case "MUSCLE_GAIN":
      return "LEAN_GAIN";
    case "MAINTENANCE":
      return "MAINTENANCE";
    case "ATHLETIC_PERFORMANCE":
      return "PERFORMANCE";
    case "RECOMPOSITION":
      return "RECOMPOSITION";
    default:
      return "MAINTENANCE";
  }
}

type PhaseProposal = {
  name: string;
  phaseType: string;
  plannedStartAt: Date;
  plannedEndAt: Date;
  objective?: unknown;
  constraints?: unknown;
  transitionRules?: unknown;
};

const REBUILD_RECOVERY_DURATION_DAYS = 14;

// Đề xuất rebuild mặc định tất định (không AI, không cần PT): chèn một phase
// RECOVERY bắt đầu ngay bây giờ, rồi nối lại mọi phase PLANNED còn lại phía
// sau nó, giữ nguyên, giữ độ dài ban đầu của mỗi phase nhưng dời sang mốc
// thời gian mới. Xem docs/FITNESS_ROADMAP_REBUILD_DESIGN.md §3.
function buildDefaultRebuildProposal(remainingPlannedPhases: any[], now: Date): PhaseProposal[] {
  const proposals: PhaseProposal[] = [];
  let cursor = now;

  const recoveryEnd = new Date(cursor.getTime() + REBUILD_RECOVERY_DURATION_DAYS * 86_400_000);
  proposals.push({
    name: "Recovery",
    phaseType: "RECOVERY",
    plannedStartAt: cursor,
    plannedEndAt: recoveryEnd,
    objective: { maxCycles: 1 },
  });
  cursor = recoveryEnd;

  for (const phase of remainingPlannedPhases) {
    const durationMs = Math.max(
      phase.plannedEndAt.getTime() - phase.plannedStartAt.getTime(),
      86_400_000,
    );
    const start = cursor;
    const end = new Date(start.getTime() + durationMs);
    proposals.push({
      name: phase.name,
      phaseType: phase.phaseType,
      plannedStartAt: start,
      plannedEndAt: end,
      objective: phase.objective ?? undefined,
      constraints: phase.constraints ?? undefined,
      transitionRules: phase.transitionRules ?? undefined,
    });
    cursor = end;
  }
  return proposals;
}

// Ngữ cảnh đọc dùng chung cho prepareRoadmapRebuild (xem trước) và
// applyRoadmapRebuild (áp dụng). Ném cùng các lỗi 409 mà đường REBUILD của
// advanceRoadmap ngụ ý phải đúng trước khi cân nhắc rebuild (review đang chờ
// hoặc đã bị từ chối thì chặn).
async function findRebuildContext(db: Db, userId: string, roadmapId: string) {
  const roadmap = await db.fitnessRoadmap.findFirst({ where: { id: roadmapId, userId, archivedAt: null } });
  if (!roadmap) throw { status: 404, message: "Fitness roadmap not found" };
  if (roadmap.status !== "ACTIVE") throw { status: 409, message: "Roadmap must be ACTIVE to rebuild" };

  const phase = await db.roadmapPhase.findFirst({ where: { roadmapId, status: "ACTIVE" }, orderBy: { phaseIndex: "asc" } });
  if (!phase) throw { status: 409, message: "Roadmap has no active phase to rebuild" };

  const cycles = await db.trainingCycle.findMany({
    where: { roadmapPhaseId: phase.id },
    orderBy: { sequenceInPhase: "asc" },
  });
  if (cycles.some((c) => c.status === "ACTIVE")) {
    throw {
      status: 409,
      message: "Current phase still has an ACTIVE training cycle; complete/evaluate it before rebuilding",
    };
  }
  const cycle = [...cycles].reverse().find((c) => ["COMPLETED", "ANALYZED"].includes(c.status));
  if (!cycle) throw { status: 409, message: "No completed cycle is ready for rebuild" };

  const assessment = await db.cycleAssessment.findFirst({
    where: { cycleId: cycle.id, status: "COMPLETED" },
    orderBy: { assessmentVersion: "desc" },
  });
  if (!assessment) throw { status: 409, message: "No completed assessment is ready for rebuild" };
  if (assessmentRequiresReview(assessment)) {
    throw { status: 409, message: "Assessment still requires review before rebuild can be applied" };
  }
  if (assessment.decision !== "REBUILD") {
    throw { status: 409, message: "Latest assessment decision is not REBUILD" };
  }

  const remainingPlannedPhases = await db.roadmapPhase.findMany({
    where: { roadmapId, status: "PLANNED", phaseIndex: { gt: phase.phaseIndex } },
    orderBy: { phaseIndex: "asc" },
  });

  return { roadmap, phase, cycle, assessment, remainingPlannedPhases };
}

export const fitnessRoadmapService = {
  // createdByRole mặc định "CLIENT" (giá trị duy nhất mà route công khai
  // POST /fitness-roadmaps truyền) và không bao giờ lấy từ body/schema của
  // HTTP request — chỉ code tin cậy phía server (hiện là acceptAiRoadmapDraft)
  // mới được truyền "AI"/"PT"/"SYSTEM" trực tiếp vào đây.
  async createDraftRoadmap(
    userId: string,
    input: CreateFitnessRoadmapInput,
    createdByRole: "CLIENT" | "PT" | "AI" | "SYSTEM" = "CLIENT",
  ) {
    const plannedStartAt = parseDate(input.plannedStartAt, "plannedStartAt");
    const plannedEndAt = input.plannedEndAt ? parseDate(input.plannedEndAt, "plannedEndAt") : null;
    assertDateRange(plannedStartAt, plannedEndAt);

    if (input.idempotencyKey) {
      const existing = await prisma.fitnessRoadmap.findUnique({
        where: { userId_idempotencyKey: { userId, idempotencyKey: input.idempotencyKey } },
      });
      if (existing) return this.getRoadmapProjection(existing.id, userId);
    }

    // Chính sách một bản nháp đang chờ: một người dùng tối đa có MỘT roadmap
    // DRAFT chưa archive tại một thời điểm — một quy tắc thống nhất cho mọi
    // đường tạo (client tự tạo POST /fitness-roadmaps, chấp nhận bản nháp AI
    // POST /fitness-roadmaps/ai-draft/accept, và PT tạo
    // POST /coach/clients/:id/roadmap/draft đều gọi cùng method này), không xử
    // lý riêng theo từng caller. Trả bản nháp đang có thay vì tạo trùng — cùng
    // dạng trả về idempotent với nhánh idempotencyKey ở trên, để PT (hay client,
    // hay lần accept AI được thử lại) luôn nhận được thông tin hữu ích thay vì
    // một lỗi trống. Không đụng tới roadmap ACTIVE/COMPLETED/ARCHIVED/CANCELLED
    // — các trạng thái đó không bị quy tắc này ảnh hưởng (khớp kiến trúc hiện
    // có: "một ACTIVE cho mỗi user" được chặn riêng, lúc kích hoạt chứ không
    // phải lúc tạo).
    const existingDraft = await prisma.fitnessRoadmap.findFirst({
      where: { userId, status: "DRAFT", archivedAt: null },
      orderBy: { createdAt: "desc" },
      select: { id: true },
    });
    if (existingDraft) return this.getRoadmapProjection(existingDraft.id, userId);

    const phases = input.phases ?? [];
    const seenIndexes = new Set<number>();
    const parsedPhases = phases.map((phase) => {
      if (seenIndexes.has(phase.phaseIndex)) {
        throw { status: 400, message: "phaseIndex must be unique within a roadmap" };
      }
      seenIndexes.add(phase.phaseIndex);
      const start = parseDate(phase.plannedStartAt, "phase.plannedStartAt");
      const end = parseDate(phase.plannedEndAt, "phase.plannedEndAt");
      assertDateRange(start, end);
      return { phase, start, end };
    });
    for (let i = 0; i < parsedPhases.length; i += 1) {
      for (let j = i + 1; j < parsedPhases.length; j += 1) {
        if (parsedPhases[i].start < parsedPhases[j].end && parsedPhases[i].end > parsedPhases[j].start) {
          throw { status: 409, message: "Roadmap phase dates must not overlap" };
        }
      }
    }

    const roadmap = await prisma.fitnessRoadmap.create({
      data: {
        userId,
        name: input.name,
        goalType: input.goalType,
        plannedStartAt,
        plannedEndAt,
        createdByUserId: userId,
        createdByRole,
        sourceAssessmentId: input.sourceAssessmentId,
        targetMetrics: input.targetMetrics as any,
        configuration: input.configuration as any,
        idempotencyKey: input.idempotencyKey,
        phases: {
          create: parsedPhases.map(({ phase, start, end }) => ({
            phaseIndex: phase.phaseIndex,
            name: phase.name,
            phaseType: phase.phaseType,
            plannedStartAt: start,
            plannedEndAt: end,
            objective: phase.objective as any,
            constraints: phase.constraints as any,
            transitionRules: phase.transitionRules as any,
          })),
        },
      },
    });
    return this.getRoadmapProjection(roadmap.id, userId);
  },

  // Sinh bản nháp roadmap bằng AI (Phase B) cho FitnessRoadmap. Chỉ đọc: không
  // lưu gì. Gom ngữ cảnh thật đã có (profile user-service + InBody thật mới
  // nhất, lịch sử cycle/assessment/dinh dưỡng của chính fitness-service) —
  // không bịa thuộc tính profile. Xem docs/FITNESS_ROADMAP_AI_DRAFT_DESIGN.md.
  async generateAiRoadmapDraft(userId: string, input: GenerateAiRoadmapDraftInput) {
    const now = new Date();
    const [profile, inbody, completedCycleCount, lastAssessment, nutritionGoalVersionCount] = await Promise.all([
      fetchUserProfile(userId).catch(() => null),
      fetchLatestInBodyOnOrBefore(userId, now).catch(() => null),
      prisma.trainingCycle.count({ where: { userId, status: { in: ["COMPLETED", "ANALYZED"] } } }),
      prisma.cycleAssessment.findFirst({ where: { cycle: { userId } }, orderBy: { createdAt: "desc" } }),
      prisma.nutritionGoal.count({ where: { userId } }),
    ]);

    const payload = {
      userId,
      goalType: input.goalType,
      timeframeWeeks: input.timeframeWeeks,
      profile: {
        age: profile?.age ?? null,
        gender: profile?.gender ?? null,
        heightCm: profile?.heightCm ?? null,
        currentWeightKg: profile?.currentWeight ?? null,
        // Giá trị ghi đè từ Guided wizard (design doc §15) luôn ưu tiên hơn
        // targetWeight của profile đã lưu khi có — người dùng đang đặt mục tiêu ngay
        // phiên này là tín hiệu mạnh hơn một giá trị lưu có thể đã cũ.
        targetWeightKg: input.targetWeightKg ?? profile?.targetWeight ?? null,
        targetBodyFatPercent: input.targetBodyFatPercent ?? null,
        experienceLevel: profile?.experienceLevel ?? "UNKNOWN",
        trainingDaysPerWeek: input.trainingDaysPerWeek ?? null,
        injuries: profile?.injuries ?? [],
        // Số đo/lịch sử thật luôn ưu tiên hơn giá trị này — xem thứ tự ưu tiên trong
        // docs/FITNESS_ROADMAP_AI_DRAFT_DESIGN.md §Safety.
        safetyScreeningStatus: profile?.safetyScreeningStatus ?? "UNKNOWN",
      },
      bodyComposition: inbody
        ? { bodyFatPercent: inbody.bodyFatPct ?? null, muscleMassKg: inbody.muscleMass ?? null, measuredAt: inbody.date }
        : null,
      // Chỉ là tín hiệu phong cách trực quan tùy chọn — không bao giờ là nguồn thành
      // phần cơ thể (xem tuyên bố miễn trừ rõ ràng trong fitness-goal-vision.service.ts,
      // được dùng lại nguyên văn trong prompt của ai-service).
      goalVisualAttributes: input.goalVisualAttributes ?? null,
      history: {
        completedCycleCount,
        lastCycleDecision: lastAssessment?.decision ?? null,
        nutritionGoalVersionCount,
      },
      constraints: input.constraints ?? [],
    };

    const aiResult = await generateRoadmapDraftSafe(userId, payload);
    // Phương án dự phòng CỦA fitness-service khi chính lời gọi HTTP lỗi
    // (mạng/timeout/5xx) — phương án dự phòng nội bộ của ai-service (lúc này
    // không tới được) lo lỗi ở mức LLM. Cách nào cũng không trả kết quả rỗng
    // nửa vời, không throw, và không bịa một kế hoạch cụ thể.
    const draft = aiResult ?? {
      summary: "Gymini chưa cá nhân hoá được lộ trình bằng AI lúc này — dưới đây là giai đoạn khởi đầu an toàn, bạn có thể bắt đầu và điều chỉnh sau.",
      reasoningSummary:
        "Không kết nối được AI service — trả về một phase khởi đầu mặc định, an toàn, chưa cá nhân hóa.",
      confidence: 0,
      phases: [
        {
          phaseType: mapGoalTypeToFallbackPhaseType(input.goalType),
          name: "Giai đoạn khởi đầu",
          plannedDurationWeeks: Math.min(input.timeframeWeeks ?? 6, 6),
          reason: "Bản nháp dự phòng khi AI service không khả dụng.",
        },
      ],
      warnings: ["AI service không khả dụng — đây là bản nháp dự phòng, cần chỉnh sửa thủ công."],
      assumptions: [] as string[],
    };

    // Kiểm tra lại độc lập — không chỉ tin lượt Zod của chính ai-service, cùng
    // kỷ luật "không tin lời tự khẳng định của model" mà
    // client-plan-draft.service.ts đã áp cho exerciseId.
    const validPhaseTypes = new Set<string>(RoadmapPhaseTypeSchema.options as readonly string[]);
    const droppedPhaseTypes: string[] = [];
    let sanitizedPhases = draft.phases.filter((phase) => {
      const ok = validPhaseTypes.has(phase.phaseType);
      if (!ok) droppedPhaseTypes.push(phase.phaseType);
      return ok;
    });
    if (droppedPhaseTypes.length > 0) {
      logger.warn(
        { userId, droppedPhaseTypes },
        "[fitness-roadmap] AI draft referenced unknown phaseType(s) — dropped",
      );
    }
    if (sanitizedPhases.length === 0) {
      sanitizedPhases = [
        {
          phaseType: mapGoalTypeToFallbackPhaseType(input.goalType),
          name: "Giai đoạn khởi đầu",
          plannedDurationWeeks: 6,
          reason: "Không còn phase hợp lệ sau kiểm tra an toàn.",
        },
      ];
    }

    // Giới hạn độ dài từng phase và tổng độ dài roadmap — không tin số của model
    // khi chưa kẹp, dù schema của ai-service đã giới hạn từng field.
    const MAX_TOTAL_WEEKS = 104;
    let totalWeeks = 0;
    const clampedPhases: typeof sanitizedPhases = [];
    const warnings = [...draft.warnings];
    for (const phase of sanitizedPhases) {
      const duration = Math.min(Math.max(1, Math.round(phase.plannedDurationWeeks)), 26);
      if (totalWeeks + duration > MAX_TOTAL_WEEKS) {
        warnings.push(
          "Đã cắt bớt một số phase cuối vì tổng thời gian roadmap vượt quá giới hạn cho phép (104 tuần).",
        );
        break;
      }
      totalWeeks += duration;
      clampedPhases.push({ ...phase, plannedDurationWeeks: duration });
    }

    const startAt = input.plannedStartAt ? parseDate(input.plannedStartAt, "plannedStartAt") : now;
    let cursor = startAt;
    const phases = clampedPhases.map((phase, index) => {
      const start = cursor;
      const end = new Date(start.getTime() + phase.plannedDurationWeeks * 7 * 86_400_000);
      cursor = end;
      return {
        phaseIndex: index + 1,
        name: phase.name,
        phaseType: phase.phaseType,
        plannedStartAt: start.toISOString(),
        plannedEndAt: end.toISOString(),
        objective: phase.objectiveMaxCycles ? { maxCycles: phase.objectiveMaxCycles } : undefined,
        // "Vì sao có phase này" chỉ để hiển thị trên thẻ xác nhận (2026-11-09: người dùng không thấy roadmap gồm gì trước khi xác nhận).
        // Không lưu — createRoadmapPhaseSchema không strict nên accept chỉ đơn giản bỏ field này.
        ...(typeof phase.reason === "string" && phase.reason.trim() ? { reason: phase.reason.trim() } : {}),
      };
    });

    return {
      goalType: input.goalType,
      plannedStartAt: startAt.toISOString(),
      summary: draft.summary,
      reasoningSummary: draft.reasoningSummary,
      confidence: draft.confidence,
      warnings,
      assumptions: draft.assumptions,
      phases,
    };
  },

  // Gymini Guided Roadmap Creation — chẩn đoán thể trạng chỉ đọc cho Bước 2 của
  // wizard (phân rã năng lượng) và Bước 4 (Fitness Diagnosis + Roadmap Report).
  // Xem docs/GYMINI_GUIDED_ROADMAP_CREATION_DESIGN.md §15. Không ghi database,
  // không gọi AI — cùng kỷ luật "gom ngữ cảnh thật, không bịa" của
  // generateAiRoadmapDraft nhưng chạy hoàn toàn cục bộ (không gọi ai-service),
  // nên màn chẩn đoán dùng được cả khi ai-service sập. Mọi field wizard truyền
  // vào đều là ghi đè TÙY CHỌN lên profile/InBody đã lưu ở user-service — không bắt buộc.
  async getDiagnosis(userId: string, input: FitnessDiagnosisInput) {
    const {
      weightKg, heightCm, age, gender, activityLevel, experienceLevel,
      measuredBmr, bodyFatPct, bodyFatMethod, profileGoal, safety,
    } = await resolveEffectiveDiagnosisContext(userId, input);

    const goal = (input.goal ?? profileGoal ?? "MAINTENANCE") as Goal;

    // Phân rã năng lượng cần đúng các đầu vào tối thiểu mà
    // computeInitialNutritionPrescription yêu cầu — nếu thiếu (cả wizard lẫn
    // profile đã lưu đều không có) thì để null chứ không đoán, và wizard phải
    // hiển thị "Không đủ dữ liệu" cho màn đó (design doc §15/§DoD).
    const hasEnergyInputs = weightKg != null && heightCm != null && age != null && gender != null && activityLevel != null;
    const energyBreakdown = hasEnergyInputs
      ? computeEnergyBreakdown({
          weightKg: weightKg as number,
          heightCm: heightCm as number,
          age: age as number,
          gender: gender as Gender,
          activityLevel: activityLevel as ActivityLevel,
          experienceLevel,
          measuredBmr,
          trainingDaysPerWeek: input.trainingDaysPerWeek,
          dailyGoalSteps: input.dailyGoalSteps,
        })
      : null;

    const currentFfmi =
      weightKg != null && heightCm != null && bodyFatPct != null
        ? computeFfmi(weightKg, heightCm, bodyFatPct)
        : null;

    const targetBodyFatPercent = input.targetBodyFatPercent ?? null;
    const targetFfmi =
      heightCm != null && targetBodyFatPercent != null
        ? computeFfmi(input.targetWeightKg ?? weightKg ?? 0, heightCm, targetBodyFatPercent)
        : null;

    const targetRealism =
      weightKg != null
        ? assessTargetRealism({
            currentWeightKg: weightKg,
            targetWeightKg: input.targetWeightKg ?? null,
            timeframeWeeks: input.timeframeWeeks ?? null,
            goal,
          })
        : { warnings: [], suggestedMinTimeframeWeeks: null };

    const reasoning = buildDiagnosisReasoning({
      goal,
      currentBodyFatPct: bodyFatPct,
      targetBodyFatPct: targetBodyFatPercent,
      currentFfmi: currentFfmi?.normalizedFfmi ?? null,
      targetRealismWarnings: targetRealism.warnings,
      safetyReviewRequired: safety.professionalReviewRequired,
    });

    return {
      current: {
        weightKg,
        heightCm,
        age,
        gender,
        activityLevel,
        experienceLevel,
        bodyFatPct,
        bodyFatMethod,
        ffmi: currentFfmi,
      },
      target: {
        weightKg: input.targetWeightKg ?? null,
        bodyFatPct: targetBodyFatPercent,
        timeframeWeeks: input.timeframeWeeks ?? null,
        ffmi: targetFfmi,
      },
      energyBreakdown,
      dataCompleteness: {
        weight: weightKg != null,
        height: heightCm != null,
        age: age != null,
        gender: gender != null,
        activityLevel: activityLevel != null,
        bodyFatPct: bodyFatPct != null,
      },
      safety,
      targetRealism,
      reasoning,
    };
  },

  // Gymini Roadmap Projection & Strategy Report Hardening — dự báo từng phase
  // chỉ đọc cho Roadmap Report ở Bước 4. Xem
  // docs/GYMINI_ROADMAP_PROJECTION_HARDENING_DESIGN.md §13. Không ghi database,
  // không gọi AI — bản nháp AI đã quyết định đề xuất phaseType/độ dài nào;
  // endpoint này chỉ biến chuỗi đã quyết định đó thành SỐ tất định
  // (deriveStrategyGroups + forecastPhaseSequence, đều là hàm thuần, dùng lại từ
  // fitness-roadmap-forecast.engine.ts). Nhận phase của bản nháp AI trước khi
  // lưu hoặc RoadmapPhase[] đã lưu (mở lại bản nháp/xem ACTIVE), vì cả hai cùng
  // có dạng phaseType/plannedStartAt/plannedEndAt cần ở đây. Kết quả chỉ là kịch
  // bản không ràng buộc, không thay thế số đo thực tế.
  async getPhaseForecast(userId: string, input: RoadmapPhaseForecastInput) {
    const { weightKg, heightCm, age, gender, activityLevel, experienceLevel, measuredBmr, bodyFatPct } =
      await resolveEffectiveDiagnosisContext(userId, input);

    const strategyGroups = deriveStrategyGroups(input.phases as any);

    // Cùng cổng đầu vào tối thiểu mà energyBreakdown của getDiagnosis dùng — dự
    // báo cần có đủ trạng thái hiện tại làm gốc để nối chuỗi.
    const hasMinimumInputs = weightKg != null && heightCm != null && age != null && gender != null && activityLevel != null;
    const phaseForecasts = hasMinimumInputs
      ? forecastPhaseSequence(
          {
            heightCm: heightCm as number,
            age: age as number,
            gender: gender as Gender,
            activityLevel: activityLevel as ActivityLevel,
            experienceLevel,
            startWeightKg: weightKg as number,
            startBodyFatPct: bodyFatPct,
            measuredBmr,
          },
          input.phases as any,
        )
      : [];

    return {
      strategyGroups: strategyGroups.map((g) => ({
        key: g.key,
        bucket: g.bucket,
        phaseIndexes: g.phases.map((p: any) => p.phaseIndex),
      })),
      phaseForecasts,
      dataCompleteness: {
        baseline: hasMinimumInputs,
        bodyComposition: bodyFatPct != null,
      },
    };
  },

  // Gymini Adaptive Forecast Reconciliation — chỉ đọc. Xem
  // docs/GYMINI_ADAPTIVE_FORECAST_RECONCILIATION_DESIGN.md §15. Trả về
  // Original Forecast bất biến (snapshot roadmap.configuration, giữ nguyên
  // từng chữ), một Current Forecast tính mới (nối từ trạng thái thực tế của
  // HÔM NAY qua các phase còn lại của roadmap (ACTIVE + PLANNED) — không lưu,
  // luôn tính lại, nên phần còn lại của REBUILD hay một bản InBody mới tự được
  // tính vào mà không cần xử lý đặc biệt), và một mục Reconciliation cho mỗi
  // phase COMPLETED có mục forecast gốc tương ứng (đúng thời điểm: trạng thái
  // thực tế dùng luôn là InBody mới nhất tại/trước actualEndAt của CHÍNH phase
  // đó, không phải số đo hiện tại — design doc §16). Không ghi gì.
  async getCurrentForecast(userId: string) {
    const roadmap = await prisma.fitnessRoadmap.findFirst({
      where: { userId, status: "ACTIVE", archivedAt: null },
      orderBy: { actualStartAt: "desc" },
      include: {
        phases: {
          orderBy: { phaseIndex: "asc" },
          include: {
            trainingCycles: {
              orderBy: { sequenceInPhase: "asc" },
              include: { assessments: { orderBy: { assessmentVersion: "desc" }, take: 1 } },
            },
          },
        },
      },
    });
    if (!roadmap) throw { status: 404, message: "No active fitness roadmap" };

    const originalForecast = (roadmap.configuration as any)?.roadmapProjectionSnapshot ?? null;
    const originalPhaseForecasts: any[] = originalForecast?.phaseForecasts ?? [];

    const now = new Date();
    const [profile, inbody] = await Promise.all([
      fetchUserProfile(userId).catch(() => null),
      fetchLatestInBodyOnOrBefore(userId, now).catch(() => null),
    ]);
    const weightKg = inbody?.weight ?? profile?.currentWeight ?? null;
    const heightCm = profile?.heightCm ?? null;
    const age = profile?.age ?? null;
    const gender = (profile?.gender ?? null) as Gender | null;
    const activityLevel = (profile?.activityLevel ?? null) as ActivityLevel | null;
    const experienceLevel = profile?.experienceLevel ?? null;
    const bodyFatPct = inbody?.bodyFatPct ?? null;
    const bodyFatMethod: "inbody" | null = bodyFatPct != null ? "inbody" : null;

    const completedCycleCount = await prisma.trainingCycle.count({
      where: { userId, status: { in: ["COMPLETED", "ANALYZED"] } },
    });
    const latestCompletedAssessment = roadmap.phases
      .flatMap((p) => p.trainingCycles)
      .flatMap((c) => c.assessments)
      .filter((a) => a.status === "COMPLETED")
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];

    const remainingPhases = roadmap.phases.filter((p) => p.status === "ACTIVE" || p.status === "PLANNED");
    const hasMinimumInputs = weightKg != null && heightCm != null && age != null && gender != null && activityLevel != null;

    const currentForecast =
      hasMinimumInputs && remainingPhases.length > 0
        ? (() => {
            const phaseInputs = remainingPhases.map((p) => ({
              phaseIndex: p.phaseIndex,
              phaseType: p.phaseType as any,
              name: p.name,
              plannedStartAt: p.plannedStartAt.toISOString(),
              plannedEndAt: p.plannedEndAt.toISOString(),
            }));
            return {
              strategyGroups: deriveStrategyGroups(phaseInputs).map((g) => ({
                key: g.key,
                bucket: g.bucket,
                phaseIndexes: g.phases.map((p) => p.phaseIndex),
              })),
              phaseForecasts: forecastPhaseSequence(
                {
                  heightCm: heightCm as number,
                  age: age as number,
                  gender: gender as Gender,
                  activityLevel: activityLevel as ActivityLevel,
                  experienceLevel,
                  startWeightKg: weightKg as number,
                  startBodyFatPct: bodyFatPct,
                  measuredBmr: inbody?.bmr ?? null,
                  bodyFatMethod,
                  bodyFatMeasuredAt: inbody?.date ?? null,
                  completedCycleCount,
                  latestCycleDataQualityScore: latestCompletedAssessment?.dataQualityScore ?? null,
                  asOf: now,
                },
                phaseInputs,
              ),
            };
          })()
        : null;

    // Reconciliation — một mục cho mỗi phase COMPLETED có mục forecast gốc tương
    // ứng. Chạy tuần tự (không Promise.all); mỗi lần gọi
    // fetchLatestInBodyOnOrBefore chỉ là một truy vấn một dòng, và số phase của
    // một roadmap luôn nhỏ.
    const completedPhases = roadmap.phases.filter((p) => p.status === "COMPLETED");
    const reconciliations = [];
    for (const phase of completedPhases) {
      const originalPhaseForecast = originalPhaseForecasts.find((f) => f.phaseIndex === phase.phaseIndex);
      if (!originalPhaseForecast) continue;
      const cutoff = phase.actualEndAt ?? phase.plannedEndAt;
      const actualInBody = await fetchLatestInBodyOnOrBefore(userId, cutoff).catch(() => null);
      const lastCycle = [...phase.trainingCycles].reverse()[0];
      const metrics = lastCycle?.assessments[0]?.computedMetrics as any;
      reconciliations.push(
        reconcilePhase(originalPhaseForecast, {
          weightKg: actualInBody?.weight ?? null,
          bodyFatPct: actualInBody?.bodyFatPct ?? null,
          measuredAt: actualInBody?.date ?? null,
          adherenceRate: metrics?.adherenceRate ?? null,
          strengthProgressScore: metrics?.strengthProgressScore ?? null,
        }),
      );
    }

    // Vì sao forecast đổi (design doc §23 của master task) — mã lý do tất định,
    // không bao giờ là lập luận thô của AI. So baseline hiện tại (trạng thái bắt
    // đầu của các phase còn lại) với mục forecast gốc tương ứng, cộng các tín
    // hiệu reconciliation/độ mới của dữ liệu đã tính ở trên.
    const changeReasonCodes: ForecastChangeReasonCode[] = [];
    const firstRemainingForecast = currentForecast?.phaseForecasts[0];
    const matchingOriginal = firstRemainingForecast
      ? originalPhaseForecasts.find((f) => f.phaseIndex === firstRemainingForecast.phaseIndex)
      : null;
    if (firstRemainingForecast && matchingOriginal) {
      if (Math.abs(firstRemainingForecast.projectedStartWeightKg - matchingOriginal.projectedStartWeightKg) >= 0.2) {
        changeReasonCodes.push("FORECAST_UPDATED_FROM_NEW_WEIGHT");
      }
      if (
        firstRemainingForecast.projectedStartBodyFatPct != null &&
        matchingOriginal.projectedStartBodyFatPct != null &&
        Math.abs(firstRemainingForecast.projectedStartBodyFatPct - matchingOriginal.projectedStartBodyFatPct) >= 0.5
      ) {
        changeReasonCodes.push("BODY_FAT_MEASUREMENT_UPDATED");
      }
    }
    if (reconciliations.some((r) => r.adherenceRate != null && r.adherenceRate < 0.7)) {
      changeReasonCodes.push("ADHERENCE_BELOW_EXPECTED");
    }
    if (inbody?.date) {
      const measurementAgeDays = (now.getTime() - new Date(inbody.date).getTime()) / 86_400_000;
      if (measurementAgeDays > 90) changeReasonCodes.push("MEASUREMENT_STALE");
    }
    const uniqueChangeReasonCodes = Array.from(new Set(changeReasonCodes));

    return {
      roadmapId: roadmap.id,
      originalForecast,
      currentForecast,
      reconciliations,
      changeReasonCodes: uniqueChangeReasonCodes,
      changeExplanation: buildForecastChangeExplanation(uniqueChangeReasonCodes),
    };
  },

  // Cách DUY NHẤT để một bản nháp do AI sinh thành dòng FitnessRoadmap thật
  // (trạng thái DRAFT) — do người dùng/PT chấp nhận tường minh, không bao giờ
  // tự động. createdByRole=AI do server gán, không bao giờ do caller truyền.
  async acceptAiRoadmapDraft(userId: string, input: AcceptAiRoadmapDraftInput) {
    const { sourceAssessmentId, ...roadmapInput } = input;
    return this.createDraftRoadmap(userId, { ...roadmapInput, sourceAssessmentId }, "AI");
  },

  // Thêm một phase PLANNED vào roadmap (kiểm tra không chồng ngày với các phase khác).
  async addPlannedPhase(userId: string, roadmapId: string, input: CreateRoadmapPhaseInput) {
    const roadmap = await prisma.fitnessRoadmap.findFirst({
      where: { id: roadmapId, userId, archivedAt: null },
    });
    if (!roadmap) throw { status: 404, message: "Fitness roadmap not found" };
    if (["COMPLETED", "CANCELLED", "ARCHIVED"].includes(roadmap.status)) {
      throw { status: 409, message: "Cannot add a phase to a closed roadmap" };
    }
    const start = parseDate(input.plannedStartAt, "plannedStartAt");
    const end = parseDate(input.plannedEndAt, "plannedEndAt");
    assertDateRange(start, end);
    await assertPhaseDatesDoNotOverlap(prisma, roadmapId, start, end);
    try {
      return await prisma.roadmapPhase.create({
        data: {
          roadmapId,
          phaseIndex: input.phaseIndex,
          name: input.name,
          phaseType: input.phaseType,
          plannedStartAt: start,
          plannedEndAt: end,
          objective: input.objective as any,
          constraints: input.constraints as any,
          transitionRules: input.transitionRules as any,
        },
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw { status: 409, message: "phaseIndex must be unique within a roadmap" };
      }
      throw err;
    }
  },

  // Kích hoạt roadmap thành ACTIVE (mỗi user chỉ một roadmap ACTIVE) rồi kích hoạt phase đang ACTIVE hoặc, nếu chưa có, phase PLANNED đầu tiên
  // (theo phaseIndex); tất cả trong một transaction có khóa theo user.
  async activateRoadmap(userId: string, roadmapId: string, input: ActivatePhaseInput = {}) {
    const result = await prisma.$transaction(async (tx) => {
      await lockRoadmapUser(tx, userId);
      const roadmap = await tx.fitnessRoadmap.findFirst({
        where: { id: roadmapId, userId, archivedAt: null },
      });
      if (!roadmap) throw { status: 404, message: "Fitness roadmap not found" };
      if (roadmap.status === "ARCHIVED") throw { status: 409, message: "Roadmap is archived" };

      const activeRoadmap = await tx.fitnessRoadmap.findFirst({
        where: { userId, status: "ACTIVE", archivedAt: null, id: { not: roadmapId } },
        select: { id: true },
      });
      if (activeRoadmap) throw { status: 409, message: "Another roadmap is already ACTIVE" };

      const active = roadmap.status === "ACTIVE"
        ? roadmap
        : await tx.fitnessRoadmap.update({
            where: { id: roadmapId },
            data: { status: "ACTIVE", actualStartAt: roadmap.actualStartAt ?? new Date() },
          });

      const phase =
        (await tx.roadmapPhase.findFirst({
          where: { roadmapId, status: "ACTIVE" },
          orderBy: { phaseIndex: "asc" },
        })) ??
        (await tx.roadmapPhase.findFirst({
          where: { roadmapId, status: "PLANNED" },
          orderBy: { phaseIndex: "asc" },
        }));
      if (!phase) throw { status: 409, message: "Roadmap has no phase to activate" };
      const activation = await activatePhaseInTransaction(tx, userId, roadmapId, phase.id, input);
      return { roadmap: active, ...activation };
    });
    return this.getRoadmapProjection(result.roadmap.id, userId);
  },

  async activatePhase(userId: string, roadmapId: string, phaseId: string, input: ActivatePhaseInput = {}) {
    await prisma.$transaction(async (tx) => {
      await lockRoadmapUser(tx, userId);
      await activatePhaseInTransaction(tx, userId, roadmapId, phaseId, input);
    });
    return this.getRoadmapProjection(roadmapId, userId);
  },

  // Roadmap ACTIVE hiện tại của người dùng (404 nếu không có).
  async getCurrentRoadmap(userId: string) {
    const roadmap = await prisma.fitnessRoadmap.findFirst({
      where: { userId, status: "ACTIVE", archivedAt: null },
      orderBy: { actualStartAt: "desc" },
      select: { id: true },
    });
    if (!roadmap) throw { status: 404, message: "No active fitness roadmap" };
    return this.getRoadmapProjection(roadmap.id, userId);
  },

  // Người dùng tự lấy bản nháp DRAFT đang chờ của chính mình.
  // getCurrentRoadmap (ở trên) cố ý chỉ trả ACTIVE — hợp đồng đó là có chủ ý và
  // không đổi (khớp mọi endpoint "current X" khác trong service này). Thiếu hàm
  // anh em này thì bản DRAFT do PT tạo (createRoadmapDraftForClient, Phase E) sẽ
  // thật sự vô hình với client sở hữu nó: GET /fitness-roadmaps/current trả 404
  // (chưa ACTIVE) và không còn cách nào phía client để biết id của roadmap.
  // Đây là sửa nhỏ nhất đúng — một endpoint đọc thứ hai giới hạn DRAFT, không
  // overload endpoint ACTIVE. Xem docs/FITNESS_ROADMAP_HARDENING_IMPLEMENTATION_REPORT.md §Phase C.
  async getCurrentDraftRoadmap(userId: string) {
    const roadmap = await prisma.fitnessRoadmap.findFirst({
      where: { userId, status: "DRAFT", archivedAt: null },
      orderBy: { createdAt: "desc" },
      select: { id: true },
    });
    if (!roadmap) throw { status: 404, message: "No draft fitness roadmap" };
    return this.getRoadmapProjection(roadmap.id, userId);
  },

  // Lấy roadmap theo id (chỉ của chính người dùng), kèm projection tính sẵn.
  async getRoadmapById(userId: string, roadmapId: string) {
    return this.getRoadmapProjection(roadmapId, userId);
  },

  // Projection của roadmap: roadmap + phase + cycle + assessment gần nhất, cùng các trường tính (không lưu) như cờ rebuild, tóm tắt hoàn thành, chuyển tiếp cycle.
  async getRoadmapProjection(roadmapId: string, userId: string) {
    const roadmap = await prisma.fitnessRoadmap.findFirst({
      where: { id: roadmapId, userId, archivedAt: null },
      include: {
        phases: {
          orderBy: { phaseIndex: "asc" },
          include: {
            trainingCycles: {
              orderBy: { sequenceInPhase: "asc" },
              include: {
                assessments: { orderBy: { assessmentVersion: "desc" }, take: 1 },
              },
            },
          },
        },
      },
    });
    if (!roadmap) throw { status: 404, message: "Fitness roadmap not found" };

    const cycles = roadmap.phases.flatMap((phase) => phase.trainingCycles);
    const cycleIds = cycles.map((cycle) => cycle.id);
    const schedules = cycleIds.length
      ? await prisma.workoutSchedule.findMany({
          where: { userId, trainingCycleId: { in: cycleIds } },
          select: {
            id: true,
            trainingCycleId: true,
            status: true,
            date: true,
            programDay: {
              select: {
                id: true,
                title: true,
                program: {
                  select: { id: true, name: true, status: true, sourcePlanId: true, sourceType: true },
                },
              },
            },
          },
          orderBy: { date: "asc" },
        })
      : [];
    const nutritionGoals = cycleIds.length
      ? await prisma.nutritionGoal.findMany({
          where: { userId, trainingCycleId: { in: cycleIds } },
          orderBy: { validFrom: "desc" },
        })
      : [];
    const goalIds = nutritionGoals.map((goal) => goal.id);
    const nutritionPrograms = goalIds.length
      ? await prisma.nutritionProgram.findMany({
          where: { userId, sourceGoalId: { in: goalIds } },
          orderBy: { createdAt: "desc" },
          select: { id: true, name: true, status: true, sourceGoalId: true, startDate: true, endDate: true },
        })
      : [];

    const schedulesByCycle = new Map<string, typeof schedules>();
    for (const schedule of schedules) {
      const key = schedule.trainingCycleId ?? "";
      schedulesByCycle.set(key, [...(schedulesByCycle.get(key) ?? []), schedule]);
    }
    const goalsByCycle = new Map<string, typeof nutritionGoals>();
    for (const goal of nutritionGoals) {
      const key = goal.trainingCycleId ?? "";
      goalsByCycle.set(key, [...(goalsByCycle.get(key) ?? []), goal]);
    }

    const phases = roadmap.phases.map((phase) => {
      const trainingCycles = phase.trainingCycles.map((cycle) => {
        const cycleGoals = goalsByCycle.get(cycle.id) ?? [];
        return {
          ...cycle,
          latestAssessment: cycle.assessments[0] ?? null,
          schedules: schedulesByCycle.get(cycle.id) ?? [],
          nutritionGoals: cycleGoals,
          nutritionPrograms: nutritionPrograms.filter((program) =>
            cycleGoals.some((goal) => goal.id === program.sourceGoalId),
          ),
        };
      });
      return {
        ...phase,
        trainingCycles,
        progress: {
          plannedCycleCount: Math.max(1, Math.ceil((phase.plannedEndAt.getTime() - phase.plannedStartAt.getTime()) / (28 * 86_400_000))),
          cycleCount: trainingCycles.length,
          completedCycleCount: trainingCycles.filter((cycle) => ["COMPLETED", "ANALYZED"].includes(cycle.status)).length,
        },
      };
    });
    const activePhase = phases.find((phase) => phase.status === "ACTIVE") ?? null;
    const activeCycle = cycles.find((cycle) => cycle.status === "ACTIVE") ?? null;

    // Giá trị tính, không lưu: true khi cycle đã hoàn thành mới nhất của phase active
    // có assessment COMPLETED, không bị chặn bởi review, quyết định là REBUILD, và
    // không có cycle nào đang ACTIVE trong phase đó. Dùng dữ liệu đã fetch ở trên —
    // không thêm truy vấn.
    let pendingRebuild: { assessmentId: string; cycleId: string; phaseId: string } | null = null;
    if (activePhase && !activePhase.trainingCycles.some((cycle) => cycle.status === "ACTIVE")) {
      const latestCycle = [...activePhase.trainingCycles]
        .reverse()
        .find((cycle) => ["COMPLETED", "ANALYZED"].includes(cycle.status));
      const latestAssessment = latestCycle?.latestAssessment;
      if (
        latestCycle &&
        latestAssessment &&
        latestAssessment.status === "COMPLETED" &&
        latestAssessment.decision === "REBUILD" &&
        !assessmentRequiresReview(latestAssessment)
      ) {
        pendingRebuild = { assessmentId: latestAssessment.id, cycleId: latestCycle.id, phaseId: activePhase.id };
      }
    }

    // Gymini Adaptive Roadmap Production Closure (Gap C, design doc §8/§9/
    // §10) — tóm tắt cuối cho Completed Roadmap. Cố ý tính ngay trong
    // getRoadmapProjection ĐÃ CÓ (được getById/getCurrentDraft/giá trị trả về của
    // mọi thao tác vòng đời gọi) thay vì một endpoint mới — GET
    // /fitness-roadmaps/current/forecast chỉ dành cho ACTIVE theo hợp đồng và
    // phải giữ như vậy (design doc §11); đây là phương án "projection theo id đã
    // có đủ dữ liệu" mà chính master task nêu là ưu tiên. Chỉ tính cho roadmap
    // COMPLETED — không tốn công/lời gọi nào thêm trên các đường ACTIVE/DRAFT
    // phổ biến hơn nhiều mà cùng method này phục vụ.
    let finalSummary: {
      startWeightKg: number | null;
      startBodyFatPct: number | null;
      originalProjectedEndWeightKg: number | null;
      originalProjectedEndBodyFatPct: number | null;
      actualFinalWeightKg: number | null;
      actualFinalBodyFatPct: number | null;
      actualMeasuredAt: string | null;
      totalWeeks: number | null;
      completedPhaseCount: number;
      totalPhaseCount: number;
      cycleCount: number;
      rebuildCount: number;
    } | null = null;
    if (roadmap.status === "COMPLETED") {
      const originalPhaseForecasts: any[] = (roadmap.configuration as any)?.roadmapProjectionSnapshot?.phaseForecasts ?? [];
      const firstForecast = originalPhaseForecasts[0] ?? null;
      const lastForecast = originalPhaseForecasts[originalPhaseForecasts.length - 1] ?? null;
      const completionCutoff = roadmap.actualEndAt ?? roadmap.plannedEndAt ?? new Date();
      // Trạng thái cuối thực tế: số đo thật mới nhất tại/trước actualEndAt của
      // chính roadmap — không bao giờ lấy số đo sau khi hoàn thành (cùng quy tắc
      // thời gian mà reconciliation đã theo).
      const actualFinal = await fetchLatestInBodyOnOrBefore(userId, completionCutoff).catch(() => null);
      const rebuildAudits = await prisma.recommendationAudit.findMany({
        where: { userId, decision: "ROADMAP_REBUILD_APPLIED" },
        select: { metricsSnapshot: true },
      });
      const rebuildCount = rebuildAudits.filter((a) => (a.metricsSnapshot as any)?.roadmapId === roadmapId).length;
      finalSummary = {
        startWeightKg: firstForecast?.projectedStartWeightKg ?? null,
        startBodyFatPct: firstForecast?.projectedStartBodyFatPct ?? null,
        originalProjectedEndWeightKg: lastForecast?.projectedEndWeightKg ?? null,
        originalProjectedEndBodyFatPct: lastForecast?.projectedEndBodyFatPct ?? null,
        actualFinalWeightKg: actualFinal?.weight ?? null,
        actualFinalBodyFatPct: actualFinal?.bodyFatPct ?? null,
        actualMeasuredAt: actualFinal?.date ?? null,
        totalWeeks: roadmap.actualStartAt
          ? Math.round((completionCutoff.getTime() - roadmap.actualStartAt.getTime()) / (7 * 86_400_000))
          : null,
        completedPhaseCount: phases.filter((p) => p.status === "COMPLETED").length,
        totalPhaseCount: phases.length,
        cycleCount: phases.reduce((sum, p) => sum + p.trainingCycles.length, 0),
        rebuildCount,
      };
    }

    // Gymini Adaptive Cycle Transition Continuity (design doc §"Chosen
    // continuity policy") — TrainingCycle do Roadmap sinh ra KHÔNG tự động nhận
    // WorkoutProgram/WorkoutSchedule (xác nhận ở design-doc §1/§4/§5:
    // activatePhaseInTransaction/startCycle đều luôn tạo planId:null, và liên kết
    // program<->cycle thật duy nhất là WorkoutSchedule.trainingCycleId của từng
    // dòng). Suy ra hoàn toàn từ dữ liệu đã tải ở trên bởi chính method này —
    // không thêm truy vấn, không đổi schema. Chỉ tính khi có cycle ACTIVE thật để báo cáo.
    let trainingReadiness: {
      status: "READY" | "NEEDS_GENERATION";
      lastAssessmentDecision: string | null;
      canReuseLastProgram: boolean;
    } | null = null;
    let nutritionReadiness: { status: "READY" | "NEEDS_GENERATION" } | null = null;
    const allTrainingCycles = phases.flatMap((p) => p.trainingCycles);
    const activeTrainingCycle = activePhase?.trainingCycles.find((cycle) => cycle.status === "ACTIVE") ?? null;
    if (activeTrainingCycle) {
      const hasSchedule = activeTrainingCycle.schedules.length > 0;
      // "Quyết định nào dẫn tới đây" — assessment COMPLETED gần nhất trên toàn
      // roadmap (cycle active mới tinh này chưa có assessment riêng). Cùng dữ liệu
      // đã lấy ở trên qua `allTrainingCycles`/`.latestAssessment` — không thêm truy vấn.
      const lastCompletedAssessment = [...allTrainingCycles]
        .filter((c) => c.id !== activeTrainingCycle.id)
        .reverse()
        .map((c) => c.latestAssessment)
        .find((a) => a && a.status === "COMPLETED") ?? null;
      const lastAssessmentDecision = lastCompletedAssessment?.decision ?? null;
      // Đã có một program AI/thủ công đã COMPLETED (đã validate, đã review) trước
      // đó — đường "dùng lại" nhanh chỉ được đưa ra cho KEEP, không bao giờ cho
      // PROGRESS/ADJUST/DELOAD/REBUILD (design doc: không sao chép mù qua các quyết định đó).
      const canReuseLastProgram =
        lastAssessmentDecision === "KEEP" &&
        allTrainingCycles.some((c) => c.schedules.some((s) => s.programDay?.program?.status === "ACTIVE"));
      trainingReadiness = {
        status: hasSchedule ? "READY" : "NEEDS_GENERATION",
        lastAssessmentDecision,
        canReuseLastProgram,
      };
      // NutritionGoal là tài nguyên đứng riêng theo từng user (design doc §9) —
      // không bao giờ gắn theo cycle, nên "ready" đơn giản là user có một goal
      // ACTIVE thật (onboarding đã bảo đảm điều này với ai đã hoàn thành nó; user
      // cũ/trường hợp biên không có goal sẽ nhận NEEDS_GENERATION trung thực thay
      // vì READY giả).
      const hasActiveNutritionGoal = await prisma.nutritionGoal.findFirst({
        where: { userId, status: "ACTIVE" },
        select: { id: true },
      });
      nutritionReadiness = { status: hasActiveNutritionGoal ? "READY" : "NEEDS_GENERATION" };
    }

    return {
      roadmap: { ...roadmap, phases: undefined },
      phases,
      activePhase,
      activeCycle,
      pendingRebuild,
      finalSummary,
      trainingReadiness,
      nutritionReadiness,
    };
  },

  // Quy tắc chuyển phase tất định, theo thứ tự ưu tiên: thiếu assessment COMPLETED => BLOCKED_PENDING_REVIEW; INSUFFICIENT_DATA;
  // cần review => BLOCKED_PENDING_REVIEW; REBUILD => REBUILD_REMAINING_ROADMAP; DELOAD => INSERT_RECOVERY_CYCLE; phase đạt mục tiêu =>
  // COMPLETE_AND_ACTIVATE_NEXT_PHASE; còn lại CONTINUE_CURRENT_PHASE. Hàm thuần, không ghi DB.
  evaluateRoadmapTransition(args: {
    roadmap: any;
    currentPhase: any;
    completedCycle: any;
    assessment: any;
    phaseCycleCount: number;
    now?: Date;
  }) {
    const { currentPhase, assessment, phaseCycleCount } = args;
    const now = args.now ?? new Date();
    if (!assessment || assessment.status !== "COMPLETED") return { decision: "BLOCKED_PENDING_REVIEW", reasonCodes: ["NO_COMPLETED_ASSESSMENT"] };
    if (assessment.decision === "INSUFFICIENT_DATA") return { decision: "INSUFFICIENT_DATA", reasonCodes: ["ASSESSMENT_INSUFFICIENT_DATA"] };
    if (assessmentRequiresReview(assessment)) return { decision: "BLOCKED_PENDING_REVIEW", reasonCodes: ["RECOMMENDATION_REVIEW_REQUIRED"] };
    if (assessment.decision === "REBUILD") return { decision: "REBUILD_REMAINING_ROADMAP", reasonCodes: ["ASSESSMENT_REBUILD"] };
    if (assessment.decision === "DELOAD") return { decision: "INSERT_RECOVERY_CYCLE", reasonCodes: ["ASSESSMENT_DELOAD"] };
    if (objectiveReached(currentPhase, phaseCycleCount, now)) {
      return { decision: "COMPLETE_AND_ACTIVATE_NEXT_PHASE", reasonCodes: ["PHASE_OBJECTIVE_OR_RANGE_COMPLETE"] };
    }
    return { decision: "CONTINUE_CURRENT_PHASE", reasonCodes: [`ASSESSMENT_${assessment.decision}`] };
  },

  // Đưa roadmap tiến lên sau khi một cycle trong phase active kết thúc: lấy assessment mới nhất, ghi RecommendationAudit của quyết định chuyển phase,
  // rồi (tùy quyết định) hoàn thành phase / kích hoạt phase kế / mở cycle mới. Chạy trong transaction có khóa theo user.
  async advanceRoadmap(userId: string, roadmapId: string) {
    await prisma.$transaction(async (tx) => {
      await lockRoadmapUser(tx, userId);
      // advance quyết định "còn cycle nào đang chạy không?" THEO TỪNG PHASE, nhưng trainingCycleService.startCycle (và unique index một phần của DB) chỉ cho MỘT cycle ACTIVE
      // CHO MỖI USER. Cycle ACTIVE nằm ngoài phase này (cũ/thủ công hoặc còn sót) vì vậy qua được check phase rồi mới thất bại sâu trong startCycle với một
      // lỗi 409 tiếng Anh chung chung (tái hiện: training-cycle-active-409.integration.test.ts, 409-B). Giờ nó được phát hiện NGAY TẠI ĐÂY, ngay trước khi cần cycle mới, và
      // báo thành một xung đột có cấu trúc, hành động được. Hệ thống không bao giờ tự đóng cycle của người dùng.
      const assertNoStrayActiveCycle = async () => {
        const stray = await tx.trainingCycle.findFirst({ where: { userId, status: "ACTIVE", archivedAt: null }, select: { id: true, name: true, startDate: true, endDate: true } });
        if (!stray) return;
        throw {
          status: 409,
          code: "ACTIVE_CYCLE_OUTSIDE_PHASE",
          message: `Bạn đang có chu kỳ tập "${stray.name ?? "chưa đặt tên"}" chưa kết thúc và không thuộc lộ trình này. Hãy kết thúc hoặc lưu trữ chu kỳ đó rồi bấm "Bắt đầu chu kỳ tiếp theo" lại — hệ thống không tự đóng chu kỳ của bạn.`,
          details: { cycleId: stray.id, name: stray.name ?? null, startDate: stray.startDate, endDate: stray.endDate },
        };
      };
      const roadmap = await tx.fitnessRoadmap.findFirst({ where: { id: roadmapId, userId, status: "ACTIVE", archivedAt: null } });
      if (!roadmap) throw { status: 404, message: "Active fitness roadmap not found" };
      const phase = await tx.roadmapPhase.findFirst({ where: { roadmapId, status: "ACTIVE" }, orderBy: { phaseIndex: "asc" } });
      if (!phase) throw { status: 409, message: "Roadmap has no active phase" };
      const cycles = await tx.trainingCycle.findMany({ where: { roadmapPhaseId: phase.id }, orderBy: { sequenceInPhase: "asc" } });
      const existingActiveCycle = cycles.find((item) => item.status === "ACTIVE");
      if (existingActiveCycle) return;
      const cycle = [...cycles].reverse().find((item) => ["COMPLETED", "ANALYZED"].includes(item.status));
      if (!cycle) throw { status: 409, message: "No completed cycle is ready for roadmap advancement" };
      const assessment = await tx.cycleAssessment.findFirst({
        where: { cycleId: cycle.id, status: "COMPLETED" },
        orderBy: { assessmentVersion: "desc" },
      });
      const transition = this.evaluateRoadmapTransition({
        roadmap,
        currentPhase: phase,
        completedCycle: cycle,
        assessment,
        phaseCycleCount: cycles.length,
      });

      await tx.recommendationAudit.create({
        data: {
          userId,
          cycleId: cycle.id,
          assessmentId: assessment?.id ?? null,
          engineVersion: ROADMAP_ENGINE_VERSION,
          decision: transition.decision,
          reasonCodes: transition.reasonCodes as any,
          metricsSnapshot: { roadmapId, phaseId: phase.id, cycleId: cycle.id },
        },
      });

      if (["BLOCKED_PENDING_REVIEW", "INSUFFICIENT_DATA", "REBUILD_REMAINING_ROADMAP"].includes(transition.decision)) {
        return;
      }

      if (transition.decision === "COMPLETE_AND_ACTIVATE_NEXT_PHASE") {
        const phaseCompletedAt = new Date();
        await tx.roadmapPhase.update({
          where: { id: phase.id },
          data: { status: "COMPLETED", actualEndAt: phaseCompletedAt },
        });

        // Adaptive Forecast Reconciliation (design doc §13) — lưu một dòng
        // RecommendationAudit thứ hai, riêng biệt (engineVersion=
        // "forecast-reconciliation-v1", không bao giờ trộn vào dòng quyết định
        // chuyển phase ở trên) so sánh forecast GỐC của phase này với những gì thực
        // sự xảy ra. Dùng đúng tín hiệu trạng thái thực tế/metrics cycle thật đã có
        // trong scope — không phải quyết định thứ hai, không ảnh hưởng
        // transition.decision (đã tính ở trên). Best-effort: originalPhaseForecast
        // có thể không có với roadmap tạo trước khi phase này tồn tại, hoặc roadmap
        // chế độ chuyên gia không có snapshot forecast — dù sao cũng không bao giờ
        // chặn việc hoàn thành phase.
        const originalPhaseForecast = (
          (roadmap.configuration as any)?.roadmapProjectionSnapshot?.phaseForecasts as any[] | undefined
        )?.find((f) => f.phaseIndex === phase.phaseIndex);
        if (originalPhaseForecast) {
          // Chốt idempotency (Gymini Adaptive Roadmap Production Closure, design doc
          // §5/§6) — CÙNG một sự kiện reconciliation logic (đúng cycle đã hoàn
          // thành này, đúng phiên bản engine này) không bao giờ được sinh hai dòng
          // audit. Trong máy trạng thái bình thường điều này vốn không thể xảy ra
          // hai lần (khóa advisory của advanceRoadmap — lockRoadmapUser, lấy trước
          // mọi lần đọc của transaction này — xếp tuần tự các lời gọi đồng thời, và
          // khi phase đã COMPLETED thì không còn đường nào vào lại nhánh này cho
          // cùng phase), nhưng check tồn tại tường minh này làm cho bảo đảm vững
          // theo chiều sâu thay vì chỉ dựa vào tác dụng phụ của máy trạng thái, với
          // chi phí migration bằng không (dùng lại bảng có sẵn, không cần unique
          // constraint mới vì cả check lẫn create đều nằm trong cùng transaction
          // đã tuần tự hóa này).
          const existingReconciliation = await tx.recommendationAudit.findFirst({
            where: { cycleId: cycle.id, engineVersion: "forecast-reconciliation-v1" },
            select: { id: true },
          });
          if (!existingReconciliation) {
            const actualInBody = await fetchLatestInBodyOnOrBefore(userId, phaseCompletedAt).catch(() => null);
            const metrics = assessment?.computedMetrics as any;
            const reconciliation = reconcilePhase(originalPhaseForecast, {
              weightKg: actualInBody?.weight ?? null,
              bodyFatPct: actualInBody?.bodyFatPct ?? null,
              measuredAt: actualInBody?.date ?? null,
              adherenceRate: metrics?.adherenceRate ?? null,
              strengthProgressScore: metrics?.strengthProgressScore ?? null,
            });
            await tx.recommendationAudit.create({
              data: {
                userId,
                cycleId: cycle.id,
                assessmentId: assessment?.id ?? null,
                engineVersion: "forecast-reconciliation-v1",
                decision: reconciliation.status,
                reasonCodes: reconciliation.reasonCodes as any,
                metricsSnapshot: reconciliation as any,
              },
            });
          }
        }

        const nextPhase = await tx.roadmapPhase.findFirst({
          where: { roadmapId, status: "PLANNED", phaseIndex: { gt: phase.phaseIndex } },
          orderBy: { phaseIndex: "asc" },
        });
        if (!nextPhase) {
          await tx.fitnessRoadmap.update({
            where: { id: roadmapId },
            data: { status: "COMPLETED", actualEndAt: new Date() },
          });
          return;
        }
        await assertNoStrayActiveCycle();
        await activatePhaseInTransaction(tx, userId, roadmapId, nextPhase.id, {});
        return;
      }

      await assertNoStrayActiveCycle();
      const sequenceInPhase = await getNextSequenceInPhase(tx, phase.id);
      const startDate = new Date(cycle.endDate);
      const created = await trainingCycleService.startCycle(
        userId,
        cycle.planId,
        startDate.toISOString().slice(0, 10),
        cycle.durationDays,
        {
          name: `${phase.name} Cycle ${sequenceInPhase}`,
          status: "ACTIVE",
          configuration:
            transition.decision === "INSERT_RECOVERY_CYCLE"
              ? { roadmapPhaseType: phase.phaseType, roadmapPhaseId: phase.id, periodizationRole: "DELOAD" }
              : { roadmapPhaseType: phase.phaseType, roadmapPhaseId: phase.id },
        },
        undefined,
        tx,
      );
      await tx.trainingCycle.update({
        where: { id: created.id },
        data: { roadmapPhaseId: phase.id, sequenceInPhase },
      });
    });
    return this.getRoadmapProjection(roadmapId, userId);
  },

  // Xem trước chỉ đọc đề xuất rebuild tất định mặc định. Xem
  // docs/FITNESS_ROADMAP_REBUILD_DESIGN.md §3. Ném 409 kèm thông điệp giải thích
  // khi hiện không có rebuild nào đang chờ (không có phase active, cycle còn
  // active, assessment thiếu/đang chờ, hoặc quyết định mới nhất không phải
  // REBUILD) — cùng kiểu với mọi guard khác trong file này.
  async prepareRoadmapRebuild(userId: string, roadmapId: string) {
    const ctx = await findRebuildContext(prisma, userId, roadmapId);
    const now = new Date();
    const proposedPhases = buildDefaultRebuildProposal(ctx.remainingPlannedPhases, now);
    return {
      assessmentId: ctx.assessment.id,
      cycleId: ctx.cycle.id,
      currentPhaseId: ctx.phase.id,
      proposedPhases: proposedPhases.map((phase) => ({
        ...phase,
        plannedStartAt: phase.plannedStartAt.toISOString(),
        plannedEndAt: phase.plannedEndAt.toISOString(),
      })),
    };
  },

  // Áp dụng rebuild: hoàn thành phase hiện tại, bỏ qua (SKIPPED) các phase
  // PLANNED còn lại, tạo+kích hoạt đề xuất (do caller truyền hoặc chính bản mặc
  // định mà preview tính), và ghi một audit ROADMAP_REBUILD_APPLIED. Có
  // transaction + khóa advisory theo user + idempotent theo assessmentId. Xem
  // docs/FITNESS_ROADMAP_REBUILD_DESIGN.md §3, §7.
  async applyRoadmapRebuild(userId: string, roadmapId: string, input: ApplyRoadmapRebuildInput) {
    await prisma.$transaction(async (tx) => {
      await lockRoadmapUser(tx, userId);

      const roadmap = await tx.fitnessRoadmap.findFirst({ where: { id: roadmapId, userId, archivedAt: null } });
      if (!roadmap) throw { status: 404, message: "Fitness roadmap not found" };

      // Kiểm tra idempotency theo assessmentId TRƯỚC, trước khi yêu cầu có phase
      // nào còn ACTIVE: một khi rebuild đã áp dụng, phase sinh ra assessment này đã
      // COMPLETED, nên suy lại "phase active hiện tại" sẽ không còn tìm thấy nó.
      // Lần gọi thứ hai với cùng assessmentId là no-op, không phải lỗi.
      const alreadyApplied = await tx.recommendationAudit.findFirst({
        where: { assessmentId: input.assessmentId, decision: "ROADMAP_REBUILD_APPLIED" },
      });
      if (alreadyApplied) return;

      const ctx = await findRebuildContext(tx, userId, roadmapId);

      // Kiểm tra thuộc về: assessmentId của caller phải đúng là cái đang thực sự
      // dẫn tới rebuild chờ xử lý của roadmap này — kiểm trước mọi thay đổi, nên
      // assessmentId không khớp (cái cũ của chính họ, hay của user/roadmap khác)
      // luôn ra 404, không bao giờ áp dụng nửa chừng.
      if (ctx.assessment.id !== input.assessmentId) {
        throw { status: 404, message: "assessmentId does not match the roadmap's pending rebuild assessment" };
      }

      const now = new Date();

      await tx.roadmapPhase.update({
        where: { id: ctx.phase.id },
        data: { status: "COMPLETED", actualEndAt: now },
      });

      // "Phần tương lai của roadmap" bị thay thế: PLANNED -> SKIPPED vốn đã là
      // chuyển trạng thái hợp lệ (docs/fitness-roadmap-phase-integration-plan.md
      // §5) — không xóa gì, mỗi phase bị bỏ qua giữ nguyên id/ngày của nó.
      const skipped = await tx.roadmapPhase.updateMany({
        where: { roadmapId, status: "PLANNED", phaseIndex: { gt: ctx.phase.phaseIndex } },
        data: { status: "SKIPPED" },
      });

      const maxIndexRow = await tx.roadmapPhase.aggregate({ where: { roadmapId }, _max: { phaseIndex: true } });
      let nextIndex = (maxIndexRow._max.phaseIndex ?? ctx.phase.phaseIndex) + 1;

      const proposals: PhaseProposal[] = input.phases
        ? input.phases.map((phase) => {
            const start = parseDate(phase.plannedStartAt, "phase.plannedStartAt");
            const end = parseDate(phase.plannedEndAt, "phase.plannedEndAt");
            assertDateRange(start, end);
            return {
              name: phase.name,
              phaseType: phase.phaseType,
              plannedStartAt: start,
              plannedEndAt: end,
              objective: phase.objective,
              constraints: phase.constraints,
              transitionRules: phase.transitionRules,
            };
          })
        : buildDefaultRebuildProposal(ctx.remainingPlannedPhases, now);

      if (proposals.length === 0) {
        throw { status: 400, message: "Rebuild proposal must contain at least one phase" };
      }
      for (let i = 0; i < proposals.length; i += 1) {
        for (let j = i + 1; j < proposals.length; j += 1) {
          if (
            proposals[i].plannedStartAt < proposals[j].plannedEndAt &&
            proposals[i].plannedEndAt > proposals[j].plannedStartAt
          ) {
            throw { status: 409, message: "Rebuild proposal phases must not overlap each other" };
          }
        }
      }

      const createdPhaseIds: string[] = [];
      for (const proposal of proposals) {
        const created = await tx.roadmapPhase.create({
          data: {
            roadmapId,
            phaseIndex: nextIndex,
            name: proposal.name,
            phaseType: proposal.phaseType as any,
            plannedStartAt: proposal.plannedStartAt,
            plannedEndAt: proposal.plannedEndAt,
            objective: proposal.objective as any,
            constraints: proposal.constraints as any,
            transitionRules: proposal.transitionRules as any,
          },
        });
        createdPhaseIds.push(created.id);
        nextIndex += 1;
      }

      const newActivePhaseId = createdPhaseIds[0];
      await activatePhaseInTransaction(tx, userId, roadmapId, newActivePhaseId, {});

      await tx.recommendationAudit.create({
        data: {
          userId,
          cycleId: ctx.cycle.id,
          assessmentId: ctx.assessment.id,
          engineVersion: ROADMAP_ENGINE_VERSION,
          decision: "ROADMAP_REBUILD_APPLIED",
          reasonCodes: ["ASSESSMENT_REBUILD_APPLIED"],
          metricsSnapshot: {
            roadmapId,
            completedPhaseId: ctx.phase.id,
            skippedPhaseCount: skipped.count,
            createdPhaseIds,
            newActivePhaseId,
          },
        },
      });
    });
    return this.getRoadmapProjection(roadmapId, userId);
  },

  async archiveRoadmap(userId: string, roadmapId: string) {
    await prisma.$transaction(async (tx) => {
      await lockRoadmapUser(tx, userId);
      const roadmap = await tx.fitnessRoadmap.findFirst({
        where: { id: roadmapId, userId, archivedAt: null },
        include: { phases: { select: { id: true, status: true } } },
      });
      if (!roadmap) throw { status: 404, message: "Fitness roadmap not found" };
      if (roadmap.phases.some((phase) => phase.status === "ACTIVE")) {
        throw { status: 409, message: "Cannot archive a roadmap while a phase is ACTIVE" };
      }
      // Giới hạn trong các phase của CHÍNH roadmap này — tìm ra qua E2E thật: một
      // truy vấn không giới hạn `where: { userId, status: "ACTIVE" }` từng chặn
      // việc archive một roadmap DRAFT chưa từng kích hoạt (chưa phase nào được
      // kích hoạt, nên không thể có cycle nào liên kết) chỉ vì người dùng tình cờ
      // có một TrainingCycle ACTIVE cũ không liên quan từ một luồng khác. Một
      // cycle chỉ có thể ACTIVE khi liên kết với phase của roadmap NÀY nếu phase
      // đó chính nó ACTIVE (activatePhaseInTransaction là đường duy nhất tạo cycle
      // ACTIVE gắn roadmap, và nó đòi phase ACTIVE) — nên khi check phase ở trên đã
      // qua thì đây là kiểm tra bất biến phòng thủ theo chiều sâu, không phải
      // guard chính.
      const activeCycle = await tx.trainingCycle.findFirst({
        where: { roadmapPhaseId: { in: roadmap.phases.map((phase) => phase.id) }, status: "ACTIVE", archivedAt: null },
        select: { id: true },
      });
      if (activeCycle) {
        throw { status: 409, message: "Cannot archive a roadmap while a training cycle is ACTIVE" };
      }
      await tx.fitnessRoadmap.update({
        where: { id: roadmap.id },
        data: { status: "ARCHIVED", archivedAt: new Date() },
      });
    });
    return { roadmapId, archived: true };
  },

  /**
     * Kết thúc một roadmap ACTIVE mà người dùng không muốn nữa ("làm lại từ đầu"). archiveRoadmap
     * cố ý từ chối khi còn phase ACTIVE, mà roadmap ACTIVE luôn có một phase như vậy,
     * nên thiếu hàm này người dùng bị kẹt cho tới khi cả hành trình kết thúc.
     *
     * Lịch sử được giữ: cycle COMPLETED/ANALYZED, CycleAssessment và audit không bị
     * đụng tới. Chỉ phần còn đang chạy/lên kế hoạch bị đóng: phase ACTIVE/PLANNED ->
     * CANCELLED, và các cycle ACTIVE/DRAFT của chính roadmap này -> CANCELLED (cùng tác
     * dụng với trainingCycleService.cancelCycle). Không bao giờ đụng cycle ngoài các
     * phase của roadmap này, và chỉ hủy các buổi sắp tới chưa bắt đầu của những cycle đó
     * (chưa có workout được log). Idempotent với roadmap đã CANCELLED.
     */
  async cancelRoadmap(userId: string, roadmapId: string) {
    await prisma.$transaction(async (tx) => {
      await lockRoadmapUser(tx, userId);
      const roadmap = await tx.fitnessRoadmap.findFirst({
        where: { id: roadmapId, userId, archivedAt: null },
        include: { phases: { select: { id: true, status: true } } },
      });
      if (!roadmap) throw { status: 404, message: "Fitness roadmap not found" };
      if (roadmap.status === "CANCELLED") return;
      if (roadmap.status !== "ACTIVE") {
        throw { status: 409, message: "Chỉ có thể kết thúc một lộ trình đang thực hiện" };
      }
      const now = new Date();
      const phaseIds = roadmap.phases.map((phase) => phase.id);
      // Các buổi sắp tới, chưa bắt đầu của những cycle bị đóng nếu không hủy sẽ còn nằm trên lịch cho một hành trình không còn tồn tại.
      // Cùng guard với workoutService.cancelSchedule (chưa có workout được log); buổi đã qua/bỏ lỡ là lịch sử và được giữ nguyên.
      const closingCycles = await tx.trainingCycle.findMany({
        where: { roadmapPhaseId: { in: phaseIds }, status: { in: ["ACTIVE", "DRAFT"] }, archivedAt: null },
        select: { id: true },
      });
      if (closingCycles.length > 0) {
        const startOfToday = new Date(now);
        startOfToday.setHours(0, 0, 0, 0);
        await tx.workoutSchedule.updateMany({
          where: {
            userId,
            trainingCycleId: { in: closingCycles.map((cycle) => cycle.id) },
            status: "NOT_STARTED",
            workoutId: null,
            date: { gte: startOfToday },
          },
          data: { status: "CANCELLED", notes: "Lộ trình đã kết thúc" },
        });
      }
      await tx.trainingCycle.updateMany({
        where: { roadmapPhaseId: { in: phaseIds }, status: { in: ["ACTIVE", "DRAFT"] }, archivedAt: null },
        data: { status: "CANCELLED", endDate: now, actualEndDate: now },
      });
      await tx.roadmapPhase.updateMany({
        where: { roadmapId: roadmap.id, status: "ACTIVE" },
        data: { status: "CANCELLED", actualEndAt: now },
      });
      await tx.roadmapPhase.updateMany({
        where: { roadmapId: roadmap.id, status: "PLANNED" },
        data: { status: "CANCELLED" },
      });
      await tx.fitnessRoadmap.update({
        where: { id: roadmap.id },
        data: { status: "CANCELLED", actualEndAt: now },
      });
    });
    return { roadmapId, cancelled: true };
  },
};
