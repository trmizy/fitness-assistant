import { prisma } from "../repositories/conversation.repository";
import { Prisma } from "../generated/prisma";
import type { WorkflowStatus, PendingProfileUpdate } from "./types";

/**
 * CRUD thật nền DB cho AgentWorkflowSession: xem comment của chính model trong schema.prisma và docs/conversational-ai-coach-workflow-design.md vì sao nó là bảng riêng. Một workflow ACTIVE (chưa kết thúc) cho mỗi (userId, sessionId): xem truy vấn của findActive().
 */

const TERMINAL_STATUSES: WorkflowStatus[] = ["COMPLETED", "CANCELLED", "EXPIRED"];
// 30 phút: đủ lâu để sống qua làm mới trang/ngắt kết nối ngắn (docs/...§Workflow expiry: "dùng quy ước TTL session/draft hiện có khi hợp lý"), cùng bậc với TTL xác nhận action 15 phút của FitnessAgentAction, nhân đôi vì một hội thoại điền slot nhiều lượt tự nhiên kéo dài hơn một lần xác nhận có/không.
export const WORKFLOW_TTL_MS = 30 * 60_000;

export const workflowStateRepository = {
  async findActive(userId: string, sessionId: string) {
    const row = await prisma.agentWorkflowSession.findFirst({
      where: { userId, sessionId, status: { notIn: TERMINAL_STATUSES } },
      orderBy: { createdAt: "desc" },
    });
    if (!row) return null;
    if (row.expiresAt < new Date()) {
      await prisma.agentWorkflowSession.update({ where: { id: row.id }, data: { status: "EXPIRED" } });
      return null;
    }
    return row;
  },

  /**
   * Codex Evaluation #1 §14/§28/§35: DB nay ép "tối đa một workflow active cho mỗi (userId, sessionId)" bằng chỉ mục unique một phần (xem comment schema.prisma + migration 20260916090000_agent_workflow_session_active_unique). INSERT của bên thua đồng thời lỗi Postgres 23505 (Prisma P2002), được bắt ở đây và đổi thành `null`:
   * nơi gọi không bao giờ được làm sập lượt vì điều này; nó nghĩa là một request đồng thời khác đã thắng và tạo dòng active trước.
   */
  async create(userId: string, sessionId: string, workflowType: string, known: Record<string, unknown>) {
    try {
      return await prisma.agentWorkflowSession.create({
        data: {
          userId, sessionId, workflowType, status: "COLLECTING_SLOTS",
          slotsJson: known as any, expiresAt: new Date(Date.now() + WORKFLOW_TTL_MS),
        },
      });
    } catch (err: any) {
      if (err?.code === "P2002") return null;
      throw err;
    }
  },

  async update(id: string, data: {
    status?: WorkflowStatus; expectedSlot?: string | null; slotsJson?: Record<string, unknown>;
    pendingProfileUpdate?: PendingProfileUpdate | null; draftRef?: Record<string, unknown> | null; bumpRevision?: boolean;
    extendExpiry?: boolean;
  }) {
    return prisma.agentWorkflowSession.update({
      where: { id },
      data: {
        ...(data.status !== undefined ? { status: data.status } : {}),
        ...(data.expectedSlot !== undefined ? { expectedSlot: data.expectedSlot } : {}),
        ...(data.slotsJson !== undefined ? { slotsJson: data.slotsJson as any } : {}),
        ...(data.pendingProfileUpdate !== undefined ? { pendingProfileUpdate: data.pendingProfileUpdate as any } : {}),
        ...(data.draftRef !== undefined ? { draftRef: data.draftRef as any } : {}),
        ...(data.bumpRevision ? { revision: { increment: 1 } } : {}),
        ...(data.extendExpiry ? { expiresAt: new Date(Date.now() + WORKFLOW_TTL_MS) } : {}),
      },
    });
  },

  async cancel(id: string) {
    return prisma.agentWorkflowSession.update({ where: { id }, data: { status: "CANCELLED" } });
  },

  async complete(id: string) {
    return prisma.agentWorkflowSession.update({ where: { id }, data: { status: "COMPLETED" } });
  },

  /**
   * Codex Evaluation #1 §37 "Concurrent Confirm": hai lần "Xác nhận cập nhật" đồng thời trên CÙNG dòng AWAITING_SLOT_CONFIRMATION có thể cùng đọc dòng trước khi cái nào ghi, rồi cùng gọi updateProfileFields() và complete(). Claim dòng nguyên tử bằng update CÓ ĐIỀU KIỆN (chỉ thành công khi status vẫn đúng là AWAITING_SLOT_CONFIRMATION:
   * Postgres tuần tự hoá các UPDATE đồng thời trên cùng dòng, nên chỉ một trong hai bên gọi đồng thời thắng). Trả true nếu lần gọi NÀY thắng claim; false nghĩa là request khác đang xử lý cùng xác nhận. Dùng trạng thái chuyển tiếp "WRITING" thay vì nhảy thẳng sang COMPLETED để một lần ghi lỗi có thể quay lại gọn
   * (xem releaseClaimAfterFailedWrite) mà không bao giờ đánh dấu workflow hoàn tất trước khi việc ghi thật sự thành công, giữ hợp đồng có sẵn "ghi lỗi vẫn chờ".
   */
  async claimForWrite(id: string): Promise<boolean> {
    const result = await prisma.agentWorkflowSession.updateMany({
      where: { id, status: "AWAITING_SLOT_CONFIRMATION" },
      data: { status: "WRITING" },
    });
    return result.count === 1;
  },

  async releaseClaimAfterFailedWrite(id: string) {
    await prisma.agentWorkflowSession.updateMany({
      where: { id, status: "WRITING" },
      data: { status: "AWAITING_SLOT_CONFIRMATION" },
    });
  },

  /**
   * Sửa thứ tự sự kiện X4 (docs/conversational-intelligence-x4-event-ordering-fix.md), Defect A: bản trước chỉ lấy 5 dòng KẾT THÚC gần nhất và lọc `pendingProfileUpdate` khác null trong JS: tái hiện "history-over-five" độc lập của Codex chứng minh sáu workflow kết thúc mới hơn, không liên quan (ví dụ các lần thu slot CREATE_WORKOUT_PLAN bị bỏ, `pendingProfileUpdate` luôn null)
   * lấp đầy cả 5 chỗ và che một xác nhận profile cũ hơn đã hoàn tất thật, phủ nhận sai một thay đổi đã lưu thật.
   *
   * Sửa bằng cách lọc Ở MỨC DATABASE: `pendingProfileUpdate: { not: Prisma.DbNull }` khớp mọi dòng từng ghi một giá trị thật (code này chỉ lưu mảng đề xuất thật hoặc để cột ở mặc định SQL-NULL, không bao giờ literal JSON `null` tường minh, nên `DbNull`, không phải `JsonNull`/`AnyNull`, là sentinel đúng) kết hợp với `status IN (terminal)` và `ORDER BY updated_at DESC LIMIT 1` trong một truy vấn.
   * Không cắt take/cửa sổ nào; chỉ mục (userId, sessionId, status, updatedAt) thêm cùng bản sửa này (migration 20260927150000_fitness_agent_action_updated_at) giữ đây là một lần tra cứu quét chỉ mục bất kể có bao nhiêu lịch sử workflow kết thúc không liên quan của session.
   *
   * Bộ lọc status về mặt kỹ thuật thừa so với hợp đồng của chính findActive() (hàm này chỉ có nghĩa khi gọi sau khi findActive() trả null, nên mọi dòng đã kết thúc) nhưng được giữ tường minh cho rõ ràng/an toàn trước các nơi gọi tương lai.
   */
  async findLatestProfileConfirmation(userId: string, sessionId: string) {
    return prisma.agentWorkflowSession.findFirst({
      where: { userId, sessionId, status: { in: TERMINAL_STATUSES }, pendingProfileUpdate: { not: Prisma.DbNull } },
      orderBy: { updatedAt: "desc" },
      select: { status: true, updatedAt: true, pendingProfileUpdate: true },
    });
  },
};
