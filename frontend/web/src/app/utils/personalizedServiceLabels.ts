/**
 * Nhãn tiếng Việt cho dịch vụ PT cá nhân hoá (Chợ kế hoạch + trang đơn 1-1).
 * Server lưu mã enum; người dùng không bao giờ phải thấy "PERSONALIZED", "INTAKE_PENDING", "MUSCLE_GAIN"...
 * Mã lạ (dữ liệu cũ nhập tay) được giữ nguyên thay vì nuốt mất.
 */
import { GENDER_VI, GOAL_VI } from "./labels.vi";

export const SERVICE_TYPE_VI: Record<string, string> = {
  PERSONALIZED_WORKOUT: "Kế hoạch tập cá nhân hoá",
  PERSONALIZED_NUTRITION: "Tư vấn dinh dưỡng cá nhân hoá",
  WORKOUT_AND_NUTRITION: "Tập luyện + dinh dưỡng",
  ONLINE_COACHING: "Huấn luyện trực tuyến",
};

export const LEVEL_VI: Record<string, string> = {
  BEGINNER: "Mới bắt đầu",
  INTERMEDIATE: "Đã biết tập",
  ADVANCED: "Nâng cao",
};

export const TRAINING_LOCATION_VI: Record<string, string> = {
  GYM: "Phòng gym",
  HOME: "Tại nhà",
};

/** Mục tiêu hợp lệ cho một dịch vụ (khớp enum Goal của user-service). */
export const SERVICE_GOAL_OPTIONS = ["WEIGHT_LOSS", "MUSCLE_GAIN", "MAINTENANCE", "ATHLETIC_PERFORMANCE"] as const;
export const SERVICE_LEVEL_OPTIONS = ["BEGINNER", "INTERMEDIATE", "ADVANCED"] as const;

/** Trạng thái đơn, góc nhìn ngắn gọn dùng trong danh sách (khách và PT đều dùng được). */
export const ORDER_STATUS_VI: Record<string, string> = {
  PENDING_PAYMENT: "Chờ thanh toán",
  PURCHASED: "Đã mua",
  INTAKE_PENDING: "Chờ điền thông tin",
  INTAKE_SUBMITTED: "Đã gửi thông tin",
  PT_REVIEWING: "PT đang phân tích",
  IN_PROGRESS: "PT đang soạn kế hoạch",
  DRAFT_DELIVERED: "Đã nhận bản nháp",
  REVISION_REQUESTED: "Đang chờ chỉnh sửa",
  REVISION_IN_PROGRESS: "PT đang chỉnh sửa",
  ACCEPTED: "Đã chấp nhận",
  ACTIVE: "Đang huấn luyện",
  COMPLETED: "Hoàn thành",
  CANCELLED: "Đã huỷ",
  REFUND_REQUESTED: "Chờ xét hoàn tiền",
  REFUNDED: "Đã hoàn tiền",
  DISPUTED: "Đang khiếu nại",
};

export const SERVICE_STATUS_VI: Record<string, string> = { ACTIVE: "Đang bán", ARCHIVED: "Đã ẩn" };

/** Phiên bản kế hoạch (PlanVersionStatus của ai-service). */
export const PLAN_VERSION_STATUS_VI: Record<string, string> = {
  DELIVERED: "Đã gửi",
  ACCEPTED: "Đã chấp nhận",
  SUPERSEDED: "Đã thay thế",
};

/** Nhóm yêu cầu chỉnh sửa khách chọn (khớp ô chọn ở trang đơn của khách). */
export const REVISION_CATEGORY_VI: Record<string, string> = {
  EXERCISE: "Bài tập",
  SCHEDULE: "Lịch tập",
  DIFFICULTY: "Độ khó",
  EQUIPMENT: "Thiết bị",
  NUTRITION: "Dinh dưỡng",
  OTHER: "Khác",
};

const lookup = (map: Record<string, string>, key: string | null | undefined, fallback: string): string =>
  key ? map[key] ?? key : fallback;

export const serviceTypeLabel = (t: string | null | undefined) => lookup(SERVICE_TYPE_VI, t, "");
export const levelLabel = (l: string | null | undefined) => lookup(LEVEL_VI, l, "Mọi trình độ");
export const goalLabel = (g: string | null | undefined) => lookup(GOAL_VI, g, "Mọi mục tiêu");
export const orderStatusLabel = (s: string | null | undefined) => lookup(ORDER_STATUS_VI, s, "");
export const serviceStatusLabel = (s: string | null | undefined) => lookup(SERVICE_STATUS_VI, s, "");

// ─── Thông tin khách đã điền (intake) hiển thị cho PT ────────────────────────────────────────────

const INTAKE_FIELD_ORDER: Array<{ key: string; label: string; format?: (v: unknown) => string }> = [
  { key: "age", label: "Tuổi", format: (v) => `${v} tuổi` },
  { key: "gender", label: "Giới tính", format: (v) => GENDER_VI[String(v)] ?? String(v) },
  { key: "heightCm", label: "Chiều cao", format: (v) => `${v} cm` },
  { key: "weight", label: "Cân nặng", format: (v) => `${v} kg` },
  { key: "targetWeight", label: "Cân nặng mục tiêu", format: (v) => `${v} kg` },
  { key: "goal", label: "Mục tiêu", format: (v) => GOAL_VI[String(v)] ?? String(v) },
  { key: "experienceLevel", label: "Trình độ", format: (v) => LEVEL_VI[String(v)] ?? String(v) },
  { key: "daysPerWeek", label: "Số buổi mỗi tuần", format: (v) => `${v} buổi` },
  { key: "trainingLocation", label: "Nơi tập", format: (v) => TRAINING_LOCATION_VI[String(v)] ?? String(v) },
  { key: "injuries", label: "Chấn thương / hạn chế" },
  { key: "notes", label: "Ghi chú của khách" },
];

export interface IntakeEntry { key: string; label: string; value: string }

/** Biến intakeData thô thành các dòng "nhãn: giá trị" đọc được; bỏ giá trị rỗng, mục lạ hiện theo tên khoá gốc. */
export function intakeEntries(intake: Record<string, unknown> | null | undefined): IntakeEntry[] {
  if (!intake || typeof intake !== "object") return [];
  const known = new Set(INTAKE_FIELD_ORDER.map((f) => f.key));
  const present = (v: unknown) => v !== null && v !== undefined && v !== "" && !(Array.isArray(v) && v.length === 0);
  const text = (v: unknown, fmt?: (v: unknown) => string) =>
    Array.isArray(v) ? v.join(", ") : fmt ? fmt(v) : String(v);
  const rows: IntakeEntry[] = [];
  for (const f of INTAKE_FIELD_ORDER) {
    const v = intake[f.key];
    if (present(v)) rows.push({ key: f.key, label: f.label, value: text(v, f.format) });
  }
  for (const [k, v] of Object.entries(intake)) {
    if (!known.has(k) && present(v)) rows.push({ key: k, label: k, value: text(v) });
  }
  return rows;
}
