/**
 * "Xuất dữ liệu" (JSON). fitness-service chỉ biết lịch sử tập luyện + số đo cơ thể của nó (`/exports/json`);
 * hồ sơ và phiếu InBody thuộc user-service. Trang xuất đọc cả hai qua API sẵn có rồi ghép thành MỘT file,
 * không tạo nguồn dữ liệu thứ hai. Hàm ở đây thuần (không gọi mạng) để test được.
 */

/** Chỉ các trường hồ sơ người dùng nhận ra được; không mang id nội bộ, mã giới thiệu, trạng thái khoá PT... */
const PROFILE_FIELDS = [
  "firstName",
  "lastName",
  "email",
  "dateOfBirth",
  "gender",
  "heightCm",
  "currentWeight",
  "targetWeight",
  "startingWeight",
  "goal",
  "activityLevel",
  "experienceLevel",
  "competesInSport",
  "preferredTrainingDays",
  "availableEquipment",
  "injuries",
  "preferredSplit",
  "sessionDurationMinutes",
  "dietaryPreference",
  "nutritionBudgetLevel",
  "region",
  "unitSystem",
  "energyUnit",
] as const;

/** Trường nội bộ của một phiếu InBody không có giá trị với người đọc file. */
const INBODY_OMIT = new Set(["userId", "dateOnly"]);

export interface ExportBundle {
  exportedAt: string;
  profile: Record<string, unknown> | null;
  inbody: Array<Record<string, unknown>>;
  workouts: unknown[];
  bodyMetrics: unknown[];
}

function pickProfile(profile: unknown): Record<string, unknown> | null {
  if (!profile || typeof profile !== "object") return null;
  const src = profile as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of PROFILE_FIELDS) {
    if (src[key] !== undefined) out[key] = src[key];
  }
  return Object.keys(out).length > 0 ? out : null;
}

function cleanInBody(history: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(history)) return [];
  return history
    .filter((e): e is Record<string, unknown> => !!e && typeof e === "object")
    .map((e) => Object.fromEntries(Object.entries(e).filter(([k]) => !INBODY_OMIT.has(k))));
}

/** Ghép dữ liệu fitness-service (workouts, bodyMetrics) với hồ sơ và InBody (user-service). */
export function buildExportBundle(input: {
  fitness: { exportedAt?: string; workouts?: unknown[]; bodyMetrics?: unknown[] } | null | undefined;
  profile: unknown;
  inbodyHistory: unknown;
  now?: Date;
}): ExportBundle {
  const { fitness } = input;
  return {
    exportedAt: fitness?.exportedAt ?? (input.now ?? new Date()).toISOString(),
    profile: pickProfile(input.profile),
    inbody: cleanInBody(input.inbodyHistory),
    workouts: Array.isArray(fitness?.workouts) ? fitness!.workouts! : [],
    bodyMetrics: Array.isArray(fitness?.bodyMetrics) ? fitness!.bodyMetrics! : [],
  };
}
