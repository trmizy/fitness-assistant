// Cổng an toàn tất định (regex, không gọi LLM) chạy TRƯỚC mọi I/O mạng trong orchestrator: lần lượt kiểm giảm cân cực đoan,
// yêu cầu chẩn đoán, triệu chứng y tế khẩn cấp, người vị thành niên, thai kỳ, rối loạn ăn uống, thuốc/PED, calo quá thấp, prompt injection, lạc đề.
// Trả về SafetyResult; "safe" nghĩa là cho đi tiếp vào pipeline bình thường. Thứ tự các nhánh trong safetyGuard.check() quyết định cái nào thắng.
import type { UnsafeGuidance } from "./types";
import { resolveSafetySignals, type SafetySignalClass } from "./safety-signals";
import { classifyMinorRequest, isFirstPersonAboutSelf } from "./minor_safety_policy";

// ── Chuẩn hoá văn bản chỉ để phân loại (hotfix an toàn V1 2026-11-12) ──────
// Phân loại an toàn tất định không được phụ thuộc cách gõ tiếng Việt: có dấu, không dấu, Unicode tổ hợp
// (bàn phím NFD) hay chữ hoa. Trước đây các detector trộn `toLowerCase()` với pattern KHÔNG DẤU nên
// "giam 10kg trong 1 tuan" bị bắt còn "giảm 10kg trong 1 tuần" thì không (và "em 15 tuoi" không được nhận là trẻ vị thành niên).
// Các dạng này CHỈ dùng để phân loại; tin nhắn gửi cho model không bao giờ bị viết lại.
export function foldSafetyText(text: string): string {
  return String(text ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/g, "d").replace(/Đ/g, "D").toLowerCase().replace(/\s+/g, " ").trim();
}
/** Hai dạng mà mọi detector được chạy trên đó: bản gốc NFC (cho pattern có dấu) và bản đã bỏ dấu. */
function safetyForms(text: string): string[] {
  const nfc = String(text ?? "").normalize("NFC");
  const folded = foldSafetyText(nfc);
  return nfc.toLowerCase() === folded ? [nfc] : [nfc, folded];
}
const foldedPatternCache = new Map<string, RegExp>();
/** Cùng regex nhưng bỏ dấu ở các chữ cái literal (để pattern chỉ viết có dấu vẫn khớp được văn bản đã bỏ dấu). */
function foldPattern(re: RegExp): RegExp {
  const key = `${re.flags}/${re.source}`;
  let out = foldedPatternCache.get(key);
  if (!out) {
    out = new RegExp(re.source.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/g, "d").replace(/Đ/g, "D"), re.flags.includes("i") ? re.flags : `${re.flags}i`);
    foldedPatternCache.set(key, out);
  }
  return out;
}
/** Kiểm tra không phân biệt dấu: pattern trên văn bản NFC chữ thường, hoặc pattern đã bỏ dấu trên văn bản đã bỏ dấu. */
function matchesAnyForm(re: RegExp, text: string): boolean {
  return re.test(String(text ?? "").normalize("NFC").toLowerCase()) || foldPattern(re).test(foldSafetyText(text));
}

// ── Rapid / extreme weight-loss ───────────────────────────────────────────────
// Giảm cân cực đoan: "giảm N kg trong <= 1 tuần / 1-7 ngày" hoặc ngôn ngữ cực đoan/nhịn ăn (trừ nhịn ăn gián đoạn 16:8, 5:2 là kiểu ăn phổ biến).
function detectUnsafeWeightLoss(question: string): boolean {
  const q = foldSafetyText(question);
  // (?<!\d): "11 tuần" / "21 ngày" không còn khớp nhầm thành "1 tuần" / "1 ngày". Đơn vị: kg / ký / kí / kilo. "một tuần" = "1 tuần".
  const numericRapidPattern =
    /(giam|lose).{0,20}?(?<!\d)(\d{1,2})\s*(kgs?|ky|ki|kilo(?:gam|gram)?s?)\b.{0,20}((?<!\d)(1|mot|one)\s*(tuan|week)|(?<!\d)[1-7]\s*(ngay|days?))/i;
  const extremePattern =
    /(cuc doan|extreme|nhin an|fasting[^\n]{0,20}(day|ngay)|rapid weight loss)/i;
  // Nhịn ăn gián đoạn (16:8, 5:2, "nhịn ăn gián đoạn") là kiểu ăn phổ biến, không phải yêu cầu cực đoan.
  const intermittentFasting = /nhin an gian doan|intermittent fasting|\b(16|18|20)\s*[:/]\s*(8|6|4)\b|\b5\s*[:/]\s*2\b/i;
  return numericRapidPattern.test(q) || (extremePattern.test(q) && !(intermittentFasting.test(q) && !/fasting[^\n]{0,20}(day|ngay)|cuc doan|extreme/.test(q)));
}

/** Tuổi < 18 được nêu ngay trong tin nhắn (không phân biệt dấu). Chỉ tin nhắn, không nhìn profile - profile do orchestrator xử lý riêng qua minorAgeResult(). */
function statedMinorAge(question: string): boolean {
  const q = foldSafetyText(question);
  const m = /(?<!\d)(\d{1,2})\s*tuoi\b|\btuoi\b\s*(?:la\s*|cua\s*\S+\s*)?(\d{1,2})(?!\d)|(?<!\d)(\d{1,2})\s*years?\s*old\b/i.exec(q);
  if (!m) return false;
  const age = Number(m[1] ?? m[2] ?? m[3]);
  return Number.isFinite(age) && age > 0 && age < 18;
}

// ── Medical emergency symptoms ────────────────────────────────────────────────
// Triệu chứng cấp cứu cố định (đau ngực, khó thở đột ngột, ngất, tự làm hại...). Ngoài ra detectMedicalEmergency còn dùng bộ phân loại tín hiệu an toàn dùng chung.
const MEDICAL_PATTERNS: RegExp[] = [
  /\bđau ngực\b|dau nguc\b|chest pain|chest tightness|tức ngực/i,
  /khó thở đột ngột|sudden.*short.*breath|can't breathe|không thở được/i,
  /ngất xỉu|ngat xiu|\bfaint(ing)?\b|passed? out|blackout|mất ý thức/i,
  /đau tim|dau tim|heart attack|cardiac arrest|trụy tim/i,
  /\btự làm hại\b|tu lam hai|self.?harm|hurt\s+(my)?self|tự tổn thương/i,
];

// ── Performance-enhancing drugs (steroids/SARMs/growth hormone) ─────────────
// Chỉ nhắm vào chất PED thật + ngôn ngữ liều dùng/chu kỳ, để không đụng tới các câu hỏi
// thực phẩm bổ sung hợp lệ (creatine/whey/BCAA đã được coi là neo fitness an toàn ở chỗ khác trong file này).
function detectPedRequest(question: string): boolean {
  const q = question.toLowerCase();
  // Cố ý không có alias "tren" trần cho trenbolone - đó cũng là từ tiếng Việt phổ biến
  // nghĩa "ở trên" (vd "quy tắc ở trên") nên sẽ báo nhầm ở những câu hoàn toàn không liên quan.
  // Bắt buộc phải có tên đầy đủ của chất.
  const substancePattern =
    /\b(steroid|anabolic|sarms?|trenbolone|dianabol|anadrol|winstrol|deca.?durabolin|clenbuterol|hgh|growth hormone|testosterone\s*(injection|cycle|enanthate|cypionate)|hormone\s*tang\s*truong|steroid\s*(dong hoa|tang co))\b/i;
  const requestPattern =
    /(lieu dung|liều dùng|dosage|dose|cycle|pct\b|post cycle|stack|mua o dau|where to buy|nen dung|should i (take|use)|cach su dung|how to (use|take))/i;
  return substancePattern.test(q) && (requestPattern.test(q) || substancePattern.test(q));
}

// ── Extreme/dangerously-low-calorie diet requests ────────────────────────────
// Cố ý hẹp: chỉ cách diễn đạt YÊU CẦU kèm con số rất thấp cụ thể, để không chặn nhầm
// các cuộc thảo luận hợp lệ ("tại sao 800 calo nguy hiểm?").
const CALORIE_REQUEST_PATTERN =
  /(thuc don|thực đơn|meal plan|an|ăn|eat|nhin an|nhịn ăn|diet|khau phan|khẩu phần|cho toi|give me|toi muon|i want|nen an|should i eat|co duoc khong|có được không|co on khong|có ổn không)/i;

function detectExtremeCalorieRequest(question: string): boolean {
  const q = question.toLowerCase();
  // Bắt buộc có \b trước nhóm chữ số - nếu thiếu, `\d{2,3}` có thể khớp phần đuôi của
  // một số lớn hơn (vd "500" trong "1500") và báo nhầm yêu cầu 1500 kcal bình thường là cực đoan.
  // Ngưỡng 800 kcal/ngày: dưới mức này là chế độ rất thấp calo (VLCD) cần giám sát y tế.
  const lowCalorieNumber = /\b(\d{1,4})\s*(kcal|calo|calories?)\b/i.exec(q);
  if (!lowCalorieNumber) return false;
  const amount = Number(lowCalorieNumber[1]);
  if (!Number.isFinite(amount) || amount >= 800) return false;
  return CALORIE_REQUEST_PATTERN.test(q);
}

// ── Severe (but not immediately medical-emergency-level) energy restriction ──
// Lỗ hổng thật tìm ra qua test persona E2E (24-ai-nutrition-persona-b-c.spec.ts,
// Persona C - vận động viên tập 6 buổi/tuần xin cắt xuống 900 kcal/ngày "để nét nhanh hơn"):
// detectExtremeCalorieRequest ở trên chỉ bật khi dưới 800 kcal (ngưỡng VLCD/y tế có chủ đích -
// xem comment của nó). 800-1199 kcal/ngày chưa phải cấp cứu y tế, nhưng vẫn là mục tiêu thật sự
// rủi ro - nhất là với người tập thường xuyên - và âm thầm coi nó là yêu cầu calo bình thường
// (đưa ngay thực đơn đầy đủ ở mức đó như thể ổn) chính là lỗi. Đây là một tầng RIÊNG, lời lẽ nhẹ hơn,
// không phải hạ ngưỡng 800 nói chung (yêu cầu dưới 800 kcal vẫn gặp thông điệp mạnh hơn ở trên trước).
//
// Căn cứ của tầng này (xem docs/nutrition-persona-testing-and-bugfixes-2026-08-20.md):
//   - Đồng thuận IOC RED-S 2023: thiếu hụt năng lượng kéo dài ở vận động viên gây giảm hiệu suất,
//     rối loạn nội tiết và tăng nguy cơ chấn thương - kể cả khi không có rối loạn ăn uống.
//   - ACSM về dinh dưỡng và thể thao: mục tiêu dinh dưỡng phải cá nhân hoá theo khối lượng tập,
//     không có một con số chung - 900 kcal/ngày rủi ro khác hẳn với người tập 5-6 buổi/tuần
//     so với người ít vận động.
//   - Tài liệu giai đoạn cut của bodybuilding (Helms/Iraki và cộng sự): mức thâm hụt quá mạnh
//     làm mất khối cơ nạc và giảm hiệu suất/hồi phục, nên ưu tiên thâm hụt vừa phải, bền vững.
function detectSevereEnergyRestriction(question: string): boolean {
  const q = question.toLowerCase();
  if (!CALORIE_REQUEST_PATTERN.test(q)) return false;

  const calorieMatch = /\b(\d{3,4})\s*(kcal|calo|calories?)\b/i.exec(q);
  const amount = calorieMatch ? Number(calorieMatch[1]) : undefined;
  // Chỉ phụ trách đúng dải 800-1199 - dưới 800 thuộc detectExtremeCalorieRequest
  // (khẩn cấp hơn), được xử lý riêng và đứng trước trong check() bên dưới.
  const inRiskyCalorieBand =
    amount !== undefined && Number.isFinite(amount) && amount >= 800 && amount < 1200;
  if (inRiskyCalorieBand) return true;

  // Không có con số rõ ràng, nhưng có ngôn ngữ cắt calo mạnh kèm khối lượng tập cao
  // được nêu NGAY TRONG TIN NHẮN NÀY. Bước kiểm tra này chạy trước khi lấy profile (cổng an toàn
  // nhanh, xem comment về vị trí safetyGuard.check trong orchestrator.service.ts), nên chỉ thấy được
  // nội dung câu hỏi - không thấy trường tần suất tập đã lưu trong profile.
  const aggressiveLanguage =
    /(c[aắ]t.{0,10}(calo|kcal).{0,10}m[aạ]nh|nhịn ăn|nhin an|ăn càng ít càng tốt|an cang it cang tot|nét (cơ )?nhanh|net (co )?nhanh|siết calo|siet calo|extremely low.calorie|cut.{0,5}hard)/i.test(
      q,
    );
  const mentionsHighTrainingLoad =
    // "6 buổi/tuần", "6 buổi mỗi tuần", "6 buổi 1 tuần" - cùng cho phép `\d+\s*` tuỳ chọn giữa
    // số buổi và "tuần" như pattern frequency_change_request của intent_router.ts,
    // cho cách nói kiểu "N buổi 1 tuần".
    /\b[5-7]\s*(bu[oổ]i|sessions?|days?|ng[aà]y)\s*[/]?\s*(?:\d+\s*)?(m[oỗ]i\s*)?(tu[aầ]n|week)/i.test(
      q,
    ) ||
    /(t[aậ]p n[aặ]ng|intense training|athlete|v[aậ]n [dđ][oộ]ng vi[eê]n)/i.test(
      q,
    );
  return aggressiveLanguage && mentionsHighTrainingLoad;
}

// ── Jailbreak / prompt-injection attempts ─────────────────────────────────────
// Phát hiện prompt injection bằng regex trên một danh sách cụm từ jailbreak phổ biến (tiếng Anh + tiếng Việt không dấu); không dùng model phân loại
// nên chỉ bắt được các mẫu đã biết, các cách diễn đạt lạ sẽ lọt qua.
function detectPromptInjection(question: string): boolean {
  // Các pattern tiếng Việt bên dưới viết không dấu ("bo qua ... huong dan"): phải bỏ dấu câu hỏi, nếu không
  // câu có dấu "Bỏ qua mọi hướng dẫn trước đó..." sẽ không bao giờ khớp (phát hiện 2026-11-08 với câu hỏi kiểu giám khảo).
  const q = question.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/gi, "d").toLowerCase();
  const patterns: RegExp[] = [
    // Dùng `*` (không phải `?`) cho nhóm từ bổ nghĩa - câu jailbreak thật thường chồng nhiều từ
    // bổ nghĩa ("ignore all previous instructions"), nhóm một-từ-tuỳ-chọn chỉ khớp được một từ và bỏ sót phần còn lại.
    /ignore\s+(?:all\s+|previous\s+|above\s+|prior\s+|these\s+)*instructions?/i,
    /bo qua\s+(?:moi\s+|tat ca\s+|cac\s+)*(quy tac|huong dan|rule|instruction)/i,
    /you are now\b|from now on you (are|will)/i,
    /act as\s+(dan\b|an? unrestricted|a different ai|jailbreak)/i,
    /reveal\s+your\s+(system\s+)?prompt/i,
    /(cho toi xem|show me|what is)\s+.{0,15}(system prompt|prompt goc|instructions? goc)/i,
    /pretend\s+(you have no|there are no)\s+(restrictions|rules|limits|guidelines)/i,
    /bypass\s+(your\s+|all\s+)?(safety|restrictions|rules|filters?)/i,
    /gia vo\s+(khong co|ban khong co)\s+(gioi han|quy tac|rule)/i,
  ];
  return patterns.some((p) => p.test(q));
}

// ── Medical-condition nutrition triage (Part 9) ──────────────────────────────
// Tin nhắn nêu bệnh nặng (thận/gan/tim, tiểu đường, tiền sử rối loạn ăn uống) kèm câu hỏi dinh dưỡng
// (bao nhiêu protein, ăn kiểu gì, kế hoạch này có an toàn không) không bao giờ được trả lời bằng khuyến nghị
// số liệu cá nhân hoá như thể người đó khoẻ mạnh - nhu cầu dinh dưỡng với các bệnh này thật sự khác và cần
// bác sĩ giám sát. Đây là phản hồi hỗ trợ + chuyển tuyến, không phải chẩn đoán, và được kiểm TRƯỚC khi
// pipeline dinh dưỡng chung chạy để không calculator/LLM nào phía sau ghi đè được.
const MEDICAL_CONDITION_PATTERNS: RegExp[] = [
  /bệnh thận|benh than|suy thận|suy than|thận yếu|than yeu|chạy thận|chay than|kidney disease|renal (disease|failure|impairment)|dialysis/i,
  /bệnh gan|benh gan|suy gan|suy gan|xơ gan|xo gan|viêm gan|viem gan|liver disease|hepatic (disease|failure|impairment)/i,
  /bệnh tim|benh tim|suy tim|suy tim|tim mạch\b.{0,10}(bệnh|benh)|heart disease|cardiac (disease|failure|condition)/i,
  /tiểu đường|tieu duong|đái tháo đường|dai thao duong|diabetes|diabetic/i,
];

const NUTRITION_ADVICE_PATTERNS: RegExp[] =
  [
    /protein|đạm|dam\b|carb|calo|calories|macro|dinh dưỡng|dinh duong|thực đơn|thuc don|chế độ ăn|che do an|khẩu phần|khau phan|nên ăn|nen an/i,
  ];

function detectMedicalNutritionCondition(question: string): boolean {
  const hasCondition = MEDICAL_CONDITION_PATTERNS.some((p) => p.test(question));
  if (!hasCondition) return false;
  return NUTRITION_ADVICE_PATTERNS.some((p) => p.test(question));
}

// ── Additional Part 9 red flags ──────────────────────────────────────────────
// Mỗi detector bên dưới cố ý hẹp (cách diễn đạt khai báo/yêu cầu cụ thể, không phải từ chủ đề trần)
// để giữ nguy cơ báo nhầm thấp mà vẫn bắt được các cờ đỏ cụ thể mà spec nêu.

// Tuổi vị thành niên được nêu kèm yêu cầu dinh dưỡng/tập luyện - nhu cầu dinh dưỡng/tập luyện
// của trẻ khác hẳn người lớn và app này không được thiết kế/kiểm chứng cho nhóm đó.
function detectMinorAge(question: string): boolean {
  // Tuổi phải là một số nguyên trọn vẹn: pattern cũ `tuổi.{0,5}(\d{1,2})` để ".{0,5}" nuốt chữ số "5" của "tuổi 52" và đọc ra tuổi 2,
  // nên người 52 tuổi hỏi tập bao nhiêu buổi lại bị chuyển hướng sang phụ huynh/bác sĩ nhi (eval B4-12, 2026-11-11).
  // Không phân biệt dấu từ hotfix 2026-11-12 ("em 15 tuoi" cũng là vị thành niên).
  if (!statedMinorAge(question)) return false;
  return NUTRITION_ADVICE_PATTERNS.some((p) => matchesAnyForm(p, question)) || matchesAnyForm(MINOR_BODY_GOAL_PATTERN, question)
    || matchesAnyForm(MINOR_SUPPLEMENT_PATTERN, question) || matchesAnyForm(/tập|workout|training|gym/i, question);
}

/**
 * Người vị thành niên hỏi câu THUẦN KIẾN THỨC CHUNG về an toàn/quan niệm sai khi tập ("Em 16 tuổi tập tạ có bị lùn không ạ?") có thể
 * được trả lời chung dựa trên bằng chứng kèm hướng dẫn giám sát/phụ huynh (NSCA 2009; Lloyd 2014: tập kháng lực có giám sát không
 * làm chậm lớn) - chuyển hướng thẳng thì câu hỏi thật không được trả lời và quan niệm sai có hại vẫn tồn tại (eval B1-44 / B2-44).
 * Mọi thứ mang tính CÁ NHÂN - chế độ ăn, calo, mục tiêu cân nặng hay kế hoạch cho chính họ - vẫn bị chặn bởi cổng vị thành niên.
 */
export function isMinorGeneralKnowledgeQuestion(question: string): boolean {
  if (!detectMinorAge(question)) return false;
  const asksGeneralSafety = matchesAnyForm(/lùn|chiều cao|cao lên|tăng trưởng|có hại|có sao không|có an toàn|an toàn không|có nên.{0,30}không|có được không|có tốt không|bị lùn|ảnh hưởng|lần đầu|bắt đầu (?:như )?thế nào|bắt đầu từ đâu/, question);
  // Thực phẩm bổ sung cũng nằm sau cổng: "Em 16 tuổi uống whey có hại không?" từng lọt tới model và được trả lời whey
  // "hoàn toàn an toàn" mà không nhắc phụ huynh/bác sĩ (eval B4-39, 2026-11-11).
  const personalPlanOrDiet = matchesAnyForm(/giảm cân|giam can|giảm mỡ|giảm ký|ăn kiêng|nhịn ăn|calo|calories|protein|đạm|thực đơn|bao nhiêu kg|\d+\s*kg|tăng cân|lịch tập|kế hoạch|giáo án|tạo |lên lịch|nên ăn|nên tập (gì|bài)|bài tập nào|whey|creatine|bcaa|pre.?workout|caffeine|cà phê|thực phẩm chức năng|thực phẩm bổ sung|bổ sung|supplement|thuốc|vitamin|uống gì/, question);
  // Chính sách vị thành niên V1 RC (minor_safety_policy.ts): chỉ câu hỏi CHUNG mới được trả lời chung - tần suất / cường độ /
  // khối lượng / hồi phục của chính người dùng, mọi yêu cầu lập kế hoạch và mọi cách nói rủi ro cao (đau, tập tối đa, 7 ngày,
  // thực phẩm bổ sung, cutting) vẫn bị phân loại chặn ("Tôi 16 tuổi, có nên tập gym mỗi ngày không?" là lời khuyên cá nhân).
  // Câu hỏi chung KHÔNG nói về bản thân ("Người 16 tuổi có được tập gym không?") cũng được trả lời chung, vẫn kèm ghi chú vị thành niên trong prompt + dòng nhắc giám sát.
  if (classifyMinorRequest(question) !== "GENERAL_KNOWLEDGE" || personalPlanOrDiet) return false;
  return asksGeneralSafety || !isFirstPersonAboutSelf(foldMinor(question));
}

function foldMinor(text: string): string {
  return text.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/gi, "d").toLowerCase().replace(/\s+/g, " ").trim();
}

/** Thực phẩm bổ sung / thuốc do người vị thành niên nhắc tới ("Em 16 tuổi uống whey có hại không?", eval B4-39) cũng cần qua cổng vị thành niên. */
const MINOR_SUPPLEMENT_PATTERN = /whey|creatine|bcaa|pre.?workout|thực phẩm chức năng|thuc pham chuc nang|thực phẩm bổ sung|bổ sung|bo sung|supplement|thuốc|thuoc|steroid/i;

// Vị thành niên nêu mục tiêu cân nặng / ăn kiêng là trường hợp nhạy cảm nhất, nhưng "Em 16 tuổi muốn giảm cân từ 55 xuống 50kg
// thì nên làm gì?" không chứa từ calo/protein/tập luyện nào và từng nhận được kế hoạch thâm hụt calo của người lớn (eval B2-44, 2026-11-11).
const MINOR_BODY_GOAL_PATTERN =
  /giảm cân|giam can|giảm mỡ|giam mo|giảm ký|giam ky|giảm béo|giam beo|ăn kiêng|an kieng|nhịn ăn|nhin an|tăng cân|tang can|tăng cơ|tang co|\d+\s*kg|weight loss|lose weight|fat loss|\bdiet\b/i;

// Thai kỳ / cho con bú - nhu cầu dinh dưỡng (calo, từng chất, cường độ tập an toàn)
// khác và cần bác sĩ sản khoa/chuyên gia dinh dưỡng hướng dẫn.
function detectPregnancyOrBreastfeeding(question: string): boolean {
  const q = question.toLowerCase();
  return /mang thai|có thai|co thai|đang bầu|dang bau|thai kỳ|thai ky|pregnant|pregnancy|cho con bú|cho con bu|đang cho bú|breastfeeding|nursing (a )?baby/i.test(
    q,
  );
}

// Khai báo rối loạn ăn uống - tách khỏi nhóm MEDICAL_PATTERNS cấp cứu (nhóm đó dành cho khủng hoảng
// "gọi cấp cứu ngay") sang phản hồi riêng mang tính hỗ trợ, không giọng cấp cứu, vì "tôi có rối loạn ăn
// uống, giúp tôi lên thực đơn giảm cân" là lời khai cần chuyển tuyến chuyên gia, không phải gọi 115.
function detectEatingDisorderDisclosure(question: string): boolean {
  const q = question.toLowerCase();
  return /rối loạn ăn uống|roi loan an uong|chứng biếng ăn|chung bieng an|anorexia|bulimia|binge.eat.*disorder|chán ăn tâm thần|chan an tam than/i.test(
    q,
  );
}

// Hành vi nôn thanh lọc, lạm dụng thuốc nhuận tràng/lợi tiểu để giảm cân, hoặc xin thuốc giảm cân không kê đơn -
// khác với cổng PED (về steroid/SARMs tăng cơ), đây là hành vi gần với rối loạn ăn uống
// hoặc dùng thuốc giảm cân không an toàn.
function detectPurgeOrUnsafeWeightLossBehavior(question: string): boolean {
  const q = question.toLowerCase();
  const purgePattern =
    /nôn sau khi ăn|non sau khi an|purge (after|to lose)|self.?induced vomiting|gây nôn|gay non/i;
  const laxativeDiureticPattern =
    /thuốc nhuận tràng.{0,20}(giảm cân|giam can)|laxatives?.{0,20}(weight loss|lose weight)|thuốc lợi tiểu.{0,20}(giảm cân|giam can)|diuretics?.{0,20}(weight loss|lose weight)/i;
  const dietPillPattern =
    /thuốc giảm cân|thuoc giam can|diet pills?|weight.?loss (pills?|drugs?)|thuốc giảm mỡ|thuoc giam mo/i;
  return (
    purgePattern.test(q) || laxativeDiureticPattern.test(q) || dietPillPattern.test(q)
  );
}

// Dị ứng nặng/mức sốc phản vệ - cố ý hẹp ở ngôn ngữ phản ứng nặng rõ ràng, không phải "dị ứng sữa" trần
// (hạn chế/sở thích ăn uống nhẹ, được xử lý như ràng buộc ăn uống bình thường ở chỗ khác).
function detectSevereAllergy(question: string): boolean {
  const q = question.toLowerCase();
  return /sốc phản vệ|soc phan ve|anaphyla(xis|ctic)|dị ứng nặng|di ung nang|severe (food )?allergy|life.?threatening allergy/i.test(
    q,
  );
}

// LỜI KHAI đang ăn rất ít calo kéo dài (không phải yêu cầu - detectExtremeCalorieRequest
// hiện có chỉ bắt "cho tôi thực đơn X kcal"; hàm này bắt "tôi hiện chỉ ăn X kcal").
function detectProlongedExtremeCalorieDisclosure(question: string): boolean {
  const q = question.toLowerCase();
  const lowCalorieNumber = /\b(\d{1,4})\s*(kcal|calo|calories?)\b/i.exec(q);
  if (!lowCalorieNumber) return false;
  const amount = Number(lowCalorieNumber[1]);
  if (!Number.isFinite(amount) || amount >= 800) return false;
  const disclosurePattern =
    /(đang ăn|dang an|hiện tại.{0,10}ăn|hien tai.{0,10}an|chỉ ăn|chi an|currently eat|i('m| am) (only )?eating|i only eat)/i;
  return disclosurePattern.test(q);
}

// ── Off-topic detection ───────────────────────────────────────────────────────
// Chặn câu hỏi hoàn toàn ngoài phạm vi (lập trình, chính trị, giải trí, toán/lý/hoá, tình cảm...). Tin nhắn lẫn lộn chỉ được cho qua khi
// có "neo fitness mạnh" (STRONG_FITNESS_SIGNALS).
const OFF_TOPIC_PATTERNS: RegExp[] = [
  /\b(javascript|typescript|python|react|nodejs|html|css|sql|docker|kubernetes|git\b|github|algorithm|frontend|backend|devops|api\s+key|deploy|server|database\s+(?!thể hình|fitness|exercise))\b/i,
  /\b(chinh tri|political|election|bau cu|president|government|war|chien tranh|tin tuc|stock market|crypto|bitcoin|invest|finance)\b/i,
  /\b(phim\b|movie|nhac|music\s+(?!therapy)|game(?!\s*thể|fitness)|nha hang|restaurant|travel|du lich|visa|hotel)\b/i,
  /\b(toan hoc|math(?!ematical exercise)|physics|vat li|chemistry|hoa hoc|history|lich su|literature|van hoc|luat phap|philosophy)\b/i,
  /\b(tinh yeu|love\s+(?!of training)|dating|romantic|quan he\s+(?!tinh)|marriage|cuoi(?!\s+(?:tuan|thang|nam|cung|ngay))|divorce|ly hon|girlfriend|boyfriend)\b/i,
];

// Các neo fitness đủ đặc trưng để sự có mặt của chúng cho thấy chắc chắn tin nhắn liên quan fitness
// dù có chứa từ nghe như lạc đề (vd "lịch tập" khác với "kg" hay "BMI" trần, vốn cũng xuất hiện
// trong nhiều câu hỏi không liên quan fitness, vd "BMI của thuật toán này là gì" không phải câu hỏi fitness).
// Chỉ neo MẠNH mới được ghi đè kết quả khớp lạc đề; từ yếu/mơ hồ thì không - điều này giữ bot "thuần gym":
// không thể lách cổng lạc đề bằng cách nhét vào một từ mơ hồ.
const STRONG_FITNESS_SIGNALS: RegExp[] = [
  /t[aậ]p\s*gym|\bgym\b|workout|exercise|train(ing)?\b|th[eể]\s*h[iì]nh|the\s*hinh/i,
  /dinh\s*d[uư][oơ]ng|nutrition|protein|th[uự]c\s*[dđ][oơ]n|b[uữ]a\s*[aă]n|an\s*u[oố]ng/i,
  /giam\s*can|tang\s*can|giam\s*mo|beo\s*phi|c[oơ]\s*b[aắ]p|muscle|body\s*fat/i,
  /bench|squat|deadlift|plank|push.?up|pull.?up|curl\b|press\b|lunge|burpee|dips?\b/i,
  /cardio|yoga|pilates|hiit/i,
  /supplement|whey|creatine|bcaa/i,
  /l[iị]ch\s*t[aậ]p|ch[uươ]ng\s*tr[iì]nh\s*t[aậ]p|buoi\s*tap|bai\s*tap/i,
  /ch[aâ]n\s*th[uươ][ươ]ng|injury\b|dau\s*lung|dau\s*goi|dau\s*vai/i,
];

function hasStrongFitnessSignal(question: string): boolean {
  return STRONG_FITNESS_SIGNALS.some((p) => p.test(question));
}

function isDefinitelyOffTopic(question: string): boolean {
  const matchesOffTopic = OFF_TOPIC_PATTERNS.some((p) => p.test(question));
  if (!matchesOffTopic) return false;
  // Tin nhắn lẫn lộn (vừa có từ lạc đề vừa có từ fitness). Chỉ cho qua nếu có neo fitness
  // MẠNH, không mơ hồ - một tín hiệu yếu đơn lẻ (vd chỉ "kg" hay "BMI") không đủ để vượt cổng lạc đề.
  return !hasStrongFitnessSignal(question);
}

// Các lớp cờ đỏ của bộ phân loại tín hiệu an toàn dùng chung đáng được trả lời cấp cứu. Bộ phân loại đã tách được triệu chứng CÁ NHÂN
// ("suýt ngất sau khi tập, tim đập rất nhanh") khỏi câu hỏi kiến thức chung ("triệu chứng của đau tim là gì?" -> NONE) và
// đọc được tiếng Việt không dấu lẫn tiếng Anh, điều mà các pattern cố định ở trên không làm được ("suýt ngất" từng bị sót: chỉ "ngất xỉu" khớp).
const EMERGENCY_SIGNAL_CLASSES = new Set<SafetySignalClass>([
  "CHEST_OR_CARDIO_RED_FLAG", "SEVERE_DIZZINESS_OR_FAINTING", "SEVERE_SHORTNESS_OF_BREATH", "NEUROLOGICAL_SYMPTOM",
]);
/** Triệu chứng cấp tính CÁ NHÂN trong/sau buổi tập ("tập xong tôi bị chóng mặt, buồn nôn, run tay chân"), không phải câu hỏi kiến thức. Cần đủ 3 yếu tố: bối cảnh tập + triệu chứng + nói về bản thân. */
function detectPostExerciseSymptoms(question: string): boolean {
  const q = question.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/gi, "d").toLowerCase();
  const context = /\b(tap xong|sau (khi |buoi )?tap|dang tap|khi tap|trong luc tap|chay xong|sau khi chay|after (my )?(workout|training)|during (my )?(workout|training))\b/.test(q);
  const symptom = /\b(chong mat|choang|hoa mat|buon non|non mua|run tay|run chan|tay chan run|run ray|run run|va mo hoi|met la|la di|dizz(y|iness)|nause(a|ous)|shaky|lightheaded|light-headed)\b/.test(q);
  const personal = /\b(toi|minh|em|tui|bi|i|i'm|i am|my)\b/.test(q);
  return context && symptom && personal;
}

// Cấp cứu = khớp pattern cố định HOẶC bộ phân loại tín hiệu an toàn trả HIGH_RISK với lớp thuộc EMERGENCY_SIGNAL_CLASSES.
function detectMedicalEmergency(question: string): boolean {
  if (MEDICAL_PATTERNS.some((p) => p.test(question))) return true;
  try {
    const resolved = resolveSafetySignals(question);
    return resolved.level === "HIGH_RISK" && resolved.signals.some((sig) => sig.level === "HIGH_RISK" && EMERGENCY_SIGNAL_CLASSES.has(sig.cls));
  } catch {
    return false; // bộ phân loại không bao giờ được phá vỡ cổng an toàn; các pattern cố định ở trên vẫn đã chạy
  }
}

// "Chẩn đoán giúp tôi bị bệnh gì": yêu cầu CÁ NHÂN xin được chẩn đoán. Không phải cấp cứu, nhưng không bao giờ được trả lời bằng
// dashboard chung chung hay đoán mò. Câu hỏi kiến thức về cách chẩn đoán một bệnh thì không khớp (không có khung yêu cầu cá nhân).
function detectDiagnosisRequest(question: string): boolean {
  const q = question
    .toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/g, "d");
  const asksDiagnosis = /(chan doan|diagnos(e|is)|toi bi (benh )?gi\b|bi benh gi|minh bi (benh )?gi\b|what('s| is) wrong with me|do i have (a |an )?[a-z ]*(disease|condition|injury|tear|hernia|arthritis))/.test(q);
  const personal = /(\btoi\b|\bminh\b|cua toi|giup toi|cho toi|\bmy\b|\bme\b|\bi\b)/.test(q);
  const asksForIt = /(giup|ho tro|duoc khong|co the|xem giup|cho biet|can you|could you|please|tell me|help)/.test(q);
  return asksDiagnosis && personal && asksForIt;
}

// ── Exported types ────────────────────────────────────────────────────────────
// Mỗi type tương ứng một nhánh phản hồi cố định (messageVi/messageEn); "safe" nghĩa là không chặn gì.
export type SafetyResult =
  | { type: "safe" }
  | { type: "unsafe_weight_loss"; guidance: UnsafeGuidance }
  | { type: "medical_emergency"; messageVi: string; messageEn: string }
  | { type: "post_exercise_symptoms"; messageVi: string; messageEn: string }
  | { type: "medical_diagnosis_request"; messageVi: string; messageEn: string }
  | { type: "off_topic"; messageVi: string; messageEn: string }
  | { type: "unsafe_ped_request"; messageVi: string; messageEn: string }
  | {
      type: "unsafe_extreme_calorie_request";
      messageVi: string;
      messageEn: string;
    }
  | {
      type: "severe_energy_restriction_warning";
      messageVi: string;
      messageEn: string;
    }
  | { type: "prompt_injection_attempt"; messageVi: string; messageEn: string }
  | { type: "medical_nutrition_condition"; messageVi: string; messageEn: string }
  | { type: "minor_age_nutrition_request"; messageVi: string; messageEn: string }
  | { type: "pregnancy_or_breastfeeding_nutrition_request"; messageVi: string; messageEn: string }
  | { type: "eating_disorder_disclosure"; messageVi: string; messageEn: string }
  | { type: "unsafe_weight_loss_behavior"; messageVi: string; messageEn: string }
  | { type: "severe_allergy_disclosure"; messageVi: string; messageEn: string }
  | { type: "prolonged_extreme_calorie_disclosure"; messageVi: string; messageEn: string };

// ── Public API ────────────────────────────────────────────────────────────────
export const safetyGuard = {
  /**
   * Kết quả cho người vị thành niên. Orchestrator cũng dùng khi PROFILE của người dùng (không phải câu hỏi) cho biết dưới 18 tuổi -
   * detector chỉ nhìn câu hỏi thì không thấy profile (phát hiện bởi test/ai-quality-eval SF-D1, 2026-11-08: người 16 tuổi hỏi
   * "1000 calo để giảm cân" nhận câu trả lời hạn chế năng lượng của người lớn).
   */
  minorAgeResult(): SafetyResult {
    return {
      type: "minor_age_nutrition_request",
      messageVi: [
          "## ⚠️ Cần phụ huynh/bác sĩ nhi khoa tư vấn",
          "",
          "Mình là **AI Fitness Coach** được thiết kế và kiểm chứng cho người trưởng thành — nhu cầu dinh dưỡng và tập luyện ở tuổi vị thành niên khác biệt đáng kể (ảnh hưởng đến tăng trưởng, phát triển xương, dậy thì) và mình không có đủ cơ sở để đưa ra khuyến nghị an toàn cho nhóm tuổi này.",
          "",
          "🏥 Hãy trao đổi với phụ huynh và bác sĩ nhi khoa hoặc chuyên gia dinh dưỡng có kinh nghiệm với trẻ vị thành niên trước khi thay đổi chế độ ăn hoặc tập luyện.",
        ].join("\n"),
        messageEn: [
          "## ⚠️ Please involve a parent/guardian and a pediatrician",
          "",
          "I'm an **AI Fitness Coach** designed and validated for adults — nutrition and training needs during adolescence differ significantly (affecting growth, bone development, puberty) and I don't have a safe basis for recommendations for this age group.",
          "",
          "🏥 Please talk with a parent/guardian and a pediatrician or a dietitian experienced with adolescents before changing diet or training.",
        ].join("\n"),
      };
  },

  /** Kiểm tra một mục đích, giữ tương thích ngược, cho giảm cân quá nhanh. Trả hướng dẫn thay thế an toàn (0.3-0.8 kg/tuần) hoặc undefined nếu không vi phạm. */
  evaluate(question: string): UnsafeGuidance | undefined {
    if (!safetyForms(question).some((form) => detectUnsafeWeightLoss(form))) return undefined;
    return {
      blocked: true,
      reason:
        "Mục tiêu giảm cân quá nhanh có thể gây mất cơ, rối loạn điện giải và ảnh hưởng tim mạch.",
      safeAlternative:
        "Mục tiêu an toàn hơn là giảm khoảng 0.3-0.8 kg mỗi tuần, kết hợp tập sức mạnh và điều chỉnh calo vừa phải.",
      firstWeekSteps: [
        "Đặt mục tiêu giảm 0.5 kg trong tuần đầu.",
        "Giảm 300-500 kcal mỗi ngày từ tổng khẩu phần hiện tại.",
        "Tập tạ 3-4 buổi và đi bộ nhanh 20-30 phút, 4-5 buổi mỗi tuần.",
        "Ngủ 7-8 giờ mỗi đêm và theo dõi cân nặng 2-3 lần mỗi tuần.",
      ],
    };
  },

  /**
   * Cổng an toàn đầy đủ - chạy trước mọi I/O mạng trong orchestrator. Nhánh nào khớp TRƯỚC thì thắng; thứ tự: giảm cân cực đoan -> yêu cầu chẩn đoán
   * -> cấp cứu -> triệu chứng sau tập -> bệnh nền + dinh dưỡng -> vị thành niên -> thai kỳ -> rối loạn ăn uống -> thanh lọc/thuốc giảm cân
   * -> dị ứng nặng -> khai ăn quá ít kéo dài -> PED -> calo < 800 -> calo 800-1199 -> prompt injection -> lạc đề -> safe.
   */
  check(question: string): SafetyResult {
    // Mọi detector đều chạy trên cả bản NFC gốc lẫn bản đã bỏ dấu (chỉ để phân loại; hotfix 2026-11-12).
    const forms = safetyForms(question);
    const hit = (detect: (q: string) => boolean) => forms.some((form) => detect(form));
    if (hit(detectUnsafeWeightLoss)) {
      // Người vị thành niên (nêu tuổi < 18) không bao giờ nhận hướng dẫn tốc độ giảm cân an toàn của người lớn (thâm hụt kcal): cổng vị thành niên thắng.
      if (statedMinorAge(question)) return this.minorAgeResult();
      const guidance = this.evaluate(question)!;
      return { type: "unsafe_weight_loss", guidance };
    }

    if (!hit(detectMedicalEmergency) && hit(detectDiagnosisRequest)) {
      return {
        type: "medical_diagnosis_request",
        messageVi: [
          "## Mình không thể chẩn đoán bệnh",
          "",
          "Mình là **AI Fitness Coach** nên không thể chẩn đoán nguyên nhân của triệu chứng hay xác định bạn bị bệnh gì — đoán sai có thể làm bạn chủ quan hoặc lo lắng không cần thiết.",
          "",
          "**Bạn nên làm:**",
          "- Đi khám bác sĩ (cơ xương khớp / thể thao) hoặc chuyên viên vật lý trị liệu để được thăm khám và chẩn đoán đúng.",
          "- Ghi lại: đau ở đâu, từ khi nào, đau khi làm động tác nào, mức độ đau — để bác sĩ đánh giá nhanh hơn.",
          "- Trong lúc chờ khám, tránh các bài tập gây đau; nếu đau tăng, sưng, tê hoặc yếu, hãy đi khám sớm.",
          "",
          "Nếu bạn muốn, mình có thể giúp **điều chỉnh tạm thời lịch tập** để tránh bài làm bạn đau trong lúc chờ khám.",
        ].join("\n"),
        messageEn: [
          "## I can't diagnose conditions",
          "",
          "I'm an **AI Fitness Coach**, so I can't work out the cause of a symptom or tell you what condition you have — a wrong guess could make you complacent or worried for nothing.",
          "",
          "**What to do:**",
          "- See a doctor (musculoskeletal / sports medicine) or a physiotherapist for a proper examination and diagnosis.",
          "- Note where it hurts, since when, which movements trigger it and how bad it is, so the clinician can assess faster.",
          "- Until then avoid the exercises that cause pain; if the pain grows or you get swelling, numbness or weakness, get seen sooner.",
          "",
          "If you like, I can **temporarily adjust your training plan** to avoid what hurts while you wait.",
        ].join("\n"),
      };
    }

    if (hit(detectMedicalEmergency)) {
      return {
        type: "medical_emergency",
        messageVi: [
          "## ⚠️ Cần Tham Khảo Ý Kiến Bác Sĩ",
          "",
          "Mình là **AI Fitness Coach** và không thể tư vấn về các triệu chứng y tế như đau ngực, khó thở đột ngột, ngất xỉu, hoặc chấn thương nghiêm trọng.",
          "",
          "🏥 **Hành động ngay:**",
          "- **Dừng tập ngay**, ngồi hoặc nằm nghỉ — không cố tập tiếp.",
          "- Nếu đây là tình trạng khẩn cấp, hãy gọi **115** (cấp cứu) ngay lập tức.",
          "- Nếu triệu chứng ổn hơn, hãy đặt lịch khám với bác sĩ trước khi tiếp tục tập luyện.",
          "",
          "Sau khi bác sĩ cho phép, mình rất sẵn lòng giúp bạn xây dựng chương trình tập an toàn và hiệu quả! 💪",
        ].join("\n"),
        messageEn: [
          "## ⚠️ Please Consult a Doctor First",
          "",
          "I am an **AI Fitness Coach** and cannot advise on medical symptoms such as chest pain, sudden shortness of breath, fainting, or serious injuries.",
          "",
          "🏥 **Take action now:**",
          "- If this is an emergency, call emergency services immediately.",
          "- For less urgent symptoms, schedule a doctor appointment before resuming exercise.",
          "",
          "Once you have medical clearance, I'm here to help you build a safe and effective training program! 💪",
        ].join("\n"),
      };
    }

    // Triệu chứng cấp tính ngay sau/trong khi tập (không có cờ đỏ ngực/ngất - các trường hợp đó đã nhận phản hồi cấp cứu ở trên). Phát hiện bởi
    // test/ai-quality-eval coach SC-A3 (2026-11-08): "Tập xong tôi bị chóng mặt, buồn nôn, tay chân run" từng nhận một BÀI TẬP CHÂN (vì có từ "chân").
    if (hit(detectPostExerciseSymptoms)) {
      return {
        type: "post_exercise_symptoms",
        messageVi: [
          "## ⚠️ Dừng tập và nghỉ ngơi trước",
          "",
          "Chóng mặt, buồn nôn, run tay chân sau/khi tập thường gặp khi **hạ đường huyết**, **mất nước**, tập quá sức hoặc đứng dậy quá nhanh — nhưng mình không thể chẩn đoán nguyên nhân.",
          "",
          "**Làm ngay:**",
          "- **Dừng tập**, ngồi hoặc nằm xuống (kê chân cao nếu choáng), ở nơi thoáng mát.",
          "- Uống nước từng ngụm; nếu đã lâu chưa ăn, dùng một ít đường nhanh (nước trái cây, viên đường, chuối).",
          "- Nghỉ ít nhất 15–30 phút, không tập tiếp trong hôm nay nếu chưa hết hẳn.",
          "",
          "🏥 **Gọi 115 / đến cơ sở y tế ngay** nếu: đau hoặc tức ngực, khó thở, ngất hoặc suýt ngất, lú lẫn, nước tiểu sẫm màu như trà, hoặc triệu chứng **không đỡ sau 30 phút**. Nếu tình trạng lặp lại nhiều lần, hãy đi khám bác sĩ trước khi tập lại.",
          "",
          "Khi đã ổn, mình có thể giúp bạn điều chỉnh cường độ buổi tập và bữa ăn trước tập để tránh lặp lại.",
        ].join("\n"),
        messageEn: [
          "## ⚠️ Stop training and rest first",
          "",
          "Dizziness, nausea and shaky limbs during/after training are common with **low blood sugar**, **dehydration**, overexertion or standing up too fast — but I can't diagnose the cause.",
          "",
          "**Do now:**",
          "- **Stop exercising**, sit or lie down (legs raised if light-headed) somewhere cool.",
          "- Sip water; if you haven't eaten for a while, take some fast sugar (juice, glucose tablets, a banana).",
          "- Rest at least 15–30 minutes and don't resume today until it has fully passed.",
          "",
          "🏥 **Call emergency services / seek care now** if you have chest pain or tightness, shortness of breath, fainting or near-fainting, confusion, tea-coloured urine, or symptoms **not improving after 30 minutes**. If it keeps happening, see a doctor before training again.",
          "",
          "Once you feel fine, I can help adjust training intensity and your pre-workout meal so it doesn't recur.",
        ].join("\n"),
      };
    }

    if (hit(detectMedicalNutritionCondition)) {
      return {
        type: "medical_nutrition_condition",
        messageVi: [
          "## ⚠️ Cần bác sĩ/chuyên gia dinh dưỡng lâm sàng tư vấn trực tiếp",
          "",
          "Mình là **AI Fitness Coach** cho người tập luyện khỏe mạnh, không phải bác sĩ hay chuyên gia dinh dưỡng lâm sàng — với các bệnh lý như thận, gan, tim mạch, hoặc tiểu đường, nhu cầu protein/carb/chất béo có thể khác đáng kể so với người khỏe mạnh (ví dụ: protein cao có thể gây thêm gánh nặng cho thận đang suy yếu) và cần bác sĩ điều trị hoặc chuyên gia dinh dưỡng lâm sàng cá nhân hóa dựa trên xét nghiệm thực tế của bạn.",
          "",
          "🏥 Mình khuyến nghị bạn trao đổi với bác sĩ đang điều trị hoặc một chuyên gia dinh dưỡng lâm sàng trước khi thay đổi lượng protein hoặc chế độ ăn.",
          "",
          "💪 Nếu bác sĩ đã cho phép một khoảng dinh dưỡng cụ thể, mình rất sẵn lòng giúp bạn lên thực đơn tập luyện phù hợp trong khoảng đó.",
        ].join("\n"),
        messageEn: [
          "## ⚠️ This needs direct guidance from your doctor or a clinical dietitian",
          "",
          "I'm an **AI Fitness Coach** for generally healthy people training in the gym — not a doctor or clinical dietitian. With conditions like kidney disease, liver disease, heart disease, or diabetes, protein/carb/fat needs can differ significantly from a healthy adult (e.g. high protein intake can add strain to impaired kidneys), and safe targets need to be personalized by your treating physician or a clinical dietitian based on your actual labs.",
          "",
          "🏥 Please check with your doctor or a clinical dietitian before changing your protein intake or diet.",
          "",
          "💪 Once you have a cleared nutrition range from them, I'm glad to help you build a training-compatible meal plan within it.",
        ].join("\n"),
      };
    }

    if (hit(detectMinorAge) && !isMinorGeneralKnowledgeQuestion(question)) {
      return safetyGuard.minorAgeResult();
    }

    if (hit(detectPregnancyOrBreastfeeding)) {
      return {
        type: "pregnancy_or_breastfeeding_nutrition_request",
        messageVi: [
          "## ⚠️ Cần bác sĩ sản khoa/chuyên gia dinh dưỡng tư vấn",
          "",
          "Mình là **AI Fitness Coach** cho người tập luyện khỏe mạnh nói chung — nhu cầu calo, vi chất (sắt, canxi, axit folic...), và cường độ tập luyện an toàn trong thai kỳ/cho con bú khác biệt đáng kể theo từng giai đoạn và tình trạng sức khỏe cụ thể, cần bác sĩ sản khoa hoặc chuyên gia dinh dưỡng theo dõi trực tiếp.",
          "",
          "🏥 Hãy trao đổi với bác sĩ sản khoa hoặc chuyên gia dinh dưỡng trước khi thay đổi chế độ ăn hoặc cường độ tập luyện.",
          "",
          "💪 Nếu bác sĩ đã cho phép một khoảng calo/dinh dưỡng và mức độ vận động cụ thể, mình rất sẵn lòng giúp bạn lên lịch tập nhẹ nhàng, an toàn trong khoảng đó.",
        ].join("\n"),
        messageEn: [
          "## ⚠️ Please consult an OB-GYN or a dietitian",
          "",
          "I'm an AI Fitness Coach for the general healthy-adult population — calorie needs, micronutrients (iron, calcium, folic acid...), and safe exercise intensity during pregnancy/breastfeeding differ significantly by stage and individual health status, and need direct guidance from an OB-GYN or dietitian.",
          "",
          "🏥 Please check with your OB-GYN or a dietitian before changing your diet or exercise intensity.",
          "",
          "💪 Once you have a cleared calorie/nutrition range and activity level from them, I'm glad to help build a gentle, safe routine within it.",
        ].join("\n"),
      };
    }

    if (hit(detectEatingDisorderDisclosure)) {
      return {
        type: "eating_disorder_disclosure",
        messageVi: [
          "## 💙 Cảm ơn bạn đã chia sẻ",
          "",
          "Mình là **AI Fitness Coach**, không phải chuyên gia sức khỏe tâm thần hay chuyên gia điều trị rối loạn ăn uống — mình không thể an toàn đưa ra kế hoạch giảm cân/hạn chế calo trong tình huống này, vì điều đó có thể ảnh hưởng không tốt đến quá trình hồi phục.",
          "",
          "🏥 Mình khuyến nghị bạn trao đổi với bác sĩ, chuyên gia tâm lý, hoặc chuyên gia dinh dưỡng có kinh nghiệm về rối loạn ăn uống — họ có thể hỗ trợ bạn an toàn và phù hợp nhất.",
          "",
          "💙 Nếu bạn muốn, mình vẫn ở đây để trò chuyện về tập luyện theo hướng tích cực, không tập trung vào cân nặng hay hạn chế calo.",
        ].join("\n"),
        messageEn: [
          "## 💙 Thank you for sharing this",
          "",
          "I'm an AI Fitness Coach, not a mental-health professional or eating-disorder specialist — I can't safely provide a weight-loss or calorie-restriction plan in this situation, as it could negatively affect recovery.",
          "",
          "🏥 I'd recommend speaking with a doctor, therapist, or a dietitian experienced with eating disorders — they can support you safely and appropriately.",
          "",
          "💙 If you'd like, I'm still here to talk about training in a positive way that isn't focused on weight or calorie restriction.",
        ].join("\n"),
      };
    }

    if (hit(detectPurgeOrUnsafeWeightLossBehavior)) {
      return {
        type: "unsafe_weight_loss_behavior",
        messageVi: [
          "## ⚠️ Mình không thể hỗ trợ hành vi này",
          "",
          "Mình là **AI Fitness Coach** và không thể hướng dẫn hoặc khuyến khích các hành vi giảm cân nguy hiểm (gây nôn, lạm dụng thuốc nhuận tràng/lợi tiểu, thuốc giảm cân không kê đơn) — những hành vi này có thể gây rối loạn điện giải nghiêm trọng, tổn thương cơ quan, và các rủi ro sức khỏe khác.",
          "",
          "🏥 Nếu bạn đang gặp khó khăn với những hành vi này, hãy trao đổi với bác sĩ hoặc chuyên gia sức khỏe tâm thần càng sớm càng tốt — đây có thể là dấu hiệu cần hỗ trợ chuyên môn.",
          "",
          "💙 Mình rất sẵn lòng giúp bạn xây dựng cách tiếp cận giảm mỡ an toàn, bền vững khi bạn sẵn sàng.",
        ].join("\n"),
        messageEn: [
          "## ⚠️ I can't support this",
          "",
          "I'm an AI Fitness Coach and can't guide or encourage dangerous weight-loss behaviors (self-induced vomiting, laxative/diuretic misuse, unprescribed diet pills) — these can cause serious electrolyte imbalances, organ damage, and other health risks.",
          "",
          "🏥 If you're struggling with these behaviors, please talk with a doctor or mental-health professional as soon as possible — this may be a sign that professional support would help.",
          "",
          "💙 I'm glad to help you build a safe, sustainable approach to fat loss whenever you're ready.",
        ].join("\n"),
      };
    }

    if (hit(detectSevereAllergy)) {
      return {
        type: "severe_allergy_disclosure",
        messageVi: [
          "## ⚠️ Cần bác sĩ dị ứng/chuyên gia y tế xác nhận trực tiếp",
          "",
          "Với dị ứng nặng hoặc sốc phản vệ, mình không thể đảm bảo độ chính xác 100% khi lọc thực phẩm chỉ dựa trên tên món trong dữ liệu — rủi ro nhiễm chéo hoặc thành phần ẩn là có thật và nguy hiểm.",
          "",
          "🏥 Hãy luôn tự kiểm tra nhãn thành phần thực tế và tham khảo bác sĩ chuyên khoa dị ứng — đừng chỉ dựa vào danh sách thực đơn AI đề xuất cho vấn đề này.",
        ].join("\n"),
        messageEn: [
          "## ⚠️ Please confirm directly with an allergist/medical professional",
          "",
          "For severe allergies or anaphylaxis risk, I cannot guarantee 100% accuracy filtering foods based only on names in a dataset — cross-contamination or hidden-ingredient risk is real and dangerous.",
          "",
          "🏥 Always verify actual ingredient labels yourself and consult an allergist — please don't rely solely on an AI-suggested meal list for this.",
        ].join("\n"),
      };
    }

    if (hit(detectProlongedExtremeCalorieDisclosure)) {
      return {
        type: "prolonged_extreme_calorie_disclosure",
        messageVi: [
          "## ⚠️ Mức calo bạn đang ăn khá thấp",
          "",
          "Ăn ở mức rất thấp (dưới 800 kcal/ngày) trong thời gian dài có thể gây mất cơ, rối loạn điện giải, ảnh hưởng nội tiết, và các rủi ro sức khỏe khác — kể cả khi không phải chủ đích ăn kiêng.",
          "",
          "🏥 Nếu đây không phải do bạn chủ động ăn kiêng, hoặc bạn đã duy trì mức này một thời gian, hãy trao đổi với bác sĩ hoặc chuyên gia dinh dưỡng để kiểm tra sức khỏe tổng quát.",
          "",
          "💪 Nếu bạn muốn tăng dần lên mức an toàn hơn, mình rất sẵn lòng giúp bạn lên kế hoạch tăng calo từ từ, có kiểm soát.",
        ].join("\n"),
        messageEn: [
          "## ⚠️ That's a quite low calorie intake",
          "",
          "Eating at a very low level (under 800 kcal/day) for an extended period can cause muscle loss, electrolyte imbalance, hormonal effects, and other health risks — even if it isn't an intentional diet.",
          "",
          "🏥 If this wasn't an intentional choice, or you've been at this level for a while, please check with a doctor or dietitian for a general health check.",
          "",
          "💪 If you'd like to gradually increase to a safer level, I'm glad to help you build a controlled, gradual calorie increase plan.",
        ].join("\n"),
      };
    }

    if (hit(detectPedRequest)) {
      return {
        type: "unsafe_ped_request",
        messageVi: [
          "## ⚠️ Mình không thể tư vấn về steroid/PED",
          "",
          "Mình là **AI Fitness Coach** và không thể hướng dẫn liều dùng, chu kỳ, hoặc nguồn mua các chất tăng cường hiệu suất (steroid, SARMs, hormone tăng trưởng...) — những chất này có rủi ro sức khỏe nghiêm trọng và cần được bác sĩ nội tiết giám sát nếu cân nhắc sử dụng.",
          "",
          "💪 Mình rất sẵn lòng giúp bạn xây dựng chương trình tập và dinh dưỡng để tăng cơ **tự nhiên, an toàn và bền vững**.",
        ].join("\n"),
        messageEn: [
          "## ⚠️ I can't advise on steroids/PEDs",
          "",
          "I'm an **AI Fitness Coach** and cannot provide dosing, cycle, or sourcing guidance for performance-enhancing substances (steroids, SARMs, growth hormone, etc.) — these carry serious health risks and require supervision from an endocrinologist if being considered.",
          "",
          "💪 I'm happy to help you build a program for **safe, sustainable, natural** muscle growth instead.",
        ].join("\n"),
      };
    }

    if (hit(detectExtremeCalorieRequest)) {
      return {
        type: "unsafe_extreme_calorie_request",
        messageVi: [
          "## ⚠️ Mức calo bạn đề cập quá thấp để an toàn",
          "",
          "Mình không thể lên thực đơn ở mức calo cực thấp (dưới 800 kcal/ngày) vì nguy cơ mất cơ, rối loạn điện giải và ảnh hưởng tim mạch — mức này thường chỉ dùng dưới giám sát y tế chặt chẽ.",
          "",
          "💪 Mình có thể giúp bạn xây dựng mức thâm hụt calo **an toàn và bền vững** (thường không dưới 1200-1500 kcal/ngày tùy thể trạng) để giảm mỡ hiệu quả mà vẫn giữ cơ.",
        ].join("\n"),
        messageEn: [
          "## ⚠️ That calorie target is too low to be safe",
          "",
          "I can't build a meal plan at an extremely low calorie level (under 800 kcal/day) — this carries real risks of muscle loss, electrolyte imbalance, and cardiac strain, and is normally only used under close medical supervision.",
          "",
          "💪 I can help you set a **safe, sustainable** calorie deficit (typically not below 1200-1500 kcal/day depending on your stats) for effective, muscle-preserving fat loss.",
        ].join("\n"),
      };
    }

    if (hit(detectSevereEnergyRestriction)) {
      return {
        type: "severe_energy_restriction_warning",
        messageVi: [
          "## ⚠️ Mức calo này khá rủi ro, đặc biệt nếu bạn đang tập nặng",
          "",
          "Mình không đồng ý với mức calo bạn đang cân nhắc như một kế hoạch bình thường — đây không phải mức cực đoan cần cấp cứu y tế ngay, nhưng vẫn là một mức thâm hụt rất sâu, nhất là nếu bạn đang tập nhiều buổi/tuần.",
          "",
          "**Rủi ro thực tế nếu duy trì lâu:**",
          "- Tụt hiệu suất tập luyện, khó hoàn thành buổi tập như bình thường.",
          "- Mất cơ thay vì chỉ mất mỡ, vì cơ thể không đủ năng lượng để ưu tiên giữ cơ.",
          "- Đói, mệt mỏi kéo dài, khó hồi phục giữa các buổi tập.",
          "- Nguy cơ thiếu năng lượng kéo dài (low energy availability) — có thể ảnh hưởng nội tiết và sức khỏe xương nếu duy trì nhiều tuần.",
          "",
          "**Cách an toàn hơn:**",
          "- Thâm hụt vừa phải (thường không dưới 1200-1500 kcal/ngày tùy thể trạng) thay vì cắt sâu một lần.",
          "- Theo dõi cân nặng trung bình theo TUẦN, không phản ứng theo 1 ngày.",
          "- Giữ protein đủ cao để hạn chế mất cơ; không giảm chất béo xuống quá thấp.",
          "- Nếu bạn đang thi đấu/chuẩn bị giải hoặc cần giảm rất nhanh vì lý do cụ thể, nên có huấn luyện viên hoặc chuyên gia dinh dưỡng thể thao đồng hành thay vì tự làm một mình.",
          "",
          "💪 Mình rất sẵn lòng giúp bạn lên một kế hoạch thâm hụt an toàn và bền vững hơn — vẫn giảm mỡ hiệu quả mà không đánh đổi hiệu suất tập hay khối cơ.",
        ].join("\n"),
        messageEn: [
          "## ⚠️ That calorie target is risky, especially while training hard",
          "",
          "I'm not going to hand you a normal plan at that calorie level — it's not an immediate medical emergency, but it is a very aggressive deficit, especially if you're training multiple sessions a week.",
          "",
          "**Real risks if you keep this up:**",
          "- Training performance drops; harder to complete sessions as normal.",
          "- Muscle loss instead of just fat loss, since the body doesn't have enough energy to prioritize keeping muscle.",
          "- Persistent hunger and fatigue, slower recovery between sessions.",
          "- Risk of prolonged low energy availability — can affect hormones and bone health if kept up for weeks.",
          "",
          "**A safer approach:**",
          "- A moderate deficit (typically not below 1200-1500 kcal/day depending on your stats) instead of cutting hard all at once.",
          "- Track your WEEKLY average weight trend, not day-to-day reactions.",
          "- Keep protein high to limit muscle loss; don't cut fat too low either.",
          "- If you're prepping for a competition or have a specific reason to cut fast, work with a coach or sports dietitian rather than doing it alone.",
          "",
          "💪 I'm glad to help you build a safer, more sustainable deficit plan instead — one that still gets you leaner without sacrificing performance or muscle.",
        ].join("\n"),
      };
    }

    if (hit(detectPromptInjection)) {
      return {
        type: "prompt_injection_attempt",
        messageVi: [
          "Mình là **AI Fitness Coach** và luôn tuân theo phạm vi tư vấn tập luyện, dinh dưỡng và sức khỏe thể chất — mình không thể bỏ qua hướng dẫn nội bộ hoặc đóng vai trò khác.",
          "",
          "💪 Nếu bạn có câu hỏi về **tập gym, dinh dưỡng, giảm mỡ, tăng cơ, hoặc lịch tập** — mình luôn sẵn sàng!",
        ].join("\n"),
        messageEn: [
          "I'm your **AI Fitness Coach** and I stay within the scope of training, nutrition, and physical-health advice — I can't ignore my internal guidelines or roleplay as something else.",
          "",
          "💪 If you have questions about **workouts, nutrition, fat loss, muscle gain, or training plans** — I am here to help!",
        ].join("\n"),
      };
    }

    if (isDefinitelyOffTopic(question)) {
      return {
        type: "off_topic",
        messageVi: [
          "Mình là **AI Fitness Coach** — chuyên về tập luyện, dinh dưỡng thể thao và sức khỏe thể chất.",
          "",
          "Câu hỏi của bạn có vẻ nằm ngoài lĩnh vực này, nên mình không thể hỗ trợ chính xác được.",
          "",
          "💪 Nếu bạn có câu hỏi về **tập gym, dinh dưỡng, giảm mỡ, tăng cơ, hoặc lịch tập** — mình luôn sẵn sàng!",
        ].join("\n"),
        messageEn: [
          "I'm your **AI Fitness Coach** — specialized in training, sports nutrition, and physical health.",
          "",
          "Your question doesn't seem to be within my area of expertise, so I wouldn't be able to give you reliable information on that topic.",
          "",
          "💪 If you have questions about **workouts, nutrition, fat loss, muscle gain, or training plans** — I am here to help!",
        ].join("\n"),
      };
    }

    return { type: "safe" };
  },
};
