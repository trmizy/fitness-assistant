import { prisma } from "../../repositories/profile.repository";
import type { Prisma } from "../../generated/prisma";
import { HOUR_MS } from "./clock";

/**
 * Đồng hồ phản hồi V2.1. Module LÁ (không import service hồ sơ nào) để cả bên gửi thông báo lẫn service hồ sơ cùng dùng được.
 *
 *   bắt đầu   lúc thông báo trong app cho CHÍNH bên đó được ghi HỢP LỆ (createdAt của dòng thông báo đã lưu), không bao giờ email / push, và không có dòng = không có đồng hồ.
 *   độ dài    PT trả lời báo cáo no-show 48 giờ; phản hồi đầu của mỗi bên 72 giờ; mỗi vòng bổ sung 48 giờ. Số giờ liên tục.
 *   tạm dừng  khi tài khoản bên đó bị khoá ở auth-service (sweep cộng thời gian bị khoá vào `paused_seconds`; đồng hồ không bao giờ hết hạn khi đang tạm dừng).
 *   hết hạn   NO_RESPONSE_RECORDED + bước đi tiếp; KHÔNG BAO GIỜ phán chống lại bên im lặng và không bao giờ trả tiền.
 */
export type DeadlineKind = "PT_NO_SHOW_ANSWER" | "FIRST_RESPONSE" | "SUPPLEMENT_ROUND";
export const DEADLINE_HOURS: Readonly<Record<DeadlineKind, 48 | 72>> = { PT_NO_SHOW_ANSWER: 48, FIRST_RESPONSE: 72, SUPPLEMENT_ROUND: 48 };

type Db = Prisma.TransactionClient | typeof prisma;

/** Khi một đồng hồ hết: bắt đầu + số giờ + số giây tài khoản bên đó bị khoá. Đồng hồ đang tạm dừng lúc này không có hạn (không thể hết). */
export function deadlineDueAt(d: { startedAt: Date; hours: number; pausedSeconds: number; pausedAt: Date | null }): Date | null {
  if (d.pausedAt) return null;
  return new Date(d.startedAt.getTime() + d.hours * HOUR_MS + d.pausedSeconds * 1000);
}

export async function recordPartyNotice(
  db: Db,
  n: { caseId: string | null; sessionId: string; userId: string; partyRole: "CLIENT" | "PT"; kind: "RESPONSE_REQUESTED" | "PT_NO_SHOW_ANSWER" | "CONCLUSION"; notificationId: string; recordedAt: Date },
) {
  const existing = await db.disputeCasePartyNotice.findUnique({ where: { notificationId: n.notificationId } });
  if (existing) return existing;
  return db.disputeCasePartyNotice.create({ data: n });
}

/** FIRST_RESPONSE cho tới khi bên đó nộp bất cứ thứ gì trong hồ sơ, SUPPLEMENT_ROUND cho mọi yêu cầu sau. */
async function kindFor(db: Db, caseId: string, userId: string): Promise<DeadlineKind> {
  const [st, ev] = await Promise.all([
    db.disputeCaseStatement.count({ where: { caseId, authorUserId: userId, source: "SUBMITTED" } }),
    db.disputeCaseEvidence.count({ where: { caseId, submittedBy: userId } }),
  ]);
  return st + ev > 0 ? "SUPPLEMENT_ROUND" : "FIRST_RESPONSE";
}

/** Khởi động đồng hồ phản hồi của một bên từ một thông báo đã ghi. Mỗi (hồ sơ, user, loại) một đồng hồ MỞ: yêu cầu thứ hai khi một cái đang chạy không khởi động lại nó. */
export async function startResponseDeadline(db: Db, n: { caseId: string; sessionId: string; userId: string; partyRole: "CLIENT" | "PT"; startedAt: Date; noticeId?: string }) {
  const kind = await kindFor(db, n.caseId, n.userId);
  const open = await db.disputeCaseDeadline.findFirst({ where: { caseId: n.caseId, userId: n.userId, status: "OPEN" } });
  if (open) return open;
  return db.disputeCaseDeadline.create({
    data: { caseId: n.caseId, sessionId: n.sessionId, userId: n.userId, partyRole: n.partyRole, kind, hours: DEADLINE_HOURS[kind], startedAt: n.startedAt, noticeId: n.noticeId ?? null },
  });
}

/** Bên đó đã trả lời (lời khai / bằng chứng): mọi đồng hồ mở của bên đó trong hồ sơ được đánh dấu thoả. */
export async function satisfyDeadlines(db: Db, caseId: string, userId: string, at: Date = new Date()): Promise<number> {
  const r = await db.disputeCaseDeadline.updateMany({ where: { caseId, userId, status: "OPEN" }, data: { status: "SATISFIED", satisfiedAt: at, pausedAt: null } });
  return r.count;
}
