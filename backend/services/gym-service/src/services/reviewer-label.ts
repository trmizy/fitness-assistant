/**
 * B45 — thứ một đánh giá công khai cho thấy về tác giả: nhãn ngắn, không bao giờ là user id. "Phạm Thu" -> "Phạm T."
 * (từ đầu giữ nguyên, mọi từ khác rút còn chữ cái đầu); một từ thì giữ nguyên; không có tên -> "Hội viên".
 */
export const ANONYMOUS_REVIEWER_LABEL = 'Hội viên';

export function reviewerLabel(fullName: string | null | undefined): string {
  const words = (fullName ?? '').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return ANONYMOUS_REVIEWER_LABEL;
  if (words.length === 1) return words[0];
  return `${words[0]} ${words
    .slice(1)
    .map((w) => `${Array.from(w)[0].toUpperCase()}.`)
    .join(' ')}`;
}
