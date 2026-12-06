import type { Prisma } from '../generated/prisma';
import { withCompatWriter } from '../repositories/compat-writer';

type Tx = Prisma.TransactionClient;

function err(message: string, status: number, code?: string) {
  return Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
}

/**
 * NƠI GHI DUY NHẤT của `gyms.facilities` (Listing Management B4). Cột này là bản phản chiếu cho app cài trước khi có
 * danh mục tiện ích: đúng các slug của tiện ích SYSTEM đang ACTIVE của chi nhánh trong `gym_amenities` (slug SYSTEM là
 * nhãn enum `GymFacility`; tiện ích CUSTOM không có giá trị enum và chỉ xuất hiện trong `amenities[]`). Sắp theo
 * sort_order của danh mục.
 *
 * Caller được phép: transaction apply một revision tin đăng, admin sửa trực tiếp, admin bật/tắt một tiện ích danh mục
 * (đồng bộ lại các chi nhánh dùng nó), và — chỉ với chi nhánh DRAFT — lần ghi tiện nghi của wizard bên dưới. Phải chạy
 * trong một transaction; nó đánh dấu transaction đó là writer có ghi sự kiện (nó UPDATE `gyms`).
 */
export async function syncFacilitiesMirrorTx(tx: Tx, gymId: string): Promise<void> {
  await withCompatWriter(tx);
  await tx.$executeRaw`
    UPDATE "gyms" SET
      "facilities" = COALESCE(
        (SELECT array_agg(a."slug"::"GymFacility" ORDER BY a."sort_order", a."slug")
           FROM "gym_amenities" ga
           JOIN "amenities" a ON a."id" = ga."amenity_id"
          WHERE ga."gym_id" = "gyms"."id" AND a."source" = 'SYSTEM' AND a."status" = 'ACTIVE'),
        ARRAY[]::"GymFacility"[]),
      "updated_at" = now()
    WHERE "id" = ${gymId}`;
}

/**
 * Lần ghi tiện nghi của wizard cho chi nhánh DRAFT: lựa chọn tiện nghi của chủ gym (nhãn GymFacility = slug tiện ích
 * SYSTEM) thành các dòng SYSTEM của chi nhánh trong `gym_amenities`, rồi bản phản chiếu được đồng bộ lại. Tiện ích
 * CUSTOM đã gắn vào chi nhánh được để nguyên. Slug có dòng danh mục DISABLED thì không gắn được (422 AMENITY_DISABLED).
 * Trùng lặp trong đầu vào được gộp. Caller đã xác lập gym là bản DRAFT của chính họ.
 */
export async function replaceDraftSystemAmenitiesTx(tx: Tx, gymId: string, slugs: readonly string[]): Promise<void> {
  const wanted = [...new Set(slugs)];
  const found = wanted.length
    ? await tx.amenity.findMany({ where: { slug: { in: wanted }, source: 'SYSTEM' } })
    : [];
  const bySlug = new Map(found.map((a) => [a.slug, a]));
  const unknown = wanted.filter((s) => !bySlug.has(s));
  if (unknown.length > 0) throw err('Tiện ích không hợp lệ', 422, 'AMENITY_UNKNOWN');
  const disabled = found.filter((a) => a.status !== 'ACTIVE');
  if (disabled.length > 0) {
    throw err(`Tiện ích đã ngừng trong danh mục: ${disabled.map((a) => a.name).join(', ')}`, 422, 'AMENITY_DISABLED');
  }

  await tx.gymAmenity.deleteMany({ where: { gymId, amenity: { source: 'SYSTEM' } } });
  if (found.length > 0) {
    await tx.gymAmenity.createMany({ data: found.map((a) => ({ gymId, amenityId: a.id })), skipDuplicates: true });
  }
  await syncFacilitiesMirrorTx(tx, gymId);
}
