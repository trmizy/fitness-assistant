// Decision Engine tất định cho một TrainingCycle: từ metrics của cycle ra quyết định CycleAssessment
// (KEEP/PROGRESS/ADJUST/DELOAD/REBUILD, hoặc INSUFFICIENT_DATA khi thiếu dữ liệu). Hàm thuần, không I/O, không LLM;
// LLM (ai-service) chỉ giải thích kết quả, không đổi quyết định. Mọi ngưỡng lấy từ cycleThresholds (cycle-thresholds.config.ts).
import { cycleThresholds } from "../config/cycle-thresholds.config";
import type { CycleMetricsResult } from "./cycle-metrics.engine";
import type { CycleFeedbackSummaryResult } from "./cycle-feedback-aggregator";

export type CycleDecision = "KEEP" | "PROGRESS" | "ADJUST" | "DELOAD" | "REBUILD" | "INSUFFICIENT_DATA";
export type ActionScope = "none" | "minor_adjustment" | "deload" | "full_rebuild";
export type DecisionInfluence = "none" | "minor_adjust" | "adjust" | "deload" | "rebuild_consideration";

export interface SafetyFlag {
  code: string;
  severity: "warning" | "critical";
  message: string;
}

export interface DecisionEngineResult {
  decision: CycleDecision;
  confidenceScore: number; // 0-1
  reasonCodes: string[];
  supportingMetrics: Record<string, unknown>;
  conflictingSignals: string[];
  safetyFlags: SafetyFlag[];
  recommendedActionScope: ActionScope;
  /** Phase 5 của docs/SESSION_FEEDBACK_AND_PT_PLAN_AUDIT.md — true chỉ khi
     * feedbackSignals có mặt, qua cổng chất lượng dữ liệu, và ít nhất một luật
     * feedback thật sự làm đổi decision/scope/reasonCodes so với kết quả của engine
     * chỉ dùng metrics. */
  feedbackInfluenceApplied: boolean;
  /** Tóm tắt mang tính tham khảo về mức feedback làm đổi quyết định, cho
     * RecommendationAudit — luôn là "none" khi feedbackInfluenceApplied là false.
     * Không bao giờ là quyết định "rebuild_consideration" thật (chỉ feedback thì
     * không kích hoạt REBUILD — xem applyFeedbackInfluence). */
  decisionInfluenceFromFeedback: DecisionInfluence;
}

/** Góc nhìn tối giản, tách rời của AnalyzeFeedbackOutput bên ai-service — file
 * engine này không có phụ thuộc HTTP/DB và phải giữ như vậy, nên chỉ khai báo
 * các field mà các luật bên dưới thật sự đọc thay vì import kiểu kết quả đầy đủ
 * của ai.client.ts. */
export interface AiFeedbackAnalysisSignal {
  complaintValidity: "supported_by_data" | "partially_supported" | "not_supported" | "insufficient_data";
  recommendedDecisionInfluence: DecisionInfluence;
  complaintCategories: string[];
  riskFlags: string[];
}

export interface FeedbackSignalsInput {
  /** Bản tóm tắt tất định tính bằng luật (cycle-feedback-aggregator.ts) — nguồn
     * chuẩn chính cho các luật theo feedback bên dưới. */
  cycleFeedbackSummary: CycleFeedbackSummaryResult;
  /** Tùy chọn — khi vắng, các luật chỉ dùng ngưỡng tỉ lệ đa số theo luật thay vì
     * cổng complaintValidity của AI (vẫn thận trọng, chỉ thiếu bước đối chiếu của AI). */
  aiFeedbackAnalysis?: AiFeedbackAnalysisSignal;
}

export type ExperienceLevel = "BEGINNER" | "INTERMEDIATE" | "ADVANCED" | "UNKNOWN";

export interface DecisionEngineInput {
  cycleDurationDays: number;
  completedSessions: number;
  metrics: CycleMetricsResult;
  /** Quyết định của các cycle trước (mới nhất trước) trong dòng cycle của người
     * dùng — chỉ dùng cho luật REBUILD "hai cycle liên tiếp không đạt mục tiêu". */
  priorCycleDecisions?: CycleDecision[];
  /** Caller đặt khi mục tiêu/thiết bị/ngày tập đã khai báo của người dùng đổi so
     * với cycle trước — một điều kiện kích hoạt REBUILD mà engine không tự suy ra
     * được từ metrics. */
  goalOrContextChangedSincePriorCycle?: boolean;
  /** Trình độ tập, từ UserProfile.experienceLevel. UNKNOWN/vắng được coi y hệt
     * BEGINNER xuyên suốt engine — không bao giờ tự nâng thành INTERMEDIATE (xem
     * docs/USER_LEVEL_PERSONALIZATION_PLAN.md §0). */
  experienceLevel?: ExperienceLevel;
  /** UserProfile.competesInSport — "chuyên nghiệp/thi đấu" được mô hình hóa là
     * ADVANCED + cờ này, không phải giá trị experienceLevel thứ 5 (mô hình tiến
     * triển của ACSM chỉ phân biệt 3 trình độ; xem plan doc §0). Chỉ có tác dụng
     * khi experienceLevel là ADVANCED. */
  competesInSport?: boolean;
  /** Phase 5 của docs/SESSION_FEEDBACK_AND_PT_PLAN_AUDIT.md — tùy chọn và tương
     * thích ngược hoàn toàn: bỏ field này thì output y hệt trước khi có nó (xem
     * applyFeedbackInfluence). */
  feedbackSignals?: FeedbackSignalsInput;
}

/** Cờ an toàn về đau/chấn thương — tất định, đánh giá độc lập và TRƯỚC logic
 * quyết định bên dưới, nên tín hiệu đau cao luôn chặn các đề xuất tăng tải bất
 * kể các tín hiệu khác mạnh đến đâu. Không phải chẩn đoán — chỉ gắn cờ và chuyển
 * sang chuyên gia, theo spec §10. */
function evaluateSafetyFlags(metrics: CycleMetricsResult): SafetyFlag[] {
  const t = cycleThresholds.assessment;
  const flags: SafetyFlag[] = [];

  if (metrics.averagePainScore != null && metrics.averagePainScore >= t.highPainScore) {
    flags.push({
      code: "HIGH_PAIN_SCORE",
      severity: "critical",
      message: `Average reported pain score (${metrics.averagePainScore}/10) is at or above the high-pain threshold (${t.highPainScore}). Do not increase load; recommend stopping any exercise that reproduces the pain and consulting a qualified medical/physio professional before continuing.`,
    });
  } else if (metrics.painTrend?.direction === "up") {
    flags.push({
      code: "RISING_PAIN_TREND",
      severity: "warning",
      message: "Reported pain has been trending upward across the cycle. Do not increase load on affected movements; monitor closely.",
    });
  }

  // Hiệu suất tụt mạnh KẾT HỢP trạng thái cơ thể bất thường (không phải một mình
  // bên nào) — spec nói rõ một thay đổi InBody đơn lẻ không được tự kích hoạt cảnh
  // báo kiểu y khoa. Tụt mạnh = điểm goal/strength < 0.2; mệt mỏi cao = fatigueScore >= 0.75.
  const sharpDecline =
    (metrics.goalProgressScore != null && metrics.goalProgressScore < 0.2) ||
    (metrics.strengthProgressScore != null && metrics.strengthProgressScore < 0.2);
  if (sharpDecline && metrics.fatigueScore != null && metrics.fatigueScore >= 0.75) {
    flags.push({
      code: "SHARP_PERFORMANCE_DROP_WITH_HIGH_FATIGUE",
      severity: "warning",
      message: "Performance dropped sharply alongside a high fatigue signal. This combination warrants a deload and, if it persists, a check-in with a coach or medical professional — not a diagnosis of the cause.",
    });
  }

  return flags;
}

interface Gate {
  fires: boolean;
  reasonCode: string;
}

/** Các cổng INSUFFICIENT_DATA — kiểm tra đầu tiên; cổng nào kích hoạt cũng làm
 * dừng phần logic quyết định còn lại. Mỗi điều kiện khớp nguyên văn spec §5. */
function evaluateInsufficientDataGates(input: DecisionEngineInput, isProfessional: boolean): Gate[] {
  const t = cycleThresholds.assessment;
  const { metrics } = input;
  return [
    { fires: input.cycleDurationDays < t.minimumCycleDays, reasonCode: "CYCLE_TOO_SHORT" },
    { fires: input.completedSessions < t.minimumCompletedSessions, reasonCode: "TOO_FEW_COMPLETED_SESSIONS" },
    { fires: metrics.adherenceRate < t.minimumAdherenceRate, reasonCode: "ADHERENCE_TOO_LOW_TO_JUDGE_PROGRAM" },
    {
      fires: !metrics.inBodyQuality.hasSufficientData && metrics.goalProgressScore == null,
      reasonCode: "INSUFFICIENT_COMPARABLE_DATA",
    },
    {
      fires: metrics.inBodyQuality.outlierFlags.length > 0 && metrics.inBodyQuality.comparableRecordCount === 0,
      reasonCode: "TOO_MANY_DATA_ERRORS_OR_OUTLIERS",
    },
    // Vận động viên chuyên nghiệp/thi đấu trả giá thật cao hơn cho một nhận định
    // định lượng sai — đòi chuẩn chất lượng dữ liệu cao hơn người tập ADVANCED
    // giải trí trước khi cho bất kỳ quyết định tự tin nào đi qua
    // (docs/USER_LEVEL_PERSONALIZATION_PLAN.md §D).
    {
      fires: isProfessional && metrics.dataQualityScore < t.professionalMinimumDataQualityScore,
      reasonCode: "PROFESSIONAL_REQUIRES_HIGHER_DATA_QUALITY",
    },
  ];
}

/** Điểm tiến bộ tổng hợp có trọng số, trong khoảng -1..1. Cố ý kết hợp nhiều tín
 * hiệu độc lập (theo spec §5 "không dùng một rule đơn lẻ") thay vì rẽ nhánh theo một
 * metric duy nhất. Trọng số: goal 2, strength 1.5, consistency 1, volume trend 0.75,
 * volume slope 0.75, PR mới 0.5, dinh dưỡng 1; tín hiệu thiếu dữ liệu bị bỏ qua. */
function computeProgressScore(metrics: CycleMetricsResult): {
  score: number;
  conflictingSignals: string[];
} {
  const signals: Array<{ name: string; value: number | null; weight: number }> = [
    { name: "goalProgressScore", value: metrics.goalProgressScore, weight: 2 },
    { name: "strengthProgressScore", value: metrics.strengthProgressScore, weight: 1.5 },
    { name: "performanceConsistencyScore", value: metrics.performanceConsistencyScore, weight: 1 },
    {
      name: "volumeTrend",
      value: metrics.volumeTrendPercent == null ? null : Math.max(0, Math.min(1, 0.5 + metrics.volumeTrendPercent / 40)),
      weight: 0.75,
    },
    // Độ dốc volume theo hồi quy trên mọi tuần có dữ liệu (không bị một tuần cuối
    // nhiễu kéo lệch như volumeTrend ngây thơ đầu-so-cuối ở trên) — một tín hiệu
    // riêng, bổ sung chứ không thay thế, vì việc hai cái đôi khi lệch nhau tự nó
    // là thông tin audit có ích (hiện ra qua conflictingSignals bên dưới).
    {
      name: "volumeProgressionSlope",
      value: metrics.volumeProgressionSlope == null ? null : Math.max(0, Math.min(1, 0.5 + metrics.volumeProgressionSlope / 40)),
      weight: 0.75,
    },
    { name: "newPRs", value: metrics.newPRs.length > 0 ? 1 : 0.5, weight: 0.5 },
    // Nhất quán dinh dưỡng — đã được computeNutritionConsistencyScore quy về 0..1.
    // Người dùng liên tục không đạt mục tiêu dinh dưỡng là tín hiệu thật cho lý do
    // tiến bộ có thể đang chững, độc lập với các metric phía tập luyện.
    { name: "nutritionConsistencyScore", value: metrics.nutritionConsistencyScore, weight: 1 },
  ];

  const withData = signals.filter((s) => s.value != null) as Array<{ name: string; value: number; weight: number }>;
  if (withData.length === 0) return { score: 0, conflictingSignals: [] };

  let weightedSum = 0;
  let totalWeight = 0;
  for (const s of withData) {
    weightedSum += (s.value - 0.5) * 2 * s.weight; // rescale 0..1 -> -1..1
    totalWeight += s.weight;
  }
  const score = weightedSum / totalWeight;

  // Tín hiệu mâu thuẫn: hai tín hiệu có trọng số kéo ngược chiều nhau một khoảng
  // lớn (một cái rất dương >= 0.7, một cái rất âm <= 0.3) — được nêu ra để audit
  // dù vẫn được tính vào trung bình.
  const conflictingSignals: string[] = [];
  const positive = withData.filter((s) => s.value >= 0.7);
  const negative = withData.filter((s) => s.value <= 0.3);
  for (const p of positive) {
    for (const n of negative) {
      conflictingSignals.push(`${p.name} is positive (${p.value.toFixed(2)}) while ${n.name} is negative (${n.value.toFixed(2)})`);
    }
  }

  return { score, conflictingSignals };
}

// Hai cycle liên tiếp gần nhất đều thuộc nhóm "không đạt" (ADJUST hoặc DELOAD) — điều kiện của luật REBUILD.
function hasTwoConsecutiveMissedCycles(priorDecisions: CycleDecision[] | undefined): boolean {
  if (!priorDecisions || priorDecisions.length < 2) return false;
  const missed: CycleDecision[] = ["ADJUST", "DELOAD"];
  return missed.includes(priorDecisions[0]) && missed.includes(priorDecisions[1]);
}

/** Logic quyết định gốc chỉ dùng metrics (không đổi từ trước Phase 5) — trả
 * mọi thứ trừ hai field audit về feedback, mà wrapper evaluateCycle bên dưới luôn
 * bổ sung qua applyFeedbackInfluence. Thứ tự ưu tiên: INSUFFICIENT_DATA -> DELOAD
 * -> REBUILD -> PROGRESS -> KEEP -> ADJUST (mặc định). */
function computeBaseDecision(
  input: DecisionEngineInput,
): Omit<DecisionEngineResult, "feedbackInfluenceApplied" | "decisionInfluenceFromFeedback"> {
  const { metrics } = input;
  const t = cycleThresholds.assessment;
  // UNKNOWN/vắng được đọc là BEGINNER về mặt an toàn xuyên suốt engine — không
  // bao giờ tự nâng thành INTERMEDIATE (plan doc §0).
  const experienceLevel = input.experienceLevel ?? "UNKNOWN";
  const isBeginner = experienceLevel === "BEGINNER" || experienceLevel === "UNKNOWN";
  const isAdvancedOrPro = experienceLevel === "ADVANCED";
  const isProfessional = isAdvancedOrPro && input.competesInSport === true;

  const safetyFlags = evaluateSafetyFlags(metrics);
  const hasCriticalSafetyFlag = safetyFlags.some((f) => f.severity === "critical");

  const gates = evaluateInsufficientDataGates(input, isProfessional);
  const firedGates = gates.filter((g) => g.fires);

  const supportingMetrics: Record<string, unknown> = {
    adherenceRate: metrics.adherenceRate,
    goalProgressScore: metrics.goalProgressScore,
    strengthProgressScore: metrics.strengthProgressScore,
    performanceConsistencyScore: metrics.performanceConsistencyScore,
    volumeTrendPercent: metrics.volumeTrendPercent,
    volumeProgressionSlope: metrics.volumeProgressionSlope,
    missedSessionCount: metrics.missedSessionCount,
    nutritionConsistencyScore: metrics.nutritionConsistencyScore,
    fatigueScore: metrics.fatigueScore,
    recoveryScore: metrics.recoveryScore,
    painTrend: metrics.painTrend,
    dataQualityScore: metrics.dataQualityScore,
    newPRsCount: metrics.newPRs.length,
    experienceLevel,
    competesInSport: input.competesInSport === true,
  };

  if (firedGates.length > 0) {
    return {
      decision: "INSUFFICIENT_DATA",
      confidenceScore: Math.round(metrics.dataQualityScore * 50) / 100, // capped low by definition
      reasonCodes: firedGates.map((g) => g.reasonCode),
      supportingMetrics,
      conflictingSignals: [],
      safetyFlags,
      recommendedActionScope: "none",
    };
  }

  const { score, conflictingSignals } = computeProgressScore(metrics);
  const reasonCodes: string[] = [];

  // DELOAD ưu tiên hơn các quyết định thuần theo hiệu suất — tín hiệu hồi phục
  // ghi đè một điểm số vốn tốt, theo spec §5. Ngưỡng theo trình độ (plan doc
  // §C/§D): người mới hiếm khi tích lũy đủ mệt mỏi thật để cần deload ở khối đầu,
  // nên đòi tín hiệu mạnh hơn mới kích hoạt; người nâng cao/chuyên nghiệp tập gần
  // với khả năng thật nên engine phản ứng sớm hơn. DELOAD khi (mệt mỏi cao hoặc
  // hồi phục kém hoặc có cờ an toàn nghiêm trọng) VÀ điểm tổng hợp < -0.15 VÀ
  // adherence đủ (để chắc là tụt thật chứ không chỉ bỏ buổi).
  const fatigueThreshold = isBeginner
    ? t.highFatigueScoreBeginner
    : isAdvancedOrPro
      ? t.highFatigueScoreAdvanced
      : t.highFatigueScoreDefault;
  const recoveryThreshold = isBeginner
    ? t.lowRecoveryScoreBeginner
    : isAdvancedOrPro
      ? t.lowRecoveryScoreAdvanced
      : t.lowRecoveryScoreDefault;
  const fatigued = metrics.fatigueScore != null && metrics.fatigueScore >= fatigueThreshold;
  const poorRecovery = metrics.recoveryScore != null && metrics.recoveryScore <= recoveryThreshold;
  const performanceDeclining = score < -0.15;
  if ((fatigued || poorRecovery || hasCriticalSafetyFlag) && performanceDeclining && metrics.adherenceRate >= cycleThresholds.assessment.minimumAdherenceRate) {
    reasonCodes.push("PERFORMANCE_DECLINE_WITH_ELEVATED_FATIGUE_OR_PAIN", "ADHERENCE_GOOD_SO_DECLINE_NOT_JUST_MISSED_SESSIONS");
    return {
      decision: "DELOAD",
      confidenceScore: Math.round(metrics.dataQualityScore * (0.7 + Math.abs(score) * 0.3) * 100) / 100,
      reasonCodes,
      supportingMetrics,
      conflictingSignals,
      safetyFlags,
      recommendedActionScope: "deload",
    };
  }

  // REBUILD — hai cycle liên tiếp không đạt (kèm điểm < 0.1) dù dữ liệu khá, hoặc
  // một thay đổi bối cảnh tường minh mà engine không suy ra được từ metrics.
  // Không bao giờ kích hoạt với người dùng BEGINNER/UNKNOWN: quyết định này vốn là
  // nhận định dựa trên lịch sử hai cycle gần nhất, mà người mới như vậy chưa tích
  // lũy đủ lịch sử cycle (plan doc §A: "REBUILD (chưa có 'chu kỳ trước' để so
  // sánh)") — thay đổi mục tiêu/bối cảnh tường minh vẫn đi vào ADJUST/KEEP bên
  // dưới, kết cục nhẹ và an toàn hơn cho nhóm này.
  if (
    !isBeginner &&
    ((hasTwoConsecutiveMissedCycles(input.priorCycleDecisions) && score < 0.1) ||
      input.goalOrContextChangedSincePriorCycle)
  ) {
    reasonCodes.push(
      input.goalOrContextChangedSincePriorCycle
        ? "GOAL_OR_CONTEXT_CHANGED"
        : "TWO_CONSECUTIVE_CYCLES_BELOW_TARGET_DESPITE_GOOD_DATA",
    );
    return {
      decision: "REBUILD",
      confidenceScore: Math.round(metrics.dataQualityScore * 0.8 * 100) / 100,
      reasonCodes,
      supportingMetrics,
      conflictingSignals,
      safetyFlags,
      recommendedActionScope: "full_rebuild",
    };
  }

  // PROGRESS — điểm tổng hợp mạnh VÀ còn dư địa để đẩy (RPE chưa kịch/đang tăng,
  // nếu không nghĩa là người dùng hết dư địa) và adherence đủ. Vận động viên
  // chuyên nghiệp/thi đấu đòi điểm cao hơn mới được gọi là "sẵn sàng đẩy thêm" —
  // một nhận định tiến tăng sai tốn kém hơn giữa giai đoạn chuẩn bị thi đấu so với
  // người tập giải trí (plan doc §D).
  const rpeHasHeadroom = metrics.rpeTrend !== "increasing";
  const progressScoreThreshold = isProfessional ? t.progressScoreThresholdProfessional : t.progressScoreThresholdDefault;
  if (score >= progressScoreThreshold && rpeHasHeadroom && metrics.adherenceRate >= cycleThresholds.assessment.minimumAdherenceRate) {
    reasonCodes.push("STRONG_COMPOSITE_PROGRESS_SCORE", "RPE_TREND_NOT_RISING_HEADROOM_AVAILABLE");
    if (isProfessional) reasonCodes.push("PROFESSIONAL_STRICTER_PROGRESS_BAR_MET");
    return {
      decision: "PROGRESS",
      confidenceScore: Math.round(metrics.dataQualityScore * (0.7 + score * 0.3) * 100) / 100,
      reasonCodes,
      supportingMetrics,
      conflictingSignals,
      safetyFlags,
      recommendedActionScope: "minor_adjustment",
    };
  }

  // KEEP — tiến bộ đều từ dương đến trung tính (điểm >= 0.05), không có gì cho thấy cần đổi.
  if (score >= 0.05) {
    reasonCodes.push("STEADY_PROGRESS_NO_PLATEAU_SIGNAL");
    return {
      decision: "KEEP",
      confidenceScore: Math.round(metrics.dataQualityScore * (0.6 + score * 0.3) * 100) / 100,
      reasonCodes,
      supportingMetrics,
      conflictingSignals,
      safetyFlags,
      recommendedActionScope: "none",
    };
  }

  // ADJUST — điểm tổng hợp kiểu chững lại nhưng adherence và dữ liệu tốt: nhóm
  // mặc định "có gì đó chưa hiệu quả, chỉnh nhẹ". Trường hợp điểm mơ hồ gần 0 kèm
  // tín hiệu mâu thuẫn thật cũng rơi vào đây — ADJUST (không phải KEEP hay đoán
  // mò sang PROGRESS/DELOAD) là mặc định thận trọng khi các tín hiệu bất đồng.
  reasonCodes.push(
    conflictingSignals.length > 0 ? "CONFLICTING_SIGNALS_DEFAULT_TO_ADJUST" : "PLATEAU_GOOD_ADHERENCE_MINOR_CHANGE_NEEDED",
  );
  return {
    decision: "ADJUST",
    confidenceScore: Math.round(metrics.dataQualityScore * (0.5 + (1 - Math.abs(score)) * 0.2) * 100) / 100,
    reasonCodes,
    supportingMetrics,
    conflictingSignals,
    safetyFlags,
    recommendedActionScope: "minor_adjustment",
  };
}

// Thứ bậc mức độ nghiêm trọng của quyết định, để feedback chỉ có thể LEO THANG (không hạ) một quyết định.
const DECISION_SEVERITY: Record<CycleDecision, number> = {
  INSUFFICIENT_DATA: -1, // not on the escalation ladder at all — feedback never pulls a cycle out of this
  KEEP: 0,
  PROGRESS: 1,
  ADJUST: 2,
  DELOAD: 3,
  REBUILD: 4,
};

// Phạm vi hành động tương ứng với một quyết định (DELOAD -> deload, REBUILD -> full_rebuild, PROGRESS/ADJUST -> minor_adjustment, còn lại none).
function scopeForDecision(decision: CycleDecision): ActionScope {
  switch (decision) {
    case "DELOAD":
      return "deload";
    case "REBUILD":
      return "full_rebuild";
    case "PROGRESS":
    case "ADJUST":
      return "minor_adjustment";
    default:
      return "none";
  }
}

/** Phase 5 của docs/SESSION_FEEDBACK_AND_PT_PLAN_AUDIT.md — feedback buổi tập
 * là một TÍN HIỆU mà Decision Engine cân nhắc cùng metrics, không bao giờ là một
 * quyết định độc lập. Mọi luật bên dưới chỉ LEO THANG mức thận trọng (hướng về
 * ADJUST/DELOAD) hoặc đẩy nhẹ một trường hợp kiểu chững lại/còn dư địa về phía
 * PROGRESS — không bao giờ tự sinh REBUILD (REBUILD vẫn chỉ thuộc luật hai
 * cycle liên tiếp/đổi mục tiêu phía metrics) và không ghi đè một DELOAD/REBUILD
 * vì an toàn mà engine gốc đã ra.
 *
 * Tương thích ngược hoàn toàn: khi input.feedbackSignals là undefined, hàm trả
 * `base` nguyên vẹn (feedbackInfluenceApplied=false, decisionInfluenceFromFeedback
 * ="none") — y hệt hành vi của engine trước khi hàm này tồn tại. */
function applyFeedbackInfluence(
  base: Omit<DecisionEngineResult, "feedbackInfluenceApplied" | "decisionInfluenceFromFeedback">,
  input: DecisionEngineInput,
): DecisionEngineResult {
  const unchanged: DecisionEngineResult = { ...base, feedbackInfluenceApplied: false, decisionInfluenceFromFeedback: "none" };

  const signals = input.feedbackSignals;
  if (!signals) return unchanged;
  const fb = signals.cycleFeedbackSummary;
  const ai = signals.aiFeedbackAnalysis;

  // Không để feedback kéo một cycle thiếu dữ liệu cơ bản vào một nhận định tự tin,
  // và không bác bỏ một quyết định chỉ-dùng-metrics vốn đã không có tín hiệu thật để dựa vào.
  if (base.decision === "INSUFFICIENT_DATA") return unchanged;

  const experienceLevel = input.experienceLevel ?? "UNKNOWN";
  const isBeginner = experienceLevel === "BEGINNER" || experienceLevel === "UNKNOWN";
  const isProfessional = experienceLevel === "ADVANCED" && input.competesInSport === true;

  const ft = cycleThresholds.feedback;
  const at = cycleThresholds.assessment;

  // "Thiếu feedback => không đổi mạnh" — dưới ngưỡng chất lượng dữ liệu này,
  // feedback (theo luật hoặc AI) không đủ tin cậy để làm đổi gì. Chuyên nghiệp đòi
  // ngưỡng cao hơn, khớp cổng phía metrics.
  const requiredDataQuality = isProfessional ? ft.professionalMinimumDataQualityScore : ft.minimumDataQualityScore;
  if (fb.dataQualityScore < requiredDataQuality) {
    if (fb.feedbackSubmittedCount > 0) {
      // Có feedback nhưng chưa đủ tin cậy — đáng ghi một mã lý do để audit minh bạch,
      // nhưng vẫn không đổi quyết định.
      return {
        ...base,
        reasonCodes: [...base.reasonCodes, "FEEDBACK_DATA_QUALITY_TOO_LOW_NO_INFLUENCE"],
        feedbackInfluenceApplied: false,
        decisionInfluenceFromFeedback: "none",
      };
    }
    return unchanged;
  }

  // complaintValidity của AI là not_supported/insufficient_data nghĩa là lời phàn
  // nàn mâu thuẫn hoặc không được dữ liệu thật xác nhận — theo spec, lời phàn nàn
  // của người dùng không bao giờ tự động được coi là đúng. Khi không có phân tích AI
  // nào, quay về chỉ tin các ngưỡng tỉ lệ đa số theo luật (vẫn là chuẩn xu hướng
  // thật, chỉ thiếu bước đối chiếu của AI với computedMetrics).
  const complaintSupported =
    !ai || ai.complaintValidity === "supported_by_data" || ai.complaintValidity === "partially_supported";

  const metrics = input.metrics;
  const tooHardComplaint =
    fb.feedbackSubmittedCount > 0 && fb.sessionsMarkedTooHard / fb.feedbackSubmittedCount >= ft.tooHardMajorityFraction;
  const tooEasyComplaint =
    fb.feedbackSubmittedCount > 0 && fb.sessionsMarkedTooEasy / fb.feedbackSubmittedCount >= ft.tooEasyMajorityFraction;
  const risingPain = metrics.painTrend?.direction === "up" || (fb.averagePain != null && fb.averagePain >= at.highPainScore);
  const severePain = fb.averagePain != null && fb.averagePain >= at.highPainScore + 2;
  const highRpe = metrics.rpeTrend === "increasing";
  const stableVolume = metrics.volumeTrendPercent == null || Math.abs(metrics.volumeTrendPercent) < 5;
  const equipmentComplaint =
    fb.equipmentMismatchFlags.length > 0 || (ai?.complaintCategories.includes("equipment_mismatch") ?? false);
  const boredom =
    fb.motivationOrBoredomFlags.includes("REPEATED_BOREDOM_REPORTS") ||
    (ai?.complaintCategories.includes("boredom_or_motivation") ?? false);
  const praiseButHighPain =
    fb.feedbackSentimentByRules === "positive" &&
    (risingPain || fb.safetyFlags.includes("HIGH_PAIN_REPORTED") || (ai?.riskFlags.includes("POSITIVE_FEEDBACK_BUT_HIGH_PAIN") ?? false));

  let decision: CycleDecision = base.decision;
  const reasonCodes = [...base.reasonCodes];
  const safetyFlags = [...base.safetyFlags];
  let influence: DecisionInfluence = "none";

  function escalateTo(next: CycleDecision, code: string, newInfluence: DecisionInfluence) {
    if (DECISION_SEVERITY[next] > DECISION_SEVERITY[decision]) {
      decision = next;
    }
    reasonCodes.push(code);
    // Giữ mức ảnh hưởng mạnh nhất đã thấy qua mọi luật kích hoạt, không chỉ luật
    // cuối — một luật nhẹ hơn đến sau (vd boredom) không được ghi đè luật mạnh hơn
    // đến trước (vd khen nhưng đau cao).
    const rank: Record<DecisionInfluence, number> = { none: 0, minor_adjust: 1, adjust: 2, deload: 3, rebuild_consideration: 4 };
    if (rank[newInfluence] > rank[influence]) influence = newInfluence;
  }

  // Luật 1 (ưu tiên cao nhất, an toàn) — cycle đọc là tích cực tổng thể nhưng có
  // tín hiệu đau thật thì không bao giờ được để ở KEEP/PROGRESS chỉ vì cảm xúc
  // chung là tốt. Đau nặng (>= ngưỡng + 2) => DELOAD, còn lại ADJUST.
  if (praiseButHighPain) {
    safetyFlags.push({
      code: "FEEDBACK_POSITIVE_SENTIMENT_BUT_HIGH_PAIN",
      severity: severePain ? "critical" : "warning",
      message:
        "Overall session feedback reads positive, but reported pain is high. Do not let positive sentiment override the pain signal — treat this like any other high-pain case.",
    });
    escalateTo(severePain ? "DELOAD" : "ADJUST", "FEEDBACK_PRAISE_BUT_HIGH_PAIN_SAFETY_OVERRIDE", severePain ? "deload" : "adjust");
  }

  // Luật 2 (an toàn) — "chê nặng" (too_hard) được đa số feedback xác nhận VÀ có
  // đau tăng và/hoặc xu hướng RPE tăng chứng thực (không chỉ lời phàn nàn chủ quan).
  // Cả đau lẫn RPE cùng tăng => DELOAD, một trong hai => ADJUST.
  if (tooHardComplaint && complaintSupported && (risingPain || highRpe)) {
    const bothSignals = risingPain && highRpe;
    escalateTo(
      bothSignals ? "DELOAD" : "ADJUST",
      "FEEDBACK_TOO_HARD_WITH_RISING_PAIN_OR_RPE",
      bothSignals ? "deload" : "adjust",
    );
  }

  // Luật 3 (vừa) — thiết bị không khớp là vấn đề chọn bài tập, không phải tải/volume;
  // đẩy về ADJUST để thay bài thay vì để nguyên kế hoạch, nhưng không bao giờ leo
  // thang vượt mức mà luật an toàn đã đặt.
  if (equipmentComplaint && complaintSupported) {
    escalateTo("ADJUST", "FEEDBACK_EQUIPMENT_MISMATCH_NEEDS_SUBSTITUTION", "minor_adjust");
  }

  // Luật 4 (tiến tăng) — "chê dễ" (too_easy) được đa số xác nhận, cùng dư địa thật
  // (adherence cao, RPE không tăng, volume ổn định) — chỉ từ nền KEEP/ADJUST
  // (không bao giờ hạ một quyết định PROGRESS/DELOAD/REBUILD đã mạnh hơn), và chỉ
  // khi chưa có luật an toàn nào ở trên kích hoạt trong cycle này. Chuyên nghiệp
  // đòi mức hợp lệ nghiêm nhất của AI; người mới đòi thêm biên adherence.
  const safetyRuleFired = praiseButHighPain || (tooHardComplaint && complaintSupported && (risingPain || highRpe));
  const requiredAdherence = at.minimumAdherenceRate + (isBeginner ? ft.beginnerProgressExtraAdherence : 0);
  const professionalGateOk = !isProfessional || ai?.complaintValidity === "supported_by_data";
  if (
    !safetyRuleFired &&
    tooEasyComplaint &&
    complaintSupported &&
    professionalGateOk &&
    !highRpe &&
    stableVolume &&
    metrics.adherenceRate >= requiredAdherence &&
    (decision === "KEEP" || decision === "ADJUST")
  ) {
    escalateTo("PROGRESS", "FEEDBACK_TOO_EASY_WITH_GOOD_ADHERENCE_LOW_RPE_STABLE_VOLUME", "minor_adjust");
  }

  // Luật 5 (nhẹ nhất, ưu tiên thấp nhất) — chán nản trong khi tiến bộ vẫn tốt
  // không đổi quyết định, chỉ đẩy phạm vi hành động về "ít nhất gợi ý đổi bài tập"
  // nếu chưa có gì khác đòi thay đổi lớn hơn.
  if (boredom && (decision === "KEEP" || decision === "PROGRESS") && influence === "none") {
    reasonCodes.push("FEEDBACK_BOREDOM_SUGGESTS_EXERCISE_VARIATION");
    influence = "minor_adjust";
  }

  const feedbackInfluenceApplied = decision !== base.decision || influence !== "none" || reasonCodes.length !== base.reasonCodes.length;
  const recommendedActionScope =
    decision !== base.decision
      ? scopeForDecision(decision)
      : influence === "minor_adjust" && base.recommendedActionScope === "none"
        ? "minor_adjustment"
        : base.recommendedActionScope;

  return {
    ...base,
    decision,
    reasonCodes,
    safetyFlags,
    recommendedActionScope,
    feedbackInfluenceApplied,
    decisionInfluenceFromFeedback: influence,
  };
}

// Điểm vào của engine: tính quyết định gốc từ metrics rồi áp ảnh hưởng của feedback (nếu có).
export function evaluateCycle(input: DecisionEngineInput): DecisionEngineResult {
  const base = computeBaseDecision(input);
  return applyFeedbackInfluence(base, input);
}
