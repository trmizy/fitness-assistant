import { authClient } from '../clients/auth.client';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function err(message: string, status: number, code: string) {
  return Object.assign(new Error(message), { status, code });
}

/**
 * N13E-03 / N13E-04 (14/11/2026): chủ gym chỉ được mời / đề xuất với một huấn luyện viên THẬT, ĐANG HOẠT ĐỘNG. Trước
 * đây "not-a-uuid", id không biết và cả id của một KHÁCH HÀNG đều được nhận và để lại các dòng PENDING mồ côi mà trang
 * của chủ gym rồi trả 404.
 *   400 INVALID_PT_USER_ID   không phải UUID
 *   404 PT_NOT_FOUND         không có tài khoản như vậy
 *   422 NOT_A_PT             tài khoản có tồn tại nhưng không phải huấn luyện viên (vai trò PT chỉ được cấp khi hồ sơ PT được duyệt)
 *   422 PT_NOT_ACTIVE        tài khoản huấn luyện viên bị vô hiệu
 *   503 PT_CHECK_UNAVAILABLE không hỏi được auth-service (fail closed: không bao giờ mời theo phỏng đoán)
 * Đọc vai trò của tài khoản từ auth-service (nơi sở hữu `role`): cùng nguồn mà cổng `requireRoles('PT')` của mọi route
 * PT dựa vào.
 */
export async function assertInvitablePt(ptUserId: unknown): Promise<string> {
  if (typeof ptUserId !== 'string' || !UUID_RE.test(ptUserId.trim())) {
    throw err('Mã huấn luyện viên không hợp lệ', 400, 'INVALID_PT_USER_ID');
  }
  const id = ptUserId.trim();
  let user: { role: string; isActive?: boolean } | null = null;
  try {
    user = await authClient.getUser(id);
  } catch (e: any) {
    if (e?.response?.status === 404) throw err('Không tìm thấy huấn luyện viên này', 404, 'PT_NOT_FOUND');
    if (e?.response?.status === 400) throw err('Mã huấn luyện viên không hợp lệ', 400, 'INVALID_PT_USER_ID');
    throw err('Chưa kiểm tra được huấn luyện viên lúc này, vui lòng thử lại sau ít phút', 503, 'PT_CHECK_UNAVAILABLE');
  }
  if (!user || user.role !== 'PT') throw err('Người này không phải huấn luyện viên đã được duyệt', 422, 'NOT_A_PT');
  if (user.isActive === false) throw err('Tài khoản huấn luyện viên này đang bị khoá', 422, 'PT_NOT_ACTIVE');
  return id;
}
