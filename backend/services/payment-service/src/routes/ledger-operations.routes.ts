import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { logger } from '@gym-coach/shared';
import { prisma } from '../repositories/prisma';

/**
 * Tra cứu chỉ đọc các bản ghi idempotency của sổ cái, mount dưới `/internal/ledger-operations` (sau middleware service-secret của router nội bộ; gateway không proxy nó).
 *
 * Nó trả lời một câu cho caller bị mất response hoặc đang đối soát: "payment-service đã làm thao tác với khoá nghiệp vụ này chưa, và kết quả là gì?". Không bao giờ ghi: mọi lần đọc chạy trong transaction
 * READ ONLY, nên bảo đảm đó là của database, không chỉ của file này.
 *
 *   GET  /internal/ledger-operations/:key                  200 {key, kind, transactionId, result, createdAt, fingerprinted, obligation?} | 404
 *   POST /internal/ledger-operations/lookup  {keys[<=100]} 200 {operations[], missing[]}
 *
 * `obligation` ({id, status, owed, paid, unpaid}) có khi kết quả đã lưu của thao tác nêu một `obligationId`: trạng thái SỐNG của nghĩa vụ chưa trả (OPEN / RESOLVED / WAIVED), để caller hiển thị cho client số tiền đã hoàn
 * phân biệt được phần thiếu còn mở với phần mà người có thẩm quyền đã xử lý. Response dạng danh sách không mang nó.
 *   GET  /internal/ledger-operations?prefix&since&cursor&limit<=200   200 {operations[], nextCursor}
 */
const router = Router();

const MAX_LOOKUP_KEYS = 100;
const MAX_PAGE = 200;

/** Tiền tố khoá nghiệp vụ -> loại thao tác, cho các dòng ghi trước khi có cột `kind`. */
const KIND_BY_PREFIX: Record<string, string> = {
  SESSION_RELEASE: 'RELEASE_SESSION',
  PT_NO_SHOW: 'NO_SHOW',
  PT_LATE_ARRIVAL: 'LATE_ARRIVAL',
  CONTRACT_TERMINATE: 'TERMINATE',
  UNRESOLVED_SESSION: 'RESOLVE_UNRESOLVED',
  HOLDBACK_RELEASE: 'RELEASE_HOLDBACK',
  CONTRACT_UNACTIVATED_REFUND: 'UNACTIVATED_REFUND',
  MEMBERSHIP_REFERRAL: 'MEMBERSHIP_REFERRAL',
  REFERRAL_CLAWBACK: 'REFERRAL_CLAWBACK',
  MEMBERSHIP_RELEASE: 'MEMBERSHIP_RELEASE',
  PERSONALIZED_RELEASE: 'PERSONALIZED_RELEASE',
  PERSONALIZED_REFUND: 'PERSONALIZED_REFUND',
  WITHDRAWAL: 'WITHDRAWAL',
  WITHDRAWAL_LOCK: 'WITHDRAWAL_LOCK',
  WITHDRAWAL_UNLOCK: 'WITHDRAWAL_UNLOCK',
};

type Row = {
  key: string;
  kind: string | null;
  transactionId: string | null;
  result: unknown;
  createdAt: Date;
  requestFingerprint: string | null;
};

/** `resolvedNote` / `resolvedAt` là bản sao CHỈ ĐỌC của contract_unpaid_obligations.resolved_note / resolved_at (lý do nghĩa vụ bị waive / giải quyết cách khác). Null khi chưa giải quyết. */
type ObligationView = { id: string; status: string; owed: string; paid: string; unpaid: string; resolvedNote: string | null; resolvedAt: string | null };

function present(r: Row, obligations?: Map<string, ObligationView>) {
  const prefix = r.key.split(':')[0];
  const obligationId = (r.result as { obligationId?: unknown } | null)?.obligationId;
  const obligation = typeof obligationId === 'string' ? obligations?.get(obligationId) : undefined;
  return {
    key: r.key,
    kind: r.kind ?? KIND_BY_PREFIX[prefix] ?? null,
    transactionId: r.transactionId,
    result: r.result,
    createdAt: r.createdAt.toISOString(),
    fingerprinted: r.requestFingerprint !== null,
    ...(obligation ? { obligation } : {}),
  };
}

type ReadTx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

/** Trạng thái sống của các nghĩa vụ mà kết quả của các dòng được cho trỏ tới (một truy vấn, cùng transaction READ ONLY). */
async function obligationsOf(tx: ReadTx, rows: Row[]): Promise<Map<string, ObligationView>> {
  const ids = [...new Set(rows.map((r) => (r.result as { obligationId?: unknown } | null)?.obligationId).filter((v): v is string => typeof v === 'string'))];
  if (ids.length === 0) return new Map();
  const found = await tx.contractUnpaidObligation.findMany({ where: { id: { in: ids } } });
  return new Map(
    found.map((o) => [o.id, { id: o.id, status: o.status, owed: o.owed.toFixed(2), paid: o.paid.toFixed(2), unpaid: o.unpaid.toFixed(2), resolvedNote: o.resolvedNote ?? null, resolvedAt: o.resolvedAt ? o.resolvedAt.toISOString() : null }]),
  );
}

/** Chạy `fn` trong transaction READ ONLY: mọi lần ghi thử bên trong bị Postgres từ chối. */
async function readOnly<T>(fn: (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0]) => Promise<T>): Promise<T> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
    return fn(tx);
  });
}

const lookupSchema = z.object({ keys: z.array(z.string().min(1).max(300)).min(1).max(MAX_LOOKUP_KEYS) });

router.post('/lookup', async (req: Request, res: Response) => {
  const parsed = lookupSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten() } });
  }
  const keys = [...new Set(parsed.data.keys)];
  try {
    const { rows, obligations } = await readOnly(async (tx) => {
      const rows = await tx.ledgerOperation.findMany({ where: { key: { in: keys } } });
      return { rows, obligations: await obligationsOf(tx, rows) };
    });
    const found = new Set(rows.map((r) => r.key));
    logger.info(`[LedgerLookup] ${keys.length} key(s) asked, ${rows.length} found`);
    return res.json({
      success: true,
      data: { operations: rows.map((r) => present(r, obligations)), missing: keys.filter((k) => !found.has(k)) },
    });
  } catch (err) {
    logger.error({ error: 'ledger-operations lookup failed', message: (err as Error).message });
    return res.status(500).json({ success: false, error: { code: 'LOOKUP_FAILED' } });
  }
});

const listSchema = z.object({
  prefix: z.string().max(300).optional(),
  since: z.string().datetime().optional(),
  cursor: z.string().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_PAGE).default(50),
});

router.get('/', async (req: Request, res: Response) => {
  const parsed = listSchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten() } });
  }
  const { prefix, since, cursor, limit } = parsed.data;
  try {
    const rows = await readOnly((tx) =>
      tx.ledgerOperation.findMany({
        where: {
          ...(prefix ? { key: { startsWith: prefix } } : {}),
          ...(since ? { createdAt: { gte: new Date(since) } } : {}),
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: limit + 1,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      }),
    );
    const page = rows.slice(0, limit);
    logger.info(`[LedgerLookup] list prefix=${prefix ?? '*'} returned ${page.length}`);
    return res.json({
      success: true,
      data: { operations: page.map((r) => present(r)), nextCursor: rows.length > limit ? (rows[limit - 1] as unknown as { id: string }).id : null },
    });
  } catch (err) {
    logger.error({ error: 'ledger-operations list failed', message: (err as Error).message });
    return res.status(500).json({ success: false, error: { code: 'LOOKUP_FAILED' } });
  }
});

router.get('/:key', async (req: Request, res: Response) => {
  try {
    const { row, obligations } = await readOnly(async (tx) => {
      const row = await tx.ledgerOperation.findUnique({ where: { key: req.params.key } });
      return { row, obligations: row ? await obligationsOf(tx, [row]) : undefined };
    });
    if (!row) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND' } });
    logger.info('[LedgerLookup] 1 key asked, 1 found');
    return res.json({ success: true, data: present(row, obligations) });
  } catch (err) {
    logger.error({ error: 'ledger-operations get failed', message: (err as Error).message });
    return res.status(500).json({ success: false, error: { code: 'LOOKUP_FAILED' } });
  }
});

export default router;
