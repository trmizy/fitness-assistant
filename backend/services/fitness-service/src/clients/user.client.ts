/**
 * Client gọi user-service: lấy profile/InBody cho snapshot của training cycle, và kiểm tra quan hệ PT-client (contract).
 * Gọi server-to-server (trong chuỗi xử lý request nội bộ này không có token của end-user), nên dùng
 * secret dịch vụ nội bộ dùng chung (header x-service-secret) — cùng cách với worker-user-context.ts của ai-service.
 * Nếu có USER_LAMBDA_NAME thì gọi qua Lambda thay vì HTTP.
 */
import axios from "axios";
import { logger } from "@gym-coach/shared";
import {
  invokeHttpLambda,
  throwForLambdaHttpError,
} from "./lambda-http.client";

// Đọc env ở mỗi lần gọi (không chốt lúc import) để process đang chạy luôn
// theo env hiện tại — production không khác gì, nhưng test có thể trỏ lời
// gọi sang server giả cục bộ trong cùng một process (cùng kiểu với
// resolveAiServiceUrl của ai.client.ts).
function resolveUserServiceUrl(): string {
  return (
    process.env.USER_SERVICE_URL ||
    (process.env.NODE_ENV === "production"
      ? "http://user-service:3004"
      : "http://localhost:3004")
  );
}

function userServiceHeaders() {
  return {
    "x-service-secret": process.env.INTERNAL_SERVICE_SECRET || "",
  };
}

// GET sang user-service: qua Lambda nếu có USER_LAMBDA_NAME, ngược lại HTTP với timeout 5 giây.
// Trả về dạng { data } ở cả hai đường để caller xử lý như nhau.
async function userServiceGet(path: string, params?: Record<string, string>) {
  const functionName = process.env.USER_LAMBDA_NAME;
  if (functionName) {
    const result = await invokeHttpLambda({
      functionName,
      method: "GET",
      path,
      headers: userServiceHeaders(),
      queryStringParameters: params,
    });
    throwForLambdaHttpError(result);
    return { data: result.body };
  }
  return axios.get(`${resolveUserServiceUrl()}${path}`, {
    headers: userServiceHeaders(),
    params,
    timeout: 5000,
  });
}

async function userServicePut(path: string, body: unknown) {
  const functionName = process.env.USER_LAMBDA_NAME;
  if (functionName) {
    const result = await invokeHttpLambda({
      functionName,
      method: "PUT",
      path,
      headers: userServiceHeaders(),
      body,
    });
    throwForLambdaHttpError(result);
    return { data: result.body };
  }
  return axios.put(`${resolveUserServiceUrl()}${path}`, body, {
    headers: userServiceHeaders(),
    timeout: 5000,
  });
}

export interface UserProfileSnapshot {
  goal?: string | null;
  targetWeight?: number | null;
  currentWeight?: number | null;
  /** "BEGINNER" | "INTERMEDIATE" | "ADVANCED" | null (chưa khai báo). Nơi gọi
   * phải coi null/thiếu là trạng thái UNKNOWN tường minh — không tự gán mặc
   * định BEGINNER hay INTERMEDIATE (xem phần dựng request phân tích cycle
   * trong training-cycle.service.ts, nơi map giá trị này thành chuỗi
   * "UNKNOWN" mà prompt của ai-service dùng để quyết định có gợi ý kỹ thuật
   * nâng cao hay không). */
  experienceLevel?: "BEGINNER" | "INTERMEDIATE" | "ADVANCED" | null;
  /** Phân biệt vận động viên thi đấu/chuyên nghiệp với người tập ADVANCED
   * nghiệp dư — chỉ có nghĩa khi đi cùng experienceLevel === "ADVANCED" (xem
   * docs/USER_LEVEL_PERSONALIZATION_PLAN.md §0). Phía server mặc định false
   * nên thực tế không bao giờ null/undefined, nhưng vẫn ép lại ở đây cho chắc
   * vì dữ liệu đi qua ranh giới service. */
  competesInSport?: boolean;
  /** Phase 7 của docs/SESSION_FEEDBACK_AND_PT_PLAN_AUDIT.md — các vùng chấn
   * thương/đau đã khai báo (vd ["lower back", "left knee"]). Nháp kế hoạch do
   * AI sinh không được đề xuất bài tập chịu tải lên vùng đã khai chấn thương —
   * xem client-plan-draft.service.ts (ai-service). */
  injuries?: string[];
  // Bổ sung của AI Nutrition Cycle Engine (Gymini) — nutrition-onboarding-
  // bootstrap.service.ts cần các field này để tính đơn kê dinh dưỡng đầu tiên
  // theo công thức tất định; các field ở trên chưa có.
  age?: number | null;
  gender?: "MALE" | "FEMALE" | "OTHER" | null;
  heightCm?: number | null;
  activityLevel?:
    | "SEDENTARY"
    | "LIGHTLY_ACTIVE"
    | "MODERATELY_ACTIVE"
    | "VERY_ACTIVE"
    | "EXTREMELY_ACTIVE"
    | null;
  startingWeight?: number | null;
  hasCompletedOnboarding?: boolean;
  nutritionBudgetLevel?: string | null;
  safetyScreeningStatus?: "UNKNOWN" | "CLEARED" | "FOLLOW_UP_SUGGESTED" | null;
  safetyScreeningFlags?: string[];
  // Cá nhân hóa vùng miền cho Smart Substitute (nutrition-food-substitution/
  // suggestion.engine.ts). "BAC" | "TRUNG" | "NAM" | null — null là "chưa đặt",
  // không tự gán vùng nào.
  region?: string | null;
  // Văn bản tự do (danh sách lựa chọn cố định của ProfilePage.tsx, vd "Ăn chay
  // (có trứng/sữa)" / "Thuần chay") — là cột người dùng tự đặt được trên
  // UserProfile, nhưng trước đây snapshot cross-service này không mang theo và
  // không ai đọc. Quyết định chế độ ăn chay mặc định cho gợi ý/thay thế món
  // qua dietaryPreferenceToVegetarianMode().
  dietaryPreference?: string | null;
}

export interface InBodyEntrySnapshot {
  id: string;
  date: string;
  weight: number;
  bodyFatPct?: number | null;
  muscleMass: number;
  visceralFat?: number | null;
  bmr?: number | null;
  /** "manual" | "extracted" | "pending" — InBodyDataQualityEvaluator dùng làm
   * chỉ báo gần đúng về tính nhất quán của phương pháp đo; InBodyEntry của
   * user-service không có field thiết bị/model riêng để so sánh. */
  status?: string | null;
}

// Đọc UserProfile (nguồn chuẩn của thông tin nhân khẩu/hồ sơ) từ user-service.
// Mọi lỗi đều nuốt thành null (phù hợp cho các caller của cycle); coach cần phân biệt lỗi thì dùng bản Strict ở cuối file.
export async function fetchUserProfile(
  userId: string,
): Promise<UserProfileSnapshot | null> {
  try {
    const res = await userServiceGet(
      `/internal/profile/${encodeURIComponent(userId)}`,
    );
    const profile = res.data?.profile ?? res.data ?? null;
    if (!profile) return null;
    return {
      goal: profile.goal ?? null,
      targetWeight: profile.targetWeight ?? null,
      currentWeight: profile.currentWeight ?? null,
      experienceLevel: profile.experienceLevel ?? null,
      competesInSport: profile.competesInSport === true,
      injuries: Array.isArray(profile.injuries) ? profile.injuries : [],
      age: profile.age ?? null,
      gender: profile.gender ?? null,
      heightCm: profile.heightCm ?? null,
      activityLevel: profile.activityLevel ?? null,
      startingWeight: profile.startingWeight ?? null,
      hasCompletedOnboarding: profile.hasCompletedOnboarding === true,
      nutritionBudgetLevel: profile.nutritionBudgetLevel ?? null,
      // BUGFIX (Phase 2 audit): UserProfileSnapshot có khai báo hai field này
      // nhưng mapping trước đây không điền, nên nutritionBootstrapScreening()
      // luôn thấy undefined -> "UNKNOWN"/[] bất kể câu trả lời sàng lọc thật
      // của người dùng — cả cổng an toàn thành vô tác dụng. Sửa tại đây chứ
      // không sửa trong hàm sàng lọc (logic của nó vốn đã đúng).
      safetyScreeningStatus: profile.safetyScreeningStatus ?? null,
      safetyScreeningFlags: Array.isArray(profile.safetyScreeningFlags)
        ? profile.safetyScreeningFlags
        : [],
      region: profile.region ?? null,
      dietaryPreference: profile.dietaryPreference ?? null,
    };
  } catch (error) {
    logger.warn(
      { err: (error as Error).message, userId },
      "[training-cycle] user profile fetch failed",
    );
    return null;
  }
}

/**
 * Gym-onboarding project — đồng bộ UserProfile.availableEquipment cũ của
 * user-service (văn bản tự do, chat AI coach vẫn đọc cho prompt tư vấn / bộ
 * dựng routine dùng regex) mỗi khi bảng UserEquipment chuẩn của service này
 * đổi, để frontend khỏi phải nhớ ghi cả hai nơi. Best-effort: sync lỗi không
 * làm hỏng việc ghi UserEquipment của caller, vì việc sinh bài tập thật sự
 * đọc UserEquipment chứ không đọc bản sao cũ này.
 */
export async function syncAvailableEquipmentToUserProfile(
  userId: string,
  equipmentNames: string[],
): Promise<void> {
  try {
    await userServicePut(
      `/internal/profile/${encodeURIComponent(userId)}/available-equipment`,
      { availableEquipment: equipmentNames },
    );
  } catch (error) {
    logger.warn(
      { err: (error as Error).message, userId },
      "[equipment] legacy availableEquipment sync to user-service failed (non-blocking)",
    );
  }
}

// Toàn bộ lịch sử InBody (số đo thực tế — nguồn chuẩn của trạng thái cơ thể). Lỗi => mảng rỗng (có log);
// ngày lấy từ `date`, thiếu thì dùng `dateOnly`. Cần phân biệt "không có dữ liệu" với "không đọc được" thì dùng fetchInBodyHistoryStrict.
export async function fetchInBodyHistory(
  userId: string,
): Promise<InBodyEntrySnapshot[]> {
  try {
    const res = await userServiceGet(
      `/internal/inbody/${encodeURIComponent(userId)}`,
    );
    const raw: any[] = Array.isArray(res.data) ? res.data : [];
    return raw.map((e) => ({
      id: e.id,
      date: e.date ?? e.dateOnly,
      weight: e.weight,
      bodyFatPct: e.bodyFatPct ?? null,
      muscleMass: e.muscleMass,
      visceralFat: e.visceralFat ?? null,
      bmr: e.bmr ?? null,
      status: e.status ?? null,
    }));
  } catch (error) {
    logger.warn(
      { err: (error as Error).message, userId },
      "[training-cycle] inbody history fetch failed",
    );
    return [];
  }
}

/** Các bản ghi InBody có ngày trong [start, end], cũ nhất trước (lọc phía client sau khi tải cả lịch sử). */
export async function fetchInBodySeries(
  userId: string,
  start: Date,
  end: Date,
): Promise<InBodyEntrySnapshot[]> {
  const history = await fetchInBodyHistory(userId);
  return history
    .filter((e) => {
      const t = new Date(e.date).getTime();
      return t >= start.getTime() && t <= end.getTime();
    })
    .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
}

/** Một bản ghi InBody theo id — lịch sử không có endpoint theo id nên lọc phía client. */
export async function fetchInBodyById(
  userId: string,
  id: string,
): Promise<InBodyEntrySnapshot | null> {
  const history = await fetchInBodyHistory(userId);
  return history.find((e) => e.id === id) ?? null;
}

/** Bản ghi InBody mới nhất có ngày <= cutoff — một query có giới hạn ở phía
 * server (GET /internal/inbody/:userId/latest?before=..., tức
 * findLatestByUserIdOnOrBefore của user-service), không tải cả lịch sử rồi
 * lọc phía client. Sửa trong Gymini Adaptive Roadmap Production Closure:
 * vòng reconciliation của getCurrentForecast gọi hàm này một lần cho mỗi
 * phase đã hoàn thành — roadmap có N phase xong từng kéo N lần cả lịch sử
 * InBody qua HTTP; giờ chỉ còn N query một dòng (vẫn N lần gọi, nhưng mỗi
 * lần O(1) ở tầng DB, không phụ thuộc độ dài lịch sử — xem
 * docs/GYMINI_ADAPTIVE_ROADMAP_PRODUCTION_CLOSURE_DESIGN.md §6/§7/§8 để biết
 * vì sao số lần gọi theo phase được giữ nguyên ở đợt này). Lỗi => null. */
export async function fetchLatestInBodyOnOrBefore(
  userId: string,
  cutoff: Date,
): Promise<InBodyEntrySnapshot | null> {
  try {
    const res = await userServiceGet(
      `/internal/inbody/${encodeURIComponent(userId)}/latest`,
      { before: cutoff.toISOString() },
    );
    const e = res.data;
    if (!e) return null;
    return {
      id: e.id,
      date: e.date ?? e.dateOnly,
      weight: e.weight,
      bodyFatPct: e.bodyFatPct ?? null,
      muscleMass: e.muscleMass,
      visceralFat: e.visceralFat ?? null,
      bmr: e.bmr ?? null,
      status: e.status ?? null,
    };
  } catch (error) {
    logger.warn(
      { err: (error as Error).message, userId },
      "[training-cycle] latest-on-or-before inbody fetch failed",
    );
    return null;
  }
}

/** Phase 6 của docs/SESSION_FEEDBACK_AND_PT_PLAN_AUDIT.md — kiểm tra phân
 * quyền DUY NHẤT mà mọi endpoint PT/coach đọc dữ liệu client hay gán kế
 * hoạch được phép dựa vào. Gọi mới ở mỗi request, KHÔNG cache (hợp đồng có
 * thể bị hủy giữa hai request) — xem assertActivePtClientRelationship trong
 * coach.service.ts, nơi gọi duy nhất nên dùng hàm này. Fail closed: mọi
 * lỗi/timeout đều bị coi là "không active" (trả false). Thực tế phía
 * user-service quyết định `active` dựa trên hợp đồng ACTIVE. */
export async function isActivePtClientRelationship(
  ptUserId: string,
  clientUserId: string,
): Promise<boolean> {
  try {
    const res = await userServiceGet("/internal/contracts/active-relationship", {
      ptUserId,
      clientUserId,
    });
    return res.data?.active === true;
  } catch (error) {
    logger.warn(
      { err: (error as Error).message, ptUserId, clientUserId },
      "[coach] active PT-client relationship check failed — failing closed (denied)",
    );
    return false;
  }
}

/**
 * Roster chuẩn của PT (các hợp đồng ACTIVE). STRICT: lỗi nào cũng throw — sự cố không được bị hiểu thành "không có client", và
 * caller không bao giờ được quay sang dùng roster nhận từ request. Chỉ dùng để dựng view adherence nhiều client.
 */
export async function fetchActiveClientIdsStrict(ptUserId: string): Promise<string[]> {
  const res = await userServiceGet("/internal/contracts/active-clients", { ptUserId });
  const ids = res.data?.clientUserIds;
  if (!Array.isArray(ids) || !ids.every((x: unknown) => typeof x === "string")) throw new Error("active-clients: malformed response");
  return ids as string[];
}

/**
 * Phase 4.4 — các biến thể STRICT cho read model cần phân biệt "không có dữ
 * liệu" với "không đọc được". fetchInBodyHistory / fetchUserProfile ở trên
 * nuốt mọi lỗi thành []/null (đúng với caller của cycle, sai với phần coach
 * đọc, nơi lỗi truyền tải không được trông như "chưa có số đo").
 * Các hàm này throw khi lỗi mạng/HTTP; profile không tồn tại (404) trả null.
 */
export async function fetchInBodyHistoryStrict(userId: string): Promise<InBodyEntrySnapshot[]> {
  const res = await userServiceGet(`/internal/inbody/${encodeURIComponent(userId)}`);
  if (!Array.isArray(res.data)) throw new Error("Malformed InBody history response");
  return (res.data as any[]).map((e) => ({
    id: e.id,
    date: e.date ?? e.dateOnly,
    weight: e.weight,
    bodyFatPct: e.bodyFatPct ?? null,
    muscleMass: e.muscleMass,
    visceralFat: e.visceralFat ?? null,
    bmr: e.bmr ?? null,
    status: e.status ?? null,
  }));
}

// Chỉ lấy 4 field cân nặng/mục tiêu (goal, targetWeight, currentWeight, startingWeight) — đủ cho read model coach.
export async function fetchUserProfileStrict(userId: string): Promise<UserProfileSnapshot | null> {
  let res: { data: any };
  try {
    res = await userServiceGet(`/internal/profile/${encodeURIComponent(userId)}`);
  } catch (error) {
    if ((error as { response?: { status?: number } })?.response?.status === 404) return null;
    throw error;
  }
  const profile = res.data?.profile ?? res.data ?? null;
  if (!profile || typeof profile !== "object") return null;
  return {
    goal: profile.goal ?? null,
    targetWeight: profile.targetWeight ?? null,
    currentWeight: profile.currentWeight ?? null,
    startingWeight: profile.startingWeight ?? null,
  } as UserProfileSnapshot;
}
