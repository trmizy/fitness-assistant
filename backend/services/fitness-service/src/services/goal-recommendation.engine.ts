/**
 * Gợi ý mục tiêu từ số đo cơ thể (G4, docs/goal-coherence/GOAL_COHERENCE_AUDIT_AND_DESIGN_20261121.md §3.4).
 *
 * Thuần và tất định: không AI, không I/O. Chỉ một hàm, để wizard roadmap, trang profile và mọi caller sau này không bao giờ
 * bất đồng về "tôi nên nhắm tới gì, với cơ thể này". Chat AI vẫn có bộ gợi ý chỉ-BMI riêng (conversational-intelligence/recommenders.ts
 * recommendGoal của ai-service); chuyển nó sang engine này là một bước riêng, chưa làm.
 * Nó GỢI Ý một mục tiêu kèm lý do và lưu ý; người dùng luôn là người quyết định. Không bao giờ là chẩn đoán và không bao giờ ghi gì.
 *
 * Kỷ luật bằng chứng (gymini-fitness-science-guardrails): mọi con số hiển thị đều nói rõ là ĐO ĐƯỢC (InBody),
 * NGƯỜI DÙNG NHẬP hay ƯỚC LƯỢNG (suy ra). Tỉ lệ mỡ đoán từ ảnh ("visual_reference") KHÔNG BAO GIỜ được dùng làm cơ sở.
 * Các ngưỡng là dải sàng lọc PRODUCT_HEURISTIC, không phải ngưỡng lâm sàng, được đặt tên và trích dẫn bên dưới để người xem xét đổi được.
 *
 *   BMI            Ngưỡng quốc tế WHO 18.5 / 25 / 30 (WHO Expert Consultation, Lancet 2004;363:157-63 giữ nguyên chúng và thêm
 *                  các điểm hành động y tế công cộng ở 23 / 27.5 cho dân số châu Á: ở đây chỉ dùng như lưu ý "ranh giới").
 *   Body fat %     Gallagher et al., Am J Clin Nutr 2000;72:694-701 — các dải mỡ cơ thể khỏe mạnh suy từ giới hạn BMI 18.5/25/30, theo giới
 *                  và tuổi (20-39, 40-59, 60-79). Chỉ các dòng 20-39 được đối chiếu với một bảng thứ cấp trong lần xem xét 21/11; các
 *                  dòng còn lại lấy từ bài báo theo trí nhớ và PHẢI được xem xét trước khi phát hành. Một nghiên cứu NHANES 2012 cho thấy
 *                  ánh xạ BMI-sang-mỡ khác nhau giữa các dân số, nên các dải chỉ là một ước lượng hợp lý, không bao giờ là chuẩn.
 *   FFMI           khối lượng không mỡ / chiều cao^2. Khoảng tham chiếu cho người lớn BMI bình thường: nam 16.7-19.8, nữ 14.6-16.8 kg/m2
 *                  (Kyle et al. 2003, từ nhóm Schutz 2002). Không có ngưỡng "thấp" nào được xác thực, nên nó chỉ nhích nhẹ một gợi ý và
 *                  được hiện như bằng chứng bổ trợ.
 */
import { computeFfmi } from "./fitness-diagnosis.engine";

export type Goal = "WEIGHT_LOSS" | "MUSCLE_GAIN" | "MAINTENANCE" | "ATHLETIC_PERFORMANCE" | "RECOMPOSITION";
export type BodyFatSource = "MEASURED" | "USER_ENTERED" | "VISUAL_ESTIMATE";
export type RecommendationStatus = "RECOMMENDED" | "USER_CHOICE" | "REVIEW_FIRST" | "INSUFFICIENT_DATA";
export type Confidence = "HIGH" | "MEDIUM" | "LOW";
export type EvidenceKind = "MEASURED" | "USER_ENTERED" | "ESTIMATED";

export interface GoalRecommendationInput {
  age: number | null;
  gender: "MALE" | "FEMALE" | "OTHER" | null;
  heightCm: number | null;
  weightKg: number | null;
  bodyFatPct: number | null;
  bodyFatSource: BodyFatSource | null;
  /** thời điểm đo InBody (chỉ MEASURED) */
  bodyFatMeasuredAt: Date | null;
  experienceLevel: "BEGINNER" | "INTERMEDIATE" | "ADVANCED" | null;
  /** kết quả sàng lọc an toàn có sẵn (cờ / gợi ý theo dõi / vị thành niên) — xem nutrition-bootstrap-screening.ts */
  professionalReviewRequired: boolean;
  now: Date;
}

export interface EvidenceRow {
  label: string;
  value: string;
  kind: EvidenceKind;
  note?: string;
}

export interface GoalRecommendation {
  status: RecommendationStatus;
  /** mục tiêu gợi ý duy nhất (RECOMMENDED), hoặc mặc định an toàn (REVIEW_FIRST); null khi người dùng nên tự chọn */
  recommended: Goal | null;
  /** các mục tiêu hợp lý để chọn giữa (USER_CHOICE) hoặc đi kèm gợi ý */
  options: Goal[];
  confidence: Confidence | null;
  basis: "BODY_FAT" | "BMI" | "NONE";
  headline: string;
  reasons: string[];
  caveats: string[];
  evidence: EvidenceRow[];
  reasonCodes: string[];
  missing: string[];
  /** mọi mục tiêu còn an toàn cho cơ thể này. Bộ tư vấn AI chỉ được chọn trong danh sách này. */
  allowedGoals: Goal[];
}

/** InBody cũ hơn mức này (90 ngày) là "stale": gợi ý vẫn hiện nhưng ở bậc thấp hơn và kèm lưu ý. */
export const STALE_AFTER_DAYS = 90;
const BMI = { UNDER: 18.5, BORDERLINE_ASIAN: 23, OVER: 25, OBESE: 30, VERY_LOW: 16 } as const;
/** chỉ người lớn: dưới 18 thì logic thâm hụt/thặng dư của người lớn chưa được xác thực; từ 65 trở lên, thiếu cơ/yếu cần chuyên gia */
const ADULT_MIN_AGE = 18;
const REVIEW_AT_AGE = 65;

type BfBand = { under: number; healthyMax: number; overweightMax: number };
// [tuổi tối đa gồm cả, dải]; Gallagher 2000 (xem header về phần nào đã/chưa được xác minh). under = dưới mức thấp; healthyMax = mỡ khỏe mạnh tối đa (%); overweightMax = thừa cân tối đa (%), trên đó là béo
const BF_BANDS: Record<"MALE" | "FEMALE", Array<[number, BfBand]>> = {
  MALE: [
    [39, { under: 8, healthyMax: 19.9, overweightMax: 24.9 }],
    [59, { under: 11, healthyMax: 21.9, overweightMax: 27.9 }],
    [79, { under: 13, healthyMax: 24.9, overweightMax: 29.9 }],
  ],
  FEMALE: [
    [39, { under: 21, healthyMax: 32.9, overweightMax: 38.9 }],
    [59, { under: 23, healthyMax: 33.9, overweightMax: 39.9 }],
    [79, { under: 24, healthyMax: 35.9, overweightMax: 41.9 }],
  ],
};
// FFMI tham chiếu Kyle 2003 / Schutz 2002 (kg/m2) cho người lớn BMI bình thường
const FFMI_REFERENCE = { MALE: { low: 16.7, high: 19.8 }, FEMALE: { low: 14.6, high: 16.8 } } as const;

export type BfCategory = "UNDER" | "HEALTHY" | "OVERWEIGHT" | "OBESE";

export function bodyFatCategory(gender: "MALE" | "FEMALE", age: number, pct: number): BfCategory {
  const row = BF_BANDS[gender].find(([maxAge]) => age <= maxAge) ?? BF_BANDS[gender][BF_BANDS[gender].length - 1];
  const band = row[1];
  if (pct < band.under) return "UNDER";
  if (pct <= band.healthyMax) return "HEALTHY";
  if (pct <= band.overweightMax) return "OVERWEIGHT";
  return "OBESE";
}

export function computeBmi(weightKg: number, heightCm: number): number {
  const h = heightCm / 100;
  return Math.round((weightKg / (h * h)) * 10) / 10;
}

const vn = (n: number, digits = 1) => n.toLocaleString("vi-VN", { minimumFractionDigits: digits, maximumFractionDigits: digits });
const GOAL_VN: Record<Goal, string> = { WEIGHT_LOSS: "Giảm mỡ", MUSCLE_GAIN: "Tăng cơ", MAINTENANCE: "Duy trì vóc dáng", ATHLETIC_PERFORMANCE: "Hiệu suất thể thao", RECOMPOSITION: "Giảm mỡ + tăng cơ" };
const ALL_GOALS: Goal[] = ["WEIGHT_LOSS", "RECOMPOSITION", "MUSCLE_GAIN", "MAINTENANCE", "ATHLETIC_PERFORMANCE"];
const RECOMP_HINT = "Nếu bạn muốn tăng cơ cùng lúc, hãy chọn Giảm mỡ + tăng cơ: ăn thiếu nhẹ hơn, đạm cao; cân giảm chậm nhưng giữ và thêm được cơ.";

type RecommendationCore = Omit<GoalRecommendation, "allowedGoals">;

function emptyResult(status: RecommendationStatus, patch: Partial<RecommendationCore>): RecommendationCore {
  return { status, recommended: null, options: [], confidence: null, basis: "NONE", headline: "", reasons: [], caveats: [], evidence: [], reasonCodes: [], missing: [], ...patch };
}

export function recommendGoalFromBody(input: GoalRecommendationInput): GoalRecommendation {
  const core = recommendCore(input);
  return { ...core, allowedGoals: allowedGoalsFor(input, core) };
}

/** Rào an toàn tất định cho mọi gợi ý: không thâm hụt khi thiếu cân/ít mỡ, không thặng dư khi béo phì. */
function allowedGoalsFor(input: GoalRecommendationInput, core: RecommendationCore): Goal[] {
  if (core.status === "INSUFFICIENT_DATA") return [];
  if (core.status === "REVIEW_FIRST") return ["MAINTENANCE"];
  const bmi = computeBmi(input.weightKg!, input.heightCm!);
  if (bmi < BMI.UNDER || core.reasonCodes.includes("BODY_FAT_BELOW_HEALTHY")) return ["MUSCLE_GAIN", "MAINTENANCE", "ATHLETIC_PERFORMANCE"];
  if (bmi >= BMI.OBESE && !core.reasonCodes.includes("HIGH_BMI_HEALTHY_BODY_FAT")) return ["WEIGHT_LOSS", "RECOMPOSITION", "MAINTENANCE"];
  return [...ALL_GOALS];
}

function recommendCore(input: GoalRecommendationInput): RecommendationCore {
  const missing: string[] = [];
  if (!input.heightCm) missing.push("chiều cao");
  if (!input.weightKg) missing.push("cân nặng");
  if (!input.age) missing.push("tuổi");
  if (missing.length > 0) {
    return emptyResult("INSUFFICIENT_DATA", {
      missing,
      headline: "Chưa đủ thông tin để gợi ý",
      reasons: [`Cần thêm ${missing.join(", ")}.`],
    });
  }

  const age = input.age!, heightCm = input.heightCm!, weightKg = input.weightKg!;
  const bmi = computeBmi(weightKg, heightCm);
  const evidence: EvidenceRow[] = [
    { label: "Chỉ số khối cơ thể (BMI)", value: vn(bmi), kind: "ESTIMATED", note: "Tính từ chiều cao và cân nặng" },
  ];

  // ── Cổng an toàn trước: các trường hợp này không bao giờ có hướng "giảm/tăng" ─────────────────────────────
  const gates: Array<{ code: string; reason: string }> = [];
  if (age < ADULT_MIN_AGE) gates.push({ code: "MINOR", reason: "Bạn dưới 18 tuổi: cơ thể đang phát triển nên Gymini không gợi ý giảm hay tăng cân." });
  if (age >= REVIEW_AT_AGE) gates.push({ code: "AGE_65_PLUS", reason: "Ở tuổi này, thay đổi cân nặng và khối cơ nên có tư vấn của bác sĩ hoặc chuyên gia dinh dưỡng." });
  if (input.professionalReviewRequired && age >= ADULT_MIN_AGE) gates.push({ code: "SCREENING_FLAGS", reason: "Hồ sơ sức khỏe của bạn có lưu ý cần tham khảo chuyên gia trước khi giảm hay tăng cân." });
  if (bmi < BMI.VERY_LOW) gates.push({ code: "VERY_LOW_BMI", reason: "BMI của bạn rất thấp. Hãy gặp bác sĩ để kiểm tra trước khi đặt mục tiêu." });
  if (gates.length > 0) {
    return emptyResult("REVIEW_FIRST", {
      recommended: "MAINTENANCE",
      options: ["MAINTENANCE"],
      headline: "Nên hỏi chuyên gia trước khi chọn hướng giảm hay tăng cân",
      reasons: gates.map((g) => g.reason),
      caveats: ["Trong lúc chờ, mức Duy trì là lựa chọn an toàn nhất. Gợi ý này không phải chẩn đoán."],
      evidence,
      reasonCodes: gates.map((g) => g.code),
      basis: "NONE",
    });
  }

  // ── Con số mỡ cơ thể nào được dùng làm cơ sở ───────────────────────────────────────────────────────
  const caveats: string[] = [];
  const reasonCodes: string[] = [];
  const sex = input.gender === "MALE" || input.gender === "FEMALE" ? input.gender : null;
  const ageInBandRange = age <= 64;
  const bfUsable = input.bodyFatPct != null && (input.bodyFatSource === "MEASURED" || input.bodyFatSource === "USER_ENTERED");
  const measuredAgeDays = input.bodyFatMeasuredAt ? Math.floor((input.now.getTime() - input.bodyFatMeasuredAt.getTime()) / 86_400_000) : null;
  const stale = input.bodyFatSource === "MEASURED" && measuredAgeDays != null && measuredAgeDays > STALE_AFTER_DAYS;

  if (input.bodyFatPct != null && input.bodyFatSource === "VISUAL_ESTIMATE") {
    caveats.push("Tỷ lệ mỡ bạn ước lượng qua ảnh chỉ để tham khảo nên Gymini không dùng nó để đưa ra gợi ý.");
    reasonCodes.push("VISUAL_BODY_FAT_IGNORED");
  }
  if (input.bodyFatPct != null && bfUsable) {
    const kind: EvidenceKind = input.bodyFatSource === "MEASURED" ? "MEASURED" : "USER_ENTERED";
    evidence.push({
      label: "Tỷ lệ mỡ cơ thể",
      value: `${vn(input.bodyFatPct)}%`,
      kind,
      note: kind === "MEASURED" ? `InBody${measuredAgeDays != null ? `, đo cách đây ${measuredAgeDays} ngày` : ""}` : "Bạn tự nhập",
    });
  }

  // ── Gợi ý dựa trên mỡ cơ thể ─────────────────────────────────────────────────────────────────────
  if (bfUsable && sex && ageInBandRange) {
    const category = bodyFatCategory(sex, age, input.bodyFatPct!);
    const ffmi = computeFfmi(weightKg, heightCm, input.bodyFatPct!);
    const ref = FFMI_REFERENCE[sex];
    evidence.push({
      label: "Khối nạc trên chiều cao (FFMI)",
      value: vn(ffmi.ffmi),
      kind: "ESTIMATED",
      note: `Người trưởng thành BMI bình thường thường khoảng ${vn(ref.low)}–${vn(ref.high)}`,
    });
    const ffmiLowerHalf = ffmi.ffmi < (ref.low + ref.high) / 2;
    if (age < 20) caveats.push("Khoảng tham chiếu % mỡ được xây dựng cho người từ 20 tuổi, nên với bạn chỉ mang tính tham khảo.");
    caveats.push("Máy đo InBody có thể lệch khi cơ thể mất nước hoặc vừa ăn/tập xong. Hãy so sánh các lần đo cùng điều kiện.");
    if (stale) caveats.push(`Số đo InBody đã cũ (${measuredAgeDays} ngày). Đo lại để gợi ý chính xác hơn.`);
    const tier = (base: Confidence): Confidence => (stale || input.bodyFatSource === "USER_ENTERED" || age < 20 ? (base === "HIGH" ? "MEDIUM" : "LOW") : base);

    if (category === "OVERWEIGHT" || category === "OBESE") {
      if (bmi < BMI.UNDER) {
        // thiếu cân nhưng tỉ lệ mỡ cao: ít cơ, không phải quá nhiều cân. Không bao giờ có hướng giảm cân.
        reasonCodes.push("HIGH_BODY_FAT_UNDERWEIGHT");
        return {
          status: "RECOMMENDED", recommended: "MUSCLE_GAIN", options: ["MUSCLE_GAIN"], confidence: tier("MEDIUM"), basis: "BODY_FAT",
          headline: `Gợi ý: ${GOAL_VN.MUSCLE_GAIN}`,
          reasons: [
            `BMI ${vn(bmi)} thấp hơn khoảng bình thường nên không nên giảm cân, dù tỷ lệ mỡ ${vn(input.bodyFatPct!)}% khá cao.`,
            "Điều này thường cho thấy khối cơ còn ít. Tăng cơ có kiểm soát, ăn đủ đạm và năng lượng là hướng hợp lý.",
          ],
          caveats: [...caveats, "Nếu bạn sụt cân ngoài ý muốn, hãy đi khám."], evidence, reasonCodes, missing: [],
        };
      }
      if (bmi < BMI.BORDERLINE_ASIAN) {
        // mỡ cao ở cân nặng bình thường: thêm cơ quan trọng ngang giảm mỡ
        reasonCodes.push("HIGH_BODY_FAT_NORMAL_BMI");
        return {
          status: "USER_CHOICE", recommended: null, options: ["RECOMPOSITION", "WEIGHT_LOSS", "MUSCLE_GAIN"], confidence: tier("MEDIUM"), basis: "BODY_FAT",
          headline: "Tỷ lệ mỡ cao hơn khoảng khoẻ mạnh dù cân nặng bình thường",
          reasons: [
            `Tỷ lệ mỡ ${vn(input.bodyFatPct!)}% cao hơn khoảng tham khảo cho bạn, trong khi BMI ${vn(bmi)} vẫn bình thường.`,
            "Với người như vậy, tập sức mạnh và ăn đủ đạm quan trọng không kém giảm mỡ. Giảm mỡ + tăng cơ làm cả hai cùng lúc; bạn cũng có thể chọn riêng một hướng.",
          ],
          caveats, evidence, reasonCodes, missing: [],
        };
      }
      reasonCodes.push(category === "OBESE" ? "BODY_FAT_OBESE_RANGE" : "BODY_FAT_ABOVE_HEALTHY");
      return {
        status: "RECOMMENDED", recommended: "WEIGHT_LOSS", options: ["WEIGHT_LOSS", "RECOMPOSITION"], confidence: tier("HIGH"), basis: "BODY_FAT",
        headline: `Gợi ý: ${GOAL_VN.WEIGHT_LOSS}`,
        reasons: [
          `Tỷ lệ mỡ ${vn(input.bodyFatPct!)}% cao hơn khoảng khoẻ mạnh tham khảo cho người cùng giới và độ tuổi.`,
          "Khi tỷ lệ mỡ cao hơn khoảng khoẻ mạnh, giảm mỡ từ từ thường là hướng được ưu tiên.",
          RECOMP_HINT,
        ],
        caveats, evidence, reasonCodes, missing: [],
      };
    }
    if (category === "UNDER") {
      reasonCodes.push("BODY_FAT_BELOW_HEALTHY");
      return {
        status: "RECOMMENDED", recommended: "MUSCLE_GAIN", options: ["MUSCLE_GAIN", "MAINTENANCE"], confidence: tier("MEDIUM"), basis: "BODY_FAT",
        headline: `Gợi ý: ${GOAL_VN.MUSCLE_GAIN}`,
        reasons: [`Tỷ lệ mỡ ${vn(input.bodyFatPct!)}% thấp hơn khoảng tham khảo, nên không cần giảm thêm. Tăng cơ có kiểm soát là hướng hợp lý.`],
        caveats: [...caveats, "Nếu bạn sụt cân ngoài ý muốn, hãy đi khám."], evidence, reasonCodes, missing: [],
      };
    }
    // mỡ cơ thể khỏe mạnh
    if (bmi >= BMI.OVER) {
      reasonCodes.push("HIGH_BMI_HEALTHY_BODY_FAT");
      return {
        status: "USER_CHOICE", recommended: null, options: ["MAINTENANCE", "MUSCLE_GAIN"], confidence: tier("MEDIUM"), basis: "BODY_FAT",
        headline: "BMI cao nhưng tỷ lệ mỡ ở mức khoẻ mạnh",
        reasons: [
          `BMI ${vn(bmi)} nằm ở mức thừa cân, nhưng tỷ lệ mỡ ${vn(input.bodyFatPct!)}% vẫn trong khoảng khoẻ mạnh. BMI không phân biệt cơ với mỡ nên có thể bạn nhiều cơ.`,
          "Bạn không cần giảm cân chỉ vì BMI. Duy trì hoặc tăng cơ đều hợp lý.",
        ],
        caveats, evidence, reasonCodes, missing: [],
      };
    }
    if (ffmiLowerHalf) {
      reasonCodes.push("HEALTHY_FAT_LOW_FFMI");
      return {
        status: "RECOMMENDED", recommended: "MUSCLE_GAIN", options: ["MUSCLE_GAIN", "MAINTENANCE"], confidence: tier("MEDIUM"), basis: "BODY_FAT",
        headline: `Gợi ý: ${GOAL_VN.MUSCLE_GAIN}`,
        reasons: [
          `Tỷ lệ mỡ ${vn(input.bodyFatPct!)}% đang ở mức khoẻ mạnh nên không cần giảm mỡ.`,
          "Khối nạc trên chiều cao của bạn nằm ở nửa thấp của khoảng tham khảo, nên tăng cơ là hướng có nhiều dư địa nhất.",
        ],
        caveats: [...caveats, "Khoảng FFMI là mức tham chiếu của dân số, không phải mục tiêu cho riêng bạn."], evidence, reasonCodes, missing: [],
      };
    }
    reasonCodes.push("HEALTHY_COMPOSITION");
    return {
      status: "USER_CHOICE", recommended: null, options: ["MUSCLE_GAIN", "MAINTENANCE"], confidence: tier("MEDIUM"), basis: "BODY_FAT",
      headline: "Cơ thể bạn đang ở mức cân đối, bạn tự chọn hướng",
      reasons: [`Tỷ lệ mỡ ${vn(input.bodyFatPct!)}% và BMI ${vn(bmi)} đều trong khoảng khoẻ mạnh, nên cả duy trì lẫn tăng cơ đều hợp lý.`],
      caveats, evidence, reasonCodes, missing: [],
    };
  }

  // ── Gợi ý chỉ dựa BMI (không có con số mỡ dùng được) ────────────────────────────────────────────
  caveats.push("Gymini chưa có số đo tỷ lệ mỡ của bạn. BMI không phân biệt cơ với mỡ, nên hãy đo InBody để gợi ý chính xác hơn.");
  if (input.bodyFatPct != null && bfUsable && !sex) caveats.push("Khoảng tỷ lệ mỡ tham chiếu chỉ có cho nam và nữ, nên Gymini dùng BMI cho bạn.");
  if (input.bodyFatPct != null && bfUsable && !ageInBandRange) caveats.push("Khoảng tỷ lệ mỡ tham chiếu chỉ áp dụng đến 64 tuổi, nên Gymini dùng BMI cho bạn.");
  reasonCodes.push("BMI_ONLY");
  const trained = input.experienceLevel === "INTERMEDIATE" || input.experienceLevel === "ADVANCED";

  if (bmi >= BMI.OBESE) {
    reasonCodes.push("BMI_OBESE_RANGE");
    return { status: "RECOMMENDED", recommended: "WEIGHT_LOSS", options: ["WEIGHT_LOSS", "RECOMPOSITION"], confidence: "MEDIUM", basis: "BMI", headline: `Gợi ý: ${GOAL_VN.WEIGHT_LOSS}`,
      reasons: [`BMI ${vn(bmi)} ở mức béo phì theo phân loại của WHO, nên giảm mỡ từ từ là hướng nên ưu tiên.`], caveats, evidence, reasonCodes, missing: [] };
  }
  if (bmi >= BMI.OVER) {
    if (trained) {
      reasonCodes.push("BMI_HIGH_TRAINED");
      return { status: "USER_CHOICE", recommended: null, options: ["WEIGHT_LOSS", "RECOMPOSITION", "MAINTENANCE", "MUSCLE_GAIN"], confidence: "LOW", basis: "BMI", headline: "BMI cao, nhưng bạn đã tập luyện nên cần thêm số đo",
        reasons: [`BMI ${vn(bmi)} ở mức thừa cân, nhưng người tập luyện lâu năm có thể có BMI cao do nhiều cơ. Hãy đo InBody trước khi chọn giảm mỡ.`], caveats, evidence, reasonCodes, missing: [] };
    }
    return { status: "RECOMMENDED", recommended: "WEIGHT_LOSS", options: ["WEIGHT_LOSS", "RECOMPOSITION", "MAINTENANCE"], confidence: "LOW", basis: "BMI", headline: `Gợi ý: ${GOAL_VN.WEIGHT_LOSS}`,
      reasons: [`BMI ${vn(bmi)} cao hơn khoảng bình thường (18,5 đến 24,9), nên giảm mỡ là hướng thường được ưu tiên.`], caveats, evidence, reasonCodes, missing: [] };
  }
  if (bmi >= BMI.BORDERLINE_ASIAN) {
    reasonCodes.push("BMI_BORDERLINE_ASIAN");
    return { status: "USER_CHOICE", recommended: null, options: ["RECOMPOSITION", "WEIGHT_LOSS", "MAINTENANCE", "MUSCLE_GAIN"], confidence: "LOW", basis: "BMI", headline: "BMI ở ngưỡng cần để ý, bạn tự chọn hướng",
      reasons: [`BMI ${vn(bmi)} còn trong khoảng bình thường theo WHO, nhưng với người châu Á từ 23 trở lên đã bắt đầu tăng nguy cơ sức khoẻ. Giảm mỡ nhẹ hoặc duy trì đều hợp lý.`], caveats, evidence, reasonCodes, missing: [] };
  }
  if (bmi < BMI.UNDER) {
    reasonCodes.push("BMI_UNDERWEIGHT");
    return { status: "RECOMMENDED", recommended: "MUSCLE_GAIN", options: ["MUSCLE_GAIN", "MAINTENANCE"], confidence: "MEDIUM", basis: "BMI", headline: `Gợi ý: ${GOAL_VN.MUSCLE_GAIN}`,
      reasons: [`BMI ${vn(bmi)} thấp hơn khoảng bình thường, nên tăng cân theo hướng tăng cơ là hợp lý.`], caveats: [...caveats, "Nếu bạn sụt cân ngoài ý muốn, hãy đi khám."], evidence, reasonCodes, missing: [] };
  }
  return { status: "USER_CHOICE", recommended: null, options: ["MUSCLE_GAIN", "MAINTENANCE"], confidence: "LOW", basis: "BMI", headline: "BMI bình thường, bạn tự chọn hướng",
    reasons: [`BMI ${vn(bmi)} nằm trong khoảng bình thường, nên cả tăng cơ lẫn duy trì đều hợp lý. Chọn theo điều bạn muốn.`], caveats, evidence, reasonCodes, missing: [] };
}
