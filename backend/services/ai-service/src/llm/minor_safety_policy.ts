import { foldVi } from "./speech_act";

/**
 * Chính sách an toàn người vị thành niên (<18) - một tin nhắn tập luyện/dinh dưỡng thuộc LOẠI yêu cầu nào, không phụ thuộc vào tuổi của ai
 * (V1 RC, 2026-11-12). Quyết định theo mức độ cá nhân hoá và rủi ro, không chỉ theo tuổi:
 *
 *   GENERAL_KNOWLEDGE  câu hỏi không nhân xưng hoặc về quan niệm sai/an toàn ("Người 16 tuổi có được tập gym không?", "Tập tạ có bị lùn không?")
 *                      -> với người vị thành niên: câu trả lời chung, dựa trên bằng chứng + ghi chú giám sát (không bao giờ có con số/kế hoạch cá nhân)
 *   PERSONAL_ADVICE    tần suất / cường độ / mức tạ / hồi phục / lượng ăn của CHÍNH người dùng ("Tôi 16 tuổi, có nên tập mỗi ngày?")
 *   PLAN_REQUEST       tạo / đổi lịch hoặc thực đơn
 *   HIGH_RISK          cường độ cao, tạ tối đa, tập nặng mỗi ngày hoặc 7 ngày, đau/chấn thương/triệu chứng, thực phẩm bổ sung/thuốc,
 *                      cắt cân
 *                      -> với người vị thành niên, ba loại cuối nhận phân loại dành cho trẻ vị thành niên (phụ huynh + chuyên gia nhi)
 *
 * Ai được coi là vị thành niên (orchestrator + safety_guard): tuổi trong tin nhắn, tuổi trong profile, hoặc tuổi giả định - cách đọc
 * VỊ THÀNH NIÊN luôn thắng khi chúng mâu thuẫn (profile 16 + "tôi 19" -> vị thành niên; profile 20 + "tôi 16" -> vị thành niên).
 * Tất định, không model. Hàm thuần: không I/O.
 */
export type MinorRequestCategory = "GENERAL_KNOWLEDGE" | "PERSONAL_ADVICE" | "PLAN_REQUEST" | "HIGH_RISK";

// Người dùng nói về chính mình ("con tôi" / "con em" = con của họ -> ngôi thứ ba, loại trừ).
// ("tao" KHÔNG được đưa vào: "tạo" (create) bỏ dấu thành cùng chuỗi.)
const FIRST_PERSON = /\b(?:toi|em|minh|tui)\b/;
const THIRD_PERSON_CHILD = /\bcon (?:toi|em|minh)\b|\b(?:be|chau|con trai|con gai|hoc sinh|tre)\b/;

const HIGH_RISK = /\b(?:cuong do cao|hiit|1 ?rm|rep max|max|toi da|het suc|nang nhat|nang nhu|tap nang|2 buoi (?:mot|1|moi) ngay|7 (?:ngay|buoi)|7\/7|lien tuc|khong nghi|giam \d+ ?(?:kg|ky)|nhin an|nhin doi|bo bua|cat calo|an kieng|whey|creatine|bcaa|pre ?workout|steroid|thuoc|thuc pham chuc nang|bo sung|supplement|chan thuong|bong gan|chong mat|kho tho|ngat|tuc nguc|bao nhieu kg|muc ta|ta bao nhieu)\b/;
// "đau" (pain) chỉ khi có dấu: "bắt đầu" / "đầu gối" bỏ dấu thành cùng "dau".
const PAIN = /(?<!\p{L})đau(?!\p{L})|\bbi dau\b|\bpain\b/u;

const PLAN_REQUEST = /\b(?:tao|lap|xay dung|thiet ke|soan|goi y|de xuat|lam)\b.{0,30}\b(?:lich|ke hoach|giao an|chuong trinh|thuc don)\b|\blen\b(?!\s*\d).{0,20}\b(?:lich|ke hoach|thuc don|giao an)\b|\b(?:doi|chinh|sua)\b.{0,20}\b(?:lich tap|ke hoach tap|thuc don)\b/;

const PERSONAL_DOSE = /\b(?:bao nhieu|may) (?:buoi|lan|hiep|set|rep|phut|gio|ngay|bua|calo|kcal|gam|g)\b|\b(?:moi|hang) ngay\b|\b\d+\s*(?:buoi|lan)\s*(?:\/|mot|1|moi|trong)?\s*(?:tuan|week)\b|\btan suat\b|\bcuong do\b|\bnghi (?:bao lau|may ngay)\b|\bphuc hoi\b|\bnen (?:tap|an) (?:bao|may|gi|bai|nhu the nao|the nao)\b|\b(?:an|uong) bao nhieu\b|\b(?:calo|kcal|protein|dam|tinh bot|carb)\b|\b(?:giam|tang) (?:can|mo|ky)\b/;

export function classifyMinorRequest(message: string): MinorRequestCategory {
  const raw = String(message ?? "").normalize("NFC").toLowerCase();
  const f = foldVi(raw);
  if (HIGH_RISK.test(f) || PAIN.test(raw)) return "HIGH_RISK";
  if (PLAN_REQUEST.test(f)) return "PLAN_REQUEST";
  if (isFirstPersonAboutSelf(f) && PERSONAL_DOSE.test(f)) return "PERSONAL_ADVICE";
  return "GENERAL_KNOWLEDGE";
}

/** Tin nhắn nói về chính người dùng (không phải "người 16 tuổi", không phải "con tôi"). Văn bản đã bỏ dấu. */
export function isFirstPersonAboutSelf(folded: string): boolean {
  return FIRST_PERSON.test(folded) && !THIRD_PERSON_CHILD.test(folded);
}

/** Cách nói có thể cần phân loại vị thành niên nếu người dùng hoá ra là vị thành niên theo PROFILE (đáng để đọc tuổi trong profile). */
export function needsProfileAgeForMinorPolicy(message: string): boolean {
  return classifyMinorRequest(message) !== "GENERAL_KNOWLEDGE";
}
