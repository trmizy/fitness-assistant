import type { AgentIdentity } from "../services/fitness-agent-tools";

/**
 * Điều phối workflow cho AI Coach hội thoại: tầng sản phẩm còn thiếu giữa "người dùng biết đủ thông tin -> intent router -> tool miền -> response" (hiện tại) và "người dùng nêu một kết quả bằng ngôn ngữ tự nhiên, hệ thống resolve cái đã biết, chỉ hỏi cái chưa biết, xác nhận mọi thay đổi vĩnh viễn, và tự resume" (đích). Xem docs/conversational-ai-coach-workflow-design.md.
 *
 * Bất biến kiến trúc (module này không bao giờ vi phạm): LLM có thể giúp hiểu ngôn ngữ tự nhiên (xem bộ trích có giới hạn của slot-values.ts), nhưng không bao giờ quyết định trường nào bắt buộc, trường DB nào được cập nhật, một giá trị có hợp lệ không, có cần xác nhận không, tool nào được phép, hay luật chuyển trạng thái workflow. Tất cả là code server, trong file này và các định nghĩa workflow dưới ./workflows/.
 */

/** Giá trị của slot thực sự nằm ở đâu khi nó ĐÃ biết. */
export type SlotSource = "USER_PROFILE" | "WORKFLOW" | "BUSINESS_STATE";

/**
 * Cách xử lý một giá trị slot đã resolve sau khi người dùng xác nhận. Xem docs/conversational-ai-coach-workflow-design.md §Slot classification.
 */
export type SlotPersistence =
  | "WORKFLOW_ONLY" // never persisted anywhere outside this workflow's own state
  | "PERSISTABLE_PREFERENCE" // may be offered as "save to profile?" but workflow proceeds either way
  | "PROFILE_FACT"; // a profile field with no legitimate "just this once" mode (goal/targetWeight)
// BUSINESS_STATE (phase của TrainingCycle, trạng thái Contract, ...) cố ý KHÔNG là giá trị persistence của slot: không slot nào được nhắm vào trạng thái nghiệp vụ; điều đó vi phạm "trạng thái workflow không phải sự thật nghiệp vụ". Xem §7 của tài liệu audit.

/**
 * Codex Conversational AI Coach Evaluation #1 (RETURN TO CLAUDE) thấy `PROFILE_FACT` chấp nhận "Chỉ dùng cho lần này" dù comment của chính kiểu này ở trên đã ghi PROFILE_FACT "không có chế độ chỉ-lần-này hợp lệ": lỗi là orchestrator.ts không ép điều mà kiểu này luôn tài liệu hoá, không phải thiết kế kiểu. Hàm này là nơi DUY NHẤT tính việc ép đó, nên không nơi gọi nào cứng
 * logic kiểu `if (field === "age")` (docs/conversational-ai-coach-remediation-1.md §6): một slot `PERSISTABLE_PREFERENCE` sau này sẽ tự cho phép use-once mà không cần đổi orchestrator.
 */
export function allowsUseOnce(persistence: SlotPersistence): boolean {
  return persistence !== "PROFILE_FACT";
}

/**
 * Một giá trị ỨNG VIÊN cho slot đến từ đâu trong lượt này: kiểm xuất xứ giữ cho nội dung bị prompt-injection/RAG/kết quả tool không bao giờ bị coi là sự thật người dùng thật. Chỉ CURRENT_USER_MESSAGE và ENTERPRISE_CONTEXT (tức dữ liệu profile đã biết, đã tin) mới được chấp nhận làm nguồn của giá trị slot.
 */
export type SlotProvenance = "ENTERPRISE_CONTEXT" | "CURRENT_USER_MESSAGE" | "WORKFLOW_LOCAL_DEFAULT";

export type SlotParseResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: string; clarifyingQuestion?: string };

export interface WorkflowContext {
  identity: AgentIdentity;
  /**
   * Kết quả fitness-agent-tools.getUserFitnessContext() thật, đã lấy (profile + tóm tắt coach): nguồn DUY NHẤT cho "Gymini đã biết gì" mà một slot được đọc. Không bao giờ sửa tại chỗ.
   */
  enterpriseContext: { profile: Record<string, unknown>; coach: unknown };
  /**
   * Các slot đã resolve tới nay TRONG lượt này (gồm cái vừa xác nhận lượt này): bộ nhớ làm việc cục bộ của workflow, không bao giờ có thẩm quyền.
   */
  known: Record<string, unknown>;
}

export interface SlotDefinition<T = unknown> {
  key: string;
  /** Vietnamese noun phrase used in generated prompts, e.g. "cân nặng mục tiêu". */
  label: string;
  source: SlotSource;
  persistence: SlotPersistence;
  /**
   * Tên trường UserProfile mà slot này ánh xạ tới: bắt buộc khi persistence là PERSISTABLE_PREFERENCE hoặc PROFILE_FACT, dùng bởi danh sách trắng tường minh của tool cập nhật profile (không bao giờ PATCH tổng quát: xem profile-update.tool.ts).
   */
  profileField?: string;
  /**
   * Slot này có phải đã biết trước khi workflow tiếp tục không. Dạng hàm hỗ trợ yêu cầu phụ thuộc mục tiêu (ví dụ targetWeight chỉ bắt buộc với WEIGHT_LOSS/MUSCLE_GAIN: xem roadmap.workflow.ts).
   */
  required: boolean | ((ctx: WorkflowContext) => boolean);
  /**
   * Đọc giá trị đã biết hiện tại thẳng từ EnterpriseContext: dữ liệu server thật, không bao giờ đoán. Trả undefined khi thật sự chưa biết.
   */
  readFromContext: (ctx: WorkflowContext) => T | undefined;
  /**
   * Bộ parse xác định-trước cho câu trả lời thô của người dùng. Phải trả ok:false (không bao giờ ném) với mọi thứ không parse chắc chắn: đầu vào mơ hồ phải hỏi lại, không bao giờ đoán (docs/...§Ambiguous value).
   */
  parse: (raw: string, ctx: WorkflowContext) => SlotParseResult<T>;
  /**
   * Kiểm tra an toàn theo ngữ cảnh/miền (tuỳ chọn), chạy SAU KHI `parse()` đã thành công: `parse()` chỉ kiểm CÚ PHÁP (một số trong khoảng tuyệt đối hợp lý); hàm này kiểm giá trị với các dữ kiện đã biết khác (chiều cao, cân nặng hiện tại, mục tiêu, ...). Phát hiện HIGH của Codex Evaluation #1: mục tiêu 30kg với profile 180cm/80kg
   * từng qua kiểm khoảng tuyệt đối 25-300kg mà không có cổng ngữ cảnh nào. Phải trả ok:false (không bao giờ ném, không bao giờ chặn cắt lặng lẽ) kèm câu hỏi làm rõ thay vì từ chối thô: lỗi an toàn thì hỏi lại, không bao giờ hiện như một đề xuất xác nhận được (docs/conversational-ai-coach-remediation-1.md §16).
   * Orchestrator gọi hai lần: một lần khi slot được trả lời, và lại ngay trước lần ghi profile thật bằng ngữ cảnh vừa nạp lại: ngữ cảnh có thể đổi giữa lúc đề xuất và xác nhận (§14).
   */
  validateContext?: (value: T, ctx: WorkflowContext) => { ok: true } | { ok: false; clarifyingQuestion: string };
  /**
   * Câu hỏi chính xác để hiện khi slot này còn thiếu.
   */
  question: (ctx: WorkflowContext) => string;
  /**
   * Hiển thị dễ đọc cho giá trị đã biết/ứng viên, cho thẻ xác nhận và bản tóm tắt "đã biết tới nay".
   */
  format: (value: T) => string;
}

export type WorkflowStatus =
  | "COLLECTING_SLOTS"
  | "AWAITING_SLOT_CONFIRMATION"
  // Codex Evaluation #1 §37/§59: trạng thái chuyển tiếp ngắn mà một lần ghi đã xác nhận claim nguyên tử (AWAITING_SLOT_CONFIRMATION -> WRITING, được bảo vệ bởi update có điều kiện mà chỉ một trong hai lần "Xác nhận cập nhật" đồng thời thắng được) trước khi gọi updateProfileFields(). Thành công thì sang COMPLETED; ghi lỗi thì quay về AWAITING_SLOT_CONFIRMATION
  // (giữ hợp đồng có sẵn "ghi lỗi vẫn chờ, không bao giờ resume"). Tính là ACTIVE/chưa kết thúc: workflow mới không được bắt đầu khi một lần ghi còn đang chạy.
  | "WRITING"
  | "READY"
  | "GENERATING_PREVIEW"
  | "AWAITING_PREVIEW_DECISION"
  | "AWAITING_ACTION_CONFIRMATION"
  | "COMPLETED"
  | "CANCELLED"
  | "EXPIRED";

export interface PendingProfileUpdate {
  slotKey: string;
  profileField: string;
  oldValue: unknown;
  newValue: unknown;
  /**
   * Giá trị snapshot profile thật lúc đề xuất: dùng để phát hiện cập nhật cũ (profile đổi giữa lúc đề xuất và xác nhận) mà không cần cột version riêng, theo docs/...§Profile stale-state ("thiết kế phép kiểm giá trị mong đợi nhỏ nhất mà an toàn").
   */
  expectedCurrentValue: unknown;
}

export interface WorkflowDefinition {
  type: string;
  /**
   * `kind` của intent trong fitness-agent-intent.ts mà workflow này kiểm soát cổng: khi mọi slot bắt buộc đã xác nhận, orchestrator rơi sang dispatch `tryTurn` HIỆN CÓ, không đổi, cho cùng intent kind đó (ví dụ "CREATE_PLAN_BUNDLE" -> `proposePlanBundle` có sẵn), thay vì module này cài lại việc sinh bản xem trước.
   * Đây là lựa chọn thiết kế có chủ đích, không phải đường tắt: 100% logic xem trước/xác nhận/thực thi đã duyệt của từng miền (bundle roadmap+workout+nutrition, tìm PT, tìm program) được dùng lại hoàn toàn không đổi: việc duy nhất của orchestrator là kiểm soát cổng vào.
   */
  gatesIntentKind: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a
  // heterogeneous array of SlotDefinition<T> for different concrete T
  // (number/string/enum/number[]) is fundamentally not expressible as
  // SlotDefinition<unknown>[] under structural function-parameter variance;
  // `any` here is the standard, contained escape hatch — every individual
  // slot definition is still fully typed at its own declaration site.
  slots: SlotDefinition<any>[];
  /**
   * Trích xuất xác định (tuỳ chọn) từ tin nhắn đã KÍCH HOẠT workflow này (hoặc, cơ hội, từ bất kỳ câu trả lời sau khi vẫn còn slot thiếu): Codex Evaluation #1 §12/§19 thấy một prompt đầu giàu thông tin ("25 tuổi, cao 175cm, 80kg, mục tiêu 72kg") bị bỏ qua hoàn toàn, `startWorkflow()` chỉ hỏi EnterpriseContext.
   * Chỉ được trả các giá trị mà nó chắc chắn (so khớp mẫu xác định, không bao giờ LLM); orchestrator kiểm lại mọi giá trị trả về qua `validateContext` của chính slot đó trước khi tin, và KHÔNG BAO GIỜ ghi đè slot đã biết: nó chỉ điền các slot mà nếu không thì phải hỏi từng cái một.
   */
  extractFromMessage?: (message: string, ctx: WorkflowContext) => Record<string, unknown>;
  /**
   * Bản bất đồng bộ (tuỳ chọn) của `extractFromMessage`, cho workflow cần gọi LLM trích có cấu trúc (hiện chỉ FIND_PT: services/pt-search-extract.ts). Khi có, orchestrator dùng NÓ thay cho bản đồng bộ; bản đồng bộ vẫn giữ nguyên làm phương án dự phòng thuần regex. Mọi giá trị trả về vẫn qua đúng bộ kiểm theo slot của orchestrator và không bao giờ ghi đè slot đã biết.
   */
  extractFromMessageAsync?: (message: string, ctx: WorkflowContext) => Promise<Record<string, unknown>>;
}
