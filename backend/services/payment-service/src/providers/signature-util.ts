import crypto from 'crypto';

/**
 * So sánh hằng thời gian hai digest hex (không phân biệt hoa thường); khác độ dài thì coi là không bằng.
 * Dùng cho mọi chữ ký của cổng để một lần sai không lộ ra có bao nhiêu ký tự đầu đã đúng.
 */
export function safeEqualHex(expected: string, received: unknown): boolean {
  if (typeof received !== 'string' || received.length === 0) return false;
  const a = Buffer.from(expected.toLowerCase(), 'utf-8');
  const b = Buffer.from(received.toLowerCase(), 'utf-8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
