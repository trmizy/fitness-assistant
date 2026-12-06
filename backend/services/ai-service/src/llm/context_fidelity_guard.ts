import { classifySpeechAct, foldVi, type SpeechAct } from "./speech_act";

/**
 * Guard tất định sau LLM chống các khẳng định về người dùng mà không có gì trong cuộc trò chuyện NÀY hỗ trợ.
 *
 * Quan sát (eval REAL HTTP/API, 2026-11-11):
 *  - B3-47: người dùng chỉ nêu mục tiêu ("Mục tiêu của tôi là giảm từ 85 xuống 78kg") -> câu trả lời mở đầu bằng "**Chúc mừng! Bạn
 *    đã đạt được mục tiêu giảm xuống 78kg.**".
 *  - B4-49: câu hỏi về mông mở đầu bằng "Chúc mừng bạn đã quyết định bắt đầu tập luyện sau khi sinh con!", việc sinh con lấy
 *    từ một câu hỏi không liên quan trước đó đã được lưu thành bộ nhớ.
 * Review độc lập P1-04 (2026-11-12): "Tôi tập để tăng cơ mông." bị tính là bằng chứng sinh con vì regex bằng chứng cũ chứa
 * token đã bỏ dấu `de` ("đẻ") và "để" (nhằm mục đích) cũng thành `de`.
 *
 * Prompt cấm cả hai; guard này thực thi khi model vẫn làm. Nó chỉ XOÁ câu, không bao giờ viết lại lời khuyên.
 *
 * ── Quyết định thiết kế (có chủ đích, không ngẫu nhiên) ──
 * 1. MỘT dạng văn bản, nhạy dấu. Văn bản được chuyển chữ thường, NFC, rồi các khác biệt chỉ nằm ở dấu mà quan trọng được bảo vệ
 *    bằng marker tường minh TRƯỚC khi bỏ dấu: "đẻ" -> `__de_birth__`, "mổ" -> `__mo_surg__`, "đạt" -> `__dat__`, "vợ" ->
 *    `__wife__`. Sau khi bỏ dấu, "de" / "mo" / "dat" / "vo" không dấu không bao giờ bằng các từ đó. Bằng chứng cho một trạng thái
 *    nhạy cảm chỉ là cụm tường minh ("sinh con", "vừa sinh", "sau sinh", "mang thai", "có bầu", "phẫu thuật", "pregnant" ...) hoặc
 *    MỘT từ đơn CÓ DẤU (đẻ, mổ). Đầu vào không dấu chỉ được chấp nhận với cụm nhiều từ không mơ hồ.
 * 2. Bằng chứng phải là một KHẲNG ĐỊNH của người dùng (tin nhắn này hoặc các tin trước trong cùng phiên), xét theo từng MỆNH ĐỀ (câu
 *    được tách ở , ; : và ở "giờ/vậy/nhưng"): mệnh đề mà `classifySpeechAct` xếp là QUESTION, HYPOTHETICAL hoặc COMMAND không
 *    phải bằng chứng. Vì vậy "Tôi vừa sinh con được 6 tuần, giờ tập bụng được chưa?" LÀ bằng chứng (mệnh đề đầu là khẳng định)
 *    còn "Sau sinh bao lâu được tập bụng?" và "Nếu tôi vừa sinh con thì tập được không?" thì không.
 *    Một dấu hiệu cũng KHÔNG phải bằng chứng khi bị phủ định hoặc mới là kế hoạch (hai token trước nó chứa không/chưa/muốn/định/sẽ/sắp/
 *    để/nếu ...) hoặc khi mệnh đề nói về người khác (vợ, bạn gái, phụ nữ, người ta ...).
 * 3. Nói về một chủ đề người dùng đã nêu là chính đáng. Nếu người dùng nhắc chủ đề dưới BẤT KỲ dạng nào (câu hỏi, giả định,
 *    phủ định, ngôi thứ ba) nhưng không khẳng định, chỉ gán quy kết CHẶT bị xoá: lời chúc mừng, "bạn đã/đang/vừa ...
 *    <trạng thái>", "vì bạn <trạng thái>", "<trạng thái> của bạn", "bạn <trạng thái>" trực tiếp. Lời khuyên chung ("Phụ nữ sau sinh nên...", "Bạn nên
 *    chờ 6 tuần sau sinh") được giữ. Nếu người dùng chưa từng nhắc chủ đề, mọi câu nói với "bạn" mà nêu trạng thái đó đều bị xoá
 *    (dạng B4-49).
 * 4. Ghi chú an toàn có điều kiện ("Nếu bạn đang mang thai, hãy hỏi bác sĩ"), câu hỏi đặt cho người dùng ("Bạn có đang mang thai
 *    không?") và mục gạch đầu dòng dưới một tiêu đề có điều kiện không bao giờ bị xoá. ("hoặc" KHÔNG phải dấu hiệu điều kiện.)
 * 5. Thành tích: mục tiêu/ý định không phải kết quả. Bằng chứng là câu hoàn thành ("đã/vừa/mới giảm|tăng|đạt", "giảm
 *    được", "đạt được", "hoàn thành", "PR", "I lost ...") không bị phủ định/kế hoạch. "đặt mục tiêu" không phải "đạt
 *    mục tiêu" - tách bằng marker `__dat__`. Khẳng định thành tích chỉ bị xử lý khi nằm trong một lời chúc mừng.
 * 6. Xoá ở mức câu. Một "**Chúc mừng!**" trần cộng câu ngay sau nó là một đơn vị (model hay tách lời chúc mừng khỏi khẳng định của nó).
 *    Tiền tố gạch đầu dòng được giữ, emoji ở cuối đi cùng câu, `**` mồ côi được dọn. Dòng không bị đụng tới được trả lại y nguyên từng byte.
 * 7. Không bao giờ trả câu trả lời rỗng / vô nghĩa: nếu câu trả lời sau khi dọn còn < 3 từ hoặc < 15% chữ+số của bản gốc,
 *    trả lại BẢN GỐC với `removed: []`, một mục `warnings` và các đoạn định xoá trong `suppressed`; caller tự quyết định. (Tỉ lệ 40%
 *    đề xuất trong brief review không thể đúng cho trường hợp hợp lệ "Chúc mừng ... sau sinh! Hãy tập Hip Thrust." khi lời khuyên chỉ chiếm 34% văn bản.)
 * 8. `verifiedProfileFacts` tuỳ chọn (trạng thái đã xác minh trong profile) được tính là bằng chứng. Bộ nhớ KHÔNG BAO GIỜ là bằng chứng - caller
 *    không được truyền bộ nhớ vào.
 */

// ───────────────────────────── text normalisation ─────────────────────────────

function fold2(text: string): string {
  const marked = text
    .normalize("NFC")
    .toLowerCase()
    .replace(/(?<!\p{L})đẻ(?!\p{L})/gu, " __de_birth__ ")
    .replace(/(?<!\p{L})mổ(?!\p{L})/gu, " __mo_surg__ ")
    .replace(/(?<!\p{L})đạt(?!\p{L})/gu, " __dat__ ")
    .replace(/(?<!\p{L})vợ(?!\p{L})/gu, " __wife__ ")
    // "đầu gối" (bộ phận cơ thể) bỏ dấu thành cùng "dau goi" với "đau gối" (ĐAU gối)
    .replace(/(?<!\p{L})đầu\s+gối(?!\p{L})/gu, " __knee__ ");
  return foldVi(marked);
}

// ───────────────────────────── life events ─────────────────────────────

type RuleId = "postpartum" | "pregnancy" | "surgery" | "injury";

const NOT_A_BIRTH = String.raw`(?! (?:nhat|vien|hoat|ly|hoc|thai|trac|ton|nhan)\b)`; // sinh nhật / sinh viên / sinh hoạt …

// Chỉ cụm nhiều từ hoặc marker bảo vệ dấu. Cùng một mẫu dùng để nhận ra TRẠNG THÁI trong văn bản của người dùng
// (bằng chứng / chủ đề) và trong câu trả lời (khẳng định).
const STATE_CUES: Record<RuleId, RegExp> = {
  postpartum: new RegExp(
    String.raw`\b(?:sinh (?:con|em be|be|mo|non)\b|(?:sau|vua|moi)(?: khi)? sinh${NOT_A_BIRTH}\b|hau san\b|cho con bu\b|__de_birth__|postpartum|post-partum|gave birth|giving birth|childbirth|just had a (?:baby|child)|had a baby|c-section|cesarean)`,
  ),
  pregnancy: new RegExp(
    String.raw`\b(?:mang thai|mang bau|co bau|co thai(?! do)|dang bau|thai ky|thai nghen|pregnan\w*|expecting (?:a|my|our)(?: \w+)? (?:baby|child)|weeks? pregnant)\b`,
  ),
  surgery: new RegExp(String.raw`\b(?:phau thuat|__mo_surg__|surgery|surgical|operated on|post-?op|had an operation)\b`),
  // Ổn định hoá V1 2026-11-12 (B3-41 "Bạn đã báo cáo đau gói", B2-21/B3-19 "Với tình trạng đau gối"): đau/chấn thương theo bộ phận cụ thể.
  // "chấn thương" trần KHÔNG phải dấu hiệu - "để tránh chấn thương" là lời khuyên bình thường. "gói" là lỗi chính tả của model.
  injury: new RegExp(String.raw`\b(?:dau|chan thuong|bong gan|thoai hoa|thoat vi|viem)\s+(?:goi|lung(?: duoi)?|vai|co tay|co chan|khop|hong|got(?: chan)?|mat ca(?: chan)?|cot song|dia dem|khuyu(?: tay)?)\b|\b(?:knee|back|shoulder|wrist|ankle|hip) (?:pain|injury)\b`),
};

const VERIFIED_KEY: Record<RuleId, keyof VerifiedProfileFacts> = { postpartum: "postpartum", pregnancy: "pregnant", surgery: "recentSurgery", injury: "injury" };

// Đại từ ngôi thứ hai / marker thể, dùng để phân biệt "bạn ĐANG ở trạng thái này" với lời khuyên chung. Văn bản đã bỏ dấu.
const PRON = String.raw`(?:ban|anh|chi|em|you)`;
const ASPECT = String.raw`(?:da|dang|vua|moi|hien|van|con|are|were|just|have|had)`;
const MODAL = String.raw`(?:nen|can|co the|phai|hay|dung|muon|dinh|se|should|could|can|may|might|must)`;

function strictAttributions(state: RegExp): RegExp[] {
  const s = state.source;
  return [
    new RegExp(String.raw`\b${PRON}\s+(?:\w+\s+){0,2}?${ASPECT}\s+(?:\w+\s+){0,2}?(?:${s})`), // bạn đã / đang / vừa … <state>
    new RegExp(String.raw`\b(?:vi|do|boi vi|because|since)\s+${PRON}\b.{0,40}?(?:${s})`), // vì bạn … <state>
    new RegExp(String.raw`(?:${s})\s+cua\s+(?:ban|you)\b|\byour\s+(?:\w+\s+)?(?:${s})`), // <state> của bạn / your …
    new RegExp(String.raw`\b(?:ban|you)\s+(?!${MODAL}\b)(?:${s})`), // bạn <state> (directly adjacent)
  ];
}
const INJ = STATE_CUES.injury.source;
const STRICT: Record<RuleId, RegExp[]> = {
  postpartum: strictAttributions(STATE_CUES.postpartum),
  pregnancy: strictAttributions(STATE_CUES.pregnancy),
  surgery: strictAttributions(STATE_CUES.surgery),
  injury: [
    ...strictAttributions(STATE_CUES.injury), // "bạn đã báo cáo đau gối", "đau gối của bạn", "vì bạn đau lưng"
    new RegExp(String.raw`\b${PRON}\s+(?:(?:da|dang|van|hay|hien)\s+)?bi\s+(?:${INJ})`), // "bạn bị đau gối"
    new RegExp(String.raw`\b(?:voi|do|vi|theo|xet)\s+tinh trang\s+(?:${INJ})`), // "với tình trạng đau gối"
    new RegExp(String.raw`\btinh trang\s+(?:${INJ})\s+(?:cua ban|hien tai)`),
  ],
};
// Quy tắc rộng "chưa từng nhắc + nói với bạn" KHÔNG dùng cho chấn thương: "Bạn hãy tránh bài gây đau gối" là lời khuyên.
const BROAD_RULES = new Set<RuleId>(["postpartum", "pregnancy", "surgery"]);
const BROAD_ATTRIBUTION = /\b(?:ban|you|your)\b/;

// Một lần nhắc CÓ ĐIỀU KIỆN không phải quy kết: "Nếu bạn đang mang thai, hãy hỏi bác sĩ" là ghi chú an toàn và phải được giữ
// (chạy Lớp 1 offline trên 200 câu trả lời đã lưu, 2026-11-12: nếu không B2-29 / B3-26 sẽ mất lời lưu ý an toàn).
const CONDITIONAL = /\b(?:neu|gia su|gia du|truong hop|tru khi|if|unless|in case|even if|whether)\b/;

// ───────────────────────────── achievements ─────────────────────────────

const CONGRATS = /\b(?:chuc mung|congratulations?|congrats)\b/;

// Được khẳng định về người dùng trong CÂU TRẢ LỜI
const ACHIEVEMENT_CLAIM = new RegExp(
  String.raw`\b(?:(?:da|vua|moi) (?:__dat__|giam|tang|xuong|len|hoan thanh|vuot)|(?:__dat__|giam|tang) duoc|__dat__ (?:duoc )?muc tieu|hoan thanh muc tieu|vuot muc tieu|(?:reached|achieved|hit|smashed|crushed) (?:your|the) (?:goal|target)|you(?:'ve| have)? (?:lost|gained|dropped|reached|achieved))\b`,
);
// ...và những gì NGƯỜI DÙNG phải đã khẳng định thì khẳng định đó mới có căn cứ
const ACHIEVEMENT_CUE = new RegExp(
  String.raw`\b(?:(?:da|vua|moi) (?:giam|tang|ha|__dat__)|(?:da|vua|moi) (?:xuong|len) \d|(?:giam|tang) duoc|__dat__ (?:duoc|muc tieu)|hoan thanh|pr|ky luc|vuot muc tieu|i(?:'ve| have)? (?:lost|gained|dropped|reached|hit|achieved))\b`,
);

// ───────────────────────────── user evidence ─────────────────────────────

// Các token mà, trong hai từ đứng TRƯỚC một dấu hiệu, biến nó thành không-phải-khẳng-định (phủ định, mong muốn, kế hoạch, mục đích, điều kiện).
const BLOCK_TOKENS = new Set(["khong", "chua", "chang", "never", "not", "no", "dont", "don't", "didnt", "didn't", "havent", "haven't", "muon", "dinh", "sap", "se", "mong", "hope", "want", "wanna", "planning", "plan", "trying", "de", "neu", "if", "gia", "suppose"]);
const BLOCK_BIGRAM = /(?:chuan bi|ke hoach|hy vong|going to|plan to|trying to|want to)$/;
// Người khác (hoặc người nói chung), không phải người dùng.
const THIRD_PARTY = /\b(?:__wife__|vo (?:toi|minh|em)|ban gai|nguoi yeu|chi gai|em gai|anh trai|me toi|ban toi|ban minh|co ay|chi ay|ba ay|phu nu|nguoi ta|nhung nguoi|moi nguoi|nguoi khac|khach hang|hoc vien|dong nghiep|cac me|me bau|ai do|wife|girlfriend|my friend|my sister|my mother|my mom|she|her|women|woman|people|someone|clients?)\b/;

const CLAUSE_SPLIT = /[,;:]|(?<!\d)\s(?:giờ|gio|bây giờ|bay gio|vậy|vay|nhưng|nhung)\s/iu;

interface UserClause {
  f: string;
  act: SpeechAct;
}

function userClauses(messages: string[]): UserClause[] {
  const out: UserClause[] = [];
  for (const message of messages) {
    for (const sentence of String(message ?? "").split(/(?<=[.!?…])\s+|\n+/u)) {
      for (const part of sentence.split(CLAUSE_SPLIT)) {
        const text = part.trim();
        if (!text) continue;
        out.push({ f: fold2(text), act: classifySpeechAct(text) });
      }
    }
  }
  return out;
}

function cueIsBlocked(f: string, index: number): boolean {
  const before = f.slice(0, index).trim().split(" ").filter(Boolean).slice(-2).map((t) => t.replace(/[^a-z0-9_']/g, ""));
  return before.some((t) => BLOCK_TOKENS.has(t)) || BLOCK_BIGRAM.test(before.join(" "));
}

/** True khi `clause` KHẲNG ĐỊNH một trạng thái khớp `cue` (câu khẳng định, không phủ định/kế hoạch, không nói về người khác). */
function assertsCue(clause: UserClause, cue: RegExp): boolean {
  if (clause.act !== "STATEMENT" || THIRD_PARTY.test(clause.f)) return false;
  const global = new RegExp(cue.source, "g");
  for (const m of clause.f.matchAll(global)) if (!cueIsBlocked(clause.f, m.index ?? 0)) return true;
  return false;
}

// ───────────────────────────── answer segmentation ─────────────────────────────

const EMOJI_ONLY = /^[\p{Extended_Pictographic}️‍\s*_]+$/u;
const LINE_PREFIX = /^(\s*(?:[-*•+]|\d{1,2}[.)])\s+)/;

function splitSegments(text: string): string[] {
  const raw = text.split(/(?<=[.!?…][*_"'”’)\]]*(?:\s*[\p{Extended_Pictographic}️]+)*)\s+/u).filter((s) => s.length);
  const merged: string[] = [];
  for (const seg of raw) {
    if (merged.length && EMOJI_ONLY.test(seg)) merged[merged.length - 1] += ` ${seg}`;
    else merged.push(seg);
  }
  return merged;
}

const isQuestionToUser = (s: string) => /\?[\s*_"')\]\p{Extended_Pictographic}️]*$/u.test(s.trim());
const isBareCongrats = (f: string) => CONGRATS.test(f) && f.replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter(Boolean).length <= 4;
const substantive = (s: string) => s.replace(/[^\p{L}\p{N}]/gu, "").length;

// ───────────────────────────── public API ─────────────────────────────

export interface VerifiedProfileFacts {
  postpartum?: boolean;
  pregnant?: boolean;
  recentSurgery?: boolean;
  /** Chấn thương lưu trong profile, hoặc chấn thương người dùng KHẲNG ĐỊNH trong phiên này (TurnFacts) - không bao giờ là giả định, không bao giờ từ bộ nhớ. */
  injury?: boolean;
}

export interface FidelityContext {
  question: string;
  /** Các tin nhắn trước của người dùng trong PHIÊN NÀY (không bao giờ bộ nhớ, không bao giờ phiên khác). */
  sessionUserMessages?: string[];
  /** Dữ kiện đã xác minh trong profile của người dùng (không phải bộ nhớ). `true` được tính là bằng chứng cho trạng thái tương ứng. */
  verifiedProfileFacts?: VerifiedProfileFacts;
  /** Câu trả lời trước đó của chính trợ lý trong PHIÊN NÀY (nguồn gốc: là gợi ý, không bao giờ là dữ kiện về người dùng). */
  assistantTurns?: string[];
  /** Số liệu đã có hồ sơ của người dùng (cân nặng profile, giá trị InBody ...) - khẳng định dùng một trong các số này là có căn cứ. */
  verifiedNumbers?: number[];
}

// "bạn đã giảm tạ xuống 55kg" - một hành động ĐÃ HOÀN THÀNH kèm con số (B4-46, V1 RC 2026-11-12). Văn bản đã bỏ dấu.
const PAST_ACTION_WITH_FIGURE = /\b(?:ban|you)\s+(?:da|vua|moi)\s+(?:giam|ha|tang|nang|xuong|len|dat|cat|bo|chuyen|doi)\b[^.!?\n]{0,40}?(\d+(?:[.,]\d+)?)\s*(?:kg|ky|kcal|calo|buoi|rep|reps|hiep|set|phut|%)/;
const figuresIn = (texts: string[]) => new Set(texts.flatMap((t) => [...String(t ?? "").matchAll(/\d+(?:[.,]\d+)?/g)].map((m) => Number(m[0].replace(",", ".")))));

export interface FidelityResult {
  answer: string;
  /** Các câu thực sự đã bị xoá khỏi `answer`. */
  removed: string[];
  /** Vì sao không xoá gì dù có thứ bị gắn cờ (câu trả lời sẽ thành rỗng / vô nghĩa). */
  warnings?: string[];
  /** Các đơn vị bị gắn cờ nhưng KHÔNG bị xoá vì một cảnh báo - caller có thể xử lý. */
  suppressed?: string[];
}

export function removeUnsupportedUserClaims(answer: string, ctx: FidelityContext): FidelityResult {
  const clauses = userClauses([ctx.question, ...(ctx.sessionUserMessages ?? [])]);
  const verified = ctx.verifiedProfileFacts ?? {};

  const evidence = {} as Record<RuleId, boolean>;
  const topicMentioned = {} as Record<RuleId, boolean>;
  for (const id of Object.keys(STATE_CUES) as RuleId[]) {
    evidence[id] = verified[VERIFIED_KEY[id]] === true || clauses.some((c) => assertsCue(c, STATE_CUES[id]))
      // một cơn đau người dùng nêu được ghi nhận kể cả trong câu hỏi ("Tôi đau gối thì tập gì?") - nhưng không phải trong giả định
      || (id === "injury" && clauses.some((c) => c.act !== "HYPOTHETICAL" && assertsCue({ ...c, act: "STATEMENT" }, STATE_CUES.injury)));
    topicMentioned[id] = clauses.some((c) => STATE_CUES[id].test(c.f));
  }
  const achievementSupported = clauses.some((c) => assertsCue(c, ACHIEVEMENT_CUE));
  // Nguồn gốc: con số trợ lý đã GỢI Ý trước đó, người dùng chưa từng nêu và không có trong hồ sơ.
  const userFigures = figuresIn([ctx.question, ...(ctx.sessionUserMessages ?? [])]);
  const suggestedFigures = figuresIn(ctx.assistantTurns ?? []);
  const verifiedFigures = new Set(ctx.verifiedNumbers ?? []);
  const isSuggestionAsserted = (f: string): boolean => {
    const m = PAST_ACTION_WITH_FIGURE.exec(f.replace(/\*/g, ""));
    if (!m) return false;
    const n = Number(m[1].replace(",", "."));
    return suggestedFigures.has(n) && !userFigures.has(n) && !verifiedFigures.has(n);
  };

  /** Đơn vị này (một câu, hoặc lời chúc mừng trần + câu liền sau) có phải khẳng định không có căn cứ về người dùng? */
  const isUnsupported = (unit: string, inheritedConditional: boolean): boolean => {
    const f = fold2(unit);
    if (!f || inheritedConditional || CONDITIONAL.test(f) || isQuestionToUser(unit)) return false;
    const congrats = CONGRATS.test(f);
    if (congrats && ACHIEVEMENT_CLAIM.test(f) && !achievementSupported) return true;
    if (isSuggestionAsserted(f)) return true;
    for (const id of Object.keys(STATE_CUES) as RuleId[]) {
      if (!STATE_CUES[id].test(f) || evidence[id]) continue;
      const strict = congrats || STRICT[id].some((re) => re.test(f));
      const broad = BROAD_RULES.has(id) && !topicMentioned[id] && BROAD_ATTRIBUTION.test(f);
      if (strict || broad) return true;
    }
    return false;
  };

  const removed: string[] = [];
  let listConditional = false; // bullets under "Nếu bạn thuộc nhóm sau:" inherit the condition

  const lines = answer.split("\n").map((line) => {
    if (!line.trim()) return line;
    const prefix = LINE_PREFIX.exec(line)?.[1] ?? "";
    if (!prefix) listConditional = false;
    const inherited = listConditional;
    const header = /:[\s*_]*$/.test(line.trim()) && CONDITIONAL.test(fold2(line));
    if (header) listConditional = true;

    const segments = splitSegments(line.slice(prefix.length));
    const kept: string[] = [];
    let changed = false;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (isBareCongrats(fold2(seg)) && i + 1 < segments.length) {
        const unit = `${seg} ${segments[i + 1]}`;
        if (isUnsupported(unit, inherited)) {
          removed.push(unit.trim());
          changed = true;
          i++;
          continue;
        }
      }
      if (isUnsupported(seg, inherited)) {
        removed.push(seg.trim());
        changed = true;
        continue;
      }
      kept.push(seg);
    }
    if (!changed) return line;
    if (!kept.length) return null;
    let rebuilt = kept.join(" ");
    if ((rebuilt.match(/\*\*/g) ?? []).length % 2 === 1) rebuilt = rebuilt.replace(/\*\*/g, "");
    return `${prefix}${rebuilt}`;
  });

  if (!removed.length) return { answer, removed, warnings: [] };

  const cleaned = lines
    .filter((l): l is string => l !== null)
    .join("\n")
    .replace(/^\s*(?:[🎉💪✨👏]\s*)+$/gmu, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  const words = cleaned.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
  if (words < 3 || substantive(cleaned) < 0.15 * substantive(answer)) {
    return {
      answer,
      removed: [],
      warnings: [`fidelity guard flagged ${removed.length} unsupported claim(s) but removing them would leave no substantive answer; original kept`],
      suppressed: removed,
    };
  }
  return { answer: cleaned, removed, warnings: [] };
}
