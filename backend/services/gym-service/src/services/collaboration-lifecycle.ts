import type { CollaborationStatus } from '../generated/prisma';

/**
 * B44 — một trạng thái tường minh, SUY RA cho thỏa thuận cộng tác, để client không bao giờ phải suy từ
 * `terminationInitiatedAt` / `effectiveAt`. Enum `status` đã lưu KHÔNG đổi (thỏa thuận đang trong thời gian báo trước
 * vẫn là `ACCEPTED` trong database và với mọi client cũ):
 *
 *   PENDING / COUNTERED / REJECTED / EXPIRED / TERMINATED  - giống `status`
 *   ACTIVE        - ACCEPTED, chưa bắt đầu chấm dứt
 *   TERMINATING   - ACCEPTED, đã bắt đầu chấm dứt (thời gian báo trước): từ chối hợp đồng MỚI ngay từ đầu, hợp đồng đang chạy giữ snapshot; kết thúc tại `terminationEffectiveAt`
 */
export type CollaborationLifecycle = 'PENDING' | 'COUNTERED' | 'ACTIVE' | 'TERMINATING' | 'REJECTED' | 'EXPIRED' | 'TERMINATED';

export function collaborationLifecycleOf(row: {
  status: CollaborationStatus;
  terminationInitiatedAt?: Date | null;
  effectiveAt?: Date | null;
}): CollaborationLifecycle {
  if (row.status !== 'ACCEPTED') return row.status;
  return row.terminationInitiatedAt || row.effectiveAt ? 'TERMINATING' : 'ACTIVE';
}

/** Thêm `lifecycle` và `terminationEffectiveAt` (ngày hết thời gian báo trước; null trừ khi TERMINATING). */
export function withCollaborationLifecycle<T extends { status: CollaborationStatus; terminationInitiatedAt?: Date | null; effectiveAt?: Date | null }>(
  row: T,
): T & { lifecycle: CollaborationLifecycle; terminationEffectiveAt: Date | null } {
  const lifecycle = collaborationLifecycleOf(row);
  return { ...row, lifecycle, terminationEffectiveAt: lifecycle === 'TERMINATING' ? (row.effectiveAt ?? null) : null };
}
