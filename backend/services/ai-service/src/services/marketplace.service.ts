import { randomUUID } from "crypto";
import { logger } from "@gym-coach/shared";
import { prisma } from "../repositories/conversation.repository";
import { PlanStatus, Prisma } from "../generated/prisma";
import { ApiError } from "../errors/api-error";
import { hasCompletedCycleForPlan, validateMarketplaceSchedulesMappable } from "../clients/fitness.client";
import { paymentClient } from "../clients/payment.client";
import { requestService } from "../clients/service-lambda.client";
import { computePlanQualityScore, type PlanReviewLike } from "./plan-quality-scorer";
import { planImprovementService } from "./plan-improvement.service";
import { analyzePlanContent, type PlanContentLike } from "./plan-content-analyzer";
import { findSimilarPlans, type SimilarityCandidate } from "./plan-similarity";
import { planModerationAnalysisService } from "./plan-moderation-analysis.service";
import { fetchPtMarketplaceEligibility, fetchUserGoalAndLevel } from "../clients/user.client";
import { PLATFORM_RATE } from "./platform-rate";
import { NOT_ACTIVATABLE } from "./personalized-service.service";

/**
 * Câu trả lời "không" dứt khoát của activatePackagePurchase: purchase đã PAID bằng một giao dịch KHÁC, nên khoản này không
 * kích hoạt được gì. Route nội bộ trả 409 { error: { code: "NOT_ACTIVATABLE" } } và payment-service hoàn đủ cho client
 * (cùng hợp đồng với đơn Personalized Service). Cố ý không phải ApiError, để không lọt ra error handler công khai.
 */
export class PackagePurchaseNotActivatableError extends Error {
  readonly code = NOT_ACTIVATABLE;
  constructor(readonly currentStatus: string) {
    super(`Package purchase cannot be activated by this payment (status ${currentStatus})`);
    this.name = "PackagePurchaseNotActivatableError";
  }
}

/**
 * Điểm chèn cho test, cùng lý do với coachDeps trong coach.service.ts của fitness-service: binding import có tên
 * không gán lại được từ test (thuộc tính namespace ESM chỉ có getter), nên dùng object thường có thể ghi đè này để
 * marketplace-phase8.integration.test.ts giả lập các lời gọi liên service (điều kiện PT, kiểm tra schedule map được).
 */
export const marketplaceDeps = {
  hasCompletedCycleForPlan,
  fetchPtMarketplaceEligibility,
  validateMarketplaceSchedulesMappable,
  checkout: paymentClient.checkout,
  getTransaction: paymentClient.getTransaction,
};

// §XLIV: không bao giờ lộ id nội bộ làm tiêu đề hiển thị của listing. Một số listing cũ (dòng WorkoutPlan test/seed
// được publish mà chưa ai đặt tiêu đề) có `title = "Listing <uuid>"`; hàm này suy ra tiêu đề có nghĩa từ dữ liệu
// của chính plan (ví dụ "Tăng cơ • 8 tuần • 4 buổi/tuần"). Áp lúc đọc (browse/detail/mine), không ghi đè dòng đã
// lưu nên không cần migration; publisher tự đặt tên "Listing ABC" thật thì giữ nguyên.
const GOAL_LABEL_VI: Record<string, string> = {
  WEIGHT_LOSS: "Giảm mỡ",
  MUSCLE_GAIN: "Tăng cơ",
  MAINTENANCE: "Duy trì vóc dáng",
  ATHLETIC_PERFORMANCE: "Hiệu suất thể thao",
  RECOMPOSITION: "Giảm mỡ + tăng cơ",
};
const PLACEHOLDER_TITLE_RE = /^Listing [0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function deriveDisplayTitle(item: { title: string; goal: string; sourcePlan?: { daysPerWeek?: number; duration?: number } | null }): string {
  if (!PLACEHOLDER_TITLE_RE.test(item.title)) return item.title;
  const parts: string[] = [];
  parts.push(GOAL_LABEL_VI[item.goal] ?? item.goal);
  if (item.sourcePlan?.duration) parts.push(`${item.sourcePlan.duration} tuần`);
  if (item.sourcePlan?.daysPerWeek) parts.push(`${item.sourcePlan.daysPerWeek} buổi/tuần`);
  return parts.join(" • ");
}

// Lỗi gốc của "Apply -> 500": listing từng được publish/duyệt với weeklySchedule có ngày KHÔNG có bài tập (dòng
// WorkoutPlan test/seed còn sót, hoặc plan bỏ dở khi đang sinh). fitness-service từ chối đúng lúc người dùng Apply
// ("each day must have at least one exercise"), khi đó listing đã live nhưng không dùng được (audit thực: 86/112 listing
// APPROVED bị ảnh hưởng). Sửa tại nguồn: predicate này chặn publishPlan/republishVersion (plan không vào hàng đợi duyệt
// với nội dung vô dụng) và lọc browse() (listing hỏng có sẵn, chưa từng adopt được, thôi hiển thị nhưng không xoá dòng,
// không migration phá huỷ).
function isWeeklyScheduleAdoptable(plan: any): boolean {
  const weeklySchedule = plan?.weeklySchedule;
  if (!Array.isArray(weeklySchedule) || weeklySchedule.length === 0) return false;
  return weeklySchedule.every(
    (day: any) => Array.isArray(day?.exercises) && day.exercises.length > 0,
  );
}

/**
 * Cổng thứ hai, ngoài kiểm tra cấu trúc của isWeeklyScheduleAdoptable: một ngày có bài tập vẫn có thể không adopt được
 * nếu tên bài tập không khớp danh mục bài tập thật của fitness-service, ví dụ nội dung fixture E2E còn sót ("Fixture
 * Exercise 1", ngày "Full body" không có bài tập thật...), importAiPlanToSchedule từ chối lúc apply với "Unable to
 * map AI exercises to exercise master". Tìm thấy khi test luồng marketplace trực tiếp; cùng cách "sửa tại nguồn, lọc
 * browse(), không migration phá huỷ". Một lời gọi liên service theo lô cho cả pool ứng viên (không gọi từng listing);
 * fail open (giữ nguyên tất cả) nếu không gọi được fitness-service.
 */
async function filterExerciseCatalogMappable<T extends { id: string; sourcePlan: { plan: any } }>(
  items: T[],
): Promise<T[]> {
  if (items.length === 0) return items;
  const mappableIds = await marketplaceDeps.validateMarketplaceSchedulesMappable(
    items.map((item) => ({ listingId: item.id, weeklySchedule: item.sourcePlan.plan?.weeklySchedule })),
  );
  return items.filter((item) => mappableIds.has(item.id));
}

/**
 * "Dòng version" của một listing: mọi dòng PublishedPlan nối với nhau qua previousVersionId (kể cả nhánh), gồm chính nó.
 * Gói bán và quyền đã mua tính theo CẢ DÒNG: republish tạo dòng mới không có gói riêng, xét theo từng id thì bản mới của
 * plan trả phí thành miễn phí và người đã mua mất quyền. Trả về hàm tra cứu để một lần đọc dùng cho nhiều listing.
 */
async function loadVersionFamilies(db: Prisma.TransactionClient = prisma) {
  const links = await db.publishedPlan.findMany({
    where: { previousVersionId: { not: null } },
    select: { id: true, previousVersionId: true },
  });
  const neighbours = new Map<string, string[]>();
  const connect = (a: string, b: string) => neighbours.set(a, [...(neighbours.get(a) ?? []), b]);
  for (const link of links) {
    connect(link.id, link.previousVersionId!);
    connect(link.previousVersionId!, link.id);
  }
  return (id: string): string[] => {
    const seen = new Set([id]);
    // Set được duyệt cả phần tử thêm vào trong lúc lặp, nên đây là BFS.
    for (const current of seen) for (const next of neighbours.get(current) ?? []) seen.add(next);
    return [...seen];
  };
}

// Gắn gói đang bán của cả dòng version vào từng listing, để web/mobile thấy giá trên mọi version.
async function withFamilyPackages<T extends { id: string }>(listings: T[]) {
  const familyOf = await loadVersionFamilies();
  const families = new Map(listings.map((l) => [l.id, new Set(familyOf(l.id))]));
  const packages = await prisma.trainingPackage.findMany({
    where: { status: "ACTIVE", publishedPlanId: { in: [...families.values()].flatMap((f) => [...f]) } },
    select: { id: true, name: true, price: true, publishedPlanId: true },
    orderBy: { createdAt: "asc" },
  });
  return listings.map((l) => ({
    ...l,
    packages: packages
      .filter((p) => families.get(l.id)!.has(p.publishedPlanId))
      .map(({ id, name, price }) => ({ id, name, price })),
  }));
}

/**
 * Xoá một listing. Nếu dòng còn version khác thì trước đó chuyển gói (kèm purchase) sang một version còn lại (ưu tiên bản
 * APPROVED mới nhất) và nối lại chuỗi: nếu không, cascade xoá cả gói lẫn đơn đã trả và các bản còn lại thành miễn phí.
 */
async function deleteListingVersion(tx: Prisma.TransactionClient, id: string) {
  const familyOf = await loadVersionFamilies(tx);
  const survivors = await tx.publishedPlan.findMany({
    where: { id: { in: familyOf(id).filter((other) => other !== id) } },
    select: { id: true, previousVersionId: true, moderationStatus: true },
    orderBy: [{ version: "desc" }, { createdAt: "desc" }],
  });
  const heir = survivors.find((v) => v.moderationStatus === "APPROVED") ?? survivors[0];
  if (heir) {
    await tx.trainingPackage.updateMany({ where: { publishedPlanId: id }, data: { publishedPlanId: heir.id } });

    const removed = await tx.publishedPlan.findUniqueOrThrow({ where: { id }, select: { previousVersionId: true } });
    const children = survivors.filter((v) => v.previousVersionId === id).map((v) => v.id);
    const parentId = survivors.find((v) => v.id === removed.previousVersionId)?.id;
    // Xoá bản gốc (không còn cha): con cũ nhất thành gốc, các con khác trỏ về nó.
    const newParentId = parentId ?? children.pop() ?? null;
    if (!parentId && newParentId) {
      await tx.publishedPlan.update({ where: { id: newParentId }, data: { previousVersionId: null } });
    }
    if (children.length > 0) {
      await tx.publishedPlan.updateMany({ where: { id: { in: children } }, data: { previousVersionId: newParentId } });
    }
  }
  await tx.publishedPlan.delete({ where: { id } });
}

/**
 * Rút một listing (publisher rút, hoặc admin xoá). Đã có đơn mua (kể cả đang chờ thanh toán) và không còn version APPROVED nào khác để người
 * mua dùng thì KHÔNG xoá: ẩn cả dòng khỏi chợ (withdrawnAt) và gỡ bán gói; đơn mua giữ nguyên, người đã mua vẫn áp được.
 * Còn lại thì xoá như thường.
 */
async function withdrawListing(id: string): Promise<{ hidden: boolean }> {
  return prisma.$transaction(async (tx) => {
    const family = (await loadVersionFamilies(tx))(id);
    // Khoá các gói của dòng: đơn mua đang được tạo cùng lúc phải xong trước khi đếm, hoặc chờ tới sau quyết định này.
    await tx.$queryRaw`SELECT id FROM training_packages WHERE published_plan_id IN (${Prisma.join(family)}) FOR UPDATE`;
    const purchases = await tx.trainingPackagePurchase.count({ where: { package: { publishedPlanId: { in: family } } } });
    const otherLive = await tx.publishedPlan.count({
      where: { id: { in: family, not: id }, moderationStatus: "APPROVED", withdrawnAt: null },
    });
    if (purchases > 0 && otherLive === 0) {
      await tx.publishedPlan.updateMany({ where: { id: { in: family }, withdrawnAt: null }, data: { withdrawnAt: new Date() } });
      await tx.trainingPackage.updateMany({ where: { publishedPlanId: { in: family }, status: "ACTIVE" }, data: { status: "ARCHIVED" } });
      return { hidden: true };
    }
    await deleteListingVersion(tx, id);
    return { hidden: false };
  });
}

// Mọi version thuộc các dòng mà người này đã trả tiền (listing đã rút chỉ còn hiện với họ).
async function purchasedListingIds(buyerId: string): Promise<Set<string>> {
  const rows = await prisma.trainingPackagePurchase.findMany({
    where: { buyerId, status: "PAID" },
    select: { package: { select: { publishedPlanId: true } } },
  });
  if (rows.length === 0) return new Set();
  const familyOf = await loadVersionFamilies();
  return new Set(rows.flatMap((r) => familyOf(r.package.publishedPlanId)));
}

// Chỉ tài khoản Personal Trainer đã được duyệt (kiểm qua user-service) mới được đăng bán gói trả phí; không thì 403.
async function assertApprovedPtSeller(sellerId: string) {
  const eligibility = await marketplaceDeps.fetchPtMarketplaceEligibility(sellerId);
  if (!eligibility?.isApprovedPt) {
    throw new ApiError(
      "TRAINING_PACKAGE_FORBIDDEN",
      "Only approved Personal Trainer accounts can publish paid training plans",
      403,
    );
  }
  return eligibility;
}

// Lấy thông điệp lỗi từ response của service hạ nguồn để chuyển lại cho client; không có thì dùng `fallback`.
function downstreamMessage(error: unknown, fallback: string) {
  // Lỗi HTTP (local) và lỗi Lambda invoke (AWS) cùng có response.data; chỉ lỗi HTTP mới là AxiosError.
  const body = (error as { response?: { data?: any } } | null)?.response?.data;
  return body?.error?.message ?? body?.error ?? body?.message ?? fallback;
}

/**
 * Tính lại và lưu điểm chất lượng xác định của listing, gọi sau mỗi lần có review mới. Không dính AI; chỉ là
 * tổng hợp theo luật (Phase 8).
 */
async function recomputeQualityScore(publishedPlanId: string) {
  const reviews = await prisma.planReview.findMany({ where: { publishedPlanId } });
  const result = computePlanQualityScore(reviews as unknown as PlanReviewLike[]);
  await prisma.publishedPlan.update({
    where: { id: publishedPlanId },
    data: { qualityScore: result.qualityScore, qualityScoreComputedAt: new Date() },
  });
  return result;
}

function exerciseIdsOf(planContent: unknown): Set<string> {
  const schedule = (planContent as any)?.weeklySchedule;
  if (!Array.isArray(schedule)) return new Set();
  const ids = schedule.flatMap((day: any) => (Array.isArray(day?.exercises) ? day.exercises.map((ex: any) => ex.exerciseId) : []));
  return new Set(ids.filter(Boolean));
}

function daySummariesOf(planContent: unknown): string[] {
  const schedule = (planContent as any)?.weeklySchedule;
  if (!Array.isArray(schedule)) return [];
  return schedule.slice(0, 7).map((day: any) => {
    const exNames = Array.isArray(day.exercises) ? day.exercises.map((ex: any) => `${ex.name} (${ex.sets}x${ex.reps})`).join(", ") : "";
    return `${day.day}: ${exNames}`;
  });
}

/**
 * Chạy tự động ngay sau khi plan được gửi (publishPlan / republishVersion), TRƯỚC khi admin thấy: phân tích nội
 * dung xác định + kiểm tra trùng lặp xác định + diễn giải bằng AI, lưu thành dòng PlanModerationAnalysis. Không bao
 * giờ đổi moderationStatus; chỉ là báo cáo đính kèm cho admin đọc (reviewAction vẫn là nơi duy nhất duyệt/từ chối).
 * Lỗi ở đây không được chặn publish/republish: thiếu phân tích thì admin duyệt mà không có nó, cùng mức chịu lỗi
 * với các lần ghi audit best-effort khác trong codebase.
 */
async function runModerationAnalysis(publishedPlanId: string, publisherId: string, title: string, goal: string, sourcePlanId: string) {
  try {
    const plan = await prisma.workoutPlan.findUnique({ where: { id: sourcePlanId } });
    const planContent = (plan?.plan ?? {}) as unknown as PlanContentLike;

    const { computedStats, ruleFlags } = analyzePlanContent(planContent);

    const targetExerciseIds = exerciseIdsOf(plan?.plan);
    const candidateListings = await prisma.publishedPlan.findMany({
      where: {
        id: { not: publishedPlanId },
        moderationStatus: { in: ["SUBMITTED", "APPROVED"] },
        withdrawnAt: null,
        goal,
      },
      select: { id: true, title: true, sourcePlan: { select: { daysPerWeek: true, plan: true } } },
      take: 50,
    });
    const candidates: SimilarityCandidate[] = candidateListings.map((c) => ({
      publishedPlanId: c.id,
      title: c.title,
      exerciseIds: exerciseIdsOf(c.sourcePlan?.plan),
      daysPerWeek: c.sourcePlan?.daysPerWeek ?? 0,
      goal,
    }));
    const similarListings = findSimilarPlans(
      { exerciseIds: targetExerciseIds, daysPerWeek: computedStats.daysPerWeek, goal },
      candidates,
    );

    const aiResult = await planModerationAnalysisService.analyze({
      userId: publisherId,
      planTitle: title,
      planGoal: goal,
      computedStats,
      ruleFlags,
      similarListings: similarListings.map((s) => ({ title: s.title, similarityScore: s.similarityScore })),
      daySummaries: daySummariesOf(plan?.plan),
    });

    await prisma.planModerationAnalysis.create({
      data: {
        publishedPlanId,
        computedStats: computedStats as any,
        ruleFlags: ruleFlags as any,
        similarListings: similarListings as any,
        aiConcerns: aiResult.concerns as any,
        aiConfidenceScore: aiResult.confidenceScore,
        aiRecommendation: aiResult.recommendation,
        explanationForAdmin: aiResult.explanationForAdmin,
        usedFallback: aiResult.usedFallback,
      },
    });
  } catch (err) {
    logger.error({ err, publishedPlanId }, "[marketplace] moderation analysis failed (non-blocking)");
  }
}

/**
 * Lọc dòng version cho người xem. Hàng từ truy vấn đệ quy là snake_case (moderation_status), hàng từ Prisma là camelCase
 * (moderationStatus): đọc được cả hai. Người xem không phải chủ/ADMIN chỉ thấy version đã APPROVED.
 */
export function filterVersionHistory<T extends { moderation_status?: string; moderationStatus?: string }>(rows: T[], seesAll: boolean): T[] {
  if (seesAll) return rows;
  return rows.filter((r) => (r.moderation_status ?? r.moderationStatus) === "APPROVED");
}

export const marketplaceService = {
  // Đăng plan lên marketplace. Điều kiện: plan là của chính user, đã COMPLETED, lịch có bài tập mọi ngày, chưa có
  // listing còn hiệu lực cho plan này, và chính user đã hoàn thành một training cycle trên plan. Kết quả là listing
  // SUBMITTED, chờ admin duyệt (reviewAction).
  async publishPlan(
    userId: string,
    sourcePlanId: string,
    title: string,
    description?: string,
    publisherRole?: string,
  ) {
    const plan = await prisma.workoutPlan.findUnique({
      where: { id: sourcePlanId },
    });
    if (!plan || plan.userId !== userId) {
      throw new ApiError(
        "PLAN_NOT_FOUND",
        "Workout plan not found",
        404,
      );
    }
    if (plan.status !== PlanStatus.COMPLETED) {
      throw new ApiError(
        "PUBLISHED_PLAN_INVALID_STATE",
        "Only a completed plan can be published",
        400,
      );
    }
    if (!isWeeklyScheduleAdoptable(plan.plan)) {
      throw new ApiError(
        "PUBLISHED_PLAN_INVALID_STATE",
        "This plan has one or more days with no exercises and cannot be published — add at least one exercise to every day first",
        422,
      );
    }

    // Mỗi plan nguồn chỉ có một listing còn hiệu lực (DRAFT/SUBMITTED/APPROVED).
    const existing = await prisma.publishedPlan.findFirst({
      where: {
        sourcePlanId,
        moderationStatus: { in: ["DRAFT", "SUBMITTED", "APPROVED"] },
        withdrawnAt: null,
      },
    });
    if (existing) {
      throw new ApiError(
        "PUBLISHED_PLAN_INVALID_STATE",
        "This plan has already been published",
        409,
      );
    }

    // Điều kiện của publisher: "COMPLETED" ở trên chỉ nghĩa là AI sinh plan xong, không có nghĩa ai đã tập theo plan.
    // Dùng lại đúng quy tắc đã áp cho REVIEWER (hasCompletedCycleForPlan): publisher phải thật sự hoàn thành một cycle
    // với plan trước khi chia sẻ, đối xứng với quy tắc "phải tập rồi mới được review". Áp cho mọi publisher như nhau,
    // PT hay không; publisherIsVerifiedPt chỉ là nhãn, không phải đường vòng qua kiểm tra này.
    const publisherHasTrainedIt = await marketplaceDeps.hasCompletedCycleForPlan(userId, sourcePlanId);
    if (!publisherHasTrainedIt) {
      throw new ApiError(
        "PUBLISHED_PLAN_FORBIDDEN",
        "You must complete a training cycle on this plan yourself before publishing it to the marketplace",
        403,
      );
    }

    const created = await prisma.publishedPlan.create({
      data: {
        sourcePlanId,
        publisherId: userId,
        title,
        description,
        goal: plan.goal,
        moderationStatus: "SUBMITTED",
        publishedAt: new Date(),
        publisherIsVerifiedPt: publisherRole === "PT",
      },
    });

    // Chạy trước khi admin thấy listing (xem doc của runModerationAnalysis). Có await (không fire-and-forget) để lần xem
    // đầu của admin không đua với phân tích đang chạy; ở các chỗ khác trong codebase lời gọi LLM cũng đồng bộ vì lý do
    // này (ví dụ assessCycleSafe).
    await runModerationAnalysis(created.id, userId, title, plan.goal, sourcePlanId);

    return created;
  },

  async listMine(userId: string) {
    const listings = await prisma.publishedPlan.findMany({
      where: { publisherId: userId, withdrawnAt: null },
      orderBy: { createdAt: "desc" },
      include: { sourcePlan: { select: { duration: true, daysPerWeek: true } } },
    });
    return withFamilyPackages(listings.map((l) => ({ ...l, title: deriveDisplayTitle(l) })));
  },

  // Rút listing: chỉ publisher, không kiểm trạng thái. Xoá cứng, hoặc chỉ ẩn khi đã có người mua (xem withdrawListing).
  async withdraw(id: string, userId: string) {
    const listing = await prisma.publishedPlan.findUnique({ where: { id } });
    if (!listing) {
      throw new ApiError("PUBLISHED_PLAN_NOT_FOUND", "Listing not found", 404);
    }
    if (listing.publisherId !== userId) {
      throw new ApiError(
        "PUBLISHED_PLAN_FORBIDDEN",
        "You do not own this listing",
        403,
      );
    }
    await withdrawListing(id);
  },

  // Admin xoá một listing đã APPROVED, cùng luật với publisher rút (đã có người mua thì chỉ ẩn; hoàn tiền nếu cần xử lý
  // riêng). Số lượng package/review/gợi ý/phân tích chỉ để ghi log.
  async adminDeleteApproved(id: string, adminUserId?: string) {
    const listing = await prisma.publishedPlan.findUnique({
      where: { id },
      select: {
        id: true,
        moderationStatus: true,
        title: true,
        publisherId: true,
        _count: {
          select: {
            packages: true,
            reviews: true,
            improvementSuggestions: true,
            moderationAnalyses: true,
          },
        },
      },
    });
    if (!listing) {
      throw new ApiError("PUBLISHED_PLAN_NOT_FOUND", "Listing not found", 404);
    }
    if (listing.moderationStatus !== "APPROVED") {
      throw new ApiError(
        "PUBLISHED_PLAN_INVALID_STATE",
        "Only an approved listing can be deleted from the approved marketplace queue",
        409,
      );
    }

    const { hidden } = await withdrawListing(id);
    logger.info(
      {
        adminUserId,
        publishedPlanId: id,
        hidden,
        publisherId: listing.publisherId,
        packageCount: listing._count.packages,
        reviewCount: listing._count.reviews,
        improvementSuggestionCount: listing._count.improvementSuggestions,
        moderationAnalysisCount: listing._count.moderationAnalyses,
      },
      "[marketplace] admin deleted approved listing",
    );

    return { id, title: listing.title, deleted: true, hidden };
  },

  // ── Browse + rating ──────────────────────────────────────────────────────
  async browse(params: {
    goal?: string;
    sort?: "rating" | "recent" | "quality" | "recommended";
    daysPerWeek?: number;
    durationWeeksMax?: number;
    page?: number;
    limit?: number;
    /** Id của chính người đang duyệt: để thấy lại listing đã rút mà họ đã mua, và
     * (sort="recommended") lấy mục tiêu/trình độ cho việc chấm điểm xác định (không AI). */
    viewerId?: string;
  }) {
    const page = Math.max(1, params.page ?? 1);
    const limit = Math.min(50, Math.max(1, params.limit ?? 20));

    // Ẩn một version khi đã có version MỚI hơn của cùng dòng listing được APPROVED, nếu không cả hai cùng hiện cạnh
    // nhau như hai listing trùng không liên quan. Version cũ vẫn hiện chừng nào chưa có version mới qua kiểm duyệt.
    const superseded = await prisma.publishedPlan.findMany({
      where: { moderationStatus: "APPROVED", previousVersionId: { not: null } },
      select: { previousVersionId: true },
    });
    const supersededIds = superseded.map((s) => s.previousVersionId).filter((id): id is string => !!id);

    const bought = params.viewerId ? [...(await purchasedListingIds(params.viewerId))] : [];
    const where = {
      moderationStatus: "APPROVED" as const,
      OR: [{ withdrawnAt: null }, { id: { in: bought } }],
      ...(supersededIds.length > 0 ? { id: { notIn: supersededIds } } : {}),
      ...(params.goal ? { goal: params.goal } : {}),
      ...(params.daysPerWeek ? { sourcePlan: { daysPerWeek: params.daysPerWeek } } : {}),
      ...(params.durationWeeksMax ? { sourcePlan: { duration: { lte: params.durationWeeksMax } } } : {}),
    };

    if (params.sort === "recommended") {
      // Cá nhân hoá xác định (KHÔNG AI): lấy pool ứng viên rộng sắp theo thời gian rồi xếp lại theo mức khớp mục tiêu +
      // điểm chất lượng; giải thích được, rẻ, theo quy ước "không hộp đen" của codebase (cùng triết lý
      // plan-similarity.ts / plan-quality-scorer.ts).
      const viewerProfile = params.viewerId ? await fetchUserGoalAndLevel(params.viewerId) : null;
      const pool = await prisma.publishedPlan.findMany({
        where,
        orderBy: { publishedAt: "desc" },
        take: 500,
        include: { sourcePlan: { select: { plan: true, duration: true, daysPerWeek: true } } },
      });
      const structurallyAdoptable = pool.filter((item) => isWeeklyScheduleAdoptable(item.sourcePlan.plan));
      const adoptable = await filterExerciseCatalogMappable(structurallyAdoptable);
      const scored = adoptable.map((item) => {
        let score = (item.qualityScore ?? item.avgRating / 5) * 10;
        if (viewerProfile?.goal && item.goal === viewerProfile.goal) score += 5;
        score += Math.min(2, item.ratingCount * 0.1); // mild confidence bonus for more-reviewed plans
        return { item, score };
      });
      scored.sort((a, b) => b.score - a.score);
      const total = scored.length;
      const items = scored
        .slice((page - 1) * limit, (page - 1) * limit + limit)
        .map((s) => ({ ...s.item, title: deriveDisplayTitle(s.item), sourcePlan: undefined }));
      return { items: await withFamilyPackages(items), total, page, limit };
    }

    const orderBy =
      params.sort === "rating"
        ? [{ avgRating: "desc" as const }, { ratingCount: "desc" as const }]
        : params.sort === "quality"
          ? [{ qualityScore: "desc" as const }, { ratingCount: "desc" as const }]
          : [{ publishedAt: "desc" as const }];

    // Sửa lỗi gốc của "Apply -> 500" (xem doc của isWeeklyScheduleAdoptable): listing không adopt được thì không bao
    // giờ được hiện trong browse. Prisma không lọc portable được trên nội dung JSONB mảng-đối-tượng lồng, nên giống
    // nhánh "recommended" ở trên: lấy pool ứng viên có giới hạn đã sắp theo DB, lọc trong bộ nhớ rồi mới phân trang.
    // 500 đủ lớn hơn tổng số APPROVED hiện tại (xem audit dữ liệu trong báo cáo cuối); nếu catalog vượt mức đó thì
    // đổi sang điều kiện JSONB bằng SQL thô.
    const pool = await prisma.publishedPlan.findMany({
      where,
      orderBy,
      take: 500,
      include: { sourcePlan: { select: { plan: true, duration: true, daysPerWeek: true } } },
    });
    const structurallyAdoptable = pool.filter((item) => isWeeklyScheduleAdoptable(item.sourcePlan.plan));
    const adoptable = await filterExerciseCatalogMappable(structurallyAdoptable);
    const total = adoptable.length;
    const items = adoptable
      .slice((page - 1) * limit, (page - 1) * limit + limit)
      .map((item) => ({ ...item, title: deriveDisplayTitle(item), sourcePlan: undefined }));

    return { items: await withFamilyPackages(items), total, page, limit };
  },

  // Chi tiết listing (chỉ APPROVED), kèm tối đa 50 review mới nhất.
  async getApprovedDetail(id: string, viewerId?: string) {
    const listing = await prisma.publishedPlan.findFirst({
      where: { id, moderationStatus: "APPROVED" },
      include: {
        reviews: { orderBy: { createdAt: "desc" }, take: 50 },
        sourcePlan: { select: { plan: true, duration: true, daysPerWeek: true } },
      },
    });
    if (!listing || (listing.withdrawnAt && !(viewerId && (await purchasedListingIds(viewerId)).has(id)))) {
      throw new ApiError("PUBLISHED_PLAN_NOT_FOUND", "Listing not found", 404);
    }
    // Trả kèm gói đang bán để frontend hiện "cần mua gói X" và giá TRƯỚC khi người dùng thử adopt, thay vì chỉ biết
    // qua 402 của POST /plans/:id/adopt sau khi đã quyết định.
    const [priced] = await withFamilyPackages([{ ...listing, title: deriveDisplayTitle(listing) }]);
    return priced;
  },

  // Gửi review. Điều kiện: listing APPROVED, không review listing của chính mình, đã adopt và hoàn thành một
  // training cycle với plan, mỗi người một review (409 nếu trùng). Ghi review và cập nhật avgRating/ratingCount trong
  // một transaction.
  async submitReview(
    listingId: string,
    reviewerId: string,
    rating: number,
    comment?: string,
    // Phase 8 của docs/SESSION_FEEDBACK_AND_PT_PLAN_AUDIT.md: các trường đa chiều được thêm vào, đều tuỳ chọn
    // (xem comment schema của PlanReview: giá trị null không bao giờ bị coi là tín hiệu tiêu cực).
    dimensions?: {
      goalFit?: number;
      difficultyFit?: "too_easy" | "just_right" | "too_hard";
      enjoyment?: number;
      clarity?: number;
      equipmentFit?: number;
      timeFit?: number;
      resultsPerception?: "better_than_expected" | "as_expected" | "worse_than_expected" | "too_early_to_tell";
      wouldUseAgain?: boolean;
      complaintTags?: string[];
      freeText?: string;
    },
  ) {
    const listing = await prisma.publishedPlan.findUnique({
      where: { id: listingId },
    });
    if (!listing || listing.moderationStatus !== "APPROVED") {
      throw new ApiError("PUBLISHED_PLAN_NOT_FOUND", "Listing not found", 404);
    }
    if (listing.publisherId === reviewerId) {
      throw new ApiError(
        "PUBLISHED_PLAN_FORBIDDEN",
        "You cannot review your own listing",
        403,
      );
    }

    const adoption = await prisma.planAdoption.findFirst({
      where: { publishedPlanId: listingId, adopterId: reviewerId },
      orderBy: { createdAt: "desc" },
    });
    if (!adoption) {
      throw new ApiError(
        "PUBLISHED_PLAN_FORBIDDEN",
        "You can review a marketplace plan only after applying it and completing a training cycle",
        403,
      );
    }

    const eligible = await marketplaceDeps.hasCompletedCycleForPlan(
      reviewerId,
      listing.sourcePlanId,
    );
    if (!eligible) {
      throw new ApiError(
        "PUBLISHED_PLAN_FORBIDDEN",
        "You must complete a training cycle on this plan before reviewing it",
        403,
      );
    }

    const existing = await prisma.planReview.findUnique({
      where: {
        publishedPlanId_reviewerId: {
          publishedPlanId: listingId,
          reviewerId,
        },
      },
    });
    if (existing) {
      throw new ApiError(
        "PUBLISHED_PLAN_INVALID_STATE",
        "You already reviewed this listing",
        409,
      );
    }

    const review = await prisma.$transaction(async (tx) => {
      const created = await tx.planReview.create({
        data: {
          publishedPlanId: listingId,
          reviewerId,
          rating,
          comment,
          goalFit: dimensions?.goalFit,
          difficultyFit: dimensions?.difficultyFit,
          enjoyment: dimensions?.enjoyment,
          clarity: dimensions?.clarity,
          equipmentFit: dimensions?.equipmentFit,
          timeFit: dimensions?.timeFit,
          resultsPerception: dimensions?.resultsPerception,
          wouldUseAgain: dimensions?.wouldUseAgain,
          complaintTags: dimensions?.complaintTags as any,
          freeText: dimensions?.freeText,
        },
      });
      const agg = await tx.planReview.aggregate({
        where: { publishedPlanId: listingId },
        _avg: { rating: true },
        _count: true,
      });
      await tx.publishedPlan.update({
        where: { id: listingId },
        data: {
          avgRating: agg._avg.rating ?? 0,
          ratingCount: agg._count,
        },
      });
      return created;
    });

    // Tính lại điểm chất lượng xác định; làm ngoài transaction (nó tự đọc+ghi, và lỗi ở đây không được rollback
    // review đã gửi thành công).
    await recomputeQualityScore(listingId).catch(() => {});

    return review;
  },

  // Phase 8: versioning (đăng bản cập nhật tạo một dòng MỚI, version+1, trỏ về previousVersionId)
  async republishVersion(
    publisherId: string,
    previousPublishedPlanId: string,
    input: { sourcePlanId?: string; title?: string; description?: string; changelog: string; improvementReason?: string },
    publisherRole?: string,
  ) {
    const previous = await prisma.publishedPlan.findUnique({ where: { id: previousPublishedPlanId } });
    if (!previous) throw new ApiError("PUBLISHED_PLAN_NOT_FOUND", "Listing not found", 404);
    if (previous.publisherId !== publisherId) {
      throw new ApiError("PUBLISHED_PLAN_FORBIDDEN", "You do not own this listing", 403);
    }
    // Gói của listing đã rút đều ARCHIVED, nên một version mới trong dòng đó sẽ thành miễn phí.
    if (previous.withdrawnAt) {
      throw new ApiError("PUBLISHED_PLAN_INVALID_STATE", "This listing has been withdrawn", 409);
    }

    const sourcePlanId = input.sourcePlanId ?? previous.sourcePlanId;
    const plan = await prisma.workoutPlan.findUnique({ where: { id: sourcePlanId } });
    if (!plan || plan.userId !== publisherId) {
      throw new ApiError("PLAN_NOT_FOUND", "Workout plan not found", 404);
    }
    if (!isWeeklyScheduleAdoptable(plan.plan)) {
      throw new ApiError(
        "PUBLISHED_PLAN_INVALID_STATE",
        "This plan has one or more days with no exercises and cannot be published — add at least one exercise to every day first",
        422,
      );
    }

    // Cùng quy tắc điều kiện publisher như publishPlan, chỉ kiểm lại khi version này trỏ tới WorkoutPlan KHÁC với
    // version trước (sửa title/changelog trên cùng plan thì đã thoả điều kiện từ lần publish đầu).
    if (sourcePlanId !== previous.sourcePlanId) {
      const publisherHasTrainedIt = await marketplaceDeps.hasCompletedCycleForPlan(publisherId, sourcePlanId);
      if (!publisherHasTrainedIt) {
        throw new ApiError(
          "PUBLISHED_PLAN_FORBIDDEN",
          "You must complete a training cycle on this plan yourself before publishing it to the marketplace",
          403,
        );
      }
    }

    // Version mới luôn vào lại hàng đợi duyệt, không thừa hưởng APPROVED của version trước (bản đã sửa chưa ai duyệt).
    const created = await prisma.publishedPlan.create({
      data: {
        sourcePlanId,
        publisherId,
        title: input.title ?? previous.title,
        description: input.description ?? previous.description,
        goal: plan.goal,
        moderationStatus: "SUBMITTED",
        publishedAt: new Date(),
        version: previous.version + 1,
        previousVersionId: previous.id,
        changelog: input.changelog,
        improvementReason: input.improvementReason,
        publisherIsVerifiedPt: publisherRole === "PT",
      },
    });

    await runModerationAnalysis(created.id, publisherId, created.title, plan.goal, sourcePlanId);

    return created;
  },

  // Lịch sử version của một listing. Chủ listing (publisher) và ADMIN thấy toàn bộ dòng version kể cả bản đang chờ duyệt / bị từ chối;
  // người dùng khác chỉ thấy các version đã APPROVED (những gì trang chi tiết công khai vốn đã cho xem), và một listing chưa APPROVED
  // trả 404 y như id không tồn tại để không dò được id.
  async listVersionHistory(publishedPlanId: string, viewer: { userId: string; role?: string }) {
    // Đi ngược theo previousVersionId để dựng chuỗi đầy đủ, rồi thêm version mới hơn trỏ về listing này
    // (để thấy cả dòng version dù đang cầm id của version nào).
    const anchor = await prisma.publishedPlan.findUnique({ where: { id: publishedPlanId } });
    const seesAll = !!anchor && (anchor.publisherId === viewer.userId || viewer.role === "ADMIN");
    const hidden = !!anchor?.withdrawnAt && !(await purchasedListingIds(viewer.userId)).has(publishedPlanId);
    if (!anchor || (!seesAll && (anchor.moderationStatus !== "APPROVED" || hidden))) {
      throw new ApiError("PUBLISHED_PLAN_NOT_FOUND", "Listing not found", 404);
    }

    const chain = await prisma.$queryRawUnsafe<any[]>(
      `WITH RECURSIVE lineage AS (
         SELECT * FROM published_plans WHERE id = $1
         UNION ALL
         SELECT p.* FROM published_plans p JOIN lineage l ON p.id = l.previous_version_id
       )
       SELECT id, version, title, moderation_status, changelog, improvement_reason, created_at FROM lineage ORDER BY version ASC`,
      publishedPlanId,
    );
    const newer = await prisma.publishedPlan.findMany({
      where: { previousVersionId: publishedPlanId },
      select: { id: true, version: true, title: true, moderationStatus: true, changelog: true, improvementReason: true, createdAt: true },
    });
    return filterVersionHistory([...chain, ...newer], seesAll);
  },

  // Phase 8: adopt, nhập plan của listing vào lịch tập của chính người dùng qua fitness-service. Listing có gói
  // trả phí đang bán thì bị chặn (xem bên dưới).
  async adoptPlan(
    adopterId: string,
    publishedPlanId: string,
    input: {
      startDate: string;
      repeatWeeks?: number;
      selectedWeekdays: number[];
      replaceExisting?: boolean;
      /**
       * Phase 9: cho người adopt bớt bài tập không làm được / chỉnh số set trước khi import, thay vì bản sao cứng cho mọi
       * người. Phải có đúng số ngày như plan đã đăng (không thêm/bớt cả ngày; chỉ sửa trong từng ngày); mọi exerciseId phải
       * đã có trong plan gốc (chỉ để bớt/chỉnh, không để nhét nội dung tuỳ ý). Bỏ trống thì dùng nguyên nội dung plan đã đăng.
       */
      customizedWeeklySchedule?: Array<{
        day: string;
        exercises: Array<{ exerciseId: string; name: string; sets: number; reps: string; restSeconds?: number }>;
      }>;
    },
  ) {
    const listing = await prisma.publishedPlan.findFirst({
      where: { id: publishedPlanId, moderationStatus: "APPROVED" },
      include: { sourcePlan: true },
    });
    if (!listing) throw new ApiError("PUBLISHED_PLAN_NOT_FOUND", "Listing not found", 404);

    // Đã mua (purchase PAID cho một gói của bất kỳ version nào trong dòng) thì áp được như plan miễn phí. KHÔNG lọc
    // package.status: gói bị gỡ bán sau khi khách đã trả vẫn giữ quyền của khách. Chưa mua mà dòng còn gói ACTIVE thì 402
    // (web/mobile hiểu là "cần mua gói").
    const family = (await loadVersionFamilies())(publishedPlanId);
    const purchase = await prisma.trainingPackagePurchase.findFirst({
      where: { buyerId: adopterId, status: "PAID", package: { publishedPlanId: { in: family } } },
    });
    if (!purchase && listing.withdrawnAt) {
      throw new ApiError("PUBLISHED_PLAN_NOT_FOUND", "Listing not found", 404);
    }
    if (!purchase && (await prisma.trainingPackage.count({ where: { status: "ACTIVE", publishedPlanId: { in: family } } })) > 0) {
      throw new ApiError("PAYMENT_REQUIRED", "You need to buy this training package before applying the plan", 402);
    }

    const planContent = listing.sourcePlan.plan as any;
    if (!planContent || !Array.isArray(planContent.weeklySchedule) || planContent.weeklySchedule.length === 0) {
      throw new ApiError("VALIDATION_ERROR", "This plan has no usable weekly schedule to adopt", 422);
    }
    // Phòng thủ nhiều lớp: publishPlan/republishVersion nay đã từ chối nội dung này lúc gửi và browse() không còn hiện nó,
    // nhưng listing hỏng có từ trước vẫn có thể bị vào qua URL trực tiếp/bookmark. Từ chối ở đây bằng thông điệp rõ ràng
    // thay vì chuyển tiếp lỗi Zod nội bộ của fitness-service ("each day must have at least one exercise"), vốn là nguyên
    // nhân thật của lỗi Apply -> 500/400, nay được chặn trước khi gọi liên service.
    if (!isWeeklyScheduleAdoptable(planContent)) {
      throw new ApiError(
        "PUBLISHED_PLAN_INVALID_STATE",
        "This plan is currently unavailable — its content is incomplete. Please choose another plan.",
        422,
      );
    }
    // Cùng lý do phòng thủ như kiểm tra cấu trúc ở trên, cho cổng "bài tập map được vào danh mục" mà browse() cũng áp:
    // listing vào qua URL trực tiếp (hoặc trong khoảng trước khi có kiểm tra này) vẫn có thể lọt với tên bài tập không map
    // được. Từ chối ở đây với cùng thông điệp, không để "Unable to map AI exercises to exercise master" của
    // fitness-service tới người dùng.
    const mappableIds = await marketplaceDeps.validateMarketplaceSchedulesMappable([
      { listingId: publishedPlanId, weeklySchedule: planContent.weeklySchedule },
    ]);
    if (!mappableIds.has(publishedPlanId)) {
      throw new ApiError(
        "PUBLISHED_PLAN_INVALID_STATE",
        "This plan is currently unavailable — its content is incomplete. Please choose another plan.",
        422,
      );
    }

    let weeklySchedule = planContent.weeklySchedule;
    if (input.customizedWeeklySchedule) {
      if (input.customizedWeeklySchedule.length !== planContent.weeklySchedule.length) {
        throw new ApiError(
          "VALIDATION_ERROR",
          `customizedWeeklySchedule must have exactly ${planContent.weeklySchedule.length} days, matching the published plan`,
          400,
        );
      }
      const originalExerciseIds = new Set(
        planContent.weeklySchedule.flatMap((d: any) => (d.exercises || []).map((e: any) => e.exerciseId)),
      );
      const hasInventedExercise = input.customizedWeeklySchedule.some((day) =>
        day.exercises.some((ex) => !originalExerciseIds.has(ex.exerciseId)),
      );
      if (hasInventedExercise) {
        throw new ApiError(
          "VALIDATION_ERROR",
          "customizedWeeklySchedule can only trim/adjust exercises already in the published plan, not add new ones",
          400,
        );
      }
      const hasEmptyDay = input.customizedWeeklySchedule.some((day) => day.exercises.length === 0);
      if (hasEmptyDay) {
        throw new ApiError("VALIDATION_ERROR", "Every day must keep at least one exercise", 400);
      }
      weeklySchedule = input.customizedWeeklySchedule;
    }

    // Gọi fitness-service import plan vào lịch của người dùng. Xác thực service-to-service bằng `x-internal-token` kèm
    // `x-user-id` = adopterId (danh tính do ai-service đã xác minh). Đi qua requestService: trên AWS không có
    // FITNESS_SERVICE_URL, lời gọi HTTP trần từng rơi về localhost và mọi lần áp dụng đều trả 504.
    const internalSecret = process.env.INTERNAL_SERVICE_SECRET;
    let response;
    try {
      response = await requestService({
        service: "fitness",
        method: "POST",
        path: "/workouts/from-ai-plan",
        body: {
          sourcePlanId: listing.sourcePlan.id,
          sourcePlanVersion: listing.sourcePlan.version,
          sourcePlanName: listing.title,
          goal: listing.sourcePlan.goal,
          durationWeeks: listing.sourcePlan.duration,
          daysPerWeek: listing.sourcePlan.daysPerWeek,
          startDate: input.startDate,
          repeatWeeks: input.repeatWeeks ?? listing.sourcePlan.duration,
          selectedWeekdays: input.selectedWeekdays,
          weeklySchedule,
          replaceExisting: input.replaceExisting !== false,
        },
        headers: { "x-internal-token": internalSecret ?? "", "x-user-id": adopterId },
        timeoutMs: 15000,
      });
    // Lỗi hạ nguồn: 4xx giữ nguyên mã (400/422 là VALIDATION_ERROR), 5xx đổi thành 502; không có phản hồi thì 504.
    } catch (error) {
      const upstream = (error as { response?: { status?: number } } | null)?.response?.status;
      if (upstream) {
        const status = upstream >= 400 && upstream < 500 ? upstream : 502;
        throw new ApiError(
          status === 400 || status === 422 ? "VALIDATION_ERROR" : "PUBLISHED_PLAN_INVALID_STATE",
          downstreamMessage(error, "Fitness service could not import this plan"),
          status,
        );
      }
      throw new ApiError(
        "PUBLISHED_PLAN_INVALID_STATE",
        "Fitness service did not respond while applying this plan",
        504,
      );
    }

    // Lambda đích bị crash thì invoke vẫn "200" nhưng không có body: không được coi là đã áp dụng.
    if (!response.data) {
      throw new ApiError("PUBLISHED_PLAN_INVALID_STATE", "Fitness service could not import this plan", 502);
    }

    // Chỉ ghi PlanAdoption SAU KHI fitness-service import thành công; bản ghi này là điều kiện để về sau được review.
    await prisma.planAdoption.create({
      data: {
        publishedPlanId,
        adopterId,
        accessBasis: purchase ? "purchased" : "free",
        purchaseId: purchase?.id ?? null,
        wasCustomized: !!input.customizedWeeklySchedule,
      },
    });

    return response.data;
  },

  // ── Admin moderation ────────────────────────────────────────────────────
  async listForModeration(status?: string) {
    // Kèm toàn bộ nội dung plan + phân tích kiểm duyệt mới nhất để admin không phải quyết định mù (xem doc của
    // runModerationAnalysis). sourcePlan.plan có cùng dạng weeklySchedule mà preview "Xem trước lịch tập" phía client đã render.
    return prisma.publishedPlan.findMany({
      where: { withdrawnAt: null, ...(status ? { moderationStatus: status as any } : {}) },
      orderBy: { createdAt: "asc" },
      include: {
        sourcePlan: { select: { plan: true, duration: true, daysPerWeek: true } },
        moderationAnalyses: { orderBy: { createdAt: "desc" }, take: 1 },
      },
    });
  },

  // Admin duyệt/từ chối: chỉ listing SUBMITTED, và REJECT bắt buộc có ghi chú. Quyền ADMIN được ép ở tầng route
  // (requireRole), service không kiểm lại.
  async reviewAction(
    id: string,
    action: "APPROVE" | "REJECT",
    note?: string,
    adminUserId?: string,
  ) {
    const listing = await prisma.publishedPlan.findUnique({ where: { id } });
    if (!listing) {
      throw new ApiError("PUBLISHED_PLAN_NOT_FOUND", "Listing not found", 404);
    }
    if (listing.moderationStatus !== "SUBMITTED" || listing.withdrawnAt) {
      throw new ApiError(
        "PUBLISHED_PLAN_INVALID_STATE",
        "Only a submitted listing can be reviewed",
        409,
      );
    }
    if (action === "REJECT" && !note) {
      throw new ApiError(
        "PUBLISHED_PLAN_INVALID_STATE",
        "A note is required when rejecting a listing",
        400,
      );
    }

    return prisma.publishedPlan.update({
      where: { id },
      data: {
        moderationStatus: action === "APPROVE" ? "APPROVED" : "REJECTED",
        moderationNote: note ?? null,
        approvedBy: action === "APPROVE" ? (adminUserId ?? null) : null,
      },
    });
  },

  // ── Selling packages ─────────────────────────────────────────────────────
  // Tạo gói bán cho listing: chỉ chủ listing đã APPROVED và là PT đã duyệt (assertApprovedPtSeller). Giá do seller đặt.
  async createPackage(
    sellerId: string,
    publishedPlanId: string,
    name: string,
    price: number,
    description?: string,
    durationWeeks?: number,
  ) {
    const listing = await prisma.publishedPlan.findUnique({
      where: { id: publishedPlanId },
    });
    if (!listing || listing.moderationStatus !== "APPROVED" || listing.withdrawnAt) {
      throw new ApiError(
        "PUBLISHED_PLAN_NOT_FOUND",
        "Listing not found or not approved",
        404,
      );
    }
    if (listing.publisherId !== sellerId) {
      throw new ApiError(
        "PUBLISHED_PLAN_FORBIDDEN",
        "You can only sell packages for your own published plans",
        403,
      );
    }
    await assertApprovedPtSeller(sellerId);

    return prisma.trainingPackage.create({
      data: {
        sellerId,
        publishedPlanId,
        name,
        description,
        price,
        durationWeeks,
      },
    });
  },

  async listMyPackages(sellerId: string) {
    return prisma.trainingPackage.findMany({
      where: { sellerId },
      orderBy: { createdAt: "desc" },
    });
  },

  // Gỡ bán một gói: chỉ seller; chuyển sang ARCHIVED, không xoá dòng.
  async archivePackage(id: string, sellerId: string) {
    const pkg = await prisma.trainingPackage.findUnique({ where: { id } });
    if (!pkg) {
      throw new ApiError("TRAINING_PACKAGE_NOT_FOUND", "Package not found", 404);
    }
    if (pkg.sellerId !== sellerId) {
      throw new ApiError(
        "TRAINING_PACKAGE_FORBIDDEN",
        "You do not own this package",
        403,
      );
    }
    return prisma.trainingPackage.update({
      where: { id },
      data: { status: "ARCHIVED" },
    });
  },

  // Danh sách gói đang bán (ACTIVE, trên listing đã duyệt) có phân trang.
  async browsePackages(params: { page?: number; limit?: number }) {
    const page = Math.max(1, params.page ?? 1);
    const limit = Math.min(50, Math.max(1, params.limit ?? 20));
    const where = { status: "ACTIVE" as const, publishedPlan: { moderationStatus: "APPROVED" as const } };

    const [items, total] = await Promise.all([
      prisma.trainingPackage.findMany({
        where,
        include: { publishedPlan: { select: { title: true, goal: true, avgRating: true, ratingCount: true } } },
        orderBy: { createdAt: "desc" },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.trainingPackage.count({ where }),
    ]);

    return { items, total, page, limit };
  },

  // Mua gói tập, bước có tiền. Kiểm: gói còn ACTIVE, không tự mua gói của mình, người bán là PT đã duyệt, chưa có purchase
  // PAID. Tạo (hoặc dùng lại) bản ghi trainingPackagePurchase rồi mở checkout cổng thanh toán. Response KHÔNG chốt đơn:
  // purchase chỉ thành PAID khi activatePackagePurchase được payment-service gọi.
  async purchasePackage(
    packageId: string,
    buyerId: string,
    provider?: string,
    platform?: "web" | "mobile",
    returnBaseUrl?: string,
  ) {
    const pkg = await prisma.trainingPackage.findUnique({
      where: { id: packageId },
      include: { publishedPlan: { select: { moderationStatus: true } } },
    });
    // Gói chỉ nằm trên listing chưa duyệt khi bản đã duyệt bị xoá (deleteListingVersion): chưa có gì để áp dụng nên không bán.
    if (!pkg || pkg.status !== "ACTIVE" || pkg.publishedPlan.moderationStatus !== "APPROVED") {
      throw new ApiError(
        "TRAINING_PACKAGE_NOT_FOUND",
        "Package not found or no longer for sale",
        404,
      );
    }
    if (pkg.sellerId === buyerId) {
      throw new ApiError(
        "TRAINING_PACKAGE_FORBIDDEN",
        "You cannot purchase your own package",
        403,
      );
    }
    await assertApprovedPtSeller(pkg.sellerId);

    // upsert theo khoá duy nhất (packageId, buyerId): hai lần bấm cùng lúc không tạo hai dòng.
    const purchase = await prisma.trainingPackagePurchase.upsert({
      where: { packageId_buyerId: { packageId, buyerId } },
      create: { packageId, buyerId, priceAtPurchase: pkg.price },
      update: {},
    });
    if (purchase.status === "PAID") {
      throw new ApiError(
        "TRAINING_PACKAGE_INVALID_STATE",
        "You already purchased this package",
        409,
      );
    }
    // Mọi lần ghi lên dòng dùng lại đều loại trừ PAID: webhook có thể kích hoạt nó bất cứ lúc nào, và ghi đè sẽ làm mất giao dịch đã thắng.
    const notPaid = { id: purchase.id, status: { in: ["PENDING" as const, "FAILED" as const] } };
    await prisma.trainingPackagePurchase.updateMany({ where: notPaid, data: { priceAtPurchase: pkg.price } });

    // Mỗi lần mua sinh idempotencyKey mới (một giao dịch cổng mới). Trả hai lần thì khoản thứ hai bị activate trả 409 và
    // payment-service hoàn đủ. Checkout lỗi thì purchase giữ nguyên PENDING để thử lại.
    let payment;
    try {
      payment = await marketplaceDeps.checkout({
        purpose: "TRAINING_PACKAGE_PURCHASE",
        relatedEntityType: "TRAINING_PACKAGE_PURCHASE",
        orderId: purchase.id,
        sellerId: pkg.sellerId,
        buyerId,
        amount: pkg.price,
        platformRate: PLATFORM_RATE,
        idempotencyKey: `training-package:${purchase.id}:checkout:${randomUUID()}`,
        provider,
        orderInfo: `Training package ${purchase.id}`.slice(0, 100),
        platform,
        returnBaseUrl,
      });
    } catch (e: any) {
      logger.warn({ err: e, purchaseId: purchase.id }, "Training package checkout failed");
      // Chỉ giữ mã 4xx nói về chính yêu cầu mua; 401/403 giữa hai service không được đẩy ra client (web sẽ tưởng hết phiên).
      const status = [400, 409, 422].includes(e?.status) ? e.status : 502;
      throw new ApiError("PAYMENT_FAILED", e?.message ?? "Payment checkout failed", status);
    }

    await prisma.trainingPackagePurchase.updateMany({
      where: notPaid,
      data: { paymentTransactionId: payment.transactionId },
    });
    const current = await prisma.trainingPackagePurchase.findUniqueOrThrow({ where: { id: purchase.id } });

    return { purchase: current, payment };
  },

  // payment-service gọi sau khi cổng thanh toán xác nhận (POST /internal/training-packages/purchases/:id/activate-after-payment).
  // Tự xác minh giao dịch thay vì tin người gọi. 400/404 = chưa kích hoạt được, payment-service thử lại (không hoàn tiền);
  // 409 NOT_ACTIVATABLE = purchase đã được trả bằng giao dịch khác, payment-service hoàn đủ khoản này. Gói bị gỡ bán hay
  // người bán bị thu hồi sau khi khách đã trả KHÔNG chặn kích hoạt.
  async activatePackagePurchase(purchaseId: string, transactionId: string) {
    const purchase = await prisma.trainingPackagePurchase.findUnique({ where: { id: purchaseId } });
    if (!purchase) {
      throw new ApiError("TRAINING_PACKAGE_PURCHASE_NOT_FOUND", "Purchase not found", 404);
    }

    const txn = await marketplaceDeps.getTransaction(transactionId);
    if (
      !txn ||
      txn.status !== "PAID" ||
      txn.relatedEntityType !== "TRAINING_PACKAGE_PURCHASE" ||
      txn.relatedEntityId !== purchaseId ||
      txn.payerId !== purchase.buyerId ||
      // amount là Decimal (đi qua JSON thành chuỗi), so theo đơn vị 1/100.
      Math.round(Number(txn.amount) * 100) !== Math.round(purchase.priceAtPurchase * 100)
    ) {
      throw new ApiError("TRAINING_PACKAGE_ACTIVATION_FAILED", "Transaction verification failed", 400);
    }

    const flipped = await prisma.trainingPackagePurchase.updateMany({
      where: { id: purchaseId, status: { in: ["PENDING", "FAILED"] } },
      data: { status: "PAID", purchasedAt: new Date(), paymentTransactionId: transactionId },
    });
    const current = await prisma.trainingPackagePurchase.findUniqueOrThrow({ where: { id: purchaseId } });
    if (flipped.count === 1 || current.paymentTransactionId === transactionId) return current;

    throw new PackagePurchaseNotActivatableError(current.status);
  },

  async listMyPurchases(buyerId: string) {
    return prisma.trainingPackagePurchase.findMany({
      where: { buyerId, status: "PAID" },
      include: {
        package: {
          include: {
            publishedPlan: { select: { title: true, goal: true, sourcePlanId: true } },
          },
        },
      },
      orderBy: { purchasedAt: "desc" },
    });
  },

  // Phase 8: gợi ý cải thiện bằng AI (chỉ tham khảo)
  // Sinh gợi ý cải thiện từ review của listing: chỉ publisher; điểm chất lượng được tính xác định, AI chỉ viết gợi ý và
  // tóm tắt, rồi lưu thành planImprovementSuggestion.
  async generateImprovementSuggestions(publisherId: string, publishedPlanId: string) {
    const listing = await prisma.publishedPlan.findUnique({ where: { id: publishedPlanId } });
    if (!listing) throw new ApiError("PUBLISHED_PLAN_NOT_FOUND", "Listing not found", 404);
    if (listing.publisherId !== publisherId) {
      throw new ApiError("PUBLISHED_PLAN_FORBIDDEN", "You do not own this listing", 403);
    }

    const reviews = await prisma.planReview.findMany({ where: { publishedPlanId } });
    const qualityScoreResult = computePlanQualityScore(reviews as unknown as PlanReviewLike[]);
    const reviewFreeTextSample = reviews
      .map((r) => r.freeText || r.comment)
      .filter((t): t is string => !!t && t.trim().length > 0)
      .slice(0, 30);

    const aiOutput = await planImprovementService.generateSuggestions({
      userId: publisherId,
      planTitle: listing.title,
      planGoal: listing.goal,
      qualityScoreResult: qualityScoreResult as any,
      reviewFreeTextSample,
    });

    return prisma.planImprovementSuggestion.create({
      data: {
        publishedPlanId,
        basedOnReviewCount: qualityScoreResult.reviewCount,
        qualityScoreSnapshot: qualityScoreResult.qualityScore,
        suggestions: aiOutput.suggestions as any,
        commonComplaints: qualityScoreResult.commonComplaints as any,
        summary: aiOutput.summary,
      },
    });
  },

  async listImprovementSuggestions(publisherId: string, publishedPlanId: string) {
    const listing = await prisma.publishedPlan.findUnique({ where: { id: publishedPlanId } });
    if (!listing) throw new ApiError("PUBLISHED_PLAN_NOT_FOUND", "Listing not found", 404);
    if (listing.publisherId !== publisherId) {
      throw new ApiError("PUBLISHED_PLAN_FORBIDDEN", "You do not own this listing", 403);
    }
    return prisma.planImprovementSuggestion.findMany({
      where: { publishedPlanId },
      orderBy: { generatedAt: "desc" },
    });
  },
};
