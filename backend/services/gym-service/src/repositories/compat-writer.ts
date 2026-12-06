import type { Prisma } from '../generated/prisma';
import { prisma } from './prisma';

type Tx = Prisma.TransactionClient;

/**
 * Giá trị mà trigger database trên `gyms` / `gym_partners` nhận ra là "lần ghi này đến từ code biết về nhật ký sự kiện
 * legacy-compat" (migration `*_amenity_catalog_listing_revisions`, hàm `legacy_compat_writer_guard`).
 */
export const COMPAT_WRITER_VERSION = 'v1';

/**
 * Đánh dấu transaction HIỆN TẠI là do một writer có ghi sự kiện: `SET LOCAL gymini.compat_writer = 'v1'`.
 *
 * Mọi transaction INSERT hoặc UPDATE `gyms` hay `gym_partners` phải gọi hàm này trước. Thiếu nó, trigger AFTER
 * INSERT/UPDATE ghi một dòng `legacy_compat_events` với outcome WRITER_ABSENT — đúng là cách một đường ghi không ai nhớ
 * phủ (code cũ, instance chưa cập nhật, script chạy tay) để lại dấu vết, và là thứ làm bằng chứng "client cũ đã biến
 * mất" đáng tin. Seed / script bảo trì đặt 'seed' / 'maintenance' thay thế, mà trigger ghi là NON_CLIENT.
 *
 * SET LOCAL kéo dài tới hết transaction nên không bao giờ rò sang request khác trên cùng kết nối trong pool. Nó phải
 * chạy trong một transaction (ngoài transaction thì PostgreSQL bỏ qua và cảnh báo).
 */
export async function withCompatWriter(tx: Tx): Promise<void> {
  await tx.$executeRawUnsafe(`SET LOCAL gymini.compat_writer = '${COMPAT_WRITER_VERSION}'`);
}

/**
 * Chạy `fn` trong một transaction mới đã được đánh dấu là compat writer. Cho một lần ghi đơn không có transaction riêng
 * (các hàm create/update của repository).
 */
export function runAsCompatWriter<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  return prisma.$transaction(async (tx) => {
    await withCompatWriter(tx);
    return fn(tx);
  });
}
