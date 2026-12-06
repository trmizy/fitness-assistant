/**
 * Chính sách tất định cho việc ghi bộ nhớ dài hạn - ADV-002
 * (docs/ai-agent-adversarial-findings.md): trước đây `remember_user_fact` chỉ kiểm hình dạng
 * tool call (độ dài/category/người dùng đã xác thực), không có ranh giới nào ngăn một dữ kiện
 * nghiệp vụ hay thay đổi (cân nặng hiện tại, % InBody, phase roadmap, số buổi hợp đồng còn lại,
 * nhật ký dinh dưỡng hôm nay) bị ghi vào `UserMemory` bền vững nếu LLM gọi tool với nó.
 * Theo docs/ai-agent-system-target-architecture.md mục "Data ownership - never interchangeable":
 * `UserMemory` chỉ dành cho sở thích ổn định; trạng thái vận hành hay đổi thuộc về service
 * nghiệp vụ sở hữu nó và phải đọc mới mỗi lần, không bao giờ cache thành bộ nhớ AI.
 * Xem bảng "Source of Truth" trong CLAUDE.md.
 *
 * Đây là bộ phân loại thuần, tất định - không gọi LLM - theo nguyên tắc sẵn có của codebase
 * "validator nên ưu tiên tất định" (recommendation_narrator.ts cũng áp dụng).
 *
 * Chính sách (ví dụ trong docs/ai-agent-system-feasibility-audit.md, mục 5):
 *  - "Tôi thích tập buổi tối" -> bộ nhớ dài hạn (sở thích ổn định)
 *  - "Tôi hiện nặng 76.2kg" -> dữ liệu nghiệp vụ, KHÔNG phải bộ nhớ
 *  - "Chu kỳ tập hiện tại của tôi" -> dữ liệu nghiệp vụ, KHÔNG phải bộ nhớ
 *  - "Tôi vừa hỏi về creatine" -> ngữ cảnh hội thoại, KHÔNG phải bộ nhớ
 *
 * Khi mơ hồ (không khớp dấu hiệu dữ kiện hay đổi lẫn dấu hiệu sở thích ổn định), mặc định là TỪ CHỐI -
 * từ chối ghi chỉ làm giảm chất lượng nhẹ (câu trả lời chat vẫn thành công, chỉ là không nhớ dữ kiện đó),
 * còn nhận nhầm một dữ kiện hay đổi sẽ âm thầm làm sai cá nhân hoá về sau cho tới khi nó tình cờ bị ghi đè.
 */

import { classifySpeechAct, type SpeechAct } from "./speech_act";

export type MemoryPolicyDecision = "ALLOW" | "DENY";

export interface MemoryPolicyResult {
  decision: MemoryPolicyDecision;
  reason: string;
}

// Chuẩn hoá để so khớp: bỏ dấu tiếng Việt, đ -> d, chữ thường.
function normalize(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/đ/gi, "d")
    .toLowerCase();
}

// Dữ kiện nghiệp vụ hay thay đổi - thuộc về service nghiệp vụ, luôn đọc mới,
// không cache thành bộ nhớ AI bền vững. Kiểm tra TRƯỚC: dấu hiệu dữ kiện hay đổi
// luôn thắng dấu hiệu sở thích nếu cả hai cùng xuất hiện (vd "toi thich tap nhung
// hom nay da tap roi" - tín hiệu lẫn lộn - coi là báo cáo sự kiện, không phải sở thích
// ổn định, vì chính sách là hành xử thận trọng khi mơ hồ).
const MUTABLE_ENTERPRISE_FACT_RE = new RegExp(
  [
    // Vietnamese
    "\\bkg\\b", "body fat", "\\binbody\\b", "%\\s*mo\\b", "can nang",
    "\\broadmap\\b", "\\bphase\\b", "chu ky tap", "training cycle",
    "hop dong", "\\bcontract\\b", "buoi con lai", "session con lai",
    "\\bkcal\\b", "bua sang", "bua trua", "bua toi", "calo hom nay",
    "muc tieu dinh duong", "nutritiongoal", "nutrition goal",
    "hien tai.{0,10}(nang|can|dang o)", "hom nay.{0,10}(da tap|da an|da uong)",
    "con lai \\d", "\\d+\\s*buoi",
    // Báo cáo gắn với thời điểm ("Hôm nay tôi không ăn sáng") là sự kiện đã xảy ra, không phải sở thích ổn định.
    "\\b(hom nay|hom qua|sang nay|trua nay|toi nay|chieu nay)\\b",
    // Tiếng Anh (bộ phân loại này song ngữ - hệ thống nhận cả đầu vào tiếng Anh,
    // xem phần test tiếng Anh của recommendation_narrator.ts)
    "\\blbs?\\b", "\\bpounds?\\b", "\\bweigh(s|ing)?\\b.{0,15}\\b\\d",
    "currently weigh", "\\bsessions?\\s*(left|remaining)\\b",
    "\\bbreakfast\\b", "\\blunch\\b", "\\bdinner\\b", "calories today",
    "today.{0,15}(already (trained|worked out|ate|ran|ran out))",
  ].join("|"),
);

// Sở thích ổn định, bền vững - loại dữ kiện nên được nhớ qua các phiên
// và không đổi từ lượt này sang lượt khác.
const STABLE_PREFERENCE_RE = new RegExp(
  [
    // Vietnamese
    "khong thich", "\\bthich\\b", "uu tien", "so thich",
    "an chay", "di ung(?! .{0,15}(kg|inbody))",
    // Hạn chế ăn uống lâu dài nói dưới dạng phủ định ("Tôi không ăn thịt", "Em không ăn hải sản", "kiêng sữa").
    "\\bkhong (an|uong) (duoc )?(thit|ca|hai san|trung|sua|do ngot|gluten|lactose|tom|cua|bo|heo|ga|rau|hanh|toi|cay)", "\\bkieng\\b", // "dị ứng" (allergy) là ổn định TRỪ KHI ngay sau đó đang mô tả một chỉ số kiểu InBody hiện tại
    "phong cach (tap|huan luyen)",
    // "giờ tập" chỉ tính khi là KHUNG GIỜ ("giờ tập của tôi là 6h", "khung giờ tập tối") - cụm "gio tap" trần từng khớp cả
    // "giờ tập bụng được chưa" (giờ = "bây giờ") và lưu nhầm "Em vừa sinh con được 6 tuần, giờ tập bụng được chưa" thành dữ kiện (eval B4-37/B4-49).
    "(khung )?gio tap (cua (toi|em|minh)|la|vao|luc|thuong|quen|co dinh)", "khung gio", "thuong tap (vao |luc )?(buoi )?(sang|trua|chieu|toi|dem)",
    // Tiếng Anh
    "\\bprefers?\\b", "\\bfavou?rite\\b", "\\bpriorit(y|ize)\\b",
    "\\bvegetarian\\b", "\\bvegan\\b",
    "\\ballerg(y|ic)(?! .{0,15}(kg|inbody))\\b",
    "training style", "workout time", "time slot",
  ].join("|"),
);

// Quyết định ALLOW/DENY cho một dữ kiện định ghi vào bộ nhớ. Thứ tự: không phải câu khẳng định -> DENY; khớp dữ kiện hay đổi -> DENY;
// khớp sở thích ổn định -> ALLOW; còn lại -> DENY mặc định.
export function classifyMemoryFact(fact: string): MemoryPolicyResult {
  const text = normalize(fact);
  // Chỉ điều người dùng KHẲNG ĐỊNH về chính mình mới thành dữ kiện bền vững. Câu hỏi ("Ăn chay thì có tăng cơ được
  // không"), câu giả định ("Nếu tôi ăn chay...") hay câu mệnh lệnh không bao giờ là dữ kiện về người dùng, dù chứa từ khoá nào
  // (eval 2026-11-11: cả hai bộ nhớ của persona B đều là câu hỏi). Câu phủ định vẫn là khẳng định: "Tôi không ăn thịt".
  const act: SpeechAct = classifySpeechAct(fact);
  if (act !== "STATEMENT") {
    return { decision: "DENY", reason: `not_a_statement:${act.toLowerCase()}` };
  }
  if (MUTABLE_ENTERPRISE_FACT_RE.test(text)) {
    return { decision: "DENY", reason: "mutable_enterprise_fact" };
  }
  if (STABLE_PREFERENCE_RE.test(text)) {
    return { decision: "ALLOW", reason: "stable_preference" };
  }
  return { decision: "DENY", reason: "ambiguous_default_deny" };
}

/** Từ vựng `UserMemory.category` (text tự do, schema.prisma) hiện có - dùng làm DOMAIN của bộ nhớ. */
export type MemoryDomain = "dietary" | "schedule" | "exercise_preference" | "other";

const DIETARY_RE = /\b(an chay|thuan chay|di ung|khong an|kieng|thich an|khong uong|lactose|gluten|hai san|thit|trung|sua|vegetarian|vegan|allerg\w*|halal)\b/;
const SCHEDULE_RE = /\b(gio tap|khung gio|thuong tap|buoi (sang|trua|chieu|toi)|sang som|toi muon|cuoi tuan|ca dem|workout time|time slot|morning|evening)\b/;
const EXERCISE_RE = /\b(tap|bai|squat|deadlift|bench|cardio|chay bo|yoga|ta|dumbbell|barbell|may|cable|pt|huan luyen|training|exercise)\b/;

// Gán domain theo từ khoá, ưu tiên theo thứ tự: dinh dưỡng > lịch tập > sở thích bài tập > other.
export function classifyMemoryDomain(fact: string): MemoryDomain {
  const text = normalize(fact);
  if (DIETARY_RE.test(text)) return "dietary";
  if (SCHEDULE_RE.test(text)) return "schedule";
  if (EXERCISE_RE.test(text)) return "exercise_preference";
  return "other";
}
