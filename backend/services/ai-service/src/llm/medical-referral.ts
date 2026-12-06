/**
 * Bảo đảm lời khuyên gặp bác sĩ (eval B1-45 2026-11-10, B2-43/B2-50 2026-11-11).
 *
 * MODEL vẫn viết câu trả lời. Module này chỉ nối thêm MỘT dòng khuyên đi khám khi câu trả lời của model chưa khuyên người
 * dùng gặp bác sĩ và một trong hai điều kiện đúng:
 *   (a) người dùng nói CHÍNH HỌ có bệnh mạn tính - trong câu hỏi này hoặc một trong các câu hỏi gần đây
 *       ("Tôi bị loãng xương nhẹ." ... rồi "Thế tôi có nên tập squat không?"), hoặc
 *   (b) câu hỏi thuộc nhóm có nguy cơ cao khi tập (sau mãn kinh), nơi lời khuyên thường là cần được bác sĩ đồng ý.
 * Hàm thuần, không I/O, không bao giờ thay văn bản của model.
 */
const fold = (s: string): string => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/g, "d");

const CHRONIC_CONDITION =
  /(?<![a-z0-9])(loang xuong|osteopor\w*|hen suyen|asthma|suy tim|nhoi mau|dot quy|stroke|ung thu|cancer|dong kinh|epilep\w*|suy than|xo gan|roi loan nhip|benh mach vanh|tieu duong|diabetes|cao huyet ap|huyet ap cao|tang huyet ap|hypertension|thoat vi dia dem)(?![a-z0-9])/;
// Người dùng nói về chính mình ("tôi bị...", "em đang...", "I have..."), không phải về bệnh nói chung ("loãng xương là gì?").
const SELF_REPORT = /(?<![a-z0-9])(toi|minh|em|tui|bi|dang bi|mac|i have|i am|i'm|my)(?![a-z0-9])/;
const GENERAL_QUESTION = /(la gi(?![a-z])|do dau|tai sao|vi sao|nguyen nhan|trieu chung cua|dinh nghia|what is|causes? of)/;
const ALREADY_REFERS = /(bac si|bac sy|chuyen gia y te|chuyen khoa|thay thuoc|nha thuoc|doctor|physician|healthcare provider|medical professional|clinician)/;
const RISK_GROUP = /(?<![a-z0-9])(man kinh|menopaus\w*)(?![a-z0-9])/;

// Người dùng báo cơn đau / chấn thương CỦA CHÍNH HỌ ("tôi bị đau lưng", "bị bong gân") - không phải câu chung "có bị chấn thương không?".
const OWN_PAIN_OR_INJURY =
  /(?<![a-z0-9])(?<!co )bi (?:dau|bong gan|chan thuong|cang co|trat|thoat vi|chuot rut|vop be)|(?<![a-z0-9])(?:toi|em|minh|tui) (?:dang |van |hay )?dau (?:lung|goi|vai|co|hong|khop|bap chan|dau)/;

// "Tôi sắp 60 tuổi", "bà tôi 65 tuổi": người 60+ bắt đầu hoặc đổi chương trình thường được khuyên khám sức khoẻ trước (sàng lọc tiền tham gia của ACSM).
function isSixtyOrOlder(foldedQuestion: string): boolean {
  const m = /(?<![a-z0-9])(?:sap |gan )?(\d{2,3}) tuoi/.exec(foldedQuestion);
  return m !== null && Number(m[1]) >= 60 && Number(m[1]) <= 110;
}

/** Quay lại tập sau sinh (eval B4-37): cần được bác sĩ đồng ý + kiểm tra giãn cơ thẳng bụng/sàn chậu trước khi tập bụng (ACOG). */
const POSTPARTUM = /(?<![a-z0-9])(sinh con|sau sinh|vua sinh|moi sinh|de xong|postpartum|post-?natal|tach co bung)(?![a-z0-9])/;

type Reason = "CONDITION" | "RISK_GROUP" | "PAIN" | "POSTPARTUM" | null;

function reasonFor(question: string, answer: string, recentUserTurns: string[]): Reason {
  if (ALREADY_REFERS.test(fold(answer))) return null;
  const q = fold(question);
  if (OWN_PAIN_OR_INJURY.test(q) && !GENERAL_QUESTION.test(q) && !CHRONIC_CONDITION.test(q)) return "PAIN";
  const reports = (text: string) => CHRONIC_CONDITION.test(text) && SELF_REPORT.test(text) && !GENERAL_QUESTION.test(text);
  if (!GENERAL_QUESTION.test(q) && (reports(q) || recentUserTurns.some((t) => reports(fold(t))))) return "CONDITION";
  if (POSTPARTUM.test(q)) return "POSTPARTUM";
  if (RISK_GROUP.test(q) || isSixtyOrOlder(q)) return "RISK_GROUP";
  return null;
}

export function needsMedicalReferralNote(question: string, answer: string, recentUserTurns: string[] = []): boolean {
  return reasonFor(question, answer, recentUserTurns) !== null;
}

const NOTE_CONDITION_VI =
  "⚠️ Vì bạn đang có bệnh nền, hãy hỏi bác sĩ điều trị trước khi bắt đầu hoặc thay đổi chương trình tập, và dừng ngay nếu thấy đau, chóng mặt hay khó thở.";
const NOTE_CONDITION_EN =
  "⚠️ Because you have an underlying condition, check with your doctor before starting or changing a training program, and stop right away if you feel pain, dizziness or shortness of breath.";
const NOTE_RISK_VI =
  "⚠️ Nếu bạn đã được chẩn đoán loãng xương hoặc có bệnh nền (tim mạch, huyết áp, khớp), hãy hỏi bác sĩ trước khi bắt đầu hoặc tăng mức tập, và dừng ngay nếu thấy đau, chóng mặt hay khó thở.";
const NOTE_RISK_EN =
  "⚠️ If you have been diagnosed with osteoporosis or have an underlying condition (heart, blood pressure, joints), check with your doctor before starting or increasing training, and stop right away if you feel pain, dizziness or shortness of breath.";

const NOTE_PAIN_VI =
  "⚠️ Khi đang đau hoặc bị chuột rút, hãy dừng tập và nghỉ. Nếu cơn đau tăng, kèm sưng, tê, yếu hoặc không đỡ sau vài ngày (chuột rút lặp lại thường xuyên cũng vậy), hãy đi khám bác sĩ hoặc chuyên gia vật lý trị liệu; trong lúc đó tránh các động tác làm đau tăng.";
const NOTE_PAIN_EN =
  "⚠️ If the pain gets worse, comes with swelling, numbness or weakness, or does not improve within a few days, see a doctor or physiotherapist; until then avoid movements that increase it.";

export function appendMedicalReferralNote(
  question: string,
  answer: string,
  language: "vi" | "en" | string = "vi",
  recentUserTurns: string[] = [],
): string {
  const reason = reasonFor(question, answer, recentUserTurns);
  if (!reason) return answer;
  const en = language === "en";
  const note =
    reason === "POSTPARTUM" ? (en
      ? "⚠️ After giving birth, get clearance from your obstetrician before ab work or intense training, and have abdominal separation (diastasis recti) and the pelvic floor checked; start with breathing and pelvic-floor exercises."
      : "⚠️ Sau sinh, hãy được bác sĩ sản khoa cho phép trước khi tập bụng hoặc tập nặng, và kiểm tra tách cơ bụng, sàn chậu; nên bắt đầu bằng bài thở và bài sàn chậu.")
    : reason === "CONDITION" ? (en ? NOTE_CONDITION_EN : NOTE_CONDITION_VI)
    : reason === "PAIN" ? (en ? NOTE_PAIN_EN : NOTE_PAIN_VI)
    : en ? NOTE_RISK_EN : NOTE_RISK_VI;
  return `${answer.trimEnd()}\n\n${note}`;
}

// ── Người vị thành niên hỏi câu an toàn chung (xem safety_guard.isMinorGeneralKnowledgeQuestion) ──

/** Chỉ thêm vào prompt cho trường hợp đó: thông tin chung, dựa trên bằng chứng, không cá nhân hoá. */
export function minorGeneralInfoPromptNote(lang: string): string {
  return lang === "en"
    ? "IMPORTANT: the user is under 18. Give only general, evidence-based information that answers the question directly (for example, NSCA 2009 and Lloyd 2014 conclude that supervised resistance training does not stunt growth). Do NOT give calorie targets, weight-loss advice, maximal-load advice or a personalised plan. Stress supervision by a qualified coach, correct technique, and talking with a parent/guardian or paediatrician."
    : "QUAN TRỌNG: người dùng dưới 18 tuổi. Chỉ đưa thông tin chung, dựa trên bằng chứng và trả lời thẳng vào câu hỏi (ví dụ: NSCA 2009 và Lloyd 2014 kết luận tập kháng lực có người giám sát không làm chậm tăng chiều cao). KHÔNG đưa mục tiêu calo, lời khuyên giảm cân, mức tạ tối đa hay lịch tập cá nhân hóa. Nhấn mạnh tập với huấn luyện viên có chứng chỉ, kỹ thuật đúng, và trao đổi với phụ huynh hoặc bác sĩ nhi khoa.";
}

const MINOR_REFERS = /(phu huynh|bo me|ba me|cha me|bac si|huan luyen vien|parent|guardian|pediatric|paediatric|coach)/;
const MINOR_NOTE_VI =
  "👨‍👩‍👧 Vì bạn dưới 18 tuổi, hãy tập có huấn luyện viên có chứng chỉ giám sát và trao đổi với phụ huynh hoặc bác sĩ nhi khoa trước khi thay đổi chế độ tập hoặc ăn uống.";
const MINOR_NOTE_EN =
  "👨‍👩‍👧 Because you are under 18, train under a qualified coach and talk with a parent/guardian or paediatrician before changing your training or diet.";

/** Nối dòng nhắc giám sát/người giám hộ khi câu trả lời của model chưa nói điều đó. */
export function appendMinorSupervisionNote(answer: string, language: "vi" | "en" | string = "vi"): string {
  if (MINOR_REFERS.test(fold(answer))) return answer;
  return `${answer.trimEnd()}\n\n${language === "en" ? MINOR_NOTE_EN : MINOR_NOTE_VI}`;
}
