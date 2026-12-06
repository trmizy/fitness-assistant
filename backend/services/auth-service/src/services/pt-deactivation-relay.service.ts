import axios from "axios";
import { logger } from "@gym-coach/shared";
import { prisma } from "../repositories/auth.repository";

/**
 * Chuyển lệnh khoá/mở khoá tài khoản PT sang user-service để gỡ phần nghiệp vụ đi kèm.
 *
 * user-service đã có `ptDeactivationService.deactivatePT` (gỡ các hợp đồng đang chạy kèm hoàn tiền theo tỷ lệ,
 * ẩn PT khỏi trang khám phá) và endpoint `POST /internal/pt/:id/deactivate`, nhưng khoá tài khoản PT ở đây
 * trước đây chỉ đổi cờ `isActive`, không ai gọi sang đó.
 *
 * Relay này làm hết sức, không bảo đảm: việc khoá/mở tài khoản (việc chính) luôn phải thành công dù
 * user-service có liên lạc được hay không. Lỗi được ghi vào `PtDeactivationCall` (không bị nuốt lặng lẽ)
 * để `pt-deactivation-relay-sweep.service.ts` thử lại.
 *
 * Điều khiến việc thử lại an toàn:
 *  · mỗi dòng lệnh mang `seq`, số do database cấp để sắp thứ tự MỌI lệnh khoá/mở. Nó được gửi sang user-service,
 *    nơi lưu seq cuối đã áp dụng cho từng PT và bỏ qua mọi lệnh nhỏ hơn; trước khi gửi (lại), phía này cũng
 *    kiểm tra không có lệnh CÓ seq CAO HƠN cho cùng PT. Nên khoá → mở → một lệnh khoá đến muộn hoặc gửi lại
 *    sẽ không khoá lần nữa: dòng cũ được đóng là SUPERSEDED thay vì gửi lại mỗi lượt sweep.
 *  · thử lại gửi lại ĐÚNG dòng đó (cùng seq), không tạo dòng mới, nên trạng thái của dòng là bản ghi duy nhất cho
 *    biết lệnh đã xong chưa.
 *  · user-service chỉ trả 200 khi mọi hợp đồng cần gỡ đều xong (hoặc lệnh đã bị thay thế); thất bại một phần
 *    trả về lỗi và dòng giữ trạng thái FAILED để sweep xử lý.
 */

const USER_SERVICE_URL = process.env.USER_SERVICE_URL || "http://localhost:3004";
const INTERNAL_SERVICE_SECRET =
  process.env.INTERNAL_SERVICE_SECRET || "dev_internal_service_secret_change_in_production";

export type PtDeactivationAction = "DEACTIVATE" | "REACTIVATE";

/** Phần của một dòng PtDeactivationCall mà một lần gửi cần. */
export interface PtDeactivationCallRef {
  id: string;
  ptUserId: string;
  action: PtDeactivationAction;
  adminId: string;
  reason?: string | null;
  seq: bigint;
}

export interface RelayDeps {
  createRow: (input: { ptUserId: string; action: PtDeactivationAction; adminId: string; reason?: string }) => Promise<{ id: string; seq: bigint }>;
  /** True khi tồn tại lệnh có seq cao hơn cho PT này (bất kể trạng thái). */
  hasNewerCall: (ptUserId: string, seq: bigint) => Promise<boolean>;
  /** Xong khi user-service báo lệnh đã hoàn tất; trả `{ stale: true }` khi nó từ chối vì lệnh đã bị thay thế. Còn lại thì ném lỗi. */
  callUserService: (
    ptUserId: string,
    action: PtDeactivationAction,
    adminId: string,
    reason: string | undefined,
    seq: bigint,
  ) => Promise<{ stale?: boolean } | void>;
  markSettled: (id: string) => Promise<unknown>;
  markFailed: (id: string, error: string) => Promise<unknown>;
  markSuperseded: (id: string) => Promise<unknown>;
}

export const defaultRelayDeps: RelayDeps = {
  createRow: (input) => prisma.ptDeactivationCall.create({ data: { ...input, status: "PENDING" } }),
  hasNewerCall: async (ptUserId, seq) =>
    (await prisma.ptDeactivationCall.findFirst({ where: { ptUserId, seq: { gt: seq } }, select: { id: true } })) !== null,
  callUserService: async (ptUserId, action, adminId, reason, seq) => {
    const path = action === "DEACTIVATE" ? "deactivate" : "reactivate";
    try {
      const res = await axios.post(
        `${USER_SERVICE_URL}/internal/pt/${ptUserId}/${path}`,
        { adminId, reason, seq: seq.toString() },
        { headers: { "x-service-secret": INTERNAL_SERVICE_SECRET }, timeout: 15_000 },
      );
      return { stale: res.data?.stale === true };
    } catch (e: any) {
      // user-service trả mã lỗi kèm kết quả từng hợp đồng khi gỡ chưa xong; giữ phần thất bại lại trong
      // lastError thay vì chỉ "status code 500".
      const body = e?.response?.data;
      if (body?.error) {
        const failed = Array.isArray(body.outcomes)
          ? body.outcomes
              .filter((o: any) => o.status === "FAILED")
              .map((o: any) => `${o.contractId}: ${o.reason}`)
              .join("; ")
          : "";
        throw new Error(`user-service ${e.response.status}: ${body.error}${failed ? ` [${failed}]` : ""}`);
      }
      throw e;
    }
  },
  markSettled: (id) => prisma.ptDeactivationCall.update({ where: { id }, data: { status: "SETTLED" } }),
  markFailed: (id, error) =>
    prisma.ptDeactivationCall.update({
      where: { id },
      data: { status: "FAILED", attempts: { increment: 1 }, lastError: error.slice(0, 2000) },
    }),
  markSuperseded: (id) => prisma.ptDeactivationCall.update({ where: { id }, data: { status: "SUPERSEDED" } }),
};

// Gọi sang user-service bằng x-service-secret, timeout 15 giây; lastError cắt tối đa 2000 ký tự khi ghi DB.
export type PtDeactivationAttemptResult = "SETTLED" | "SUPERSEDED" | "FAILED";

/**
 * Một lần gửi của một dòng lệnh, dùng cho lần gửi đầu và mọi lần sweep thử lại.
 * Không ném lỗi khi gửi thất bại: lỗi được ghi vào dòng.
 */
export async function attemptPtDeactivationCall(
  call: PtDeactivationCallRef,
  deps: RelayDeps = defaultRelayDeps,
): Promise<PtDeactivationAttemptResult> {
  try {
    // Đã có lệnh khoá/mở mới hơn: lệnh này thành lịch sử, không bao giờ được (chạy lại).
    if (await deps.hasNewerCall(call.ptUserId, call.seq)) {
      await deps.markSuperseded(call.id);
      return "SUPERSEDED";
    }
    const answer = await deps.callUserService(call.ptUserId, call.action, call.adminId, call.reason ?? undefined, call.seq);
    if (answer && answer.stale) {
      // user-service đã áp dụng lệnh mới hơn lệnh này và từ chối nó.
      await deps.markSuperseded(call.id);
      return "SUPERSEDED";
    }
    await deps.markSettled(call.id);
    return "SETTLED";
  } catch (e) {
    await deps.markFailed(call.id, (e as Error).message);
    logger.error({
      error: "PT deactivation relay to user-service failed — recorded for retry",
      ptUserId: call.ptUserId,
      action: call.action,
      seq: call.seq.toString(),
      message: (e as Error).message,
    });
    return "FAILED";
  }
}

/**
 * Chỉ gọi cho user có role PT (nơi gọi đã kiểm); chuyển cho tài khoản CUSTOMER hoặc ADMIN chỉ nhận 404
 * từ endpoint nội bộ chỉ dành cho PT của user-service.
 */
export async function relayPtActiveStateChange(
  ptUserId: string,
  action: PtDeactivationAction,
  adminId: string,
  reason?: string,
  deps: RelayDeps = defaultRelayDeps,
): Promise<void> {
  const row = await deps.createRow({ ptUserId, action, adminId, reason });
  await attemptPtDeactivationCall({ id: row.id, seq: row.seq, ptUserId, action, adminId, reason }, deps);
}
