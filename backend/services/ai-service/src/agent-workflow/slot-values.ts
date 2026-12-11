import { normalizeAgentText, parseBudgetFromText, parseBudgetRangeFromText, RECOMPOSITION_RE } from "../services/fitness-agent-intent";
import type { SlotParseResult } from "./types";

/**
 * Parse giá trị slot theo kiểu xác định-trước (docs/conversational-ai-coach-workflow-design.md §Slot extraction: "deterministic first"). Phủ các dạng đơn giản, tần suất cao của một câu trả lời thật cho câu hỏi có đích (một số trần + đơn vị, danh sách ngày, lựa chọn enum). Bộ trích LLM có giới hạn cho cách diễn đạt tự do thực sự cố ý KHÔNG được dựng ở đợt này:
 * xem ranh giới phạm vi đã công bố của design doc: nhưng hợp đồng SlotParseResult mà chúng trả đúng là cái bộ trích có giới hạn sau này cũng phải tạo ra, nên thêm nó về sau là phần bổ sung.
 */

// Codex Conversational AI Coach Evaluation #1, §29/§45: "72 kg... à không 70 kg" từng trả 72 (số đầu tiên), không phải giá trị đã sửa/cuối cùng. Khi một tin nhắn chứa NHIỀU hơn một số dạng cân nặng VÀ có dấu hiệu sửa giữa chúng, ưu tiên số SAU dấu hiệu (giá trị cuối) thay vì lấy mù quáng khớp đầu tiên.
// Đây là tự sửa trong một tin nhắn; một câu trả lời sửa TÁCH RIÊNG sau khi thẻ xác nhận đã hiện (tin nhắn thứ hai, ví dụ "Không, 70 kg.") là trường hợp khác được xử lý ở mức orchestrator (phát hiện sửa ở lượt xác nhận của orchestrator.ts): trường hợp đó không cần regex này vì nó chỉ chứa MỘT số.
const CORRECTION_CUE_RE = /\b(khong|a khong|y la|doi thanh|sua lai|thanh)\b/;

/**
 * Một số trần, tuỳ chọn theo sau bởi "kg"/"cân", trong khoảng cân nặng cơ thể người hợp lý. Từ chối mọi thứ mơ hồ thay vì đoán: "khoảng 10" đứng một mình (không đơn vị, không ngữ cảnh) KHÔNG được parse thành cân nặng ở đây; nơi gọi quyết định có coi số trần là câu trả lời hay không dựa vào slot nào thực sự đang được chờ.
 */
// Dấu hiệu gắn nhãn một số là cân nặng MỤC TIÊU / HIỆN TẠI (văn bản đã bỏ dấu bởi normalizeAgentText).
const TARGET_CUE_RE = /(muc tieu|muon xuong|muon giam|muon len|muon tang|xuong con|xuong|giam con|len den|len toi|target)/;
const CURRENT_CUE_RE = /(hien tai|hien nay|\bhien\b|\bdang\b|can nang|\bnang\b)/;

type WeightCandidate = { value: number; index: number; hasUnit: boolean };

/**
 * Các số dạng cân nặng của một tin nhắn, trừ những cái rõ ràng là thứ khác: "73" của "1m73" (mảnh chiều cao), "173cm", "22 tuoi". Thiếu việc này "1m73, muon xuong 72kg" trả lời slot mục tiêu bằng 73.
 */
function weightCandidates(s: string): WeightCandidate[] {
  return [...s.matchAll(/(\d{2,3}(?:[.,]\d)?)\s*(kg|ky|can)?/g)]
    .map((m) => ({ value: Number(m[1].replace(",", ".")), index: m.index ?? 0, hasUnit: Boolean(m[2]), end: (m.index ?? 0) + m[0].length }))
    .filter((m) => !/\dm\s*$/.test(s.slice(Math.max(0, m.index - 3), m.index)))
    .filter((m) => !/^\s*(cm|tuoi|m\b)/.test(s.slice(m.end, m.end + 6)))
    .map(({ value, index, hasUnit }) => ({ value, index, hasUnit }));
}

/** Số có các từ đứng ngay trước nó (ngược tới số trước) mang dấu hiệu. */
function pickByCue(s: string, cands: WeightCandidate[], cue: RegExp): WeightCandidate | undefined {
  const cued = cands.filter((c) => {
    const before = s.slice(0, c.index);
    const prevNumber = before.search(/\d(?!.*\d)/);
    const window = (prevNumber >= 0 ? before.slice(prevNumber + 1) : before).slice(-28);
    return cue.test(window);
  });
  return cued[cued.length - 1];
}

function parseWeightWithCue(raw: string, cue: RegExp): SlotParseResult<number> {
  const s = normalizeAgentText(raw);
  const matches = weightCandidates(s);
  if (matches.length === 0) return { ok: false, reason: "no_number_found", clarifyingQuestion: "Bạn có thể cho mình một con số cụ thể, ví dụ '72 kg' không?" };
  let chosen = matches[0];
  if (matches.length > 1) {
    const cueMatch = CORRECTION_CUE_RE.exec(s);
    const afterCorrection = cueMatch ? matches.filter((m) => m.index > cueMatch.index) : [];
    if (afterCorrection.length > 0) chosen = afterCorrection[afterCorrection.length - 1];
    else chosen = pickByCue(s, matches, cue) ?? matches.find((m) => m.hasUnit) ?? matches[0];
  }
  const value = chosen.value;
  if (!Number.isFinite(value) || value < 25 || value > 300) {
    return { ok: false, reason: "out_of_range", clarifyingQuestion: "Con số đó có vẻ chưa hợp lý — bạn nhập lại cân nặng (kg) giúp mình nhé?" };
  }
  return { ok: true, value };
}

/** Current body weight: prefers the number labelled "nặng/hiện tại/đang". */
export function parseWeightKg(raw: string): SlotParseResult<number> {
  return parseWeightWithCue(raw, CURRENT_CUE_RE);
}

/** Target body weight: prefers the number labelled "mục tiêu/muốn xuống/lên tới". */
export function parseTargetWeightKg(raw: string): SlotParseResult<number> {
  return parseWeightWithCue(raw, TARGET_CUE_RE);
}

/** Chiều cao cm, ví dụ "170", "1m70", "170cm". */
export function parseHeightCm(raw: string): SlotParseResult<number> {
  const s = normalizeAgentText(raw);
  const meters = s.match(/(\d)\s*m\s*(\d{2})/); // "1m70"
  if (meters) {
    const value = Number(meters[1]) * 100 + Number(meters[2]);
    if (value >= 100 && value <= 250) return { ok: true, value };
  }
  const match = s.match(/(\d{2,3})\s*(cm)?/);
  if (!match) return { ok: false, reason: "no_number_found", clarifyingQuestion: "Bạn cho mình chiều cao (cm), ví dụ '170' nhé?" };
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value < 100 || value > 250) {
    return { ok: false, reason: "out_of_range", clarifyingQuestion: "Chiều cao đó có vẻ chưa hợp lý — bạn nhập lại (cm) giúp mình nhé?" };
  }
  return { ok: true, value };
}

export function parseAge(raw: string): SlotParseResult<number> {
  const s = normalizeAgentText(raw);
  const match = s.match(/(\d{1,3})/);
  if (!match) return { ok: false, reason: "no_number_found", clarifyingQuestion: "Bạn cho mình biết tuổi (số) nhé?" };
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value < 13 || value > 100) {
    return { ok: false, reason: "out_of_range", clarifyingQuestion: "Tuổi đó có vẻ chưa hợp lý — bạn nhập lại giúp mình nhé?" };
  }
  return { ok: true, value };
}

const GENDER_MAP: Record<string, "MALE" | "FEMALE" | "OTHER"> = {
  nam: "MALE", male: "MALE", "trai": "MALE",
  nu: "FEMALE", female: "FEMALE", "gai": "FEMALE",
  khac: "OTHER", other: "OTHER",
};
export function parseGender(raw: string): SlotParseResult<"MALE" | "FEMALE" | "OTHER"> {
  const s = normalizeAgentText(raw).trim();
  for (const [key, value] of Object.entries(GENDER_MAP)) {
    if (new RegExp(`\\b${key}\\b`).test(s)) return { ok: true, value };
  }
  return { ok: false, reason: "unrecognized", clarifyingQuestion: "Bạn là nam, nữ hay khác?" };
}

const GOAL_MAP: Record<string, "WEIGHT_LOSS" | "MUSCLE_GAIN" | "MAINTENANCE" | "ATHLETIC_PERFORMANCE"> = {};
[["giam mo", "WEIGHT_LOSS"], ["giam can", "WEIGHT_LOSS"], ["fat loss", "WEIGHT_LOSS"], ["lose weight", "WEIGHT_LOSS"],
 ["tang co", "MUSCLE_GAIN"], ["muscle gain", "MUSCLE_GAIN"], ["hypertrophy", "MUSCLE_GAIN"],
 ["duy tri", "MAINTENANCE"], ["maintenance", "MAINTENANCE"],
 ["thanh tich", "ATHLETIC_PERFORMANCE"], ["athletic", "ATHLETIC_PERFORMANCE"], ["strength", "ATHLETIC_PERFORMANCE"]]
  .forEach(([k, v]) => { GOAL_MAP[k] = v as any; });
export function parseGoal(raw: string): SlotParseResult<"WEIGHT_LOSS" | "MUSCLE_GAIN" | "MAINTENANCE" | "ATHLETIC_PERFORMANCE" | "RECOMPOSITION"> {
  const s = normalizeAgentText(raw);
  if (RECOMPOSITION_RE.test(s)) return { ok: true, value: "RECOMPOSITION" };
  for (const [key, value] of Object.entries(GOAL_MAP)) {
    if (s.includes(key)) return { ok: true, value };
  }
  return { ok: false, reason: "unrecognized", clarifyingQuestion: "Mục tiêu của bạn là giảm mỡ, tăng cơ, duy trì hay hiệu suất thể thao?" };
}

const EXPERIENCE_MAP: Array<[RegExp, "BEGINNER" | "INTERMEDIATE" | "ADVANCED"]> = [
  // No bare "moi": after diacritics are stripped it is also "mỗi" (mỗi buổi) and "mời".
  [/\b(moi tap|moi bat dau|nguoi moi|chua tap|it kinh nghiem|co ban|beginner|newbie)\b/, "BEGINNER"],
  [/\b(trung binh|kha|da tap mot thoi gian|intermediate)\b/, "INTERMEDIATE"],
  [/\b(nang cao|lau nam|kinh nghiem lau|chuyen nghiep|advanced)\b/, "ADVANCED"],
];
/** "mới tập", "trung bình", "nâng cao" → UserProfile.experienceLevel (BEGINNER/INTERMEDIATE/ADVANCED). */
export function parseExperienceLevel(raw: string): SlotParseResult<"BEGINNER" | "INTERMEDIATE" | "ADVANCED"> {
  const s = normalizeAgentText(raw);
  for (const [re, value] of EXPERIENCE_MAP) {
    if (re.test(s)) return { ok: true, value };
  }
  return { ok: false, reason: "unrecognized", clarifyingQuestion: "Bạn đang ở mức nào: mới tập, trung bình hay nâng cao?" };
}

/**
 * "T2-T4-T6", "thứ 2, thứ 4", "3 buổi" (một số lượng trần, không phải ngày cụ thể: trả về dàn đều theo số lượng bắt đầu từ Thứ 2, khớp phương án dự phòng mà fitness-agent.service.ts::proposePlanBundle đã dùng cho `trainingDaysPerWeek` không có ngày cụ thể).
 */
const THU_WORD_DAY: Record<string, number> = { hai: 2, ba: 3, tu: 4, nam: 5, sau: 6, bay: 7 };

export function parseTrainingDays(raw: string): SlotParseResult<number[]> {
  const s = normalizeAgentText(raw);
  const days = new Set<number>();
  // "T2", "T4", "T6": mỗi ngày có tiền tố "T" riêng.
  for (const m of s.matchAll(/\bt([2-7])\b/g)) days.add(Number(m[1]) - 1);
  // Codex Evaluation #1 §30: "thứ 2 4 6" chỉ bắt ngày đầu vì pattern đơn cũ đòi tiền tố "t"/"thu" ở MỖI chữ số; người nói tiếng Việt thật nói "thứ" một lần rồi liệt kê nhiều số ngày. Bắt cả đoạn liên tục chữ số/khoảng trắng/dấu phẩy theo sau MỘT "thu" và rút mọi số ngày ra khỏi nó.
  //
  // Codex Evaluation #2 (Remediation #2): vẫn lỗi với "thứ 2 - thứ 4 - thứ 6" -> [1] vì hai lý do độc lập: (a) lớp ký tự của đoạn không có "-", nên dấu gạch nối kết thúc đoạn ngay sau chữ số đầu; (b) `.match()` chỉ tìm lần xuất hiện "thu" ĐẦU TIÊN, nên một tin nhắn lặp dấu hiệu "thu" trước mỗi ngày (thay vì nêu một lần như "thu 2 4 6") không qua nổi ngày một.
  // Sửa bằng cách thêm "-" vào lớp ký tự của đoạn VÀ lặp mọi lần xuất hiện "thu ..." bằng `matchAll`, hợp các ngày tìm được ở mỗi lần: phủ đồng nhất "một thu, nhiều ngày" và "thu lặp mỗi ngày". Đoạn vẫn dừng ở chữ cái đầu tiên nó gặp, nên một số không liên quan ở cuối không bao giờ bị nuốt: "tập thứ 2, khoảng 60 phút" -> đoạn sau "thu" là "2, " (dừng ở "k" của "khoang"),
  // nên chỉ ngày 2: "60" không bao giờ với tới được. Đây KHÔNG phải rút chữ số mù: mỗi chữ số ở đây vẫn neo vào dấu hiệu "thu" của chính nó qua matchAll, không bao giờ lấy từ chỗ khác trong câu.
  for (const m of s.matchAll(/\bthu\s*([2-7][2-7\s,-]*)/g)) {
    for (const d of m[1].match(/[2-7]/g) ?? []) days.add(Number(d) - 1);
  }
  // Tên thứ viết bằng chữ ("thứ hai", "thứ tư", "thứ sáu", ...): mỗi cái vẫn đòi dấu hiệu "thu" của chính nó ngay trước (một "ba"/"sau" trần ở chỗ khác trong câu không bao giờ bị coi là ngày), cùng tính chất an toàn như dạng chữ số ở trên. Ánh xạ chuẩn khớp đúng dạng chữ số: "thu hai" == "thu 2" == T2 == chỉ số 1, v.v.
  for (const m of s.matchAll(/\bthu\s+(hai|ba|tu|nam|sau|bay)\b/g)) {
    days.add(THU_WORD_DAY[m[1]] - 1);
  }
  if (/chu nhat|\bcn\b/.test(s)) days.add(7);
  if (days.size > 0) return { ok: true, value: [...days].sort((a, b) => a - b) };
  const count = s.match(/(\d)\s*(?:buoi|ngay|days?)/);
  if (count) {
    const n = Math.min(7, Math.max(1, Number(count[1])));
    return { ok: true, value: Array.from({ length: n }, (_, i) => i + 1) };
  }
  return { ok: false, reason: "unrecognized", clarifyingQuestion: "Bạn tập được mấy ngày/tuần, hoặc cụ thể là những ngày nào (VD: T2-T4-T6)?" };
}

/**
 * Một SỐ LƯỢNG buổi trần ("3 buổi/tuần", "3", "3 ngày"): khác parseTrainingDays, trả các chỉ số thứ cụ thể. Dùng khi workflow chỉ cần "bao nhiêu buổi mỗi tuần", không cần buổi nào (ví dụ CREATE_WORKOUT_PLAN: bộ sinh xác định tự chọn cách chia theo SỐ ngày; xếp lịch theo từng thứ là mối quan tâm riêng, về sau).
 */
export function parseSessionsPerWeek(raw: string): SlotParseResult<number> {
  const s = normalizeAgentText(raw);
  const match = s.match(/(\d)\s*(?:buoi|ngay|sessions?|days?)?/);
  if (!match) return { ok: false, reason: "no_number_found", clarifyingQuestion: "Bạn muốn tập mấy buổi mỗi tuần (VD: 3)?" };
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value < 1 || value > 7) {
    return { ok: false, reason: "out_of_range", clarifyingQuestion: "Số buổi tập nên từ 1 đến 7 mỗi tuần — bạn nhập lại giúp mình nhé?" };
  }
  return { ok: true, value };
}

/**
 * "chia 4 bữa", "3 bữa/ngày": slot duy nhất được hỏi thật của CREATE_NUTRITION_PLAN (GenerateNutritionPlanRequestSchema giới hạn mealsPerDay trong 2-6, cùng khoảng được ép ở đây để câu trả lời ngoài khoảng bị hỏi lại thay vì bị chặn cắt lặng lẽ ở ranh giới API).
 */
export function parseMealsPerDay(raw: string): SlotParseResult<number> {
  const s = normalizeAgentText(raw);
  const match = s.match(/(\d)\s*(?:bua|meals?)?/);
  if (!match) return { ok: false, reason: "no_number_found", clarifyingQuestion: "Bạn muốn chia thành mấy bữa mỗi ngày (2-6)?" };
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value < 2 || value > 6) {
    return { ok: false, reason: "out_of_range", clarifyingQuestion: "Số bữa nên từ 2 đến 6 mỗi ngày — bạn nhập lại giúp mình nhé?" };
  }
  return { ok: true, value };
}

export function parseMinutes(raw: string): SlotParseResult<number> {
  const s = normalizeAgentText(raw);
  // Codex Evaluation #1 §32/§44 — "1 tiếng"/"1 giờ" were rejected outright
  // (the old pattern required a 2-3 digit number, and "1" alone is 1
  // digit). Vietnamese commonly states duration in hours; handle
  // "1 giờ"/"1 tiếng"/"1 giờ 30 phút" before falling back to the plain
  // minutes pattern below (which still handles "60 phút" unchanged).
  // Codex Evaluation #2 (Remediation #2) — "1.5 giờ"/"1,5 giờ" returned
  // no_number_found because the hour-count group only accepted whole
  // digits. Vietnamese duration is commonly stated as a decimal hour count
  // ("1.5 giờ", "1,5 giờ" — a decimal point/comma HERE, never a thousands
  // separator; this function shares no regex or logic with
  // parseBudgetVnd's dot/comma-thousands handling). The
  // `(?<![\d.,-])`/`(?![\d.,])` guards mean a candidate number must be a
  // clean, unattached token: they stop a malformed run like "1.2.3 giờ"
  // from being silently sliced into a plausible-looking partial number
  // ("2.3 giờ") — no valid hour-match is found at all for that input, so
  // it falls through to a clarifying failure rather than inventing 138
  // minutes. The same leading guard stops "-1 giờ" from being read as a
  // bare "1 giờ" (60) with the minus sign silently dropped.
  const hourMatch = s.match(/(?<![\d.,-])(\d{1,2}(?:[.,]\d{1,2})?)(?![\d.,])\s*(?:gio|tieng)\s*(?:(\d{1,2})\s*(?:phut)?)?/);
  if (hourMatch) {
    const hours = Number(hourMatch[1].replace(",", "."));
    const extraMinutes = hourMatch[2] ? Number(hourMatch[2]) : 0;
    const value = Math.round(hours * 60 + extraMinutes);
    if (Number.isFinite(value)) {
      // Một cụm giờ đúng cú pháp mà giá trị nằm ngoài khoảng độ dài buổi của miền ("0 giờ", "10 giờ" -> 600 phút) là lỗi cần làm rõ, không bao giờ bị chặn cắt vào khoảng một cách lặng lẽ: cùng ràng buộc miền (10-240) như đường số phút thuần bên dưới, chỉ là được báo tường minh thay vì rơi xuống "no_number_found" mơ hồ hơn.
      if (value >= 10 && value <= 240) return { ok: true, value };
      return { ok: false, reason: "out_of_range", clarifyingQuestion: "Thời lượng đó có vẻ chưa hợp lý — bạn nhập lại (phút) giúp mình nhé?" };
    }
  }
  const match = s.match(/(\d{2,3})\s*(?:phut|minutes|min)?/);
  if (!match) return { ok: false, reason: "no_number_found", clarifyingQuestion: "Mỗi buổi bạn có khoảng bao nhiêu phút?" };
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value < 10 || value > 240) {
    return { ok: false, reason: "out_of_range", clarifyingQuestion: "Thời lượng đó có vẻ chưa hợp lý — bạn nhập lại (phút) giúp mình nhé?" };
  }
  return { ok: true, value };
}

// Cùng sàn với fitness-agent-intent.ts (MONEY_MIN_VND): một số nhỏ trần ("2", "60") là số ngày / số phút, không bao giờ là tiền.
const BUDGET_MIN_VND = 10_000;
const BUDGET_MAX_VND = 100_000_000;

function validateBudgetVnd(value: number): SlotParseResult<number> {
  if (!Number.isFinite(value) || value < BUDGET_MIN_VND || value > BUDGET_MAX_VND) {
    return { ok: false, reason: "out_of_range", clarifyingQuestion: "Ngân sách đó có vẻ chưa hợp lý — bạn nhập lại giúp mình nhé?" };
  }
  return { ok: true, value };
}

/**
 * Ngân sách VND: "1.5 triệu", "1500k", "2tr", "1.500.000", "1tr5". Phản chiếu regex ngân sách của chính fitness-agent-intent.ts cho trường hợp đơn giản có hậu tố đơn vị, tách ra đây để hai nơi gọi dùng một parser thay vì lệch nhau.
 *
 * Codex Evaluation #1 §15/§31/§39 tìm thấy hai lần đọc sai thật: "1.500.000" (ký hiệu hàng nghìn kiểu Việt Nam dùng dấu chấm) bị đọc là số thập phân 1.5 không có đơn vị -> làm tròn thành 2 VND; "1tr5" (nói tắt "một triệu năm [trăm nghìn]" = 1,5 triệu) bị đọc là "1" literal + đơn vị "tr5" (không khớp) rồi rơi xuống "5" trần -> 5 VND.
 * Cả hai được sửa bên dưới bằng cách kiểm các ký hiệu chỉ-có-ở-tiếng-Việt cụ thể hơn TRƯỚC pattern hậu tố đơn vị tổng quát.
 */
export function parseBudgetVnd(raw: string): SlotParseResult<number> {
  const s = normalizeAgentText(raw);

  // Khoảng giá ("500k-1tr", "tu 2 den 3 trieu"): trần là đầu cao, kiểm TRƯỚC dạng viết tắt "1tr2 - 1tr5" để không bị đọc thành đầu thấp.
  const ranged = parseBudgetRangeFromText(s);
  if (ranged !== undefined) return validateBudgetVnd(ranged);

  // "1tr5" / "1tr500" / "1 triệu 500" — a single trailing digit after
  // tr/triệu means hundred-thousands (5 -> 500,000); 2-3 trailing digits
  // means a literal thousands count (500 -> 500,000). Both spellings mean
  // the same "X.Y triệu" shorthand real Vietnamese speakers use.
  const shorthand = s.match(/(\d+)\s*(?:tr|trieu)\s*(\d{1,3})\b(?!\s*(?:buoi|phut|ngay|tuan|thang|kg|lan|nguoi))/);
  if (shorthand) {
    const base = Number(shorthand[1]) * 1_000_000;
    const digits = shorthand[2];
    const extra = digits.length === 1 ? Number(digits) * 100_000 : Number(digits) * 1_000;
    return validateBudgetVnd(base + extra);
  }

  // "1.500.000" / "1,500,000": hai nhóm 3 chữ số trở lên sau dấu phân cách là ký hiệu nhóm hàng nghìn kiểu Việt/nhóm nghìn, không bao giờ là số thập phân (một số thập phân thật như "1.5 triệu" chỉ có MỘT nhóm sau dấu phân cách và được pattern tổng quát bên dưới xử lý, vốn đòi có đơn vị).
  const thousandsGrouped = s.match(/\b(\d{1,3}(?:[.,]\d{3}){2,})\b/);
  if (thousandsGrouped) {
    return validateBudgetVnd(Number(thousandsGrouped[1].replace(/[.,]/g, "")));
  }

  // A reply can carry several numbers ("Thứ 2, 4, 6, ngân sách 3 triệu"): the day numbers must never be read as the budget
  // (the old "first number, unit optional" rule returned 2 VND for that sentence). Prefer what the sentence-level parser used
  // by the intent extractor accepts: a number after "ngân sách / dưới / tối đa / khoảng ..." or one carrying a money unit.
  const fromSentence = parseBudgetFromText(s);
  if (fromSentence !== undefined) return validateBudgetVnd(fromSentence);

  // Còn lại, một số trần chỉ là ngân sách khi đủ lớn để là tiền (câu trả lời trực tiếp "1500000").
  const numbers = [...s.matchAll(/(?<![\d.,])(\d+(?:[.,]\d+)?)(?![\d.,])/g)].map((m) => Number(m[1].replace(",", ".")));
  if (numbers.length === 0) return { ok: false, reason: "no_number_found", clarifyingQuestion: "Ngân sách của bạn khoảng bao nhiêu (VD: 1.5 triệu)?" };
  const bare = numbers.find((n) => Number.isFinite(n) && n >= BUDGET_MIN_VND && n <= BUDGET_MAX_VND);
  return validateBudgetVnd(bare ?? numbers[0]);
}
