/**
 * POST /auth/users/dashboard-summary: kiểm tra body (hàm thuần, nên test được không cần database).
 *
 * Dashboard admin trên AWS trước đây đọc MỌI tài khoản qua GET /auth/users rồi đếm trong bộ nhớ. Một Lambda trả lời lời gọi đồng bộ
 * tối đa ~6 MB, mỗi dòng tài khoản ~216 byte, nên 37k tài khoản không còn vừa (và kết quả được dựng, gửi, map vô ích: dashboard chỉ
 * hiện vài con số và bốn dòng). Các con số giờ được tính ngay trong database, một lượt.
 */

export const DASHBOARD_SUMMARY_MAX_IDS = 200_000;
export const DASHBOARD_SUMMARY_MAX_RECENT = 20;

export type DashboardSummaryQuery = {
  /** Tài khoản bị loại khỏi mọi con số (test / seed / giả lập), do nơi gọi quyết định sẵn. */
  excludeIds: string[];
  /** Loại luôn mọi tài khoản dùng domain email test dành riêng (quy tắc do auth-service giữ), nơi gọi khỏi phải liệt kê id. */
  excludeTestDomains: boolean;
  /** Hồ sơ được đánh dấu là trainer ở user-service (isPT). */
  ptUserIds: string[];
  /** Mốc đầu của tháng cũ nhất trong biểu đồ theo tháng (ISO). Tài khoản tạo trước mốc này chỉ được tính vào tổng. */
  since: Date;
  recentLimit: number;
};

export type DashboardSummaryQueryError = { status: 400; code: string; message: string };

// Danh sách chuỗi không rỗng, mỗi chuỗi tối đa 64 ký tự, tối đa 200000 phần tử
const isStringList = (v: unknown): v is string[] =>
  Array.isArray(v) && v.length <= DASHBOARD_SUMMARY_MAX_IDS && v.every((x) => typeof x === "string" && x.length > 0 && x.length <= 64);

export function parseDashboardSummaryBody(body: unknown): DashboardSummaryQuery | DashboardSummaryQueryError {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const bad = (code: string, message: string): DashboardSummaryQueryError => ({ status: 400, code, message });

  const excludeIds = b.excludeIds === undefined ? [] : b.excludeIds;
  if (!isStringList(excludeIds)) return bad("INVALID_EXCLUDE_IDS", "excludeIds phải là danh sách mã (tối đa 200000)");
  const ptUserIds = b.ptUserIds === undefined ? [] : b.ptUserIds;
  if (!isStringList(ptUserIds)) return bad("INVALID_PT_IDS", "ptUserIds phải là danh sách mã (tối đa 200000)");
  if (b.excludeTestDomains !== undefined && typeof b.excludeTestDomains !== "boolean") {
    return bad("INVALID_EXCLUDE_TEST_DOMAINS", "excludeTestDomains phải là true hoặc false");
  }

  const since = typeof b.since === "string" ? new Date(b.since) : null;
  if (!since || Number.isNaN(since.getTime())) return bad("INVALID_SINCE", "since phải là thời điểm ISO hợp lệ");

  const recentRaw = b.recentLimit === undefined ? 4 : b.recentLimit;
  if (typeof recentRaw !== "number" || !Number.isInteger(recentRaw) || recentRaw < 1 || recentRaw > DASHBOARD_SUMMARY_MAX_RECENT) {
    return bad("INVALID_RECENT_LIMIT", `recentLimit là số nguyên từ 1 đến ${DASHBOARD_SUMMARY_MAX_RECENT}`);
  }
  return { excludeIds, excludeTestDomains: b.excludeTestDomains === true, ptUserIds, since, recentLimit: recentRaw };
}

export const isDashboardSummaryQueryError = (v: DashboardSummaryQuery | DashboardSummaryQueryError): v is DashboardSummaryQueryError => "code" in v;

export type DashboardSummary = {
  totalUsers: number;
  roleCounts: { CUSTOMER: number; PT: number; GYM_OWNER: number };
  /** role PT, hoặc hồ sơ được đánh dấu isPT */
  trainers: number;
  /** được đánh dấu isPT nhưng role bên auth chưa phải PT */
  pendingPT: number;
  /** khoá "YYYY-MM" (tháng của createdAt theo múi giờ Asia/Ho_Chi_Minh) -> số tài khoản tạo trong tháng đó, chỉ các tháng >= since */
  monthCounts: Record<string, number>;
  recent: Array<{ id: string; email: string; firstName: string | null; lastName: string | null; role: string; isActive: boolean; createdAt: string }>;
};
