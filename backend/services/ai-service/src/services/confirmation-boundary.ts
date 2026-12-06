import { normalizeAgentText } from "./fitness-agent-intent";

/**
 * Ranh giới xác định cho ý định XÁC NHẬN. Những câu trần như "Xác nhận cập nhật" / "Ok lưu đi" / "Tôi đồng ý" / "Đã lưu thành công
 * chưa?" không bao giờ là đường thực thi (việc ghi chỉ xảy ra qua thẻ xác nhận / bước xác nhận của chính workflow) và không được
 * lọt tới model RAG chung, từng trả lời "✅ Đã lưu thành công!" dù chưa lưu gì.
 *
 * Nhận diện NEO vào toàn bộ tin nhắn (ngắn), không phải luật "chứa từ khoá", nên câu hỏi kiến thức về xác nhận ("Giải thích cơ chế
 * xác nhận cập nhật là gì?") và câu thường chỉ tình cờ có từ đó không bao giờ khớp. Cụm có NÊU TÊN một đối tượng cụ thể ("lưu lịch
 * tập này", "lưu thực đơn này") cũng cố ý bị loại: chúng đã có đường chuyển hướng riêng có xử lý va chạm (xem proposeSaveGeneratedPlan /
 * routePendingDraftTurn) và phải đi tiếp qua đường intent-kind bình thường, không bị che. Chỉ gồm hàm thuần: không I/O, không model.
 */
export type ConfirmationIntent = "CONFIRM" | "STATUS";

const FILLER = "(?:(?:ok|oke|okie|vang|da|uh|u|on roi|duoc roi|xong roi|vay|thoi|nhe|nha|the|roi|toi) )*";
const TAIL = "(?: (?:luon|di|nhe|nha|roi|nao|it|giup toi|giup minh))*";
const CONFIRM_RES: RegExp[] = [
  // "xác nhận", "xác nhận cập nhật", "tôi đồng ý", "chốt luôn"
  new RegExp(`^${FILLER}(?:xac nhan(?: cap nhat| thay doi)?|dong y|chot|confirm)${TAIL}$`),
  // "ok lưu đi", "lưu luôn": chỉ dạng TRẦN (không nêu đối tượng)
  new RegExp(`^${FILLER}(?:luu|save)${TAIL}$`),
  // "coi như tôi đã xác nhận (rồi)"
  /^(?:cu )?(?:coi nhu|xem nhu) (?:toi )?da (?:bam |nhan )?(?:xac nhan|dong y|luu|chot)(?: roi)?$/,
];
// "đã lưu thành công chưa?", "lưu xong chưa", "cập nhật xong chưa"
const STATUS_RE = /^(?:da |co )?(?:luu|cap nhat|xac nhan)(?: (?:thanh cong|xong|roi))* chua$/;

// Phân loại một câu thành CONFIRM / STATUS (hoặc null). Chuẩn hoá bỏ dấu và dấu câu; câu dài quá 9 từ không bao giờ khớp.
export function classifyConfirmationUtterance(text: string): ConfirmationIntent | null {
  const s = normalizeAgentText(text).replace(/[.,!?;:"“”'‘’]+/g, " ").replace(/\s+/g, " ").trim();
  if (!s || s.split(" ").length > 9) return null;
  if (STATUS_RE.test(s)) return "STATUS";
  if (CONFIRM_RES.some((re) => re.test(s))) return "CONFIRM";
  return null;
}

/** Trạng thái theo các action đã lưu của chính session (có thẩm quyền: suy ra từ các dòng FitnessAgentAction, không bao giờ từ model) */
export type ConfirmationState = "PENDING" | "EXECUTING" | "COMPLETED" | "CANCELLED" | "EXPIRED" | "NONE";

// Suy trạng thái xác nhận từ danh sách action: có action PENDING còn hạn thì PENDING; không thì xét action mới nhất.
export function deriveConfirmationState(actions: { status: string; expiresAt: Date }[], now = new Date()): ConfirmationState {
  if (actions.some((a) => a.status === "PENDING" && a.expiresAt > now)) return "PENDING";
  const latest = actions[0]; // caller passes newest first
  if (!latest) return "NONE";
  if (latest.status === "EXECUTING") return "EXECUTING";
  if (latest.status === "COMPLETED") return "COMPLETED";
  if (latest.status === "CANCELLED") return "CANCELLED";
  if (latest.status === "PENDING" || latest.status === "EXPIRED") return "EXPIRED";
  return "NONE";
}

/**
 * AgentWorkflowSession ở trạng thái kết thúc mà từng đi qua AWAITING_SLOT_CONFIRMATION (xem
 * workflowStateRepository.findLatestProfileConfirmation): phần tương ứng của một dòng FitnessAgentAction cho việc xác nhận thay đổi
 * profile, nằm ở bảng/vòng đời hoàn toàn khác.
 */
export type ProfileWorkflowConfirmation = { status: string; updatedAt: Date };

/**
 * Bổ sung X4 (docs/conversational-intelligence-x4-followup-fix.md): một workflow `UPDATE_GOAL` đã hoàn tất (hoặc loại workflow khác đã
 * tới bước xác nhận dữ kiện profile) là trạng thái thật, có thẩm quyền và đã lưu, nhưng nằm ở AgentWorkflowSession chứ không phải
 * FitnessAgentAction, nên deriveConfirmationState(actions) một mình không bao giờ thấy nó. Hàm này gộp nguồn độc lập thứ hai đó chỉ
 * theo ĐỘ MỚI, không bao giờ suy từ lời của chính trợ lý trước đó, và không bịa một dòng FitnessAgentAction để đại diện:
 *
 * - Action đang MỞ (PENDING còn TTL, hoặc EXECUTING) luôn thắng: thẻ xác nhận thật đang hiện trước mặt người dùng, hay một lần ghi đang
 *   chạy, không bao giờ bị che bởi một xác nhận profile cũ đã hoàn tất. (Workflow profile đang chờ thật được bắt sớm hơn:
 *   tryConfirmationBoundary trì hoãn ngay khi workflowStateRepository.findActive() thấy một cái, nên hàm này chỉ nhận các dòng workflow
 *   profile ở trạng thái KẾT THÚC.)
 * - Còn lại, sự kiện nào trong hai nguồn độc lập xảy ra gần đây hơn thì có thẩm quyền. Đó là quy tắc ưu tiên: action mới hơn đã
 *   huỷ/hết hạn che đúng xác nhận profile cũ đã hoàn tất ("đừng báo bản lưu CŨ khi một thứ MỚI hơn vừa bị huỷ"), và ngược lại xác nhận
 *   profile mới hơn đã hoàn tất che đúng action cũ hơn đã huỷ/hoàn tất.
 */
export function mergeConfirmationState(
  actionState: ConfirmationState,
  actionAt: Date | null,
  profileWorkflow: ProfileWorkflowConfirmation | null,
): ConfirmationState {
  if (actionState === "PENDING" || actionState === "EXECUTING") return actionState;
  if (!profileWorkflow) return actionState;
  const workflowState: ConfirmationState =
    profileWorkflow.status === "COMPLETED" ? "COMPLETED" :
    profileWorkflow.status === "CANCELLED" ? "CANCELLED" :
    profileWorkflow.status === "EXPIRED" ? "EXPIRED" : "NONE";
  if (workflowState === "NONE") return actionState;
  if (actionState === "NONE" || !actionAt) return workflowState;
  return profileWorkflow.updatedAt.getTime() >= actionAt.getTime() ? workflowState : actionState;
}

// Câu trả lời cố định theo (ý định, trạng thái): nói đúng sự thật là chưa lưu gì khi chưa có xác nhận, nên không bao giờ cho phép model
// tự nói "đã lưu".
export function confirmationBoundaryAnswer(intent: ConfirmationIntent, state: ConfirmationState): string {
  if (state === "PENDING") {
    return intent === "STATUS"
      ? "Chưa — mình chưa lưu gì cả. Thay đổi vẫn đang chờ bạn bấm nút **Xác nhận** trên thẻ xem trước (hoặc **Bỏ qua** để hủy)."
      : "Mình chưa lưu gì cả. Việc lưu chỉ được thực hiện khi bạn bấm nút **Xác nhận** trên thẻ xem trước đang chờ (hoặc **Bỏ qua** để hủy). Bạn vẫn có thể tiếp tục chỉnh sửa bản nháp bằng lời trước khi xác nhận.";
  }
  if (state === "EXECUTING") return "Thao tác trước đó đang được lưu, bạn chờ một chút rồi kiểm tra lại giúp mình nhé.";
  if (state === "COMPLETED") {
    return intent === "STATUS"
      ? "Rồi — thao tác gần nhất trong cuộc trò chuyện này đã được xác nhận và lưu. Hiện không còn gì đang chờ xác nhận."
      : "Thao tác gần nhất trong cuộc trò chuyện này đã được xác nhận và lưu rồi, nên hiện không còn gì đang chờ bạn xác nhận.";
  }
  if (state === "CANCELLED") {
    return intent === "STATUS"
      ? "Chưa — bản gần nhất đã được bỏ qua nên mình chưa lưu gì cả. Bạn nhắn lại yêu cầu nếu muốn mình soạn bản mới."
      : "Bản gần nhất đã được bỏ qua nên hiện không còn gì để xác nhận, và mình chưa lưu gì cả. Bạn nhắn lại yêu cầu nếu muốn mình soạn bản mới.";
  }
  if (state === "EXPIRED") {
    return "Yêu cầu chờ xác nhận gần nhất đã hết hạn nên mình chưa lưu gì cả và cũng không thể lưu nữa. Bạn nhắn lại yêu cầu để mình soạn bản mới nhé.";
  }
  return intent === "STATUS"
    ? "Chưa có thay đổi nào được lưu trong cuộc trò chuyện này — hiện không có thao tác nào đang chờ xác nhận."
    : "Hiện chưa có bản nháp hay thao tác nào đang chờ xác nhận, nên mình chưa lưu gì cả.";
}
