import type { RetrievalDocument } from "./types";

/**
 * Xếp hạng kết quả truy hồi cho chat (đường V1 cũ, retriever.retrieveForChat). Hàm thuần, test offline được.
 *
 * Vấn đề (Qdrant :6340, 2026-11-11): fitness_faq có 5.946 dòng, phần lớn sinh tự động từ danh mục bài tập bằng
 * template ("Nên tập X bao nhiêu set và rep?" -> "Với mục tiêu tăng cơ, X thường hợp khoảng 8-20 reps. Nếu ưu tiên sức mạnh,
 * thử..."), so với chỉ 87 dòng fitness_evidence do con người tuyển chọn. Nếu chỉ lấy top-K theo cosine thì các dòng
 * template gần như giống hệt nhau chiếm hết chỗ của bằng chứng, và model chép nguyên văn ("Plank ... 8-20 hoặc 20-60 giây reps",
 * eval B1-21; reps thay vì số set mỗi tuần, B2-49). Cách xử lý hiện tại:
 *  - dòng template được gắn `metadata.synthetic = true` (prompt hiển thị đúng là dữ liệu tổng hợp) và bị trừ điểm nhẹ;
 *  - bằng chứng curated được cộng điểm nhẹ;
 *  - các dòng gần trùng (cùng template, khác bài tập) gộp thành một;
 *  - tối đa MAX_SYNTHETIC dòng template được giữ lại.
 * Không sửa hay dựng lại các collection.
 */
export const MAX_SYNTHETIC = 1;
// Điểm cosine bị trừ 0.08 cho dòng template, cộng 0.05 cho fitness_evidence.
// Ngưỡng 0.6: hai đoạn có Jaccard 3-gram từ >= 0.6 coi là trùng nội dung.
const SYNTHETIC_PENALTY = 0.08;
const EVIDENCE_BONUS = 0.05;
const NEAR_DUPLICATE_JACCARD = 0.6;

// Mẫu câu đặc trưng của các dòng FAQ sinh từ template; isTemplateGenerated so khớp theo nội dung + tên collection nguồn.
const TEMPLATE_FAQ = [
  /Với mục tiêu tăng cơ, .{2,80} thường hợp khoảng/i,
  /Nếu ưu tiên sức mạnh, thử .{1,40}; nếu ưu tiên sức bền/i,
  /Nên tập .{2,80} bao nhiêu set và rep\?/i,
  /giữ tempo gợi ý \d-\d-\d-\d/i,
];

export function isTemplateGenerated(doc: RetrievalDocument): boolean {
  if (doc.source !== "qdrant:fitness_faq" && doc.source !== "qdrant:fitness_knowledge" && !/fitness_faq|fitness_knowledge/.test(doc.source)) return false;
  return TEMPLATE_FAQ.some((re) => re.test(doc.pageContent));
}

// Tập 3-gram từ (đã bỏ dấu câu, chữ thường) dùng để đo độ trùng bằng Jaccard.
function shingles(text: string): Set<string> {
  const w = text.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean);
  const s = new Set<string>();
  for (let i = 0; i + 3 <= w.length; i++) s.add(w.slice(i, i + 3).join(" "));
  return s;
}
function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let x = 0;
  for (const v of a) if (b.has(v)) x++;
  return x / (a.size + b.size - x);
}

// Các bước: gộp trùng id (giữ điểm cao nhất) -> chỉnh điểm -> sắp xếp -> lọc dòng synthetic vượt MAX_SYNTHETIC
// và dòng gần trùng với dòng đã giữ -> cắt còn topK.
export function rankChatDocuments(docs: RetrievalDocument[], topK: number): RetrievalDocument[] {
  const byId = new Map<string, RetrievalDocument>();
  for (const d of docs) {
    const e = byId.get(d.id);
    if (!e || e.score < d.score) byId.set(d.id, d);
  }
  const scored = [...byId.values()].map((d) => {
    const synthetic = isTemplateGenerated(d);
    const evidence = /fitness_evidence/.test(d.source);
    const adjusted = d.score - (synthetic ? SYNTHETIC_PENALTY : 0) + (evidence ? EVIDENCE_BONUS : 0);
    return { doc: synthetic ? { ...d, metadata: { ...d.metadata, synthetic: true } } : d, adjusted, synthetic, sh: shingles(d.pageContent) };
  });
  scored.sort((a, b) => b.adjusted - a.adjusted);
  const kept: typeof scored = [];
  let synth = 0;
  for (const s of scored) {
    if (s.synthetic && synth >= MAX_SYNTHETIC) continue;
    if (kept.some((k) => jaccard(k.sh, s.sh) >= NEAR_DUPLICATE_JACCARD)) continue;
    kept.push(s);
    if (s.synthetic) synth++;
    if (kept.length >= topK) break;
  }
  return kept.map((k) => k.doc);
}
