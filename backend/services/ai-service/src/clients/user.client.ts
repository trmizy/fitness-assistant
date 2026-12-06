/**
 * Lấy profile tối thiểu cho việc cá nhân hoá marketplace (sắp xếp "recommended" của marketplace.service.ts): cùng mẫu x-service-secret +
 * GET /internal/profile/:userId mà worker-user-context.ts đã dùng, tách ra đây vì file kia lấy cả gói nặng hơn nhiều (InBody, workout, dinh dưỡng)
 * mà chỗ gọi này không cần. Mọi hàm gọi user-service bằng INTERNAL_SERVICE_SECRET (header `x-service-secret`), không dùng token của người dùng.
 */
import { logger } from "@gym-coach/shared";
import { requestService } from "./service-lambda.client";

function userServiceHeaders() {
  return { "x-service-secret": process.env.INTERNAL_SERVICE_SECRET || "" };
}

export interface UserGoalLevelSnapshot {
  goal?: string | null;
  experienceLevel?: "BEGINNER" | "INTERMEDIATE" | "ADVANCED" | null;
}

export interface PtMarketplaceEligibility {
  userId: string;
  isApprovedPt: boolean;
  isPT: boolean;
  ptApplicationStatus: string | null;
  approvedAt?: string | null;
  displayName?: string | null;
  mainSpecialties?: string[];
  yearsOfExperience?: string | null;
  professionalBio?: string | null;
}

// Lấy goal/experienceLevel; best-effort: lỗi chỉ ghi log debug và trả null.
export async function fetchUserGoalAndLevel(userId: string): Promise<UserGoalLevelSnapshot | null> {
  try {
    const res = await requestService({
      service: "user",
      method: "GET",
      path: `/internal/profile/${encodeURIComponent(userId)}`,
      headers: userServiceHeaders(),
      timeoutMs: 5000,
    });
    const profile = res.data?.profile ?? res.data ?? null;
    if (!profile) return null;
    return { goal: profile.goal ?? null, experienceLevel: profile.experienceLevel ?? null };
  } catch (error) {
    logger.debug({ err: (error as Error).message, userId }, "[marketplace] user profile fetch failed");
    return null;
  }
}

// Hỏi user-service xem userId có phải PT đã duyệt không (căn cứ để được bán gói/dịch vụ); best-effort: lỗi trả null, và người gọi coi null như "không đủ điều kiện".
export async function fetchPtMarketplaceEligibility(userId: string): Promise<PtMarketplaceEligibility | null> {
  try {
    const res = await requestService({
      service: "user",
      method: "GET",
      path: `/internal/pt-marketplace-eligibility/${encodeURIComponent(userId)}`,
      headers: userServiceHeaders(),
      timeoutMs: 5000,
    });
    return {
      userId,
      isApprovedPt: res.data?.isApprovedPt === true,
      isPT: res.data?.isPT === true,
      ptApplicationStatus: res.data?.ptApplicationStatus ?? null,
      approvedAt: res.data?.approvedAt ?? null,
      displayName: res.data?.displayName ?? null,
      mainSpecialties: Array.isArray(res.data?.mainSpecialties) ? res.data.mainSpecialties : [],
      yearsOfExperience: res.data?.yearsOfExperience ?? null,
      professionalBio: res.data?.professionalBio ?? null,
    };
  } catch (error) {
    logger.warn({ err: (error as Error).message, userId }, "[marketplace] PT eligibility fetch failed");
    return null;
  }
}

/**
 * BR-27, hỏi TRƯỚC khi checkout personalized-service bắt đầu: người mua đã có hợp đồng PT còn hiệu lực (đã yêu cầu, chờ thanh toán hoặc đang hoạt
 * động) với PT này chưa? Hợp đồng sinh từ marketplace không tính. FAIL CLOSED: user-service không trả lời được thì hàm này ném lỗi và việc mua không bắt đầu:
 * checkout không kiểm được sẽ gửi người mua một yêu cầu thanh toán cho hợp đồng đồng thời thứ hai với cùng PT.
 */
export async function hasStandingPtContract(params: { ptUserId: string; clientUserId: string }): Promise<boolean> {
  const res = await requestService({
    service: "user",
    method: "GET",
    path: "/internal/contracts/pair-conflict",
    params: { ptUserId: params.ptUserId, clientUserId: params.clientUserId },
    headers: userServiceHeaders(),
    timeoutMs: 5000,
  });
  return res.data?.conflict === true;
}

/**
 * Tạo Contract ACTIVE (ContractSource.MARKETPLACE) mà việc gửi Intake của đơn Personalized PT Service cần: sự kiện duy nhất bật toàn bộ bề mặt
 * phân quyền PT-client hiện có (getClientSummary/generatePlanDraft/createAndAssignPlan của coach.service.ts, computeChatEligibility) cho cặp
 * buyer/seller này. Xem comment của contractService.createMarketplaceContract (user-service). Trả contractId; lỗi được ném cho người gọi.
 */
export async function createMarketplaceContract(params: {
  ptUserId: string;
  clientUserId: string;
  packageName: string;
  description?: string;
  price: number;
  paymentTransactionId?: string;
}): Promise<string> {
  const res = await requestService({
    service: "user",
    method: "POST",
    path: "/internal/contracts/marketplace",
    body: params,
    headers: userServiceHeaders(),
    timeoutMs: 10000,
  });
  return res.data.contractId as string;
}
