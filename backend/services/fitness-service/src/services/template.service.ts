/**
 * Roadmap P2.6 "Workout template sharing/import"
 * (docs/features/WORKOUT_TEMPLATE_SHARING_IMPACT_ANALYSIS.md).
 *
 * Dùng lại hạ tầng đã được chứng minh thay vì bịa phiên bản song song:
 * `workoutService.createManualProgram` cho đường ghi tạo program thật (import), và
 * `isActivePtClientRelationship` cho phân quyền (chia sẻ) — đúng primitive mà
 * `coach.service.ts` đã dùng, kiểm lại mới ở mỗi lần gọi, không bao giờ cache.
 */
import { prisma } from "../repositories/prisma";
import { workoutService } from "./workout.service";
import { isActivePtClientRelationship } from "../clients/user.client";
import type { CreateManualProgramDto } from "../models/fitness.models";

/** Điểm chèn cho test — cùng mẫu với coachDeps của coach.service.ts (binding
 * import có tên không gán lại được từ test; object có thể sửa này thì được). */
export const templateServiceDeps = {
  isActivePtClientRelationship,
};

export type TemplateDaySnapshot = {
  dayNumber: number;
  title: string;
  description?: string | null;
  exercises: Array<{ exerciseId: string; order?: number; sets: number; reps: number; restSeconds: number }>;
};

/** Cả hai chiều của quan hệ PT<->client đều tính — PT chia sẻ template cho client
 * của mình, và client chia sẻ một program của mình lại cho PT, dùng CÙNG một Contract
 * thật, đang active. */
async function hasSharingRelationship(userA: string, userB: string): Promise<boolean> {
  const [aIsPtOfB, bIsPtOfA] = await Promise.all([
    templateServiceDeps.isActivePtClientRelationship(userA, userB),
    templateServiceDeps.isActivePtClientRelationship(userB, userA),
  ]);
  return aIsPtOfB || bIsPtOfA;
}

export const templateService = {
  /** Chụp cấu trúc một program CÓ SẴN (đã kiểm quyền sở hữu) thành một template mới,
     * tách rời. Cố ý bỏ `notes` và cấu trúc nhóm bài tập — xem privacy audit / quyết định
     * scope của impact analysis. */
  async createTemplateFromProgram(
    userId: string,
    input: { programId: string; name?: string; description?: string },
  ) {
    const program = await prisma.workoutProgram.findFirst({
      where: { id: input.programId, userId },
      include: { days: { orderBy: { dayNumber: "asc" }, include: { exercises: { orderBy: { order: "asc" } } } } },
    });
    if (!program) throw { status: 404, message: "Program not found" };

    const days: TemplateDaySnapshot[] = program.days.map((day) => ({
      dayNumber: day.dayNumber,
      title: day.title,
      description: day.description,
      exercises: day.exercises.map((ex, index) => ({
        exerciseId: ex.exerciseId,
        order: ex.order || index + 1,
        sets: ex.sets ?? 3,
        reps: ex.reps ?? 10,
        restSeconds: ex.restSeconds ?? 90,
      })),
    }));

    return prisma.workoutProgramTemplate.create({
      data: {
        createdByUserId: userId,
        name: input.name || program.name,
        description: input.description ?? program.description,
        goal: program.goal,
        durationWeeks: program.durationWeeks ?? 4,
        daysPerWeek: program.daysPerWeek ?? days.length,
        daysJson: days as any,
        sharedWithUserIds: [],
      },
    });
  },

  async shareTemplate(userId: string, templateId: string, recipientUserId: string) {
    const template = await prisma.workoutProgramTemplate.findFirst({ where: { id: templateId, createdByUserId: userId } });
    if (!template) throw { status: 404, message: "Template not found" };
    if (recipientUserId === userId) throw { status: 400, message: "Cannot share a template with yourself" };

    const allowed = await hasSharingRelationship(userId, recipientUserId);
    if (!allowed) throw { status: 403, message: "No active PT-client relationship with this person" };

    if (template.sharedWithUserIds.includes(recipientUserId)) return template; // already shared — idempotent no-op
    return prisma.workoutProgramTemplate.update({
      where: { id: templateId },
      data: { sharedWithUserIds: { push: recipientUserId } },
    });
  },

  async listMyTemplates(userId: string) {
    return prisma.workoutProgramTemplate.findMany({ where: { createdByUserId: userId }, orderBy: { createdAt: "desc" } });
  },

  async listTemplatesSharedWithMe(userId: string) {
    return prisma.workoutProgramTemplate.findMany({
      where: { sharedWithUserIds: { has: userId } },
      orderBy: { createdAt: "desc" },
    });
  },

  /** Import một template vào tài khoản của CHÍNH người gọi thành một WorkoutProgram
     * mới thật (+ các dòng WorkoutSchedule sinh ra), qua đúng đường createManualProgram mà
     * createAndAssignPlan đã dựa vào. Người gọi phải là người tạo template (tự import) hoặc
     * người được chia sẻ tường minh. */
  async importTemplate(
    userId: string,
    templateId: string,
    placement: { startDate: string; selectedWeekdays: number[]; repeatWeeks?: number; replaceExisting?: boolean },
  ) {
    const template = await prisma.workoutProgramTemplate.findUnique({ where: { id: templateId } });
    if (!template) throw { status: 404, message: "Template not found" };
    if (template.createdByUserId !== userId && !template.sharedWithUserIds.includes(userId)) {
      throw { status: 403, message: "This template was not shared with you" };
    }

    const days = template.daysJson as unknown as TemplateDaySnapshot[];
    const input: CreateManualProgramDto = {
      name: template.name,
      goal: template.goal ?? undefined,
      durationWeeks: template.durationWeeks,
      daysPerWeek: template.daysPerWeek,
      startDate: placement.startDate,
      selectedWeekdays: placement.selectedWeekdays,
      repeatWeeks: placement.repeatWeeks,
      replaceExisting: placement.replaceExisting ?? true,
      days: days.map((d) => ({
        dayNumber: d.dayNumber,
        title: d.title,
        description: d.description ?? undefined,
        exercises: d.exercises.map((e) => ({ exerciseId: e.exerciseId, order: e.order, sets: e.sets, reps: e.reps, restSeconds: e.restSeconds })),
      })),
    };

    return workoutService.createManualProgram(userId, input);
  },
};
