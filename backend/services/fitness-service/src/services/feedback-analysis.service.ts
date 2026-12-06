/**
 * Phase 4 của docs/SESSION_FEEDBACK_AND_PT_PLAN_AUDIT.md — điều phối CycleFeedbackSummary tất định
 * (cycle-feedback-aggregator.ts) vào một lời gọi diễn giải AI (ai-service POST /ai/analyze-feedback), rồi
 * lưu kết quả thành một dòng audit. Chỉ mang tính tư vấn: không gì ở đây quyết định bất cứ điều gì — Phase 5
 * nối `recommendedDecisionInfluence` vào Decision Engine như một tín hiệu trong nhiều tín hiệu, và quyết định
 * của chính engine (không phải phân tích này) luôn là cuối cùng.
 */
import { prisma } from "../repositories/prisma";
import { logger } from "@gym-coach/shared";
import { fetchUserProfile } from "../clients/user.client";
import { analyzeFeedbackSafe, type AnalyzeFeedbackResult } from "../clients/ai.client";
import { cycleFeedbackAggregator } from "./cycle-feedback-aggregator";

export const feedbackAnalysisService = {
  /** Đã kiểm tra quyền sở hữu (qua lần tra cứu cycle bên dưới), tính/làm mới tóm tắt
     * feedback theo luật của cycle, gọi diễn giải AI, và lưu một dòng audit bất kể lời gọi LLM có
     * thành công không (đường dự phòng vẫn cho kết quả thật sự hữu ích, thận trọng — xem
     * feedback-analysis.service.ts bên ai-service). */
  async analyzeCycleFeedback(cycleId: string, userId: string): Promise<AnalyzeFeedbackResult & { auditId: string }> {
    const cycle = await prisma.trainingCycle.findFirst({ where: { id: cycleId, userId } });
    if (!cycle) throw { status: 404, message: "Training cycle not found" };

    const summary = await cycleFeedbackAggregator.computeAndPersist(cycleId);

    const profile = await fetchUserProfile(userId);
    const experienceLevel = (profile?.experienceLevel ?? "UNKNOWN") as
      | "BEGINNER"
      | "INTERMEDIATE"
      | "ADVANCED"
      | "UNKNOWN";
    const competesInSport = profile?.competesInSport === true;

    // Assessment hoàn thành mới nhất, nếu có — cho AI ngữ cảnh computedMetrics/quyết định
    // thật để đối chiếu các lời phàn nàn, mà không buộc chạy Decision Engine mới chỉ cho lời gọi này.
    const latestAssessment = await prisma.cycleAssessment.findFirst({
      where: { cycleId, status: "COMPLETED" },
      orderBy: { assessmentVersion: "desc" },
    });

    const aiResult = await analyzeFeedbackSafe(userId, {
      userId,
      cycle: {
        name: cycle.name,
        goalType: cycle.goal,
        experienceLevel,
        competesInSport,
      },
      cycleFeedbackSummary: summary,
      computedMetrics: latestAssessment?.computedMetrics ?? undefined,
      currentDecision: latestAssessment
        ? { value: latestAssessment.decision as any, reasonCodes: (latestAssessment.reasonCodes as any) ?? [] }
        : undefined,
    });

    // ai-service không tới được/lỗi hoàn toàn (không phải "LLM trả JSON hỏng, dùng dự
    // phòng nội bộ của nó" — trường hợp đó vẫn trả kết quả ở đây với usedFallback=true). Trường hợp
    // null ngoài cùng này vẫn cần một kết quả an toàn, thận trọng thay vì throw, khớp quy tắc
    // "không bao giờ để sự cố AI làm hỏng một luồng người dùng thật" của codebase này.
    const result: AnalyzeFeedbackResult =
      aiResult ?? {
        feedbackInterpretation:
          "Không thể kết nối tới dịch vụ phân tích AI lúc này — dưới đây là số liệu đã tính trực tiếp từ phản hồi của bạn.",
        sentiment: (summary.feedbackSentimentByRules as AnalyzeFeedbackResult["sentiment"]) ?? "insufficient_feedback",
        complaintValidity: summary.feedbackSubmittedCount < 2 ? "insufficient_data" : "partially_supported",
        complaintCategories: [],
        suggestedImprovementAreas: [],
        riskFlags: [...(summary.safetyFlags as string[])],
        recommendedDecisionInfluence: "none",
        explanationForUser: "Chưa thể phân tích chi tiết lúc này. Phản hồi của bạn đã được ghi nhận.",
        explanationForCoach: "ai-service unreachable — analyze-feedback call failed entirely.",
        citations: [],
        usedFallback: true,
      };

    if (aiResult === null) {
      logger.warn({ userId, cycleId }, "[feedback-analysis] analyze-feedback call failed entirely — using local conservative fallback");
    }

    const audit = await prisma.cycleFeedbackAnalysisAudit.create({
      data: {
        userId,
        cycleId,
        cycleFeedbackSummarySnapshot: summary as any,
        feedbackInterpretation: result.feedbackInterpretation,
        sentiment: result.sentiment,
        complaintValidity: result.complaintValidity,
        complaintCategories: result.complaintCategories as any,
        suggestedImprovementAreas: result.suggestedImprovementAreas as any,
        riskFlags: result.riskFlags as any,
        recommendedDecisionInfluence: result.recommendedDecisionInfluence,
        explanationForUser: result.explanationForUser,
        explanationForCoach: result.explanationForCoach,
        aiFallback: result.usedFallback,
      },
    });

    return { ...result, auditId: audit.id };
  },

  /** Phân tích gần nhất của một cycle, nếu từng chạy — KHÔNG kích hoạt một lời gọi AI mới (đó là
     * analyzeCycleFeedback ở trên, tường minh). */
  async getLatestFeedbackAnalysis(cycleId: string, userId: string) {
    const cycle = await prisma.trainingCycle.findFirst({ where: { id: cycleId, userId } });
    if (!cycle) throw { status: 404, message: "Training cycle not found" };
    return prisma.cycleFeedbackAnalysisAudit.findFirst({
      where: { cycleId },
      orderBy: { createdAt: "desc" },
    });
  },
};
