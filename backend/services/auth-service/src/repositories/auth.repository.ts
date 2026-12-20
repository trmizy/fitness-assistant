import { createHash } from "node:crypto";
import { PrismaClient, Prisma, Role } from "../generated/prisma";
import { logger, TEST_ACCOUNT_DOMAIN_PATTERNS } from "@gym-coach/shared";
import type { DashboardSummary } from "../services/admin-dashboard-summary-query";

// Truy cập database (Prisma) cho auth-service: user, refresh token, link đặt lại mật khẩu, OTP đăng ký, audit log.
export const prisma = new PrismaClient();

// Cho phép chạy một thao tác ghi bên trong `prisma.$transaction(async (tx) => ...)` có sẵn bằng cách truyền
// `tx` vào, thay vì mọi hàm đều gắn cứng vào singleton của module. Mặc định vẫn là singleton nên các nơi
// gọi không dùng transaction không bị ảnh hưởng. Dùng bởi changePassword (auth.service.ts) để đổi mật khẩu
// và thu hồi refresh token cùng commit hoặc cùng rollback.
type DbClient = PrismaClient | Prisma.TransactionClient;

export type AdminListedUser = {
  id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  role: Role;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
};

/**
 * Refresh token chỉ được lưu dưới dạng SHA-256 (hex 64 ký tự) trong cột `refresh_tokens.token`; token gốc chỉ nằm ở máy
 * client. Lộ database thì kẻ xấu không dùng được các giá trị này để đổi lấy access token. Băm ngay trong repository để
 * mọi nơi gọi (auth.service, đối tác tự đăng ký...) vẫn truyền token gốc và không đường nào quên băm. Token là JWT có
 * `jti` ngẫu nhiên (entropy cao) nên SHA-256 không muối là đủ và tra cứu theo giá trị băm vẫn dùng được unique index.
 * Migration 20261220010000_hash_refresh_tokens đổi các dòng cũ sang cùng công thức này.
 */
export function hashRefreshToken(rawToken: string): string {
  return createHash("sha256").update(rawToken, "utf8").digest("hex");
}

/** Các dấu kết hợp U+0300..U+036F (phần NFD tách ra từ "ễ") dưới dạng regex Postgres. */
const COMBINING_MARKS = "[\\u0300-\\u036f]";

/** Bản SQL của `foldAdminSearch` ở gateway: NFD, bỏ dấu, đ -> d, chữ thường. */
function foldSql(expr: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`lower(translate(regexp_replace(normalize(${expr}, NFD), ${COMBINING_MARKS}, '', 'g'), 'đĐ', 'dd'))`;
}

/**
 * Bản SQL của `isTestAccountEmail`: domain của email được dựng đúng như hàm đó (sau dấu "@" CUỐI, trim, chữ thường,
 * bỏ một dấu chấm cuối) rồi so với các pattern dùng chung. Email không có "@" thì không có domain: NULL -> COALESCE(false), giống
 * `false` của hàm. listTestAccountIds và dashboard summary cùng dùng để áp một quy tắc duy nhất.
 */
function testDomainPredicate(): Prisma.Sql {
  const [reservedTld, reservedDomain] = TEST_ACCOUNT_DOMAIN_PATTERNS;
  const domain = Prisma.sql`regexp_replace(regexp_replace(lower(substring("email" from '@([^@]*)$')), '^\\s+|\\s+$', '', 'g'), '\\.$', '')`;
  return Prisma.sql`COALESCE(${domain} ~ ${reservedTld} OR ${domain} ~ ${reservedDomain}, false)`;
}

export const authRepository = {
  // `role` giới hạn về một role (vd trang admin "Quản lý gym & owner" chỉ liệt kê GYM_OWNER); bỏ trống thì
  // vẫn là "mọi người trừ ADMIN" như cũ. `isActive` trước đây không có trong select nên danh sách user chung
  // của admin gán cứng mọi dòng là "Active" (xem /admin/users ở gateway): trạng thái khoá/mở thật có trong
  // cột nhưng không endpoint danh sách nào trả ra.
  listUsers: (role?: Role) =>
    prisma.user.findMany({
      where: role ? { role } : { role: { not: "ADMIN" } },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        role: true,
        isActive: true,
        createdAt: true,
        updatedAt: true,
      },
    }),

  /**
   * Một trang danh sách user cho admin, lọc và sắp xếp ngay trong database.
   * Cùng các dòng, thứ tự (`createdAt` giảm dần, `id` để phá hoà nên phân trang ổn định) và quy tắc role như
   * `listUsers` (không có `role` = mọi người trừ ADMIN). `search` khớp với tên hiển thị (họ + tên) và email,
   * chữ thường và không dấu ở CẢ HAI phía, giống `foldAdminSearch` cũ chạy trong bộ nhớ ở gateway ("nguyen" tìm ra
   * "Nguyễn"). `total` là số dòng khớp bộ lọc, không phải kích thước trang. Bỏ `limit` = trả mọi dòng khớp (không phân trang).
   */
  async listUsersPage(q: {
    role?: Role;
    isActive?: boolean;
    /** Nơi gọi đã chuẩn hoá sẵn (chữ thường, không dấu). */
    searchKey?: string | null;
    id?: string;
    ids?: string[];
    page?: number;
    limit?: number;
  }): Promise<{ users: AdminListedUser[]; total: number }> {
    const conds: Prisma.Sql[] = [q.role ? Prisma.sql`"role" = ${q.role}::"Role"` : Prisma.sql`"role" <> 'ADMIN'::"Role"`];
    if (q.isActive !== undefined) conds.push(Prisma.sql`"isActive" = ${q.isActive}`);
    if (q.id) conds.push(Prisma.sql`"id" = ${q.id}`);
    if (q.ids && q.ids.length > 0) conds.push(Prisma.sql`"id" IN (${Prisma.join(q.ids)})`);
    if (q.searchKey) {
      conds.push(
        Prisma.sql`(position(${q.searchKey} in ${foldSql(Prisma.sql`btrim(concat_ws(' ', "firstName", "lastName"))`)}) > 0
          OR position(${q.searchKey} in ${foldSql(Prisma.sql`"email"`)}) > 0)`,
      );
    }
    const where = Prisma.join(conds, " AND ");
    const paged = q.limit !== undefined;
    const limitSql = paged ? Prisma.sql`LIMIT ${q.limit} OFFSET ${((q.page ?? 1) - 1) * (q.limit as number)}` : Prisma.empty;
    const rows = await prisma.$queryRaw<Array<AdminListedUser & { total: bigint }>>(Prisma.sql`
      SELECT "id", "email", "firstName", "lastName", "role", "isActive", "createdAt", "updatedAt",
             count(*) OVER() AS total
      FROM "users"
      WHERE ${where}
      ORDER BY "createdAt" DESC, "id" ASC
      ${limitSql}`);
    if (rows.length > 0) {
      return { users: rows.map(({ total: _t, ...u }) => u), total: Number(rows[0].total) };
    }
    // Trang rỗng: hoặc không có gì khớp, hoặc đã quá trang cuối; chỉ khi đó mới cần đếm riêng.
    if (!paged) return { users: [], total: 0 };
    const [{ n }] = await prisma.$queryRaw<Array<{ n: bigint }>>(Prisma.sql`SELECT count(*) AS n FROM "users" WHERE ${where}`);
    return { users: [], total: Number(n) };
  },

  /**
   * Id các tài khoản dùng domain email test dành riêng, do DATABASE quyết định (chỉ đọc id). Domain được dựng đúng như
   * `isTestAccountEmail` (sau dấu "@" CUỐI, trim, chữ thường, bỏ một dấu chấm cuối) rồi so với các pattern dùng chung.
   * Email không có "@" thì không có domain: NULL -> COALESCE(false), giống `false` của hàm.
   */
  async listTestAccountIds(): Promise<string[]> {
    const rows = await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT "id" FROM "users" WHERE ${testDomainPredicate()}`);
    return rows.map((r) => r.id);
  },

  /**
   * Số liệu dashboard admin cho MỌI tài khoản trừ admin và `excludeIds`, tính trong database bằng ba query nhỏ
   * (tổng + role + trainer, tài khoản theo tháng, tài khoản mới nhất). Thay cho việc đọc mọi tài khoản vào bộ nhớ: với 37k tài khoản
   * kết quả (~8 MB) vượt giới hạn response đồng bộ ~6 MB của Lambda. Hai danh sách id được gửi thành MỘT tham số JSON mỗi danh sách (không phải
   * mỗi id một bind parameter, vì Postgres giới hạn 32767), rồi bung ra bằng jsonb_array_elements_text.
   */
  async dashboardSummary(q: { excludeIds: string[]; excludeTestDomains?: boolean; ptUserIds: string[]; since: Date; recentLimit: number }): Promise<DashboardSummary> {
    const exclude = JSON.stringify(q.excludeIds);
    const pt = JSON.stringify(q.ptUserIds);
    // `excludeTestDomains`: tài khoản domain test được loại ngay Ở ĐÂY (service này giữ quy tắc đó) thay vì để nơi gọi gửi
    // ~37k id của chúng trong body (1.5 MB > giới hạn body 1 MB nên bị 413). `excludeIds` chỉ còn chứa phần auth không tự biết.
    const testFilter = q.excludeTestDomains ? Prisma.sql` AND NOT ${testDomainPredicate()}` : Prisma.empty;
    const base = Prisma.sql`"role" <> 'ADMIN'::"Role" AND "id" NOT IN (SELECT jsonb_array_elements_text(${exclude}::jsonb))${testFilter}`;

    const [totals] = await prisma.$queryRaw<
      Array<{ total: bigint; customers: bigint; pts: bigint; owners: bigint; trainers: bigint; pending: bigint }>
    >(Prisma.sql`
      SELECT count(*) AS total,
             count(*) FILTER (WHERE "role" = 'CUSTOMER'::"Role") AS customers,
             count(*) FILTER (WHERE "role" = 'PT'::"Role") AS pts,
             count(*) FILTER (WHERE "role" = 'GYM_OWNER'::"Role") AS owners,
             count(*) FILTER (WHERE "role" = 'PT'::"Role" OR "id" IN (SELECT jsonb_array_elements_text(${pt}::jsonb))) AS trainers,
             count(*) FILTER (WHERE "role" <> 'PT'::"Role" AND "id" IN (SELECT jsonb_array_elements_text(${pt}::jsonb))) AS pending
      FROM "users"
      WHERE ${base}`);

    const months = await prisma.$queryRaw<Array<{ ym: string; n: bigint }>>(Prisma.sql`
      -- "createdAt" is timestamp WITHOUT time zone holding UTC: first say "this is UTC", then convert to Vietnam time (the month a signup counts in).
      SELECT to_char(("createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM') AS ym, count(*) AS n
      FROM "users"
      WHERE ${base} AND "createdAt" >= ${q.since}
      GROUP BY 1`);

    const recent = await prisma.$queryRaw<AdminListedUser[]>(Prisma.sql`
      SELECT "id", "email", "firstName", "lastName", "role", "isActive", "createdAt", "updatedAt"
      FROM "users"
      WHERE ${base}
      ORDER BY "createdAt" DESC, "id" ASC
      LIMIT ${q.recentLimit}`);

    return {
      totalUsers: Number(totals?.total ?? 0),
      roleCounts: { CUSTOMER: Number(totals?.customers ?? 0), PT: Number(totals?.pts ?? 0), GYM_OWNER: Number(totals?.owners ?? 0) },
      trainers: Number(totals?.trainers ?? 0),
      pendingPT: Number(totals?.pending ?? 0),
      monthCounts: Object.fromEntries(months.map((m) => [m.ym, Number(m.n)])),
      recent: recent.map((u) => ({
        id: u.id, email: u.email, firstName: u.firstName, lastName: u.lastName, role: u.role, isActive: u.isActive, createdAt: u.createdAt.toISOString(),
      })),
    };
  },

  /**
   * Tìm tài khoản theo email, không phân biệt hoa/thường.
   *
   * 1. Thử đúng cách viết trước (có index; cũng là cách phân biệt hai tài khoản cũ trùng nhau chỉ khác hoa/thường),
   * 2. không thấy thì so không phân biệt hoa/thường, chỉ chấp nhận khi kết quả không mơ hồ.
   *
   * Nếu nhiều tài khoản chỉ khác nhau ở hoa/thường (bản trùng cũ tạo trước khi chuẩn hoá email) và không cái nào
   * khớp đúng cách viết, hàm từ chối với 409 EMAIL_CASE_AMBIGUOUS và ghi warning: không đoán là tài khoản nào,
   * không gộp hay xoá tài khoản nào.
   */
  async findUserByEmail(email: string) {
    const exact = await prisma.user.findUnique({ where: { email } });
    if (exact) return exact;
    const matches = await prisma.user.findMany({
      where: { email: { equals: email, mode: "insensitive" } },
      take: 3,
    });
    if (matches.length > 1) {
      logger.warn(
        { matchedAccounts: matches.length },
        "Several accounts share this email ignoring letter case; refusing to pick one",
      );
      throw {
        status: 409,
        code: "EMAIL_CASE_AMBIGUOUS",
        message:
          "Có nhiều tài khoản trùng email này (chỉ khác chữ hoa/chữ thường). Hãy nhập email đúng như lúc đăng ký hoặc liên hệ hỗ trợ.",
      };
    }
    return matches[0] ?? null;
  },

  findUserById: (id: string) =>
    prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        role: true,
        // isActive do migration users_isactive thêm. Trả cho các nơi gọi nội bộ (chat-eligibility)
        // để họ từ chối chat khi user bị vô hiệu hoá.
        isActive: true,
      },
    }),

  findUserWithPasswordById: (id: string) =>
    prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        email: true,
        password: true,
        firstName: true,
        lastName: true,
        role: true,
        isActive: true,
      },
    }),

  /** Tranh chấp: các admin ĐANG HOẠT ĐỘNG cho ô chọn người xử lý / bàn giao. Chỉ tên, không email hay thông tin cá nhân khác. */
  listActiveAdminsMinimal: (take = 200) =>
    prisma.user.findMany({
      where: { role: "ADMIN", isActive: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take,
      select: { id: true, firstName: true, lastName: true },
    }),

  findUsersByIds: (ids: string[]) =>
    prisma.user.findMany({
      where: { id: { in: ids } },
      select: { id: true, firstName: true, lastName: true, email: true },
    }),

  updateUserById: (
    id: string,
    data: { firstName?: string | null; lastName?: string | null },
  ) =>
    prisma.user.update({
      where: { id },
      data: {
        ...(data.firstName !== undefined ? { firstName: data.firstName } : {}),
        ...(data.lastName !== undefined ? { lastName: data.lastName } : {}),
      },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        role: true,
      },
    }),

  // Đổi mật khẩu thành công thì xoá cờ mustChangePassword: đổi bắt buộc ở lần đăng nhập đầu và đổi tự nguyện
  // đều đi qua cùng lời gọi này nên cùng được xoá cờ.
  updateUserPasswordById: (id: string, password: string, client: DbClient = prisma) =>
    client.user.update({
      where: { id },
      data: { password, mustChangePassword: false },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        role: true,
      },
    }),

  updateUserRoleById: (id: string, role: Role) =>
    prisma.user.update({
      where: { id },
      data: { role },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        role: true,
      },
    }),

  updateUser: (id: string, data: { isActive?: boolean }) =>
    prisma.user.update({
      where: { id },
      data: {
        ...(data.isActive !== undefined
          ? ({ isActive: data.isActive } as any)
          : {}),
      },
      select: { id: true, email: true, role: true, isActive: true },
    }) as any,

  createUser: (data: {
    email: string;
    password: string;
    firstName?: string;
    lastName?: string;
    role: Role;
    mustChangePassword?: boolean;
  }) => prisma.user.create({ data }),

  createRefreshToken: (data: {
    token: string;
    userId: string;
    expiresAt: Date;
    platform?: string;
    sessionId?: string | null;
  }) => prisma.refreshToken.create({ data: { ...data, token: hashRefreshToken(data.token) } }),

  // Nhận token gốc; dòng trả về có `token` là giá trị băm (không phải token gốc), nơi gọi đừng dùng nó như token.
  findRefreshToken: (token: string) =>
    prisma.refreshToken.findUnique({
      where: { token: hashRefreshToken(token) },
      include: { user: true },
    }),

  /** Chỉ xoá dòng khi nó còn sống; count 0 nghĩa là trong lúc đó nó đã bị thu hồi (hoặc đã mất). */
  deleteRefreshToken: (id: string) =>
    prisma.refreshToken.deleteMany({ where: { id, revokedAt: null } }),

  /**
   * Quy tắc đăng nhập đồng thời: đánh dấu mọi phiên còn sống của `userId` trên `platform` là đã bị thay thế (giữ lại,
   * kèm `revokedAt`, để thiết bị bị đăng xuất biết lý do) và dọn các dòng đã đánh dấu mà quá hạn từ lâu của user này.
   * Trả về số phiên còn sống đã bị thay thế.
   */
  revokeSessionsOnPlatform: async (userId: string, platform: string) => {
    const now = new Date();
    await prisma.refreshToken.deleteMany({ where: { userId, revokedAt: { not: null }, expiresAt: { lt: now } } });
    const result = await prisma.refreshToken.updateMany({
      where: { userId, platform, revokedAt: null },
      data: { revokedAt: now },
    });
    return result.count;
  },

  /** Số phiên còn sống (chưa bị thay thế, chưa hết hạn) của `userId` trên `platform`, không tính dòng `exceptId`. */
  countLiveSessionsOnPlatform: (userId: string, platform: string, exceptId: string) =>
    prisma.refreshToken.count({
      where: { userId, platform, revokedAt: null, expiresAt: { gt: new Date() }, id: { not: exceptId } },
    }),

  /** Đánh dấu một phiên là đã bị thay thế (giữ lại để thiết bị biết lý do). */
  revokeRefreshTokenById: (id: string) =>
    prisma.refreshToken.updateMany({ where: { id, revokedAt: null }, data: { revokedAt: new Date() } }),

  /** True khi một lần đăng nhập mới hơn đã thay thế phiên có id này (claim `sid` của access token). */
  isSessionRevoked: async (sessionId: string) =>
    (await prisma.refreshToken.findFirst({ where: { sessionId, revokedAt: { not: null } }, select: { id: true } })) !== null,

  deleteRefreshTokenByValue: (token: string) =>
    prisma.refreshToken.deleteMany({ where: { token: hashRefreshToken(token) } }),

  deleteRefreshTokensByUserId: (userId: string, client: DbClient = prisma) =>
    client.refreshToken.deleteMany({ where: { userId } }),

  // ── Đặt lại mật khẩu bằng link (Phase 2) ────────────────────────────────
  createPasswordResetToken: (data: {
    userId: string;
    tokenHash: string;
    expiresAt: Date;
    requestedBy?: string | null;
  }) => prisma.passwordResetToken.create({ data }),

  findPasswordResetByHash: (tokenHash: string) =>
    prisma.passwordResetToken.findUnique({ where: { tokenHash }, include: { user: true } }),

  markPasswordResetUsed: (id: string, client: DbClient = prisma) =>
    client.passwordResetToken.update({ where: { id }, data: { usedAt: new Date() } }),

  /**
   * Dùng link một lần và đổi mật khẩu trong cùng một transaction: "giành" link bằng updateMany có điều kiện
   * (chưa dùng, chưa hết hạn, count phải bằng 1) nên hai request đồng thời chỉ một cái thắng; ghi lỗi thì
   * việc giành link cũng rollback. Đổi xong xoá mọi refresh token của user. Trả null nếu không giành được.
   */
  consumePasswordReset: (id: string, userId: string, password: string) =>
    prisma.$transaction(async (tx) => {
      const now = new Date();
      const claimed = await tx.passwordResetToken.updateMany({
        where: { id, userId, usedAt: null, expiresAt: { gt: now } },
        data: { usedAt: now },
      });
      if (claimed.count !== 1) return null;
      const user = await tx.user.update({
        where: { id: userId },
        data: { password, mustChangePassword: false },
        select: { id: true, email: true, firstName: true, lastName: true, role: true },
      });
      await tx.refreshToken.deleteMany({ where: { userId } });
      return user;
    }),

  /** Vô hiệu hoá mọi link đặt lại còn hiệu lực của một người — dùng khi phát hành link mới. */
  invalidatePasswordResets: (userId: string) =>
    prisma.passwordResetToken.updateMany({
      where: { userId, usedAt: null },
      data: { usedAt: new Date() },
    }),

  /** Link đặt lại gần nhất của một người — cho thời gian chờ của yêu cầu tự phục vụ (GAP-4). */
  findLatestPasswordResetForUser: (userId: string) =>
    prisma.passwordResetToken.findFirst({
      where: { userId },
      orderBy: { createdAt: "desc" },
    }),

  createAuditLog: (data: {
    userId: string;
    action: string;
    ipAddress?: string | null;
    userAgent?: string | null;
    metadata?: any;
  }) => prisma.auditLog.create({ data }),

  findEmailVerificationByEmail: (email: string) =>
    prisma.emailVerification.findUnique({ where: { email } }),

  upsertEmailVerification: (data: {
    email: string;
    passwordHash: string;
    firstName?: string | null;
    lastName?: string | null;
    otpHash: string;
    expiresAt: Date;
    sentAt: Date;
  }) =>
    prisma.emailVerification.upsert({
      where: { email: data.email },
      create: {
        email: data.email,
        passwordHash: data.passwordHash,
        firstName: data.firstName ?? null,
        lastName: data.lastName ?? null,
        otpHash: data.otpHash,
        expiresAt: data.expiresAt,
        sentAt: data.sentAt,
      },
      update: {
        passwordHash: data.passwordHash,
        firstName: data.firstName ?? null,
        lastName: data.lastName ?? null,
        otpHash: data.otpHash,
        expiresAt: data.expiresAt,
        sentAt: data.sentAt,
        attempts: 0,
      },
    }),

  incrementEmailVerificationAttempts: (email: string) =>
    prisma.emailVerification.update({
      where: { email },
      data: { attempts: { increment: 1 } },
    }),

  deleteEmailVerification: (email: string) =>
    prisma.emailVerification.delete({ where: { email } }),
};
