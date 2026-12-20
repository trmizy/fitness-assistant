import { Prisma } from "../generated/prisma";

/**
 * Phân loại MỌI cột của UserProfile cho "Xoá dữ liệu hồ sơ" của huấn luyện viên (PT) và người đã nộp hồ sơ PT.
 *
 * Vì sao có hai nhóm: người dùng thường thì xoá hẳn dòng UserProfile (kéo theo ClientJourney, AgentContractDraft...). Với PT hoặc người đã nộp hồ sơ PT
 * thì KHÔNG xoá dòng: onDelete: Cascade sẽ xoá gói, địa điểm, ảnh, thống kê của PT và làm hỏng hợp đồng đang chạy (pt_applications còn FK RESTRICT
 * nên lệnh xoá còn trả 500). Thay vào đó chỉ đưa các cột dữ liệu cá nhân của vai trò người tập về mặc định/null (PROFILE_PERSONAL_RESET_DATA)
 * và giữ danh tính nghề nghiệp (PROFILE_KEPT_COLUMNS).
 *
 * Cột mới của UserProfile PHẢI được xếp vào đúng một trong hai danh sách: test profile-personal-data.test.ts đọc Prisma DMMF và đỏ nếu thiếu.
 * Trước khi xếp một cột vào nhóm xoá, grep xem PT discovery/listing/hợp đồng/lịch/admin có đọc nó không.
 */

/** Cột đưa về mặc định của schema (hoặc null). Cùng các dòng InBodyEntry/ClientJourney/AgentContractDraft bị xoá của user, đây là phần mà dòng xoá cascade sẽ mang đi với người thường. */
export const PROFILE_PERSONAL_RESET_DATA = {
  // nhân khẩu học
  dateOfBirth: null,
  age: null,
  gender: null,
  // số đo + mục tiêu
  heightCm: null,
  currentWeight: null,
  targetWeight: null,
  startingWeight: null,
  startingWeightSource: null,
  goal: null,
  goalIntent: Prisma.DbNull,
  // mức vận động, kinh nghiệm, sàng lọc an toàn
  activityLevel: null,
  experienceLevel: null,
  competesInSport: false,
  safetyScreeningStatus: "UNKNOWN",
  safetyScreeningFlags: [],
  injuries: [],
  // tuỳ chọn tập luyện
  preferredTrainingDays: [],
  availableEquipment: [],
  preferredSplit: null,
  // dinh dưỡng + vùng ăn uống
  dietaryPreference: null,
  nutritionBudgetLevel: null,
  region: null,
  // ngân sách tìm PT, vùng tìm kiếm của người tập (cột searchCity/District/Ward là của PT, giữ nguyên)
  ptBudgetVnd: null,
  searchProvinceCode: null,
  searchWardCode: null,
  // tuỳ chọn hiển thị của Settings
  unitSystem: "metric",
  energyUnit: "kcal",
  // Về trạng thái "chưa onboarding" như người dùng thường sau khi xoá. Chỉ guard role "client" đọc cờ này; PT (role "pt") không bị chặn (RequireOnboarding web + mobile).
  hasCompletedOnboarding: false,
} satisfies Prisma.UserProfileUpdateInput;

/**
 * Cột GIỮ NGUYÊN. Mỗi nhóm kèm lý do (đã grep nơi đọc trong user-service).
 */
export const PROFILE_KEPT_COLUMNS = [
  // định danh dòng
  "id", "userId", "createdAt", "updatedAt", "dataOrigin",
  // danh tính hiển thị của PT (tên, email: tìm kiếm admin/PT, hợp đồng, ảnh đại diện)
  "firstName", "lastName", "email", "firstNameNormalized", "lastNameNormalized", "photoUrl",
  // vai trò/trạng thái PT, niêm yết, khoá, mã giới thiệu
  "isPT", "ptSuspended", "listingVersion", "listingPublishedAt", "ptLockSeq", "referralCode",
  // PT discovery / listing: chuyên môn, nhận khách, khu vực (ghi bởi pt_application.repository), phòng gym
  "specialties", "isAcceptingClients", "notAcceptingReason", "searchCity", "searchDistrict", "searchWard", "gymId",
  // availability.service đồng bộ và đọc cột này để tính độ dài buổi của PT
  "sessionDurationMinutes",
] as const;
