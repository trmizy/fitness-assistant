/**
 * Có người thực sự bước vào chi nhánh này được không? APPROVED, hoặc SUSPENDED bởi admin (biện pháp chỉ trên nền tảng:
 * gym thật vẫn
 * hoạt động, nên hội viên có gói đang chạy vẫn check-in được — quyết định của chủ dự án 15/11 4a) — cả hai trường hợp
 * chỉ khi chi nhánh
 * đang vận hành ở trạng thái OPEN. DRAFT / PENDING_REVIEW / REJECTED thì không bao giờ.
 */
export function isGymAcceptingCheckin(gymStatus: string, operationalStatus: string): boolean {
  return (gymStatus === 'APPROVED' || gymStatus === 'SUSPENDED') && operationalStatus === 'OPEN';
}

/**
 * MỘT quy tắc duy nhất cho "lúc này có ai được check-in vật lý tại chi nhánh này không": chi nhánh phải APPROVED (hoặc
 * admin-SUSPENDED,
 * xem trên) và đang vận hành OPEN (Money-flow 2.5 + Vòng 4 / C3). Dùng chung cho đường hội viên (checkin.service.ts) và
 * đường PT
 * (pt-checkin.service.ts) để hai đường không lệch nhau.
 *
 * Cố ý KHÔNG xét việc partner bị tạm khóa: gói đang chạy của partner bị tạm khóa "chạy tới khi hết hạn" (doc của
 * partner-guard.service.ts),
 * kể cả việc bước vào cửa. Vì vậy hai đường đối xử partner bị tạm khóa giống hệt nhau.
 */
export function assertGymOpenForCheckin(gymStatus: string, operationalStatus: string): void {
  if (!isGymAcceptingCheckin(gymStatus, operationalStatus)) {
    throw Object.assign(new Error('GYM_NOT_ACTIVE'), { status: 409 });
  }
}
