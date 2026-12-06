import { Prisma } from '../generated/prisma';

/**
 * Chốt ở tầng route cho số tiền rút được yêu cầu. withdrawalService.requestWithdrawal dựng `Prisma.Decimal` từ chuỗi thô và ném DecimalError trơ trụi với đầu vào như "abc" (HTTP 500); hàm này cho route trả 400 INVALID_AMOUNT trước khi gọi service.
 * Luật khoảng/mức tối thiểu ở lại trong service; hàm này chỉ từ chối thứ hoàn toàn không phải số.
 */
export function isParsableAmount(raw: unknown): boolean {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  try {
    const d = new Prisma.Decimal(raw);
    return d.isFinite();
  } catch {
    return false;
  }
}

/**
 * VNĐ không có đơn vị nhỏ nên khoản chi không thể là 10000.555 (sổ cái từng lưu 10000.56 và khoá/hoàn đúng số đó). Chỉ đồng nguyên: "10000" và "10000.00" qua (cùng giá trị), "10000.5" / "10000.555" thì không. Toán sổ cái không đổi.
 */
export function isValidWithdrawalAmount(raw: unknown): boolean {
  if (!isParsableAmount(raw)) return false;
  return new Prisma.Decimal(raw as string).isInteger();
}

export const INVALID_AMOUNT_BODY = {
  success: false,
  error: { code: 'INVALID_AMOUNT', message: 'Số tiền rút không hợp lệ' },
} as const;
