/**
 * Màn hình cuộc gọi (web và mobile) hiện nguyên text của `call:error` / `error` REST cho người dùng, nên phải là
 * tiếng Việt. Tầng service giữ chuỗi tiếng Anh làm mã nội bộ (test và phần ánh xạ mã HTTP của controller so khớp
 * theo chúng); bảng này đổi chúng thành text cho người dùng ở biên.
 *
 * Thông báo về join token cố ý KHÔNG dịch: cả hai client nhận ra chúng qua các từ "token"/"join" và hiện text
 * "bấm tham gia lại" của riêng họ.
 */
const CALL_ERROR_VI: Record<string, string> = {
  "Missing required fields": "Thiếu thông tin để thực hiện cuộc gọi",
  "Invalid call type": "Loại cuộc gọi không hợp lệ, chỉ hỗ trợ gọi thoại hoặc gọi video",
  "callType must be 'VOICE' or 'VIDEO'": "Loại cuộc gọi không hợp lệ, chỉ hỗ trợ gọi thoại hoặc gọi video",
  "receiverId is required": "Thiếu người nhận cuộc gọi",
  "coachingSessionId is required for session-origin calls": "Thiếu mã buổi tập cho cuộc gọi buổi tập",
  "No conversation between caller and receiver": "Chưa có cuộc trò chuyện giữa hai người",
  "Both users must be participants of this conversation": "Cả hai người phải thuộc cuộc trò chuyện này",
  "One or both accounts are deactivated": "Một trong hai tài khoản đang bị vô hiệu hóa",
  "Cannot verify account status right now": "Chưa kiểm tra được trạng thái tài khoản, vui lòng thử lại sau",
  "Session not found": "Không tìm thấy buổi tập",
  "Session is not confirmed": "Buổi tập chưa được xác nhận",
  "Session mode must be ONLINE or HYBRID": "Buổi tập này không diễn ra trực tuyến",
  "You are not a participant of this session": "Bạn không thuộc buổi tập này",
  "Outside the call time window for this session": "Chưa đến hoặc đã quá giờ gọi của buổi tập này",
  "Failed to verify session": "Không xác minh được buổi tập, vui lòng thử lại",
  "Not allowed": "Bạn không được phép thực hiện cuộc gọi này",
  "You are already in a call": "Bạn đang trong một cuộc gọi khác",
  "User is busy": "Người kia đang bận",
  "You cannot call yourself": "Bạn không thể gọi cho chính mình",
  "Call accepted on another device": "Cuộc gọi đã được nhận ở thiết bị khác",
  "Your account is deactivated": "Tài khoản của bạn đã bị vô hiệu hóa, không thể thực hiện cuộc gọi",
  "Session expired": "Phiên đăng nhập đã hết hạn, vui lòng tải lại trang",
  "Call not found": "Không tìm thấy cuộc gọi",
  "Not authorized": "Bạn không có quyền thực hiện thao tác này",
  "Call is no longer ringing": "Cuộc gọi không còn đổ chuông",
  "Call cannot be cancelled in current state": "Không thể huỷ cuộc gọi ở trạng thái hiện tại",
  "Call is not in an active state": "Cuộc gọi chưa ở trạng thái đang diễn ra",
  "No active grace period for this call": "Cuộc gọi này không còn trong thời gian kết nối lại",
  "Failed to initiate call": "Không bắt đầu được cuộc gọi, vui lòng thử lại",
  "Failed to create call": "Không bắt đầu được cuộc gọi, vui lòng thử lại",
  "Failed to accept call": "Không nhận được cuộc gọi, vui lòng thử lại",
  "Failed to reject call": "Không từ chối được cuộc gọi, vui lòng thử lại",
  "Failed to cancel call": "Không huỷ được cuộc gọi, vui lòng thử lại",
  "Failed to end call": "Không kết thúc được cuộc gọi, vui lòng thử lại",
  Unauthorized: "Phiên đăng nhập không hợp lệ",
};

/** Text tiếng Việt cho một lỗi cuộc gọi; thứ gì không nhận ra (kể cả lỗi join token) được trả về nguyên văn. */
export function callErrorText(message: string | undefined): string {
  if (!message) return "Cuộc gọi gặp lỗi, vui lòng thử lại";
  return CALL_ERROR_VI[message] ?? message;
}

export const VALID_CALL_TYPES = ["VOICE", "VIDEO"] as const;
