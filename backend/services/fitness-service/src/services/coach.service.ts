/**
 * Phase 6 của docs/SESSION_FEEDBACK_AND_PT_PLAN_AUDIT.md — PT/coach đọc dữ liệu
 * fitness của client và gán kế hoạch. Dựa trên model `Contract` có sẵn của
 * user-service, không tạo bảng quan hệ PT-client riêng (xem mục "Existing PT
 * infrastructure to REUSE" trong tài liệu audit).
 *
 * Mọi method ở đây đều kiểm tra lại quan hệ PT-client đang ACTIVE ở từng lần
 * gọi, bằng một HTTP call thật sang user-service (isActivePtClientRelationship):
 * không cache, không tin kết quả của request trước (theo ghi chú rủi ro của
 * audit: bề mặt PT cross-service mới phải kiểm lại Contract.status===ACTIVE
 * theo từng request). Lỗi gọi sang user-service => từ chối (fail closed).
 */
import { prisma } from "../repositories/prisma";
import { logger } from "@gym-coach/shared";
import { isActivePtClientRelationship, fetchUserProfile, fetchInBodyHistory, fetchActiveClientIdsStrict } from "../clients/user.client";
import { evaluateRosterClient, sortRosterRows, summarizeRoster, type RosterClientRow } from "./coach-roster-adherence.engine";
import { generateClientPlanDraftSafe } from "../clients/ai.client";
import { trainingCycleService, findAssessmentForNutritionReview } from "./training-cycle.service";
import { cycleFeedbackAggregator } from "./cycle-feedback-aggregator";
import { workoutService } from "./workout.service";
import { createPersistentNotification } from "../clients/notification.client";
import { nutritionRepository } from "../repositories/nutrition.repository";
import { fitnessRoadmapService } from "./fitness-roadmap.service";
import { nutritionGoalPlanConsistencyService } from "./nutrition-goal-plan-consistency.service";
import type { CreateManualProgramDto } from "../models/fitness.models";
import type { CreateFitnessRoadmapInput } from "../models/fitness-roadmap.models";

/** Điểm chèn cho test: test gán đè method của object này (cùng kiểu với
 * llmService.callLLM/retriever.retrieveEvidence trong cycle-assessment.test.ts
 * của ai-service) để stub bước kiểm tra quan hệ cross-service trong
 * coach.service.integration.test.ts. Named import của ESM không gán lại được
 * (thuộc tính namespace chỉ có getter), nên mới cần object thường có thể sửa. */
export const coachDeps = {
  isActivePtClientRelationship,
  fetchActiveClientIdsStrict,
};

export const coachService = {
  // Cổng chặn dùng chung cho mọi thao tác của PT: chỉ cho qua khi hợp đồng PT-client đang ACTIVE.
  // Gọi user-service mỗi lần (không cache); lỗi mạng cũng bị coi là "không active" => 403.
  async assertActivePtClientRelationship(ptUserId: string, clientUserId: string): Promise<void> {
    const active = await coachDeps.isActivePtClientRelationship(ptUserId, clientUserId);
    if (!active) {
      throw { status: 403, message: "No active PT-client relationship with this client" };
    }
  },

  /**
   * PT Copilot — mức độ tuân thủ/tiến độ của toàn bộ client mà PT này được phép xem (audit BDG-08). Quyền truy cập chính là danh sách
   * roster: id client chỉ lấy từ các hợp đồng ACTIVE của user-service ứng với ptUserId đã xác thực (không bao giờ lấy từ request),
   * mọi query bên dưới chỉ giới hạn trong đúng các id đó, và nếu không đọc được roster thì trả lỗi 503 chứ không coi như "chưa có client".
   * Chỉ đọc; ghi một dòng audit cho mỗi client được xem. Không gọi model AI, không ghi gì vào dữ liệu client.
   */
  async getRosterAdherence(ptUserId: string, windowDays: number = 14, asOf: Date = new Date()) {
    let clientIds: string[];
    try {
      clientIds = await coachDeps.fetchActiveClientIdsStrict(ptUserId);
    } catch (err) {
      logger.warn({ err: (err as Error).message, ptUserId }, "[coach] roster lookup failed — refusing to build the adherence view");
      throw { status: 503, message: "Không đọc được danh sách client của bạn lúc này. Vui lòng thử lại." };
    }
    const start = new Date(asOf.getTime() - windowDays * 86_400_000);
    const window = { days: windowDays, start: start.toISOString(), end: asOf.toISOString() };
    if (clientIds.length === 0) return { window, summary: summarizeRoster([]), clients: [] as RosterClientRow[] };

    // startDay = 00:00 UTC của ngày bắt đầu cửa sổ, vì logDate của bữa ăn là ngày (không có giờ).
    // 5 query gom nhóm chạy song song cho cả roster, sau đó ghép lại theo từng client ở dưới (tránh N+1).
    const startDay = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()));
    const [scheduleCounts, lastCompleted, programs, mealCounts, mealDays] = await Promise.all([
      prisma.workoutSchedule.groupBy({ by: ["userId", "status"], where: { userId: { in: clientIds }, date: { gte: start, lte: asOf } }, _count: { _all: true } }),
      prisma.workoutSchedule.groupBy({ by: ["userId"], where: { userId: { in: clientIds }, status: "COMPLETED", date: { lte: asOf } }, _max: { date: true } }),
      prisma.nutritionProgram.findMany({ where: { userId: { in: clientIds }, status: "ACTIVE" }, select: { userId: true } }),
      prisma.nutritionMealCompletion.groupBy({ by: ["userId", "status"], where: { userId: { in: clientIds }, logDate: { gte: startDay, lte: asOf } }, _count: { _all: true } }),
      prisma.nutritionMealCompletion.groupBy({ by: ["userId", "logDate"], where: { userId: { in: clientIds }, logDate: { gte: startDay, lte: asOf }, status: { in: ["COMPLETED", "PARTIAL"] } } }),
    ]);

    // sc/mc: đếm số buổi tập / bữa ăn theo trạng thái của một client; scheduled = tổng mọi trạng thái trong cửa sổ.
    // days = các ngày có log bữa ăn COMPLETED/PARTIAL (mealDays đã lọc theo status).
    const rows = clientIds.map((clientUserId) => {
      const sc = (status: string) => scheduleCounts.find((r) => r.userId === clientUserId && r.status === status)?._count._all ?? 0;
      const scheduled = scheduleCounts.filter((r) => r.userId === clientUserId).reduce((n, r) => n + r._count._all, 0);
      const mc = (status: string) => mealCounts.find((r) => r.userId === clientUserId && r.status === status)?._count._all ?? 0;
      const days = mealDays.filter((r) => r.userId === clientUserId).map((r) => r.logDate).sort((a, b) => a.getTime() - b.getTime());
      return evaluateRosterClient({
        clientUserId, windowDays, asOf,
        workout: {
          scheduled, completed: sc("COMPLETED"), partiallyCompleted: sc("PARTIALLY_COMPLETED"), skipped: sc("SKIPPED"),
          lastCompletedAt: lastCompleted.find((r) => r.userId === clientUserId)?._max.date ?? null,
        },
        nutrition: {
          hasActiveProgram: programs.some((p) => p.userId === clientUserId),
          completedMeals: mc("COMPLETED"), partialMeals: mc("PARTIAL"), skippedMeals: mc("SKIPPED"),
          logDays: days.length, lastLogDate: days.length ? days[days.length - 1] : null,
        },
      });
    });
    const sorted = sortRosterRows(rows);

    try {
      await prisma.coachClientActionAudit.createMany({
        data: clientIds.map((clientUserId) => ({ ptUserId, clientUserId, action: "VIEW_ROSTER_ADHERENCE", metadata: { windowDays, rosterSize: clientIds.length } as any })),
      });
    } catch (err) {
      // Giống getClientSummary: ghi audit lỗi thì không chặn PT xem dữ liệu họ đã được phép xem.
      logger.warn({ err: (err as Error).message, ptUserId }, "[coach] roster-adherence audit write failed");
    }
    return { window, summary: summarizeRoster(sorted), clients: sorted };
  },

  /**
   * PT Copilot (Phase 4, bước 2) — ghi lại quyết định của PT về một đề xuất do AI soạn nháp cho một client (nháp tin nhắn / gợi ý
   * review kế hoạch). Hàm này KHÔNG thay đổi gì ở client: không gửi tin nhắn, không ghi kế hoạch/mục tiêu; nội dung đề xuất chỉ là bản
   * nháp để PT tham khảo. Thứ được lưu là dấu vết audit (ai duyệt hay bỏ qua cái gì, cho client nào). Quan hệ PT -> client đang ACTIVE
   * được kiểm tra LẠI ở server ngay lúc quyết định: không tin client id trong request lẫn đề xuất chat trước đó (hợp đồng có thể đã
   * kết thúc sau khi đề xuất được soạn).
   */
  async recordAiProposalDecision(
    ptUserId: string,
    clientUserId: string,
    input: { decision: "APPROVED" | "DISMISSED"; proposalId: string; proposalTypes: string[]; basedOnCount: number },
  ) {
    await this.assertActivePtClientRelationship(ptUserId, clientUserId);
    const action = input.decision === "APPROVED" ? "AI_PROPOSAL_APPROVED" : "AI_PROPOSAL_DISMISSED";
    const row = await prisma.coachClientActionAudit.create({
      data: {
        ptUserId, clientUserId, action,
        metadata: { proposalId: input.proposalId, proposalTypes: input.proposalTypes, basedOnCount: input.basedOnCount, sentToClient: false, clientDataChanged: false } as any,
      },
      select: { id: true, action: true, createdAt: true },
    });
    return { recorded: true, auditId: row.id, action: row.action, sentToClient: false, clientDataChanged: false };
  },

  /** Gom mọi thứ PT cần để ra quyết định kế hoạch cho một client: cycle đang
   * active (nếu có), tóm tắt rolling của cycle, tóm tắt feedback tất định, và
   * quyết định của hai cycle trước — chính là đầu vào mà Decision Engine dùng
   * (xem cycle-decision.engine.ts), nên PT thấy đúng thông tin đã dẫn tới đề
   * xuất AI của client, không phải một góc nhìn riêng. Mỗi lần xem ghi một
   * dòng CoachClientActionAudit (VIEW_CLIENT_SUMMARY). */
  async getClientSummary(ptUserId: string, clientUserId: string) {
    await this.assertActivePtClientRelationship(ptUserId, clientUserId);

    let activeCycle: Awaited<ReturnType<typeof trainingCycleService.getActiveCycle>> | null = null;
    try {
      activeCycle = await trainingCycleService.getActiveCycle(clientUserId);
    } catch (err: any) {
      if (err?.status !== 404) throw err; // 404 ("chưa có cycle active") là trạng thái bình thường ở đây
    }

    let feedbackSummary = null;
    let priorDecisions: string[] = [];
    if (activeCycle) {
      feedbackSummary = await cycleFeedbackAggregator.computeAndPersist(activeCycle.cycle.id);
      priorDecisions = await trainingCycleService.getPriorCycleDecisions(clientUserId, activeCycle.cycle.id);
    }

    // AI Nutrition Cycle Engine (Gymini) — spec §XXIII: PT phải xem được mục
    // tiêu dinh dưỡng hiện tại và đề xuất dinh dưỡng mới nhất của AI trong
    // CÙNG một lần gọi summary, không phải gọi trang khác. Nếu một trong hai
    // lookup lỗi thì chỉ bỏ phần đó, không chặn phần còn lại của summary.
    // activeGoal = NutritionGoal (nguồn chuẩn của calo/macro); activeProgram =
    // NutritionProgram (thực đơn suy ra từ goal qua sourceGoalId).
    let nutrition: {
      activeGoal: Awaited<ReturnType<typeof nutritionRepository.findGoalByUserId>>;
      // §19 của phase PT Coaching Workspace — thực đơn thật client đang theo
      // (khác với goal/target), để PT không chỉ biết "nên ăn gì" mà còn thấy
      // "đang theo gì". Chỉ đọc, không nhân đôi engine dinh dưỡng của client.
      activeProgram: {
        id: string; name: string; dailyCaloriesTarget: number | null;
        proteinTargetGrams: number | null; carbTargetGrams: number | null; fatTargetGrams: number | null;
        sourceGoalId: string | null; createdAt: Date;
      } | null;
      consistency: Awaited<ReturnType<typeof nutritionGoalPlanConsistencyService.compute>> | null;
      latestNutritionDecision: {
        assessmentId: string | null;
        decision: string | null;
        confidence: string | null;
        headline: string | null;
        explanation: string | null;
        userDecision: string;
        reviewedAt: Date | null;
        reviewedByRole: string | null;
        ptNote: string | null;
        // Phase 2 PT workflow — chỉ true khi có đề xuất thật còn xử lý được
        // (PENDING và có proposedChanges) để PT Approve/Modify/Reject; false
        // với quyết định kiểu KEEP_PLAN (không có gì để làm) hoặc đã review rồi.
        canPtAct: boolean;
      } | null;
    } = { activeGoal: null, activeProgram: null, consistency: null, latestNutritionDecision: null };
    try {
      nutrition.activeGoal = await nutritionRepository.findGoalByUserId(clientUserId);
      nutrition.activeProgram = await prisma.nutritionProgram.findFirst({
        where: { userId: clientUserId, status: "ACTIVE" },
        select: {
          id: true, name: true, dailyCaloriesTarget: true, proteinTargetGrams: true,
          carbTargetGrams: true, fatTargetGrams: true, sourceGoalId: true, createdAt: true,
        },
      });
      nutrition.consistency = await nutritionGoalPlanConsistencyService.compute(clientUserId);
    } catch (err) {
      logger.warn({ err: (err as Error).message, clientUserId }, "[coach] client nutrition goal lookup failed");
    }

    // §21 — lý do của CycleAssessment phía tập luyện (KEEP/PROGRESS/ADJUST/
    // DELOAD/REBUILD). Dùng đúng các field mà Journey UI của client đọc
    // (decision, aiSummary, reasonCodes, confidenceScore) — không lộ chain-of-
    // thought thô của LLM và không có engine quyết định thứ hai. Lấy bản COMPLETED
    // có assessmentVersion cao nhất của cycle đang active.
    let latestAssessment: {
      id: string;
      decision: string | null;
      aiSummary: string | null;
      reasonCodes: unknown;
      confidenceScore: number | null;
      userDecision: string;
      reviewedAt: Date | null;
    } | null = null;
    if (activeCycle) {
      try {
        const assessment = await prisma.cycleAssessment.findFirst({
          where: { cycleId: activeCycle.cycle.id, status: "COMPLETED" },
          orderBy: { assessmentVersion: "desc" },
          select: {
            id: true,
            decision: true,
            aiSummary: true,
            reasonCodes: true,
            confidenceScore: true,
            userDecision: true,
            reviewedAt: true,
          },
        });
        if (assessment) latestAssessment = assessment;
      } catch (err: any) {
        logger.warn({ err: err?.message, clientUserId }, "[coach] client latest training assessment lookup failed");
      }
    }
    if (activeCycle) {
      try {
        const assessment = await findAssessmentForNutritionReview(activeCycle.cycle.id);
        if (assessment?.nutritionDecision) {
          nutrition.latestNutritionDecision = {
            assessmentId: assessment.id,
            decision: assessment.nutritionDecision,
            confidence: assessment.nutritionConfidence,
            headline: assessment.nutritionAiHeadline,
            explanation: assessment.nutritionAiExplanation,
            userDecision: assessment.nutritionUserDecision,
            reviewedAt: assessment.nutritionReviewedAt,
            reviewedByRole: assessment.nutritionReviewedByRole,
            ptNote: assessment.nutritionPtNote,
            canPtAct:
              assessment.nutritionUserDecision === "PENDING" &&
              assessment.nutritionProposedChanges != null,
          };
        }
      } catch (err: any) {
        logger.warn({ err: err?.message, clientUserId }, "[coach] client latest assessment lookup failed");
      }
    }

    try {
      await prisma.coachClientActionAudit.create({
        data: {
          ptUserId,
          clientUserId,
          action: "VIEW_CLIENT_SUMMARY",
          metadata: { hasActiveCycle: !!activeCycle } as any,
        },
      });
    } catch (err) {
      // Ghi audit lỗi không được chặn PT xem dữ liệu client mà họ đã được
      // phép xem (cùng cách xử lý với việc ghi recommendationAudit trong
      // training-cycle.service.ts).
      logger.warn({ err: (err as Error).message, ptUserId, clientUserId }, "[coach] client-summary audit write failed");
    }

    return {
      activeCycle: activeCycle?.cycle ?? null,
      cycleSummary: activeCycle?.summary ?? null,
      feedbackSummary,
      priorDecisions,
      latestAssessment,
      nutrition,
    };
  },

  // ── Phase 2 — PT Approve/Modify/Reject đề xuất dinh dưỡng của AI cho client
  // (spec §XXIII / PT workflow §IV). Cả ba đều kiểm lại quan hệ PT-client
  // ACTIVE VÀ kiểm cycle có thật sự thuộc client này (check sở hữu trong
  // trainingCycleService.ptReviewNutritionRecommendation) — PT không thể tác
  // động lên client mình không quản lý, hay lên cycle của người khác bằng
  // cách đoán id. ──

  async approveNutritionRecommendation(ptUserId: string, clientUserId: string, cycleId: string, assessmentId?: string) {
    await this.assertActivePtClientRelationship(ptUserId, clientUserId);
    const result = await trainingCycleService.ptReviewNutritionRecommendation(
      ptUserId,
      clientUserId,
      cycleId,
      "ACCEPTED",
      { assessmentId },
    );
    await this.recordPtNutritionAction(ptUserId, clientUserId, "APPROVE_NUTRITION_RECOMMENDATION", cycleId);
    return result;
  },

  async rejectNutritionRecommendation(
    ptUserId: string,
    clientUserId: string,
    cycleId: string,
    assessmentId?: string,
    note?: string,
  ) {
    await this.assertActivePtClientRelationship(ptUserId, clientUserId);
    const result = await trainingCycleService.ptReviewNutritionRecommendation(
      ptUserId,
      clientUserId,
      cycleId,
      "REJECTED",
      { assessmentId, ptNote: note },
    );
    await this.recordPtNutritionAction(ptUserId, clientUserId, "REJECT_NUTRITION_RECOMMENDATION", cycleId);
    await createPersistentNotification({
      userId: clientUserId,
      text: "PT của bạn đã từ chối đề xuất dinh dưỡng của AI. Mục tiêu hiện tại được giữ nguyên.",
      eventType: "NUTRITION_PLAN_READY",
      entityId: cycleId,
      link: "/client/nutrition",
    });
    return result;
  },

  /** MODIFY tạo một phiên bản NutritionGoal MỚI từ số liệu PT tự sửa — không
   * áp thẳng proposedChanges của AI (ví dụ trong spec: AI đề xuất 1900 kcal,
   * PT sửa thành 1950 kcal thì áp 1950, `triggeredBy: "PT"`, `createdByUserId`
   * là PT này). */
  async modifyNutritionRecommendation(
    ptUserId: string,
    clientUserId: string,
    cycleId: string,
    modifiedGoal: { calories: number; protein: number; carbs: number; fat: number },
    assessmentId?: string,
    note?: string,
  ) {
    await this.assertActivePtClientRelationship(ptUserId, clientUserId);
    const result = await trainingCycleService.ptReviewNutritionRecommendation(
      ptUserId,
      clientUserId,
      cycleId,
      "MODIFIED_BY_PT",
      { assessmentId, modifiedGoal, ptNote: note },
    );
    await this.recordPtNutritionAction(ptUserId, clientUserId, "MODIFY_NUTRITION_RECOMMENDATION", cycleId);
    await createPersistentNotification({
      userId: clientUserId,
      text: `PT của bạn đã điều chỉnh mục tiêu dinh dưỡng: ${modifiedGoal.calories} kcal, ${Math.round(modifiedGoal.protein)}g protein.`,
      eventType: "NUTRITION_PLAN_READY",
      entityId: cycleId,
      link: "/client/nutrition",
    });
    return result;
  },

  /** Mô hình hóa diet break / giai đoạn duy trì — PT chủ động kích hoạt
   * (2026-09-07). Xem doc của trainingCycleService.triggerDietBreakRecommendation
   * để biết vì sao đây là một assessment PENDING mới thật sự (client vẫn xác
   * nhận được, PT không tự ghi đè) thay vì đường tắt qua Modify. */
  async triggerDietBreakRecommendation(ptUserId: string, clientUserId: string, cycleId: string, note?: string) {
    await this.assertActivePtClientRelationship(ptUserId, clientUserId);
    const result = await trainingCycleService.triggerDietBreakRecommendation(ptUserId, clientUserId, cycleId, note);
    await this.recordPtNutritionAction(ptUserId, clientUserId, "TRIGGER_DIET_BREAK_RECOMMENDATION", cycleId);
    await createPersistentNotification({
      userId: clientUserId,
      text: "PT của bạn vừa đề xuất một khoảng nghỉ diet break. Xem chi tiết và xác nhận.",
      eventType: "NUTRITION_PLAN_READY",
      entityId: cycleId,
      link: "/client/workout",
    });
    return result;
  },

  // Ghi CoachClientActionAudit cho thao tác dinh dưỡng của PT; lỗi ghi chỉ log, không làm hỏng thao tác chính đã xong.
  async recordPtNutritionAction(ptUserId: string, clientUserId: string, action: string, cycleId: string) {
    try {
      await prisma.coachClientActionAudit.create({
        data: { ptUserId, clientUserId, action, metadata: { cycleId } as any },
      });
    } catch (err) {
      logger.warn({ err: (err as Error).message, ptUserId, clientUserId }, "[coach] PT nutrition action audit write failed");
    }
  },

  /** Tạo WorkoutProgram thủ công trực tiếp cho client (dùng nguyên
   * workoutService.createManualProgram: cùng validation, cùng cách sinh lịch từ
   * startDate/selectedWeekdays/repeatWeeks — khác luồng tự phục vụ của client
   * chỉ ở cổng phân quyền và dòng audit). Một lần gọi đã đủ cho yêu cầu "gán
   * với ngày bắt đầu/độ dài cycle/ngày tập/ghi chú" của spec, vì
   * createManualProgram vừa tạo program VỪA sinh các dòng WorkoutSchedule. */
  async createAndAssignPlan(ptUserId: string, clientUserId: string, input: CreateManualProgramDto) {
    await this.assertActivePtClientRelationship(ptUserId, clientUserId);

    // createManualProgram (workout.service.ts) trả về
    // {success, message, createdProgramId, program: <record>, ...} —
    // KHÔNG phải bản thân record program.
    const result = await workoutService.createManualProgram(clientUserId, input);

    try {
      await prisma.coachClientActionAudit.create({
        data: {
          ptUserId,
          clientUserId,
          action: "CREATE_AND_ASSIGN_PLAN",
          metadata: { programId: result.createdProgramId, planName: input.name } as any,
        },
      });
    } catch (err) {
      logger.warn({ err: (err as Error).message, ptUserId, clientUserId }, "[coach] plan-assignment audit write failed");
    }

    // Roadmap P4.1 "Notifications/reminders" (§27) — thông báo "plan update".
    // Best-effort (xem doc của createPersistentNotification) — không chặn việc
    // gán kế hoạch ở trên, vì lúc này nó đã thành công.
    void createPersistentNotification({
      userId: clientUserId,
      text: `PT của bạn vừa gán chương trình tập luyện mới: ${input.name}`,
      eventType: "TRAINING_PLAN_UPDATED",
      entityId: result.createdProgramId,
      link: "/client/workout",
    });

    return result;
  },

  /** Phase 7 của docs/SESSION_FEEDBACK_AND_PT_PLAN_AUDIT.md — chỉ là BẢN NHÁP
   * của AI. Không tạo WorkoutProgram/WorkoutSchedule, không đụng tới việc gán:
   * PT vẫn phải gọi createAndAssignPlan ở trên (hoặc sửa nháp trước) mới gán
   * được gì. Luôn ghi một dòng PlanGenerationAudit dù lời gọi AI thành công
   * hay không, để "đã gợi ý gì" luôn kiểm tra lại được kể cả khi dùng fallback. */
  async generatePlanDraft(
    ptUserId: string,
    clientUserId: string,
    input: { ptNotes?: string; daysPerWeek: number; durationWeeks: number },
  ) {
    await this.assertActivePtClientRelationship(ptUserId, clientUserId);

    const profile = await fetchUserProfile(clientUserId);
    const experienceLevel = (profile?.experienceLevel ?? "UNKNOWN") as
      | "BEGINNER"
      | "INTERMEDIATE"
      | "ADVANCED"
      | "UNKNOWN";
    const injuries = profile?.injuries ?? [];

    let activeCycle: Awaited<ReturnType<typeof trainingCycleService.getActiveCycle>> | null = null;
    try {
      activeCycle = await trainingCycleService.getActiveCycle(clientUserId);
    } catch (err: any) {
      if (err?.status !== 404) throw err;
    }
    let cycleFeedbackSummary: Record<string, unknown> | undefined;
    let priorDecisions: string[] = [];
    if (activeCycle) {
      cycleFeedbackSummary = (await cycleFeedbackAggregator.computeAndPersist(activeCycle.cycle.id)) as any;
      priorDecisions = await trainingCycleService.getPriorCycleDecisions(clientUserId, activeCycle.cycle.id);
    }

    // Đọc thẳng DB (service này nằm trong fitness-service nên không cần đi vòng
    // qua endpoint HTTP /internal/exercises/for-ai-plans vốn dành cho service KHÁC gọi).
    // Giới hạn 300 bài, xáo trộn (Fisher-Yates) rồi lấy 200 để prompt không quá dài
    // và có đa dạng — cùng lý do với bước shuffleInPlace của endpoint đó
    // (internal.controller.ts). AI chỉ được chọn trong allowedExercises (grounding theo Exercise.id).
    const catalogSample = await prisma.exercise.findMany({
      take: 300,
      select: { id: true, exerciseName: true, bodyPart: true, typeOfActivity: true, typeOfEquipment: true, muscleGroupsActivated: true },
    });
    for (let i = catalogSample.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [catalogSample[i], catalogSample[j]] = [catalogSample[j], catalogSample[i]];
    }
    const allowedExercises = catalogSample.slice(0, 200);

    const requestPayload = {
      userId: ptUserId,
      client: { experienceLevel, competesInSport: profile?.competesInSport === true, goal: profile?.goal ?? null, injuries },
      cycleFeedbackSummary,
      priorDecisions,
      ptNotes: input.ptNotes,
      durationWeeks: input.durationWeeks,
      daysPerWeek: input.daysPerWeek,
      allowedExercises,
    };

    // generateClientPlanDraftSafe trả null khi gọi AI lỗi => dùng nháp rỗng kèm cảnh báo (nêu chấn thương nếu có).
    const aiResult = await generateClientPlanDraftSafe(ptUserId, requestPayload);
    const draft = aiResult ?? {
      days: [],
      dataGaps: ["Không thể kết nối tới dịch vụ AI lúc này."],
      warnings: injuries.length > 0 ? [`Khách hàng có báo cáo chấn thương: ${injuries.join(", ")} — cân nhắc kỹ khi tự chọn bài tập.`] : [],
      summaryForPt: "Không thể tạo bản nháp tự động lúc này. Vui lòng tạo kế hoạch thủ công bên dưới.",
    };

    try {
      await prisma.planGenerationAudit.create({
        data: {
          ptUserId,
          clientUserId,
          ptNotes: input.ptNotes ?? null,
          requestSnapshot: requestPayload as any,
          draftDays: draft.days as any,
          dataGaps: draft.dataGaps as any,
          warnings: draft.warnings as any,
        },
      });
    } catch (err) {
      logger.warn({ err: (err as Error).message, ptUserId, clientUserId }, "[coach] plan-generation audit write failed");
    }

    // Đổi exercise id -> tên hiển thị cho form nháp có thể sửa ở frontend
    // (output AI chỉ mang id, đúng quy tắc grounding).
    const nameById = new Map(allowedExercises.map((e) => [e.id, e.exerciseName]));
    const daysWithNames = draft.days.map((day) => ({
      ...day,
      exercises: day.exercises.map((ex) => ({ ...ex, exerciseName: nameById.get(ex.exerciseId) ?? ex.exerciseId })),
    }));

    return { ...draft, days: daysWithNames };
  },

  // ── Tích hợp FitnessRoadmap có PT hỗ trợ (Phase E) ──────────────────
  // Dùng đúng cùng cách kiểm tra quan hệ như mọi thao tác PT khác trong file
  // (mỗi request, fail-closed) và đúng fitnessRoadmapService mà route roadmap
  // của client gọi — không có logic roadmap riêng cho PT. PT không bao giờ có
  // quyền ghi lên các bước vòng đời của roadmap (activate/advance/rebuild/
  // archive hoàn toàn do client tự làm); PT chỉ được xem roadmap hiện tại của
  // client và tạo một bản DRAFT mới cho client xem lại sau, gắn
  // createdByRole="PT" — chỉ client quyết định kích hoạt, giống một bản
  // nháp AI mà chỉ client quyết định chấp nhận.

  // Trả CẢ roadmap ACTIVE hiện tại LẪN bản DRAFT đang chờ (chưa kích hoạt) nếu
  // có — một lần gọi, không phải hai route chồng nhau. Thiếu cái này PT không
  // phân biệt được "client chưa có roadmap" với "client đã có một bản nháp
  // đang chờ họ xem", và có thể đề nghị tạo thêm bản nháp thừa (createDraftRoadmap
  // vốn đã chặn bằng chính sách một draft chờ duyệt, nhưng hiển thị luôn bản
  // đang có là UX đúng chứ không chỉ là lớp an toàn).
  async getClientRoadmap(ptUserId: string, clientUserId: string) {
    await this.assertActivePtClientRelationship(ptUserId, clientUserId);

    async function fetchOrNull(fn: () => Promise<unknown>) {
      try {
        return await fn();
      } catch (err: any) {
        if (err?.status === 404) return null; // trạng thái "chưa có" bình thường, không phải lỗi
        throw err;
      }
    }

    const [activeRoadmap, pendingDraft] = await Promise.all([
      fetchOrNull(() => fitnessRoadmapService.getCurrentRoadmap(clientUserId)),
      fetchOrNull(() => fitnessRoadmapService.getCurrentDraftRoadmap(clientUserId)),
    ]);
    return { activeRoadmap, pendingDraft };
  },

  async createRoadmapDraftForClient(ptUserId: string, clientUserId: string, input: CreateFitnessRoadmapInput) {
    await this.assertActivePtClientRelationship(ptUserId, clientUserId);
    return fitnessRoadmapService.createDraftRoadmap(clientUserId, input, "PT");
  },

  /** §23/§32 — xu hướng InBody/số đo của client, chỉ tải khi PT mở tab
   * Progress (không gộp vào getClientSummary để lời gọi Overview luôn nhẹ).
   * Dùng đúng fetchInBodyHistory mà phần tính baseline TrainingCycle của
   * client đang gọi — không có đường đọc InBody thứ hai, không thêm wiring
   * cross-service. Kiểm lại quan hệ ACTIVE (cùng cổng với mọi bề mặt coaching
   * khác trong file này). Lưu ý: route GET /inbody/client/:clientUserId của
   * user-service (inbodyService.getClientHistory) cũng chỉ chấp nhận hợp đồng
   * ACTIVE, không có nhánh "completed".
   * Chống lấy thừa dữ liệu: chỉ trả 4 field (date, weight, bodyFatPct,
   * muscleMass) của tối đa 8 bản ghi gần nhất — không trả toàn bộ lịch sử thô,
   * ảnh hay thông tin hồ sơ riêng tư khác. Ghi audit VIEW_CLIENT_PROGRESS. */
  async getClientProgress(ptUserId: string, clientUserId: string) {
    await this.assertActivePtClientRelationship(ptUserId, clientUserId);

    const history = await fetchInBodyHistory(clientUserId);
    const sorted = [...history].sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
    const recent = sorted.slice(0, 8).map((e) => ({
      date: e.date,
      weight: e.weight,
      bodyFatPct: e.bodyFatPct,
      muscleMass: e.muscleMass,
    }));

    try {
      await prisma.coachClientActionAudit.create({
        data: { ptUserId, clientUserId, action: "VIEW_CLIENT_PROGRESS", metadata: { entryCount: recent.length } as any },
      });
    } catch (err) {
      logger.warn({ err: (err as Error).message, ptUserId, clientUserId }, "[coach] client-progress audit write failed");
    }

    return {
      latest: recent[0] ?? null,
      recent,
    };
  },

  /** PT xem (chỉ đọc) các dòng WorkoutSchedule thật của client. Tách khỏi
   * endpoint /workouts/schedules của client vì người gọi là PT chứ không phải
   * chủ lịch; mỗi lần gọi đều qua check hợp đồng ACTIVE mới và được ghi audit. */
  async getClientWorkoutSchedules(
    ptUserId: string,
    clientUserId: string,
    params: { limit?: number; startDate?: string; endDate?: string } = {},
  ) {
    await this.assertActivePtClientRelationship(ptUserId, clientUserId);
    const schedules = await workoutService.listSchedules(clientUserId, params);

    try {
      await prisma.coachClientActionAudit.create({
        data: {
          ptUserId,
          clientUserId,
          action: "VIEW_CLIENT_WORKOUT_SCHEDULES",
          metadata: { count: schedules.length, startDate: params.startDate ?? null, endDate: params.endDate ?? null } as any,
        },
      });
    } catch (err) {
      logger.warn({ err: (err as Error).message, ptUserId, clientUserId }, "[coach] client-workout-schedules audit write failed");
    }

    return schedules;
  },

  async approveTrainingRecommendation(ptUserId: string, clientUserId: string, cycleId: string, assessmentId?: string) {
    await this.assertActivePtClientRelationship(ptUserId, clientUserId);
    const result = await trainingCycleService.acceptRecommendation(cycleId, clientUserId, assessmentId);
    try {
      await prisma.coachClientActionAudit.create({
        data: { ptUserId, clientUserId, action: "APPROVE_TRAINING_RECOMMENDATION", metadata: { cycleId, assessmentId: assessmentId ?? null } as any },
      });
    } catch (err) {
      logger.warn({ err: (err as Error).message, ptUserId, clientUserId }, "[coach] PT training approve audit write failed");
    }
    await createPersistentNotification({
      userId: clientUserId,
      text: "PT của bạn đã duyệt đề xuất điều chỉnh tập luyện của AI.",
      eventType: "TRAINING_PLAN_UPDATED",
      entityId: cycleId,
      link: "/client/workout",
    });
    return result;
  },

  async rejectTrainingRecommendation(ptUserId: string, clientUserId: string, cycleId: string, assessmentId?: string) {
    await this.assertActivePtClientRelationship(ptUserId, clientUserId);
    const result = await trainingCycleService.rejectRecommendation(cycleId, clientUserId, assessmentId);
    try {
      await prisma.coachClientActionAudit.create({
        data: { ptUserId, clientUserId, action: "REJECT_TRAINING_RECOMMENDATION", metadata: { cycleId, assessmentId: assessmentId ?? null } as any },
      });
    } catch (err) {
      logger.warn({ err: (err as Error).message, ptUserId, clientUserId }, "[coach] PT training reject audit write failed");
    }
    await createPersistentNotification({
      userId: clientUserId,
      text: "PT của bạn đã từ chối đề xuất điều chỉnh tập luyện của AI. Kế hoạch hiện tại được giữ nguyên.",
      eventType: "TRAINING_PLAN_UPDATED",
      entityId: cycleId,
      link: "/client/workout",
    });
    return result;
  },
};
