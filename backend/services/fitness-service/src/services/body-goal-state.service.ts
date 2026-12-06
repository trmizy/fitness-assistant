/**
 * Phase 4.4 — nền tảng TRẠNG THÁI CƠ THỂ quan sát được + KHOẢNG CÁCH TỚI MỤC TIÊU / QUỸ ĐẠO
 * (docs/ai-product/phase4-4-body-goal-trajectory.md).
 *
 * Không phải engine phân tích mới. Dùng lại các hàm thuần của chính cycle engine:
 *   evaluateInBodyQuality        (cờ ngoại lai / khoảng cách / lẫn nguồn — không bao giờ xóa)
 *   computeBodyCompositionTrends (xu hướng bình phương tối thiểu trên các điểm so sánh được)
 * và chỉ thêm: khoảng nhìn lại, các trạng thái chất lượng dữ liệu tường minh, nguồn gốc của
 * các nguồn cân nặng, dữ kiện mục tiêu/roadmap có kiểu (đã validate) và các con số khoảng cách /
 * quỹ đạo quan sát mô tả. Số đo InBody vẫn là sự thật về cơ thể; mục tiêu/roadmap chỉ là ngữ cảnh.
 *
 * Cố ý KHÔNG có ở đây: mọi phân loại tốt/xấu/đúng-nhịp, mọi giải thích nhân quả dinh
 * dưỡng/tập luyện, mọi ngoại suy, mọi LLM.
 */
import { prisma } from "../repositories/prisma";
import { cycleThresholds } from "../config/cycle-thresholds.config";
import {
  fetchInBodyHistoryStrict,
  fetchUserProfileStrict,
  type InBodyEntrySnapshot,
} from "../clients/user.client";
import { evaluateInBodyQuality } from "./inbody-quality.evaluator";
import { computeBodyCompositionTrends } from "./cycle-metrics.engine";

export type BodyDataQuality = "SUFFICIENT" | "PARTIAL" | "INSUFFICIENT_HISTORY" | "NO_DATA" | "STALE";

/** Khoảng nhìn lại của sản phẩm cho xu hướng cơ thể. Nhịp InBody do người dùng quyết định (chính bộ
 * đánh giá chất lượng coi hai lần cách nhau <3 ngày là không độc lập) và thưa hơn nhiều so với
 * workout, nên không dùng lại cửa sổ 28 ngày của training. Mặc định = 3 × độ dài cycle mặc định
 * (TrainingCycle.durationDays mặc định 30) để người đo hằng tháng vẫn có >=2 điểm so sánh được.
 * PRODUCT_HEURISTIC, không phải hằng số khoa học. */
export const BODY_LOOKBACK_DEFAULT_DAYS = 90;
export const BODY_LOOKBACK_MIN_DAYS = 14;
export const BODY_LOOKBACK_MAX_DAYS = 365;

export function normalizeBodyLookbackDays(days: number | undefined): number {
  if (days == null) return BODY_LOOKBACK_DEFAULT_DAYS;
  if (!Number.isInteger(days) || days < BODY_LOOKBACK_MIN_DAYS || days > BODY_LOOKBACK_MAX_DAYS) {
    throw new RangeError(`lookbackDays must be an integer between ${BODY_LOOKBACK_MIN_DAYS} and ${BODY_LOOKBACK_MAX_DAYS}`);
  }
  return days;
}

export interface BodyObservation {
  /** mốc thời gian của lần đo (InBodyEntry.date) */
  measuredAt: string;
  weightKg: number;
  bodyFatPct: number | null;
  /** Tên TRUNG TÍNH có chủ ý — xem muscleMassSemantics. null khi vắng hoặc được ghi là 0 (dự phòng OCR). */
  muscleMassKg: number | null;
  /** cách dòng được tạo: trích xuất OCR hay nhập tay (InBodyEntry.status) */
  source: "EXTRACTED" | "MANUAL" | "UNKNOWN";
  /** true khi bộ đánh giá hiện có gắn cờ điểm này là ngoại lai về tốc độ đổi: vẫn hiện, nhưng bị loại khỏi xu hướng */
  excludedFromTrend: boolean;
}

export interface BodyTrend {
  status: "AVAILABLE" | "INSUFFICIENT_HISTORY";
  /** từ vựng của engine: up | flat | down. Trung tính — không bao giờ "improving". Vắng khi INSUFFICIENT_HISTORY. */
  direction?: "UP" | "FLAT" | "DOWN";
  changePerWeek?: number | null;
  dataPoints: number;
}

export type TrajectoryReason =
  | "NO_TARGET"
  | "NO_TARGET_DATE"
  | "NO_STARTING_STATE"
  | "INSUFFICIENT_BODY_HISTORY"
  | "STALE_BODY_DATA"
  | "UNSUPPORTED_TARGET_METRIC";

export interface BodyGoalState {
  asOf: string;
  lookbackDays: number;
  body: {
    dataQuality: BodyDataQuality;
    observations: {
      totalOnRecord: number;
      inLookback: number;
      comparableInLookback: number;
      firstAt: string | null;
      latestAt: string | null;
    };
    latest: BodyObservation | null;
    /** lần quan sát ngay trước `latest` trong khoảng nhìn lại (cùng loại dòng), nếu có */
    previous: BodyObservation | null;
    latestAgeDays: number | null;
    trends: { weight: BodyTrend; bodyFat: BodyTrend; muscleMass: BodyTrend };
    quality: {
      outlierCount: number;
      intervalWarningCount: number;
      mixedSources: boolean;
      confidenceMultiplier: number;
      flags: string[];
    };
    /** InBodyEntry.muscleMass là `skeletal_muscle_mass` của OCR với dòng EXTRACTED nhưng là một trường "Cơ bắp (kg)"
         * chung với dòng MANUAL; không chứng minh được hai thứ giống nhau. UNRESOLVED ⇒ không bao giờ được kể là khối cơ xương. */
    muscleMassSemantics: "UNRESOLVED";
    muscleMassProvenance: { extracted: number; manual: number; unknown: number };
    /** UserProfile.currentWeight: được ghi bởi việc sửa profile thủ công VÀ tự đồng bộ từ InBody mới nhất, không có
         * cột thời gian hay nguồn gốc — nên giữ như một giá trị "tự khai" riêng, không có ngày. */
    profileReportedWeight: { kg: number; matchesLatestMeasurement: boolean | null; differenceFromLatestKg: number | null } | null;
  };
  goal: {
    type: string | null;
    currentTarget:
      | { state: "AVAILABLE"; weightKg: number; source: "PROFILE_TARGET_WEIGHT"; history: "TARGET_HISTORY_UNAVAILABLE" }
      | { state: "NO_TARGET" };
    startingState:
      | { state: "AVAILABLE"; scope: "ACTIVE_CYCLE_BASELINE"; weightKg: number; source: "INBODY" | "PROFILE_FALLBACK"; measuredAt: string | null; cycleStartedAt: string; targetAtCycleStartKg: number | null }
      | { state: "NOT_AVAILABLE"; reason: "NO_ACTIVE_CYCLE" | "NO_VALID_BASELINE_SNAPSHOT" };
    profileStartingWeightKg: number | null;
    gap:
      | {
          state: "AVAILABLE";
          currentKg: number;
          targetKg: number;
          /** currentKg − targetKg (dương: hiện cao hơn mục tiêu; âm: thấp hơn) */
          differenceKg: number;
          absoluteKg: number;
          currentSource: "MEASURED_INBODY" | "PROFILE_REPORTED";
          currentAsOf: string | null;
          /** nguồn cân nặng còn lại khi có và khác — không bao giờ bị bỏ lặng lẽ */
          alternateCurrent: { source: "PROFILE_REPORTED"; kg: number; differenceKg: number } | null;
        }
      | { state: "NOT_AVAILABLE"; reason: "NO_TARGET" | "NO_CURRENT_WEIGHT" };
    trajectory: {
      observed:
        | {
            state: "AVAILABLE";
            timeSpanDays: number;
            observationCount: number;
            firstWeightKg: number;
            latestWeightKg: number;
            observedChangeKg: number;
            observedRateKgPerWeek: number | null;
            /** hình học thuần giữa hướng cân nặng quan sát và dấu của khoảng cách — không phải một phán xét */
            directionRelativeToGap: "TOWARD_TARGET" | "AWAY_FROM_TARGET" | "FLAT" | "NOT_APPLICABLE";
          }
        | { state: "NOT_AVAILABLE"; reasons: TrajectoryReason[] };
      onTrack: { status: "NOT_EVALUABLE"; reasons: TrajectoryReason[]; classification: "DEFERRED" };
    };
    roadmap:
      | { state: "NONE" }
      | {
          state: "ACTIVE";
          roadmapId: string;
          name: string;
          goalType: string;
          plannedStartAt: string;
          /** kết thúc của plan — KHÔNG phải hạn chót được khẳng định cho mục tiêu cân nặng */
          plannedEndAt: string | null;
          currentPhase: { id: string; name: string; phaseType: string; plannedStartAt: string; plannedEndAt: string } | null;
        };
    dataQuality: BodyDataQuality;
  };
}

// ── lắp ráp thuần ─────────────────────────────────────────────────────────

const DAY_MS = 86_400_000;
const sourceOf = (s?: string | null): BodyObservation["source"] => (s === "extracted" ? "EXTRACTED" : s === "manual" ? "MANUAL" : "UNKNOWN");
const r2 = (n: number) => Math.round(n * 100) / 100;
const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

export interface BodyGoalInputs {
  asOf: Date;
  lookbackDays: number;
  entries: InBodyEntrySnapshot[];
  profile: { goal?: string | null; targetWeight?: number | null; currentWeight?: number | null; startingWeight?: number | null } | null;
  activeCycle: { id: string; startDate: Date; baselineMetrics: unknown; targetMetrics: unknown } | null;
  roadmap: {
    id: string; name: string; goalType: string; plannedStartAt: Date; plannedEndAt: Date | null;
    phases: Array<{ id: string; name: string; phaseType: string; status: string; plannedStartAt: Date; plannedEndAt: Date }>;
  } | null;
}

/** Validate hẹp snapshot baseline có kiểu của cycle (cycle-baseline-snapshot.util.ts); thứ khác bị bỏ qua. */
function validBaseline(raw: unknown): { weightKg: number; source: "INBODY" | "PROFILE_FALLBACK"; measuredAt: string | null } | null {
  const b = raw as { source?: unknown; weight?: unknown; measuredAt?: unknown } | null;
  if (!b || typeof b !== "object" || !finite(b.weight) || (b.weight as number) <= 0) return null;
  if (b.source === "INBODY" && typeof b.measuredAt === "string") return { weightKg: b.weight as number, source: "INBODY", measuredAt: b.measuredAt };
  if (b.source === "PROFILE_FALLBACK") return { weightKg: b.weight as number, source: "PROFILE_FALLBACK", measuredAt: null };
  return null;
}
function validTargetAtStart(raw: unknown): number | null {
  const t = raw as { source?: unknown; targetWeight?: unknown } | null;
  return t && typeof t === "object" && t.source === "GOAL_AT_CYCLE_START" && finite(t.targetWeight) ? (t.targetWeight as number) : null;
}

export function buildBodyGoalState(input: BodyGoalInputs): BodyGoalState {
  const { asOf, lookbackDays } = input;
  const cutoff = asOf.getTime() - lookbackDays * DAY_MS;
  const all = [...input.entries]
    .filter((e) => finite(e.weight) && !Number.isNaN(new Date(e.date).getTime()) && new Date(e.date).getTime() <= asOf.getTime())
    .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
  const inWindow = all.filter((e) => new Date(e.date).getTime() >= cutoff);

  // Logic chất lượng sẵn có, áp lên các bản ghi trong khoảng nhìn lại (cờ + loại trừ được giữ, không xóa gì).
  const quality = evaluateInBodyQuality(inWindow);
  const excluded = new Set(quality.outlierFlags.map((f) => f.entryId));
  const toObs = (e: InBodyEntrySnapshot): BodyObservation => ({
    measuredAt: new Date(e.date).toISOString(),
    weightKg: e.weight,
    bodyFatPct: finite(e.bodyFatPct) ? (e.bodyFatPct as number) : null,
    muscleMassKg: finite(e.muscleMass) && e.muscleMass > 0 ? e.muscleMass : null,
    source: sourceOf(e.status),
    excludedFromTrend: excluded.has(e.id),
  });

  const latestEntry = all.length ? all[all.length - 1] : null;
  const latest = latestEntry ? toObs(latestEntry) : null;
  const latestInWindowIdx = inWindow.length - 1;
  const previous = latestInWindowIdx >= 1 && inWindow[latestInWindowIdx].id === latestEntry?.id ? toObs(inWindow[latestInWindowIdx - 1]) : null;
  const latestAgeDays = latestEntry ? Math.max(0, Math.floor((asOf.getTime() - new Date(latestEntry.date).getTime()) / DAY_MS)) : null;

  // Xu hướng: dùng lại engine; một điểm đơn lẻ KHÔNG BAO GIỜ là xu hướng (engine trả "flat" cho n=1).
  const comparable = quality.comparablePoints;
  const trends = computeBodyCompositionTrends(comparable);
  const muscleTrends = computeBodyCompositionTrends(comparable.filter((p) => finite(p.muscleMass) && p.muscleMass > 0));
  const toTrend = (t: { direction: "up" | "flat" | "down"; changePerWeek: number | null; dataPoints: number } | null): BodyTrend =>
    !t || t.dataPoints < 2
      ? { status: "INSUFFICIENT_HISTORY", dataPoints: t?.dataPoints ?? 0 }
      : { status: "AVAILABLE", direction: t.direction === "up" ? "UP" : t.direction === "down" ? "DOWN" : "FLAT", changePerWeek: t.changePerWeek, dataPoints: t.dataPoints };
  const weightTrend = toTrend(trends.bodyWeightTrend);
  const bodyFatTrend = toTrend(trends.bodyFatTrend);
  const muscleTrend = toTrend(muscleTrends.skeletalMuscleTrend);

  // Chất lượng dữ liệu của cửa sổ
  const statuses = { extracted: 0, manual: 0, unknown: 0 };
  for (const e of inWindow) (e.status === "extracted" ? statuses.extracted++ : e.status === "manual" ? statuses.manual++ : statuses.unknown++);
  let bodyQuality: BodyDataQuality;
  if (all.length === 0) bodyQuality = "NO_DATA";
  else if (inWindow.length === 0) bodyQuality = "STALE";
  else if (!quality.hasSufficientData) bodyQuality = "INSUFFICIENT_HISTORY";
  else if (quality.outlierFlags.length > 0 || quality.deviceConsistencyWarning) bodyQuality = "PARTIAL";
  else bodyQuality = "SUFFICIENT";

  // Các nguồn cân nặng (nguồn gốc tường minh; không có ưu tiên ngầm)
  const profileKg = finite(input.profile?.currentWeight) && (input.profile!.currentWeight as number) > 0 ? (input.profile!.currentWeight as number) : null;
  const profileReportedWeight = profileKg == null
    ? null
    : {
        kg: profileKg,
        matchesLatestMeasurement: latest ? Math.abs(profileKg - latest.weightKg) < 0.05 : null,
        differenceFromLatestKg: latest ? r2(profileKg - latest.weightKg) : null,
      };

  // Mục tiêu
  const targetKg = finite(input.profile?.targetWeight) && (input.profile!.targetWeight as number) > 0 ? (input.profile!.targetWeight as number) : null;
  const currentTarget: BodyGoalState["goal"]["currentTarget"] = targetKg == null
    ? { state: "NO_TARGET" }
    : { state: "AVAILABLE", weightKg: targetKg, source: "PROFILE_TARGET_WEIGHT", history: "TARGET_HISTORY_UNAVAILABLE" };

  let gap: BodyGoalState["goal"]["gap"];
  let currentKg: number | null = null;
  if (targetKg == null) gap = { state: "NOT_AVAILABLE", reason: "NO_TARGET" };
  else {
    const useMeasured = latest != null;
    currentKg = useMeasured ? latest!.weightKg : profileKg;
    if (currentKg == null) gap = { state: "NOT_AVAILABLE", reason: "NO_CURRENT_WEIGHT" };
    else {
      const alt = useMeasured && profileKg != null && Math.abs(profileKg - currentKg) >= 0.05
        ? { source: "PROFILE_REPORTED" as const, kg: profileKg, differenceKg: r2(profileKg - currentKg) }
        : null;
      gap = {
        state: "AVAILABLE", currentKg, targetKg, differenceKg: r2(currentKg - targetKg), absoluteKg: r2(Math.abs(currentKg - targetKg)),
        currentSource: useMeasured ? "MEASURED_INBODY" : "PROFILE_REPORTED",
        currentAsOf: useMeasured ? latest!.measuredAt : null,
        alternateCurrent: alt,
      };
    }
  }

  // Trạng thái xuất phát: chỉ snapshot baseline có kiểu của cycle ACTIVE (không bao giờ thay bằng "mới nhất").
  let startingState: BodyGoalState["goal"]["startingState"];
  if (!input.activeCycle) startingState = { state: "NOT_AVAILABLE", reason: "NO_ACTIVE_CYCLE" };
  else {
    const b = validBaseline(input.activeCycle.baselineMetrics);
    startingState = b
      ? { state: "AVAILABLE", scope: "ACTIVE_CYCLE_BASELINE", weightKg: b.weightKg, source: b.source, measuredAt: b.measuredAt, cycleStartedAt: input.activeCycle.startDate.toISOString(), targetAtCycleStartKg: validTargetAtStart(input.activeCycle.targetMetrics) }
      : { state: "NOT_AVAILABLE", reason: "NO_VALID_BASELINE_SNAPSHOT" };
  }

  // Quỹ đạo quan sát (mô tả) — các điểm cân nặng so sánh được trong khoảng nhìn lại
  const reasonsObserved: TrajectoryReason[] = [];
  if (all.length > 0 && inWindow.length === 0) reasonsObserved.push("STALE_BODY_DATA");
  else if (comparable.length < 2) reasonsObserved.push("INSUFFICIENT_BODY_HISTORY");
  let observed: BodyGoalState["goal"]["trajectory"]["observed"];
  if (reasonsObserved.length > 0 || weightTrend.status !== "AVAILABLE") {
    observed = { state: "NOT_AVAILABLE", reasons: reasonsObserved.length ? reasonsObserved : ["INSUFFICIENT_BODY_HISTORY"] };
  } else {
    const first = comparable[0], last = comparable[comparable.length - 1];
    const change = r2(last.weight - first.weight);
    let rel: "TOWARD_TARGET" | "AWAY_FROM_TARGET" | "FLAT" | "NOT_APPLICABLE" = "NOT_APPLICABLE";
    if (gap.state === "AVAILABLE") {
      if (weightTrend.direction === "FLAT") rel = "FLAT";
      else if (gap.differenceKg === 0) rel = "NOT_APPLICABLE";
      else rel = (gap.differenceKg > 0 && weightTrend.direction === "DOWN") || (gap.differenceKg < 0 && weightTrend.direction === "UP") ? "TOWARD_TARGET" : "AWAY_FROM_TARGET";
    }
    observed = {
      state: "AVAILABLE",
      timeSpanDays: Math.round((new Date(last.date).getTime() - new Date(first.date).getTime()) / DAY_MS),
      observationCount: comparable.length,
      firstWeightKg: first.weight, latestWeightKg: last.weight, observedChangeKg: change,
      observedRateKgPerWeek: weightTrend.changePerWeek ?? null,
      directionRelativeToGap: rel,
    };
  }

  // "Đúng nhịp" cần TẤT CẢ: mục tiêu, ngày mục tiêu, trạng thái xuất phát, đủ lịch sử. Không có ngày mục tiêu có kiểu cho
  // mục tiêu cân nặng (roadmap.plannedEndAt là kết thúc của một plan; goalIntent là Json tự do) ⇒ hiện không bao giờ đánh giá được.
  const onTrackReasons: TrajectoryReason[] = [];
  if (targetKg == null) onTrackReasons.push("NO_TARGET");
  onTrackReasons.push("NO_TARGET_DATE");
  if (startingState.state !== "AVAILABLE") onTrackReasons.push("NO_STARTING_STATE");
  if (all.length > 0 && inWindow.length === 0) onTrackReasons.push("STALE_BODY_DATA");
  else if (comparable.length < 2) onTrackReasons.push("INSUFFICIENT_BODY_HISTORY");

  // Roadmap: chỉ các cột có kiểu; Json tự do targetMetrics/configuration/objective không bao giờ được đọc.
  const phase = input.roadmap?.phases.find((p) => p.status === "ACTIVE") ?? null;
  const roadmap: BodyGoalState["goal"]["roadmap"] = input.roadmap
    ? {
        state: "ACTIVE", roadmapId: input.roadmap.id, name: input.roadmap.name, goalType: input.roadmap.goalType,
        plannedStartAt: input.roadmap.plannedStartAt.toISOString(), plannedEndAt: input.roadmap.plannedEndAt?.toISOString() ?? null,
        currentPhase: phase ? { id: phase.id, name: phase.name, phaseType: phase.phaseType, plannedStartAt: phase.plannedStartAt.toISOString(), plannedEndAt: phase.plannedEndAt.toISOString() } : null,
      }
    : { state: "NONE" };

  // chất lượng mục tiêu: những gì dữ kiện mục tiêu có thể hỗ trợ
  const goalQuality: BodyDataQuality =
    targetKg == null && !input.profile?.goal ? "NO_DATA"
      : gap.state === "AVAILABLE" ? (bodyQuality === "STALE" ? "STALE" : "PARTIAL")
      : "PARTIAL";

  return {
    asOf: asOf.toISOString(),
    lookbackDays,
    body: {
      dataQuality: bodyQuality,
      observations: {
        totalOnRecord: all.length,
        inLookback: inWindow.length,
        comparableInLookback: comparable.length,
        firstAt: inWindow.length ? new Date(inWindow[0].date).toISOString() : null,
        latestAt: latest?.measuredAt ?? null,
      },
      latest,
      previous,
      latestAgeDays,
      trends: { weight: weightTrend, bodyFat: bodyFatTrend, muscleMass: muscleTrend },
      quality: {
        outlierCount: quality.outlierFlags.length,
        intervalWarningCount: quality.intervalWarnings.length,
        mixedSources: quality.deviceConsistencyWarning != null,
        confidenceMultiplier: quality.confidenceMultiplier,
        flags: quality.qualityFlags,
      },
      muscleMassSemantics: "UNRESOLVED",
      muscleMassProvenance: statuses,
      profileReportedWeight,
    },
    goal: {
      type: input.profile?.goal ?? null,
      currentTarget,
      startingState,
      profileStartingWeightKg: finite(input.profile?.startingWeight) ? (input.profile!.startingWeight as number) : null,
      gap,
      trajectory: { observed, onTrack: { status: "NOT_EVALUABLE", reasons: onTrackReasons, classification: "DEFERRED" } },
      roadmap,
      dataQuality: goalQuality,
    },
  };
}

// ── read path ─────────────────────────────────────────────────────────────

export async function getBodyGoalState(
  userId: string,
  opts: { lookbackDays?: number; asOf?: Date } = {},
): Promise<BodyGoalState> {
  const lookbackDays = normalizeBodyLookbackDays(opts.lookbackDays);
  const asOf = opts.asOf ?? new Date();
  void cycleThresholds; // thresholds are consumed inside the reused evaluator

  const [entries, profile, activeCycle, roadmap] = await Promise.all([
    fetchInBodyHistoryStrict(userId), // ≤ 1 row/day/user; throws on transport failure (never "no data")
    fetchUserProfileStrict(userId),   // throws on transport failure
    prisma.trainingCycle.findFirst({
      where: { userId, status: "ACTIVE", archivedAt: null },
      orderBy: { startDate: "desc" },
      select: { id: true, startDate: true, baselineMetrics: true, targetMetrics: true },
    }),
    prisma.fitnessRoadmap.findFirst({
      where: { userId, status: "ACTIVE", archivedAt: null },
      orderBy: { plannedStartAt: "desc" },
      select: {
        id: true, name: true, goalType: true, plannedStartAt: true, plannedEndAt: true,
        phases: { orderBy: { phaseIndex: "asc" }, select: { id: true, name: true, phaseType: true, status: true, plannedStartAt: true, plannedEndAt: true } },
      },
    }),
  ]);

  return buildBodyGoalState({ asOf, lookbackDays, entries, profile, activeCycle, roadmap });
}
