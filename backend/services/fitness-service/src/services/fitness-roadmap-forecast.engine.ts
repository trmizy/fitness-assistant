import {
  computeInitialNutritionPrescription,
  type Gender,
  type ActivityLevel,
  type ExperienceLevel,
  type Goal,
} from "./nutrition-bootstrap.engine";
import { computeFfmi, MAX_SAFE_WEEKLY_RATE_PCT, type FfmiResult } from "./fitness-diagnosis.engine";

/**
 * Gymini Roadmap Projection & Strategy Report Hardening — engine dự báo tất
 * định theo từng phase. Xem docs/GYMINI_ROADMAP_PROJECTION_HARDENING_DESIGN.md.
 * Đây chỉ là KỊCH BẢN KHÔNG RÀNG BUỘC: không bao giờ ghi đè số đo thực tế
 * (InBody) và không thay NutritionGoal/TrainingCycle.
 *
 * Hai trách nhiệm độc lập, cố ý để chung một file vì cùng là hàm thuần,
 * không I/O, không AI và luôn được dùng cùng nhau:
 *   1. deriveStrategyGroups() — gom chiến dịch K1/K2/K3 theo ngữ cảnh (§11
 *      của design doc). Chỉ ở tầng hiển thị, không lưu gì.
 *   2. forecastPhaseSequence() — kịch bản thành phần cơ thể/BMR-TDEE/dinh
 *      dưỡng nối chuỗi theo từng phase (§9/§10). Mọi con số hoặc được dùng
 *      thẳng từ computeInitialNutritionPrescription (engine dinh dưỡng chuẩn
 *      duy nhất, không viết lại) hoặc là suy ra thận trọng, có dẫn nguồn từ
 *      chính output của nó — không bao giờ là một phép tính độc lập/cạnh
 *      tranh. Mọi tên field đều có tiền tố `projected`/`estimated` để không
 *      thể nhầm với field chuẩn của TrainingCycle/NutritionGoal/InBody.
 *
 * Cố ý đặt tên "forecast" trong code (không phải "projection") để không đụng
 * getRoadmapProjection() sẵn có của fitness-roadmap.service.ts (tải lại trạng
 * thái DB hiện tại của roadmap sau một thay đổi, không liên quan) — "projection"
 * vẫn là từ đúng trong đường dẫn route, nội dung UI và design doc, chỉ không
 * dùng làm định danh code ở đây.
 */

export type RoadmapPhaseTypeForForecast =
  | "FAT_LOSS"
  | "DIET_BREAK"
  | "MAINTENANCE"
  | "LEAN_GAIN"
  | "MINI_CUT"
  | "RECOMPOSITION"
  | "PERFORMANCE"
  | "RECOVERY";

// ── §11: gom chiến dịch theo ngữ cảnh ────────────────────────────────

export type StrategyBucket = "CUT" | "BUILD" | "STABILIZE";

export const STRATEGY_BUCKET_LABEL: Record<StrategyBucket, string> = {
  CUT: "Giảm mỡ",
  BUILD: "Tăng cơ / Hiệu suất",
  STABILIZE: "Chuyển tiếp / Duy trì",
};

export interface StrategyGroup<P> {
  key: string; // "K1", "K2", ...
  bucket: StrategyBucket;
  phases: P[];
}

/** Phase PRIMARY tự xác định một nhóm chiến dịch. Phase BRIDGE (trả null ở
 * đây) phụ thuộc ngữ cảnh — nó thuộc nhóm nào tùy các phase kề cạnh, được xử
 * lý trong deriveStrategyGroups(). */
function primaryBucket(phaseType: RoadmapPhaseTypeForForecast): StrategyBucket | null {
  if (phaseType === "FAT_LOSS" || phaseType === "MINI_CUT") return "CUT";
  if (phaseType === "LEAN_GAIN" || phaseType === "RECOMPOSITION" || phaseType === "PERFORMANCE") return "BUILD";
  return null; // DIET_BREAK, MAINTENANCE, RECOVERY
}

/** Gom chiến dịch K1/K2/K3 theo ngữ cảnh — design doc §11. Một lượt duyệt
 * xuôi; mỗi chuỗi phase BRIDGE liên tiếp (DIET_BREAK/MAINTENANCE/RECOVERY) được
 * xử lý như một khối bằng cách so bucket ngay trước chuỗi với bucket của phase
 * PRIMARY kế tiếp sau nó:
 *   - cả hai đã biết và bằng nhau    -> cả chuỗi nhập vào nhóm HIỆN TẠI
 *     (chiến dịch tiếp tục xuyên qua nó, vd FAT_LOSS -> DIET_BREAK ->
 *     FAT_LOSS vẫn là một chiến dịch "Giảm mỡ")
 *   - cả hai đã biết nhưng khác nhau -> cả chuỗi thành một nhóm STABILIZE riêng
 *     (một bước chuyển tiếp thật, vd FAT_LOSS -> MAINTENANCE -> LEAN_GAIN
 *     thành 3 nhóm)
 *   - chỉ biết phía trước (bridge ở cuối) -> nhập vào/khép lại nhóm trước
 *     (vd MINI_CUT -> MAINTENANCE vẫn một nhóm)
 *   - chỉ biết phía sau (bridge ở đầu) -> mở nhóm kế tiếp sớm hơn
 *     (vd DIET_BREAK -> FAT_LOSS thành một nhóm)
 *   - không biết cả hai (cả danh sách chỉ có chuỗi này) -> nhóm STABILIZE
 *     riêng (vd chỉ một phase DIET_BREAK hay RECOVERY)
 * Không có bảng RoadmapBlock/RoadmapCampaign — chỉ là suy ra thuần túy từ danh
 * sách phase đang có (phase của bản nháp AI trước khi lưu, hoặc RoadmapPhase[]
 * đã lưu khi mở lại/xem ACTIVE). */
export function deriveStrategyGroups<P extends { phaseType: RoadmapPhaseTypeForForecast }>(
  phases: P[],
): StrategyGroup<P>[] {
  const groups: StrategyGroup<P>[] = [];
  let i = 0;
  while (i < phases.length) {
    const bucket = primaryBucket(phases[i].phaseType);
    if (bucket !== null) {
      const last = groups[groups.length - 1];
      if (last && last.bucket === bucket) {
        last.phases.push(phases[i]);
      } else {
        groups.push({ key: `K${groups.length + 1}`, bucket, phases: [phases[i]] });
      }
      i++;
      continue;
    }

    // Gom cả chuỗi phase bridge liên tiếp bắt đầu từ đây.
    const bridgeRun: P[] = [];
    let j = i;
    while (j < phases.length && primaryBucket(phases[j].phaseType) === null) {
      bridgeRun.push(phases[j]);
      j++;
    }
    const prevBucket = groups.length > 0 ? groups[groups.length - 1].bucket : null;
    const nextBucket = j < phases.length ? primaryBucket(phases[j].phaseType) : null;

    if (prevBucket !== null && prevBucket === nextBucket) {
      groups[groups.length - 1].phases.push(...bridgeRun);
    } else if (prevBucket === null && nextBucket !== null) {
      groups.push({ key: `K${groups.length + 1}`, bucket: nextBucket, phases: [...bridgeRun] });
    } else if (prevBucket !== null && nextBucket === null) {
      groups[groups.length - 1].phases.push(...bridgeRun);
    } else {
      // Hoặc là một bước chuyển tiếp thật (cả hai đã biết nhưng khác nhau) hoặc cả
      // danh sách chỉ là chuỗi bridge này — cả hai trường hợp đều là một khối
      // STABILIZE riêng.
      groups.push({ key: `K${groups.length + 1}`, bucket: "STABILIZE", phases: [...bridgeRun] });
    }
    i = j;
  }
  return groups;
}

// ── §8/§9/§10: dự báo theo từng phase ──────────────────────────────────

/** design doc §8 — trong codebase không có hằng số dinh dưỡng riêng cho
 * MINI_CUT; dùng lại mục tiêu thật gần nhất là lựa chọn thận
 * trọng, không bịa. RECOMPOSITION có đơn riêng (thâm hụt nhẹ, đạm cao). PERFORMANCE ánh xạ sang ATHLETIC_PERFORMANCE, mà nhánh
 * `else` của computeInitialNutritionPrescription vốn đã xử lý giống hệt
 * MAINTENANCE — hành vi hiện có không đổi. */
export function mapPhaseTypeToNutritionGoal(phaseType: RoadmapPhaseTypeForForecast): Goal {
  switch (phaseType) {
    case "FAT_LOSS":
    case "MINI_CUT":
      return "WEIGHT_LOSS";
    case "LEAN_GAIN":
      return "MUSCLE_GAIN";
    case "PERFORMANCE":
      return "ATHLETIC_PERFORMANCE";
    case "RECOMPOSITION":
      return "RECOMPOSITION";
    case "DIET_BREAK":
    case "MAINTENANCE":
    case "RECOVERY":
    default:
      return "MAINTENANCE";
  }
}

// design doc §9 — mật độ năng lượng xấp xỉ thường được trích dẫn của mô mỡ:
// 1 kg ≈ 7700 kcal (đơn giản hóa bậc một của mô hình cân bằng năng lượng động
// Hall et al., chính mô hình mà computeInitialNutritionPrescription đã dẫn
// là evidenceId "hall-2011-dynamic-energy-balance" cho phần trăm thâm hụt).
const KCAL_PER_KG_TISSUE = 7700;

// design doc §9 — chia phần mỡ/nạc của lượng cân nặng thay đổi dự kiến.
// FAT_LOSS/MINI_CUT: phần lớn (không phải toàn bộ) cân nặng giảm ở mức thâm
// hụt vừa phải, đủ protein và có tập kháng lực là khối mỡ (0.8 = 80% là mỡ;
// garthe-2011 + issn-protein-2017, đều đã được engine dinh dưỡng dẫn cho đúng
// tình huống này). LEAN_GAIN: thặng dư calo không bao giờ 100% thành mô nạc, kể
// cả người tập có kinh nghiệm (slater-2019, đã dẫn cho phần trăm thặng dư) —
// chia đôi 50/50 là mặc định thận trọng.
const FAT_LOSS_FAT_MASS_PARTITION = 0.8;
const MUSCLE_GAIN_LEAN_MASS_PARTITION = 0.5;

export interface PhaseForecastPhaseInput {
  phaseIndex: number;
  phaseType: RoadmapPhaseTypeForForecast;
  name: string;
  plannedStartAt: string;
  plannedEndAt: string;
}

export interface ForecastContext {
  heightCm: number;
  age: number;
  gender: Gender;
  activityLevel: ActivityLevel;
  experienceLevel: ExperienceLevel | null;
  startWeightKg: number;
  /** null khi chưa có mốc body-fat — khi đó mọi field thành phần cơ
     * thể/FFMI của từng phase đều giữ null (không bịa). */
  startBodyFatPct: number | null;
  /** BMR đo thật bằng InBody cho trạng thái của HÔM NAY — chỉ áp dụng cho
     * phase đầu (0), vì trạng thái cơ thể tương lai chưa từng được đo. */
  measuredBmr?: number | null;
  // Phần bổ sung của Adaptive Forecast Reconciliation (design doc §8) — cấp
  // cho computeForecastConfidence(). Tất cả tùy chọn để caller hiện có (chính
  // getPhaseForecast của Roadmap Projection Hardening, không đổi) vẫn chạy với
  // độ tin cậy mặc định ở mức thận trọng nhất (không có nguồn body-fat, chưa
  // có lịch sử cycle).
  bodyFatMethod?: "manual" | "visual_reference" | "inbody" | null;
  /** Ngày ISO của bản ghi InBody làm cơ sở cho startBodyFatPct — chỉ có nghĩa
     * khi bodyFatMethod === "inbody". */
  bodyFatMeasuredAt?: string | null;
  completedCycleCount?: number;
  /** CycleAssessment.dataQualityScore (0-1) của cycle hoàn thành gần nhất, nếu
     * có — được trộn vào độ tin cậy, không tính lại (design doc §4/§8). */
  latestCycleDataQualityScore?: number | null;
  /** Mốc thời gian "tại thời điểm" để đo độ tin cậy/độ mới — mặc định là
     * hiện tại; caller đối chiếu các phase TRONG QUÁ KHỨ truyền actualEndAt của
     * chính phase đó để độ mới được đọc đúng cho thời điểm ấy (đúng thời gian,
     * design doc §16). */
  asOf?: Date;
}

// ── Adaptive Forecast Reconciliation — độ tin cậy & khoảng (design doc §7/§8) ──

export type ForecastConfidenceTier = "HIGH" | "MEDIUM" | "LOW";

export interface ForecastConfidence {
  tier: ForecastConfidenceTier;
  score: number; // 0-1, same scale CycleAssessment.dataQualityScore already uses
  reasonCodes: string[];
}

export interface ForecastRange {
  low: number;
  expected: number;
  high: number;
}

// InBody cũ hơn 90 ngày thì coi là "cũ" khi tính độ tin cậy.
const STALE_INBODY_DAYS = 90;

/** Độ tin cậy của forecast, tất định, chỉ dùng đầu vào có sẵn (design doc §8).
 * Không phải điểm tin cậy của AI — mọi đầu vào đều là thứ sản phẩm đã tính ở
 * nơi khác (độ mới/phương pháp của InBody, số cycle đã hoàn thành,
 * CycleAssessment.dataQualityScore). Tính MỘT LẦN cho mỗi lần gọi forecast
 * (không theo phase) — phase càng xa càng bị hạ bậc riêng qua
 * applyDistanceCap(), một mức trần rời rạc đơn giản chứ không phải công thức
 * nới rộng bịa ra.
 * Cách tính: điểm nguồn body-fat (InBody mới 1.0, InBody cũ 0.6, nhập tay 0.4,
 * ảnh tham chiếu 0.25, không có 0.1) cộng điều chỉnh theo lịch sử cycle (0 cycle
 * -0.2, 1 cycle -0.1, từ 2 cycle trở lên 0), kẹp trong [0,1]; nếu có
 * dataQualityScore thì lấy trung bình với nó. Bậc: >= 0.7 HIGH, >= 0.4 MEDIUM,
 * còn lại LOW. */
export function computeForecastConfidence(context: ForecastContext): ForecastConfidence {
  const reasonCodes: string[] = [];
  const asOf = context.asOf ?? new Date();

  let bodyFatSourceScore: number;
  if (context.bodyFatMethod === "inbody") {
    const ageDays = context.bodyFatMeasuredAt
      ? (asOf.getTime() - new Date(context.bodyFatMeasuredAt).getTime()) / 86_400_000
      : Infinity;
    if (ageDays <= STALE_INBODY_DAYS) {
      bodyFatSourceScore = 1.0;
      reasonCodes.push("RECENT_INBODY_MEASUREMENT");
    } else {
      bodyFatSourceScore = 0.6;
      reasonCodes.push("STALE_INBODY_MEASUREMENT");
    }
  } else if (context.bodyFatMethod === "manual") {
    bodyFatSourceScore = 0.4;
    reasonCodes.push("MANUAL_BODY_FAT_ESTIMATE");
  } else if (context.bodyFatMethod === "visual_reference") {
    bodyFatSourceScore = 0.25;
    reasonCodes.push("VISUAL_REFERENCE_BODY_FAT_ESTIMATE");
  } else {
    bodyFatSourceScore = 0.1;
    reasonCodes.push("NO_BODY_FAT_DATA");
  }

  const completedCycleCount = context.completedCycleCount ?? 0;
  let cycleHistoryAdjustment: number;
  if (completedCycleCount === 0) {
    cycleHistoryAdjustment = -0.2;
    reasonCodes.push("NO_COMPLETED_CYCLES_YET");
  } else if (completedCycleCount === 1) {
    cycleHistoryAdjustment = -0.1;
    reasonCodes.push("LIMITED_CYCLE_HISTORY");
  } else {
    cycleHistoryAdjustment = 0;
    reasonCodes.push("SUFFICIENT_CYCLE_HISTORY");
  }

  let score = Math.max(0, Math.min(1, bodyFatSourceScore + cycleHistoryAdjustment));

  if (context.latestCycleDataQualityScore != null) {
    score = (score + Math.max(0, Math.min(1, context.latestCycleDataQualityScore))) / 2;
    reasonCodes.push(
      context.latestCycleDataQualityScore >= 0.7
        ? "CYCLE_DATA_QUALITY_HIGH"
        : context.latestCycleDataQualityScore >= 0.4
          ? "CYCLE_DATA_QUALITY_MEDIUM"
          : "CYCLE_DATA_QUALITY_LOW",
    );
  }

  score = Math.round(score * 100) / 100;
  const tier: ForecastConfidenceTier = score >= 0.7 ? "HIGH" : score >= 0.4 ? "MEDIUM" : "LOW";
  return { tier, score, reasonCodes };
}

const TIER_ORDER: ForecastConfidenceTier[] = ["LOW", "MEDIUM", "HIGH"];

/** Không bao giờ để phase xa trong tương lai trông tin cậy HƠN phase gần hơn —
 * ý "gần thì hẹp/tin cậy cao, xa thì rộng/thấp" của design doc §7/§27, thực
 * hiện bằng một mức trần rời rạc đơn giản, có thể bảo vệ (không phải công thức
 * số bịa ra). phasePosition là vị trí tính từ 0 trong chuỗi đang dự báo (0 =
 * phase ngay kế tiếp): phase 0 trần HIGH, phase 1 trần MEDIUM, còn lại LOW. */
function applyDistanceCap(base: ForecastConfidenceTier, phasePosition: number): ForecastConfidenceTier {
  const cap: ForecastConfidenceTier = phasePosition === 0 ? "HIGH" : phasePosition === 1 ? "MEDIUM" : "LOW";
  const baseIdx = TIER_ORDER.indexOf(base);
  const capIdx = TIER_ORDER.indexOf(cap);
  return TIER_ORDER[Math.min(baseIdx, capIdx)];
}

// Nửa độ rộng của khoảng = biên độ thay đổi dự kiến × tỉ lệ này (theo bậc tin cậy); có sàn tối thiểu riêng (xem computeForecastRange).
const RANGE_WIDTH_PCT: Record<ForecastConfidenceTier, number> = { HIGH: 0.02, MEDIUM: 0.04, LOW: 0.08 };
const MIN_RANGE_HALF_WIDTH_KG = 0.2;

/** Dải bất định theo bậc tin cậy — rõ ràng KHÔNG phải khoảng tin cậy thống
 * kê (design doc §7: codebase không có mô hình thống kê theo khoảng cách nào
 * đủ vững, nên đây chỉ là khoảng minh họa, không giả vờ chính xác). Luôn đảm
 * bảo low <= expected <= high. */
function computeForecastRange(expected: number, deltaMagnitude: number, tier: ForecastConfidenceTier, decimals: number): ForecastRange {
  const halfWidth = Math.max(Math.abs(deltaMagnitude) * RANGE_WIDTH_PCT[tier], decimals === 1 ? MIN_RANGE_HALF_WIDTH_KG : 0.3);
  return {
    low: roundTo(expected - halfWidth, decimals),
    expected: roundTo(expected, decimals),
    high: roundTo(expected + halfWidth, decimals),
  };
}

export interface PhaseForecastMacro {
  proteinGrams: number;
  carbGrams: number;
  fatGrams: number;
}

export interface PhaseForecastResult {
  phaseIndex: number;
  phaseType: RoadmapPhaseTypeForForecast;
  name: string;
  plannedStartAt: string;
  plannedEndAt: string;
  durationWeeks: number;

  projectedStartWeightKg: number;
  projectedEndWeightKg: number;
  projectedStartBodyFatPct: number | null;
  projectedEndBodyFatPct: number | null;
  projectedStartFfmi: FfmiResult | null;
  projectedEndFfmi: FfmiResult | null;

  /** Dải bất định bổ sung quanh các ước lượng điểm ở trên — xem doc của
     * computeForecastRange về lý do đây là dải theo bậc chứ không phải khoảng
     * tin cậy thống kê. */
  projectedEndWeightRangeKg: ForecastRange;
  projectedEndBodyFatPctRange: ForecastRange | null;
  /** Độ tin cậy riêng cho phase NÀY — bị hạ theo khoảng cách từ độ tin cậy cơ
     * sở của cả chuỗi (design doc §7/§27), không bao giờ cao hơn phase gần hơn. */
  confidence: ForecastConfidence;

  estimatedStartBmr: number;
  estimatedStartTdee: number;
  estimatedEndBmr: number;
  estimatedEndTdee: number;
  bmrFormula: "inbody_measured" | "mifflin_st_jeor";

  /** Mục tiêu dinh dưỡng thực thi được của phase — tính từ trạng thái BẮT ĐẦU
     * của chính nó, con số có ý nghĩa ngay khi phase bắt đầu. */
  projectedCalories: number;
  projectedDeficitOrSurplusKcal: number;
  /** Có dấu, tương đối so với TDEE đầu phase — âm là thâm hụt, dương là
     * thặng dư, null khi TDEE bằng 0 (thực tế không xảy ra, chỉ chặn phòng thủ). */
  projectedDeficitOrSurplusPercent: number | null;
  projectedMacros: PhaseForecastMacro;

  dataCompleteness: { bodyComposition: boolean };
  assumptions: string[];
}

function roundTo(value: number, decimals: number) {
  const f = 10 ** decimals;
  return Math.round(value * f) / f;
}

function durationWeeksBetween(startIso: string, endIso: string): number {
  const start = new Date(startIso).getTime();
  const end = new Date(endIso).getTime();
  return Math.max(1, Math.round((end - start) / (7 * 86_400_000)));
}

/** Nối chuỗi trạng thái cơ thể / BMR-TDEE / kịch bản dinh dưỡng dự kiến của
 * một dãy phase — design doc §9/§10/§12. Trạng thái bắt đầu của phase N LUÔN là
 * trạng thái kết thúc dự kiến của phase N-1 (không bao giờ tính lại từ điểm
 * xuất phát ban đầu). Không AI, không ghi DB, không lưu — hàm thuần trên các
 * đầu vào thật. */
export function forecastPhaseSequence(
  context: ForecastContext,
  phases: PhaseForecastPhaseInput[],
): PhaseForecastResult[] {
  const results: PhaseForecastResult[] = [];
  let cursorWeightKg = context.startWeightKg;
  let cursorBodyFatPct = context.startBodyFatPct;
  const baseConfidence = computeForecastConfidence(context);

  phases.forEach((phase, idx) => {
    const durationWeeks = durationWeeksBetween(phase.plannedStartAt, phase.plannedEndAt);
    const startWeightKg = cursorWeightKg;
    const startBodyFatPct = cursorBodyFatPct;
    const isFirstPhase = idx === 0;

    const nutritionGoal = mapPhaseTypeToNutritionGoal(phase.phaseType);
    const startPrescription = computeInitialNutritionPrescription({
      weightKg: startWeightKg,
      heightCm: context.heightCm,
      age: context.age,
      gender: context.gender,
      activityLevel: context.activityLevel,
      experienceLevel: context.experienceLevel,
      measuredBmr: isFirstPhase ? context.measuredBmr : null,
      goal: nutritionGoal,
    });

    const assumptions: string[] = [];
    let totalDeltaKg = 0;
    // Phase giảm mỡ/tăng nạc: số kg đổi mỗi tuần = (thâm hụt hoặc thặng dư kcal/ngày × 7) / 7700, rồi bị kẹp theo
    // tốc độ an toàn tối đa (MAX_SAFE_WEEKLY_RATE_PCT × cân nặng đầu phase); tổng đổi = số kg/tuần × số tuần.
    // Các loại phase khác giữ cân nặng ổn định (RECOMPOSITION cũng vậy vì chưa đủ mô hình tách mỡ/cơ).
    if (phase.phaseType === "FAT_LOSS" || phase.phaseType === "MINI_CUT" || phase.phaseType === "LEAN_GAIN") {
      const direction = phase.phaseType === "LEAN_GAIN" ? "gain" : "loss";
      const rawWeeklyDeltaKg = (startPrescription.deficitOrSurplusKcal * 7) / KCAL_PER_KG_TISSUE;
      const maxWeeklyDeltaKg = startWeightKg * MAX_SAFE_WEEKLY_RATE_PCT[direction];
      const clampedWeeklyDeltaKg =
        Math.sign(rawWeeklyDeltaKg) * Math.min(Math.abs(rawWeeklyDeltaKg), maxWeeklyDeltaKg);
      totalDeltaKg = clampedWeeklyDeltaKg * durationWeeks;
      if (Math.abs(rawWeeklyDeltaKg) > maxWeeklyDeltaKg) {
        assumptions.push(
          "Tốc độ thay đổi cân nặng đã được giới hạn theo mức an toàn khuyến nghị, không phản ánh chính xác 100% mức thâm hụt/thặng dư calo.",
        );
      }
    } else if (phase.phaseType === "RECOMPOSITION") {
      assumptions.push(
        "Tái cấu trúc cơ thể có thể vừa giảm mỡ vừa tăng cơ cùng lúc — Gymini chưa đủ mô hình để tách rõ hai xu hướng này, nên cân nặng dự kiến được giữ ổn định (ước tính thận trọng).",
      );
    } else {
      assumptions.push("Giai đoạn này được giả định giữ cân nặng ổn định (ước tính thận trọng).");
    }

    const endWeightKg = roundTo(startWeightKg + totalDeltaKg, 1);

    // Body-fat cuối phase: tách tổng kg đổi thành phần mỡ theo tỉ lệ ở trên, rồi chia khối mỡ cuối phase cho cân nặng cuối phase.
    // Không có body-fat đầu phase thì để null (không bịa).
    let endBodyFatPct: number | null = null;
    if (startBodyFatPct != null) {
      if (totalDeltaKg !== 0) {
        const partition =
          phase.phaseType === "LEAN_GAIN" ? MUSCLE_GAIN_LEAN_MASS_PARTITION : FAT_LOSS_FAT_MASS_PARTITION;
        const fatShare = phase.phaseType === "LEAN_GAIN" ? 1 - partition : partition;
        const startFatMassKg = startWeightKg * (startBodyFatPct / 100);
        const endFatMassKg = startFatMassKg + totalDeltaKg * fatShare;
        endBodyFatPct = roundTo((endFatMassKg / endWeightKg) * 100, 1);
        assumptions.push(
          phase.phaseType === "LEAN_GAIN"
            ? "Giả định khoảng 50% cân nặng tăng thêm là khối nạc, phần còn lại là mỡ — không phải toàn bộ là cơ."
            : "Giả định khoảng 80% cân nặng giảm là mỡ, 20% là khối nạc — không phải toàn bộ là mỡ.",
        );
      } else {
        endBodyFatPct = startBodyFatPct;
      }
    }

    const endPrescription = computeInitialNutritionPrescription({
      weightKg: endWeightKg,
      heightCm: context.heightCm,
      age: context.age,
      gender: context.gender,
      activityLevel: context.activityLevel,
      experienceLevel: context.experienceLevel,
      measuredBmr: null, // a future/end-of-phase state is never a real measurement
      goal: nutritionGoal,
    });

    const startFfmi = startBodyFatPct != null ? computeFfmi(startWeightKg, context.heightCm, startBodyFatPct) : null;
    const endFfmi = endBodyFatPct != null ? computeFfmi(endWeightKg, context.heightCm, endBodyFatPct) : null;

    const phaseTier = applyDistanceCap(baseConfidence.tier, idx);
    const phaseConfidence: ForecastConfidence = { ...baseConfidence, tier: phaseTier };
    const weightRange = computeForecastRange(endWeightKg, totalDeltaKg, phaseTier, 1);
    const bodyFatRange =
      endBodyFatPct != null ? computeForecastRange(endBodyFatPct, endBodyFatPct - (startBodyFatPct ?? endBodyFatPct), phaseTier, 1) : null;

    results.push({
      phaseIndex: phase.phaseIndex,
      phaseType: phase.phaseType,
      name: phase.name,
      plannedStartAt: phase.plannedStartAt,
      plannedEndAt: phase.plannedEndAt,
      durationWeeks,
      projectedStartWeightKg: roundTo(startWeightKg, 1),
      projectedEndWeightKg: endWeightKg,
      projectedStartBodyFatPct: startBodyFatPct,
      projectedEndBodyFatPct: endBodyFatPct,
      projectedStartFfmi: startFfmi,
      projectedEndFfmi: endFfmi,
      projectedEndWeightRangeKg: weightRange,
      projectedEndBodyFatPctRange: bodyFatRange,
      confidence: phaseConfidence,
      estimatedStartBmr: startPrescription.bmr,
      estimatedStartTdee: startPrescription.maintenanceCalories,
      estimatedEndBmr: endPrescription.bmr,
      estimatedEndTdee: endPrescription.maintenanceCalories,
      bmrFormula: startPrescription.bmrFormula,
      projectedCalories: startPrescription.targetCalories,
      projectedDeficitOrSurplusKcal: startPrescription.deficitOrSurplusKcal,
      projectedDeficitOrSurplusPercent:
        startPrescription.maintenanceCalories > 0
          ? roundTo(startPrescription.deficitOrSurplusKcal / startPrescription.maintenanceCalories, 3)
          : null,
      projectedMacros: {
        proteinGrams: startPrescription.proteinGrams,
        carbGrams: startPrescription.carbGrams,
        fatGrams: startPrescription.fatGrams,
      },
      dataCompleteness: { bodyComposition: startBodyFatPct != null },
      assumptions,
    });

    cursorWeightKg = endWeightKg;
    cursorBodyFatPct = endBodyFatPct;
  });

  return results;
}
