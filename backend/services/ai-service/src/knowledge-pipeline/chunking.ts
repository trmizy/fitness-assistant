// Cắt văn bản bài báo/tài liệu thành các đoạn (chunk) có chồng lấn để nhúng vector vào kho RAG.
export type TextChunk = {
  text: string;
  tokenCount: number;
};

// Ước lượng token thô: số từ x 1.25 (không dùng tokenizer thật, chỉ để thống kê/giới hạn kích thước).
function estimateTokens(text: string): number {
  return Math.ceil(text.trim().split(/\s+/).filter(Boolean).length * 1.25);
}

/** Lỗi thật từng gặp trên collection `fitness_evidence` của Qdrant: điểm lùi
 * overlap bên dưới (`end - overlapChars`) là offset ký tự thô, không biết ranh
 * giới từ, nên chunk thứ 2 trở đi có thể bắt đầu giữa một từ (đã xác nhận: có
 * chunk bắt đầu bằng "e RT program..." - phần đuôi của "describe" bị cắt mất).
 * Phần tìm ranh giới câu ở cuối chunk đã xử lý đúng điểm kết thúc; hàm này chỉ
 * bổ sung cho điểm bắt đầu của cửa sổ overlap của chunk kế tiếp. */
function snapForwardToWordBoundary(text: string, index: number): number {
  if (index <= 0 || index >= text.length) return index;
  if (text[index - 1] === " ") return index; // already at a boundary
  const nextSpace = text.indexOf(" ", index);
  return nextSpace === -1 ? text.length : nextSpace + 1;
}

// Mặc định mỗi chunk ~1200 ký tự, chồng lấn 160 ký tự để câu nằm giữa hai chunk không mất ngữ cảnh.
// Cắt tại ". " / "; " / ": " cuối cùng trong cửa sổ, nhưng chỉ khi điểm đó nằm sau 55% cửa sổ
// (tránh chunk quá ngắn). Chunk <= 80 ký tự bị bỏ vì quá ít thông tin để truy hồi.
export function chunkText(
  text: string,
  chunkChars = 1200,
  overlapChars = 160,
): TextChunk[] {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return [];

  const chunks: TextChunk[] = [];
  let start = 0;

  while (start < normalized.length) {
    const targetEnd = Math.min(start + chunkChars, normalized.length);
    let end = targetEnd;

    if (targetEnd < normalized.length) {
      const window = normalized.slice(start, targetEnd);
      const sentenceEnd = Math.max(
        window.lastIndexOf(". "),
        window.lastIndexOf("; "),
        window.lastIndexOf(": "),
      );
      if (sentenceEnd > chunkChars * 0.55) {
        end = start + sentenceEnd + 1;
      }
    }

    const chunk = normalized.slice(start, end).trim();
    if (chunk.length > 80) {
      chunks.push({ text: chunk, tokenCount: estimateTokens(chunk) });
    }

    if (end >= normalized.length) break;
    start = snapForwardToWordBoundary(normalized, Math.max(0, end - overlapChars));
  }

  return chunks;
}
