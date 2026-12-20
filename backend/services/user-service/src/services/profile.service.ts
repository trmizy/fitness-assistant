import axios from "axios";
import { logger } from "@gym-coach/shared";
import { installLambdaAdapter, serviceBaseUrl } from "../clients/lambda-http.client";
import { profileRepository } from "../repositories/profile.repository";
import { locationRepository } from "../repositories/location.repository";
import { ptApplicationRepository } from "../repositories/pt_application.repository";
import type { ProfileDto } from "../models/profile.models";
import { authServiceClient } from "../clients/auth-service.client";
import { toSignedProfilePhotoUrl, toSignedOtherUserPhotoUrl } from "./s3-upload.service";
import { bootstrapNutritionSafe } from "../clients/fitness-service.client";

installLambdaAdapter();
const INTERNAL_SERVICE_SECRET =
  process.env.INTERNAL_SERVICE_SECRET ||
  "dev_internal_service_secret_change_in_production";

/**
 * Lấy hàng loạt danh tính từ auth-service cho các profile còn thiếu. Fail-safe.
 *
 * Dòng UserProfile ở đây do service nào chạm tới user đầu tiên tạo ra, nên firstName/lastName/email thường null dù auth-service có. Mọi chỗ hiển thị một người cho người khác (các bên của hợp đồng, danh sách client)
 * phải điền chúng, nếu không sẽ in ra UUID.
 */
export async function enrichProfilesWithAuthNames(
  profiles: Array<{
    userId: string;
    firstName: string | null;
    lastName: string | null;
    email?: string | null;
    [key: string]: any;
  }>,
): Promise<void> {
  const missing = profiles.filter((p) => !p.firstName && !p.lastName);
  const missingEmail = profiles.filter((p) => !p.email);
  const userIds = [
    ...new Set([...missing, ...missingEmail].map((p) => p.userId)),
  ];
  if (userIds.length === 0) return;
  try {
    const { data } = await authServiceClient.internalPost(
      "/auth/internal/users/batch",
      { userIds },
      { timeoutMs: 3000 },
    );
    const nameMap = new Map<
      string,
      {
        firstName: string | null;
        lastName: string | null;
        email: string | null;
      }
    >(
      (data?.users ?? []).map((u: any) => [
        u.id,
        {
          firstName: u.firstName ?? null,
          lastName: u.lastName ?? null,
          email: u.email ?? null,
        },
      ]),
    );
    for (const p of profiles) {
      const n = nameMap.get(p.userId);
      if (!n) continue;
      if (!p.firstName && !p.lastName) {
        p.firstName = n.firstName;
        p.lastName = n.lastName;
      }
      if (!p.email) p.email = n.email;
    }
  } catch {
    /* fail-safe: trả profile không có tên */
  }
}

async function syncRoleToPT(userId: string): Promise<void> {
  await authServiceClient.internalPatch(
    `/auth/internal/users/${userId}/role`,
    { role: "PT" },
    { timeoutMs: 5000 },
  );
}

async function syncRole(
  userId: string,
  role: "PT" | "CUSTOMER",
): Promise<void> {
  await authServiceClient.internalPatch(
    `/auth/internal/users/${userId}/role`,
    { role },
    { timeoutMs: 5000 },
  );
}

/**
 * PATCH /me/become-pt là route sống, có xác thực, mà CUSTOMER nào cũng gọi thẳng được (bỏ qua UI): trả `true` vô điều kiện ở đây từng cho ai cũng tự nâng mình lên PT mà không xác minh, vượt qua cả luồng duyệt đơn PT
 * (nộp -> admin duyệt -> approve) mà pt_application.service.ts ép trước khi gọi profileRepository.setIsPT. Cổng thật là cùng cổng của luồng đó: có đơn ứng tuyển với trạng thái APPROVED.
 */
async function canBecomePT(userId: string): Promise<boolean> {
  const application = await ptApplicationRepository.findByUserId(userId);
  return application?.status === "APPROVED";
}

export async function withSignedProfilePhoto<T extends { photoUrl?: string | null } | null>(
  profile: T,
): Promise<T> {
  if (!profile?.photoUrl) return profile;
  return {
    ...(profile as any),
    photoUrl: await toSignedProfilePhotoUrl(profile.photoUrl),
  };
}

/**
 * Hàm map dùng chung cho một object dạng profile thuộc về user KHÁC (các bên của hợp đồng, đối phương của buổi tập, ứng viên của đơn PT, ứng viên PT của agent). Trả bản sao với `photoUrl` đã ký; hình dạng giữ nguyên.
 */
export async function withSignedOtherUserPhoto<T extends { photoUrl?: string | null } | null | undefined>(
  profile: T,
): Promise<T> {
  if (!profile?.photoUrl) return profile;
  return {
    ...(profile as any),
    photoUrl: await toSignedOtherUserPhotoUrl(profile.photoUrl),
  };
}

/** Giống trên, cho map userId -> profile (giá trị được thay; lô chạy song song). */
export async function signOtherUserPhotosInMap<V extends { photoUrl?: string | null } | null | undefined>(
  map: Map<string, V>,
): Promise<void> {
  const entries = [...map.entries()];
  const signed = await Promise.all(entries.map(([, v]) => withSignedOtherUserPhoto(v)));
  entries.forEach(([k], i) => map.set(k, signed[i]));
}

function computeAgeFromDob(dateOfBirth: string): number {
  const dob = new Date(dateOfBirth);
  const now = new Date();
  let age = now.getFullYear() - dob.getFullYear();
  const m = now.getMonth() - dob.getMonth();
  if (m < 0 || (m === 0 && now.getDate() < dob.getDate())) age--;
  return age;
}

export const profileService = {
  async getProfile(userId: string) {
    const profile = await profileRepository.findByUserId(userId);
    return { profile: await withSignedProfilePhoto(profile ?? null) };
  },

  async upsertProfile(userId: string, data: ProfileDto) {
    const payload: Record<string, any> = { ...data };
    // D1.1: Validate search region against reference tables (no hard FK on UserProfile).
    // null searchProvinceCode means "Toàn quốc" and clears searchWardCode too.
    const hasSearchProvince = Object.prototype.hasOwnProperty.call(
      data,
      "searchProvinceCode",
    );
    const hasSearchWard = Object.prototype.hasOwnProperty.call(
      data,
      "searchWardCode",
    );
    if (hasSearchProvince || hasSearchWard) {
      if (data.searchWardCode != null && data.searchProvinceCode == null) {
        const err = new Error(
          "searchWardCode phải đi kèm searchProvinceCode",
        ) as Error & { status?: number; code?: string };
        err.status = 400;
        err.code = "INVALID_SEARCH_REGION";
        throw err;
      }
      if (data.searchProvinceCode === null) {
        payload.searchProvinceCode = null;
        payload.searchWardCode = null;
      } else if (data.searchProvinceCode != null) {
        const province = await locationRepository.findProvinceByCode(
          data.searchProvinceCode,
        );
        if (!province) {
          const err = new Error(
            `searchProvinceCode ${data.searchProvinceCode} không tồn tại`,
          ) as Error & { status?: number; code?: string };
          err.status = 400;
          err.code = "INVALID_SEARCH_REGION";
          throw err;
        }
        if (data.searchWardCode != null) {
          const ward = await locationRepository.findWardByCode(
            data.searchWardCode,
          );
          if (!ward || ward.provinceCode !== data.searchProvinceCode) {
            const err = new Error(
              `searchWardCode ${data.searchWardCode} không tồn tại hoặc không thuộc tỉnh ${data.searchProvinceCode}`,
            ) as Error & { status?: number; code?: string };
            err.status = 400;
            err.code = "INVALID_SEARCH_REGION";
            throw err;
          }
        } else if (!hasSearchWard) {
          const existingProfile = await profileRepository.findByUserId(userId);
          if (
            existingProfile &&
            existingProfile.searchProvinceCode !== data.searchProvinceCode
          ) {
            payload.searchWardCode = null;
          }
        }
      }
    }
    // Có dateOfBirth thì suy ra tuổi để các service phía sau nhất quán
    if (data.dateOfBirth) {
      payload.dateOfBirth = new Date(data.dateOfBirth);
      payload.age = computeAgeFromDob(data.dateOfBirth);
    }
    
    // Chuẩn hoá tên để tìm kiếm
    if ((data as any).firstName !== undefined) {
      payload.firstNameNormalized = (data as any).firstName 
        ? (data as any).firstName.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase() 
        : null;
    }
    if ((data as any).lastName !== undefined) {
      payload.lastNameNormalized = (data as any).lastName 
        ? (data as any).lastName.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase() 
        : null;
    }

    // Chỉ đọc trạng thái TRƯỚC khi ghi khi lần ghi này có thể là lúc hoàn tất onboarding, để mọi lần sửa profile bình thường (đa số lời gọi) không tốn thêm gì. hasCompletedOnboarding là cờ một chiều
    // (xem chú thích schema của UserProfile.hasCompletedOnboarding): chỉ một lần chuyển false -> true thật sự mới được kích hoạt bootstrap, không bao giờ một lần gửi lại onboarding đã hoàn tất.
    const wasIncomplete =
      data.hasCompletedOnboarding === true
        ? ((await profileRepository.findByUserId(userId))?.hasCompletedOnboarding !== true)
        : false;

    const profile = await profileRepository.upsert(userId, payload);
    const result: { profile: typeof profile; nutritionBootstrap?: unknown } = {
      profile: await withSignedProfilePhoto(profile),
    };

    if (wasIncomplete) {
      // Gọi SAU khi lần ghi profile đã commit (không phải trước) để lời gọi bootstrap đọc lại được một profile đã có đủ mọi trường của chính lần gửi này, kể cả lần gửi cùng request với cờ hoàn tất onboarding.
      const bootstrap = await bootstrapNutritionSafe(userId);
      if (bootstrap) result.nutritionBootstrap = bootstrap;
    }

    return result;
  },

  async becomePT(userId: string, currentRole: string) {
    if (currentRole === "PT") {
      throw new Error("User is already a PT");
    }
    if (currentRole !== "CUSTOMER" && currentRole !== "ADMIN") {
      throw new Error("Current role is not allowed to become PT");
    }

    const allowed = await canBecomePT(userId);
    if (!allowed) {
      throw new Error("PT application not allowed at this time");
    }

    await syncRoleToPT(userId);
    const profile = await profileRepository.setIsPT(userId, true);
    return { profile };
  },

  async deleteProfile(userId: string) {
    // Một transaction: người thường bị xoá dòng profile + InBody; PT/người nộp hồ sơ PT giữ dòng profile (danh tính nghề nghiệp, hợp đồng) và chỉ
    // bị xoá InBody + đưa dữ liệu cá nhân về mặc định. Lỗi thì ném ra (controller trả 500) và KHÔNG gọi dọn dẹp AI bên dưới. Cả hai nhánh trả cùng một dạng kết quả.
    await profileRepository.deleteProfileDataByUserId(userId);
    // Xoá dây chuyền các hội thoại AI (không chặn người dùng: việc xoá profile không chờ nó). Trên AWS Lambda
    // đi bằng invoke AI_LAMBDA_NAME (lambda://), ngoài ra là HTTP tới AI_SERVICE_URL (mặc định ai-service :3003).
    // Lỗi được ghi log cảnh báo (kèm userId, không kèm secret) thay vì nuốt im lặng.
    axios
      .delete(`${serviceBaseUrl("AI", "http://localhost:3003")}/internal/users/${userId}`, {
        headers: { "x-service-secret": INTERNAL_SERVICE_SECRET },
        timeout: 5000,
      })
      .catch((err: unknown) => {
        logger.warn("Không xoá được dữ liệu hội thoại AI của user đã xoá profile", {
          userId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    return { message: "Profile deleted successfully" };
  },

  async adminSetPTStatus(userId: string, isPT: boolean) {
    const targetRole: "PT" | "CUSTOMER" = isPT ? "PT" : "CUSTOMER";
    await syncRole(userId, targetRole);
    const profile = await profileRepository.setIsPTByUserId(userId, isPT);

    return { profile };
  },

  async toggleAcceptingClients(userId: string, isAccepting: boolean, reason?: string) {
    const profile = await profileRepository.updateAcceptingClients(userId, isAccepting, reason);
    return { profile };
  },
};
