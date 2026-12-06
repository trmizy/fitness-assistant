import type { Prisma } from '../generated/prisma';

type Tx = Prisma.TransactionClient;

/** Thứ tự ảnh ở mọi nơi: bìa trước là việc của NGƯỜI ĐỌC; thứ tự lưu luôn là (sort_order, created_at, id). */
const PHOTO_ORDER = [{ sortOrder: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }] as const;

/** Chi nhánh ở các trạng thái này chưa từng công khai, nên mọi ảnh của nó là STAGED (quy tắc backfill của migration). */
export const NEVER_PUBLIC_GYM_STATUSES = ['DRAFT', 'PENDING_REVIEW', 'REJECTED'] as const;

export function wasNeverPublic(status: string): boolean {
  return (NEVER_PUBLIC_GYM_STATUSES as readonly string[]).includes(status);
}

/**
 * Lần duyệt ĐẦU TIÊN của một chi nhánh (DRAFT / PENDING_REVIEW / REJECTED -> APPROVED) chuyển các ảnh STAGED của nó
 * thành PUBLISHED. Ảnh nộp cùng chi nhánh mới là STAGED (không bao giờ được truy cập trước khi duyệt); thiếu bước này
 * chi nhánh đã duyệt sẽ không có ảnh nào, vì client chỉ thấy PUBLISHED.
 *
 * Trong cùng transaction nó cũng để thư viện đúng dạng mà database ép: tối đa một ảnh bìa PUBLISHED (ảnh đầu được gắn
 * cờ theo thứ tự, nếu không thì ảnh đầu tiên) và sort_order liền mạch 0..n-1. Trả số ảnh đã xuất bản.
 */
export async function publishStagedGymPhotosTx(tx: Tx, gymId: string): Promise<number> {
  const rows = await tx.gymPhoto.findMany({
    where: { gymId, status: { in: ['STAGED', 'PUBLISHED'] } },
    orderBy: [...PHOTO_ORDER],
  });
  const staged = rows.filter((r) => r.status === 'STAGED');
  if (staged.length === 0) return 0;

  const coverId = (rows.find((r) => r.isCover) ?? rows[0]).id;
  // Xóa các cờ cũ TRƯỚC khi xuất bản để unique index "một bìa PUBLISHED" không bị vi phạm giữa chừng.
  await tx.gymPhoto.updateMany({ where: { gymId, isCover: true, id: { not: coverId } }, data: { isCover: false } });
  await tx.gymPhoto.updateMany({ where: { id: coverId }, data: { isCover: true } });
  await tx.gymPhoto.updateMany({ where: { gymId, status: 'STAGED' }, data: { status: 'PUBLISHED' } });
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].sortOrder !== i) await tx.gymPhoto.update({ where: { id: rows[i].id }, data: { sortOrder: i } });
  }
  return staged.length;
}
