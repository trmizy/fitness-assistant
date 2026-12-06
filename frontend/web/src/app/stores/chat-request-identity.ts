/**
 * Định danh bền của MỘT hành động chat có chủ ý (R222-03). Logic thuần, không import React / mạng / storage, nên
 * các quy tắc test được bằng node:test như phần còn lại của utils frontend này.
 *
 * Hợp đồng:
 *  - mỗi lần gửi có chủ ý tạo một bản ghi (và một `clientRequestId`), được lưu TRƯỚC khi request rời đi;
 *  - lần thử lại tường minh của một lần gửi lỗi/không chắc DÙNG LẠI id và câu hỏi đã lưu của bản ghi đó (payload không
 *    thể lệch giữa lần gốc và lần thử lại, nên server không bao giờ thấy "cùng id, khác payload" từ client này);
 *  - một lần gửi mới có chủ ý (kể cả cùng nội dung) tạo bản ghi và id MỚI;
 *  - bản ghi gắn với người dùng đã xác thực: tài khoản khác không thể thấy hay dùng lại chúng;
 *  - sau khi reload, lần gửi bị gián đoạn được khôi phục là "không chắc" (ta không biết server đã nhận chưa) và
 *    được đề nghị thử lại với CÙNG id, không bao giờ âm thầm phát lại bằng id mới.
 */
export type ChatRequestStatus = "PROCESSING" | "COMPLETED" | "FAILED";

export interface ChatRequestRecord {
  id: string; // task id
  userId: string;
  kind?: string;
  status: string;
  clientRequestId?: string | null;
  question?: string | null;
  sessionKey?: string | null;
  uncertain?: boolean;
  error?: string | null;
  updatedAt?: string;
  createdAt?: string;
}

export type ChatRequestView =
  | { state: "pending"; label: string; canRetry: false }
  | { state: "completed"; label: string; canRetry: false }
  | { state: "failed"; label: string; canRetry: boolean }
  | { state: "uncertain"; label: string; canRetry: boolean };

/** Các trường cần lưu cho một hành động có chủ ý hoàn toàn mới. Id được sinh ở đây, đúng một lần. */
export function newChatRequestFields(userId: string, sessionKey: string, question: string, newId: () => string): Required<Pick<ChatRequestRecord, "clientRequestId" | "question" | "sessionKey">> & { id: string; userId: string } {
  const id = newId();
  return { id, userId, clientRequestId: id, question: question.trim(), sessionKey };
}

const isChat = (r: ChatRequestRecord) => r.kind === "chat-ask";

/** Chỉ các bản ghi của người dùng này. */
export function forUser<T extends ChatRequestRecord>(records: T[], userId: string | undefined): T[] {
  if (!userId) return [];
  return records.filter((r) => r.userId === userId);
}

/**
 * Bản ghi mà lần thử lại tường minh nên dùng lại: request chat FAILED mới nhất của NGƯỜI DÙNG NÀY trong thread NÀY còn
 * giữ id và câu hỏi. Request COMPLETED không bao giờ thử lại được (đã được trả lời). Trả null nếu không có.
 */
export function findRetryable<T extends ChatRequestRecord>(records: T[], userId: string | undefined, sessionKey: string): T | null {
  const candidates = forUser(records, userId)
    .filter((r) => isChat(r) && r.status === "FAILED" && r.sessionKey === sessionKey && !!r.clientRequestId && !!r.question)
    .sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")));
  return candidates[0] ?? null;
}

/**
 * Sau reload / crash: request chat vẫn PROCESSING mà không còn đối tượng request sống thì không gì hoàn tất được nó.
 * Nó chuyển thành FAILED + uncertain (ta không biết server đã nhận chưa), giữ id để thử lại đúng nghĩa.
 */
export function recoverInterrupted<T extends ChatRequestRecord>(records: T[], userId: string | undefined, liveTaskIds: ReadonlySet<string>): T[] {
  if (!userId) return records;
  return records.map((r) =>
    r.userId === userId && isChat(r) && r.status === "PROCESSING" && !liveTaskIds.has(r.id)
      ? { ...r, status: "FAILED", uncertain: true, error: r.error ?? "Yêu cầu bị gián đoạn." }
      : r,
  );
}

/** Trạng thái trung thực, hiển thị cho người dùng, của một request. */
export function describeChatRequest(r: ChatRequestRecord): ChatRequestView {
  if (r.status === "PROCESSING" || r.status === "QUEUED") return { state: "pending", label: "AI đang xử lý yêu cầu của bạn…", canRetry: false };
  if (r.status === "COMPLETED") return { state: "completed", label: "Đã hoàn tất.", canRetry: false };
  const canRetry = isChat(r) && !!r.clientRequestId && !!r.question;
  if (r.uncertain) {
    return { state: "uncertain", label: "Chưa rõ yêu cầu đã được xử lý hay chưa. Bấm “Thử lại” để gửi lại đúng yêu cầu này — nếu yêu cầu trước đã được xử lý, bạn sẽ nhận lại đúng kết quả đó và không bị tạo trùng.", canRetry };
  }
  return { state: "failed", label: "AI trả lời thất bại. Bạn có thể bấm “Thử lại” — yêu cầu sẽ không bị tạo trùng.", canRetry };
}
