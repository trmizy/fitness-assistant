import { prisma } from '../repositories/prisma';

/**
 * N15C-08 — điều CHỦ / QUẢN LÝ của chi nhánh thấy về một lần admin khóa: lý do admin đã gõ và thời điểm. Lý do chỉ nằm
 * trên dòng PartnerAuditLog do gymAdminLifecycleService ghi (action GYM_ADMIN_STATUS_CHANGED, metadata.lifecycleAction
 * SUSPEND); bảng gyms không có cột như vậy nên đọc ở đây (không đổi schema). Lần khóa trước khi có dòng audit đó thì
 * không có dòng -> lý do null (UI hiện trạng thái không kèm lý do).
 */
export interface AdminSuspensionInfo {
  reason: string | null;
  at: string;
}

/** gymId -> lần SUSPEND mới nhất của chi nhánh đó. Chỉ truyền các chi nhánh đang SUSPENDED (một LIFT_SUSPENSION sau đó làm dòng cũ không còn liên quan). */
export async function adminSuspensionInfoFor(gymIds: string[]): Promise<Map<string, AdminSuspensionInfo>> {
  const out = new Map<string, AdminSuspensionInfo>();
  if (gymIds.length === 0) return out;
  const rows = await prisma.$queryRaw<Array<{ gym_id: string; reason: string | null; created_at: Date }>>`
    SELECT DISTINCT ON (metadata->>'gymId') metadata->>'gymId' AS gym_id, reason, created_at
    FROM partner_audit_logs
    WHERE action = 'GYM_ADMIN_STATUS_CHANGED'::"PartnerAuditAction"
      AND metadata->>'lifecycleAction' = 'SUSPEND'
      AND metadata->>'gymId' = ANY(${gymIds}::text[])
    ORDER BY metadata->>'gymId', created_at DESC`;
  for (const r of rows) out.set(r.gym_id, { reason: r.reason, at: new Date(r.created_at).toISOString() });
  return out;
}

/** Adds adminSuspensionReason / adminSuspendedAt to every SUSPENDED row (other rows untouched). */
export async function withAdminSuspension<T extends { id: string; status?: string }>(rows: T[]): Promise<Array<T & { adminSuspensionReason?: string | null; adminSuspendedAt?: string | null }>> {
  const suspended = rows.filter((r) => r.status === 'SUSPENDED').map((r) => r.id);
  if (suspended.length === 0) return rows;
  const info = await adminSuspensionInfoFor(suspended);
  return rows.map((r) => {
    if (r.status !== 'SUSPENDED') return r;
    const i = info.get(r.id);
    return { ...r, adminSuspensionReason: i?.reason ?? null, adminSuspendedAt: i?.at ?? null };
  });
}
