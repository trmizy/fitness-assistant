import { logger } from "@gym-coach/shared";
import { prisma } from "../repositories/prisma";
import { trainingCycleService } from "./training-cycle.service";
import { cycleThresholds } from "../config/cycle-thresholds.config";
import { createPersistentNotification } from "../clients/notification.client";

/**
 * AI Nutrition Cycle Engine (Gymini) Phase 3 — tín hiệu đánh giá lại theo InBody
 * (spec §X/§XXI, Production Hardening report §10/§16.2 — "khoảng trống giá trị sản phẩm
 * lớn nhất còn lại"). Được gọi (fire-and-forget từ phía caller) sau khi một bản ghi
 * InBody mới được ghi, từ user-service.
 *
 * Ràng buộc thiết kế mà file này tồn tại để thỏa: "số đo InBody mới -> đánh giá có cần
 * đánh giá lại không -> tạo một tín hiệu REVIEW -> không bao giờ tự đổi calo -> đòi
 * xác nhận" — đạt được bằng dùng lại NGUYÊN pipeline evaluateCycle() có sẵn thay vì
 * bịa đường quyết định thứ hai: evaluateCycle vốn chỉ ĐỀ XUẤT (nutrition-decision.engine.ts /
 * cycle-decision.engine.ts là nơi quyết định duy nhất, và mọi đề xuất đã đòi một hành động
 * accept/reject/PT tường minh trước khi áp dụng — xem workflow PT trong báo cáo Phase 2).
 * Việc DUY NHẤT của file này là TRIGGER và cổng chống SPAM, không bao giờ là quyết định.
 *
 * Ba lớp an toàn chống spam:
 *   1. Cổng chi phí/tần suất (file này): không bao giờ tự kích hoạt thường hơn
 *      `plateauWindowWeeks` (cùng cửa sổ mà engine dinh dưỡng đã đòi trước khi cân nhắc
 *      đề xuất đổi — dùng lại con số đó thay vì bịa con số mới) tính từ lúc cycle bắt
 *      đầu hoặc assessment gần nhất, lấy mốc nào muộn hơn. Người dùng đồng bộ InBody hằng
 *      ngày KHÔNG nhận một lần đánh giá dùng LLM mỗi ngày.
 *   2. Chỉ thông báo khi có hành động được (file này): các engine của evaluateCycle đã tự
 *      chặn theo độ đủ/chất lượng dữ liệu — nếu kết quả là KEEP/INSUFFICIENT_DATA no-op
 *      thuần ở cả phía tập luyện và dinh dưỡng thì không gửi thông báo nào (quy tắc "không
 *      spam" của spec) — assessment vẫn được ghi (là lịch sử/audit thật), chỉ là không
 *      làm phiền người dùng. Một dòng CHƯA-`COMPLETED` (vẫn `PENDING` — hoặc một race đồng thời
 *      thật, xem #3, hoặc một evaluate() thủ công đang chạy dở) không bao giờ bị coi là có
 *      hành động chỉ vì các field quyết định null của nó không khớp tập không-hành-động —
 *      một assessment chưa xong không phải "không có quyết định", mà là "chưa có quyết định".
 *   3. Claim thông báo-một-lần nguyên tử (file này): hai lần ghi InBody gần như đồng thời
 *      (vd bấm đúp) có thể cùng qua cổng #1 trước khi lần đánh giá nền nào tạo được dòng
 *      CycleAssessment. create()+bắt P2002 của evaluateCycle đã khử trùng chính ASSESSMENT,
 *      nhưng không có claim này cả hai caller vẫn có thể độc lập quyết định "có hành động"
 *      và mỗi bên gửi một thông báo cho cùng assessment. Claim là một UPDATE có điều kiện
 *      ở DB, không phải khóa trong bộ nhớ — service này có thể chạy nhiều instance không
 *      trạng thái (Lambda), không có bộ nhớ chung.
 */

const NON_ACTIONABLE_TRAINING_DECISIONS = new Set(["KEEP", "INSUFFICIENT_DATA"]);
const NON_ACTIONABLE_NUTRITION_DECISIONS = new Set(["KEEP_PLAN", "REQUEST_MORE_DATA", null, undefined]);

// Điểm chèn có thể sửa cho test (cùng mẫu với nutritionBootstrapDeps trong
// nutrition-onboarding-bootstrap.service.ts — import có tên của ESM không gán lại được, nên
// test thay method trên object này). Chỉ các lời gọi chậm/chạm cross-service được tách:
// evaluateCycle có thể gọi /ai/assess-cycle dùng LLM của ai-service, và
// createPersistentNotification là một lần ghi HTTP cross-service thật vào user-service. Các lần
// đọc DB cùng service thường (getActiveCycle, prisma.cycleAssessment.findFirst) vẫn gọi
// trực tiếp, đúng quy ước có sẵn.
export const inbodyReassessmentDeps = {
  evaluateCycle: (cycleId: string, userId: string) => trainingCycleService.evaluateCycle(cycleId, userId),
  createPersistentNotification,
  // Claim thông báo-một-lần nguyên tử (raw SQL: cột này có trước lần `prisma generate`
  // bị kẹt do Windows-EPERM cho thay đổi schema này, cùng cách xử lý đã dùng ở
  // nutrition.repository.ts). Chỉ trả true cho MỘT caller mà UPDATE của nó thật sự đổi một dòng.
  claimNotification: async (assessmentId: string): Promise<boolean> => {
    const affected = await prisma.$executeRaw`
      UPDATE cycle_assessments
      SET notified_for_reassessment_at = NOW()
      WHERE id = ${assessmentId} AND notified_for_reassessment_at IS NULL
    `;
    return affected === 1;
  },
};

export type ReassessmentTriggerResult =
  | { triggered: false; reason: "NO_ACTIVE_CYCLE" | "ASSESSMENT_ALREADY_PENDING" | "TOO_SOON_SINCE_LAST_REVIEW" }
  | { triggered: true; cycleId: string };

// Phase E (docs/agentic-fitness/01_NUTRITION_AGENT_TOOLS_PLAN.md,
// "đánh giá cycle theo lịch/tự động") — cổng cooldown/chỉ-khi-có-hành-động/claim-nguyên-tử
// của file này chính là thứ một sweep định kỳ cũng cần, nên cycle-evaluation-sweep.service.ts
// gọi CÙNG các hàm bên dưới với trigger="SCHEDULED" thay vì nhân đôi logic chặn. Thứ duy nhất
// khác theo trigger là lời lẽ của thông báo — không bao giờ được nói "dựa trên InBody mới nhất"
// khi nguyên nhân thật của lần đánh giá là một sweep theo lịch, không phải bản ghi InBody mới.
export type ReassessmentTrigger = "INBODY" | "SCHEDULED";

/**
 * Chặn nhanh, chỉ đồng bộ — an toàn để await trực tiếp từ một HTTP handler (hàm này không
 * gọi LLM). Lần đánh giá thật (có thể chậm, dùng LLM) được kích hoạt tách rời, không bao giờ
 * được await ở đây.
 */
export async function maybeAutoTriggerInBodyReassessment(
  userId: string,
  trigger: ReassessmentTrigger = "INBODY",
): Promise<ReassessmentTriggerResult> {
  let activeCycle: Awaited<ReturnType<typeof trainingCycleService.getActiveCycle>> | null = null;
  try {
    activeCycle = await trainingCycleService.getActiveCycle(userId);
  } catch (err: any) {
    if (err?.status === 404) return { triggered: false, reason: "NO_ACTIVE_CYCLE" };
    throw err;
  }
  const cycle = activeCycle.cycle;

  const lastAssessment = await prisma.cycleAssessment.findFirst({
    where: { cycleId: cycle.id },
    orderBy: { assessmentVersion: "desc" },
  });
  if (lastAssessment?.status === "PENDING") {
    return { triggered: false, reason: "ASSESSMENT_ALREADY_PENDING" };
  }

  const referenceDate = lastAssessment?.createdAt ?? cycle.startDate;
  const cooldownDays = cycleThresholds.assessment.plateauWindowWeeks * 7;
  const daysSinceReference = Math.floor((Date.now() - referenceDate.getTime()) / 86_400_000);
  if (daysSinceReference < cooldownDays) {
    return { triggered: false, reason: "TOO_SOON_SINCE_LAST_REVIEW" };
  }

  // Cố ý tách rời — evaluateCycle có thể gọi LLM (timeout cấu hình tới ~90 giây) và hàm
  // này phải trả về ngay để request tạo InBody (hoặc lượt sweep theo lịch) đã kích hoạt nó
  // không bao giờ bị chậm đi.
  void runReassessmentAndNotify(cycle.id, userId, trigger).catch((err) => {
    logger.warn({ err: (err as Error).message, userId, cycleId: cycle.id }, "[inbody-reassessment] background evaluation failed");
  });

  return { triggered: true, cycleId: cycle.id };
}

// Được export (không gọi từ ngoài trong code production — maybeAutoTrigger... ở trên là
// caller thật duy nhất, luôn tách rời) thuần để test có thể `await` quyết định thông báo có/
// không hành động trực tiếp thay vì đua với một promise nền fire-and-forget.
export async function runReassessmentAndNotify(cycleId: string, userId: string, trigger: ReassessmentTrigger = "INBODY"): Promise<void> {
  const assessment = await inbodyReassessmentDeps.evaluateCycle(cycleId, userId);

  // Cổng #2, phần một: một assessment chưa tính xong (vẫn PENDING — hoặc nhánh "đã
  // pending, trả dòng sẵn có" của chính evaluateCycle, hoặc bên thua trong một race
  // create()+bắt P2002 đồng thời, xem runVersionedAssessment) có các field quyết định null.
  // Null không bao giờ được đọc là "có hành động" chỉ vì nó không đúng nghĩa đen là
  // KEEP/KEEP_PLAN.
  if ((assessment as any).status !== "COMPLETED") {
    logger.info(
      { userId, cycleId, status: (assessment as any).status, assessmentId: (assessment as any).id },
      "[inbody-reassessment] evaluation not yet COMPLETED (concurrent race or already in flight) — not notifying",
    );
    return;
  }

  const trainingActionable = !NON_ACTIONABLE_TRAINING_DECISIONS.has((assessment as any).decision ?? "");
  const nutritionActionable = !NON_ACTIONABLE_NUTRITION_DECISIONS.has((assessment as any).nutritionDecision ?? null);
  if (!trainingActionable && !nutritionActionable) {
    logger.info(
      { userId, cycleId, decision: (assessment as any).decision, nutritionDecision: (assessment as any).nutritionDecision },
      "[inbody-reassessment] auto-triggered evaluation produced no actionable result — not notifying (no spam)",
    );
    return;
  }

  // Cổng #3: claim thông báo-một-lần nguyên tử. Chỉ caller thật sự thắng UPDATE có điều
  // kiện này mới gửi thông báo — một caller thứ hai đồng thời chạm cùng assessment
  // COMPLETED+có-hành-động đó (vd lần evaluateCycle của nó resolve về cùng dòng đã khử trùng
  // P2002) nhận `false` và lặng lẽ no-op.
  const claimed = await inbodyReassessmentDeps.claimNotification((assessment as any).id);
  if (!claimed) {
    logger.info(
      { userId, cycleId, assessmentId: (assessment as any).id },
      "[inbody-reassessment] notification already claimed by a concurrent caller — not sending a duplicate",
    );
    return;
  }

  await inbodyReassessmentDeps.createPersistentNotification({
    userId,
    text: trigger === "SCHEDULED"
      ? "Gymini vừa đánh giá định kỳ chu kỳ tập của bạn. Xem đề xuất ngay."
      : "Gymini vừa đánh giá lại kế hoạch của bạn dựa trên chỉ số InBody mới nhất. Xem đề xuất ngay.",
    eventType: "CYCLE_REASSESSMENT_READY",
    entityId: cycleId,
    link: "/client/workout",
  });
}
