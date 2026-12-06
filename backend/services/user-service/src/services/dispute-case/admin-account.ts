import { authServiceClient } from "../../clients/auth-service.client";
import { caseError } from "./errors";

/**
 * Người được giao một hồ sơ phải là tài khoản ADMIN THẬT, đang hoạt động (auth-service xác nhận; sự cố thì fail-closed). Cùng kiểm tra, cùng mã lỗi với bước bàn giao late-open
 * (assertRealAdmin trong late-open-reconciliation.service.ts). Chỉ theo vai trò: hệ thống không có quyền admin mịn hơn.
 *
 * Việc tra cứu là một điểm có thể thay thế để bộ test không có auth-service vẫn trả lời được; mặc định là lời gọi nội bộ thật tới auth-service.
 */
export type AdminAccountLookup = (userId: string) => Promise<{ role?: string; isActive?: boolean } | null>;

const httpLookup: AdminAccountLookup = async (userId) => {
  try {
    const { data } = await authServiceClient.internalGet(`/auth/internal/users/${encodeURIComponent(userId)}`, { timeoutMs: 3000 });
    return data?.user ?? null;
  } catch (e: any) {
    if (e?.response?.status === 404) return null;
    throw caseError(503, "ACCOUNT_LOOKUP_UNAVAILABLE", "Không kiểm tra được tài khoản người nhận lúc này, hãy thử lại");
  }
};

let lookup: AdminAccountLookup = httpLookup;

/** TEST SEAM: replace the lookup (pass nothing to restore the real one). */
export function setAdminAccountLookupForTests(fn?: AdminAccountLookup): void {
  lookup = fn ?? httpLookup;
}

export async function assertRealAdmin(userId: string): Promise<void> {
  const user = await lookup(userId);
  if (!user) throw caseError(422, "ASSIGNEE_NOT_FOUND", "Không tìm thấy tài khoản của người được giao");
  if (user.role !== "ADMIN" || user.isActive === false) throw caseError(422, "ASSIGNEE_NOT_ADMIN", "Người được giao phải là quản trị viên đang hoạt động");
}

/** Các tài khoản ADMIN đang ACTIVE cho ô chọn người được giao / bàn giao. Chỉ tên (không email); auth-service là nguồn duy nhất; sự cố là 503. */
export type AdminDirectoryLookup = () => Promise<Array<{ id: string; firstName?: string | null; lastName?: string | null }>>;

const httpDirectory: AdminDirectoryLookup = async () => {
  try {
    const { data } = await authServiceClient.internalGet("/auth/internal/admins", { timeoutMs: 3000 });
    return Array.isArray(data?.admins) ? data.admins : [];
  } catch {
    throw caseError(503, "ACCOUNT_LOOKUP_UNAVAILABLE", "Không lấy được danh sách quản trị viên lúc này, hãy thử lại");
  }
};
let directory: AdminDirectoryLookup = httpDirectory;

/** TEST SEAM: replace the directory lookup (pass nothing to restore the real one). */
export function setAdminDirectoryLookupForTests(fn?: AdminDirectoryLookup): void {
  directory = fn ?? httpDirectory;
}

export async function listActiveAdmins(): Promise<Array<{ id: string; displayName: string | null }>> {
  const rows = await directory();
  return rows.map((r) => {
    const name = [r.firstName, r.lastName].map((x) => (x ?? "").trim()).filter(Boolean).join(" ");
    return { id: r.id, displayName: name || null };
  });
}
