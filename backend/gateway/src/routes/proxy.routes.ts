import { Router, Request, Response, json } from "express";
import { createProxyMiddleware, fixRequestBody } from "http-proxy-middleware";
import { logger } from "@gym-coach/shared";
import { authMiddleware, requireRoles } from "../middleware/auth.middleware";
import axios from "axios";
import http from "http";
import https from "https";
import {
  validateInternalSecret,
  INTERNAL_SERVICE_SECRET_DEFAULT,
} from "../utils/internal-secret";
import { authRateLimiter, aiAskRateLimiter } from "../middleware/rateLimit.middleware";
import {
  adminDateVi,
  adminMonthLabelVi,
  adminRoleBreakdownVi,
  adminRoleCode,
  adminRoleLabel,
  adminRoleLabelVi,
  adminServiceLabelVi,
  adminStatusCode,
  adminStatusLabelVi,
  adminTimeVi,
  adminUserStatus,
} from "../utils/adminUserView";
import { isAdminUsersQueryError, parseAdminUsersQuery, selectAdminUsersPage } from "../utils/adminUsersQuery";
import { relayRestChatMessage } from "../socket/chatRestRelay";
import {
  partnerApplicationLimiter,
  partnerApplicationStartLimiter,
} from "../middleware/partnerApplicationRateLimit.middleware";

export { validateInternalSecret };

const AUTH_SERVICE_URL =
  process.env.AUTH_SERVICE_URL || "http://localhost:3001";
const USER_SERVICE_URL =
  process.env.USER_SERVICE_URL || "http://localhost:3004";
const FITNESS_SERVICE_URL =
  process.env.FITNESS_SERVICE_URL || "http://localhost:3002";
const AI_SERVICE_URL = process.env.AI_SERVICE_URL || "http://localhost:3003";
const CHAT_SERVICE_URL =
  process.env.CHAT_SERVICE_URL || "http://localhost:3005";
const PAYMENT_SERVICE_URL =
  process.env.PAYMENT_SERVICE_URL || "http://localhost:3007";
const GYM_SERVICE_URL =
  process.env.GYM_SERVICE_URL || "http://localhost:3006";
const INTERNAL_SERVICE_SECRET =
  process.env.INTERNAL_SERVICE_SECRET || INTERNAL_SERVICE_SECRET_DEFAULT;

validateInternalSecret(
  process.env.INTERNAL_SERVICE_SECRET,
  process.env.NODE_ENV,
);

type ProbeService = {
  key: "api" | "auth" | "user" | "fitness" | "ai" | "chat";
  name: string;
  url: string;
  healthPath?: string; // override default '/health' path
  optional?: boolean; // true = down state doesn't lower core health score
};

type ProbeResult = {
  key: ProbeService["key"];
  name: string;
  status: "healthy" | "degraded" | "down";
  statusCode: number;
  latencyMs: number;
  uptimeSeconds: number | null;
  timestamp: string;
  error: string | null;
  optional?: boolean; // true = down state doesn't lower health score
  /** Tên hiển thị tiếng Việt; `name` vẫn là định danh tiếng Anh. */
  label?: string;
};

type AuthUser = {
  id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  role: "ADMIN" | "CUSTOMER" | "PT" | "GYM_OWNER";
  // auth-service vốn đã trả trường này; các màn tổng hợp của admin giờ đọc nó.
  isActive?: boolean;
  createdAt: string;
  updatedAt: string;
};

type PTProfile = {
  userId: string;
  isPT: boolean;
};

const MONITOR_SERVICES: ProbeService[] = [
  {
    key: "api",
    name: "API Gateway",
    url: process.env.GATEWAY_URL || "http://localhost:3000",
  },
  { key: "auth", name: "Auth Service", url: AUTH_SERVICE_URL },
  { key: "user", name: "User Service", url: USER_SERVICE_URL },
  { key: "fitness", name: "Fitness Service", url: FITNESS_SERVICE_URL },
  { key: "ai", name: "AI Service", url: AI_SERVICE_URL },
  { key: "chat", name: "Chat Service", url: CHAT_SERVICE_URL },
];

function serviceUnavailable(serviceName: string) {
  return (err: Error, _req: Request, res: Response) => {
    logger.error({ error: `${serviceName} proxy error`, message: err.message });
    // Với proxy WebSocket (chatSocketProxy, được server.ts chuyển upgrade bằng tay), đường lỗi của http-proxy gọi hàm này
    // với duplex socket thô thay cho `res`, mà socket không có .status()/.json(). Gọi vô điều kiện từng ném TypeError
    // ngay trong sự kiện 'error' của socket thô; Node coi đó là uncaught exception và làm SẬP CẢ tiến trình gateway,
    // kéo theo mọi route của mọi user chứ không chỉ kết nối WebSocket lỗi. Đã gặp đúng như vậy: chat-service tạm không
    // liên lạc được lúc khởi động lại container, lỗi WS của chatSocketProxy nổ ra và cả gateway chết cho tới khi
    // khởi động lại bằng tay.
    if (typeof (res as Response)?.status === "function") {
      (res as Response).status(503).json({
        success: false,
        error: {
          code: "SERVICE_UNAVAILABLE",
          message: `${serviceName} is unavailable`,
        },
      });
      return;
    }
    const socket = res as unknown as { destroyed?: boolean; end?: (data: string) => void };
    if (socket && !socket.destroyed && typeof socket.end === "function") {
      socket.end("HTTP/1.1 503 Service Unavailable\r\n\r\n");
    }
  };
}

const router = Router();

async function probeServices(): Promise<ProbeResult[]> {
  const probes = await Promise.all(
    MONITOR_SERVICES.map(async (service) => {
      const started = Date.now();
      const healthEndpoint = service.healthPath ?? "/health";

      try {
        // Service tuỳ chọn có timeout ngắn hơn (2 giây, so với 5 giây) để không làm chậm dashboard.
        const response = await axios.get(`${service.url}${healthEndpoint}`, {
          timeout: service.optional ? 2000 : 5000,
          validateStatus: () => true,
        });

        const latencyMs = Date.now() - started;
        const body = response.data || {};
        // Service có đường health khác chuẩn có thể trả text thường; các service còn lại trả JSON { status: 'ok' | 'healthy' }
        const isHealthy =
          response.status < 400 &&
          (service.healthPath
            ? true // non-standard health path: 2xx means healthy
            : body.status === "ok" || body.status === "healthy");
        const uptimeSeconds =
          typeof body.uptime === "number" ? body.uptime : null;

        return {
          key: service.key,
          name: service.name,
          status: isHealthy ? "healthy" : "degraded",
          statusCode: response.status,
          latencyMs,
          uptimeSeconds,
          timestamp: body.timestamp || new Date().toISOString(),
          error: isHealthy
            ? null
            : `Kiểm tra sức khoẻ trả về mã ${response.status}`,
          optional: service.optional ?? false,
          label: adminServiceLabelVi(service.key, service.name),
        } as ProbeResult;
      } catch (error: any) {
        return {
          key: service.key,
          name: service.name,
          status: "down",
          statusCode: 0,
          latencyMs: Date.now() - started,
          uptimeSeconds: null,
          timestamp: new Date().toISOString(),
          error: error?.message || "Không kiểm tra được sức khoẻ dịch vụ",
          optional: service.optional ?? false,
          label: adminServiceLabelVi(service.key, service.name),
        } as ProbeResult;
      }
    }),
  );

  return probes;
}

function buildMonitorSummary(probes: ProbeResult[]) {
  const serviceCount = probes.length;
  const healthyCount = probes.filter((s) => s.status === "healthy").length;
  const degradedCount = probes.filter((s) => s.status === "degraded").length;
  const downCount = probes.filter((s) => s.status === "down").length;
  // Service tuỳ chọn không tính vào điểm sức khoẻ lõi
  const coreProbes = probes.filter((s) => !s.optional);
  const coreHealthy = coreProbes.filter((s) => s.status === "healthy").length;
  const healthScore =
    coreProbes.length > 0
      ? Math.round((coreHealthy / coreProbes.length) * 100)
      : 0;

  const recentErrors = probes
    .filter((s) => s.status !== "healthy")
    .map((s) => ({
      level: s.status === "down" ? "error" : "warning",
      service: adminServiceLabelVi(s.key, s.name),
      serviceKey: s.key,
      // Các câu cố định của hệ thống là tiếng Việt; text lỗi mạng thô được chuyển nguyên văn.
      message: s.error || "Chưa rõ nguyên nhân",
      time: adminTimeVi(new Date(s.timestamp)),
    }));

  return {
    serviceCount,
    healthyCount,
    degradedCount,
    downCount,
    healthScore,
    recentErrors,
  };
}

router.get(
  "/admin/system-monitor",
  authMiddleware,
  requireRoles("ADMIN"),
  async (_req, res) => {
    const startAll = Date.now();
    const probes = await probeServices();
    const summary = buildMonitorSummary(probes);

    res.json({
      success: true,
      data: {
        generatedAt: new Date().toISOString(),
        responseTimeMs: Date.now() - startAll,
        summary: {
          serviceCount: summary.serviceCount,
          healthyCount: summary.healthyCount,
          degradedCount: summary.degradedCount,
          downCount: summary.downCount,
          healthScore: summary.healthScore,
        },
        services: probes,
        recentErrors: summary.recentErrors,
      },
    });
  },
);

// Endpoint nội bộ chỉ đọc của user-service trả số buổi tập được lên lịch hôm nay (theo ngày Việt Nam).
// Body mong đợi: { count: number } (cũng nhận { data: { count } }).
const USER_SERVICE_SESSIONS_TODAY_COUNT_URL = `${USER_SERVICE_URL}/internal/admin/sessions/today-count`;

/**
 * Đơn đăng ký PT đang chờ ADMIN quyết định. SUBMITTED là loại hiện trong hàng chờ "Hôm nay";
 * UNDER_REVIEW là đơn admin đã mở nhưng chưa quyết định. NEEDS_MORE_INFO đang chờ người nộp đơn
 * nên cố ý không được đếm.
 */
export const PT_APPLICATION_PENDING_ADMIN_STATUSES = ["SUBMITTED", "UNDER_REVIEW"] as const;

/** `X-Total-Count` của response `/pt-applications/admin` có phân trang, hoặc null nếu thiếu/sai dạng. */
export function parsePendingPtTotal(headers: any): number | null {
  const raw = headers?.["x-total-count"];
  if (typeof raw !== "string" || !/^\d{1,9}$/.test(raw)) return null;
  return Number(raw);
}

/** Số đếm là số nguyên không âm, hoặc null khi upstream trả thứ khác (không bao giờ đoán). */
export function parseSessionsTodayCount(body: any): number | null {
  const raw = body?.count ?? body?.data?.count;
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : null;
}

router.get(
  "/admin/dashboard",
  authMiddleware,
  requireRoles("ADMIN"),
  async (req, res) => {
    const startAll = Date.now();

    try {
      const authHeader = req.headers.authorization;

      const [usersResult, ptsResult, statsResult, probesResult, reconResult, sessionsTodayResult, ...pendingPtResults] =
        await Promise.allSettled([
          axios.get(`${AUTH_SERVICE_URL}/auth/users`, {
            headers: authHeader ? { Authorization: authHeader } : undefined,
            timeout: 6000,
          }),
          axios.get(`${USER_SERVICE_URL}/profile/pts`, {
            headers: authHeader ? { Authorization: authHeader } : undefined,
            timeout: 6000,
          }),
          axios.get(`${USER_SERVICE_URL}/profile/admin/stats`, {
            headers: authHeader ? { Authorization: authHeader } : undefined,
            timeout: 6000,
          }),
          probeServices(),
          // Trạng thái tiền toàn nền tảng: dashboard là trang đầu của admin, và "tiền đang ở đâu" là câu họ hỏi trước tiên;
          // trước đây phần này không có trong tổng hợp, không chỉ là thiếu ở phần hiển thị frontend.
          axios.get(`${PAYMENT_SERVICE_URL}/admin/payments/reconciliation`, {
            headers: authHeader ? { Authorization: authHeader } : undefined,
            timeout: 6000,
            validateStatus: () => true, // 409 (unbalanced) is still data we want to show
          }),
          // Số buổi tập hôm nay (ngày Việt Nam) do user-service sở hữu. Endpoint nội bộ chỉ đọc; lỗi thì KPI để null
          // thay vì hiện số sai.
          axios.get(USER_SERVICE_SESSIONS_TODAY_COUNT_URL, {
            headers: { "x-service-secret": INTERNAL_SERVICE_SECRET },
            timeout: 4000,
          }),
          // Đơn đăng ký PT đang chờ admin quyết định (các dòng PtApplication, model mà hàng chờ của admin đọc): mỗi trạng thái
          // một lần đếm, lấy từ header X-Total-Count của một trang chỉ có một dòng nên dữ liệu đơn không đi qua gateway.
          ...PT_APPLICATION_PENDING_ADMIN_STATUSES.map((status) =>
            axios.get(`${USER_SERVICE_URL}/pt-applications/admin`, {
              headers: authHeader ? { Authorization: authHeader } : undefined,
              params: { status, page: 1, limit: 1 },
              timeout: 6000,
            }),
          ),
        ]);

      const usersRes =
        usersResult.status === "fulfilled" ? usersResult.value : null;
      const ptsRes = ptsResult.status === "fulfilled" ? ptsResult.value : null;
      const statsRes =
        statsResult.status === "fulfilled" ? statsResult.value : null;
      const probes =
        probesResult.status === "fulfilled" ? probesResult.value : [];
      const reconRes =
        reconResult.status === "fulfilled" ? reconResult.value : null;

      if (usersResult.status === "rejected") {
        logger.error(
          { error: usersResult.reason?.message },
          "Admin dashboard users upstream failed",
        );
      }
      if (ptsResult.status === "rejected") {
        logger.error(
          { error: ptsResult.reason?.message },
          "Admin dashboard PT upstream failed",
        );
      }
      if (statsResult.status === "rejected") {
        logger.error(
          { error: statsResult.reason?.message },
          "Admin dashboard stats upstream failed",
        );
      }
      if (probesResult.status === "rejected") {
        logger.error(
          { error: probesResult.reason?.message },
          "Admin dashboard monitor probe failed",
        );
      }
      if (reconResult.status === "rejected") {
        logger.error(
          { error: reconResult.reason?.message },
          "Admin dashboard reconciliation upstream failed",
        );
      }

      const users = ((usersRes?.data?.users || []) as AuthUser[]).filter(
        (u) => u.role !== "ADMIN",
      );
      const ptProfiles = (ptsRes?.data?.pts || []) as PTProfile[];
      const activeContracts = statsRes?.data?.activeContracts || 0;
      const ptSet = new Set(
        ptProfiles.filter((p) => p.isPT).map((p) => p.userId),
      );

      const totalUsers = users.length;
      const verifiedPTs = users.filter(
        (u) => u.role === "PT" || ptSet.has(u.id),
      ).length;
      const now = new Date();
      const sessionsToday = parseSessionsTodayCount(
        sessionsTodayResult.status === "fulfilled" ? sessionsTodayResult.value?.data : null,
      );
      if (sessionsTodayResult.status === "rejected") {
        logger.warn(
          { error: sessionsTodayResult.reason?.message },
          "Admin dashboard sessions-today upstream failed — KPI left null",
        );
      }
      // null (không phải 0) khi có số đếm trạng thái không đọc được: "0 đang chờ" và "không hỏi được" là hai chuyện khác nhau.
      const pendingPtCounts = pendingPtResults.map((r) =>
        r.status === "fulfilled" ? parsePendingPtTotal(r.value?.headers) : null,
      );
      const pendingPtFailed = pendingPtCounts.some((c) => c === null);
      const pendingPT = pendingPtFailed
        ? null
        : pendingPtCounts.reduce<number>((sum, c) => sum + (c ?? 0), 0);
      if (pendingPtFailed) {
        logger.warn(
          { reasons: pendingPtResults.map((r) => (r.status === "rejected" ? r.reason?.message : null)) },
          "Admin dashboard pending PT applications upstream failed — KPI left null",
        );
      }

      const sortedUsers = [...users].sort(
        (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt),
      );
      // 6 tháng dương lịch gần nhất, khoá theo năm+tháng (tên tháng trần từng trùng giữa các năm).
      const monthBuckets: { key: string; label: string }[] = [];
      for (let i = 5; i >= 0; i -= 1) {
        const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
        monthBuckets.push({ key: `${d.getFullYear()}-${d.getMonth()}`, label: adminMonthLabelVi(d) });
      }

      const usersByMonth = new Map<string, number>();
      let cumulative = 0;
      for (const b of monthBuckets) {
        usersByMonth.set(b.key, 0);
      }
      for (const u of sortedUsers) {
        const created = new Date(u.createdAt);
        const key = `${created.getFullYear()}-${created.getMonth()}`;
        if (usersByMonth.has(key)) {
          usersByMonth.set(key, (usersByMonth.get(key) || 0) + 1);
        }
      }
      const userGrowth = monthBuckets.map((b) => {
        cumulative += usersByMonth.get(b.key) || 0;
        return { month: b.label, users: cumulative };
      });


      const monitorSummary = buildMonitorSummary(probes);
      // Mọi nội dung cảnh báo là tiếng Việt (dashboard hiện cho admin nguyên văn).
      const warn = (service: string, message: string) => ({
        level: "warning",
        service,
        message,
        time: adminTimeVi(),
      });
      const upstreamWarnings = [
        usersResult.status === "rejected"
          ? warn(
              adminServiceLabelVi("auth", "Auth Service"),
              "Không tải được danh sách người dùng cho bảng điều khiển. Đang hiển thị dữ liệu một phần.",
            )
          : null,
        ptsResult.status === "rejected"
          ? warn(
              adminServiceLabelVi("user", "User Service"),
              "Không tải được hồ sơ huấn luyện viên cho bảng điều khiển. Đang hiển thị dữ liệu một phần.",
            )
          : null,
        statsResult.status === "rejected"
          ? warn(
              adminServiceLabelVi("user", "User Service"),
              "Không tải được số liệu quản trị cho bảng điều khiển. Đang hiển thị dữ liệu một phần.",
            )
          : null,
        pendingPtFailed
          ? warn(
              adminServiceLabelVi("user", "User Service"),
              "Không tải được số hồ sơ huấn luyện viên đang chờ duyệt. Đang hiển thị dữ liệu một phần.",
            )
          : null,
      ].filter(Boolean);

      const recentUsers = users.slice(0, 4).map((u) => ({
        name:
          [u.firstName, u.lastName].filter(Boolean).join(" ") ||
          u.email.split("@")[0],
        email: u.email,
        // `role` / `status` giữ là các mã mà client admin dựa vào; các trường *Label là để đọc.
        role: adminRoleLabel(u.role),
        roleCode: adminRoleCode(u.role),
        roleLabel: adminRoleLabelVi(u.role),
        joined: adminDateVi(u.createdAt, false),
        // Trước đây là "Pending" cho mọi PT (vô nghĩa với một trainer đã được duyệt).
        status: adminUserStatus(u.isActive),
        statusCode: adminStatusCode(u.isActive),
        statusLabel: adminStatusLabelVi(u.isActive),
      }));

      const alerts = [
        ...monitorSummary.recentErrors,
        ...upstreamWarnings,
        pendingPT !== null && pendingPT > 0
          ? {
              level: "info",
              service: "Quản lý huấn luyện viên",
              message: `${pendingPT} hồ sơ huấn luyện viên đang chờ quản trị viên duyệt`,
              time: adminTimeVi(),
            }
          : null,
      ].filter(Boolean);

      res.json({
        success: true,
        data: {
          generatedAt: new Date().toISOString(),
          responseTimeMs: Date.now() - startAll,
          kpis: {
            totalUsers,
            verifiedPTs,
            activeContracts,
            sessionsToday,
            pendingPT,
          },
          userGrowth,
          // Chủ phòng gym trước đây nằm ngoài mọi phần chia.
          roleData: adminRoleBreakdownVi(users, (u) => u.role === "PT" || ptSet.has(u.id)),
          systemAlerts: alerts,
          recentUsers,
          ocrStats: statsRes?.data?.ocrStats || {
            total: 0,
            extracted: 0,
            manual: 0,
            pending: 0,
          },
          monitor: {
            healthScore: monitorSummary.healthScore,
            healthyCount: monitorSummary.healthyCount,
            serviceCount: monitorSummary.serviceCount,
          },
          // null (không phải số 0) khi payment-service không trả lời, để UI phân biệt được "nền tảng chưa có tiền"
          // với "không liên lạc được payment-service".
          money: reconRes?.data?.data
            ? {
                escrow: reconRes.data.data.escrow,
                platformRevenue: reconRes.data.data.breakdown.platformRevenueAvailable,
                balanced: reconRes.data.data.balanced,
              }
            : null,
        },
      });
    } catch (error: any) {
      logger.error(
        { error: error?.message, stack: error?.stack },
        "Admin dashboard aggregation failed",
      );
      res.status(500).json({
        success: false,
        error: {
          code: "DASHBOARD_AGGREGATION_FAILED",
          message: "Không tổng hợp được dữ liệu bảng điều khiển",
        },
      });
    }
  },
);

// Admin: danh sách quản lý người dùng.
// Gộp auth-service (tên/email/role/createdAt) với user-service (cờ isPT, số hợp đồng) thành một danh sách chuẩn hoá cho UI admin.
// Có `page` / `limit` thì việc lọc (role, status, search, partnerRole, id) và cắt trang diễn ra trong database (auth-service) và
// chỉ trang đó được bổ sung và map; trước đây kéo về 37k tài khoản, map từng dòng (4 lần gọi Intl ngày mỗi dòng) rồi cắt ở đây, mất ~30 giây.
// Không có chúng thì kết quả vẫn là MỘT trang (trang 1, ADMIN_USERS_BARE_PAGE_SIZE dòng) kèm X-Total-Count: không nơi gọi nào lấy được danh sách đầy đủ.
const ADMIN_USERS_DATE_LONG = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric" });
const ADMIN_USERS_DATE_SHORT = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });

function mapAdminUserRow(u: AuthUser, contractSummary: Record<string, number>) {
  const name = [u.firstName, u.lastName].filter(Boolean).join(" ") || u.email.split("@")[0];
  const created = new Date(u.createdAt);
  const updated = new Date(u.updatedAt);
  return {
    id: u.id,
    name,
    email: u.email,
    // `role` / `status` / `joined` / `lastActive` giữ dạng cũ: client admin web và mobile dựa vào / parse chúng.
    // Các trường *Code, *Label (tiếng Việt) và ISO bên dưới là thứ để đọc hoặc hiển thị mà không cần dịch.
    role: adminRoleLabel(u.role),
    roleCode: adminRoleCode(u.role),
    roleLabel: adminRoleLabelVi(u.role),
    // Lấy từ isActive của auth-service (khoá/mở khoá), không gán cứng "Active".
    status: adminUserStatus(u.isActive),
    statusCode: adminStatusCode(u.isActive),
    statusLabel: adminStatusLabelVi(u.isActive),
    createdAt: u.createdAt,
    updatedAt: u.updatedAt,
    joinedLabel: adminDateVi(u.createdAt),
    lastActiveLabel: adminDateVi(u.updatedAt),
    joined: ADMIN_USERS_DATE_LONG.format(created),
    lastActive: ADMIN_USERS_DATE_SHORT.format(updated),
    sessions: 0, // future: pull from fitness-service
    contracts: contractSummary[u.id] ?? 0,
  };
}

router.get(
  "/admin/users",
  authMiddleware,
  requireRoles("ADMIN"),
  async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      const authHeaders = authHeader ? { Authorization: authHeader } : undefined;

      // Kiểm tra search / status / page / limit ngay từ đầu: giá trị sai là lỗi của người gọi (400), không bỏ qua lặng lẽ.
      // Không có tham số nào thì mặc định là trang đầu như đã mô tả ở trên.
      const usersQuery = parseAdminUsersQuery(req.query as Record<string, unknown>);
      if (isAdminUsersQueryError(usersQuery)) {
        res.status(400).json({ success: false, error: usersQuery });
        return;
      }

      // Bộ lọc bị từ chối (auth-service trả 400) là lỗi của người gọi, không phải sự cố.
      const badFilter = (reason: any) => {
        res.status(400).json({
          success: false,
          error: {
            code: reason.response.data?.code || "INVALID_FILTER",
            message: reason.response.data?.error || "Bộ lọc không hợp lệ",
          },
        });
      };

      {
        const { page, limit } = usersQuery.paging;
        const common = {
          ...(usersQuery.ids ? { ids: usersQuery.ids.join(",") } : {}),
          ...(usersQuery.status ? { status: usersQuery.status } : {}),
          ...(usersQuery.search ? { search: usersQuery.search } : {}),
          ...(usersQuery.id ? { id: usersQuery.id } : {}),
        };
        let rows: AuthUser[] = [];
        let total = 0;
        try {
          if (usersQuery.partnerRole) {
            // Role đối tác (owner / manager / receptionist / accountant) nằm ở gym-service, không ở tài khoản auth: lọc theo
            // một role đọc tập GYM_OWNER (nhỏ), tra role của chúng rồi phân trang trong bộ nhớ.
            const owners = await axios.get(`${AUTH_SERVICE_URL}/auth/users`, {
              headers: authHeaders,
              params: { role: "GYM_OWNER", ...common },
              timeout: 8000,
            });
            const all = (owners.data?.users || []) as AuthUser[];
            const partnerRoleById = new Map<string, string | null>();
            for (let i = 0; i < all.length; i += 200) {
              const r = await axios.get(`${GYM_SERVICE_URL}/admin/partner-accounts/roles`, {
                headers: authHeaders,
                params: { userIds: all.slice(i, i + 200).map((u) => u.id).join(",") },
                timeout: 8000,
              });
              for (const row of (r.data?.data ?? []) as Array<{ userId: string; partnerRole: string | null }>) {
                partnerRoleById.set(row.userId, row.partnerRole);
              }
            }
            // Tài khoản GYM_OWNER không có tài khoản đối tác là owner cũ (gym-service trả null), coi như OWNER.
            const matching = all.filter((u) => (partnerRoleById.get(u.id) ?? "OWNER") === usersQuery.partnerRole);
            total = matching.length;
            rows = matching.slice((page - 1) * limit, page * limit);
          } else {
            const r = await axios.get(`${AUTH_SERVICE_URL}/auth/users`, {
              headers: authHeaders,
              params: {
                page,
                limit,
                ...(typeof req.query.role === "string" && req.query.role !== "" ? { role: req.query.role } : {}),
                ...common,
              },
              timeout: 8000,
            });
            rows = (r.data?.users || []) as AuthUser[];
            if (typeof r.data?.total === "number") {
              total = r.data.total;
            } else {
              // auth-service cũ chưa hỗ trợ phân trang sẽ bỏ qua page/limit và trả mọi tài khoản (không có `total`):
              // khi đó lọc và cắt trang ở đây, như gateway vẫn làm từ trước.
              const picked = selectAdminUsersPage(
                rows.map((u) => mapAdminUserRow(u, {})),
                usersQuery,
              );
              const keep = new Set(picked.rows.map((x) => x.id));
              rows = rows.filter((u) => keep.has(u.id));
              total = picked.total;
            }
          }
        } catch (err: any) {
          if (err?.response?.status === 400) return badFilter(err);
          throw err;
        }

        // Số hợp đồng chỉ cho các id trên trang này (<= 200). Lỗi ở đây thì hạ về 0, như trước.
        let contractSummary: Record<string, number> = {};
        if (rows.length > 0) {
          try {
            const c = await axios.get(`${USER_SERVICE_URL}/profile/admin/contracts/summary`, {
              headers: authHeaders,
              params: { userIds: rows.map((u) => u.id).join(",") },
              timeout: 6000,
            });
            contractSummary = c.data?.summary || {};
          } catch {
            contractSummary = {};
          }
        }

        res.setHeader("X-Total-Count", String(total));
        res.setHeader("X-Page", String(page));
        res.setHeader("X-Limit", String(limit));
        res.json({
          success: true,
          data: {
            total,
            users: rows.map((u) => mapAdminUserRow(u, contractSummary)),
            page,
            limit,
            totalPages: Math.max(1, Math.ceil(total / limit)),
          },
        });
        return;
      }
    } catch (error: any) {
      logger.error({ error: error?.message }, "Admin users aggregation failed");
      res.status(500).json({
        success: false,
        error: {
          code: "ADMIN_USERS_FAILED",
          message: "Không tải được danh sách người dùng",
        },
      });
    }
  },
);

// Admin: đổi role của user
router.patch(
  "/admin/users/:userId/role",
  authMiddleware,
  requireRoles("ADMIN"),
  json(),
  async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      const { userId } = req.params;
      const { role } = req.body;

      const response = await axios.patch(
        `${AUTH_SERVICE_URL}/auth/users/${userId}/role`,
        { role },
        {
          headers: authHeader ? { Authorization: authHeader } : undefined,
          timeout: 5000,
        },
      );

      res.json({ success: true, data: response.data });
    } catch (error: any) {
      logger.error({ error: error?.message }, "Admin update user role failed");
      const status = error?.response?.status || 500;
      res.status(status).json({
        success: false,
        error: {
          // Giữ nguyên mã lỗi cụ thể từ upstream (vd CANNOT_CHANGE_OWN_ROLE) thay vì che đi.
          code: error?.response?.data?.code || "UPDATE_ROLE_FAILED",
          message: error?.response?.data?.error || "Failed to update user role",
        },
      });
    }
  },
);

// Admin khoá / mở khoá user. Chuyển sang auth-service.
for (const action of ["disable", "enable"] as const) {
  router.patch(
    `/admin/users/:userId/${action}`,
    authMiddleware,
    requireRoles("ADMIN"),
    // Gateway không parse body toàn cục (nó chuyển luồng body thẳng cho các service), nên route này tự parse body của mình:
    // tối đa vài KB, chỉ có `reason` tuỳ chọn.
    json({ limit: "4kb" }),
    async (req, res) => {
      try {
        const authHeader = req.headers.authorization;
        const { userId } = req.params;
        // Chỉ `reason` được chuyển đi (không chuyển cả body: auth-service đọc `isActive` từ đó).
        // Admin thực hiện được auth-service lấy từ header Authorization đã chuyển tiếp.
        const reason = typeof req.body?.reason === "string" ? req.body.reason : undefined;
        const response = await axios.patch(
          `${AUTH_SERVICE_URL}/auth/users/${userId}/${action}`,
          reason !== undefined ? { reason } : {},
          {
            headers: authHeader ? { Authorization: authHeader } : undefined,
            timeout: 5000,
          },
        );
        res.json({ success: true, data: response.data });
      } catch (error: any) {
        logger.error({ error: error?.message }, `Admin ${action} user failed`);
        const status = error?.response?.status || 500;
        res.status(status).json({
          success: false,
          error: {
            // Giữ nguyên mã lỗi cụ thể từ upstream (CANNOT_DISABLE_SELF, LAST_ADMIN) thay vì che đi.
            code:
              error?.response?.data?.code ||
              (action === "disable" ? "DISABLE_USER_FAILED" : "ENABLE_USER_FAILED"),
            message: error?.response?.data?.error || `Failed to ${action} user`,
          },
        });
      }
    },
  );
}

// Cần đăng nhập, chỉ admin: các endpoint quan sát AI (proxy sang AI service).
// Đăng ký TRƯỚC proxy /ai chung để /admin/ai/* được khớp trước.
router.use(
  "/admin/ai",
  authMiddleware,
  requireRoles("ADMIN"),
  (req, _res, next) => {
    req.headers["x-internal-token"] = INTERNAL_SERVICE_SECRET;
    next();
  },
  createProxyMiddleware({
    target: AI_SERVICE_URL,
    changeOrigin: true,
    onProxyReq: (proxyReq, req) => {
      const userId = req.headers["x-user-id"];
      const userEmail = req.headers["x-user-email"];
      const userRole = req.headers["x-user-role"];
      const authorization = req.headers.authorization;
      if (typeof userId === "string") proxyReq.setHeader("x-user-id", userId);
      if (typeof userEmail === "string")
        proxyReq.setHeader("x-user-email", userEmail);
      if (typeof userRole === "string")
        proxyReq.setHeader("x-user-role", userRole);
      if (typeof authorization === "string")
        proxyReq.setHeader("Authorization", authorization);
      proxyReq.setHeader("x-internal-token", INTERNAL_SERVICE_SECRET);
      fixRequestBody(proxyReq, req);
    },
    onError: serviceUnavailable("AI service (admin)"),
  }),
);

// Cần đăng nhập, chỉ admin: quản lý role của tài khoản
router.use(
  "/auth/users/:userId/role",
  authMiddleware,
  requireRoles("ADMIN"),
  createProxyMiddleware({
    target: AUTH_SERVICE_URL,
    changeOrigin: true,
    onError: serviceUnavailable("Auth service"),
  }),
);

// Cần đăng nhập, chỉ admin: quản lý người dùng của auth
router.use(
  "/auth/users",
  authMiddleware,
  requireRoles("ADMIN"),
  createProxyMiddleware({
    target: AUTH_SERVICE_URL,
    changeOrigin: true,
    onError: serviceUnavailable("Auth service"),
  }),
);

// Đối tác Gym tự đăng ký (công khai): giới hạn tần suất THEO IP, dùng store Redis khi có, xem
// partnerApplicationRateLimit.middleware.ts. Đặt TRƯỚC proxy /auth bên dưới; trần theo EMAIL
// nằm ở auth-service. `start` gửi email nên chặt hơn hẳn.
router.post("/auth/partner-applications/start", partnerApplicationStartLimiter);
router.use("/auth/partner-applications", partnerApplicationLimiter);

// Chỉ áp authRateLimiter cho các endpoint nhạy cảm (thông tin đăng nhập / OTP / dễ bị spam email);
// các endpoint vòng đời phiên (/auth/verify, /auth/refresh, /auth/logout, GET/PATCH /auth/me) vẫn chịu
// rateLimiter chung (mặc định 100 req / 60 giây).
const SENSITIVE_AUTH_RATE_LIMIT_PATHS = [
  "/auth/login",
  "/auth/register",
  "/auth/register/verify",
  "/auth/register/resend",
  "/auth/password-reset",
  "/auth/password-reset/request",
];
router.post(SENSITIVE_AUTH_RATE_LIMIT_PATHS, authRateLimiter);
// Đổi mật khẩu đòi mật khẩu hiện tại nên là chỗ có thể bị dò mật khẩu: giữ limiter chặt.
router.patch("/auth/me/password", authRateLimiter);

// Công khai: Auth Service
router.use(
  "/auth",
  createProxyMiddleware({
    target: AUTH_SERVICE_URL,
    changeOrigin: true,
    onError: serviceUnavailable("Auth service"),
  }),
);

// Cần đăng nhập: đăng ký làm PT (chỉ customer/admin kích hoạt được)
router.use(
  "/profile/me/become-pt",
  authMiddleware,
  requireRoles("CUSTOMER", "ADMIN"),
  createProxyMiddleware({
    target: USER_SERVICE_URL,
    changeOrigin: true,
    pathRewrite: { "^/profile": "/profile" },
    onError: serviceUnavailable("User service"),
  }),
);

// Cần đăng nhập, chỉ admin: các endpoint của user-service dành riêng cho admin. Trước đây chỉ có authMiddleware
// (bất kỳ Client/PT/Gym Owner đã đăng nhập nào cũng gọi được /profile/admin/contracts/summary và
// /profile/admin/stats và đọc dữ liệu hợp đồng/OCR của toàn nền tảng). Đăng ký trước mount /profile chung bên dưới
// để Express khớp prefix cụ thể hơn này trước.
router.use(
  "/profile/admin",
  authMiddleware,
  requireRoles("ADMIN"),
  createProxyMiddleware({
    target: USER_SERVICE_URL,
    changeOrigin: true,
    pathRewrite: { "^/profile": "/profile" },
    onError: serviceUnavailable("User service"),
  }),
);

// Cần đăng nhập: User Service
router.use(
  "/profile",
  authMiddleware,
  createProxyMiddleware({
    target: USER_SERVICE_URL,
    changeOrigin: true,
    pathRewrite: { "^/profile": "/profile" },
    onError: serviceUnavailable("User service"),
  }),
);

// Cần đăng nhập: Fitness Service (bài tập)
router.use(
  "/workouts",
  authMiddleware,
  createProxyMiddleware({
    target: FITNESS_SERVICE_URL,
    changeOrigin: true,
  }),
);

// Cần đăng nhập: Fitness Service (chu kỳ tập)
router.use(
  "/training-cycles",
  authMiddleware,
  createProxyMiddleware({
    target: FITNESS_SERVICE_URL,
    changeOrigin: true,
  }),
);

// Cần đăng nhập: Fitness Service (FitnessRoadmap + RoadmapPhase, điều phối hành trình dài hạn trên các chu kỳ tập,
// xem docs/fitness-roadmap-phase-integration-plan.md).
router.use(
  "/fitness-roadmaps",
  authMiddleware,
  createProxyMiddleware({
    target: FITNESS_SERVICE_URL,
    changeOrigin: true,
  }),
);

// Cần đăng nhập: Fitness Service (dữ liệu khách của PT/coach + giao giáo án). authMiddleware chỉ xác định người gọi;
// coach.service.ts mới kiểm tra quyền thật theo từng request dựa trên Contract.status===ACTIVE. Ở đây không có
// chặn theo role vì quyền của PT gắn với quan hệ (PT này + khách này), không phải quyền theo role chung.
router.use(
  "/coach",
  authMiddleware,
  createProxyMiddleware({
    target: FITNESS_SERVICE_URL,
    changeOrigin: true,
  }),
);

// Cần đăng nhập: Fitness Service (duyệt giáo án: client gửi chương trình hiện tại cho PT, PT quyết định).
// authMiddleware chỉ xác định người gọi; plan-review.service.ts tính lại chủ sở hữu / PT được giao / hợp đồng ACTIVE ở mỗi lần gọi.
router.use(
  "/plan-reviews",
  authMiddleware,
  createProxyMiddleware({
    target: FITNESS_SERVICE_URL,
    changeOrigin: true,
  }),
);

// Cần đăng nhập: Fitness Service (dinh dưỡng)
router.use(
  "/nutrition",
  authMiddleware,
  createProxyMiddleware({
    target: FITNESS_SERVICE_URL,
    changeOrigin: true,
  }),
);

// Cần đăng nhập: Fitness Service (khung import chuẩn của roadmap P2 + import Hevy P2.1). Không có body-parser
// đứng trước proxy này (như mọi route fitness-service ở trên): luồng request thô được chuyển đi chưa đọc, nên giới hạn
// duy nhất áp dụng là express.json() 15mb riêng của route ở fitness-service (app.ts).
router.use(
  "/imports",
  authMiddleware,
  createProxyMiddleware({
    target: FITNESS_SERVICE_URL,
    changeOrigin: true,
  }),
);

// Cần đăng nhập: Fitness Service (xuất JSON/CSV của roadmap P2.5). Chỉ đọc, chỉ GET nên không có body cần lo.
router.use(
  "/exports",
  authMiddleware,
  createProxyMiddleware({
    target: FITNESS_SERVICE_URL,
    changeOrigin: true,
  }),
);

// Cần đăng nhập: Fitness Service (chia sẻ/import mẫu bài tập của roadmap P2.6).
router.use(
  "/templates",
  authMiddleware,
  createProxyMiddleware({
    target: FITNESS_SERVICE_URL,
    changeOrigin: true,
  }),
);

// Cần đăng nhập: Fitness Service (thống kê)
router.use(
  "/stats",
  authMiddleware,
  createProxyMiddleware({
    target: FITNESS_SERVICE_URL,
    changeOrigin: true,
  }),
);

// Công khai: Exercises (xem không cần đăng nhập)
router.use(
  "/exercises",
  createProxyMiddleware({
    target: FITNESS_SERVICE_URL,
    changeOrigin: true,
  }),
);

// Danh mục thiết bị + thiết bị của từng user (dự án onboarding phòng gym). Mọi nơi gọi thật (wizard onboarding,
// Profile -> Training Setup) đều đã đăng nhập, nên khác /exercises, cả prefix được chặn ở đây thay vì để GET danh mục
// công khai mà không có lợi gì.
router.use(
  "/equipment",
  authMiddleware,
  createProxyMiddleware({
    target: FITNESS_SERVICE_URL,
    changeOrigin: true,
  }),
);

// Cần đăng nhập: tìm thực phẩm (Fitness Service)
router.use(
  "/food",
  authMiddleware,
  createProxyMiddleware({
    target: FITNESS_SERVICE_URL,
    changeOrigin: true,
  }),
);

// Route SSE riêng cho /plans/explain/stream.
// Giữ trước proxy /plans chung để phần giải thích kế hoạch không bị buffer.
router.post(
  "/plans/explain/stream",
  authMiddleware,
  (req: Request, res: Response) => {
    const userId = req.headers["x-user-id"];
    const userEmail = req.headers["x-user-email"];
    const userRole = req.headers["x-user-role"];
    const authorization = req.headers.authorization;

    const targetUrl = new URL(AI_SERVICE_URL);
    const isHttps = AI_SERVICE_URL.startsWith("https");
    const transport = isHttps ? https : http;
    const query = req.url.includes("?")
      ? req.url.slice(req.url.indexOf("?"))
      : "";

    const bodyChunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => bodyChunks.push(chunk));
    req.on("end", () => {
      const bodyData = Buffer.concat(bodyChunks);

      const requestHeaders: http.OutgoingHttpHeaders = {
        "content-type": "application/json",
        "content-length": bodyData.length,
        "x-internal-token": INTERNAL_SERVICE_SECRET,
      };
      if (typeof userId === "string") requestHeaders["x-user-id"] = userId;
      if (typeof userEmail === "string")
        requestHeaders["x-user-email"] = userEmail;
      if (typeof userRole === "string")
        requestHeaders["x-user-role"] = userRole;
      if (typeof authorization === "string")
        requestHeaders["authorization"] = authorization;

      const proxyReq = transport.request(
        {
          hostname: targetUrl.hostname,
          port: targetUrl.port ? Number(targetUrl.port) : isHttps ? 443 : 80,
          path: `/plans/explain/stream${query}`,
          method: "POST",
          headers: requestHeaders,
        },
        (proxyRes) => {
          res.writeHead(
            proxyRes.statusCode ?? 200,
            proxyRes.headers as Record<string, string | string[]>,
          );
          proxyRes.pipe(res, { end: true });
        },
      );

      proxyReq.on("error", (err) => {
        logger.error({ err }, "Plan explain SSE stream error");
        if (!res.headersSent) {
          res.status(503).json({
            success: false,
            error: {
              code: "SERVICE_UNAVAILABLE",
              message: "AI service unavailable",
            },
          });
        } else {
          res.end();
        }
      });

      res.on("close", () => {
        if (!res.writableEnded && !proxyReq.destroyed) {
          proxyReq.destroy();
        }
      });
      proxyReq.write(bodyData);
      proxyReq.end();
    });

    req.on("error", (err) => {
      logger.error({ err }, "Plan explain stream request read error");
      if (!res.headersSent) {
        res.status(400).json({
          success: false,
          error: { code: "REQUEST_ERROR", message: "Request error" },
        });
      }
    });
  },
);

// Cần đăng nhập: Plans (AI Service)
router.post(
  "/plans/nutrition/:planId/save-to-nutrition",
  authMiddleware,
  json(),
  async (req: Request, res: Response) => {
    const userId = req.headers["x-user-id"];
    const userEmail = req.headers["x-user-email"];
    const userRole = req.headers["x-user-role"];
    const authorization = req.headers.authorization;

    try {
      const response = await axios.post(
        `${AI_SERVICE_URL}/plans/nutrition/${encodeURIComponent(req.params.planId)}/save-to-nutrition`,
        req.body,
        {
          timeout: 30000,
          headers: {
            ...(typeof userId === "string" ? { "x-user-id": userId } : {}),
            ...(typeof userEmail === "string"
              ? { "x-user-email": userEmail }
              : {}),
            ...(typeof userRole === "string"
              ? { "x-user-role": userRole }
              : {}),
            ...(typeof authorization === "string"
              ? { Authorization: authorization }
              : {}),
            "x-internal-token": INTERNAL_SERVICE_SECRET,
          },
          validateStatus: () => true,
        },
      );

      res.status(response.status).json(response.data);
    } catch (err) {
      logger.error({ err }, "Nutrition plan save proxy error");
      res.status(503).json({
        success: false,
        error: {
          code: "SERVICE_UNAVAILABLE",
          message: "AI service is unavailable",
        },
      });
    }
  },
);

router.use(
  "/plans",
  authMiddleware,
  (req, _res, next) => {
    req.headers["x-internal-token"] = INTERNAL_SERVICE_SECRET;
    next();
  },
  createProxyMiddleware({
    target: AI_SERVICE_URL,
    changeOrigin: true,
    onProxyReq: (proxyReq, req) => {
      const userId = req.headers["x-user-id"];
      const userEmail = req.headers["x-user-email"];
      const userRole = req.headers["x-user-role"];
      const authorization = req.headers.authorization;

      if (typeof userId === "string") proxyReq.setHeader("x-user-id", userId);
      if (typeof userEmail === "string") {
        proxyReq.setHeader("x-user-email", userEmail);
      }
      if (typeof userRole === "string") {
        proxyReq.setHeader("x-user-role", userRole);
      }
      if (typeof authorization === "string") {
        proxyReq.setHeader("Authorization", authorization);
      }
      proxyReq.setHeader("x-internal-token", INTERNAL_SERVICE_SECRET);
    },
    onError: serviceUnavailable("AI service"),
  }),
);

router.use(
  "/marketplace",
  authMiddleware,
  (req, _res, next) => {
    req.headers["x-internal-token"] = INTERNAL_SERVICE_SECRET;
    next();
  },
  createProxyMiddleware({
    target: AI_SERVICE_URL,
    changeOrigin: true,
    onProxyReq: (proxyReq, req) => {
      const userId = req.headers["x-user-id"];
      const userEmail = req.headers["x-user-email"];
      const userRole = req.headers["x-user-role"];
      const authorization = req.headers.authorization;

      if (typeof userId === "string") proxyReq.setHeader("x-user-id", userId);
      if (typeof userEmail === "string") {
        proxyReq.setHeader("x-user-email", userEmail);
      }
      if (typeof userRole === "string") {
        proxyReq.setHeader("x-user-role", userRole);
      }
      if (typeof authorization === "string") {
        proxyReq.setHeader("Authorization", authorization);
      }
      proxyReq.setHeader("x-internal-token", INTERNAL_SERVICE_SECRET);
    },
    onError: serviceUnavailable("AI service"),
  }),
);

// Limiter tính theo chi phí cho các lời gọi LLM thật: khớp cả /ai/ask và /ai/ask/stream (`use()` của Express khớp theo
// prefix), đăng ký trước cả hai để áp dụng bất kể route nào bên dưới xử lý request. Mọi endpoint /ai/* khác
// (sessions, memories, feedback) vẫn dùng limiter chung: đó là CRUD rẻ, không phải lời gọi LLM.
router.use("/ai/ask", aiAskRateLimiter);

// Route SSE riêng cho /ai/ask/stream.
// http-proxy-middleware v2 buffer response chunked, làm hỏng SSE. Route này dùng module http gốc của Node để chuyển response
// mà không buffer. Body được thu thủ công (không pipe) để tránh lỗi trạng thái stream sau authMiddleware bất đồng bộ.
// PHẢI đăng ký TRƯỚC proxy /ai chung bên dưới.
router.post("/ai/ask/stream", authMiddleware, (req: Request, res: Response) => {
  const userId = req.headers["x-user-id"];
  const userEmail = req.headers["x-user-email"];
  const userRole = req.headers["x-user-role"];
  const authorization = req.headers.authorization;

  const targetUrl = new URL(AI_SERVICE_URL);
  const isHttps = AI_SERVICE_URL.startsWith("https");
  const transport = isHttps ? https : http;

  // Thu body request trước khi chuyển đi. authMiddleware là async nên stream req có thể ở trạng thái không chắc chắn;
  // đọc tường minh an toàn hơn pipe.
  const bodyChunks: Buffer[] = [];
  req.on("data", (chunk: Buffer) => bodyChunks.push(chunk));
  req.on("end", () => {
    const bodyData = Buffer.concat(bodyChunks);

    const requestHeaders: http.OutgoingHttpHeaders = {
      "content-type": "application/json",
      "content-length": bodyData.length,
      "x-internal-token": INTERNAL_SERVICE_SECRET,
    };
    if (typeof userId === "string") requestHeaders["x-user-id"] = userId;
    if (typeof userEmail === "string")
      requestHeaders["x-user-email"] = userEmail;
    if (typeof userRole === "string") requestHeaders["x-user-role"] = userRole;
    if (typeof authorization === "string")
      requestHeaders["authorization"] = authorization;

    const proxyReq = transport.request(
      {
        hostname: targetUrl.hostname,
        port: targetUrl.port ? Number(targetUrl.port) : isHttps ? 443 : 80,
        path: "/ai/ask/stream",
        method: "POST",
        headers: requestHeaders,
      },
      (proxyRes) => {
        res.writeHead(
          proxyRes.statusCode ?? 200,
          proxyRes.headers as Record<string, string | string[]>,
        );
        proxyRes.pipe(res, { end: true });
      },
    );

    proxyReq.on("error", (err) => {
      logger.error({ err }, "AI service SSE stream error");
      if (!res.headersSent) {
        res.status(503).json({
          success: false,
          error: {
            code: "SERVICE_UNAVAILABLE",
            message: "AI service unavailable",
          },
        });
      } else {
        res.end();
      }
    });

    res.on("close", () => {
      if (!res.writableEnded && !proxyReq.destroyed) {
        proxyReq.destroy();
      }
    });
    proxyReq.write(bodyData);
    proxyReq.end();
  });

  req.on("error", (err) => {
    logger.error({ err }, "SSE stream request read error");
    if (!res.headersSent) {
      res.status(400).json({
        success: false,
        error: { code: "REQUEST_ERROR", message: "Request error" },
      });
    }
  });
});

// Cần đăng nhập: AI Service
router.use(
  "/ai",
  authMiddleware,
  createProxyMiddleware({
    target: AI_SERVICE_URL,
    changeOrigin: true,
    onProxyReq: (proxyReq, req) => {
      const userId = req.headers["x-user-id"];
      const userEmail = req.headers["x-user-email"];
      const userRole = req.headers["x-user-role"];
      const authorization = req.headers.authorization;

      if (typeof userId === "string") proxyReq.setHeader("x-user-id", userId);
      if (typeof userEmail === "string")
        proxyReq.setHeader("x-user-email", userEmail);
      if (typeof userRole === "string")
        proxyReq.setHeader("x-user-role", userRole);
      if (typeof authorization === "string") {
        proxyReq.setHeader("Authorization", authorization);
      }
      proxyReq.setHeader("x-internal-token", INTERNAL_SERVICE_SECRET);
    },
    onError: serviceUnavailable("AI service"),
  }),
);

// Cần đăng nhập: Chat Service (REST). Socket.IO có mount riêng bên dưới.
router.use(
  "/chat",
  authMiddleware,
  createProxyMiddleware({
    target: CHAT_SERVICE_URL,
    changeOrigin: true,
    onProxyReq: (proxyReq, req) => {
      const userId = req.headers["x-user-id"];
      const userEmail = req.headers["x-user-email"];
      const userRole = req.headers["x-user-role"];
      const authorization = req.headers.authorization;

      if (typeof userId === "string") proxyReq.setHeader("x-user-id", userId);
      if (typeof userEmail === "string")
        proxyReq.setHeader("x-user-email", userEmail);
      if (typeof userRole === "string")
        proxyReq.setHeader("x-user-role", userRole);
      if (typeof authorization === "string") {
        proxyReq.setHeader("Authorization", authorization);
      }
      proxyReq.setHeader("x-internal-token", INTERNAL_SERVICE_SECRET);
    },
    // Tin nhắn gửi qua REST cũng được báo trên socket của gateway, xem chatRestRelay.ts.
    onProxyRes: (proxyRes, req) => relayRestChatMessage(proxyRes, req as typeof req & { originalUrl?: string }),
    onError: serviceUnavailable("Chat service"),
  }),
);

// Socket.IO của chat qua gateway, tương ứng proxy "/chat-socket.io" trong frontend/web/vite.config.ts.
// chat-service chạy một server Socket.IO RIÊNG khác của gateway, và cả hai mặc định cùng đường dẫn "/socket.io",
// nên chat dùng một prefix khác ở đây rồi được viết lại về đường dẫn thật khi gửi lên upstream.
// Lý do có route này: client chỉ tới được MỘT origin (app Expo trỏ vào một URL gateway / tunnel, hoặc web phục vụ qua
// một tunnel) không thể đồng thời mở kết nối trực tiếp tới chat-service ở :3005. Đưa websocket của chat qua gateway
// giúp mô hình đó chỉ cần một URL công khai. Không có authMiddleware: Socket.IO mang token trong handshake kết nối,
// và chat-service tự xác thực nó.
// `ws` cố ý để TẮT. Với `ws: true`, http-proxy-middleware tự đăng ký vào sự kiện "upgrade" của server thô ở request
// HTTP thường đầu tiên tới middleware này, và vì proxy này không có ngữ cảnh đường dẫn riêng (prefix "/chat-socket.io"
// là mount của Express, mà upgrade thô không đi qua), listener đó nhận MỌI upgrade, kể cả "/socket.io" của chính gateway.
// Chỉ một GET polling không xác thực ở đây cũng đủ làm hỏng realtime của mọi người cho tới khi khởi động lại gateway
// ("Invalid WebSocket frame: RSV1 must be clear"). server.ts chuyển upgrade "/chat-socket.io" tường minh qua `.upgrade`,
// cách này chạy được mà không cần tuỳ chọn đó.
export const chatSocketProxy = createProxyMiddleware({
  target: CHAT_SERVICE_URL,
  changeOrigin: true,
  ws: false,
  pathRewrite: { "^/chat-socket.io": "/socket.io" },
  onError: serviceUnavailable("Chat service (socket)"),
});
router.use("/chat-socket.io", chatSocketProxy);

// Cần đăng nhập: Contracts (User Service)
router.use(
  "/contracts",
  authMiddleware,
  createProxyMiddleware({
    target: USER_SERVICE_URL,
    changeOrigin: true,
    onError: serviceUnavailable("User service"),
  }),
);

// Cần đăng nhập: CRUD gói dịch vụ của chính PT (User Service). Phát hiện thiếu khi dựng bộ E2E cho PT Coaching Workspace:
// pt_service_package.routes.ts (mount ở /me/service-packages trong user-service) không có mục nào ở gateway, nên app thật,
// tức mọi phiên trình duyệt đi qua gateway, không bao giờ tới được nó; phần quản lý gói trong PTProfilePage.tsx bị cô lập
// âm thầm trên stack đang chạy.
router.use(
  "/me/service-packages",
  authMiddleware,
  createProxyMiddleware({
    target: USER_SERVICE_URL,
    changeOrigin: true,
    onError: serviceUnavailable("User service"),
  }),
);

// Cần đăng nhập: Availability (User Service)
router.use(
  "/availability",
  authMiddleware,
  createProxyMiddleware({
    target: USER_SERVICE_URL,
    changeOrigin: true,
    onError: serviceUnavailable("User service"),
  }),
);

// Cần đăng nhập: Sessions (User Service)
router.use(
  "/sessions",
  authMiddleware,
  createProxyMiddleware({
    target: USER_SERVICE_URL,
    changeOrigin: true,
    onError: serviceUnavailable("User service"),
  }),
);

// Admin: các buổi bị tranh chấp (User Service). user-service tự kiểm tra lại role ADMIN.
router.use(
  "/admin/sessions",
  authMiddleware,
  requireRoles("ADMIN"),
  createProxyMiddleware({
    target: USER_SERVICE_URL,
    changeOrigin: true,
    onError: serviceUnavailable("User service (admin)"),
  }),
);

// Hồ sơ tranh chấp (slice 1), phía admin: tiếp nhận, bằng chứng, đánh giá, kết luận, đề xuất, duyệt bốn mắt (User Service).
// user-service tự kiểm tra lại role ADMIN và lấy admin thực hiện từ token đã xác thực.
router.use(
  "/admin/dispute-cases",
  authMiddleware,
  requireRoles("ADMIN"),
  createProxyMiddleware({
    target: USER_SERVICE_URL,
    changeOrigin: true,
    onError: serviceUnavailable("User service (dispute cases)"),
  }),
);

// Đối chiếu mở muộn (D77 OPEN), phía admin, bốn mắt (User Service). Gateway chỉ chặn theo role và chuyển tiếp; user-service
// kiểm tra lại ADMIN, lấy admin thực hiện từ token đã xác thực và từ chối mọi route ghi (409 LATE_OPEN_RECONCILIATION_DISABLED)
// khi cờ fail-closed của nó đang tắt, tức mọi môi trường trừ môi trường test cô lập. Proxy route này không bật thêm gì.
router.use(
  "/admin/late-open-reconciliations",
  authMiddleware,
  requireRoles("ADMIN"),
  createProxyMiddleware({
    target: USER_SERVICE_URL,
    changeOrigin: true,
    onError: serviceUnavailable("User service (late-open reconciliation)"),
  }),
);

// D65-B: admin xử lý khoản tiền đang giữ của buổi NO_SHOW (User Service): đề xuất / duyệt / danh sách / chi tiết. Gateway chỉ cho ADMIN;
// user-service kiểm tra lại ADMIN, xung đột lợi ích và bốn mắt, và lấy admin thực hiện từ token đã xác thực.
router.use(
  "/admin/unconfirmed-session-resolutions",
  authMiddleware,
  requireRoles("ADMIN"),
  createProxyMiddleware({
    target: USER_SERVICE_URL,
    changeOrigin: true,
    onError: serviceUnavailable("User service (D65-B resolution)"),
  }),
);

// Hồ sơ tranh chấp (slice 1), phía các bên: client / PT của một hồ sơ đọc bản đã che của chính mình và nộp lời khai cùng
// metadata bằng chứng. Bất kỳ user đã đăng nhập nào cũng tới được route; user-service chỉ trả lời cho bên thuộc hồ sơ.
router.use(
  "/dispute-cases",
  authMiddleware,
  createProxyMiddleware({
    target: USER_SERVICE_URL,
    changeOrigin: true,
    onError: serviceUnavailable("User service"),
  }),
);

// Admin: tạm đình chỉ PT: đình chỉ / gỡ / lịch sử / danh sách / giải trình (User Service). Gateway chặn theo role;
// user-service kiểm tra lại ADMIN và lấy admin thực hiện từ token đã xác thực.
router.use(
  "/admin/pts",
  authMiddleware,
  requireRoles("ADMIN"),
  createProxyMiddleware({
    target: USER_SERVICE_URL,
    changeOrigin: true,
    onError: serviceUnavailable("User service (admin PT restrictions)"),
  }),
);

// Admin: quản lý tin đăng PT (User Service): hàng chờ duyệt, duyệt / từ chối / yêu cầu sửa, sửa trực tiếp, gỡ ảnh thể hình,
// lịch sử. Gateway chặn theo role; user-service kiểm tra lại ADMIN và lấy admin thực hiện từ token đã xác thực.
// Ở đây chỉ khai báo prefix con /pts: /admin/listings/gyms thuộc gym-service.
router.use(
  "/admin/listings/pts",
  authMiddleware,
  requireRoles("ADMIN"),
  createProxyMiddleware({
    target: USER_SERVICE_URL,
    changeOrigin: true,
    onError: serviceUnavailable("User service (admin PT listings)"),
  }),
);

// Công khai: ảnh thể hình của PT (User Service). Không cần đăng nhập, chỉ GET/HEAD: service trả 404 trừ khi ảnh đã
// PUBLISHED và trainer đang hiển thị công khai, còn lại trả 302 tới một presigned URL ngắn hạn. Mọi phương thức khác
// ngoài đọc không bao giờ tới service.
router.use(
  "/media/pt-physique",
  (req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.setHeader("Allow", "GET, HEAD");
      return res.status(405).json({ error: "Method not allowed" });
    }
    return next();
  },
  createProxyMiddleware({
    target: USER_SERVICE_URL,
    changeOrigin: true,
    onError: serviceUnavailable("User service (media)"),
  }),
);

// Công khai: ảnh chi nhánh gym (Gym Service). Không cần đăng nhập, chỉ GET/HEAD: service trả 404 trừ khi ảnh đã
// PUBLISHED và chi nhánh đang hiển thị công khai, còn lại trả 302 tới một presigned URL ngắn hạn (hoặc stream ảnh trên đĩa).
// Mọi phương thức khác ngoài đọc không bao giờ tới service.
router.use(
  "/media/gym-photos",
  (req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.setHeader("Allow", "GET, HEAD");
      return res.status(405).json({ error: "Method not allowed" });
    }
    return next();
  },
  createProxyMiddleware({
    target: GYM_SERVICE_URL,
    changeOrigin: true,
    onError: serviceUnavailable("Gym service (media)"),
  }),
);

// Cần đăng nhập: Notifications (User Service)
router.use(
  "/notifications",
  authMiddleware,
  createProxyMiddleware({
    target: USER_SERVICE_URL,
    changeOrigin: true,
    onError: serviceUnavailable("User service"),
  }),
);

// Cần đăng nhập: InBody (User Service)
router.use(
  "/inbody",
  authMiddleware,
  createProxyMiddleware({
    target: USER_SERVICE_URL,
    changeOrigin: true,
    pathRewrite: { "^/inbody": "/inbody" },
    // Trích xuất ảnh bằng OCR có thể chạy hàng chục giây.
    timeout: 180000,
    proxyTimeout: 180000,
    onError: serviceUnavailable("User service"),
  }),
);

// Công khai (chặn bằng chữ ký, không phải phiên đăng nhập): tải tài liệu đơn đăng ký PT. Được nạp bằng thẻ <img src=...>
// thường, không gắn được header Authorization, nên route này KHÔNG được đặt sau authMiddleware. Đăng ký trước mount
// /pt-applications chung bên dưới để Express khớp đường dẫn cụ thể hơn này trước. Quyền được user-service tự kiểm bằng
// chữ ký HMAC ngắn hạn trong query exp/sig của URL (xem ptDocumentUrl.util.ts); URL đó chỉ được phát ra trong các response
// getMe/getById/listApplications đã qua kiểm tra đăng nhập, và không đoán/giả được nếu không có secret phía server.
router.use(
  "/pt-applications/documents",
  createProxyMiddleware({
    target: USER_SERVICE_URL,
    changeOrigin: true,
    pathRewrite: { "^/pt-applications/documents": "/pt-applications/documents" },
    onError: serviceUnavailable("User service"),
  }),
);

// Cần đăng nhập: PT Applications (User Service)
router.use(
  "/pt-applications",
  authMiddleware,
  createProxyMiddleware({
    target: USER_SERVICE_URL,
    changeOrigin: true,
    pathRewrite: { "^/pt-applications": "/pt-applications" },
    onError: serviceUnavailable("User service"),
  }),
);

// Công khai: bộ ảnh chi nhánh gym (Gym Service). Phải đăng ký TRƯỚC route `/uploads` -> USER_SERVICE_URL bao trùm bên dưới,
// vì Express khớp prefix theo thứ tự đăng ký và đây là đường con cụ thể hơn của nó.
// Bước 5 "Photos" của form chi nhánh: các ảnh này thực sự công khai (thư viện marketing), cùng mức lộ ra như ảnh hồ sơ;
// khác với complaint-photos / tài liệu xác minh vốn chỉ phục vụ qua route có xác thực và không có mount tĩnh nào.
router.use(
  "/uploads/gym-photos",
  createProxyMiddleware({
    target: GYM_SERVICE_URL,
    changeOrigin: true,
    onError: serviceUnavailable("Gym service (Uploads)"),
  }),
);

// Công khai: Uploads (User Service)
router.use(
  "/uploads",
  createProxyMiddleware({
    target: USER_SERVICE_URL,
    changeOrigin: true,
    onError: serviceUnavailable("User service (Uploads)"),
  }),
);

// Công khai: Locations (User Service)
router.use(
  "/locations",
  createProxyMiddleware({
    target: USER_SERVICE_URL,
    changeOrigin: true,
    pathRewrite: { "^/locations": "/locations" },
    onError: serviceUnavailable("User service (Locations)"),
  }),
);

// Cần đăng nhập: CRUD địa điểm tập của chính PT (khám phá/lên lịch giai đoạn 2). Cùng lỗ hổng như trên: user-service mount
// ở cấp cao nhất (app.use("/pt/training-locations", ...)) nên cần một route proxy tường minh. PTProfilePage.tsx đã gọi
// route này và bị 404 trên app đang chạy.
router.use(
  "/pt/training-locations",
  authMiddleware,
  requireRoles("PT"),
  createProxyMiddleware({
    target: USER_SERVICE_URL,
    changeOrigin: true,
    onError: serviceUnavailable("User service"),
  }),
);

// Các route proxy của Payment Service

// Payment: lịch sử của client (cần đăng nhập)
router.use(
  '/me/payments',
  authMiddleware,
  createProxyMiddleware({
    target: PAYMENT_SERVICE_URL,
    changeOrigin: true,
    onError: serviceUnavailable('Payment service'),
  }),
);

// Ví: ví client + nạp tiền (cần đăng nhập). payment-service phục vụ các route này dưới /me và tự kiểm tra
// đăng nhập bằng header x-user-* mà gateway đã gắn.
router.use(
  '/me/wallet',
  authMiddleware,
  createProxyMiddleware({
    target: PAYMENT_SERVICE_URL,
    changeOrigin: true,
    onError: serviceUnavailable('Payment service'),
  }),
);

// Ví thu nhập của PT (cần đăng nhập). Việc kiểm tra role PT nằm ở payment-service (trả 403 cho người không phải PT),
// nên không có requireRoles ở đây, khớp với chính sách route hiện có.
router.use(
  '/me/pt-wallet',
  authMiddleware,
  createProxyMiddleware({
    target: PAYMENT_SERVICE_URL,
    changeOrigin: true,
    onError: serviceUnavailable('Payment service'),
  }),
);

// Payment: webhook từ nhà cung cấp (không cần đăng nhập, chữ ký được payment-service xác minh)
router.post(
  '/payments/webhook/:provider',
  createProxyMiddleware({
    target: PAYMENT_SERVICE_URL,
    changeOrigin: true,
    onError: serviceUnavailable('Payment service (webhook)'),
  }),
);
// VNPay IPN là GET
router.get(
  '/payments/webhook/:provider',
  createProxyMiddleware({
    target: PAYMENT_SERVICE_URL,
    changeOrigin: true,
    onError: serviceUnavailable('Payment service (webhook)'),
  }),
);

// Route nhận return-URL của VNPay (không đăng nhập: đây là VNPay chuyển trình duyệt người trả tiền quay về, không phải
// lời gọi có xác thực của app; chính query string được xác minh chữ ký trong payment-service). Trước đây chỉ tới được
// bằng cách gọi thẳng cổng 3007 của payment-service: ổn trong cùng mạng LAN nhưng không tới được qua tunnel vốn chỉ
// chuyển cổng 3000. Proxy ở đây giúp CÙNG một URL gateway qua tunnel làm luôn địa chỉ quay về
// (xem x-public-base-url ở app.ts, được đưa vào VNPAY_RETURN_URL lúc checkout).
router.get(
  '/payments/vnpay/return',
  createProxyMiddleware({ target: PAYMENT_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Payment service') }),
);
// Cùng lý do về khả năng tới được, cho trang checkout giả lập cục bộ khi VNPAY_SIMULATE=true.
router.get(
  '/payments/vnpay/sim',
  createProxyMiddleware({ target: PAYMENT_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Payment service') }),
);

// Tự rút tiền (PT hoặc CLIENT): payment-service suy ra ví nào từ role của người gọi qua header x-user-role mà gateway gắn.
router.use(
  '/me/withdrawals',
  authMiddleware,
  createProxyMiddleware({
    target: PAYMENT_SERVICE_URL,
    changeOrigin: true,
    onError: serviceUnavailable('Payment service'),
  }),
);

// Payment: các endpoint admin
router.use(
  '/admin/payments',
  authMiddleware,
  requireRoles('ADMIN'),
  createProxyMiddleware({
    target: PAYMENT_SERVICE_URL,
    changeOrigin: true,
    onError: serviceUnavailable('Payment service (admin)'),
  }),
);

// Các route proxy của Gym Service
// Tách theo phương thức: GET công khai không cần đăng nhập; các thao tác ghi chặn theo role.
// /internal/* không bao giờ được proxy ở đây: chỉ dùng service-secret, chỉ tới được trong mạng Docker
// (giống ranh giới tương ứng của payment-service).

// Công khai: duyệt gym/gói/trainer (chính gym-service lọc về APPROVED/ACTIVE/PUBLIC)
router.get('/gyms', createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service') }));
// Route cụ thể đặt TRƯỚC /gyms/:id để bộ khớp tham số không nuốt /gyms/search và /gyms/brand-options.
router.post('/gyms/search', createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service') }));
router.get('/gyms/brand-options', createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service') }));
// [/seed-discovery]
router.get('/gyms/:id', createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service') }));
router.get('/gyms/:gymId/plans', createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service') }));
router.get('/gyms/:gymId/trainers', createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service') }));
router.get('/gyms/:gymId/reviews', createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service') }));

// Client: mua lần đầu + thử lại/huỷ/danh sách (CUSTOMER hoặc PT đóng vai người mua)
router.post(
  '/gyms/:gymId/memberships',
  authMiddleware,
  requireRoles('CUSTOMER', 'PT'),
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service') }),
);
// Được kiểm tra trước hộp thoại xác nhận mua.
router.get(
  '/gyms/:gymId/membership-warnings',
  authMiddleware,
  requireRoles('CUSTOMER', 'PT'),
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service') }),
);
// Viết/xoá đánh giá gym: chỉ người mua đã đăng nhập (gym-service xác minh họ thực sự đã mua).
router.post(
  '/gyms/:gymId/reviews',
  authMiddleware,
  requireRoles('CUSTOMER', 'PT'),
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service') }),
);
router.delete(
  '/gyms/:gymId/reviews',
  authMiddleware,
  requireRoles('CUSTOMER', 'PT'),
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service') }),
);
router.use(
  '/me/gym-memberships',
  authMiddleware,
  requireRoles('CUSTOMER', 'PT'),
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service') }),
);
// Hội viên quét QR ở quầy lễ tân của gym để ghi lượt tập của chính mình.
router.use(
  '/me/gym-checkins',
  authMiddleware,
  requireRoles('CUSTOMER', 'PT'),
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service') }),
);
// PT quét QR chi nhánh để ghi sự có mặt của chính mình tại chỗ. Đường dẫn khác /me/gym-checkins và chỉ dành cho PT ở đây;
// gym-service tự kiểm tra lại role PT.
router.use(
  '/me/pt-gym-checkins',
  authMiddleware,
  requireRoles('PT'),
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service') }),
);

// Báo cáo vấn đề (riêng tư, không bao giờ công khai, khác với route đánh giá ở trên). Upload multipart được proxy
// nguyên vẹn: multer của gym-service tự parse, gateway không có lý do đụng vào body.
router.post(
  '/gyms/:gymId/complaints',
  authMiddleware,
  requireRoles('CUSTOMER', 'PT'),
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service') }),
);
router.use(
  '/me/complaints',
  authMiddleware,
  requireRoles('CUSTOMER', 'PT'),
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service') }),
);
router.use(
  '/complaint-photos',
  authMiddleware,
  requireRoles('CUSTOMER', 'PT'),
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service') }),
);
// Hồ sơ khiếu nại của chính người báo cáo (gym-service trả 404 với hồ sơ mà người gọi không nộp).
router.use(
  '/me/complaint-cases',
  authMiddleware,
  requireRoles('CUSTOMER', 'PT'),
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service') }),
);

// PT: lời mời liên kết với gym
router.use(
  '/pt/gym-invitations',
  authMiddleware,
  requireRoles('PT'),
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service') }),
);
router.use(
  '/pt/gym-affiliations',
  authMiddleware,
  requireRoles('PT'),
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service') }),
);

// PT <-> gym: thương lượng chia doanh thu, phía PT khởi xướng.
router.post(
  '/gyms/:gymId/collaborations',
  authMiddleware,
  requireRoles('PT'),
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service') }),
);
router.patch(
  '/collaborations/:id',
  authMiddleware,
  requireRoles('PT'),
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service') }),
);
router.delete(
  '/collaborations/:id',
  authMiddleware,
  requireRoles('PT'),
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service') }),
);
// PT và GYM_OWNER dùng chung: gym-service phân nhánh theo role của chính người gọi.
router.get(
  '/me/collaborations',
  authMiddleware,
  requireRoles('PT', 'GYM_OWNER'),
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service') }),
);
// Công khai: trainer có hợp tác đã được chấp nhận với những gym nào.
router.get(
  '/pt/:ptUserId/gyms',
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service') }),
);

// Quản lý đối tác phòng tập: người nhận thư mời chưa có tài khoản nên không gắn authMiddleware được.
// Cùng dạng với /gyms công khai ở trên.
// logLevel 'silent': dòng lỗi của chính thư viện proxy in URL thô, trong đó có token lời mời.
// serviceUnavailable vẫn ghi lỗi, nhưng không kèm đường dẫn.
router.get(
  '/partner-invitations/:token',
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, logLevel: 'silent', onError: serviceUnavailable('Gym service') }),
);
router.post(
  '/partner-invitations/:token/accept',
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, logLevel: 'silent', onError: serviceUnavailable('Gym service') }),
);

// Phần bằng chứng / giải trình của Gym trong hồ sơ khiếu nại gym (gym-service kiểm tra lại phạm vi chi nhánh; không có route quyết định nào đằng sau).
router.use(
  '/owner/complaint-cases',
  authMiddleware,
  requireRoles('GYM_OWNER'),
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service') }),
);

// Owner: quản lý gym/gói/hội viên/ví (gym-service xác minh quyền sở hữu từng dòng)
router.use(
  '/owner/gyms',
  authMiddleware,
  requireRoles('GYM_OWNER'),
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service') }),
);
// Owner: CRUD brand (chuỗi). Đường dẫn anh em nằm ngoài prefix /owner/gyms ở trên, nên cũng như
// /owner/collaborations bên dưới, cần khai báo tường minh riêng, nếu không sẽ 404 ở gateway dù gọi thẳng gym-service vẫn chạy.
router.use(
  '/owner/brands',
  authMiddleware,
  requireRoles('GYM_OWNER'),
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service') }),
);
// Bước 6 "Verification" của form chi nhánh. `/owner/branch-documents/:token` (route phục vụ riêng tư) là đường dẫn
// anh em nằm ngoài `/owner/gyms`, cùng lưu ý như `/owner/brands` ở trên.
router.use(
  '/owner/branch-documents',
  authMiddleware,
  requireRoles('GYM_OWNER'),
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service') }),
);
// `/owner/gyms/:gymId/collaborations` (mời PT) đã nằm trong proxy `/owner/gyms` bao trùm ở trên.
// `/owner/collaborations/:id` (phản hồi/chấm dứt) là đường anh em nằm ngoài prefix đó và cần khai báo riêng.
router.use(
  '/owner/collaborations',
  authMiddleware,
  requireRoles('GYM_OWNER'),
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service') }),
);
// Hồ sơ đối tác TỰ ĐĂNG KÝ (GYM_PARTNER_SELF_ONBOARDING_SPEC.md) — vùng ứng viên: status/bootstrap,
// điền hồ sơ, tải lên, nộp. Phải khai báo riêng như /owner/onboarding: gateway chỉ proxy các prefix
// /owner/* được liệt kê tường minh, prefix mới không có ở đây sẽ 404 dù gym-service có route. Gateway
// chỉ chặn theo role; ai được làm gì trong vùng này do gym-service quyết định.
router.use(
  '/owner/application',
  authMiddleware,
  requireRoles('GYM_OWNER'),
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service') }),
);
// Phase 3 — trình thiết lập lần đầu (5 bước) + owner tự mời/thu hồi quản lý chi nhánh.
router.use(
  '/owner/onboarding',
  authMiddleware,
  requireRoles('GYM_OWNER'),
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service') }),
);
router.use(
  '/owner/partner-accounts',
  authMiddleware,
  requireRoles('GYM_OWNER'),
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service') }),
);
router.use(
  '/owner/partner-invitations',
  authMiddleware,
  requireRoles('GYM_OWNER'),
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service') }),
);

// Admin: duyệt gym
router.use(
  '/admin/gyms',
  authMiddleware,
  requireRoles('ADMIN'),
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service (admin)') }),
);

// Admin: kiểm duyệt brand. Đường dẫn anh em nằm ngoài /admin/gyms ở trên, cùng lưu ý như /owner/brands:
// cần khai báo tường minh riêng, nếu không sẽ 404 ở gateway.
router.use(
  '/admin/brands',
  authMiddleware,
  requireRoles('ADMIN'),
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service (admin)') }),
);

// Admin: hoàn tiền ngoại lệ cho gói hội viên. Prefix riêng, tách khỏi /admin/gyms ở trên, cần khai báo riêng.
router.use(
  '/admin/gym-memberships',
  authMiddleware,
  requireRoles('ADMIN'),
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service (admin)') }),
);

// Quản lý đối tác phòng tập (Phase 2-5) — hồ sơ đối tác, tài khoản, thư mời, thẩm định,
// tạm khoá/chấm dứt, chiết khấu. Sibling prefixes ngoài /admin/gyms, cần khai báo riêng.
router.use(
  '/admin/partners',
  authMiddleware,
  requireRoles('ADMIN'),
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service (admin)') }),
);
router.use(
  '/admin/partner-accounts',
  authMiddleware,
  requireRoles('ADMIN'),
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service (admin)') }),
);
router.use(
  '/admin/commission-rate',
  authMiddleware,
  requireRoles('ADMIN'),
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service (admin)') }),
);

// Khiếu nại/vi phạm, phía admin.
router.use(
  '/admin/complaints',
  authMiddleware,
  requireRoles('ADMIN'),
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service (admin)') }),
);
router.use(
  '/admin/complaint-photos',
  authMiddleware,
  requireRoles('ADMIN'),
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service (admin)') }),
);
// Lớp HỒ SƠ khiếu nại gym (không gian làm việc của admin). gym-service kiểm tra lại role và từ chối mọi thao tác ghi trừ khi cờ fail-closed của chính nó đang bật.
router.use(
  '/admin/complaint-cases',
  authMiddleware,
  requireRoles('ADMIN'),
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service (admin)') }),
);

// Bước 6 "Verification", phục vụ tài liệu cho admin (phòng thủ nhiều lớp).
router.use(
  '/admin/branch-documents',
  authMiddleware,
  requireRoles('ADMIN'),
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service (admin)') }),
);

// Quản lý tin đăng chi nhánh (B2): kiểm duyệt tin đăng của chi nhánh và danh mục tiện ích (Gym Service). Các prefix anh em nằm ngoài
// /admin/gyms và /owner/gyms, nên mỗi cái cần khai báo tường minh riêng, nếu không sẽ 404 ở gateway. Gateway chỉ
// chặn theo role; gym-service kiểm tra lại ADMIN / GYM_OWNER và lấy người thực hiện từ token đã xác thực.
// (/admin/listings/pts thuộc user-service và được khai báo ở trên; /owner/gyms/:id/listing/* đã nằm trong /owner/gyms.)
router.use(
  '/admin/listings/gyms',
  authMiddleware,
  requireRoles('ADMIN'),
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service (admin listings)') }),
);
router.use(
  '/admin/amenities',
  authMiddleware,
  requireRoles('ADMIN'),
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service (admin amenities)') }),
);
router.use(
  '/owner/amenities',
  authMiddleware,
  requireRoles('GYM_OWNER'),
  createProxyMiddleware({ target: GYM_SERVICE_URL, changeOrigin: true, onError: serviceUnavailable('Gym service (amenities)') }),
);

export default router;
