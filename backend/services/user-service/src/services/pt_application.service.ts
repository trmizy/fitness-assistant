import axios from "axios";
import { logger } from "@gym-coach/shared";
import { ptApplicationRepository } from "../repositories/pt_application.repository";
import { profileRepository } from "../repositories/profile.repository";
import { PrismaClient, PTApplicationStatus } from "../generated/prisma";
import { ptApplicationsTotal } from "@gym-coach/shared";
import { signPtApplicationDocumentUrls } from "../utils/ptDocumentUrl.util";
import { assignReferralCodeIfMissing } from "../utils/referralCode";
import { availabilityService } from "./availability.service";
import { authServiceClient } from "../clients/auth-service.client";
import { notificationService } from "./notification.service";
import { ptApplicationReviewNotice } from "../utils/ptApplicationNotice.util";
import { profileNameFields } from "../utils/profileName.util";
import { ptTermsService, PT_TERMS_NOT_ACCEPTED } from "./pt-terms.service";
import { PT_TERMS_VERSION } from "./pt-terms";
import { toSignedOtherUserPhotoUrl } from "./s3-upload.service";
import { isValidPhoneNumber, PHONE_INVALID_MESSAGE } from "../utils/phone.util";
import { parseOptionalVnCoords } from "../utils/vn-coords.util";

/** An error the controller can answer with its own HTTP status and a machine-readable code. */
function httpError(message: string, status: number, code: string): Error & { status: number; code: string } {
  return Object.assign(new Error(message), { status, code });
}

const prisma = new PrismaClient();

/** Ứng viên bị từ chối vẫn được nộp lại, nhưng một tài khoản chỉ được phép bị từ chối tối đa chừng này lần. */
export const MAX_PT_APPLICATION_REJECTIONS = 3;
export const PT_APPLICATION_LIMIT_REACHED = "PT_APPLICATION_LIMIT_REACHED";
export const INVALID_APPLICATION_TRANSITION = "INVALID_APPLICATION_TRANSITION";
/** Tên hành động audit ghi mỗi lần một đơn bị từ chối (entityType PT_PROFILE, entityId = userId của ứng viên). */
export const PT_APPLICATION_REJECTED_AUDIT = "PT_APPLICATION_REJECTED";

/**
 * Số lần đơn PT của tài khoản này đã bị từ chối, tính từ audit trail (không thêm cột): mỗi lần từ chối có một dòng
 * PT_APPLICATION_REJECTED. Đơn đang REJECTED mà có từ trước khi có dòng audit (từ chối kiểu cũ) được tính là một lần.
 */
export async function countPtApplicationRejections(
  userId: string,
  currentStatus?: PTApplicationStatus | string | null,
): Promise<number> {
  const audited = await ptApplicationRepository.countRejectionAudits(userId, PT_APPLICATION_REJECTED_AUDIT);
  return audited === 0 && currentStatus === PTApplicationStatus.REJECTED ? 1 : audited;
}

// Chặn soạn/nộp đơn mới khi tài khoản đã bị từ chối đủ MAX_PT_APPLICATION_REJECTIONS lần (409).
async function assertRejectionLimitNotReached(userId: string, currentStatus?: PTApplicationStatus | string | null) {
  const rejections = await countPtApplicationRejections(userId, currentStatus);
  if (rejections >= MAX_PT_APPLICATION_REJECTIONS) {
    throw httpError(
      `Tài khoản đã bị từ chối ${MAX_PT_APPLICATION_REJECTIONS} lần nên không thể đăng ký làm huấn luyện viên nữa. Vui lòng liên hệ bộ phận hỗ trợ nếu cần xem xét lại.`,
      409,
      PT_APPLICATION_LIMIT_REACHED,
    );
  }
}

/**
 * Máy trạng thái khi admin duyệt đơn. Chỉ ứng viên mới chuyển DRAFT -> SUBMITTED và NEEDS_MORE_INFO -> SUBMITTED (submit()).
 * Admin chỉ xử lý được đơn đang chờ duyệt:
 *   SUBMITTED / UNDER_REVIEW -> UNDER_REVIEW | NEEDS_MORE_INFO | APPROVED | REJECTED
 * APPROVED -> APPROVED là no-op idempotent (xử lý trước khi tới bước kiểm này); mọi bước khác đi ra từ APPROVED, và mọi bước
 * đi ra từ REJECTED (trạng thái cuối của đơn đó), DRAFT hay NEEDS_MORE_INFO đều bị từ chối. Gỡ một PT đã duyệt đi qua luồng
 * tạm khoá / ngừng hoạt động PT, không đi qua hành động duyệt đơn.
 */
export const ADMIN_REVIEWABLE_STATUSES: readonly PTApplicationStatus[] = [
  PTApplicationStatus.SUBMITTED,
  PTApplicationStatus.UNDER_REVIEW,
];
export const ADMIN_REVIEW_TARGETS: readonly PTApplicationStatus[] = [
  PTApplicationStatus.UNDER_REVIEW,
  PTApplicationStatus.NEEDS_MORE_INFO,
  PTApplicationStatus.APPROVED,
  PTApplicationStatus.REJECTED,
];

/** Các trạng thái mà admin được thực hiện hành động duyệt (trang web dùng cùng quy tắc để ẩn nút). */
export function adminMayReview(current: PTApplicationStatus | string): boolean {
  return (ADMIN_REVIEWABLE_STATUSES as readonly string[]).includes(current);
}

// Ném 409 INVALID_APPLICATION_TRANSITION nếu bước chuyển trạng thái không hợp lệ; kèm lý do theo trạng thái hiện tại.
export function assertAdminTransition(current: PTApplicationStatus, target: PTApplicationStatus) {
  if (adminMayReview(current) && (ADMIN_REVIEW_TARGETS as readonly string[]).includes(target)) return;
  const why: Record<string, string> = {
    DRAFT: "Đơn còn là bản nháp - chỉ người nộp đơn mới nộp được.",
    NEEDS_MORE_INFO: "Đơn đang chờ người nộp bổ sung - chỉ người nộp đơn mới nộp lại được.",
    APPROVED: "Đơn đã được duyệt - muốn gỡ huấn luyện viên hãy dùng chức năng tạm khóa / ngừng hoạt động huấn luyện viên.",
    REJECTED: "Đơn đã bị từ chối - người nộp phải nộp đơn mới.",
  };
  throw httpError(
    `Không thể chuyển đơn từ trạng thái hiện tại sang trạng thái này. ${why[current] ?? ""}`.trim(),
    409,
    INVALID_APPLICATION_TRANSITION,
  );
}

// Địa chỉ chat-service và secret nội bộ để đẩy thông báo realtime cho admin khi có đơn mới.
const CHAT_SERVICE_URL =
  process.env.CHAT_SERVICE_URL || "http://chat-service:3005";
const INTERNAL_API_SECRET = process.env.INTERNAL_API_SECRET || "";

/**
 * Lấy thông tin cơ bản (firstName, lastName, email) của user từ auth-service theo userId (timeout 3 giây).
 * Lỗi nào cũng trả null (fail-safe: không làm hỏng response chính).
 */
async function fetchAuthUserInfo(userId: string): Promise<{
  firstName: string | null;
  lastName: string | null;
  email: string;
} | null> {
  try {
    const { data } = await authServiceClient.internalGet(
      `/auth/internal/users/${userId}`,
      { timeoutMs: 3000 },
    );
    const u = data?.user ?? data;
    return {
      firstName: u?.firstName ?? u?.first_name ?? null,
      lastName: u?.lastName ?? u?.last_name ?? null,
      email: u?.email ?? "",
    };
  } catch (err: any) {
    logger.warn(
      { err: err?.message, userId },
      "fetchAuthUserInfo: could not fetch from auth-service",
    );
    return null;
  }
}

/**
 * Enrich a PTApplication record with user display info.
 * Priority: auth-service data > cached userProfile fields.
 */
/**
 * Đơn ứng tuyển nhúng cả dòng `userProfile`, trong đó có `ptLockSeq` là BIGINT của Postgres (BigInt của Prisma).
 * `JSON.stringify` ném lỗi "Do not know how to serialize a BigInt" với kiểu này, nên mọi response danh sách/chi tiết của admin
 * chứa một PT từng bị khoá (lệnh khoá PT đặt ptLockSeq và không bao giờ xoá) đều chết với 500; lỗi phụ thuộc từng dòng nên chỉ một
 * số dòng APPROVED làm hỏng cả danh sách. Số thứ tự này là trạng thái sắp xếp nội bộ của luồng khoá và màn duyệt không cần,
 * nên bỏ nó khỏi dữ liệu trả về thay vì cố chuyển thành chuỗi.
 */
export function withoutInternalProfileFields<T extends { userProfile?: any }>(app: T): T {
  const profile = app?.userProfile;
  if (!profile || typeof profile !== "object" || !("ptLockSeq" in profile)) return app;
  const { ptLockSeq: _ptLockSeq, ...safeProfile } = profile;
  return { ...app, userProfile: safeProfile };
}

/**
 * Danh sách admin tìm theo `user_profiles.email` ngay trong SQL, nhưng dòng profile thường chưa có email (email được lấy từ auth-service
 * lúc hiển thị). Khi lần lấy hiển thị tìm được email thì lưu lại: chỉ điền vào cột đang RỖNG, best-effort, không chặn hay làm lỗi response.
 */
export function persistMissingProfileEmail(
  profile: { userId?: string | null; email?: string | null } | null | undefined,
  authEmail: string | null | undefined,
  repo: { backfillEmail: (userId: string, email: string) => Promise<unknown> } = profileRepository,
): void {
  const email = (authEmail ?? "").trim();
  if (!profile?.userId || profile.email || !email) return;
  void Promise.resolve()
    .then(() => repo.backfillEmail(profile.userId as string, email))
    .catch((err: any) => logger.warn({ err: err?.message, userId: profile.userId }, "PT application: could not backfill profile email"));
}

/** Người nộp đơn là user khác với người đọc (admin duyệt) hoặc chính người đó: dù trường hợp nào `userProfile.photoUrl` cũng phải được ký trước khi trả ra. */
async function enrichWithUserInfo(rawApp: any): Promise<any> {
  const enriched = await enrichWithUserNames(rawApp);
  return withSignedApplicantPhoto(enriched);
}

async function withSignedApplicantPhoto<T extends { userProfile?: any }>(app: T): Promise<T> {
  const profile = app?.userProfile;
  if (!profile?.photoUrl) return app;
  return { ...app, userProfile: { ...profile, photoUrl: await toSignedOtherUserPhotoUrl(profile.photoUrl) } };
}

async function enrichWithUserNames(rawApp: any): Promise<any> {
  const app = withoutInternalProfileFields(rawApp);
  const userId = app.userProfile?.userId;
  if (!userId) return app;

  // Profile đã có sẵn firstName và email thì dùng luôn, khỏi gọi auth-service
  if (app.userProfile?.firstName && app.userProfile?.email) {
    return app;
  }

  const authInfo = await fetchAuthUserInfo(userId);
  if (!authInfo) return app;
  persistMissingProfileEmail(app.userProfile, authInfo.email);

  return {
    ...app,
    userProfile: {
      ...app.userProfile,
      firstName: app.userProfile?.firstName || authInfo.firstName,
      lastName: app.userProfile?.lastName || authInfo.lastName,
      email: app.userProfile?.email || authInfo.email,
    },
  };
}

// Kiểm tra mã tỉnh/phường của nơi cư trú và các nơi tập (phường phải thuộc đúng tỉnh); bỏ qua các dòng nơi tập hoàn toàn trống.
async function validateLocationData(data: any): Promise<void> {
  const {
    residenceProvinceCode,
    residenceWardCode,
    applicationTrainingLocations,
  } = data;

  // Nơi cư trú (nếu có)
  if (residenceProvinceCode) {
    const p = await prisma.vietnamProvince.findUnique({
      where: { code: Number(residenceProvinceCode) },
    });
    if (!p)
      throw new Error(
        `residenceProvinceCode ${residenceProvinceCode} không hợp lệ`,
      );
    if (residenceWardCode) {
      const w = await prisma.vietnamWard.findUnique({
        where: { code: Number(residenceWardCode) },
      });
      if (!w || w.provinceCode !== Number(residenceProvinceCode)) {
        throw new Error("residenceWardCode không thuộc tỉnh đã chọn");
      }
    }
  }

  // Bỏ các dòng nơi tập hoàn toàn trống
  const rawLocations: any[] = applicationTrainingLocations ?? [];
  const normalizedLocations = rawLocations.filter(
    (loc: any) =>
      loc?.provinceCode || loc?.gymName?.trim() || loc?.addressLine?.trim(),
  );

  // Kiểm từng nơi tập còn lại; toạ độ hợp lệ được chuẩn hoá ghi ngược vào loc
  for (const loc of normalizedLocations) {
    if (!loc.provinceCode)
      throw new Error("provinceCode bắt buộc trong training location");
    const p = await prisma.vietnamProvince.findUnique({
      where: { code: Number(loc.provinceCode) },
    });
    if (!p)
      throw new Error(
        `provinceCode ${loc.provinceCode} trong training location không hợp lệ`,
      );
    if (loc.wardCode) {
      const w = await prisma.vietnamWard.findUnique({
        where: { code: Number(loc.wardCode) },
      });
      if (!w || w.provinceCode !== Number(loc.provinceCode)) {
        throw new Error(
          `wardCode ${loc.wardCode} không thuộc tỉnh ${loc.provinceCode}`,
        );
      }
    }
    if (loc.gymName && String(loc.gymName).length > 120) {
      throw new Error("gymName tối đa 120 ký tự");
    }
    if (loc.addressLine && String(loc.addressLine).length > 255) {
      throw new Error("addressLine tối đa 255 ký tự");
    }
    const coords = parseOptionalVnCoords(loc.latitude, loc.longitude);
    if (coords.present) {
      loc.latitude = coords.latitude;
      loc.longitude = coords.longitude;
    }
  }
}

// Các trường giá nếu có thì phải là số không âm.
async function validatePriceFields(data: any): Promise<void> {
  const priceFields = [
    "onlinePricePerSession",
    "offlinePricePerSession",
    "onlinePackagePrice",
    "offlinePackagePrice",
    "packagePrice",
    "monthlyProgramPrice",
    "desiredSessionPrice",
  ];
  for (const field of priceFields) {
    const raw = data[field];
    if (raw !== undefined && raw !== null && raw !== "") {
      const num = Number(raw);
      if (Number.isNaN(num) || num < 0) {
        throw new Error(`${field} phải là số không âm`);
      }
    }
  }
}

/** Số điện thoại nếu có thì phải đúng dạng (rỗng/không có vẫn được với bản nháp; lúc nộp thì bắt buộc). */
function validatePhoneField(data: any): void {
  const raw = data?.phoneNumber;
  if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) return;
  if (!isValidPhoneNumber(raw)) throw httpError(PHONE_INVALID_MESSAGE, 400, "INVALID_PHONE_NUMBER");
}

/**
 * Số năm kinh nghiệm được lưu dạng chuỗi. Chấp nhận số nguyên 0-60 ("3", 3) hoặc một trong năm nhóm mà ô chọn trên web và chip trên mobile
 * gửi ("<1", "1-3", "3-5", "5-10", "10+"). Văn bản tự do ("abc") và số lẻ ("3.5") bị từ chối. Rỗng/không có vẫn được với bản nháp
 * (lúc nộp thì bắt buộc).
 */
const EXPERIENCE_BANDS = new Set(["<1", "1-3", "3-5", "5-10", "10+"]);
export function validateYearsOfExperienceField(data: any): void {
  const raw = data?.yearsOfExperience;
  if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) return;
  const text = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim() : "";
  const isWholeNumber = /^\d{1,2}$/.test(text) && Number(text) >= 0 && Number(text) <= 60;
  if (isWholeNumber || EXPERIENCE_BANDS.has(text)) return;
  throw httpError("Số năm kinh nghiệm phải là số nguyên từ 0 đến 60", 400, "INVALID_YEARS_OF_EXPERIENCE");
}

// Đổi vai trò của user thành PT bên auth-service (nơi duy nhất giữ role) qua endpoint nội bộ.
async function syncRoleToPT(userId: string): Promise<void> {
  try {
    await authServiceClient.internalPatch(
      `/auth/internal/users/${userId}/role`,
      { role: "PT" },
      { timeoutMs: 5000 },
    );
  } catch (err: any) {
    // The applicant has no login account in auth-service (e.g. a seeded profile that only exists in
    // this service). Say so, instead of surfacing "auth-service responded 4xx/5xx" to the admin.
    if (err?.response?.status === 404) {
      throw new Error("Hồ sơ này chưa có tài khoản đăng nhập (auth-service không tìm thấy người dùng) nên không thể duyệt thành PT.");
    }
    throw err;
  }
}

export const ptApplicationService = {
  async getMe(userId: string) {
    const app = await ptApplicationRepository.findByUserId(userId);
    if (app) {
      const signed = signPtApplicationDocumentUrls(app);
      // Cho ứng viên biết còn bao nhiêu lượt nộp đơn.
      const rejectionCount = await countPtApplicationRejections(userId, app.status);
      (signed as any).rejectionCount = rejectionCount;
      (signed as any).maxRejections = MAX_PT_APPLICATION_REJECTIONS;
      (signed as any).remainingAttempts = Math.max(0, MAX_PT_APPLICATION_REJECTIONS - rejectionCount);
      // Lịch rảnh đọc trực tiếp từ PTAvailability, không lưu trong PTApplication
      const avail = await availabilityService.getAvailability(userId);
      (signed as any).availabilityBlocks = avail.map((a: any) => ({
        dayOfWeek: a.dayOfWeek,
        startTime: a.startTime,
        endTime: a.endTime,
      }));
      return signed;
    }
    return app;
  },

  async saveDraft(userId: string, data: any) {
    // Tài khoản mới đăng ký chưa có dòng UserProfile (profile chỉ được ghi khi user điền onboarding), nhưng việc ứng tuyển làm PT
    // không được phụ thuộc vào đó. Tạo profile rỗng tối thiểu khi cần bằng upsert (hai request đầu tiên đồng thời không đụng nhau),
    // cờ onboarding giữ nguyên false để sau đó vẫn được mời làm onboarding bình thường.
    const profile =
      (await profileRepository.findByUserId(userId)) ?? (await profileRepository.upsert(userId, {}));

    // Đã là PT thì không nộp đơn nữa
    if (profile.isPT) throw new Error("Bạn đã là huấn luyện viên");

    // Đơn đã nộp/đang duyệt/đã duyệt thì không được sửa bản nháp (chỉ DRAFT, NEEDS_MORE_INFO, REJECTED mới sửa được)
    const existing = await ptApplicationRepository.findByUserId(userId);
    // Ứng viên bị từ chối được làm lại từ đầu (REJECTED -> DRAFT ở bên dưới), cho tới khi tài khoản bị từ chối
    // MAX_PT_APPLICATION_REJECTIONS lần.
    await assertRejectionLimitNotReached(userId, existing?.status);
    if (existing && !["DRAFT", "NEEDS_MORE_INFO", "REJECTED"].includes(existing.status)) {
      throw new Error(
        "Không thể sửa bản nháp khi đơn ứng tuyển đang được xét duyệt hoặc đã có kết quả",
      );
    }

    // Kiểm dữ liệu địa điểm, giá, số điện thoại, kinh nghiệm trước khi ghi
    await validateLocationData(data);
    await validatePriceFields(data);
    validatePhoneField(data);
    validateYearsOfExperienceField(data);
    if (typeof data?.yearsOfExperience === "number") data.yearsOfExperience = String(data.yearsOfExperience);

    // Lịch rảnh ghi thẳng vào PTAvailability
    if (data.availabilityBlocks) {
      await availabilityService.setAvailability(userId, data.availabilityBlocks);
      // Bỏ khỏi data để không lẫn vào trường JSON của PTApplication
      delete data.availabilityBlocks;
    }

    const saved = await ptApplicationRepository.upsertDraft(profile.id, data);
    if (existing?.status === PTApplicationStatus.REJECTED) {
      // Lượt nộp mới: mở lại chính dòng đó thành DRAFT sạch. Lý do từ chối cũ vẫn còn trong audit trail.
      await ptApplicationRepository.updateStatus(existing.id, PTApplicationStatus.DRAFT, {
        rejectionReason: null,
        adminNote: null,
        reviewedAt: null,
        reviewedByUserId: null,
        approvedAt: null,
        submittedAt: null,
      });
      return ptApplicationRepository.findByUserId(userId);
    }
    return saved;
  },

  /**
   * Nộp đơn. Ứng viên phải đã xác nhận điều khoản PT HIỆN HÀNH: hoặc đã có bản ghi cho phiên bản này, hoặc gửi kèm `termsVersion`
   * bằng phiên bản hiện hành trong chính lần gọi này (ô đã tick), khi đó được ghi với nguồn APPLICATION. Thiếu cả hai thì từ chối
   * (409 PT_TERMS_NOT_ACCEPTED) và đơn giữ nguyên như cũ.
   */
  async submit(
    userId: string,
    opts: { termsVersion?: string; meta?: { ipAddress?: string | null; userAgent?: string | null } } = {},
  ) {
    const app = await ptApplicationRepository.findByUserId(userId);
    if (!app) throw new Error("Chưa có đơn ứng tuyển nào để nộp");
    await assertRejectionLimitNotReached(userId, app.status);
    if (!["DRAFT", "NEEDS_MORE_INFO", "REJECTED"].includes(app.status)) {
      throw new Error("Đơn ứng tuyển đã được nộp hoặc đã có kết quả");
    }

    // Các trường bắt buộc phải có trước khi nộp
    const requiredFields = [
      "phoneNumber",
      "nationalIdNumber",
      "currentAddress",
      "idCardFrontUrl",
      "idCardBackUrl",
      "portraitPhotoUrl",
      "yearsOfExperience",
      "serviceMode",
    ];

    for (const field of requiredFields) {
      if (!(app as any)[field]) {
        throw new Error(`Thiếu thông tin bắt buộc để nộp đơn: ${field}`);
      }
    }
    // Bản nháp lưu từ trước khi có kiểm tra định dạng có thể còn số điện thoại rác.
    validatePhoneField({ phoneNumber: app.phoneNumber });

    if (app.mainSpecialties.length === 0) {
      throw new Error("Cần chọn ít nhất một chuyên môn");
    }

    // Kiểm tra giá theo hình thức dịch vụ (ONLINE / OFFLINE / HYBRID)
    const mode = app.serviceMode;
    if (mode === "ONLINE") {
      const p = app.onlinePricePerSession ?? app.desiredSessionPrice ?? 0;
      if (p <= 0) throw new Error("Cần nhập giá per-session ONLINE > 0");
    } else if (mode === "OFFLINE") {
      const p = app.offlinePricePerSession ?? app.desiredSessionPrice ?? 0;
      if (p <= 0) throw new Error("Cần nhập giá per-session OFFLINE > 0");
    } else if (mode === "HYBRID") {
      if (!((app.onlinePricePerSession ?? 0) > 0))
        throw new Error("Cần nhập giá per-session ONLINE > 0");
      if (!((app.offlinePricePerSession ?? 0) > 0))
        throw new Error("Cần nhập giá per-session OFFLINE > 0");
    } else {
      const hasAny =
        (app.desiredSessionPrice ?? 0) > 0 ||
        (app.onlinePricePerSession ?? 0) > 0 ||
        (app.offlinePricePerSession ?? 0) > 0;
      if (!hasAny)
        throw new Error("Cần nhập ít nhất một mức giá per-session > 0");
    }

    // Package price: nếu nhập thì > 0
    const pkgFields: [string, number | null][] = [
      ["onlinePackagePrice", app.onlinePackagePrice],
      ["offlinePackagePrice", app.offlinePackagePrice],
      ["packagePrice", app.packagePrice],
    ];
    for (const [field, val] of pkgFields) {
      if (val != null && val <= 0) throw new Error(`${field} phải > 0`);
    }
    const hasAnyPkg =
      (app.onlinePackagePrice ?? 0) > 0 ||
      (app.offlinePackagePrice ?? 0) > 0 ||
      (app.packagePrice ?? 0) > 0;
    if (hasAnyPkg && (!app.sessionsPerPackage || app.sessionsPerPackage <= 0)) {
      throw new Error("sessionsPerPackage phải > 0 khi có package price");
    }

    // OFFLINE/HYBRID: lúc nộp phải có ít nhất 1 nơi tập hợp lệ
    if (mode === "OFFLINE" || mode === "HYBRID") {
      const rawLocs: any[] = (app as any).applicationTrainingLocations ?? [];
      const validLocs = rawLocs.filter(
        (loc: any) =>
          loc?.provinceCode &&
          (loc?.gymName?.trim() || loc?.addressLine?.trim()),
      );
      if (validLocs.length === 0) {
        throw new Error(
          "Dịch vụ Offline/Hybrid cần ít nhất 1 nơi luyện tập hợp lệ (chọn tỉnh và tên phòng gym hoặc địa chỉ)",
        );
      }
    }

    // Cổng cuối (mọi kiểm tra khác đã qua): ghi lại xác nhận điều khoản ứng viên vừa đưa ra, hoặc yêu cầu đã có sẵn.
    // Phiên bản sai/cũ bị từ chối, kèm phiên bản hiện hành trong body.
    if (!(await ptTermsService.hasAcceptedCurrent(userId))) {
      if (opts.termsVersion === undefined) {
        throw Object.assign(
          new Error("Bạn cần đồng ý Điều khoản dành cho Huấn luyện viên trước khi nộp hồ sơ."),
          { status: 409, code: PT_TERMS_NOT_ACCEPTED, termsVersion: PT_TERMS_VERSION },
        );
      }
      await ptTermsService.accept(userId, opts.termsVersion, "APPLICATION", opts.meta);
    }

    const updated = await ptApplicationRepository.updateStatus(
      app.id,
      PTApplicationStatus.SUBMITTED,
      {
        submittedAt: new Date(),
        // Nộp lại sau khi bị từ chối thì xoá sạch dấu vết duyệt cũ trên đơn (lần từ chối vẫn còn trong audit trail).
        ...(app.status === "REJECTED"
          ? { rejectionReason: null, adminNote: null, reviewedAt: null, reviewedByUserId: null, approvedAt: null }
          : {}),
      },
    );

    // Báo admin theo thời gian thực qua chat-service (fire-and-forget, không lưu DB, lỗi chỉ log warning).
    // TODO: lưu vào DB khi user-service lấy được danh sách id admin (role chỉ có ở auth-service)
    axios
      .post(
        `${CHAT_SERVICE_URL}/internal/push-notification`,
        {
          adminBroadcast: true,
          notification: {
            id: `pt-app-${updated.id}`,
            text: "Có hồ sơ PT mới cần xét duyệt",
            eventType: "PT_APPLICATION_SUBMITTED",
            entityType: "PT_APPLICATION",
            entityId: updated.id,
            link: "/admin/pt-applications",
            unread: true,
            createdAt: new Date().toISOString(),
          },
        },
        {
          timeout: 3000,
          headers: { "x-internal-secret": INTERNAL_API_SECRET },
        },
      )
      .catch((err: any) =>
        logger.warn({ err }, "Failed to push admin realtime notification"),
      );

    ptApplicationsTotal.inc({ status: "SUBMITTED" });
    return updated;
  },

  async adminReviewAction(id: string, action: string, payload: any, reviewerUserId: string) {
    const app = await ptApplicationRepository.findById(id);
    if (!app) throw httpError("Không tìm thấy đơn ứng tuyển", 404, "PT_APPLICATION_NOT_FOUND");

    // Chuẩn hoá tên hành động (frontend có thể gửi dạng ngắn)
    const actionAliases: Record<string, string> = {
      APPROVE: "APPROVED",
      REJECT: "REJECTED",
      REQUEST_INFO: "NEEDS_MORE_INFO",
    };
    const normalizedAction = actionAliases[action] || action;

    const statusMap: Record<string, PTApplicationStatus> = {
      UNDER_REVIEW: PTApplicationStatus.UNDER_REVIEW,
      NEEDS_MORE_INFO: PTApplicationStatus.NEEDS_MORE_INFO,
      APPROVED: PTApplicationStatus.APPROVED,
      REJECTED: PTApplicationStatus.REJECTED,
    };

    const status = statusMap[normalizedAction];
    if (!status) throw httpError(`Hành động không hợp lệ: ${action}`, 400, "INVALID_REVIEW_ACTION");

    // Duyệt một đơn đã APPROVED là no-op, trả về trạng thái hiện tại: không đồng bộ role lần hai, không ghi lại địa điểm,
    // không gửi thêm thông báo "đã duyệt", không ghi đè người duyệt/thời điểm duyệt.
    if (normalizedAction === "APPROVED" && app.status === PTApplicationStatus.APPROVED) {
      return signPtApplicationDocumentUrls(await enrichWithUserInfo(app));
    }

    // Máy trạng thái: bước chuyển không hợp lệ trả 409 và không ghi gì (không đồng bộ role, không thông báo).
    assertAdminTransition(app.status, status);

    // Ghi AI đã thao tác trên mọi hành động duyệt (không chỉ khi duyệt xong), để từ chối hay yêu cầu bổ sung cũng có người chịu
    // trách nhiệm như duyệt. reviewerUserId lấy từ danh tính đã xác minh của người gọi (req.user.id ở controller), không lấy từ body.
    const extra: any = { reviewedAt: new Date(), reviewedByUserId: reviewerUserId };

    if (normalizedAction === "REJECTED") {
      if (!payload.rejectionReason)
        throw new Error("Cần nhập lý do từ chối");
      extra.rejectionReason = payload.rejectionReason;
    }

    if (normalizedAction === "NEEDS_MORE_INFO") {
      if (!payload.adminNote)
        throw new Error("Cần nhập nội dung yêu cầu bổ sung thông tin");
      extra.adminNote = payload.adminNote;
    }

    if (normalizedAction === "APPROVED") {
      extra.approvedAt = new Date();
      // Đơn từng bị từ chối rồi được duyệt không được giữ lý do từ chối cũ bên cạnh trạng thái "đã duyệt". Lý do không mất:
      // đã nằm trong thông báo từ chối gửi cho ứng viên; log bên dưới ghi lại nội dung vừa xoá.
      if (app.rejectionReason) {
        extra.rejectionReason = null;
        logger.info(
          { applicationId: id, reviewerUserId, clearedRejectionReason: app.rejectionReason },
          "PT application approved: previous rejection reason cleared from the application",
        );
      }

      // Đổi role sang PT ở auth-service trước, rồi đánh dấu isPT trong profile và cấp mã giới thiệu nếu chưa có
      await syncRoleToPT(app.userProfile.userId);
      await profileRepository.setIsPT(app.userProfile.userId, true);
      await assignReferralCodeIfMissing(app.userProfile.userId);

      // PT mới phải tìm được theo tên: chép tên từ auth-service vào các cột riêng (có thể tìm kiếm) của profile nếu còn trống.
      // Best-effort, duyệt không bao giờ thất bại vì bước này.
      if (!app.userProfile.firstName && !app.userProfile.lastName) {
        const authInfo = await fetchAuthUserInfo(app.userProfile.userId);
        const names = profileNameFields(authInfo?.firstName, authInfo?.lastName);
        if (names) {
          await profileRepository
            .backfillNames(app.userProfile.userId, names)
            .catch((err: any) => logger.warn({ err: err?.message }, "PT approval: could not backfill profile name"));
        }
      }

      // Admin cũng tìm PT theo email: giữ email từ auth-service trong profile khi cột còn trống. Best-effort.
      if (!app.userProfile.email) {
        const authInfo = await fetchAuthUserInfo(app.userProfile.userId);
        persistMissingProfileEmail(app.userProfile, authInfo?.email);
      }

      // Tạo PTTrainingLocation từ đơn (idempotent: xoá các bản đã tạo ở lần duyệt thử trước rồi tạo lại trong một transaction)
      const rawLocations: any[] =
        (app as any).applicationTrainingLocations ?? [];
      if (rawLocations.length > 0) {
        await prisma.$transaction(async (tx) => {
          // MVP: xoá cứng các địa điểm sinh ra từ lần duyệt thử trước
          await tx.pTTrainingLocation.deleteMany({
            where: { ptUserId: app.userProfile.userId },
          });

          // Chuẩn hoá địa điểm chính: chỉ một dòng isPrimary=true (mặc định dòng đầu nếu không dòng nào được đánh dấu)
          const primaryIdx = rawLocations.findIndex(
            (l: any) => l.isPrimary === true,
          );
          const resolvedPrimaryIdx = primaryIdx >= 0 ? primaryIdx : 0;

          await tx.pTTrainingLocation.createMany({
            data: rawLocations.map((loc: any, i: number) => {
              const coords = parseOptionalVnCoords(loc.latitude, loc.longitude);
              return {
                ptUserId: app.userProfile.userId,
                provinceCode: Number(loc.provinceCode),
                wardCode: loc.wardCode ? Number(loc.wardCode) : null,
                gymName: loc.gymName ?? null,
                addressLine: loc.addressLine ?? null,
                legacyDistrictName: loc.legacyDistrictName ?? null,
                latitude: coords.present ? coords.latitude : null,
                longitude: coords.present ? coords.longitude : null,
                isPrimary: i === resolvedPrimaryIdx,
                isActive: true,
                note: loc.note ?? null,
              };
            }),
          });
        });
      }
    }

    ptApplicationsTotal.inc({ status: normalizedAction });
    if (normalizedAction === "REJECTED") {
      // Mỗi lần từ chối một dòng audit bền vững: giới hạn 3 lần đếm trên chính các dòng này. Ghi TRƯỚC khi đổi trạng thái và cho phép
      // ném lỗi, nên không thể có một lần từ chối đã thành trạng thái mà không được đếm.
      await ptApplicationRepository.recordRejectionAudit({
        action: PT_APPLICATION_REJECTED_AUDIT,
        reviewerUserId,
        applicantUserId: app.userProfile.userId,
        applicationId: id,
        rejectionReason: extra.rejectionReason,
      });
    }
    await ptApplicationRepository.updateStatus(id, status, extra);

    // Báo kết quả cho ứng viên.
    const notice = ptApplicationReviewNotice(normalizedAction, extra.rejectionReason ?? undefined);
    if (notice) {
      // Vừa lưu vừa đẩy, để ứng viên đang offline vẫn thấy kết quả trong danh sách thông báo. Lỗi ở bước này không làm hỏng việc duyệt.
      await notificationService
        .create({
          userId: app.userProfile.userId,
          text: notice.text,
          eventType: "PT_APPLICATION_REVIEWED",
          entityType: "PT_APPLICATION",
          entityId: id,
          link: notice.link,
        })
        .catch(() => undefined);
    }
    // Đọc lại đơn đầy đủ kèm userProfile và bổ sung tên/email từ auth-service
    const updated = await ptApplicationRepository.findById(id);
    if (!updated) throw httpError("Không tìm thấy đơn ứng tuyển", 404, "PT_APPLICATION_NOT_FOUND");
    return signPtApplicationDocumentUrls(await enrichWithUserInfo(updated));
  },

  async countApplications(filters: any) {
    return ptApplicationRepository.countAll(filters);
  },

  /** Không truyền `paging` thì trả mọi đơn khớp (giữ nguyên hành vi cũ cho các caller hiện có). */
  async listApplications(filters: any, paging?: { page: number; limit: number }) {
    const apps = await ptApplicationRepository.findAll(filters, paging);
    // Bổ sung thông tin user từ auth-service cho mọi đơn (song song). Một dòng không bổ sung/ký link được không được làm hỏng
    // cả danh sách admin: dòng đó được log và trả về không bổ sung.
    return Promise.all(
      apps.map(async (app: any) => {
        try {
          return signPtApplicationDocumentUrls(await enrichWithUserInfo(app));
        } catch (err: any) {
          logger.error(
            { err: err?.message, applicationId: app?.id },
            "listApplications: row could not be prepared, returned unenriched",
          );
          return withoutInternalProfileFields(app);
        }
      }),
    );
  },

  async getById(id: string) {
    const app = await ptApplicationRepository.findById(id);
    if (!app) return null;
    
    const enriched = signPtApplicationDocumentUrls(await enrichWithUserInfo(app));
    // Đính kèm lịch rảnh từ PTAvailability cho admin
    const avail = await availabilityService.getAvailability(app.userProfile.userId);
    (enriched as any).availabilityBlocks = avail.map((a: any) => ({
      dayOfWeek: a.dayOfWeek,
      startTime: a.startTime,
      endTime: a.endTime,
    }));
    return enriched;
  },
};
