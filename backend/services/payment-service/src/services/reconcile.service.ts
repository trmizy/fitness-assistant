import { z } from 'zod';
import { logger } from '@gym-coach/shared';
import { Prisma, type ReconciliationRun } from '../generated/prisma';
import { prisma } from '../repositories/prisma';
import { PLATFORM_ESCROW_ID, PLATFORM_REVENUE_ID } from './wallet.service';

/**
 * Bất biến tiền của cả hệ thống.
 *
 *   ESCROW.available = Σ (pending + available + locked) trên mọi ví không phải ESCROW
 *
 * ESCROW là ví lưu ký: một tài khoản duy nhất giữ toàn bộ tiền mặt đã nhận qua các cổng mà chưa chi ra. Mọi ví khác là một *quyền đòi* trên số tiền mặt đó: pending
 * của PT, số dư rút được của gym, tiền hoàn của client, doanh thu đã kiếm của nền tảng. Tổng các quyền đòi phải bằng số đang giữ; có chênh lệch nghĩa là tiền bị tạo
 * ra hay mất đi ở đâu đó và không còn tin được sổ cái.
 *
 * Lưu ý: cách này khác đề bài ban đầu, vốn chỉ liệt kê ví PT/GYM cộng ví client ở vế phải. Cách đó không đúng: bước thanh toán ghi có vào bucket pending của nền tảng
 * platformRate × P từ cùng khoản P đã vào ESCROW, nên bỏ quyền đòi của chính nền tảng sẽ để lại thiếu hụt vĩnh viễn đúng bằng hoa hồng. Vì vậy REVENUE được tính vào đây
 * và tiếp tục được tính cho đến khi một khoản chi debit cả nó lẫn ESCROW, giống một lần rút của PT.
 *
 * Đã tính cả locked: duyệt yêu cầu rút chuyển tiền AVAILABLE -> LOCKED (vẫn là quyền đòi của ai đó, chỉ là giữ chỗ cho khoản chi sắp tới), không ra khỏi sự lưu ký
 * của nền tảng; chỉ khoản chi thật (debit escrow của markPaid) mới làm vậy. Bỏ `locked` ra thì mỗi lần duyệt sẽ trông như drift đúng bằng số tiền được duyệt.
 */
export interface ReconciliationReport {
  escrow: string;
  claims: string;
  drift: string;
  balanced: boolean;
  breakdown: {
    clientBalances: string;
    ptPending: string;
    ptAvailable: string;
    ptLocked: string;
    /** Thu nhập PT bị giữ lại theo từng hợp đồng (không rút được). Là quyền đòi trên ESCROW như AVAILABLE. */
    ptHoldback: string;
    gymPending: string;
    gymAvailable: string;
    gymLocked: string;
    platformRevenuePending: string;
    platformRevenueAvailable: string;
  };
  /** Các ví có số dư âm: luôn là bug, không bao giờ được mong đợi. */
  negativeWallets: { id: string; ownerType: string; ownerId: string; available: string; pending: string; locked: string; holdback: string }[];
}

interface SumRow {
  owner_type: string;
  owner_id: string;
  pending: string | null;
  available: string | null;
  locked: string | null;
  holdback: string | null;
}

export async function buildReconciliationReport(): Promise<ReconciliationReport> {
  const rows = await prisma.$queryRaw<SumRow[]>`
    SELECT owner_type,
           CASE WHEN owner_type = 'PLATFORM' THEN owner_id ELSE '' END AS owner_id,
           SUM(pending_balance)::text   AS pending,
           SUM(available_balance)::text AS available,
           SUM(locked_balance)::text    AS locked,
           SUM(holdback_balance)::text  AS holdback
    FROM wallets
    GROUP BY owner_type, CASE WHEN owner_type = 'PLATFORM' THEN owner_id ELSE '' END`;

  const zero = new Prisma.Decimal(0);
  const pick = (ownerType: string, ownerId = '') => {
    const r = rows.find((x) => x.owner_type === ownerType && x.owner_id === ownerId);
    return {
      pending: new Prisma.Decimal(r?.pending ?? 0),
      available: new Prisma.Decimal(r?.available ?? 0),
      locked: new Prisma.Decimal(r?.locked ?? 0),
      holdback: new Prisma.Decimal(r?.holdback ?? 0),
    };
  };

  const client = pick('CLIENT');
  const pt = pick('PT');
  const gym = pick('GYM');
  const revenue = pick('PLATFORM', PLATFORM_REVENUE_ID);
  const escrowRow = pick('PLATFORM', PLATFORM_ESCROW_ID);

  // Ví client chỉ giữ tiền hoàn và những khoản đó rút được, nhưng đếm cả ba bucket để khoản pending/locked ghi nhầm hiện ra như quyền đòi thay vì như drift.
  const claims = zero
    .plus(client.pending).plus(client.available).plus(client.locked).plus(client.holdback)
    .plus(pt.pending).plus(pt.available).plus(pt.locked).plus(pt.holdback)
    .plus(gym.pending).plus(gym.available).plus(gym.locked).plus(gym.holdback)
    .plus(revenue.pending).plus(revenue.available).plus(revenue.locked).plus(revenue.holdback);

  const escrow = escrowRow.available;
  const drift = escrow.minus(claims);

  const negativeRows = await prisma.$queryRaw<
    { id: string; owner_type: string; owner_id: string; available_balance: string; pending_balance: string; locked_balance: string; holdback_balance: string }[]
  >`SELECT id, owner_type, owner_id, available_balance, pending_balance, locked_balance, holdback_balance
      FROM wallets
     WHERE available_balance < 0 OR pending_balance < 0 OR locked_balance < 0 OR holdback_balance < 0`;

  return {
    escrow: escrow.toFixed(2),
    claims: claims.toFixed(2),
    drift: drift.toFixed(2),
    balanced: drift.isZero(),
    breakdown: {
      clientBalances: client.available.plus(client.pending).plus(client.locked).toFixed(2),
      ptPending: pt.pending.toFixed(2),
      ptAvailable: pt.available.toFixed(2),
      ptLocked: pt.locked.toFixed(2),
      ptHoldback: pt.holdback.toFixed(2),
      gymPending: gym.pending.toFixed(2),
      gymAvailable: gym.available.toFixed(2),
      gymLocked: gym.locked.toFixed(2),
      platformRevenuePending: revenue.pending.toFixed(2),
      platformRevenueAvailable: revenue.available.toFixed(2),
    },
    negativeWallets: negativeRows.map((r) => ({
      id: r.id,
      ownerType: r.owner_type,
      ownerId: r.owner_id,
      available: r.available_balance,
      pending: r.pending_balance,
      locked: r.locked_balance,
      holdback: r.holdback_balance,
    })),
  };
}

/** Ném lỗi trừ khi bất biến đúng chính xác, dùng trong test sau mỗi kịch bản. */
export async function assertInvariant(context = ''): Promise<ReconciliationReport> {
  const report = await buildReconciliationReport();
  if (!report.balanced) {
    throw new Error(
      `Money invariant violated${context ? ` (${context})` : ''}: escrow=${report.escrow} claims=${report.claims} drift=${report.drift}`,
    );
  }
  if (report.negativeWallets.length > 0) {
    throw new Error(
      `Negative wallet balance${context ? ` (${context})` : ''}: ${JSON.stringify(report.negativeWallets)}`,
    );
  }
  return report;
}

// ---------------------------------------------------------------------------------------------------------------------
// Lịch sử các lần chạy. Bản ghi chỉ thêm của các lần kiểm tra số dư: một dòng khi admin bấm "Chạy đối soát và lưu"
// (POST /admin/payments/reconciliation/runs) và một dòng khi job 5 phút thấy điều MỚI. GET /admin/payments/reconciliation thường
// chỉ đọc và không ghi gì. Lịch sử chỉ là bằng chứng: không gì đọc lại nó để đổi số dư.
// ---------------------------------------------------------------------------------------------------------------------

export type ReconciliationTrigger = 'ADMIN' | 'JOB';
export type ReconciliationRunStatus = 'BALANCED' | 'DRIFT' | 'ERROR';

/** Cùng một admin không được ghi hai lần chạy gần nhau hơn khoảng này. */
export const ADMIN_RUN_MIN_INTERVAL_MS = 30_000;
/** Job luôn ghi ít nhất một lần chạy trong mỗi cửa sổ này, kể cả khi không có gì đổi (heartbeat). */
export const JOB_HEARTBEAT_MS = 60 * 60_000;

/** `summary` của một lần chạy đã lưu chứa gì: các con số đã có trong báo cáo (chuỗi thập phân) cộng một số đếm. Không có id ví hay chủ ví. */
export function buildRunSummary(report: ReconciliationReport): Prisma.InputJsonObject {
  return { breakdown: { ...report.breakdown }, negativeWalletCount: report.negativeWallets.length };
}

export interface ReconciliationRunDto {
  id: string;
  startedAt: string;
  finishedAt: string | null;
  trigger: string;
  triggeredBy: string | null;
  status: string;
  escrowBalance: string | null;
  claimsTotal: string | null;
  drift: string | null;
  summary: unknown;
  errorCode: string | null;
}

type RunRow = ReconciliationRun;

export function toRunDto(r: RunRow): ReconciliationRunDto {
  return {
    id: r.id,
    startedAt: r.startedAt.toISOString(),
    finishedAt: r.finishedAt ? r.finishedAt.toISOString() : null,
    trigger: r.trigger,
    triggeredBy: r.triggeredBy,
    status: r.status,
    escrowBalance: r.escrowBalance ? r.escrowBalance.toFixed(2) : null,
    claimsTotal: r.claimsTotal ? r.claimsTotal.toFixed(2) : null,
    drift: r.drift ? r.drift.toFixed(2) : null,
    summary: r.summary,
    errorCode: r.errorCode,
  };
}

async function persistReportRun(report: ReconciliationReport, startedAt: Date, trigger: ReconciliationTrigger, triggeredBy: string | null): Promise<RunRow> {
  return prisma.reconciliationRun.create({
    data: {
      startedAt,
      finishedAt: new Date(),
      trigger,
      triggeredBy,
      status: report.balanced ? 'BALANCED' : 'DRIFT',
      escrowBalance: new Prisma.Decimal(report.escrow),
      claimsTotal: new Prisma.Decimal(report.claims),
      drift: new Prisma.Decimal(report.drift),
      summary: buildRunSummary(report),
    },
  });
}

async function persistErrorRun(startedAt: Date, trigger: ReconciliationTrigger, triggeredBy: string | null): Promise<void> {
  try {
    await prisma.reconciliationRun.create({
      data: { startedAt, finishedAt: new Date(), trigger, triggeredBy, status: 'ERROR', summary: {}, errorCode: 'REPORT_FAILED' },
    });
  } catch (recErr) {
    logger.error({ err: (recErr as Error).message }, '[payment-service] reconciliation ERROR run could not be recorded');
  }
}

export class ReconciliationTooSoonError extends Error {
  constructor() {
    super('RECONCILIATION_RUN_TOO_SOON');
  }
}

/**
 * Admin "chạy và lưu". Giới hạn theo từng admin: lần chạy của cùng admin cách chưa tới ADMIN_RUN_MIN_INTERVAL_MS ném ReconciliationTooSoonError (không chạy gì). Báo cáo
 * lỗi thì ghi một lần chạy ERROR (best effort) rồi ném lại; ghi lần chạy lỗi cũng ném (lời gọi này tồn tại để ghi).
 */
export async function runAndRecordAdminReconciliation(adminId: string, now: Date = new Date()): Promise<ReconciliationRunDto> {
  const last = await prisma.reconciliationRun.findFirst({
    where: { trigger: 'ADMIN', triggeredBy: adminId },
    orderBy: { startedAt: 'desc' },
    select: { startedAt: true },
  });
  if (last && now.getTime() - last.startedAt.getTime() < ADMIN_RUN_MIN_INTERVAL_MS) throw new ReconciliationTooSoonError();
  const startedAt = new Date();
  let report: ReconciliationReport;
  try {
    report = await buildReconciliationReport();
  } catch (err) {
    await persistErrorRun(startedAt, 'ADMIN', adminId);
    throw err;
  }
  return toRunDto(await persistReportRun(report, startedAt, 'ADMIN', adminId));
}

/** Các con số mà job so sánh giữa hai lượt. */
export interface RunFingerprint {
  status: string;
  /** Chuỗi thập phân 2 chữ số, hoặc null (ERROR). */
  drift: string | null;
}

/**
 * Luật khử trùng của job (thuần): ghi khi chưa có lần chạy trước, khi status hoặc drift khác lần chạy GẦN NHẤT của bất kỳ trigger nào, hoặc khi lần chạy JOB gần nhất cũ hơn
 * JOB_HEARTBEAT_MS (hoặc chưa có).
 */
export function shouldRecordJobRun(
  current: RunFingerprint,
  latestAny: RunFingerprint | null,
  latestJobStartedAt: Date | null,
  now: Date,
): { record: boolean; reason: 'FIRST' | 'CHANGED' | 'HEARTBEAT' | 'UNCHANGED' } {
  if (!latestAny) return { record: true, reason: 'FIRST' };
  if (latestAny.status !== current.status || latestAny.drift !== current.drift) return { record: true, reason: 'CHANGED' };
  if (!latestJobStartedAt || now.getTime() - latestJobStartedAt.getTime() > JOB_HEARTBEAT_MS) return { record: true, reason: 'HEARTBEAT' };
  return { record: false, reason: 'UNCHANGED' };
}

/** Một lượt của job: kiểm tra sổ cái và chỉ ghi một lần chạy JOB khi có điều mới (xem shouldRecordJobRun). */
export async function recordJobRunIfChanged(now: Date = new Date()): Promise<{ recorded: boolean; reason: string; runId: string | null }> {
  const startedAt = new Date();
  let report: ReconciliationReport | null = null;
  let current: RunFingerprint;
  try {
    report = await buildReconciliationReport();
    current = { status: report.balanced ? 'BALANCED' : 'DRIFT', drift: report.drift };
  } catch (err) {
    logger.error({ err: (err as Error).message }, '[payment-service] reconciliation job report failed');
    current = { status: 'ERROR', drift: null };
  }
  const [latestAny, latestJob] = await Promise.all([
    prisma.reconciliationRun.findFirst({ orderBy: { startedAt: 'desc' }, select: { status: true, drift: true } }),
    prisma.reconciliationRun.findFirst({ where: { trigger: 'JOB' }, orderBy: { startedAt: 'desc' }, select: { startedAt: true } }),
  ]);
  const decision = shouldRecordJobRun(
    current,
    latestAny ? { status: latestAny.status, drift: latestAny.drift ? latestAny.drift.toFixed(2) : null } : null,
    latestJob?.startedAt ?? null,
    now,
  );
  if (!decision.record) return { recorded: false, reason: decision.reason, runId: null };
  if (!report) {
    await persistErrorRun(startedAt, 'JOB', null);
    return { recorded: true, reason: decision.reason, runId: null };
  }
  const row = await persistReportRun(report, startedAt, 'JOB', null);
  return { recorded: true, reason: decision.reason, runId: row.id };
}

const intParam = (min: number, max: number, fallback: number) =>
  z
    .string()
    .regex(/^\d+$/)
    .transform((s) => Number(s))
    .refine((n) => Number.isSafeInteger(n) && n >= min && n <= max)
    .optional()
    .transform((n) => n ?? fallback);

export const reconciliationRunsQuerySchema = z
  .object({
    limit: intParam(1, 100, 20),
    offset: intParam(0, 100000, 0),
    status: z.enum(['BALANCED', 'DRIFT', 'ERROR']).optional(),
  })
  .strict();

export async function listReconciliationRuns(q: z.output<typeof reconciliationRunsQuerySchema>) {
  const where: Prisma.ReconciliationRunWhereInput = q.status ? { status: q.status } : {};
  const [total, rows] = await Promise.all([
    prisma.reconciliationRun.count({ where }),
    prisma.reconciliationRun.findMany({ where, orderBy: [{ startedAt: 'desc' }, { id: 'asc' }], skip: q.offset, take: q.limit }),
  ]);
  const items = rows.map(toRunDto);
  return { total, limit: q.limit, offset: q.offset, hasMore: q.offset + items.length < total, items };
}
