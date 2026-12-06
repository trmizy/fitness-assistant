/**
 * `GET /admin/users` trước đây bỏ qua `search`, `status`, `page` và `limit` và luôn trả mọi tài khoản
 * (1250 dòng, ~270 KB). Đây là phần xử lý query, giữ thuần để test được không cần HTTP.
 *
 * Kết quả LUÔN là một trang (37k tài khoản không thể là một response). Không có `page` / `limit` thì mặc định là
 * trang 1 gồm ADMIN_USERS_BARE_PAGE_SIZE dòng, và tổng số đi kèm trong X-Total-Count / body. Mọi nơi gọi
 * (danh sách web, danh sách mobile, tra tên cho danh sách rút tiền) đều phân trang hoặc tra theo `ids`. Tham số nào được gửi
 * đều được kiểm tra: giá trị sai trả 400, không bỏ qua lặng lẽ.
 */

export const ADMIN_USERS_MAX_PAGE_SIZE = 200;
export const ADMIN_USERS_DEFAULT_PAGE_SIZE = 20;
/** Kích thước trang khi người gọi không gửi `page` lẫn `limit`. */
export const ADMIN_USERS_BARE_PAGE_SIZE = 50;

export const ADMIN_PARTNER_ROLES = ["OWNER", "MANAGER", "RECEPTIONIST", "ACCOUNTANT"] as const;
export type AdminPartnerRole = (typeof ADMIN_PARTNER_ROLES)[number];

export type AdminUsersQuery = {
  search: string | null;
  /** Dạng chữ thường, không dấu của `search`, được so với tên + email. */
  searchKey: string | null;
  status: "ACTIVE" | "INACTIVE" | null;
  /** Role thật bên trong một đối tác gym (gym-service). Kéo theo role GYM_OWNER. */
  partnerRole: AdminPartnerRole | null;
  /** Đúng một tài khoản (deep link `?id=` của trang admin). */
  id: string | null;
  /** Tra các tài khoản này (<= 200 id), vd lấy tên cho danh sách rút tiền. */
  ids: string[] | null;
  paging: { page: number; limit: number };
};

export type AdminUsersQueryError = { code: string; message: string };

/** Chuyển chữ thường + bỏ dấu tiếng Việt để "nguyen" tìm ra "Nguyễn". */
export function foldAdminSearch(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[đĐ]/g, "d")
    .toLowerCase();
}

function single(raw: unknown): string | undefined | "multi" {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") return "multi";
  return raw;
}

// Trả AdminUsersQuery đã chuẩn hoá hoặc lỗi (nơi gọi trả 400). Giới hạn: từ khoá 100 ký tự, id 64 ký tự, ids tối đa 200,
// limit tối đa ADMIN_USERS_MAX_PAGE_SIZE (200), mặc định 20 khi có page/limit. partnerRole chỉ đi với role GYM_OWNER.
export function parseAdminUsersQuery(query: Record<string, unknown>): AdminUsersQuery | AdminUsersQueryError {
  const rawSearch = single(query.search);
  if (rawSearch === "multi") {
    return { code: "INVALID_SEARCH", message: "Từ khoá tìm kiếm không hợp lệ" };
  }
  const search = rawSearch !== undefined && rawSearch.trim() !== "" ? rawSearch.trim() : null;
  if (search !== null && search.length > 100) {
    return { code: "INVALID_SEARCH", message: "Từ khoá tìm kiếm tối đa 100 ký tự" };
  }

  const rawStatus = single(query.status);
  let status: AdminUsersQuery["status"] = null;
  if (rawStatus === "multi") {
    return { code: "INVALID_STATUS_FILTER", message: "Bộ lọc trạng thái không hợp lệ (chấp nhận: ACTIVE, INACTIVE)" };
  }
  if (rawStatus !== undefined && rawStatus.trim() !== "") {
    const up = rawStatus.trim().toUpperCase();
    if (up !== "ACTIVE" && up !== "INACTIVE") {
      return { code: "INVALID_STATUS_FILTER", message: "Bộ lọc trạng thái không hợp lệ (chấp nhận: ACTIVE, INACTIVE)" };
    }
    status = up;
  }

  const rawPartner = single(query.partnerRole);
  let partnerRole: AdminPartnerRole | null = null;
  if (rawPartner === "multi") {
    return { code: "INVALID_PARTNER_ROLE_FILTER", message: "Bộ lọc vai trò đối tác không hợp lệ" };
  }
  if (rawPartner !== undefined && rawPartner.trim() !== "") {
    const up = rawPartner.trim().toUpperCase();
    if (!(ADMIN_PARTNER_ROLES as readonly string[]).includes(up)) {
      return {
        code: "INVALID_PARTNER_ROLE_FILTER",
        message: `Bộ lọc vai trò đối tác không hợp lệ (chấp nhận: ${ADMIN_PARTNER_ROLES.join(", ")})`,
      };
    }
    const rawRole = single(query.role);
    if (typeof rawRole === "string" && rawRole.trim() !== "" && rawRole.trim().toUpperCase() !== "GYM_OWNER") {
      return { code: "INVALID_PARTNER_ROLE_FILTER", message: "Vai trò đối tác chỉ dùng được với vai trò GYM_OWNER" };
    }
    partnerRole = up as AdminPartnerRole;
  }

  const rawId = single(query.id);
  if (rawId === "multi" || (rawId !== undefined && rawId.trim().length > 64)) {
    return { code: "INVALID_ID_FILTER", message: "Mã người dùng không hợp lệ" };
  }
  const id = rawId !== undefined && rawId.trim() !== "" ? rawId.trim() : null;

  const rawIds = single(query.ids);
  let ids: string[] | null = null;
  if (rawIds === "multi") return { code: "INVALID_IDS_FILTER", message: "Danh sách mã người dùng không hợp lệ" };
  if (rawIds !== undefined && rawIds.trim() !== "") {
    const list = [...new Set(rawIds.split(",").map((x) => x.trim()).filter(Boolean))];
    if (list.length === 0 || list.length > 200 || list.some((x) => x.length > 64)) {
      return { code: "INVALID_IDS_FILTER", message: "Cần từ 1 đến 200 mã người dùng, cách nhau bằng dấu phẩy" };
    }
    ids = list;
  }

  const rawPage = single(query.page);
  const rawLimit = single(query.limit);
  let paging: AdminUsersQuery["paging"] = { page: 1, limit: ADMIN_USERS_BARE_PAGE_SIZE };
  if (rawPage !== undefined || rawLimit !== undefined) {
    const toInt = (raw: string | undefined | "multi", fallback: number): number | null => {
      if (raw === undefined) return fallback;
      if (raw === "multi" || !/^\d{1,9}$/.test(raw)) return null;
      return Number(raw);
    };
    const page = toInt(rawPage, 1);
    const limit = toInt(rawLimit, ADMIN_USERS_DEFAULT_PAGE_SIZE);
    if (page === null || limit === null || page < 1 || limit < 1 || limit > ADMIN_USERS_MAX_PAGE_SIZE) {
      return {
        code: "INVALID_PAGINATION",
        message: `Phân trang không hợp lệ: page là số nguyên từ 1, limit là số nguyên từ 1 đến ${ADMIN_USERS_MAX_PAGE_SIZE}.`,
      };
    }
    paging = { page, limit };
  }

  return { search, searchKey: search === null ? null : foldAdminSearch(search), status, partnerRole, id, ids, paging };
}

export function isAdminUsersQueryError(v: AdminUsersQuery | AdminUsersQueryError): v is AdminUsersQueryError {
  return "code" in v;
}

type Row = { name: string; email: string; statusCode: "ACTIVE" | "INACTIVE" };

/** Áp dụng tìm kiếm + trạng thái, rồi cắt theo trang. `total` là số dòng khớp bộ lọc. */
export function selectAdminUsersPage<T extends Row>(
  rows: T[],
  q: AdminUsersQuery,
): { total: number; rows: T[]; page: number | null; limit: number | null; totalPages: number | null } {
  const matching = rows.filter(
    (r) =>
      (q.status === null || r.statusCode === q.status) &&
      (q.searchKey === null ||
        foldAdminSearch(r.name).includes(q.searchKey) ||
        foldAdminSearch(r.email).includes(q.searchKey)),
  );
  if (!q.paging) return { total: matching.length, rows: matching, page: null, limit: null, totalPages: null };
  const { page, limit } = q.paging;
  return {
    total: matching.length,
    rows: matching.slice((page - 1) * limit, page * limit),
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(matching.length / limit)),
  };
}
