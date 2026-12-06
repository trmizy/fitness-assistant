/**
 * Phase 4.6 - RAG retrieval V2, Phase 4.7R - V2.1 (docs/ai-product/phase4-7r-rag-generalization-remediation.md).
 * CHỈ CHẠY khi RAG_RETRIEVAL_V2=on (mặc định tắt, đường chạy thật vẫn là V1 trong retriever.ts).
 *
 * Lý do (đo trên Qdrant thật, số liệu baseline ở tài liệu 4.6): bốn collection dùng chung một model embedding và
 * một metric nhưng KHÔNG chung thang điểm - các dòng FAQ tiếng Việt ngắn, theo template, luôn có cosine cao hơn
 * các đoạn khoa học tiếng Anh (median cosine của tài liệu liên quan: 0.797 so với 0.715). Vì vậy top-k toàn cục theo
 * điểm thô trả về dòng synthetic ở hạng 1 trong ~87% truy vấn, trả tài liệu cho câu hỏi ngoài phạm vi (MIN_SCORE 0.35
 * không bao giờ chặn được; điểm thấp nhất quan sát được là 0.55) và có ~37% vị trí là bản gần trùng.
 *
 * Thuật toán (tất định, chạy CPU, không có model rerank, không gọi thêm LLM):
 *   1. chuẩn hoá câu hỏi thành CONCEPT (fitness-concepts.ts) - người dùng MUỐN HỎI gì, không phải nó liên quan tới gì
 *   2. truy hồi THEO TỪNG collection; bằng chứng tiếng Anh được hỏi bằng tiếng Anh (cụm tiếng Anh của concept được
 *      embed RIÊNG - bản V2 đầu nối nó vào câu tiếng Việt nên tiếng Việt lấn át vector)
 *   3. các cổng liên quan: sàn cosine theo loại nguồn; TOPIC GUARD (bằng chứng curated / tài liệu tham khảo phải NÓI VỀ
 *      một concept đã nhận ra - câu hỏi không map được concept nào thì không thể được trả lời bằng bằng chứng nghiên cứu);
 *      luật OUT-OF-DOMAIN dựa trên từ khoá cho phần còn lại; concept liên quan an toàn chỉ nhận bằng chứng curated tin cậy.
 *      Khớp từ theo ranh giới từ, không theo chuỗi con.
 *   4. xếp hạng TRONG từng loại nguồn (điểm blended = cosine trộn với độ phủ concept/từ khoá) - điểm thô không bao giờ
 *      được so sánh giữa các loại khác nhau
 *   5. khử trùng (khớp đúng + Jaccard theo token), giữ lại loại nguồn có độ uy tín cao hơn
 *   6. đóng gói theo chính sách từng loại nguồn thành ngữ cảnh nhỏ (<= MAX_TOTAL), gắn nhãn nguồn gốc
 *   7. phát hiện xung đột V0 (theo phạm vi): hai nguồn curated có khoảng số rời nhau cho CÙNG một phạm vi thì giữ cả hai và gắn cờ
 *
 * Hàm thuần, trừ phần io được truyền vào (embed / search / toDoc).
 */
import { buildKnowledgeSource, stripEvidenceHeader, type RetrievedKnowledgeSource, type SourceClass } from "./knowledge-source";
import { resolveSafetySignals } from "./safety-signals";
import { detectConcepts, conceptSupport, hasTerm, normalizeText, fold, type Concept, type CatalogCue } from "./fitness-concepts";
import type { RetrievalDocument, RetrievalResult } from "./types";

export { fold };

export type KnowledgeDomain =
  | "PROGRAMMING" | "HYPERTROPHY" | "STRENGTH" | "TECHNIQUE" | "NUTRITION" | "BODY_COMPOSITION"
  | "RECOVERY" | "SUPPLEMENTS" | "SAFETY" | "TERMINOLOGY" | "EXERCISE_CATALOG";

// ── 1. domains ────────────────────────────────────────────────────────────

// Luật domain kiểu cũ: regex trên câu hỏi đã bỏ dấu; một câu có thể khớp nhiều domain.
const DOMAIN_RULES: Array<[KnowledgeDomain, RegExp]> = [
  ["SUPPLEMENTS", /(creatine|caffeine|cafein|whey|bcaa|omega|pre-?workout|bo sung|thuc pham chuc nang|supplement|polyphenol)/],
  ["BODY_COMPOSITION", /(inbody|\bbia\b|body fat|ti le mo|ty le mo|do mo|dexa|\bdxa\b|phase angle|\bbmi\b|ffmi|visceral|thanh phan co the|body composition|can giam nhung)/],
  ["SAFETY", /(\bdau\b|chan thuong|bac si|\bkham\b|mang thai|huyet ap|chong mat|injur|pain|an toan khi|thieu nang luong|red-?s)/],
  ["RECOVERY", /(\bngu\b|giac ngu|sleep|phuc hoi|recover|overtrain|doms|stress|nghi (giua|ngay)|cardio co lam mat co|vận động|van dong|who\b.*phut)/],
  ["NUTRITION", /(protein|\bdam\b|calo|calor|kcal|carb|tinh bot|chat beo|\bfat\b|deficit|surplus|bmr|tdee|keto|bua an|an (bao|gi|moi)|\ban\b.*(ngay|bua)|nuoc|hydrat|casein|thermogenesis|dinh duong)/],
  ["STRENGTH", /(suc manh|strength|1rm|powerlifting|mat can bang|bat doi xung|asymmetr|plyometric|mot chan|hai chan|unilateral)/],
  ["HYPERTROPHY", /(tang co|hypertroph|rep range|tempo|bfr|blood flow|lean bulk|phi dai|co bap phat trien)/],
  ["PROGRAMMING", /(volume|\bset\b|tan suat|may lan|deload|giam tai|periodi|progressive|overload|split|full body|nghi giua|failure|chu ky|tang ta|mev|mrv)/],
  ["TECHNIQUE", /(cach (tap|squat|deadlift|bench)|ky thuat|loi thuong gap|setup|hit tho|thay bai|thay the|tap vai|khong noi thi tap|plank)/],
  ["TERMINOLOGY", /(la gi\b|nghia la|\brir\b|\brpe\b|amrap|superset|dropset|drop set|\bpp\b|compound|isolation)/],
  ["EXERCISE_CATALOG", /(nhom co nao|tac dong (nhom )?co|dung co nao|dung dung cu|dung cu gi|bai tap cho|bai tap (tay|chan|nguc|lung|vai|bung|mong)|khong can may|squat|lunge|push[- ]?up|pull[- ]?up|keo xa)/],
];

/** domain theo từ khoá cũ HỢP với domain của các concept đã nhận ra */
export function inferDomains(question: string): KnowledgeDomain[] {
  const q = fold(question);
  const out: KnowledgeDomain[] = [];
  for (const [d, re] of DOMAIN_RULES) if (re.test(q) && !out.includes(d)) out.push(d);
  for (const d of detectConcepts(question).domains) if (!out.includes(d)) out.push(d);
  return out;
}

const SCIENCE_DOMAINS = new Set<KnowledgeDomain>(["PROGRAMMING", "HYPERTROPHY", "STRENGTH", "NUTRITION", "BODY_COMPOSITION", "RECOVERY", "SUPPLEMENTS", "SAFETY"]);

// ── 2. English phrase for the English evidence ────────────────────────────

/** cụm tiếng Anh của concept dùng để truy hồi bằng chứng tiếng Anh ("" khi câu hỏi không map concept nào) */
export function englishExpansion(question: string): string {
  return detectConcepts(question).englishQuery;
}

// ── 3. lexical terms ──────────────────────────────────────────────────────

// Từ dừng (tiếng Việt không dấu + tiếng Anh) bị bỏ khi trích từ khoá; SHORT_KEEP là các từ ngắn (< 4 ký tự) vẫn có nghĩa chuyên môn nên giữ lại.
const STOP = new Set(
  ("la co khong nen the nao bao nhieu moi thi va cua cho khi de mot nhung nhat hay duoc can gi tot hon cung roi se dang da " +
   "toi minh ban em anh chi vay sao ma thi neu thanh tren duoi sau truoc trong ngoai nhu qua rat lam tu den voi hoac nay do " +
   "kia ay nhe a oi ha vay chu cac nhieu it cai con nguoi ngay tuan thang lan phai muon biet hoi dung sai nghia thiet lau bao nhieu cach khac nhau dong nhom tac " +
   "buoi sang trua chieu toi khuya hom mai gio phut " +
   "what is the of and for are how does do to in on a an with can you i my me").split(" "),
);
const SHORT_KEEP = new Set(["rir", "rpe", "bia", "bmi", "1rm", "pp", "bcaa", "doms", "who", "tdee", "bmr", "bfr", "mev", "mrv", "cut", "fat", "set", "ffmi"]);

// Trích từ khoá nội dung: bỏ dấu, tách theo ký tự không phải chữ/số, bỏ từ dừng, số thuần và từ quá ngắn.
export function contentTerms(text: string): string[] {
  return [...new Set(fold(text).split(/[^a-z0-9]+/).filter((w) => (w.length >= 4 || SHORT_KEEP.has(w)) && !STOP.has(w) && !/^\d+$/.test(w)))];
}

/** dấu mang nghĩa trong tiếng Việt ("ngân hàng" ≠ "ngắn"): khi CÂU HỎI có dấu thì từ khoá của nó được khớp giữ nguyên dấu */
const VI_ACCENT = /[àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđ]/i;
const NON_WORD = /[^\p{L}\p{N}]+/gu;
const rawNorm = (t: string): string => ` ${t.toLowerCase().normalize("NFC").replace(NON_WORD, " ").trim()} `;
function rawContentTerms(q: string): string[] {
  const keep = new Set(contentTerms(q));
  return [...new Set(q.toLowerCase().normalize("NFC").split(NON_WORD).filter((w) => w && keep.has(fold(w))))];
}

/** độ phủ từ khoá theo ranh giới từ (bản V2 đầu dùng `includes` theo chuỗi con: "ngan" khớp nhầm "ngắn", "hang" khớp nhầm "hàng") */
function overlapStats(terms: string[], normText: string): { ratio: number; hits: number } {
  if (terms.length === 0) return { ratio: 0, hits: 0 };
  let hit = 0;
  for (const t of terms) if (hasTerm(normText, t)) hit++;
  return { ratio: hit / terms.length, hits: hit };
}

// Như overlapStats nhưng giữ nguyên dấu; từ >= 5 ký tự cho phép khớp tiền tố (để bắt biến thể số nhiều/biến cách).
function exactOverlap(terms: string[], normText: string): { ratio: number; hits: number } {
  if (terms.length === 0) return { ratio: 0, hits: 0 };
  let hit = 0;
  for (const t of terms) if (normText.includes(` ${t} `) || (t.length >= 5 && normText.includes(` ${t}`))) hit++;
  return { ratio: hit / terms.length, hits: hit };
}

// ── 4–6. candidates, ranking, packing ─────────────────────────────────────

export interface Candidate {
  doc: RetrievalDocument;
  source: RetrievedKnowledgeSource;
  cosine: number;
  lexical: number;
  blended: number;
  text: string; // folded title + content (relevance)
  /** folded passage body without headers/titles/Q-A framing (duplicate detection) */
  body?: string;
  /** ids of the detected concepts this passage is about */
  concepts?: string[];
}

/** sàn cosine theo từng loại nguồn, đo trên collection thật (tài liệu §Ranking). Bằng chứng là tiếng Anh và dài hơn nên sàn thấp hơn. */
export const V2_CONFIG = {
  floors: { CURATED_EVIDENCE: 0.55, CURATED_REFERENCE: 0.6, SYNTHETIC_KNOWLEDGE: 0.62, CATALOG: 0.58, OTHER: 0.9 } as Record<SourceClass, number>,
  /** tỉ lệ trùng từ khoá tối thiểu theo loại nguồn (sau luật dùng chung >= min(2, số từ)) */
  minLexical: { CURATED_EVIDENCE: 0.15, CURATED_REFERENCE: 0.3, SYNTHETIC_KNOWLEDGE: 0.15, CATALOG: 0.15, OTHER: 1 } as Record<SourceClass, number>,
  // perCollectionLimit: số kết quả lấy từ mỗi lần search; quotas: số dòng tối đa mỗi loại nguồn; maxTotal: tổng số dòng đưa vào prompt
  perCollectionLimit: 8,
  quotas: { CURATED_EVIDENCE: 3, CURATED_REFERENCE: 1, SYNTHETIC_KNOWLEDGE: 2, CATALOG: 2 } as Record<string, number>,
  maxTotal: 4,
  maxSnippetChars: 520,
  // dedupJaccard: ngưỡng coi hai đoạn là trùng; lexicalWeight: trọng số của độ phủ từ khoá trong điểm blended
  // (blended = 0.65 x cosine + 0.35 x lexical - tổng có trọng số, không phải RRF)
  dedupJaccard: 0.82,
  lexicalWeight: 0.35,
  /** V2.1: câu hỏi không map concept nào vẫn có thể được trả lời bằng text synthetic/catalog, nhưng chỉ khi trùng từ nguyên vẹn >= số từ khoá này ... */
  oodMinTermHits: 2,
  /** ... và phủ ít nhất tỉ lệ này trên số từ khoá nội dung của câu hỏi */
  oodMinTermShare: 0.6,
};

// Jaccard trên tập TỪ (chỉ từ dài hơn 3 ký tự) của hai đoạn đã chuẩn hoá. Khác với 3-gram Jaccard ở retrieval_ranking.ts.
function jaccard(a: string, b: string): number {
  const A = new Set(a.split(" ").filter((w) => w.length > 3)), B = new Set(b.split(" ").filter((w) => w.length > 3));
  if (!A.size || !B.size) return 0;
  let i = 0; for (const w of A) if (B.has(w)) i++;
  return i / (A.size + B.size - i);
}

/** chỉ lấy phần nội dung trả lời/đoạn văn: bỏ header bằng chứng, phần khung "Title:/Q:" và nửa câu hỏi của dòng FAQ */
export function passageBody(raw: string): string {
  let s = stripEvidenceHeader(raw);
  const a = s.lastIndexOf(" A: ");
  const c = s.indexOf("Content: ");
  if (c >= 0) s = s.slice(c + 9);
  else if (a >= 0) s = s.slice(a + 4);
  return fold(s).replace(/\s+/g, " ").trim();
}
const bodyOf = (c: Candidate): string => c.body ?? passageBody(c.doc.pageContent);

// Độ uy tín của từng loại nguồn: dùng khi hai đoạn trùng nhau thì giữ loại cao hơn (curated evidence > reference > catalog > synthetic).
const AUTHORITY: Record<SourceClass, number> = { CURATED_EVIDENCE: 4, CURATED_REFERENCE: 3, CATALOG: 2, SYNTHETIC_KNOWLEDGE: 1, OTHER: 0 };

/** Bỏ bản trùng hoàn toàn / gần trùng; khi trùng thì giữ loại nguồn có uy tín cao hơn, rồi tới điểm blended cao hơn. */
export function dedupeCandidates(cands: Candidate[], threshold = V2_CONFIG.dedupJaccard): Candidate[] {
  const ordered = [...cands].sort((a, b) => AUTHORITY[b.source.sourceClass] - AUTHORITY[a.source.sourceClass] || b.blended - a.blended);
  const kept: Candidate[] = [];
  for (const c of ordered) {
    const body = bodyOf(c);
    if (!kept.some((k) => jaccard(body, bodyOf(k)) >= threshold)) kept.push(c);
  }
  return kept;
}

// ── 7. conflict V0 (scope-aware, Phase 4.7R) ──────────────────────────────

const RANGE_G_PER_KG = /(\d+(?:\.\d+)?)\s*(?:-|–|to)\s*(\d+(?:\.\d+)?)\s*g\s*\/\s*kg/gi;

export type TimeScope = "PER_DAY" | "PER_MEAL" | "UNKNOWN";
export type Denominator = "BODY_WEIGHT" | "FAT_FREE_MASS" | "UNKNOWN";
export type DietContext = "ENERGY_RESTRICTION" | "ENERGY_SURPLUS" | "GENERAL";
export interface RangeScope { time: TimeScope; denominator: Denominator; context: DietContext }

export interface ConflictNote {
  unit: "g/kg";
  sources: Array<{ sourceId: string | null; title: string | null; range: [number, number]; scope?: RangeScope }>;
}

/**
 * Xác định con số g/kg áp dụng cho phạm vi nào (theo bữa/theo ngày, trên cân nặng/khối nạc, bối cảnh ăn thiếu/dư calo)
 * từ các từ xung quanh. Con số không đọc được phạm vi thì là UNKNOWN - không bao giờ ngầm coi là so sánh được
 * (0.25-0.4 g/kg mỗi bữa và 1.4-2.0 g/kg mỗi ngày không phải lời khuyên mâu thuẫn nhau).
 */
export function rangeScope(text: string, start: number, end: number): RangeScope {
  const near = fold(text.slice(Math.max(0, start - 90), Math.min(text.length, end + 70)));
  const after = fold(text.slice(end, Math.min(text.length, end + 40)));
  let time: TimeScope = "UNKNOWN";
  if (/(per|each|every|a|\/)\s*(meal|serving|dose|feeding|bua|sitting)\b|\/\s*(meal|bua)|moi bua|tung bua|per-meal|mot bua|single meal/.test(near)) time = "PER_MEAL";
  if (/(per|a|each|\/)\s*(day|d)\b|\/\s*(day|d|ngay)\b|daily|moi ngay|mot ngay|hang ngay|per-day|\bgram\/day|total (protein|intake)/.test(after) || (time === "UNKNOWN" && /(daily|moi ngay|hang ngay|per day|a day|per-day)/.test(near))) time = time === "PER_MEAL" ? "UNKNOWN" : "PER_DAY";
  let denominator: Denominator = "UNKNOWN";
  if (/(fat[- ]?free mass|\bffm\b|lean (body )?mass|\blbm\b|khoi luong nac|khong mo)/.test(near)) denominator = "FAT_FREE_MASS";
  else if (/(body ?weight|\bbw\b|body mass|\bbm\b|can nang|trong luong co the|per kg of body)/.test(near)) denominator = "BODY_WEIGHT";
  let context: DietContext = "GENERAL";
  if (/(energy restriction|calori[ec] restriction|deficit|hypocaloric|weight loss|fat loss|\bcut\b|giam can|giam mo|thieu hut|dieting)/.test(near)) context = "ENERGY_RESTRICTION";
  else if (/(surplus|hypercaloric|\bbulk|weight gain|tang can|du calo)/.test(near)) context = "ENERGY_SURPLUS";
  return { time, denominator, context };
}

/** hai con số chỉ so sánh trực tiếp được khi phạm vi thời gian và mẫu số ĐÃ BIẾT và bằng nhau, và bối cảnh ăn uống giống nhau */
export function comparableScopes(a: RangeScope, b: RangeScope): boolean {
  return a.time !== "UNKNOWN" && a.time === b.time && a.denominator !== "UNKNOWN" && a.denominator === b.denominator && a.context === b.context;
}

// Gom các khoảng "a-b g/kg" từ bằng chứng curated (kèm phạm vi) để dò xung đột. Chỉ xét CURATED_EVIDENCE.
function collectRanges(cands: Candidate[]): ConflictNote["sources"] {
  const found: ConflictNote["sources"] = [];
  for (const c of cands) {
    if (c.source.sourceClass !== "CURATED_EVIDENCE") continue;
    const raw = c.doc.pageContent;
    for (const m of raw.matchAll(RANGE_G_PER_KG)) {
      const lo = Number(m[1]), hi = Number(m[2]);
      if (lo < hi && m.index !== undefined) found.push({ sourceId: c.source.sourceId, title: c.source.title, range: [lo, hi], scope: rangeScope(raw, m.index, m.index + m[0].length) });
    }
  }
  return found;
}

const disjoint = (a: [number, number], b: [number, number]) => a[1] < b[0] || b[1] < a[0];

/**
 * Hẹp và tất định: hai nguồn curated KHÁC NHAU đưa ra khoảng g/kg rời nhau cho CÙNG một phạm vi
 * (cùng phạm vi thời gian, cùng mẫu số, cùng bối cảnh ăn uống). Giữ cả hai và gắn cờ; không chọn bên nào.
 * Khoảng rời nhau nhưng khác phạm vi hoặc không đọc được phạm vi thì KHÔNG phải xung đột - xem `detectScopeUncertainty`.
 */
export function detectRangeConflict(cands: Candidate[]): ConflictNote | null {
  const found = collectRanges(cands);
  for (let i = 0; i < found.length; i++) {
    for (let j = i + 1; j < found.length; j++) {
      const a = found[i], b = found[j];
      if (a.sourceId && b.sourceId && a.sourceId !== b.sourceId && disjoint(a.range, b.range) && a.scope && b.scope && comparableScopes(a.scope, b.scope)) {
        return { unit: "g/kg", sources: [a, b] };
      }
    }
  }
  return null;
}

/** CONFLICT_SCOPE_UNCERTAIN: số liệu rời nhau từ các nguồn khác nhau nhưng phạm vi khác/không xác định được - chỉ mang tính thông tin. */
export function detectScopeUncertainty(cands: Candidate[]): boolean {
  const found = collectRanges(cands);
  for (let i = 0; i < found.length; i++) {
    for (let j = i + 1; j < found.length; j++) {
      const a = found[i], b = found[j];
      if (a.sourceId && b.sourceId && a.sourceId !== b.sourceId && disjoint(a.range, b.range) && a.scope && b.scope && !comparableScopes(a.scope, b.scope)) return true;
    }
  }
  return false;
}

// ── orchestration ────────────────────────────────────────────────────────

export interface V2Io {
  embed: (text: string) => Promise<number[]>;
  search: (collection: string, vector: number[], limit: number) => Promise<Array<{ id: string; similarity: number; payload: Record<string, unknown> }>>;
  toDoc: (collection: string, payload: Record<string, unknown>, score: number, id: string) => RetrievalDocument;
}

export interface V2Trace {
  domains: KnowledgeDomain[];
  /** id các concept đã nhận ra (rỗng => câu hỏi không map được concept fitness nào được hỗ trợ) */
  concepts: string[];
  /** Phase 4.7R2: kết quả phân giải concept của câu hỏi (quyết định phạm vi TRƯỚC khi embed bất cứ thứ gì) */
  resolution?: { status: string; reasons: string[] };
  candidates: number;
  afterGate: number;
  afterDedup: number;
  returned: number;
  embeddings: number;
  dropped: { floor: number; noLexical: number; duplicate: number; offTopic: number; safetyClass: number };
  conflict: ConflictNote | null;
  /** CONFLICT_SCOPE_UNCERTAIN: số liệu khác nhau nhưng phạm vi (theo bữa/theo ngày, cân nặng/khối nạc...) không so sánh được */
  scopeUncertain: boolean;
}

/**
 * Ý định không phải hỏi kiến thức (mua sắm / giá / tin ra mắt / đặt chỗ): một danh từ nghe giống fitness trong câu như vậy
 * không biến nó thành câu hỏi kiến thức. Chỉ áp dụng khi không có dấu hiệu hỏi kiến thức ("... có tốt không", "liều bao nhiêu"...).
 */
const COMMERCIAL_INTENT = /(chon .*(de )?mua|de mua\b|nen mua|\bshop\b|gia si|nhap (hang|si|so luong)|mua [a-z ]{0,14}(nao|loai|hieu|hang|truoc|gia|si|so luong|bulk)|nha thuoc|chinh hang|hang chinh|ban (o dau|gan day)|gan day|mua o dau|mua (loai|hang|cai|may|dong ho)|gia (bao nhieu|ban|tien)|bao nhieu tien|ra mat|khuyen mai|giam gia|dat (ve|hang|lich|phong)|dia chi|cua hang|\bship\b|lich thi dau|tin tuc|thoi tiet|hom nay (the nao|ra sao))/;
const KNOWLEDGE_INTENT = /(co (tot|hai|an toan|hieu qua|tac dung|nen|can|chinh xac|giup|anh huong)|nghien cuu|bang chung|khoa hoc|lieu |bao nhieu (g|mg|set|rep|kg|calo|phut)|la gi|khac nhau|anh huong|vi sao|tai sao|nhu the nao)/;
export function isNonKnowledgeIntent(question: string): boolean {
  const f = fold(question);
  return COMMERCIAL_INTENT.test(f) && !KNOWLEDGE_INTENT.test(f);
}

// Bốn collection được truy hồi; "exercises" chỉ được tìm khi câu hỏi thuộc danh mục bài tập/kỹ thuật, "fitness_evidence" chỉ khi có concept.
const COLLECTIONS = ["fitness_evidence", "fitness_knowledge", "fitness_faq", "exercises"] as const;

// Đóng gói tối đa maxTotal dòng theo quota từng loại nguồn. Thứ tự ưu tiên: câu hỏi danh mục bài tập/kỹ thuật không có dấu hiệu khoa học
// thì catalog trước; ngược lại bằng chứng curated trước. Ưu tiên nguồn khác nhau trước, lặp lại cùng nguồn chỉ để lấp quota.
export function packCandidates(ranked: Candidate[], domains: KnowledgeDomain[], hasScienceCue: boolean): Candidate[] {
  // câu hỏi khoa học chỉ tình cờ nhắc tới bộ phận cơ thể ("chân trái yếu hơn chân phải") thì trả lời bằng bằng chứng trước
  const catalogFirst = (domains.includes("EXERCISE_CATALOG") || domains.includes("TECHNIQUE")) && !hasScienceCue;
  const order: SourceClass[] = catalogFirst
    ? ["CATALOG", "SYNTHETIC_KNOWLEDGE", "CURATED_EVIDENCE", "CURATED_REFERENCE"]
    : ["CURATED_EVIDENCE", "CURATED_REFERENCE", "SYNTHETIC_KNOWLEDGE", "CATALOG"];
  const out: Candidate[] = [];
  const evidenceStrong = ranked.filter((c) => c.source.sourceClass === "CURATED_EVIDENCE" && c.lexical >= 0.2).length;
  for (const cls of order) {
    // dòng catalog là tham khảo bài tập, không phải bằng chứng khoa học: chỉ đưa ra cho câu hỏi catalog/kỹ thuật
    if (cls === "CATALOG" && !catalogFirst && !domains.includes("TECHNIQUE")) continue;
    let quota = V2_CONFIG.quotas[cls] ?? 0;
    // synthetic chỉ là phương án DỰ PHÒNG cho câu hỏi khoa học: giảm quota khi đã đủ bằng chứng curated trả lời chủ đề
    if (!catalogFirst && cls === "SYNTHETIC_KNOWLEDGE") quota = evidenceStrong >= 2 ? 1 : quota;
    // ưu tiên nguồn khác nhau (hai đoạn của cùng một bài báo không được chiếm chỗ bài thứ hai), lặp lại chỉ để lấp quota
    const inClass = ranked.filter((x) => x.source.sourceClass === cls);
    const seen = new Set<string>();
    const firstPass = inClass.filter((c) => { const k = c.source.sourceId ?? c.source.title ?? ""; if (seen.has(k)) return false; seen.add(k); return true; });
    const repeats = inClass.filter((c) => !firstPass.includes(c));
    for (const c of [...firstPass, ...repeats].slice(0, quota)) {
      if (out.length >= V2_CONFIG.maxTotal) break;
      out.push(c);
    }
  }
  return out;
}

const catalogSupported = (cues: CatalogCue[], normText: string): boolean =>
  cues.some((c) => c.en.split(" ").filter((w) => w.length >= 4).some((w) => hasTerm(normText, w)));

// Luồng chính của V2: (1) chặn sớm theo tín hiệu an toàn / ngoài phạm vi / không phải hỏi kiến thức, (2) embed câu gốc + cụm tiếng Anh + cue catalog,
// (3) search song song từng collection, (4) lọc từng kết quả qua sàn cosine, luật an toàn, topic guard, độ phủ từ khoá, (5) khử trùng, xếp hạng, đóng gói,
// (6) dò xung đột số liệu, cắt đoạn trích tối đa maxSnippetChars. Trả về kèm trace để eval/debug.
export async function retrieveV2(question: string, io: V2Io): Promise<RetrievalResult & { trace: V2Trace }> {
  const det = detectConcepts(question);
  const domains = inferDomains(question);
  const qTerms = contentTerms(question);
  const accented = VI_ACCENT.test(question);
  const qTermsRaw = accented ? rawContentTerms(question) : [];
  const hasConcepts = det.concepts.length > 0;
  // Phase 4.7R3: phân giải TÍN HIỆU AN TOÀN đi trước phân giải concept/domain và mọi lần embed. Bất kỳ tín hiệu an toàn nào (tên bệnh HOẶC
  // cách diễn đạt triệu chứng/sự kiện/trạng thái) chuyển sang luật "đóng khi nghi ngờ": không nhận ra concept an toàn nào thì không có tài liệu nào
  // có tiêu đề phù hợp => từ chối truy hồi (trả rỗng).
  const sg = resolveSafetySignals(question);
  const safetyMode = det.safety || sg.level !== "NONE";
  if (safetyMode && !det.safety) {
    const t: V2Trace = { domains: [], concepts: [], resolution: { status: "SAFETY", reasons: [`safety_${sg.level.toLowerCase()}`, ...sg.signals.map((x) => x.cls)] }, candidates: 0, afterGate: 0, afterDedup: 0, returned: 0, embeddings: 0, dropped: { floor: 0, noLexical: 0, duplicate: 0, offTopic: 0, safetyClass: 0 }, conflict: null, scopeUncertain: false };
    return { documents: [], isEmpty: true, reason: "NO_RELEVANT_KNOWLEDGE", trace: t };
  }
  // quyết định phạm vi đi trước mọi lần embed: câu mơ hồ thiếu ngữ cảnh, ngữ cảnh không tương thích và yêu cầu mua sắm/tin tức không bao giờ chạm tới vector store
  const scopeOut = det.status === "AMBIGUOUS" || det.status === "OUT_OF_DOMAIN";
  if (scopeOut || isNonKnowledgeIntent(question)) {
    const trace0: V2Trace = { domains: [], concepts: [], resolution: { status: scopeOut ? det.status : "OUT_OF_DOMAIN", reasons: det.reasons }, candidates: 0, afterGate: 0, afterDedup: 0, returned: 0, embeddings: 0, dropped: { floor: 0, noLexical: 0, duplicate: 0, offTopic: 0, safetyClass: 0 }, conflict: null, scopeUncertain: false };
    return { documents: [], isEmpty: true, reason: "NO_RELEVANT_KNOWLEDGE", trace: trace0 };
  }
  const wantCatalog = domains.includes("EXERCISE_CATALOG") || domains.includes("TECHNIQUE");

  // chỉ hỏi evidence/reference khi câu hỏi thật sự MANG NGHĨA một concept fitness (topic guard cũng cần concept)
  const askEvidence = hasConcepts;
  let embeddings = 0;
  const embed = (t: string) => { embeddings++; return io.embed(t); };
  const enPhrases = det.englishQueries.length ? det.englishQueries : [];
  const [vOrig, vEnList, vCatalog] = await Promise.all([
    embed(question),
    Promise.all(enPhrases.map((p) => embed(p))),
    wantCatalog && det.catalog.length ? embed(det.catalog.map((c) => c.en).join(" ")) : Promise.resolve(null),
  ]);

  const searches: Array<Promise<{ collection: string; hits: Array<{ id: string; similarity: number; payload: Record<string, unknown> }> }>> = [];
  for (const col of COLLECTIONS) {
    if (col === "exercises" && !wantCatalog) continue;
    if (col === "fitness_evidence" && !askEvidence) continue;
    const vectors = col === "fitness_evidence" ? [vOrig, ...vEnList] : col === "exercises" && vCatalog ? [vOrig, vCatalog] : [vOrig];
    for (const v of vectors) searches.push(io.search(col, v, V2_CONFIG.perCollectionLimit).then((hits) => ({ collection: col, hits })).catch(() => ({ collection: col, hits: [] })));
  }
  const results = await Promise.all(searches);

  const trace: V2Trace = {
    domains, concepts: det.concepts.map((c) => c.id), resolution: { status: det.status, reasons: det.reasons }, candidates: 0, afterGate: 0, afterDedup: 0, returned: 0, embeddings,
    dropped: { floor: 0, noLexical: 0, duplicate: 0, offTopic: 0, safetyClass: 0 }, conflict: null, scopeUncertain: false,
  };
  const byKey = new Map<string, Candidate>();
  for (const { collection, hits } of results) {
    for (const h of hits) {
      trace.candidates++;
      const source = buildKnowledgeSource(collection, h.payload, String(h.id));
      const cls = source.sourceClass;
      if (h.similarity < V2_CONFIG.floors[cls]) { trace.dropped.floor++; continue; }
      // concept liên quan an toàn: chỉ bằng chứng curated tin cậy mới được trả lời (FAQ synthetic / tài liệu tham khảo của HLV không phải nguồn có thẩm quyền)
      if (safetyMode && cls !== "CURATED_EVIDENCE") { trace.dropped.safetyClass++; continue; }

      // ... và TIÊU ĐỀ phải nói về concept an toàn đó (guideline vận động chỉ nhắc "heart disease" thì không phải câu trả lời cho một triệu chứng)
      if (safetyMode) {
        const titleNorm = normalizeText(source.title ?? "");
        const titled = (det.concepts as Concept[]).filter((c) => c.safety).some((c) => c.docTerms.some((t) => hasTerm(titleNorm, t)));
        if (!titled) { trace.dropped.safetyClass++; continue; }
      }

      const doc = io.toDoc(collection, h.payload, h.similarity, String(h.id));
      const text = fold(`${source.title ?? ""} ${doc.pageContent}`).replace(/\s+/g, " ");
      const norm = normalizeText(`${source.title ?? ""} ${doc.pageContent}`);
      const isVi = cls === "SYNTHETIC_KNOWLEDGE" || cls === "CURATED_REFERENCE";
      const sup = conceptSupport(norm, det.concepts as Concept[], { vietnamese: isVi, titleNorm: normalizeText(source.title ?? "") });
      // câu hỏi có dấu -> khớp từ khoá giữ nguyên dấu với đoạn gốc (chưa bỏ dấu)
      const qStat = accented ? exactOverlap(qTermsRaw, rawNorm(`${source.title ?? ""} ${doc.pageContent}`)) : overlapStats(qTerms, norm);

      if (cls === "CURATED_EVIDENCE" || cls === "CURATED_REFERENCE") {
        // TOPIC GUARD: text nghiên cứu / của HLV phải nói về concept mà người dùng thật sự hỏi
        if (!hasConcepts || sup.supported.length === 0) { trace.dropped.offTopic++; continue; }
      } else if (cls === "CATALOG") {
        const ok = (det.catalog.length > 0 && catalogSupported(det.catalog, norm)) || (qStat.hits >= 1 && qTerms.length > 0 && qStat.ratio >= 0.5);
        if (!ok) { trace.dropped.noLexical++; continue; }
      } else {
        // text synthetic: phải nói về concept đã nhận ra, hoặc (luật OUT-OF-DOMAIN) trùng mạnh từ nguyên vẹn với chính từ khoá của câu hỏi
        const titleStat = hasConcepts ? qStat : (accented ? exactOverlap(qTermsRaw, rawNorm(source.title ?? "")) : overlapStats(qTerms, normalizeText(source.title ?? "")));
        const needHits = Math.max(1, Math.ceil((hasConcepts ? 0.5 : V2_CONFIG.oodMinTermShare) * qTerms.length));
        const viaQuery = qTerms.length > 0 && titleStat.hits >= needHits && (hasConcepts || (qTerms.length >= V2_CONFIG.oodMinTermHits && titleStat.hits >= V2_CONFIG.oodMinTermHits));
        const viaCatalogName = det.catalog.length > 0 && catalogSupported(det.catalog, norm);
        if (sup.supported.length === 0 && !viaQuery && !viaCatalogName) { trace.dropped.noLexical++; continue; }
      }
      // dòng catalog nhắc tới bài tập/bộ phận cơ thể đã nhận ra được tính là liên quan về từ khoá, kể cả khi câu hỏi bằng tiếng Việt
      const catalogHit = cls === "CATALOG" && det.catalog.length > 0 && catalogSupported(det.catalog, norm);
      const lexical = Math.max(qStat.ratio, sup.coverage, catalogHit ? 0.5 : 0);
      if (lexical < V2_CONFIG.minLexical[cls]) { trace.dropped.noLexical++; continue; }
      const blended = h.similarity * (1 - V2_CONFIG.lexicalWeight) + lexical * V2_CONFIG.lexicalWeight;
      const key = `${collection}:${h.id}`;
      const prev = byKey.get(key);
      if (!prev || prev.blended < blended) byKey.set(key, { doc, source, cosine: h.similarity, lexical, blended, text, body: passageBody(doc.pageContent), concepts: sup.supported.map((c) => c.id) });
    }
  }
  const gated = [...byKey.values()];
  trace.afterGate = gated.length;
  const deduped = dedupeCandidates(gated);
  trace.dropped.duplicate = gated.length - deduped.length;
  trace.afterDedup = deduped.length;

  // Sắp theo blended; việc so sánh chỉ có nghĩa TRONG cùng loại nguồn vì packCandidates lấy theo từng loại (cosine thô không so giữa các loại)
  const ranked = deduped.sort((a, b) => b.blended - a.blended);
  const hasScienceCue = domains.some((d) => SCIENCE_DOMAINS.has(d));
  let packed = packCandidates(ranked, domains, hasScienceCue);
  // BẤT BIẾN AN TOÀN CẤU TRÚC: dưới bất kỳ tín hiệu an toàn nào, ngữ cảnh cuối chỉ được là bằng chứng curated tin cậy có tiêu đề đúng bệnh/triệu chứng -
  // text chung chung từ catalog / tập luyện / tăng cơ / FAQ không bao giờ được làm bằng chứng cho câu hỏi về triệu chứng hay bệnh.
  if (safetyMode) {
    const safetyConcepts = (det.concepts as Concept[]).filter((c) => c.safety);
    packed = packed.filter((c) => c.source.sourceClass === "CURATED_EVIDENCE" && safetyConcepts.some((k) => k.docTerms.some((t) => hasTerm(normalizeText(c.source.title ?? ""), t))));
  }
  trace.returned = packed.length;

  if (packed.length === 0) return { documents: [], isEmpty: true, reason: "NO_RELEVANT_KNOWLEDGE", trace };
  const conflict = detectRangeConflict(packed);
  trace.conflict = conflict;
  trace.scopeUncertain = !conflict && detectScopeUncertainty(packed);

  const documents = packed.map((c, i) => {
    const doc = c.doc;
    const snippet = doc.pageContent.length > V2_CONFIG.maxSnippetChars ? `${doc.pageContent.slice(0, V2_CONFIG.maxSnippetChars)}…` : doc.pageContent;
    return {
      ...doc,
      pageContent: snippet,
      metadata: {
        ...doc.metadata,
        knowledgeSource: c.source,
        knowledgeRelevance: i < 2 ? "PRIMARY" : "SECONDARY",
        knowledgeDomains: domains,
        ...(conflict ? { conflictNote: conflict } : {}),
        ...(trace.scopeUncertain ? { conflictScopeUncertain: true } : {}),
      },
    } as RetrievalDocument;
  });
  return { documents, isEmpty: false, trace };
}
