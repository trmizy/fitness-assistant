/**
 * Số liệu tổng hợp cho admin (KPI dashboard, danh sách user), ghép ngay tại trình duyệt từ các
 * route mà mọi kiểu triển khai đều có.
 *
 * `GET /admin/dashboard` và `GET /admin/users` chỉ từng tồn tại ở gateway Express. Bản triển khai
 * AWS không có gateway — API Gateway chuyển `/admin/{proxy+}` thẳng vào user Lambda, nơi không có
 * hai route này — nên cả hai trả 404. File này tái tạo phép tổng hợp của gateway
 * (backend/gateway/src/routes/proxy.routes.ts, utils/adminUserView.ts) trên các route từng service,
 * vốn chạy giống nhau sau gateway lẫn trên AWS. Quyền admin vẫn do backend kiểm tra ở từng route.
 */
import { api } from "./api";

type AuthUser = {
  id: string;
  email: string;
  role: string;
  firstName?: string | null;
  lastName?: string | null;
  isActive?: boolean | null;
  createdAt: string;
  updatedAt: string;
};

const authHeaderless = { timeout: 15000 };

function roleLabel(role: string | null | undefined): "Admin" | "PT" | "Gym Owner" | "Client" {
  switch (role) {
    case "ADMIN":
      return "Admin";
    case "PT":
      return "PT";
    case "GYM_OWNER":
      return "Gym Owner";
    default:
      return "Client";
  }
}

/** Thiếu `isActive` nghĩa là "không biết là đã bị khoá". */
function userStatus(isActive: boolean | null | undefined): "Active" | "Inactive" {
  return isActive === false ? "Inactive" : "Active";
}

function displayName(u: AuthUser): string {
  return [u.firstName, u.lastName].filter(Boolean).join(" ") || u.email.split("@")[0];
}

const clock = () =>
  new Date().toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit" });

export async function getAdminUsers(): Promise<{ total: number; users: any[] }> {
  const [usersRes, contractsRes] = await Promise.allSettled([
    api.get("/auth/users", authHeaderless),
    api.get("/profile/admin/contracts/summary", authHeaderless),
  ]);
  // Danh sách user là mục đích chính của trang — báo lỗi của nó thay vì hiện bảng rỗng.
  if (usersRes.status === "rejected") throw usersRes.reason;

  const authUsers = (usersRes.value.data?.users ?? []) as AuthUser[];
  const summary: Record<string, number> =
    contractsRes.status === "fulfilled" ? contractsRes.value.data?.summary ?? {} : {};

  const users = authUsers.map((u) => ({
    id: u.id,
    name: displayName(u),
    email: u.email,
    role: roleLabel(u.role),
    status: userStatus(u.isActive),
    joined: new Date(u.createdAt).toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
    }),
    lastActive: new Date(u.updatedAt).toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
    }),
    sessions: 0,
    contracts: summary[u.id] ?? 0,
  }));

  return { total: users.length, users };
}

export async function getAdminDashboard(): Promise<any> {
  const started = Date.now();
  // Hai đợt, mỗi đợt hai lời gọi, không gọi cả bốn cùng lúc: mỗi lời gọi khiến Lambda của nó phải
  // gọi auth Lambda để xác minh token, mà tài khoản AWS giới hạn đồng thời Lambda ở mức 10.
  const [usersResult, ptsResult] = await Promise.allSettled([
    api.get("/auth/users", authHeaderless),
    api.get("/profile/pts", authHeaderless),
  ]);
  const [statsResult, reconResult] = await Promise.allSettled([
    api.get("/profile/admin/stats", authHeaderless),
    // 409 (sổ cái lệch) vẫn là dữ liệu cần hiển thị.
    api.get("/admin/payments/reconciliation", { ...authHeaderless, validateStatus: () => true }),
  ]);

  // Không có gì để hiển thị nếu chính danh sách user không gọi được (vd. phiên hết hạn / offline).
  if (usersResult.status === "rejected" && statsResult.status === "rejected") {
    throw usersResult.reason;
  }

  const usersRes = usersResult.status === "fulfilled" ? usersResult.value : null;
  const ptsRes = ptsResult.status === "fulfilled" ? ptsResult.value : null;
  const statsRes = statsResult.status === "fulfilled" ? statsResult.value : null;
  const reconRes = reconResult.status === "fulfilled" ? reconResult.value : null;

  const users = ((usersRes?.data?.users ?? []) as AuthUser[]).filter((u) => u.role !== "ADMIN");
  const ptProfiles = (ptsRes?.data?.pts ?? []) as { userId: string; isPT?: boolean }[];
  const ptSet = new Set(ptProfiles.filter((p) => p.isPT).map((p) => p.userId));
  const isTrainer = (u: AuthUser) => u.role === "PT" || ptSet.has(u.id);

  const now = new Date();
  const todayIso = now.toISOString().slice(0, 10);
  const pendingPT = users.filter((u) => u.role !== "PT" && ptSet.has(u.id)).length;

  const monthLabels: string[] = [];
  for (let i = 5; i >= 0; i -= 1) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    monthLabels.push(d.toLocaleString("en-US", { month: "short" }));
  }
  const perMonth = new Map<string, number>(monthLabels.map((l) => [l, 0]));
  for (const u of [...users].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))) {
    const label = new Date(u.createdAt).toLocaleString("en-US", { month: "short" });
    if (perMonth.has(label)) perMonth.set(label, (perMonth.get(label) ?? 0) + 1);
  }
  let cumulative = 0;
  const userGrowth = monthLabels.map((label) => {
    cumulative += perMonth.get(label) ?? 0;
    return { month: label, users: cumulative };
  });

  const warn = (service: string, what: string) => ({
    level: "warning",
    service,
    message: `Không lấy được ${what} cho bảng điều khiển. Đang hiển thị dữ liệu một phần.`,
    time: clock(),
  });
  const alerts = [
    usersResult.status === "rejected" ? warn("Auth Service", "số liệu người dùng") : null,
    ptsResult.status === "rejected" ? warn("User Service", "hồ sơ huấn luyện viên") : null,
    statsResult.status === "rejected" ? warn("User Service", "số liệu quản trị") : null,
    pendingPT > 0
      ? {
          level: "info",
          service: "PT Management",
          message: `${pendingPT} yêu cầu xác minh huấn luyện viên đang chờ quản trị viên duyệt`,
          time: clock(),
        }
      : null,
  ].filter(Boolean);

  const recon = reconRes?.data?.data;

  return {
    generatedAt: now.toISOString(),
    responseTimeMs: Date.now() - started,
    kpis: {
      totalUsers: users.length,
      verifiedPTs: users.filter(isTrainer).length,
      activeContracts: statsRes?.data?.activeContracts ?? 0,
      sessionsToday: users.filter((u) => u.updatedAt?.slice(0, 10) === todayIso).length,
      pendingPT,
    },
    userGrowth,
    roleData: [
      { name: "Clients", value: users.filter((u) => u.role === "CUSTOMER").length },
      { name: "Trainers", value: users.filter(isTrainer).length },
      { name: "Gym owners", value: users.filter((u) => u.role === "GYM_OWNER").length },
    ],
    systemAlerts: alerts,
    recentUsers: users.slice(0, 4).map((u) => ({
      name: displayName(u),
      email: u.email,
      role: roleLabel(u.role),
      joined: new Date(u.createdAt).toLocaleDateString("en-US", { month: "short", day: "2-digit" }),
      status: userStatus(u.isActive),
    })),
    ocrStats: statsRes?.data?.ocrStats ?? { total: 0, extracted: 0, manual: 0, pending: 0 },
    // Kiểm tra sức khoẻ từng service chỉ có ở gateway (AWS không có tương đương); UI ẩn mục này.
    monitor: null,
    // null (không phải số 0) khi payment-service không trả lời.
    money: recon
      ? {
          escrow: recon.escrow,
          platformRevenue: recon.breakdown?.platformRevenueAvailable,
          balanced: recon.balanced,
        }
      : null,
  };
}
