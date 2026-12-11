// Mapping enum values → tiếng Việt để hiển thị trong UI
// Giữ nguyên các thuật ngữ quốc tế thông dụng: AI, InBody, PT, Dashboard, Chat

export const BODY_PART_VI: Record<string, string> = {
  UPPER_BODY: "Thân trên",
  LOWER_BODY: "Thân dưới",
  CORE: "Cơ lõi",
  FULL_BODY: "Toàn thân",
};

export const ACTIVITY_TYPE_VI: Record<string, string> = {
  STRENGTH: "Sức mạnh",
  CARDIO: "Cardio",
  MOBILITY: "Linh hoạt",
  STRENGTH_CARDIO: "Sức mạnh & Cardio",
  STRENGTH_MOBILITY: "Sức mạnh & Linh hoạt",
};

export const EQUIPMENT_VI: Record<string, string> = {
  BODYWEIGHT: "Tự trọng",
  BARBELL: "Tạ đòn",
  DUMBBELLS: "Tạ đôi",
  KETTLEBELL: "Tạ ấm",
  MACHINE: "Máy tập",
  RESISTANCE_BAND: "Dây kháng lực",
  CABLE: "Cáp ròng rọc",
  MEDICINE_BALL: "Bóng tạ",
  FOAM_ROLLER: "Con lăn xốp",
};

export const MOVEMENT_TYPE_VI: Record<string, string> = {
  PUSH: "Đẩy",
  PULL: "Kéo",
  HOLD: "Giữ",
  STRETCH: "Giãn cơ",
};

export const MUSCLE_GROUP_VI: Record<string, string> = {
  Chest: "Ngực",
  Back: "Lưng",
  Shoulders: "Vai",
  Biceps: "Tay trước",
  Triceps: "Tay sau",
  Quadriceps: "Đùi trước",
  Hamstrings: "Đùi sau",
  Glutes: "Mông",
  Calves: "Bắp chân",
  Abdominals: "Bụng",
  "Lower Back": "Lưng dưới",
  Forearms: "Cẳng tay",
  Traps: "Cơ thang",
  Lats: "Lưng rộng",
  abdominals: "Bụng",
  chest: "Ngực",
  back: "Lưng",
  shoulders: "Vai",
  biceps: "Tay trước",
  triceps: "Tay sau",
  quadriceps: "Đùi trước",
  hamstrings: "Đùi sau",
  glutes: "Mông",
  calves: "Bắp chân",
  "lower back": "Lưng dưới",
  forearms: "Cẳng tay",
  traps: "Cơ thang",
  lats: "Lưng rộng",
};

export const GOAL_VI: Record<string, string> = {
  WEIGHT_LOSS: "Giảm mỡ",
  MUSCLE_GAIN: "Tăng cơ",
  MAINTENANCE: "Duy trì",
  ATHLETIC_PERFORMANCE: "Nâng cao thể lực",
  RECOMPOSITION: "Giảm mỡ + tăng cơ",
  IMPROVE_HEALTH: "Cải thiện sức khỏe",
  GAIN_WEIGHT: "Tăng cân",
  MAINTAIN_BODY: "Duy trì vóc dáng",
  LOSE_FAT: "Giảm mỡ",
};

export const ACTIVITY_LEVEL_VI: Record<string, string> = {
  SEDENTARY: "Ít vận động",
  LIGHTLY_ACTIVE: "Vận động nhẹ",
  MODERATELY_ACTIVE: "Vận động vừa",
  VERY_ACTIVE: "Năng động",
  EXTREMELY_ACTIVE: "Cực kỳ năng động",
};

export const GENDER_VI: Record<string, string> = {
  MALE: "Nam",
  FEMALE: "Nữ",
  OTHER: "Khác",
};

export const DIET_VI: Record<string, string> = {
  NO_PREFERENCE: "Không yêu cầu",
  HIGH_PROTEIN: "Nhiều protein",
  VEGETARIAN: "Ăn chay (có trứng/sữa)",
  VEGAN: "Thuần chay",
  KETO: "Keto",
  LOW_CARB: "Ít tinh bột",
};

export const SESSION_STATUS_VI: Record<string, string> = {
  REQUESTED: "Chờ xác nhận",
  CONFIRMED: "Đã xác nhận",
  COMPLETED: "Hoàn thành",
  CANCELLED: "Đã huỷ",
  NO_SHOW: "Vắng mặt",
  DISPUTED: "Đang khiếu nại",
  PT_NO_SHOW_REPORTED: "PT bị báo vắng mặt",
};

export const SESSION_MODE_VI: Record<string, string> = {
  ONLINE: "Trực tuyến",
  OFFLINE: "Trực tiếp",
};

export const CONTRACT_STATUS_VI: Record<string, string> = {
  PENDING_REVIEW: "Chờ duyệt",
  PENDING: "Chờ duyệt",
  ACTIVE: "Đang hoạt động",
  COMPLETED: "Hoàn thành",
  CANCELLED: "Đã huỷ",
  REJECTED: "Từ chối",
};

/** Trạng thái gói hội viên phòng gym (GymMembershipContract.status) - N13E-12: trang chi nhánh của chủ gym hiện chữ thô "CANCELLED". */
export const MEMBERSHIP_STATUS_VI: Record<string, string> = {
  PENDING_PAYMENT: "Chờ thanh toán",
  ACTIVE: "Đang hoạt động",
  EXPIRED: "Đã hết hạn",
  CANCELLED: "Đã huỷ",
  PENDING_ISSUE: "Có vấn đề thanh toán",
};

export const MEAL_TYPE_VI: Record<string, string> = {
  breakfast: "Bữa sáng",
  lunch: "Bữa trưa",
  dinner: "Bữa tối",
  snack: "Bữa phụ",
};

export const PLAN_STATUS_VI: Record<string, string> = {
  active: "Đang dùng",
  pending_review: "Chờ PT duyệt",
  draft: "Bản nháp",
  archived: "Đã lưu trữ",
};

export const INBODY_STATUS_VI: Record<string, string> = {
  extracted: "Đã trích xuất",
  processing: "Đang xử lý",
  uploaded: "Đã tải lên",
  needs_confirm: "Cần xác nhận",
  manual: "Nhập thủ công",
  failed: "Thất bại",
};

export const PT_APP_STATUS_VI: Record<string, string> = {
  NOT_APPLIED: "Chưa đăng ký",
  DRAFT: "Bản nháp",
  SUBMITTED: "Đã nộp",
  UNDER_REVIEW: "Đang xét duyệt",
  INFO_NEEDED: "Cần bổ sung thông tin",
  APPROVED: "Đã duyệt",
  REJECTED: "Không được chấp thuận",
};

// Helper function — trả về label VI hoặc fallback về giá trị gốc
export function viLabel(map: Record<string, string>, key: string): string {
  return map[key] ?? key;
}

// Mã cơ (snake_case) từ taxonomy của fitness-service → nhãn tiếng Việt (chỉ hiển thị).
export const MUSCLE_CODE_VI: Record<string, string> = {
  chest: "Ngực",
  upper_chest: "Ngực trên",
  mid_chest: "Ngực giữa",
  lower_chest: "Ngực dưới",
  front_delts: "Vai trước",
  side_delts: "Vai giữa",
  rear_delts: "Vai sau",
  shoulders: "Vai",
  rotator_cuff: "Chóp xoay vai",
  triceps: "Tay sau",
  biceps: "Tay trước",
  forearms: "Cẳng tay",
  lats: "Lưng xô",
  upper_back: "Lưng trên",
  mid_back: "Lưng giữa",
  lower_back: "Lưng dưới",
  back: "Lưng",
  traps: "Cơ thang",
  spinal_erectors: "Cơ dựng sống",
  abs: "Cơ bụng",
  transverse_abs: "Cơ bụng ngang",
  obliques: "Cơ liên sườn (bụng chéo)",
  core: "Cơ lõi",
  glutes: "Mông",
  quads: "Đùi trước",
  hamstrings: "Đùi sau",
  adductors: "Cơ khép đùi",
  abductors: "Cơ dạng đùi",
  hip_flexors: "Cơ gập hông",
  calves: "Bắp chân",
  cardiovascular: "Tim mạch",
  mobility: "Linh hoạt",
};

function humanizeCode(code: string): string {
  return code.replace(/_/g, " ").toLowerCase();
}

/** Nhãn tiếng Việt cho mã cơ; mã lạ thì hiện dạng chữ thường có dấu cách, không lộ snake_case. */
export function muscleCodeLabel(code: string | null | undefined): string {
  if (!code) return "";
  return MUSCLE_CODE_VI[code.toLowerCase()] ?? humanizeCode(code);
}

/** Vùng giải phẫu / vùng cơ thể (lower_body, LOWER_BODY...) → tiếng Việt. */
export function bodyRegionLabel(region: string | null | undefined): string {
  if (!region) return "";
  const key = region.toUpperCase();
  return BODY_PART_VI[key] ?? MUSCLE_CODE_VI[region.toLowerCase()] ?? humanizeCode(region);
}

/** Dụng cụ (BODYWEIGHT, RESISTANCE_BAND...) → tiếng Việt. */
export function equipmentLabel(value: string | null | undefined): string {
  if (!value) return "";
  return EQUIPMENT_VI[value.toUpperCase()] ?? humanizeCode(value);
}
