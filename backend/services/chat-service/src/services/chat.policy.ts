import { getChatEligibility } from "../clients/user-service.client";

// Tên biến không thống nhất từ trước: chat-service cấu hình INTERNAL_API_SECRET còn user/auth service dùng
// INTERNAL_SERVICE_SECRET. Chấp nhận cả hai để truy vấn chính sách chạy được mà không phải đổi docker-compose.
const INTERNAL_SERVICE_SECRET =
  process.env.INTERNAL_SERVICE_SECRET || process.env.INTERNAL_API_SECRET || "";

/**
 * Cho phép chat khi một trong hai điều kiện đúng:
 *   (a) giữa hai user có quan hệ hợp đồng, hoặc
 *   (b) cuộc trò chuyện đi từ CUSTOMER tới PT đã APPROVED (tìm hiểu trước khi ký hợp đồng).
 *
 * Quyết định do user-service tính qua /internal/chat-eligibility và được bảo vệ bằng x-service-secret
 * để client công khai không dò được quan hệ giữa người dùng. Lỗi gọi sang user-service thì trả false (fail closed).
 */
export async function canUsersChat(
  userAId: string,
  userBId: string,
  _authToken?: string,
): Promise<boolean> {
  try {
    const data = await getChatEligibility({
      fromUserId: userAId,
      toUserId: userBId,
      internalSecret: INTERNAL_SERVICE_SECRET,
    });
    return data?.allowed === true;
  } catch {
    return false;
  }
}

/**
 * Người dùng hiện tại có được bắt đầu cuộc trò chuyện với targetUserId không.
 * Chuyển cho canUsersChat với người yêu cầu là `fromUserId` (chiều có ý nghĩa với quy tắc
 * APPROVED_PT_DISCOVERY: chỉ CUSTOMER -> PT, không cho PT chủ động nhắn CUSTOMER khi chưa có quan hệ).
 */
export async function canCreateDirectChat(
  requestingUserId: string,
  targetUserId: string,
  authToken?: string,
): Promise<boolean> {
  return canUsersChat(requestingUserId, targetUserId, authToken);
}
