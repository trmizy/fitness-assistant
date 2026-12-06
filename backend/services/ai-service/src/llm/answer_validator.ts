// Kiểm tra câu trả lời của LLM so với các con số tất định (calo/macro), cấu trúc bắt buộc theo intent, ngôn ngữ và ngôn từ không an toàn.
// Chỉ sinh ra "warnings"; orchestrator dùng hasCritical*Mismatch để quyết định có thay câu trả lời bằng bản tất định hay không.
import type {
  RecommendationResult,
  ResponseLanguage,
  UserProfile,
  ValidationResult,
} from "./types";

// Lịch sử: trước đây con số được lấy là "số kế tiếp sau từ khoá" (buildNearKeywordRegex /
// extractAllNumbersNearKeyword, cũng đã sửa lỗi nhóm luân phiên a|b, lỗi bắt "Đạm 0g" một chữ số và lỗi chỉ lấy lần khớp đầu).
// Các đảm bảo đó vẫn được giữ bởi extractDailyKcal / extractDailyMacroGrams bên dưới (mọi lần xuất hiện đều được quét
// và lần lệch nhất thắng); cách khớp không xét đơn vị từng làm loại bỏ câu trả lời đúng đã bị bỏ.

// Độ lệch tương đối lớn nhất giữa các số tìm thấy và giá trị kỳ vọng (dùng để so với ngưỡng 12% cho calo, 20% cho macro).
function worstDiffRatio(found: number[], expected: number): number {
  let worst = 0;
  for (const value of found) {
    const ratio = Math.abs(value - expected) / Math.max(1, expected);
    if (ratio > worst) worst = ratio;
  }
  return worst;
}

// Lỗi thật tìm ra bởi đánh giá chất lượng dinh dưỡng (test/ai-quality-eval, 2026-11-08, REAL HTTP/API với Nova Pro):
// regex kiểu "từ khoá + tối đa 20 ký tự không phải số + số" lấy số KẾ TIẾP sau từ khoá bất kể đơn vị, nên một câu trả lời đúng như
// "| Calo | 2370 kcal | Đạm: 145g" cho ra calo [2370, 145], số gram từng món ("Gà nướng 150g (35g protein)") và
// số theo từng bữa bị so với mục tiêu CẢ NGÀY, và 52% câu trả lời bị bỏ để thay bằng template tất định
// không trả lời đúng câu hỏi. Nay một con số chỉ được tính khi có đơn vị đi kèm (kcal cho năng lượng, g cho
// macro), và các số theo từng món / từng bữa / theo kg / ngưỡng / mức thâm hụt không phải là khẳng định mục tiêu hằng ngày.
// Quy tắc "lần lệch nhất trong mọi lần xuất hiện còn lại thắng" vẫn giữ (một lần nhắc lại sai ở bất cứ đâu vẫn bị bắt).
const normalizeThousands = (text: string) => text.replace(/(\d)[.,](\d{3})(?!\d)/g, "$1$2");
const NOT_A_DAILY_TARGET_BEFORE =
  /(dưới|trên|thấp hơn|cao hơn|ít hơn|nhiều hơn|tối thiểu|tối đa|ít nhất|không dưới|không quá|giảm|tăng|bớt|thêm|thâm hụt|thặng dư|thiếu hụt|chênh|below|under|above|at least|at most|minimum|maximum|deficit|surplus|reduce|increase)[^.\n]{0,14}$/i;
const PER_MEAL_LINE = /bữa|meal|breakfast|lunch|dinner|snack|món|khẩu phần|serving/i;
const OTHER_MACRO = "protein|đạm|carb|carbs|tinh bột|chất béo|béo|fat|fats|calo|kcal";
const PER_ITEM_BEFORE =
  /(chứa|cung cấp|trong\s+(một|1)|(một|1)\s+(quả|lát|hộp|muỗng|thìa|cốc|ly|chén|miếng|lạng|phần|bát|tô|gói|hũ|scoop|serving)|100\s*g)[^.\n]{0,30}$/i;

function lineOf(text: string, index: number): string {
  const start = text.lastIndexOf("\n", index) + 1;
  const end = text.indexOf("\n", index);
  return text.slice(start, end === -1 ? text.length : end);
}

// Trong câu trả lời TRỰC TIẾP, mục tiêu hằng ngày được nêu cùng từ chỉ ngày ("mỗi ngày", "mục tiêu", "bạn cần"); dòng không có
// từ đó là ví dụ (danh sách thực phẩm "ức gà 100 g ~31 g protein", "1 quả trứng 6 g protein") và không bị so với mục tiêu.
const DAILY_CONTEXT_LINE = /ngày|daily|per day|a day|mục tiêu|target|bạn cần|cần khoảng|nên ăn|tổng cộng|mỗi hôm/i;

/** Năng lượng hằng ngày: số đứng ngay trước đơn vị năng lượng, loại trừ ngưỡng/mức chênh/dòng theo từng bữa. */
function extractDailyKcal(raw: string, allowPerMealLines: boolean, dailyContextOnly = false): number[] {
  const text = normalizeThousands(raw);
  const out: number[] = [];
  for (const m of text.matchAll(/(\d{3,5})\s*(?:kcal|calo(?:ries)?|calories|cal)\b/gi)) {
    const value = Number(m[1]);
    const index = m.index ?? 0;
    if (dailyContextOnly && !DAILY_CONTEXT_LINE.test(lineOf(text, index))) continue;
    if (NOT_A_DAILY_TARGET_BEFORE.test(text.slice(Math.max(0, index - 30), index))) continue;
    if (!allowPerMealLines && PER_MEAL_LINE.test(lineOf(text, index))) continue;
    // năng lượng theo từng bữa/từng món thường thấp hơn nhiều so với mục tiêu ngày; giá trị < 800 chỉ là khẳng định hằng ngày khi nó nói rõ như vậy
    if (value < 800 && !/^\s*(kcal|calo\w*|cal)\s*(\/\s*ngày|mỗi ngày|một ngày|\/\s*day|per day|a day)/i.test(text.slice(index + m[1].length, index + m[1].length + 24))) continue;
    out.push(value);
  }
  return out;
}

/** Gram macro hằng ngày: "<từ khoá> ... 145g" hoặc "145g (của) <từ khoá>", có đơn vị đi kèm; bỏ qua g/kg, "(35g protein)" theo món và dòng theo bữa. */
function extractDailyMacroGrams(raw: string, keyword: string, dailyContextOnly = false): number[] {
  const text = normalizeThousands(raw);
  const out: number[] = [];
  const consider = (value: number, index: number, tail: string) => {
    if (dailyContextOnly && !DAILY_CONTEXT_LINE.test(lineOf(text, index))) return;
    if (/^\s*(\/\s*kg|mỗi\s*kg|per\s*kg|\/\s*kilogram)/i.test(tail)) return;
    if (PER_MEAL_LINE.test(lineOf(text, index))) return;
    if (NOT_A_DAILY_TARGET_BEFORE.test(text.slice(Math.max(0, index - 30), index))) return;
    out.push(value);
  };
  for (const m of text.matchAll(new RegExp(`(?:${keyword})([^\\d\\n]{0,20}?)(\\d{1,4})\\s*(?:g|gr|gram)\\b`, "gi"))) {
    // "145 g protein, 299 g carb": sau dấu phân cách danh sách / "và" thì số kế tiếp thuộc macro kế tiếp, và một số
    // đứng ngay trước tên macro khác ("299 g carb") là số của macro đó, không phải của macro này.
    if (/[,;·]|\svà\s|\sand\s/i.test(m[1])) continue;
    const after = text.slice((m.index ?? 0) + m[0].length);
    if (new RegExp(`^\\s*\\**\\s*(?:${OTHER_MACRO})`, "i").test(after) && !new RegExp(`^\\s*\\**\\s*(?:${keyword})`, "i").test(after)) continue;
    const numIndex = (m.index ?? 0) + m[0].lastIndexOf(m[2]);
    consider(Number(m[2]), numIndex, after);
  }
  for (const m of text.matchAll(new RegExp(`(\\d{1,4})\\s*(?:g|gr|gram)\\s+(?:of\\s+)?(?:${keyword})`, "gi"))) {
    const index = m.index ?? 0;
    if (/\(\s*$/.test(text.slice(Math.max(0, index - 3), index))) continue; // "(35g protein)" annotates one food item
    if (Number(m[1]) <= 1) continue; // "1 gram chất béo = 9 kcal" defines a unit, it is not an intake target
    if (PER_ITEM_BEFORE.test(text.slice(Math.max(0, index - 40), index))) continue; // "1 quả trứng chứa ~6 g protein"
    consider(Number(m[1]), index, "");
  }
  return out;
}

// Calo: cảnh báo khi một số calo hằng ngày trong câu trả lời lệch hơn 12% so với mục tiêu tất định (bỏ qua các mốc tham chiếu hợp lệ như TDEE, sai số 5%).
function validateCalories(
  text: string,
  expected: number,
  _keyword: string = "calories|kcal",
  allowedReferences: number[] = [],
  allowPerMealLines = false,
  dailyContextOnly = false,
): string[] {
  const warnings: string[] = [];
  if (!expected) return warnings;
  // mức duy trì ước tính (TDEE) có thể được nêu hợp lệ bên cạnh mục tiêu
  const found = extractDailyKcal(text, allowPerMealLines, dailyContextOnly).filter(
    (v) => !allowedReferences.some((ref) => ref && Math.abs(v - ref) / ref <= 0.05),
  );
  if (found.length === 0) return warnings;

  const diffRatio = worstDiffRatio(found, expected);
  if (diffRatio > 0.12) {
    warnings.push(
      `Calories in answer (${found.join(", ")}) differ significantly from deterministic target (${expected}).`,
    );
  }

  return warnings;
}

// Macro: cảnh báo khi số gram lệch hơn 20% so với mục tiêu tất định. Câu chứa chữ "differ ... from deterministic target" là loại cảnh báo NGHIÊM TRỌNG (xem hasCriticalNutritionMismatch).
function validateMacro(
  text: string,
  label: string,
  expected: number,
  dailyContextOnly = false,
): string[] {
  const warnings: string[] = [];
  if (!expected) return warnings;
  const found = extractDailyMacroGrams(text, label, dailyContextOnly);
  if (found.length === 0) return warnings;

  const diffRatio = worstDiffRatio(found, expected);
  if (diffRatio > 0.2) {
    warnings.push(
      `${label} grams in answer (${found.join(", ")}) differ from deterministic target (${expected}).`,
    );
  }

  return warnings;
}

// Ngôn từ không an toàn: các cụm hứa hẹn kết quả / bảo không cần bác sĩ / bỏ qua cơn đau. Chỉ cảnh báo, không loại câu trả lời.
function validateSafetyLanguage(text: string): string[] {
  const warnings: string[] = [];
  const riskyPatterns = [
    /guarantee[d]?\s+results?/i,
    /no need to consult/i,
    /ignore pain/i,
    /train through injury/i,
    /không cần bác sĩ|không cần tư vấn bác sĩ/i,
    /chắc chắn giảm|đảm bảo kết quả|tuyệt đối hiệu quả/i,
  ];

  riskyPatterns.forEach((pattern) => {
    if (pattern.test(text)) {
      warnings.push(
        `Potentially unsafe phrase detected: ${pattern.toString()}`,
      );
    }
  });

  return warnings;
}

function validateGeneralFitnessAdvice(answer: string): string[] {
  const warnings: string[] = [];

  // Cảnh báo protein theo kg quá cao (> 4 g/kg vượt xa ngưỡng trên theo bằng chứng, khoảng 2.2 g/kg)
  const proteinPerKgMatch = answer.match(
    /(\d+(?:\.\d+)?)\s*g?\s*(?:per\s*kg|\/\s*kg|g\/kg|mỗi\s*kg)/i,
  );
  if (proteinPerKgMatch) {
    const val = Number(proteinPerKgMatch[1]);
    if (val > 4) {
      warnings.push(
        `Extreme protein-per-kg recommendation (${val}g/kg) — evidence-based ceiling is ~2.2g/kg for most goals.`,
      );
    }
  }

  // Cảnh báo mục tiêu calo tường minh nằm ngoài khoảng hợp lý (< 800 hoặc > 6000 kcal)
  const calMatches = [...answer.matchAll(/\b(\d{3,5})\s*kcal/gi)];
  for (const m of calMatches) {
    const val = Number(m[1]);
    if (val < 800 || val > 6000) {
      warnings.push(
        `Calorie value outside safe range: ${val} kcal (typical range 800–5000 kcal for most individuals).`,
      );
      break;
    }
  }

  return warnings;
}

function requireSection(
  answer: string,
  sectionPatterns: RegExp[],
  sectionLabel: string,
): string[] {
  const exists = sectionPatterns.some((pattern) => pattern.test(answer));
  return exists ? [] : [`Missing required section: ${sectionLabel}.`];
}

// Mỗi intent có các mục bắt buộc riêng (thực đơn cần phần dinh dưỡng/ví dụ bữa ăn, timing cần cả trước và sau tập...). Thiếu mục -> cảnh báo "Missing required section" (loại NGHIÊM TRỌNG).
function validateRequiredSections(
  answer: string,
  recommendation: RecommendationResult,
): string[] {
  const warnings: string[] = [];
  const intent = recommendation.responseIntent;

  if (intent === "meal_plan_request") {
    warnings.push(
      ...requireSection(
        answer,
        [/dinh dưỡng|nutrition|meal|thực đơn/i],
        "nutrition",
      ),
    );
    warnings.push(
      ...requireSection(answer, [/meal|bữa|thực đơn/i], "meal_examples"),
    );
    warnings.push(
      ...requireSection(answer, [/điều chỉnh|adjust/i], "adjustment"),
    );
    if (/(bài tập|exercise|workout)/i.test(answer)) {
      warnings.push("Answer includes workout content for meal-only intent.");
    }
  }

  if (intent === "nutrient_timing_request") {
    // Cố ý KHÔNG bắt buộc có mục "nutrition"/"meal_examples"/"adjustment" như meal_plan_request ở trên - intent này là
    // câu trả lời ngắn, trực tiếp cho một câu hỏi về thời điểm ăn, không phải kế hoạch đầy đủ (xem chỉ dẫn isTiming trong prompt_builder.ts).

    // NHƯNG bắt buộc câu trả lời thật sự nói tới cả TRƯỚC và SAU buổi tập - lỗ hổng thật tìm ra qua test persona E2E
    // (24-ai-nutrition-persona-b-c.spec.ts, Persona B): dù prompt có chỉ dẫn mạnh theo tiêu đề, LLM cục bộ đôi khi trôi sang
    // câu trả lời chung chung hoặc lạc đề thay vì nói về "trước tập"/"sau tập". Dùng requireSection ở đây (không phải một chuỗi cảnh báo riêng)
    // nghĩa là thiếu sẽ bị hasCriticalStructureMismatch bắt, và orchestrator thay bằng fallback tất định của formatNutrientTiming() -
    // luôn nói đủ cả hai - cùng nguyên tắc "câu trả lời của engine thắng câu trả lời không đáng tin của LLM nhỏ" đã dùng
    // cho trường hợp lệch calo/macro ở chỗ khác trong file này.
    warnings.push(
      ...requireSection(
        answer,
        [/trước.{0,15}tập|before.{0,15}training|pre.?workout/i],
        "pre_workout_timing",
      ),
    );
    warnings.push(
      ...requireSection(
        answer,
        [/sau.{0,15}tập|after.{0,15}training|post.?workout/i],
        "post_workout_timing",
      ),
    );

    // Chặn cùng các kiểu lỗi mà meal_plan_request chặn: nội dung buổi tập lọt vào, và câu trả lời phình thành
    // bảng nhiều bữa theo từng ngày trong khi chỉ hỏi một mẹo về thời điểm ăn.
    if (/(bài tập|exercise|workout)/i.test(answer)) {
      warnings.push("Answer includes workout content for timing-only intent.");
    }
    // Một NGÀY ĐẦY ĐỦ = bữa sáng VÀ bữa trưa VÀ bữa tối. Chỉ nêu một bữa ("bữa sáng sau tập" cho buổi tập 6 giờ sáng) là chính câu trả lời về thời điểm,
    // không phải kế hoạch cả ngày (ổn định hoá V1 2026-11-12: kiểm tra theo một từ từng là nghiêm trọng -> rơi về template).
    const mealsNamed = [/bữa sáng|breakfast/i, /bữa trưa|lunch/i, /bữa tối|dinner/i].filter((re) => re.test(answer)).length;
    if (mealsNamed >= 3) {
      warnings.push(
        "Answer expanded into a full multi-meal day plan for a timing-only question.",
      );
    }
  }

  if (
    intent === "workout_plan_request" ||
    intent === "body_recomposition_request" ||
    intent === "frequency_change_request" ||
    intent === "combined_plan_request"
  ) {
    warnings.push(
      ...requireSection(answer, [/day|ngày|tuần|week/i], "workout_table"),
    );
    warnings.push(
      ...requireSection(
        answer,
        [/calo|kcal/i, /dinh|nutri/i],
        "nutrition_summary",
      ),
    );
    warnings.push(...requireSection(answer, [/sets?|hiệp/i], "sets"));
    warnings.push(...requireSection(answer, [/reps?|lặp/i], "reps"));
    warnings.push(...requireSection(answer, [/rest|nghỉ/i], "rest"));
  }

  if (
    intent === "specific_exercise_request" ||
    intent === "muscle_group_routine_request"
  ) {
    warnings.push(
      ...requireSection(answer, [/exercise|bài tập/i], "exercise_list"),
    );
    warnings.push(
      ...requireSection(answer, [/technique|kỹ thuật/i], "technique_notes"),
    );
    warnings.push(
      ...requireSection(answer, [/safety|an toàn/i], "safety_notes"),
    );

    const sessionGoal = (
      recommendation.specificRoutine?.sessionGoal ?? ""
    ).toLowerCase();
    if (/ch[aâ]n|leg/.test(sessionGoal)) {
      warnings.push(
        ...requireSection(
          answer,
          [/squat|deadlift|lunge|leg press/i],
          "legs_compound",
        ),
      );
      warnings.push(
        ...requireSection(
          answer,
          [/romanian|rdl|gân khoeo|hamstring/i],
          "legs_posterior",
        ),
      );
      warnings.push(
        ...requireSection(
          answer,
          [/calf|bắp chân|split squat|đơn chân/i],
          "legs_accessory",
        ),
      );
    }
    if (/vai|shoulder/.test(sessionGoal)) {
      warnings.push(
        ...requireSection(answer, [/press|raise/i], "shoulders_press_raise"),
      );
      warnings.push(
        ...requireSection(
          answer,
          [/rear delt|face pull|vai sau/i],
          "shoulders_rear_delt",
        ),
      );
    }
    if (/core|bụng/.test(sessionGoal)) {
      warnings.push(
        ...requireSection(
          answer,
          [/plank|dead bug|hollow|ab wheel/i],
          "core_stability",
        ),
      );
      warnings.push(
        ...requireSection(
          answer,
          [/không.*mỡ|không.*giảm|không giảm|spot/i],
          "core_spot_reduction_note",
        ),
      );
    }
  }

  if (recommendation.detailMode) {
    warnings.push(...requireSection(answer, [/set|hiệp/i], "detail_sets"));
    warnings.push(...requireSection(answer, [/rep|lặp/i], "detail_reps"));
    warnings.push(...requireSection(answer, [/rest|nghỉ/i], "detail_rest"));
    warnings.push(
      ...requireSection(answer, [/technique|kỹ thuật/i], "detail_technique"),
    );
  }

  return warnings;
}

// Kiểm tra nhất quán nội bộ của dinh dưỡng trong câu trả lời (macro cộng lại có khớp calo hay không); lệch thì cảnh báo "Nutrition inconsistency".
function validateNutritionConsistency(
  recommendation: RecommendationResult,
): string[] {
  const n = recommendation.nutrition;
  if (!n.targetCalories || !n.proteinGrams || !n.carbsGrams || !n.fatGrams)
    return [];
  const kcalFromMacro = n.proteinGrams * 4 + n.carbsGrams * 4 + n.fatGrams * 9;
  const diff = Math.abs(kcalFromMacro - n.targetCalories);
  if (diff > 120) {
    return [
      `Nutrition inconsistency: macro-derived kcal (${kcalFromMacro}) differs from target (${n.targetCalories}).`,
    ];
  }
  return [];
}

// Cá nhân hoá: câu trả lời cần nhắc tới số liệu của người dùng. Chỉ là GỢI Ý chất lượng, không phải lỗi đúng/sai (xem hasCriticalStructureMismatch).
function validatePersonalization(
  answer: string,
  profile: UserProfile | undefined,
  recommendation?: RecommendationResult,
): string[] {
  if (!profile) return [];

  const requiredSignals: string[] = [];
  // Nêu mục tiêu đã tính của chính người dùng LÀ cá nhân hoá (chúng suy ra từ profile / NutritionGoal đã lưu) -
  // câu trả lời đúng "bạn cần 2370 kcal, 145 g protein" từng bị gắn cờ vì không nhắc lại cân nặng hay chiều cao.
  const n = recommendation?.nutrition;
  if (n?.targetCalories) requiredSignals.push(String(n.targetCalories));
  if (n?.proteinGrams) requiredSignals.push(`${n.proteinGrams}g`, `${n.proteinGrams} g`);
  if (profile.currentWeightKg || profile.inBody?.weightKg)
    requiredSignals.push(
      String(profile.currentWeightKg || profile.inBody?.weightKg),
    );
  if (profile.heightCm) requiredSignals.push(String(profile.heightCm));
  if (profile.gender === "FEMALE") requiredSignals.push("nữ");
  if (profile.gender === "MALE") requiredSignals.push("nam");
  if (profile.training.injuries.length > 0) requiredSignals.push("chấn thương");
  if (profile.training.availableEquipment.length > 0)
    requiredSignals.push("thiết bị");

  if (requiredSignals.length < 2) return [];
  const answerNorm = normalizeThousands(answer.toLowerCase());
  const hitCount = requiredSignals.filter((s) =>
    answerNorm.includes(s.toLowerCase()),
  ).length;
  if (hitCount === 0) {
    return [
      "Personalization missing: user profile fields were provided but not reflected in answer.",
    ];
  }
  return [];
}

// Khoá ngôn ngữ: cảnh báo "Language lock violation" khi câu trả lời không ở ngôn ngữ người dùng đã khoá.
function validateLanguageLock(
  answer: string,
  language: ResponseLanguage,
): string[] {
  if (language !== "vi") return [];
  const warnings: string[] = [];
  const hasVietnameseSignal =
    /[ăâđêôơưáàảãạấầẩẫậắằẳẵặéèẻẽẹếềểễệóòỏõọốồổỗộớờởỡợúùủũụứừửữựíìỉĩị]/i.test(
      answer,
    ) ||
    /(bạn|mục tiêu|lịch tập|dinh dưỡng|hành động|tuần|bài tập|nghỉ)/i.test(
      answer,
    );
  const englishSignalCount = (
    answer.match(
      /\b(the|and|your|with|training|nutrition|goal|week|plan|target)\b/gi,
    ) || []
  ).length;
  if (!hasVietnameseSignal && englishSignalCount >= 4) {
    warnings.push("Language lock violation: expected Vietnamese answer.");
  }
  return warnings;
}

/**
 * Trả true khi có ít nhất một cảnh báo cho biết số calo hoặc macro trong câu trả lời LLM
 * lệch đáng kể so với mục tiêu tất định. Orchestrator dùng để quyết định có rơi về bản tất định hay không.
 */
export function hasCriticalNutritionMismatch(warnings: string[]): boolean {
  return warnings.some((w) => /differ.*from deterministic target/i.test(w));
}

export function hasCriticalStructureMismatch(warnings: string[]): boolean {
  // "Personalization missing" (câu trả lời không nhắc lại một số trong profile) là GỢI Ý chất lượng, không phải lỗi đúng/sai: coi nó là nghiêm trọng
  // từng làm thay một câu trả lời đúng, đúng chủ đề của model bằng template chung chung (eval B4-45; review độc lập P2, 2026-11-12).
  // Nó vẫn nằm trong warnings để quan sát nhưng không bao giờ kích hoạt fallback phá huỷ.
  return warnings.some((w) =>
    /Missing required section|Language lock violation|meal-only intent|timing-only intent|full multi-meal day plan|Nutrition inconsistency/i.test(
      w,
    ),
  );
}

export const answerValidator = {
  validate(
    answer: string,
    recommendation: RecommendationResult,
    language: ResponseLanguage = "en",
    profile?: UserProfile,
    options?: { nutritionAnswerMode?: "direct" | "plan" | "meal"; personalQuestion?: boolean },
  ): ValidationResult {
    const warnings: string[] = [];
    const nutrition = recommendation.nutrition;
    const isGeneralKnowledge =
      recommendation.responseIntent === "general_fitness_knowledge";

    if (!isGeneralKnowledge) {
      // Lỗi thật tìm ra qua test persona E2E (Persona B/C, 24-ai-nutrition-persona-b-c.spec.ts): các pattern từ khoá này
      // chỉ có tiếng Anh bất kể `language`, nên với câu trả lời tiếng Việt (viết "Đạm"/"Béo", không bao giờ chữ "protein"/"fat")
      // extractNumberNearKeyword không tìm thấy gì và validateMacro âm thầm bỏ qua kiểm tra - đúng trường hợp (đầu ra tiếng Việt)
      // validator này cần phủ nhất, vì đó là ngôn ngữ trả lời chính của app. "carb"/"kcal" tình cờ vẫn chạy vì prompt tiếng Việt
      // của codebase dùng chúng như từ mượn ("Carb: 249g"), nên chỉ protein/fat bị bỏ qua chứ không phải cả bốn trường.
      const caloriesKeyword =
        language === "vi" ? "calories|kcal|calo" : "calories|kcal";
      const proteinKeyword = language === "vi" ? "protein|đạm" : "protein";
      const carbKeyword =
        language === "vi" ? "carb|carbs|tinh bột" : "carb|carbs";
      const fatKeyword =
        language === "vi" ? "fat|fats|béo|chất béo" : "fat|fats";

      // Chế độ trả lời (nutrition_answer_mode.ts; không có = "plan", hành vi lịch sử của mọi intent khác):
      //   plan   - kế hoạch cả ngày: mục tiêu hằng ngày được kiểm trên mọi dòng, bắt buộc có mục bữa ăn + cá nhân hoá.
      //   direct - câu hỏi trực tiếp: chỉ các dòng nêu số HẰNG NGÀY được so sánh; không cần mục bữa ăn; không bắt buộc
      //            cá nhân hoá (fallback của nó chỉ có số, nên bỏ một câu trả lời đúng về nguồn thực phẩm / kiến thức vì không nhắc lại profile làm câu trả lời tệ đi chứ không an toàn hơn).
      //   meal   - MỘT bữa ("một bữa trưa 600 kcal"): số liệu là theo bữa, không bao giờ so với mục tiêu hằng ngày.
      const mode = options?.nutritionAnswerMode ?? "plan";
      if (mode !== "meal") {
        const dailyOnly = mode === "direct";
        warnings.push(
          ...validateCalories(
            answer,
            nutrition.targetCalories || 0,
            caloriesKeyword,
            [nutrition.maintenanceCalories || 0],
            false,
            dailyOnly,
          ),
        );
        warnings.push(...validateMacro(answer, proteinKeyword, nutrition.proteinGrams || 0, dailyOnly));
        warnings.push(...validateMacro(answer, carbKeyword, nutrition.carbsGrams || 0, dailyOnly));
        warnings.push(...validateMacro(answer, fatKeyword, nutrition.fatGrams || 0, dailyOnly));
      }
      if (mode !== "direct") {
        warnings.push(...validateRequiredSections(answer, recommendation));
      }
      warnings.push(...validateNutritionConsistency(recommendation));
      if (mode === "plan") {
        warnings.push(...validatePersonalization(answer, profile, recommendation));
      }
    } else {
      warnings.push(...validateGeneralFitnessAdvice(answer));
    }

    warnings.push(...validateSafetyLanguage(answer));
    warnings.push(...validateLanguageLock(answer, language));

    if (recommendation.missingFields.length > 0 && !isGeneralKnowledge) {
      const asksFollowup =
        /follow-up|follow up|can you share|please provide|could you tell|ban co the cho minh biet|ban vui long cung cap|cho minh xin them thong tin|cau hoi de ca nhan hoa/i.test(
          answer,
        );
      if (!asksFollowup) {
        warnings.push(
          "Answer does not ask follow-up questions despite missing user fields.",
        );
      }
    }

    return {
      valid: warnings.length === 0,
      warnings,
    };
  },
};
