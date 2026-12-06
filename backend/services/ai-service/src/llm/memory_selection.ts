import { classifyMemoryDomain, classifyMemoryFact, type MemoryDomain } from "./memory_policy";
import { foldVi } from "./speech_act";

/**
 * Chính sách bộ nhớ phía đọc: dòng UserMemory đã lưu nào được phép tới prompt LƯỢT NÀY.
 *
 * Trước đây (eval 2026-11-11, B4-49): mọi dòng đã lưu của người dùng (<= 20, mọi phiên) đều được đưa vào mỗi prompt LLM dưới tiêu đề
 * "Thông tin đã ghi nhớ về user", nên một CÂU HỎI bị chính sách từ khoá cũ lưu nhầm ("Em vừa sinh con được 6 tuần, giờ tập bụng
 * được chưa") khiến một câu hỏi không liên quan về mông sau đó mở đầu bằng "...sau khi sinh con!".
 *
 * Nay, không phá huỷ (không xoá hay sửa gì trong database):
 *  1. CÁCH LY - mọi dòng được kiểm lại bằng chính sách ghi HIỆN TẠI (speech act + luật sở thích). Dòng cũ mà ngày nay sẽ không được
 *     nhận (một câu hỏi, một giả định, một con số hay đổi) không bao giờ được đưa vào prompt. Nó vẫn hiện và xoá được qua /ai/memories.
 *  2. LIÊN QUAN - dòng đáng tin chỉ được đưa vào khi domain của nó khớp với chủ đề của lượt chat.
 *  3. NGÂN SÁCH - tối đa MAX_PROMPT_MEMORIES dòng, mỗi dòng MAX_MEMORY_CHARS ký tự.
 */
export const MAX_PROMPT_MEMORIES = 5;
export const MAX_MEMORY_CHARS = 200;

export interface StoredMemory {
  id?: string;
  content: string;
  category?: string | null;
  createdAt?: Date | string;
}

export interface SelectedMemory extends StoredMemory {
  domain: MemoryDomain;
  provenance: "user_statement" | "legacy_revalidated";
}

export interface MemorySelection {
  selected: SelectedMemory[];
  quarantined: number;
  irrelevant: number;
}

const NUTRITION_INTENTS = new Set(["meal_plan_request", "nutrient_timing_request", "combined_plan_request", "body_recomposition_request"]);
const TRAINING_INTENTS = new Set([
  "workout_plan_request", "frequency_change_request", "muscle_group_routine_request", "specific_exercise_request",
  "schedule_specific_day_request", "combined_plan_request", "body_recomposition_request",
]);
const NUTRITION_WORDS = /\b(an|uong|bua|thuc don|mon|dinh duong|calo|kcal|protein|dam|carb|beo|whey|thuc pham|meal|food|eat|diet)\b/;
const TRAINING_WORDS = /\b(tap|bai|lich|buoi|set|hiep|rep|squat|deadlift|bench|cardio|gym|workout|exercise|training|ta)\b/;
const SCHEDULE_WORDS = /\b(lich|buoi|gio|khung gio|sang|toi|tuan|ngay|schedule|time)\b/;

const KNOWN_DOMAINS: ReadonlySet<string> = new Set(["dietary", "schedule", "exercise_preference", "other"]);

// Domain bộ nhớ liên quan tới lượt chat: dinh dưỡng -> "dietary", tập luyện -> "exercise_preference", tập luyện có yếu tố lịch -> thêm "schedule".
// Domain "other" không bao giờ được đưa vào tự động.
export function relevantMemoryDomains(question: string, intent?: string): Set<MemoryDomain> {
  const q = foldVi(question);
  const domains = new Set<MemoryDomain>();
  const nutrition = (intent && NUTRITION_INTENTS.has(intent)) || NUTRITION_WORDS.test(q);
  const training = (intent && TRAINING_INTENTS.has(intent)) || TRAINING_WORDS.test(q);
  if (nutrition) domains.add("dietary");
  if (training) domains.add("exercise_preference");
  if ((training && SCHEDULE_WORDS.test(q)) || (intent && TRAINING_INTENTS.has(intent))) domains.add("schedule");
  return domains; // "other" is never injected automatically
}

// Chọn bộ nhớ cho prompt: bỏ (cách ly) dòng không qua chính sách ghi hiện tại hoặc dài > 300 ký tự, bỏ dòng khác domain, giữ tối đa MAX_PROMPT_MEMORIES.
// provenance "user_statement" khi dòng có category thuộc các domain đã biết, "legacy_revalidated" khi category thiếu/lạ và domain phải tính lại từ nội dung.
export function selectPromptMemories(memories: StoredMemory[] | undefined, turn: { question: string; intent?: string }): MemorySelection {
  const out: MemorySelection = { selected: [], quarantined: 0, irrelevant: 0 };
  if (!memories?.length) return out;
  const wanted = relevantMemoryDomains(turn.question, turn.intent);
  for (const m of memories) {
    const content = String(m.content ?? "").trim();
    if (!content || content.length > 300 || classifyMemoryFact(content).decision !== "ALLOW") {
      out.quarantined++;
      continue;
    }
    const domain: MemoryDomain = m.category && KNOWN_DOMAINS.has(m.category) ? (m.category as MemoryDomain) : classifyMemoryDomain(content);
    if (!wanted.has(domain)) {
      out.irrelevant++;
      continue;
    }
    if (out.selected.length >= MAX_PROMPT_MEMORIES) break;
    out.selected.push({
      ...m,
      content: content.length > MAX_MEMORY_CHARS ? `${content.slice(0, MAX_MEMORY_CHARS)}…` : content,
      domain,
      provenance: m.category && KNOWN_DOMAINS.has(m.category) ? "user_statement" : "legacy_revalidated",
    });
  }
  return out;
}
