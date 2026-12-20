import type { LanguageDecision, ResponseLanguage } from "./types";
import { isBareGreeting } from "./meta_question";

const userLanguageLock = new Map<string, ResponseLanguage>();

/**
 * Bỏ dấu / dấu thanh để dạng có dấu ("trả lời bằng tiếng việt")
 * và không dấu ("tra loi bang tieng viet") cùng quy về một chuỗi ASCII.
 * Các bước: chữ thường -> tách NFD -> bỏ dấu kết hợp -> gộp khoảng trắng.
 */
function normalizeForMatch(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "") // strip combining diacritical marks
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Tiếng Việt không dấu ("toi bi dau nguc va kho tho khi tap") không có dấu cho phép kiểm tra ở trên và có thể không chứa cụm cố định nào;
 * nó từng được trả lời bằng TIẾNG ANH - kể cả câu trả lời cấp cứu y tế, cho đúng người dùng cần hiểu nó nhất. Danh sách cụm không
 * bao giờ đầy đủ, nên đếm thêm các âm tiết CHỨC NĂNG/TRIỆU CHỨNG tiếng Việt khi đã bỏ dấu. Chỉ liệt kê các âm tiết không phải
 * từ tiếng Anh thông thường (không có "la", "do", "an", "ban", "mat", "tap", "can"...), và các từ dừng tiếng Anh được đếm đối trọng.
 */
const VI_PLAIN_SYLLABLES = new Set([
  "toi", "khong", "nhung", "duoc", "nhu", "muon", "minh", "cua", "nay", "roi", "voi", "thi", "hay", "gi", "sao", "dang", "nen", "khi", "bi", "va",
  "cung", "con", "rat", "qua", "nhieu", "it", "hon", "that", "nao", "dau", "dau", "nguc", "kho", "tho", "bung", "lung", "dui", "goi", "tim", "dap", "ngat", "xiu",
  "chong", "buon", "non", "met", "moi", "nhuc", "sung", "te", "tuc", "bac", "si", "kham", "benh", "thuoc", "an", "ngu", "uong", "tap", "giam", "tang",
]);
const VI_STRONG = new Set(["toi", "khong", "nhung", "duoc", "nhu", "muon", "minh", "cua", "nay", "roi", "voi", "thi", "hay", "gi", "sao", "dang", "nen", "khi", "bi", "cung", "nguc", "kho", "tho", "nhuc", "ngat", "xiu", "chong", "buon", "bung", "dui", "goi"]);
const EN_STOP = new Set(["the", "is", "are", "i", "my", "me", "you", "your", "and", "or", "to", "of", "for", "with", "what", "how", "should", "can", "do", "does", "have", "has", "it", "in", "on", "that", "this", "when", "why", "which", "please", "about", "after", "before", "get", "give"]);
function looksLikeUnaccentedVietnamese(text: string): boolean {
  const tokens = text.toLowerCase().replace(/[^a-z\s]/g, " ").split(/\s+/).filter(Boolean);
  if (tokens.length < 3) return false;
  const strong = new Set(tokens.filter((t) => VI_STRONG.has(t)));
  const vi = tokens.filter((t) => VI_PLAIN_SYLLABLES.has(t)).length;
  const en = tokens.filter((t) => EN_STOP.has(t)).length;
  return strong.size >= 2 && vi > en;
}

function detectLanguage(message: string): ResponseLanguage {
  const text = message.toLowerCase();
  // Dấu riêng của tiếng Việt (dấu thanh + dấu nguyên âm ngoài Latin cơ bản)
  const hasVietnameseDiacritics = /[\u00C0-\u024F\u1E00-\u1EFF]/.test(message);
  // Từ tiếng Việt thông dụng không dấu làm phương án dự phòng - giữ dưới dạng cụm nhiều từ
  // (không phải từ ngắn đơn) để tránh dương tính giả với tiếng Anh
  // (vd "la"/"do"/"an" trần cũng có thể là tiếng Anh; "cho toi"/"an uong" thì không).
  const viSignals =
    /(lich tap|bai tap|giam mo|tang co|thuc don|tieng viet|tap gym|buoi tap|tuan nay|hom nay|hom qua|ngay mai|cho toi|minh nen|minh muon|lam sao|nhu the nao|the nao|xin chao|chao ban|cam on|giup toi|giup minh|cho hoi|bao nhieu|bao lau|khi nao|o dau|tai sao|duoc khong|an uong|dinh duong|giam can|tang can|suc khoe|the duc|khong the|khong biet)/i;
  if (hasVietnameseDiacritics || viSignals.test(text)) return "vi";
  // A bare "hello"/"heloo"/"hi" carries no language signal; Gymini is Vietnamese-first (DEV 2026-12-12: "heloo" got an English answer).
  if (isBareGreeting(message)) return "vi";
  return looksLikeUnaccentedVietnamese(text) ? "vi" : "en";
}

function parseExplicitLanguageRequest(
  message: string,
): ResponseLanguage | undefined {
  // Chuẩn hoá để cả dạng có dấu lẫn không dấu cùng khớp một pattern ASCII.
  const norm = normalizeForMatch(message);
  if (
    /(tra loi bang tieng viet|chi dung tieng viet|noi tieng viet|speak vietnamese)/i.test(
      norm,
    )
  ) {
    return "vi";
  }
  if (
    /(reply in english|speak english|tra loi bang tieng anh|use english)/i.test(
      norm,
    )
  ) {
    return "en";
  }
  return undefined;
}

export const languageGuard = {
  resolve(userMessage: string, userId?: string): LanguageDecision {
    const explicitRequest = parseExplicitLanguageRequest(userMessage);

    if (userId && explicitRequest) {
      userLanguageLock.set(userId, explicitRequest);
      return {
        responseLanguage: explicitRequest,
        locked: true,
        lockReason: "explicit_user_request",
      };
    }

    if (userId) {
      const existing = userLanguageLock.get(userId);
      if (existing) {
        return {
          responseLanguage: existing,
          locked: true,
          lockReason: "explicit_user_request",
        };
      }
    }

    return {
      responseLanguage: detectLanguage(userMessage),
      locked: false,
      lockReason: "user_last_message",
    };
  },

  resetLock(userId: string): void {
    userLanguageLock.delete(userId);
  },
};
