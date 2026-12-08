/**
 * 14B.6 (PG-B2) — who may review a gym: someone who holds or held a membership usable there. ACTIVE (current
 * member) and EXPIRED (used to be one) count; a CANCELLED or never-paid one does not — gym-service's
 * NOT_A_MEMBER rule, which web's GymReviewsSection mirrors.
 *
 * Membership is brand-level: a pass bought at ANY branch of the same brand works at every branch (check-in, review,
 * report-an-issue), so a row matches when it was bought at this gym OR its `brandId` (GET /me/gym-memberships) equals
 * the viewed gym's brand. A gym with no brand only matches passes bought there. The server decides; this just hides a
 * form the server would refuse.
 */
function rowsOf(memberships: unknown): any[] {
  return Array.isArray(memberships) ? memberships : ((memberships as any)?.data ?? []);
}

function usableAt(m: any, gymId: string, gymBrandId?: string | null): boolean {
  return m?.gymId === gymId || (!!gymBrandId && m?.brandId === gymBrandId);
}

export function canReviewGym(memberships: unknown, gymId: string, gymBrandId?: string | null): boolean {
  return rowsOf(memberships).some((m) => usableAt(m, gymId, gymBrandId) && (m.status === "ACTIVE" || m.status === "EXPIRED"));
}

/** Report an issue (complaint): ACTIVE, or EXPIRED within 30 days — gym-service complaintService.submitAsMember. */
export function canReportAtGym(memberships: unknown, gymId: string, gymBrandId?: string | null, now: Date = new Date()): boolean {
  return rowsOf(memberships).some((m) => {
    if (!usableAt(m, gymId, gymBrandId)) return false;
    if (m.status === "ACTIVE") return true;
    if (m.status !== "EXPIRED" || !m.endDate) return false;
    const end = Date.parse(m.endDate);
    return Number.isFinite(end) && (now.getTime() - end) / 86_400_000 <= 30;
  });
}
