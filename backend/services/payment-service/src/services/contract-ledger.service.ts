import { logger } from '@gym-coach/shared';
import { Prisma } from '../generated/prisma';
import { prisma } from '../repositories/prisma';
import {
  assertHoldbackRateValid,
  computeLateArrivalCompensation,
  computeNoShowCompensation,
  computeSessionRelease,
  computeTermination,
  holdbackTarget,
  splitReleaseWithHoldback,
  splitThreeWays,
  type RateTable,
  type TerminationReason,
  ZERO,
} from './contract-money';
import { pendingForTransaction, walletService, type LedgerOps } from './wallet.service';
import { withIdempotentLedgerOp } from './ledger-idempotency';
import {
  assertRequestMatchesTransaction,
  contractOpMeta,
  RequestDoesNotMatchTransactionError,
} from './contract-request-guard';
import { lateOpenSettlementEnabled } from './late-open-settlement-flag';

/**
 * Di chuyển tiền theo các công thức của hợp đồng.
 *
 * Phân vai: contract-money.ts quyết định số tiền và chứng minh chúng cân đối, file này ghi chúng vào sổ cái.
 * Mỗi hàm ở đây chạy trong một DB transaction đã khoá ví, nên một lần chia tiền hoặc vào đủ hoặc không vào gì.
 *
 * Chiều đi của tiền:
 *   payment  → ESCROW tăng P; PENDING của mỗi bên tăng rate × P
 *   release  → PENDING của một bên giảm, AVAILABLE của bên đó tăng (ESCROW không đổi: tiền vẫn đang được giữ)
 *   payout   → AVAILABLE của một bên giảm và ESCROW giảm (tiền mặt thật sự rời hệ thống)
 *   refund   → PENDING của một bên giảm, AVAILABLE của client tăng (ESCROW không đổi)
 *
 * ESCROW chỉ đổi khi tiền thật sự vào hoặc ra khỏi nền tảng. Dịch chuyển giữa các bucket và giữa các bên chỉ
 * là phân bổ lại cùng một khoản tiền đang giữ, nên bất biến đối soát vẫn đúng sau mọi thao tác này.
 */

export interface ContractParties {
  ptUserId: string;
  gymId?: string | null;
  clientUserId: string;
}

interface ResolvedWallets {
  escrowId: string;
  revenueId: string;
  ptId: string;
  gymId: string | null;
  clientId: string;
  all: string[];
}

async function resolveWallets(parties: ContractParties): Promise<ResolvedWallets> {
  const [escrow, revenue, pt, client] = await Promise.all([
    walletService.getEscrowWallet(),
    walletService.getRevenueWallet(),
    walletService.getOrCreateWallet('PT', parties.ptUserId),
    walletService.getOrCreateWallet('CLIENT', parties.clientUserId),
  ]);
  const gym = parties.gymId ? await walletService.getOrCreateWallet('GYM', parties.gymId) : null;

  const all = [escrow.id, revenue.id, pt.id, client.id];
  if (gym) all.push(gym.id);
  return {
    escrowId: escrow.id,
    revenueId: revenue.id,
    ptId: pt.id,
    gymId: gym?.id ?? null,
    clientId: client.id,
    all,
  };
}

/**
 * Một hợp đồng còn bao nhiêu PENDING trong một ví, tuyệt đối không phải bucket gộp chung của ví.
 *
 * PT, gym và tài khoản REVENUE của nền tảng mỗi bên chỉ có MỘT ví, và bucket pending của nó giữ tiền chưa kiếm
 * được của mọi hợp đồng bên đó đang chạy (gym còn thêm các membership, PT còn thêm hoa hồng giới thiệu).
 * `ops.balance(walletId, 'PENDING')` là cả cái hũ. Coi nó là "pending của hợp đồng này" từng khiến việc
 * chấm dứt một hợp đồng rút luôn tiền của các hợp đồng bên cạnh rồi ghi vào REVENUE như "phần bị mất".
 *
 * Mọi lời gọi sổ cái của một hợp đồng chạy dưới id giao dịch thanh toán riêng của hợp đồng đó (withWallets
 * đóng dấu lên mỗi dòng), nên pending của hợp đồng là tổng ròng các dòng PENDING mang id đó, cùng cách
 * membership-ledger.service.ts suy ra.
 *
 * Kết quả được kẹp vào [0, số ví thật sự đang giữ]. Trên DB đã từng chạy kiểu rút pending gộp cũ, các dòng của
 * hợp đồng đã chấm dứt cộng lại ÂM (nó debit pending của hàng xóm dưới id của nó) và của hàng xóm có thể cộng
 * lại NHIỀU HƠN số ví còn giữ. Coi trường hợp đầu là 0 và chặn trường hợp sau ở số dư bucket thì không bao giờ
 * đẩy bucket xuống dưới 0 hay đưa cho hợp đồng số tiền ví không có; phần hợp đồng còn thiếu sẽ hiện ra qua các
 * đường xử lý thiếu tiền mà caller nào cũng đã có.
 */
export async function ownPending(ops: LedgerOps, walletId: string, transactionId: string): Promise<Prisma.Decimal> {
  const own = await pendingForTransaction(ops, walletId, transactionId);
  const held = ops.balance(walletId, 'PENDING');
  if (own.lessThanOrEqualTo(0)) return ZERO;
  return own.lessThan(held) ? own : held;
}

// ── Nghĩa vụ chưa trả ────────────────────────────────────────────────────────

export type ObligationKind = 'NO_SHOW' | 'LATE_ARRIVAL' | 'REFUND_SHORT' | 'OVER_RELEASED' | 'APPEAL_AWARD' | 'GYM_DEBT';

/**
 * Ghi bản ghi bền vững về phần mà một bước do lỗi của PT không trả nổi từ CHÍNH TIỀN CỦA HỢP ĐỒNG. Đó là
 * nghĩa vụ chưa trả với client (hoặc, với OVER_RELEASED, một sự cố cho admin) và không gì khác: không tạo
 * PartnerReceivable, không để nền tảng ứng trước, không rút từ bất kỳ số dư gộp nào.
 *
 * Luôn gọi bên trong withIdempotentLedgerOp, tức cùng DB transaction với các dòng sổ cái và chỉ ở lần chạy
 * đầu của thao tác, nên retry chỉ phát lại kết quả đã lưu và không thể tạo dòng thứ hai (khoá UNIQUE là chốt
 * cuối). `key` là khoá idempotency của thao tác; dòng thứ hai của cùng thao tác (OVER_RELEASED) thêm
 * `#<kind>:<party>`.
 */
export async function recordObligation(
  ops: LedgerOps,
  o: {
    key: string;
    transactionId: string;
    contractRef: string;
    kind: ObligationKind;
    party: 'CLIENT' | 'PT' | 'GYM' | 'PLATFORM';
    owed: Prisma.Decimal;
    paid: Prisma.Decimal;
    /** Lý do bằng lời (trường hợp đi trễ chỉ ghi nhận, không trả). */
    reason?: string;
  },
): Promise<string> {
  const unpaid = o.owed.minus(o.paid);
  const row = await ops.tx.contractUnpaidObligation.create({
    data: {
      key: o.key,
      transactionId: o.transactionId,
      contractRef: o.contractRef,
      kind: o.kind,
      party: o.party,
      owed: o.owed,
      paid: o.paid,
      unpaid,
      ...(o.reason ? { reason: o.reason } : {}),
    },
  });
  logger.warn(
    `[ContractLedger] ${o.contractRef}: ${o.kind} obligation ${row.id} — owed ${o.owed.toFixed(2)}, paid ${o.paid.toFixed(2)}, unpaid ${unpaid.toFixed(2)} (${o.party}); no pooled balance touched, nothing fronted`,
  );
  return row.id;
}

/**
 * Rào chắn cho phiên chưa phân xử. Khi một lần chấm dứt để lại các buổi chưa phân xử, giá trị của chúng nằm trong
 * pending của ba bên cho hợp đồng, và CHỈ resolveUnresolvedSession được tiêu nó. Một release hay bồi thường
 * đến muộn (lời gọi payment-service chậm hơn timeout của caller) không được ăn vào phần dự trữ đó. Phần dự trữ
 * suy từ chính các dòng marker mà resolveUnresolvedSession dùng: (số đã giữ − số đã phân xử) × phần chia của
 * một buổi, nên bằng 0 với mọi hợp đồng chưa từng kết thúc với buổi chưa phân xử và với hợp đồng đã phân xử hết.
 */
async function unresolvedReserve(
  ops: LedgerOps,
  revenueWalletId: string,
  transactionId: string,
  rel: { pt: Prisma.Decimal; gym: Prisma.Decimal; platform: Prisma.Decimal },
): Promise<{ pt: Prisma.Decimal; gym: Prisma.Decimal; platform: Prisma.Decimal }> {
  const none = { pt: ZERO, gym: ZERO, platform: ZERO };
  const markerWhere = { walletId: revenueWalletId, transactionId, bucket: 'PENDING' as const };
  const held = await ops.tx.walletLedgerEntry.findFirst({
    where: { ...markerWhere, description: { contains: UNRESOLVED_HELD_MARKER } },
    select: { description: true },
  });
  if (!held?.description) return none;
  const opened = Number(held.description.split(UNRESOLVED_HELD_MARKER).pop());
  if (!Number.isInteger(opened) || opened <= 0) return none;
  const resolved = await ops.tx.walletLedgerEntry.count({
    where: { ...markerWhere, description: { contains: UNRESOLVED_RESOLVED_MARKER } },
  });
  const remaining = Math.max(0, opened - resolved);
  if (remaining === 0) return none;
  return { pt: rel.pt.mul(remaining), gym: rel.gym.mul(remaining), platform: rel.platform.mul(remaining) };
}

// ── Bồi thường đi trễ được trừ vào giá trị CỦA CHÍNH buổi đó ───────────────────

const LATE_ARRIVAL_KEY_PREFIX = 'PT_LATE_ARRIVAL:';

/** `SESSION_RELEASE:<x>` / `UNRESOLVED_SESSION:<x>` -> `PT_LATE_ARRIVAL:<x>`: cùng một buổi, qua khoá mà mọi caller đã dùng. */
function lateArrivalKeyFor(opKey: string): string | null {
  for (const prefix of ['SESSION_RELEASE:', 'UNRESOLVED_SESSION:']) {
    if (opKey.startsWith(prefix)) return LATE_ARRIVAL_KEY_PREFIX + opKey.slice(prefix.length);
  }
  return null;
}

type PartyAmounts = { pt: Prisma.Decimal; gym: Prisma.Decimal; platform: Prisma.Decimal };
const NO_AMOUNTS = (): PartyAmounts => ({ pt: ZERO, gym: ZERO, platform: ZERO });

function chargedOf(result: unknown): PartyAmounts | null {
  const c = (result as { charged?: Record<string, string> } | null)?.charged;
  if (!c) return null;
  return { pt: new Prisma.Decimal(c.pt ?? 0), gym: new Prisma.Decimal(c.gym ?? 0), platform: new Prisma.Decimal(c.platform ?? 0) };
}

function deductedOf(result: unknown): PartyAmounts | null {
  const c = (result as { lateArrivalDeducted?: Record<string, string> } | null)?.lateArrivalDeducted;
  if (!c) return null;
  return { pt: new Prisma.Decimal(c.pt ?? 0), gym: new Prisma.Decimal(c.gym ?? 0), platform: new Prisma.Decimal(c.platform ?? 0) };
}

type LedgerOpReader = { ledgerOperation: LedgerOps['tx']['ledgerOperation'] };

interface LateCoverage {
  /** Khoản ledger đã tính cho các bên (và ghi có cho client) vì đi trễ. */
  charged: PartyAmounts;
  /** Phần của L vẫn còn là nghĩa vụ với client (không phải WAIVED), chia theo tỷ lệ của hợp đồng. */
  open: PartyAmounts;
  chargedTotal: Prisma.Decimal;
  openTotal: Prisma.Decimal;
}

/**
 * Tổng hợp của sổ cái về khoản bồi thường đi trễ L của một buổi thuộc giao dịch NÀY, hoặc null nếu không có:
 * những gì đã tính cho các bên (kết quả đã lưu của `PT_LATE_ARRIVAL:<session>`) CỘNG phần còn nợ client dưới dạng
 * nghĩa vụ (owed - paid của nghĩa vụ cùng khoá, chia theo tỷ lệ hợp đồng), trừ khi nghĩa vụ đó đã WAIVED.
 * Release / phân xử trừ TOÀN BỘ số này, nên tiền của chính buổi đó không bao giờ trả các bên nhiều hơn V - L,
 * dù L đã trả bằng tiền hay còn MỞ.
 * Hiện hàm này chỉ phục vụ no-show kiểu chỉ-ghi-nhận (recordCompensationObligation); L còn mở được trả cho client
 * bởi {@link settleLateOpen} ngay trong lần settle của buổi đó, nên không còn giữ lại gì cho nó nữa.
 */
async function lateCoverage(ops: LedgerOps, transactionId: string, lateKey: string, rates: RateTable): Promise<LateCoverage | null> {
  const row = await ops.tx.ledgerOperation.findUnique({ where: { key: lateKey } });
  if (!row || row.kind !== 'LATE_ARRIVAL' || row.transactionId !== transactionId) return null;
  const charged = chargedOf(row.result);
  if (!charged) return null;
  const ob = await ops.tx.contractUnpaidObligation.findUnique({ where: { key: lateKey } });
  let open: PartyAmounts = NO_AMOUNTS();
  if (ob && ob.transactionId === transactionId && ob.status !== 'WAIVED') {
    const remainder = ob.owed.minus(ob.paid);
    if (remainder.greaterThan(0)) open = splitThreeWays(remainder, rates);
  }
  const sum = (a: PartyAmounts) => a.pt.plus(a.gym).plus(a.platform);
  return { charged, open, chargedTotal: sum(charged), openTotal: sum(open) };
}

/** Những gì đã có trên sổ cho một buổi dưới các khoá settle nó, để bước đi-trễ / no-show đến sau nhìn thấy được (chỉ trong cùng giao dịch). */
async function sessionMoneyOps(ops: LedgerOps, transactionId: string, sessionId: string) {
  const find = async (key: string, kind: string) => {
    const row = await ops.tx.ledgerOperation.findUnique({ where: { key } });
    return row && row.kind === kind && row.transactionId === transactionId ? row : null;
  };
  return {
    noShow: await find(`PT_NO_SHOW:${sessionId}`, 'NO_SHOW'),
    released: await find(`SESSION_RELEASE:${sessionId}`, 'RELEASE_SESSION'),
    resolved: await find(`UNRESOLVED_SESSION:${sessionId}`, 'RESOLVE_UNRESOLVED'),
  };
}

const sessionIdOfKey = (key: string, prefix: string): string | null => (key.startsWith(prefix) && key.length > prefix.length ? key.slice(prefix.length) : null);

// ── Nghĩa vụ đi trễ còn MỞ của một buổi được trả NGAY TRONG lần settle của buổi đó ──

/**
 * Lần settle của một buổi có nghĩa vụ `PT_LATE_ARRIVAL:<session>` mà sổ cái không tự xử lý được (caller không gửi
 * cờ đã xác minh, đang có khoản trả ngoài sổ cái mở hoặc đã xong, nghĩa vụ đang được xem xét ...). Ném TRƯỚC khi
 * ghi bất kỳ dòng nào: cả thao tác thất bại, không lưu kết quả thành công, caller giữ bước ở PENDING / chuyển cho
 * người xử lý (409, mã ổn định).
 */
export class LateOpenReconciliationError extends Error {
  readonly status = 409;
  constructor(
    readonly code: 'LATE_OPEN_NEEDS_RECONCILIATION' | 'LATE_OPEN_FLAG_REQUIRED',
    message: string,
    readonly details: { obligationId?: string; status?: string; reason: string },
  ) {
    super(message);
  }
}

interface LateOpenOutcome {
  /** Buổi này có bồi thường đi trễ trên sổ (đã trả và / hoặc còn là nghĩa vụ). */
  hasL: boolean;
  /** Các bên của buổi bị trừ bao nhiêu: đã tính trước đó + trả lần này + phần VẪN còn nợ (null = không có L). */
  deduction: PartyAmounts | null;
  /** đã tính trước đó bởi bước đi-trễ thật (tiền mặt cho client) */
  chargedTotal: Prisma.Decimal;
  /** còn nợ client TRƯỚC bước này (0 khi WAIVED / không có) */
  openBefore: Prisma.Decimal;
  /** trả cho client bởi bước NÀY, từ pending của chính buổi đó */
  paidNow: PartyAmounts;
  paidNowTotal: Prisma.Decimal;
  info?: { amount: string; obligationId: string; fromStatus: string; toStatus: string };
}
const noLateOpen = (): LateOpenOutcome => ({ hasL: false, deduction: null, chargedTotal: ZERO, openBefore: ZERO, paidNow: NO_AMOUNTS(), paidNowTotal: ZERO });
const sumAmounts = (a: PartyAmounts) => a.pt.plus(a.gym).plus(a.platform);
const addAmounts = (a: PartyAmounts, b: PartyAmounts): PartyAmounts => ({ pt: a.pt.plus(b.pt), gym: a.gym.plus(b.gym), platform: a.platform.plus(b.platform) });

/**
 * Trả phần MỞ của bồi thường đi trễ L của buổi cho client, từ TIỀN CỦA CHÍNH BUỔI ĐÓ, bên trong thao tác của buổi
 * (release / resolve / no-show), dưới các khoá ví mà thao tác đã giữ và khoá dòng trên nghĩa vụ (các bước
 * approve / verify / waive của FH-8 lấy cùng khoá này).
 *
 *   amount = min(còn nợ, giá trị buổi - phần L đã tính, pending riêng của hợp đồng (theo từng bên, tỷ lệ đã đóng băng, trừ phần dự trữ chưa phân xử))
 *
 * Các bên bị debit PENDING, client được ghi có bằng các dòng wallet_ledger_entries thật, obligation.paid / unpaid
 * đổi trong cùng transaction và một event SETTLE_VIA_LEDGER (chỉ thêm, actor = khoá thao tác) ghi thao tác nào
 * trả bao nhiêu. Trả đủ -> status PAID_VIA_LEDGER (nơi DUY NHẤT ghi giá trị này); chưa đủ (pending riêng thiếu)
 * -> giữ OPEN với `paid` lớn hơn. Không giả gì cả: không có tiền thì không PAID.
 *
 * Từ chối (LateOpenReconciliationError, không ghi gì): `settleLateOpen` không được gửi trong khi L đang MỞ;
 * nghĩa vụ đang UNDER_REVIEW / APPROVED_FOR_PAYMENT / AWAITING_EVIDENCE / PAID_VERIFIED / RESOLVED_OTHER /
 * PAID_EXTERNALLY / RESOLVED, hoặc OPEN nhưng đã có tiền xác minh hay khoản trả ngoài sổ cái đang mở.
 * WAIVED: không trả và không trừ gì (các bên nhận cả giá trị buổi).
 */
async function settleLateOpen(
  ops: LedgerOps,
  p: {
    transactionId: string;
    wallets: ResolvedWallets;
    rates: RateTable;
    opKey: string;
    lateKey: string | null;
    flag: boolean;
    sessionLimit: Prisma.Decimal;
    reserve: PartyAmounts;
    label: string;
    /** true chỉ với resolveUnresolvedSession: bước duy nhất của buổi được phép chạy hợp lệ sau khi hợp đồng đã kết thúc. */
    afterEndingOk?: boolean;
  },
): Promise<LateOpenOutcome> {
  if (!p.lateKey) return noLateOpen();
  const lateOp = await ops.tx.ledgerOperation.findUnique({ where: { key: p.lateKey } });
  if (!lateOp || lateOp.kind !== 'LATE_ARRIVAL' || lateOp.transactionId !== p.transactionId) return noLateOpen();
  const charged = chargedOf(lateOp.result);
  if (!charged) return noLateOpen();
  const chargedTotal = sumAmounts(charged);
  const base = { hasL: true, chargedTotal, paidNow: NO_AMOUNTS(), paidNowTotal: ZERO };

  const rows = await ops.tx.$queryRaw<Array<{ id: string; status: string; owed: unknown; paid: unknown; unpaid: unknown; verified_paid: unknown; transaction_id: string }>>(
    Prisma.sql`SELECT id, status::text AS status, owed, paid, unpaid, verified_paid, transaction_id FROM contract_unpaid_obligations WHERE key = ${p.lateKey} FOR UPDATE`,
  );
  const row = rows[0];
  if (!row || row.transaction_id !== p.transactionId) {
    // L đã trả đủ bằng tiền mặt (không có nghĩa vụ): buổi chỉ bị trừ phần đã tính.
    return { ...base, openBefore: ZERO, deduction: charged };
  }
  const D = (v: unknown) => new Prisma.Decimal(String(v));
  const paid = D(row.paid);
  const unpaid = D(row.unpaid);
  const verifiedPaid = D(row.verified_paid);
  const refuse = (code: 'LATE_OPEN_NEEDS_RECONCILIATION' | 'LATE_OPEN_FLAG_REQUIRED', reason: string): never => {
    throw new LateOpenReconciliationError(code, `${reason} (obligation ${row.id}, status ${row.status})`, { obligationId: row.id, status: row.status, reason });
  };

  if (row.status === 'WAIVED') return { ...base, openBefore: ZERO, deduction: charged };
  if (row.status === 'PAID_VIA_LEDGER') {
    // Đã được trả bằng một dòng sổ cái của CHÍNH hợp đồng này (thao tác trước đó): buổi bị trừ mọi thứ đã trả.
    return { ...base, openBefore: ZERO, deduction: addAmounts(charged, paid.greaterThan(chargedTotal) ? splitThreeWays(paid.minus(chargedTotal), p.rates) : NO_AMOUNTS()) };
  }
  if (row.status !== 'OPEN') {
    return refuse('LATE_OPEN_NEEDS_RECONCILIATION', `the late-arrival obligation is ${row.status}: a person must reconcile it before this session can be settled`);
  }
  const openPayments = await ops.tx.contractUnpaidObligationPayment.count({ where: { obligationId: row.id, status: { in: ['APPROVED', 'EVIDENCE_SUBMITTED'] } } });
  if (openPayments > 0 || verifiedPaid.greaterThan(0)) {
    return refuse('LATE_OPEN_NEEDS_RECONCILIATION', 'an outside-the-ledger payment is open or verified for the late-arrival obligation: a person must reconcile it first');
  }
  if (unpaid.lessThanOrEqualTo(0)) return { ...base, openBefore: ZERO, deduction: charged };
  // Chặn release: release / no-show của một buổi KHÔNG bị giữ lại bởi lần kết thúc thì không được vào sổ cái sau khi lần kết thúc
  // đã ghi với một L còn MỞ cần trả: tiền của nó đã bị rút lúc kết thúc. Phân xử một buổi ĐÃ giữ là bước duy nhất được chạy sau khi kết thúc (nó tiêu giá trị đã giữ).
  if (!p.afterEndingOk && (await contractEndingRecorded(ops, p.transactionId))) {
    return refuse('LATE_OPEN_NEEDS_RECONCILIATION', 'the contract has already ended and this session was not held by the ending: its late-arrival obligation stays OPEN for a person to reconcile');
  }
  if (!p.flag) {
    return refuse('LATE_OPEN_FLAG_REQUIRED', 'the late-arrival obligation is OPEN but the caller did not confirm the late arrival is verified (settleLateOpen)');
  }
  // RANH GIỚI CỨNG (chỗ duy nhất tiền của L đang MỞ được di chuyển): `settleLateOpen: true` là boolean trong body mà caller nào của
  // route nội bộ cũng gửi được, nên sổ cái còn hỏi công tắc fail-closed riêng (late-open-settlement-flag.ts). Cùng mã lỗi như trên để caller đỗ bước lại giống như khi thiếu cờ.
  if (!lateOpenSettlementEnabled()) {
    return refuse('LATE_OPEN_FLAG_REQUIRED', 'settlement of an OPEN late-arrival obligation out of the session is disabled (DISPUTE_CASE_LATE_OPEN_RECONCILIATION_ENABLED is not effective); the obligation stays OPEN for a person to reconcile');
  }

  const want = Prisma.Decimal.min(unpaid, Prisma.Decimal.max(p.sessionLimit.minus(chargedTotal), ZERO));
  const share = splitThreeWays(want, p.rates);
  const paidNow = NO_AMOUNTS();
  const walletOf = { pt: p.wallets.ptId, gym: p.wallets.gymId, platform: p.wallets.revenueId } as const;
  for (const key of ['pt', 'gym', 'platform'] as const) {
    const walletId = walletOf[key];
    if (!walletId || share[key].lessThanOrEqualTo(0)) continue;
    const own = (await ownPending(ops, walletId, p.transactionId)).minus(p.reserve[key]);
    const room = own.greaterThan(0) ? own : ZERO;
    const take = room.lessThan(share[key]) ? room : share[key];
    if (take.greaterThan(0)) {
      await ops.debit(walletId, take, `${p.label} — late-arrival compensation paid from the session's own money`, 'PENDING');
      paidNow[key] = take;
    }
  }
  const paidNowTotal = sumAmounts(paidNow);
  const stillOwed = unpaid.minus(paidNowTotal);
  const fromStatus = row.status;
  let toStatus = fromStatus;
  if (paidNowTotal.greaterThan(0)) {
    await ops.credit(p.wallets.clientId, paidNowTotal, `${p.label} — compensation for the PT's late arrival (obligation settled from the session)`);
    toStatus = stillOwed.lessThanOrEqualTo(0) ? 'PAID_VIA_LEDGER' : 'OPEN';
    await ops.tx.contractUnpaidObligation.update({
      where: { id: row.id },
      data: {
        paid: paid.plus(paidNowTotal),
        unpaid: stillOwed,
        ...(toStatus === 'PAID_VIA_LEDGER' ? { status: 'PAID_VIA_LEDGER', resolvedAt: new Date(), resolvedBy: p.opKey, resolvedNote: 'Paid to the client by a ledger entry inside the settlement of the session' } : {}),
      },
    });
    await ops.tx.contractUnpaidObligationEvent.create({
      data: {
        obligationId: row.id,
        action: 'SETTLE_VIA_LEDGER',
        note: `Paid ${paidNowTotal.toFixed(2)} to the client from the session's own pending inside ${p.opKey}`,
        actor: p.opKey,
        approvalRef: p.opKey,
        idempotencyKey: `SETTLE_VIA_LEDGER:${p.opKey}`,
        fromStatus: fromStatus as any,
        toStatus: toStatus as any,
        unpaid,
        paidAmount: paidNowTotal,
        unpaidAfter: stillOwed,
      },
    });
  }
  return {
    ...base,
    openBefore: unpaid,
    paidNow,
    paidNowTotal,
    deduction: addAmounts(addAmounts(charged, paidNow), stillOwed.greaterThan(0) ? splitThreeWays(stillOwed, p.rates) : NO_AMOUNTS()),
    info: { amount: paidNowTotal.toFixed(2), obligationId: row.id, fromStatus, toStatus },
  };
}

/**
 * Các khoản bồi thường đi trễ của một hợp đồng, chia theo cách phép tính chấm dứt cần:
 * các buổi đã settle (release / phân xử) KÈM khoản trừ (kết quả release của chúng ghi vậy), và
 * `unresolvedCount` khoản bồi thường mở đầu tiên mà buổi chưa có release / phân xử, tức các buổi mà lần kết thúc đang giữ. Khoản mở nào
 * thừa ra không quy được cho buổi đang giữ nào và để yên (nó đã được trả từ pending chung của hợp đồng như trước).
 * Khoản bồi thường mà buổi của nó đã release KHÔNG kèm khoản trừ (nó đến sau release) cũng để yên.
 */
export async function loadLateArrivalDeductions(
  db: LedgerOpReader,
  transactionId: string,
  unresolvedCount: number,
  /**
   * Id các buổi mà lần kết thúc đang giữ, nếu caller biết. Khi đó một khoản bồi thường đi trễ chỉ được quy cho buổi ĐANG GIỮ nếu id buổi
   * của nó nằm trong danh sách. Không có thì dùng cách cũ "N khoản đầu chưa có settle" (một con số không phân biệt được buổi đang
   * giữ với, chẳng hạn, buổi đã huỷ có đi trễ).
   */
  unresolvedSessionIds?: readonly string[],
): Promise<{ settled: PartyAmounts; open: PartyAmounts }> {
  const settled = NO_AMOUNTS();
  const open = NO_AMOUNTS();
  const lateOps = await db.ledgerOperation.findMany({ where: { transactionId, kind: 'LATE_ARRIVAL' }, orderBy: { createdAt: 'asc' } });
  const heldIds = unresolvedSessionIds ? new Set(unresolvedSessionIds) : null;
  let openTaken = 0;
  for (const late of lateOps) {
    const charged = chargedOf(late.result);
    if (!charged) continue;
    const suffix = late.key.startsWith(LATE_ARRIVAL_KEY_PREFIX) ? late.key.slice(LATE_ARRIVAL_KEY_PREFIX.length) : null;
    if (suffix === null) continue;
    // Buổi đã settle bằng PT no-show là XONG: khoản đi trễ của nó nằm trong V của no-show (đã ra khỏi hũ các bên dưới dạng compensationCash)
    // và không quy cho ai, đặc biệt không quy cho buổi khác đang giữ.
    const noShow = await db.ledgerOperation.findUnique({ where: { key: `PT_NO_SHOW:${suffix}` } });
    if (noShow && noShow.kind === 'NO_SHOW' && noShow.transactionId === transactionId) continue;
    const done =
      (await db.ledgerOperation.findUnique({ where: { key: `SESSION_RELEASE:${suffix}` } })) ??
      (await db.ledgerOperation.findUnique({ where: { key: `UNRESOLVED_SESSION:${suffix}` } }));
    if (done) {
      // Buổi đã settle: lấy đúng phần release / phân xử THỰC SỰ đã trừ, kể cả khi khoản đi trễ không tính gì (nghĩa vụ trả từ buổi hoặc
      // còn nợ). Buổi settle trước khi có cơ chế này (không có `lateArrivalDeducted`) coi như chưa trừ gì và để yên.
      const deducted = deductedOf(done.result);
      if (deducted) {
        settled.pt = settled.pt.plus(deducted.pt);
        settled.gym = settled.gym.plus(deducted.gym);
        settled.platform = settled.platform.plus(deducted.platform);
      }
      continue;
    }
    // Buổi còn chờ settle (đang giữ lúc kết thúc): chỉ phần ĐÃ tính cho client mới rời khỏi giá trị của nó. Khoản đi trễ chưa tính gì thì giá trị
    // giữ nguyên toàn bộ và được trả từ giá trị đó khi buổi được phân xử.
    if (sumAmounts(charged).lessThanOrEqualTo(0)) continue;
    if (heldIds ? !heldIds.has(suffix) : openTaken >= unresolvedCount) continue;
    openTaken++;
    open.pt = open.pt.plus(charged.pt);
    open.gym = open.gym.plus(charged.gym);
    open.platform = open.platform.plus(charged.platform);
  }
  return { settled, open };
}

const amountsToStrings = (a: PartyAmounts) => ({ pt: a.pt.toFixed(2), gym: a.gym.toFixed(2), platform: a.platform.toFixed(2) });

// ── Sổ sách tiền giữ lại của PT (holdback) ──────────────────────────────────────
//
// Hợp đồng có tỷ lệ holdback giữ một phần THU NHẬP của PT trên hợp đồng đó trong bucket HOLDBACK của ví PT thay vì trả vào AVAILABLE
// (contract-money.ts: holdbackTarget / splitReleaseWithHoldback). Tiền giữ là tiền đã kiếm (đã rời PENDING nên không còn là "tiền chưa
// kiếm của buổi sắp tới"), thuộc về PT, và KHÔNG rút được.
//
// Vì nằm trong bucket riêng nên số tiền giữ của hợp đồng là một con số thật của sổ cái chứ không phải khớp chuỗi mô tả:
//
//   held(hợp đồng) = Σ credit HOLDBACK − Σ debit HOLDBACK của các dòng mang id giao dịch thanh toán CỦA hợp đồng đó
//
// và số dư HOLDBACK của ví là tổng trên các hợp đồng của PT. Không gì rút từ PENDING (phạt no-show / đi trễ, hoàn tiền, rút khi chấm dứt)
// chạm tới nó được, không gì rút trực tiếp từ nó, và nó chỉ ra đi theo đúng hai cách ở dưới: làm khoản bồi thường lỗi-PT đã xác minh của
// chính hợp đồng cho client, và release sang AVAILABLE của PT khi hợp đồng đã kết thúc và được đối soát. Mô tả chỉ để người đọc sổ; không code nào khớp theo nó.
export const HOLDBACK_RETAINED_SUFFIX = ' — PT holdback retained';
export const HOLDBACK_RELEASED_SUFFIX = ' — PT holdback released to available';
/**
 * Các dòng số tiền 0 trong bucket pending của nền tảng, biến "hợp đồng này kết thúc với các buổi chưa phân xử" và "đã phân xử chừng này
 * buổi từ đó" thành sự kiện của sổ cái, để resolveUnresolvedSession đọc được mà không cần đổi schema. Xem hàm đó.
 */
export const UNRESOLVED_HELD_MARKER = ' — unresolved sessions held: ';
export const UNRESOLVED_RESOLVED_MARKER = ' — unresolved session resolved: ';

/**
 * Số tiền đang giữ lại cho PT trên hợp đồng này: tổng HOLDBACK suy từ các dòng của chính hợp đồng, không bao giờ vượt quá số bucket
 * HOLDBACK của ví thật sự đang giữ (sổ cái hỏng thì tổng của một hợp đồng có thể vượt; không bịa ra tiền).
 */
export async function ptHeld(ops: LedgerOps, ptWalletId: string, transactionId: string): Promise<Prisma.Decimal> {
  const rows = await ops.tx.walletLedgerEntry.findMany({
    where: { walletId: ptWalletId, transactionId, bucket: 'HOLDBACK' },
    select: { entryType: true, amount: true },
  });
  const pot = rows.reduce(
    (sum, r) => (r.entryType === 'CREDIT' ? sum.plus(r.amount) : sum.minus(r.amount)),
    ZERO,
  );
  if (pot.lessThanOrEqualTo(0)) return ZERO;
  const bucket = ops.balance(ptWalletId, 'HOLDBACK');
  return pot.lessThan(bucket) ? pot : bucket;
}

/**
 * Snapshot của việc giữ tiền trên giao dịch thanh toán (metadata.ptHoldback = { rate, target, policy }), ghi một lần, khi buổi đầu tiên của
 * hợp đồng bị giữ. Caller vẫn gửi tỷ lệ từ snapshot của hợp đồng; đây là bản của sổ cái: lời gọi sau mà khác nó bị từ chối (đổi tỷ lệ không
 * bao giờ được làm đổi mục tiêu của tiền đã giữ), và các màn hình của PT đọc target từ đây. Gộp JSONB trong cùng DB transaction, dưới khoá ví PT.
 */
export const HOLDBACK_POLICY_VERSION = 1;
async function recordHoldbackSnapshot(ops: LedgerOps, transactionId: string, rate: Prisma.Decimal, target: Prisma.Decimal): Promise<void> {
  const txn = await ops.tx.paymentTransaction.findUnique({ where: { id: transactionId }, select: { metadata: true } });
  const snap = ((txn?.metadata ?? {}) as { ptHoldback?: { rate?: string; target?: string } }).ptHoldback;
  if (snap) {
    if (!new Prisma.Decimal(snap.rate ?? NaN).equals(rate) || !new Prisma.Decimal(snap.target ?? NaN).equals(target)) {
      throw new RequestDoesNotMatchTransactionError(
        `holdback rate/target ${rate.toString()}/${target.toString()} does not match the snapshot ${snap.rate}/${snap.target} frozen on transaction ${transactionId}`,
      );
    }
    return;
  }
  const patch = JSON.stringify({ ptHoldback: { rate: rate.toString(), target: target.toFixed(0), policy: HOLDBACK_POLICY_VERSION } });
  await ops.tx.$executeRawUnsafe(
    `UPDATE payment_transactions SET metadata = coalesce(metadata, '{}'::jsonb) || $1::jsonb WHERE id = $2`,
    patch,
    transactionId,
  );
}

/**
 * Sổ cái đã ghi lần kết thúc của hợp đồng chưa (có thao tác TERMINATE cho giao dịch thanh toán của nó). Từ đó không giữ thêm gì nữa:
 * một lời gọi muộn (release chậm hơn timeout của caller) không bao giờ được làm tăng phần giữ của hợp đồng đã kết thúc.
 */
export async function contractEndingRecorded(ops: LedgerOps, transactionId: string): Promise<boolean> {
  const row = await ops.tx.ledgerOperation.findFirst({ where: { transactionId, kind: 'TERMINATE' }, select: { id: true } });
  return row !== null;
}

/**
 * Chốt an toàn cuối (đối soát L MỞ) - góc nhìn CHỈ ĐỌC của MỘT nghĩa vụ đi trễ cho người cần quyết định có settle nó từ buổi được không.
 * Báo những gì sổ cái đang giữ (dòng nghĩa vụ, đã ghi kết thúc chưa, pending RIÊNG của hợp đồng theo từng bên); không ghi, không khoá, không quyết định gì:
 * tiền vẫn do settleLateOpen tính trong thao tác của buổi. `ownPending` là số quan sát (cùng tổng theo giao dịch mà settleLateOpen dùng), không phải số dư.
 */
export async function readLateOpenState(params: {
  transactionId: string;
  lateKey: string;
  parties: ContractParties;
}): Promise<{
  contractEnded: boolean;
  lateOperation: { exists: boolean; chargedTotal: string | null };
  obligation: null | { id: string; key: string; kind: string; status: string; owed: string; paid: string; unpaid: string; verifiedPaid: string; externallyPaid: string; openPayments: number };
  ownPending: { pt: string; gym: string | null; platform: string };
}> {
  const { transactionId, lateKey, parties } = params;
  const ended = (await prisma.ledgerOperation.findFirst({ where: { transactionId, kind: 'TERMINATE' }, select: { id: true } })) !== null;
  const lateOp = await prisma.ledgerOperation.findUnique({ where: { key: lateKey } });
  const lateOk = !!lateOp && lateOp.kind === 'LATE_ARRIVAL' && lateOp.transactionId === transactionId;
  const charged = lateOk ? chargedOf(lateOp!.result) : null;
  const row = await prisma.contractUnpaidObligation.findUnique({ where: { key: lateKey } });
  const own = async (ownerType: 'PT' | 'GYM' | 'PLATFORM', ownerId: string): Promise<string> => {
    const w = await prisma.wallet.findUnique({ where: { ownerType_ownerId: { ownerType, ownerId } }, select: { id: true } });
    if (!w) return '0.00';
    const entries = await prisma.walletLedgerEntry.findMany({ where: { walletId: w.id, transactionId, bucket: 'PENDING' }, select: { entryType: true, amount: true } });
    const sum = entries.reduce((a, e) => (e.entryType === 'CREDIT' ? a.plus(e.amount) : a.minus(e.amount)), ZERO);
    return (sum.lessThan(0) ? ZERO : sum).toFixed(2);
  };
  const openPayments = row ? await prisma.contractUnpaidObligationPayment.count({ where: { obligationId: row.id, status: { in: ['APPROVED', 'EVIDENCE_SUBMITTED'] } } }) : 0;
  return {
    contractEnded: ended,
    lateOperation: { exists: lateOk, chargedTotal: charged ? sumAmounts(charged).toFixed(2) : null },
    obligation:
      row && row.transactionId === transactionId
        ? { id: row.id, key: row.key, kind: row.kind, status: row.status, owed: row.owed.toFixed(2), paid: row.paid.toFixed(2), unpaid: row.unpaid.toFixed(2), verifiedPaid: row.verifiedPaid.toFixed(2), externallyPaid: row.externallyPaid.toFixed(2), openPayments }
        : null,
    ownPending: { pt: await own('PT', parties.ptUserId), gym: parties.gymId ? await own('GYM', parties.gymId) : null, platform: await own('PLATFORM', 'REVENUE') },
  };
}

/** Các trạng thái mà client CHƯA được trả theo cách kiểm chứng được: mở, đang xem xét, đã duyệt chi, chờ người thứ hai xác minh bằng chứng, và "đã trả ngoài" cũ chưa xác minh. */
export const OBLIGATION_STILL_OWED = ['OPEN', 'UNDER_REVIEW', 'APPROVED_FOR_PAYMENT', 'AWAITING_EVIDENCE', 'PAID_EXTERNALLY'] as const;

/** Các loại quy được cho PT (phần của PT): PT no-show / đi trễ. REFUND_SHORT (tiền hợp đồng thiếu) và OVER_RELEASED (sự cố) KHÔNG phải trách nhiệm của PT nên không dự trữ gì cho chúng. */
const PT_BORNE_OBLIGATION_KINDS = ['NO_SHOW', 'LATE_ARRIVAL'] as const;

/**
 * Phần PT gánh của một số tiền: floor(amount x tỷ lệ PT đã đóng băng của hợp đồng). Phần của gym và nền tảng trong một khoản phạt KHÔNG BAO GIỜ do PT gánh,
 * nên khoản dự trữ (và khoản trả đã xác minh từ nó) chỉ tính theo phần này.
 */
export function ptBorneShare(amount: Prisma.Decimal, rates: RateTable): Prisma.Decimal {
  return amount.mul(rates.ptRate).toDecimalPlaces(0, Prisma.Decimal.ROUND_DOWN);
}

/** PT_HOLDBACK_REVIEW_DAYS (mặc định 14): một khoản dự trữ được chờ quyết định bao nhiêu ngày trước khi báo cáo admin coi là quá hạn. */
export function holdbackReviewDays(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.PT_HOLDBACK_REVIEW_DAYS ?? 14);
  return Number.isFinite(n) && n > 0 ? n : 14;
}

export type HoldbackReviewKind = 'OPEN_OBLIGATION' | 'UNSECURED_DISPUTE' | 'UNCOMPUTABLE';

/** Bảng tỷ lệ dùng được để tính phần PT: ba tỷ lệ hữu hạn, không âm, tổng bằng 1. */
export function ratesUsable(rates: RateTable): boolean {
  try {
    const parts = [rates.platformRate, rates.ptRate, rates.gymRate].map((x) => new Prisma.Decimal(x));
    if (parts.some((x) => !x.isFinite() || x.isNegative())) return false;
    return parts[0].plus(parts[1]).plus(parts[2]).minus(1).abs().lessThan('0.0001');
  } catch {
    return false;
  }
}

/** Một mục xem xét bền vững cho khoản dự trữ giữ trong HOLDBACK. Ghi một lần, cùng lần kết thúc (mỗi nguyên nhân một khoá). */
async function createHoldbackReview(
  ops: LedgerOps,
  r: { transactionId: string; kind: HoldbackReviewKind; reserve: Prisma.Decimal; reason: string; relatedRef?: string | null },
): Promise<string> {
  const key = `HBR:${r.transactionId}:${r.kind}${r.relatedRef && r.kind === 'OPEN_OBLIGATION' ? `:${r.relatedRef}` : ''}`;
  const row = await ops.tx.ptHoldbackReview.create({
    data: {
      key,
      transactionId: r.transactionId,
      kind: r.kind,
      reserve: r.reserve,
      reason: r.reason,
      relatedRef: r.relatedRef ?? null,
      reviewBy: new Date(Date.now() + holdbackReviewDays() * 24 * 3600 * 1000),
      // Hàng đợi xử lý (một người có thể nhận bằng cách tự gán); không bao giờ rỗng nên khoản dự trữ nào cũng có chủ.
      handler: (process.env.PT_HOLDBACK_REVIEW_HANDLER ?? 'ADMIN_FINANCE_QUEUE').trim() || 'ADMIN_FINANCE_QUEUE',
    },
  });
  logger.warn(`[ContractLedger] ${r.transactionId}: PT holdback reserve ${r.reserve.toFixed(2)} kept for ${r.kind} (review ${row.id}) - ${r.reason}`);
  return row.id;
}

/** Lần kết thúc để lại bao nhiêu buổi chưa phân xử mà chưa ai quyết (các dòng marker mà resolveUnresolvedSession dùng). */
async function unresolvedRemaining(ops: LedgerOps, revenueWalletId: string, transactionId: string): Promise<number> {
  const markerWhere = { walletId: revenueWalletId, transactionId, bucket: 'PENDING' as const };
  const held = await ops.tx.walletLedgerEntry.findFirst({
    where: { ...markerWhere, description: { contains: UNRESOLVED_HELD_MARKER } },
    select: { description: true },
  });
  if (!held?.description) return 0;
  const opened = Number(held.description.split(UNRESOLVED_HELD_MARKER).pop());
  if (!Number.isInteger(opened) || opened <= 0) return 0;
  const resolved = await ops.tx.walletLedgerEntry.count({
    where: { ...markerWhere, description: { contains: UNRESOLVED_RESOLVED_MARKER } },
  });
  return Math.max(0, opened - resolved);
}

/**
 * HOLDBACK -> AVAILABLE cho PT, một cặp dòng. Đây là cách DUY NHẤT để tiền giữ đến tay PT. Chỉ chuyển tối đa số hợp đồng thật sự đang giữ
 * (ptHeld), nên gọi lần hai không thấy gì và không thể trả hai lần, và không bao giờ chạm tiền giữ của hợp đồng khác.
 */
export async function releaseHeldToAvailable(
  ops: LedgerOps,
  ptWalletId: string,
  transactionId: string,
  label: string,
  amount: Prisma.Decimal,
): Promise<Prisma.Decimal> {
  if (amount.lessThanOrEqualTo(0)) return ZERO;
  const held = await ptHeld(ops, ptWalletId, transactionId);
  const moving = held.lessThan(amount) ? held : amount;
  if (moving.lessThanOrEqualTo(0)) return ZERO;
  await ops.debit(ptWalletId, moving, `${label}${HOLDBACK_RELEASED_SUFFIX}`, 'HOLDBACK');
  await ops.credit(ptWalletId, moving, `${label}${HOLDBACK_RELEASED_SUFFIX}`, 'AVAILABLE');
  return moving;
}

/**
 * Không bao giờ ghi có phần của gym khi không có ví gym để giữ nó. Thay vì lặng lẽ bỏ số tiền (làm vỡ bất biến),
 * từ chối thao tác: resolveRates đã đảm bảo gymRate bằng 0 khi không có gymId, nên tới đây nghĩa là bảng tỷ lệ
 * và các bên của hợp đồng mâu thuẫn nhau.
 */
function assertGymConsistency(wallets: ResolvedWallets, gymAmount: Prisma.Decimal): void {
  if (gymAmount.greaterThan(0) && !wallets.gymId) {
    throw new Error(`Rate table allocates ${gymAmount.toString()} to a gym, but the contract has no gymId`);
  }
}

export interface SettlementResult {
  escrowAfter: string;
  pending: { pt: string; gym: string; platform: string };
}

/**
 * Bước 1 của vòng đời: cổng xác nhận client đã trả.
 *
 * Toàn bộ giá vào escrow, đồng thời được quy vào bucket pending của ba bên. Chưa ai rút được gì vì các buổi
 * chưa diễn ra.
 */
export async function settleContractPayment(params: {
  transactionId: string;
  price: Prisma.Decimal;
  rates: RateTable;
  parties: ContractParties;
  label: string;
}): Promise<SettlementResult> {
  const { transactionId, price, rates, parties, label } = params;
  if (price.lessThanOrEqualTo(0)) throw new Error('price must be > 0');

  const wallets = await resolveWallets(parties);
  const split = splitThreeWays(price, rates);
  assertGymConsistency(wallets, split.gym);

  return walletService.withWallets(wallets.all, transactionId, async (ops) => {
    // Compare-and-swap trước: chỉ caller thật sự chuyển giao dịch sang PAID mới được di chuyển tiền. Hai webhook đua
    // nhau ở đây xếp hàng theo khoá ví, bên thua thấy status đã PAID và không làm gì. Cùng chốt với luồng nạp ví.
    const flipped = await ops.tx.paymentTransaction.updateMany({
      where: { id: transactionId, status: { not: 'PAID' } },
      data: { status: 'PAID', paidAt: new Date() },
    });
    if (flipped.count === 0) {
      logger.info(`[ContractLedger] Transaction ${transactionId} already settled — skipping`);
      return {
        escrowAfter: ops.balance(wallets.escrowId, 'AVAILABLE').toFixed(2),
        pending: {
          pt: ops.balance(wallets.ptId, 'PENDING').toFixed(2),
          gym: wallets.gymId ? ops.balance(wallets.gymId, 'PENDING').toFixed(2) : '0.00',
          platform: ops.balance(wallets.revenueId, 'PENDING').toFixed(2),
        },
      };
    }

    await ops.credit(wallets.escrowId, price, `${label} — received`);
    if (split.pt.greaterThan(0)) await ops.credit(wallets.ptId, split.pt, `${label} — PT share`, 'PENDING');
    if (split.gym.greaterThan(0)) await ops.credit(wallets.gymId!, split.gym, `${label} — gym share`, 'PENDING');
    if (split.platform.greaterThan(0)) {
      await ops.credit(wallets.revenueId, split.platform, `${label} — platform share`, 'PENDING');
    }

    return {
      escrowAfter: ops.balance(wallets.escrowId, 'AVAILABLE').toFixed(2),
      pending: {
        pt: ops.balance(wallets.ptId, 'PENDING').toFixed(2),
        gym: wallets.gymId ? ops.balance(wallets.gymId, 'PENDING').toFixed(2) : '0.00',
        platform: ops.balance(wallets.revenueId, 'PENDING').toFixed(2),
      },
    };
  });
}

export interface UnactivatedRefundResult {
  /** Số tiền client được ghi có: toàn bộ những gì lần settle của giao dịch này đã đưa vào pending (= `paid`). */
  refunded: string;
  returnedFromPending: { pt: string; gym: string; platform: string };
  /**
   * `owed` là số client đã trả, `paid` là số pending riêng của giao dịch này trả nổi (cũng là `refunded` đã ghi có),
   * `unpaid` là chênh lệch, được ghi thành nghĩa vụ OPEN; nền tảng không ứng trước và không ghi thành nợ của PT.
   * Bình thường paid = owed và unpaid = 0.
   */
  owed?: string;
  paid?: string;
  unpaid?: string;
  obligationId?: string;
}

/**
 * Hợp đồng mà khoản thanh toán này mua không thể được kích hoạt bởi nó nữa: đã bị huỷ, từ chối, hết hạn hoặc
 * hoàn tất trong lúc client còn ở trang của ngân hàng, hoặc đã active bằng một khoản thanh toán KHÁC.
 * Client được hoàn đủ tiền của giao dịch này.
 *
 * Đây đúng là phép ngược của settleContractPayment cho MỘT giao dịch: lần settle đó đưa giá vào escrow và vào
 * pending của ba bên (đều đóng dấu id giao dịch), nên hàm này lấy pending mang cùng id của từng bên
 * (`ownPending`, không bao giờ là bucket gộp; tiền của hợp đồng khác không với tới được) rồi ghi có cho client.
 * Escrow không đổi: tiền mặt chưa rời nền tảng, chỉ quyền đòi nó chuyển từ pending của các bên sang ví client,
 * giống chân hoàn tiền của terminateContract.
 *
 * Vì sao không dùng terminateContract với lý do "hoàn toàn bộ": dòng hoàn tiền của nó mang nhãn lý do
 * ("refund (MUTUAL)", "refund (PT_BANNED)"), người đọc sổ sẽ hiểu một hợp đồng đã chạy bị ai đó kết thúc, và nó cần
 * usedSessions / rates / alreadyReleased vô nghĩa với hợp đồng chưa từng bắt đầu. Ở đây không tính gì cả: số
 * hoàn CHÍNH LÀ những gì giao dịch này đã đưa vào pending, nên không công thức, tỷ lệ hay làm tròn nào lệch được
 * khỏi những gì settle đã ghi.
 *
 * Mô tả của dòng credit có chữ "refund" để withdrawal.repository#sumRefundSourcedCredits nhận ra, nên client rút
 * được như mọi khoản hoàn tiền khác.
 *
 * Đúng một lần, nguyên tử: các dòng sổ cái, khoá idempotency (`CONTRACT_UNACTIVATED_REFUND:<transactionId>`, theo
 * từng GIAO DỊCH: hai khoản thanh toán cho một hợp đồng là hai lần hoàn) và dấu hoàn tiền trên giao dịch đều commit
 * trong cùng một DB transaction đã khoá ví. Lỗi ở đâu thì rollback hết nên retry luôn bắt đầu sạch; retry sau khi
 * đã commit thì phát lại kết quả đã lưu.
 */
export async function refundUnactivatedContractPayment(params: {
  transactionId: string;
  parties: ContractParties;
  label: string;
  /** Nguyên nhân dạng máy đọc được ghi trên giao dịch, ví dụ CONTRACT_NOT_ACTIVATABLE. */
  reason: string;
  /** Trạng thái hợp đồng như user-service báo, cho admin đọc dấu hoàn tiền. */
  contractStatus: string | null;
}): Promise<UnactivatedRefundResult> {
  const { transactionId, parties, label, reason, contractStatus } = params;
  const idempotencyKey = `CONTRACT_UNACTIVATED_REFUND:${transactionId}`;
  const opMeta = contractOpMeta('UNACTIVATED_REFUND', { transactionId });
  await assertRequestMatchesTransaction({ idempotencyKey, transactionId, parties, meta: opMeta });
  const wallets = await resolveWallets(parties);

  return walletService.withWallets(wallets.all, transactionId, (ops) =>
    withIdempotentLedgerOp(ops, idempotencyKey, opMeta, async () => {
      const back = { pt: ZERO, gym: ZERO, platform: ZERO };
      let drained = ZERO;
      for (const [key, id] of [['pt', wallets.ptId], ['gym', wallets.gymId], ['platform', wallets.revenueId]] as const) {
        if (!id) continue;
        const own = await ownPending(ops, id, transactionId);
        if (own.greaterThan(0)) {
          await ops.debit(id, own, `${label} — pending reversed (payment refunded)`, 'PENDING');
          back[key] = own;
          drained = drained.plus(own);
        }
      }

      // Số client đã trả, theo chính giao dịch, là căn cứ cho "đủ tiền".
      const txn = await ops.tx.paymentTransaction.findUniqueOrThrow({ where: { id: transactionId } });
      const price = new Prisma.Decimal(txn.amount);
      if (price.lessThanOrEqualTo(0)) throw new Error(`transaction ${transactionId} has no positive amount to refund`);

      // Đối chiếu số rút ra khỏi pending với số client được nhận, như terminateContract. Bình thường bằng nhau
      // đến từng đồng (settle đã đưa đúng `price` vào đó và chưa gì chạm pending của giao dịch này: nó không bao
      // giờ được release khi hợp đồng chưa ACTIVE). Số thừa không thể đến từ các dòng của giao dịch này; ghi
      // vào REVENUE thay vì để mất để bất biến vẫn đúng.
      //
      // Số thiếu (pending đã hụt, chỉ xảy ra trên sổ cái bị hỏng bởi kiểu rút gộp cũ) là nghĩa vụ chưa trả với
      // client: client được ghi có đúng số mà tiền của giao dịch trả nổi, phần còn lại là nghĩa vụ OPEN cho admin.
      // Nền tảng không ứng và không tạo PartnerReceivable. Đây là bất biến tài chính, không phải tính năng:
      // không có cờ, env hay API nào đưa việc ứng trước trở lại.
      const residue = drained.minus(price);
      const paid = residue.lessThan(0) ? drained : price;
      let obligationId: string | undefined;
      if (paid.greaterThan(0)) {
        await ops.credit(wallets.clientId, paid, `${label} — refund (contract could not be activated)`);
      }
      if (residue.greaterThan(0)) {
        await ops.credit(wallets.revenueId, residue, `${label} — surplus of reversed pending`, 'AVAILABLE');
      } else if (residue.lessThan(0)) {
        obligationId = await recordObligation(ops, {
          key: idempotencyKey,
          transactionId,
          contractRef: label,
          kind: 'REFUND_SHORT',
          party: 'CLIENT',
          owed: price,
          paid,
        });
      }
      const unpaid = price.minus(paid);

      // Dấu đánh dấu, cùng DB transaction với tiền. Không phải ACTIVATED (có gì được kích hoạt đâu) và cũng
      // không phải REFUNDED: trạng thái đó thuộc luồng hoàn tiền của admin (giao dịch REFUND con + huỷ sau hoàn)
      // và code khác hiểu theo nghĩa đó. PAID vẫn đúng (cổng đã thu tiền); ACTIVATION_FAILED đưa nó ra khỏi tập
      // chọn của sweep retry (activationStatus = PENDING) và metadata ghi rõ chuyện đã xảy ra.
      // Gộp chứ không thay: snapshot tỷ lệ/các bên đã đóng băng nằm trong cùng JSON.
      const meta = (txn.metadata ?? {}) as Record<string, unknown>;
      await ops.tx.paymentTransaction.update({
        where: { id: transactionId },
        data: {
          activationStatus: 'ACTIVATION_FAILED',
          metadata: {
            ...meta,
            unactivatedRefund: {
              refundedAt: new Date().toISOString(),
              amount: paid.toFixed(2),
              ...(unpaid.greaterThan(0) ? { owed: price.toFixed(2), unpaid: unpaid.toFixed(2), obligationId } : {}),
              reason,
              contractStatus,
              idempotencyKey,
            },
          } as unknown as Prisma.InputJsonValue,
        },
      });

      logger.warn(
        `[ContractLedger] ${label}: contract could not be activated (${contractStatus ?? 'unknown'}) — refunded ${paid.toFixed(2)} of ${price.toFixed(2)} to client ${parties.clientUserId}`,
      );
      return {
        refunded: paid.toFixed(2),
        returnedFromPending: { pt: back.pt.toFixed(2), gym: back.gym.toFixed(2), platform: back.platform.toFixed(2) },
        owed: price.toFixed(2),
        paid: paid.toFixed(2),
        unpaid: unpaid.toFixed(2),
        ...(obligationId ? { obligationId } : {}),
      };
    }),
  );
}

export interface ReleaseResult {
  released: { pt: string; gym: string; platform: string };
  unit: string;
  /** Chỉ có khi buổi này có bồi thường đi trễ, được trừ khỏi phần release cho các bên. */
  lateArrivalDeducted?: { pt: string; gym: string; platform: string };
  /**
   * Chỉ có khi lần gọi này áp dụng PT holdback (tỷ lệ > 0 trên hợp đồng chưa kết thúc). Bỏ hẳn field khi không áp dụng
   * nên kết quả, và bản lưu để phát lại idempotent, của hợp đồng không có holdback giống hệt trước khi field này tồn tại.
   */
  ptHoldback?: {
    /** H = h × (thu nhập dự kiến của PT trên hợp đồng) tính theo đồng nguyên: số tiền thu nhập của PT được giữ lại. */
    target: string;
    /** Lấy từ quyền lợi của PT cho buổi NÀY (sau khoản trừ đi-trễ nếu có) và đưa vào bucket HOLDBACK. */
    heldNow: string;
    /** Tổng đã giữ sau buổi này. */
    totalHeld: string;
  };
}

/**
 * Bước 2: client xác nhận một buổi, phần giá của buổi đó trở thành tiền đã kiếm.
 *
 * Với mỗi bên, pending giảm và available tăng cùng một số tiền, ghi bằng một dòng debit PENDING và một dòng
 * credit AVAILABLE chung một transactionId, để release là một sự kiện kiểm toán được thay vì hai chuyển động
 * không lời giải thích. Escrow không đổi: tiền vẫn được giữ, chỉ là đã rút được.
 *
 * Release theo từng buổi (thay vì ở cuối) giữ mỗi bucket pending bằng đúng giá trị các buổi còn nợ, tức cùng cái hũ
 * mà hoàn tiền rút từ đó, nên hai cơ chế nhất quán mà không cần sổ phụ.
 *
 * PT holdback: khi hợp đồng có `ptHoldbackRate` h, quyền lợi của PT cho buổi (phần của họ sau khoản trừ đi trễ;
 * buổi PT no-show không được release nên không giữ gì) không được release đủ cho đến khi giữ đủ hũ
 * H = h × (thu nhập dự kiến của PT trên hợp đồng): buổi đó đưa min(quyền lợi, H − đã giữ) vào bucket HOLDBACK
 * của PT, phần còn lại vào AVAILABLE (contract-money.ts#splitReleaseWithHoldback). Giữ đủ H rồi thì không giữ
 * thêm. Sau u buổi PT được release đúng max(0, E − H), E là số đã kiếm trên các buổi đó. Gym, nền tảng và hợp đồng
 * khác không bị ảnh hưởng. Chỉ giữ khi hợp đồng còn chạy: lời gọi đến sau khi đã ghi kết thúc không bao giờ giữ.
 * `released` trả đúng số THẬT SỰ vào available (buổi đầu của hợp đồng có holdback trả 0 cho PT), là số
 * user-service cộng vào releasedToPt và trả lại lúc chấm dứt dưới tên `alreadyReleased`, nên hai bên nhất quán.
 *
 * Không có tỷ lệ (hoặc 0), hoặc hợp đồng đã kết thúc, thì ghi đúng các dòng như xưa nay.
 */
export async function releaseSession(params: {
  transactionId: string;
  price: Prisma.Decimal;
  totalSessions: number;
  rates: RateTable;
  parties: ContractParties;
  label: string;
  /** Khoá nghiệp vụ `SESSION_RELEASE:<sessionId>`: gọi lại với cùng khoá thì phát lại kết quả lần đầu
   * thay vì release tiền của buổi lần thứ hai. */
  idempotencyKey: string;
  /** Tỷ lệ holdback đã đóng băng vào hợp đồng NÀY (0..1). Không có hoặc 0: không holdback. */
  ptHoldbackRate?: Prisma.Decimal;
  /** Caller xác nhận việc đi trễ của buổi này đã được xác minh (xem settleLateOpen). */
  settleLateOpen?: boolean;
}): Promise<ReleaseResult> {
  const { transactionId, price, totalSessions, rates, parties, label, idempotencyKey, ptHoldbackRate } = params;
  assertHoldbackRateValid(ptHoldbackRate);
  const opMeta = contractOpMeta('RELEASE_SESSION', { transactionId, price, totalSessions, rates, parties });
  await assertRequestMatchesTransaction({ idempotencyKey, transactionId, price, rates, parties, meta: opMeta });
  const wallets = await resolveWallets(parties);
  const rel = computeSessionRelease(price, totalSessions, rates);
  assertGymConsistency(wallets, rel.gym);

  return walletService.withWallets(wallets.all, transactionId, (ops) =>
    withIdempotentLedgerOp(ops, idempotencyKey, opMeta, async () => {
      const moved = { pt: ZERO, gym: ZERO, platform: ZERO };
      // Release đến sau khi hợp đồng đã kết thúc với các buổi chưa phân xử không được tiêu phần dự trữ của chúng;
      // chỉ resolveUnresolvedSession được tiêu.
      const reserve = await unresolvedReserve(ops, wallets.revenueId, transactionId, rel);
      // Bồi thường đi trễ của chính buổi này đã được trả cho client từ giá trị của nó. Nghĩa vụ đi trễ còn MỞ của buổi này
      // cũng được trả cho client Ở ĐÂY, từ pending riêng của buổi, trước khi trả các bên.
      const lateOpen = await settleLateOpen(ops, { transactionId, wallets, rates, opKey: idempotencyKey, lateKey: lateArrivalKeyFor(idempotencyKey), flag: !!params.settleLateOpen, sessionLimit: rel.unit, reserve, label });
      const lateDeduction = lateOpen.deduction;
      const dueOf = (full: Prisma.Decimal, key: 'pt' | 'gym' | 'platform') =>
        lateDeduction ? Prisma.Decimal.max(full.minus(lateDeduction[key]), ZERO) : full;
      // Quyết một lần, dưới khoá ví: hợp đồng đã ghi kết thúc thì không bao giờ tăng phần giữ.
      const target = holdbackTarget(price, ptHoldbackRate, rates);
      const holding = target.greaterThan(0) && !(await contractEndingRecorded(ops, transactionId));
      if (holding) await recordHoldbackSnapshot(ops, transactionId, ptHoldbackRate!, target);
      let ptHoldback: ReleaseResult['ptHoldback'];

      const move = async (
        walletId: string,
        amount: Prisma.Decimal,
        who: string,
        key: 'pt' | 'gym' | 'platform',
        holdbackPot?: Prisma.Decimal,
      ) => {
        if (amount.lessThanOrEqualTo(0)) return;
        // Kẹp vào phần pending CỦA HỢP ĐỒNG NÀY còn lại. Hợp đồng đã tiêu hết pending riêng (PT no-show, bồi thường đi
        // trễ, chấm dứt) không được đẩy bucket xuống âm, và không được trả từ pending của hàng xóm, điều mà kẹp theo
        // bucket gộp của ví từng làm. Chỉ release phần còn lại giữ bất biến nguyên vẹn và để phần thiếu hiện ra.
        const reserved = reserve[key];
        const spendable = (await ownPending(ops, walletId, transactionId)).minus(reserved);
        const available = spendable.greaterThan(0) ? spendable : ZERO;
        const moving = available.lessThan(amount) ? available : amount;
        if (moving.lessThanOrEqualTo(0)) {
          logger.warn(`[ContractLedger] ${who} pending bucket empty for ${label} — nothing to release`);
          return;
        }

        // `moving` là phần bên đó KIẾM được ở buổi này. Toàn bộ rời khỏi pending "chưa kiếm"; với holdback, phần bù vào hũ giữ
        // của PT đi vào bucket HOLDBACK (đã kiếm, không rút được) và chỉ phần còn lại tới available. Tổng các credit đúng bằng
        // `moving` nên sổ cân đối dù chia thế nào.
        let toAvailable = moving;
        let heldNow = ZERO;
        if (holdbackPot) {
          const heldBefore = await ptHeld(ops, walletId, transactionId);
          const split = splitReleaseWithHoldback(moving, heldBefore, holdbackPot);
          toAvailable = split.released;
          heldNow = split.held;
          ptHoldback = {
            target: holdbackPot.toFixed(2),
            heldNow: heldNow.toFixed(2),
            totalHeld: heldBefore.plus(heldNow).toFixed(2),
          };
        }

        await ops.debit(walletId, moving, `${label} — release to available`, 'PENDING');
        if (heldNow.greaterThan(0)) {
          await ops.credit(walletId, heldNow, `${label}${HOLDBACK_RETAINED_SUFFIX}`, 'HOLDBACK');
        }
        if (toAvailable.greaterThan(0)) {
          await ops.credit(walletId, toAvailable, `${label} — session earned`, 'AVAILABLE');
        }
        moved[key] = toAvailable;
      };

      await move(wallets.ptId, dueOf(rel.pt, 'pt'), 'PT', 'pt', holding ? target : undefined);
      if (wallets.gymId) {
        await move(wallets.gymId, dueOf(rel.gym, 'gym'), 'Gym', 'gym');
      }
      await move(wallets.revenueId, dueOf(rel.platform, 'platform'), 'Platform', 'platform');

      // Báo số thật sự đã di chuyển, không phải số công thức yêu cầu. Caller cộng các số này vào tổng releasedTo* của hợp đồng
      // và trả lại lúc chấm dứt dưới tên `alreadyReleased`: báo một lần release bị kẹp về 0 sẽ làm bước chấm dứt tưởng bên đó
      // đã được trả, bỏ qua phần bù và, nếu thấy họ bị trả dư, thu hồi chênh lệch từ AVAILABLE của họ.
      return {
        unit: rel.unit.toFixed(2),
        released: { pt: moved.pt.toFixed(2), gym: moved.gym.toFixed(2), platform: moved.platform.toFixed(2) },
        ...(ptHoldback ? { ptHoldback } : {}),
        ...(lateDeduction ? { lateArrivalDeducted: amountsToStrings(lateDeduction) } : {}),
        ...(lateOpen.info ? { lateOpenSettled: lateOpen.info } : {}),
      };
    }),
  );
}

export interface NoShowResult {
  /** Số client được ghi có (= `paid`). Bằng `owed` trừ khi tiền của chính hợp đồng không đủ. */
  compensation: string;
  charged: { pt: string; gym: string; platform: string };
  /** = `unpaid`, giữ tên cũ cho các nơi đang đọc. */
  shortfall: string;
  /**
   * `owed` là khoản bồi thường theo công thức, `paid` là phần pending RIÊNG của hợp đồng trả nổi (và là thứ duy nhất ghi có cho
   * client), `unpaid` là chênh lệch. Phần thiếu là nghĩa vụ OPEN với client (`obligationId`), không bao giờ rút từ số dư gộp của
   * PT / gym / nền tảng, không bị nền tảng ứng trước, không phải nợ của PT. Bình thường paid = owed, unpaid = 0 và không có dòng nghĩa vụ.
   */
  owed: string;
  paid: string;
  unpaid: string;
  obligationId?: string;
  /** Có khi bước này đã trả (một phần) nghĩa vụ đi trễ còn MỞ của buổi cho client, từ pending riêng của buổi. */
  lateOpenSettled?: { amount: string; obligationId: string; fromStatus: string; toStatus: string };
  /**
   * Chỉ có khi buổi CÒN có bồi thường đi trễ L: tổng nghĩa vụ của buổi với client là V (L nằm TRONG V), nên bước no-show chỉ thêm V - (L đã trả + L còn nợ).
   * `sessionValue` = V, `lateArrival*` = phần L đã bao phủ, `additional` = phần bước này nợ thêm.
   */
  d77?: { sessionValue: string; lateArrivalPaid: string; lateArrivalOpen: string; additional: string; coveredByNoShow?: true; arrivedAfterRelease?: true };
}

/**
 * Thân dùng chung của compensateNoShow / compensateLateArrival: tính cho ba bên khoản bồi thường của client và ghi có cho client. Chạy trong withIdempotentLedgerOp,
 * tức dưới các khoá ví.
 *
 * Mỗi bên CHỈ bị tính từ pending riêng của hợp đồng này (ownPending, trừ phần dự trữ của các buổi chưa phân xử); client được ghi có đúng số đã rút; phần còn lại thành
 * nghĩa vụ OPEN (bất biến: không rút AVAILABLE gộp, không nền tảng ứng trước, không PartnerReceivable, và không có cờ nào khôi phục được chúng).
 */
async function chargeCompensation(
  ops: LedgerOps,
  p: {
    wallets: ResolvedWallets;
    transactionId: string;
    parties: ContractParties;
    label: string;
    idempotencyKey: string;
    kind: 'NO_SHOW' | 'LATE_ARRIVAL';
    comp: { compensation: Prisma.Decimal; pt: Prisma.Decimal; gym: Prisma.Decimal; platform: Prisma.Decimal };
    rel: { pt: Prisma.Decimal; gym: Prisma.Decimal; platform: Prisma.Decimal };
    chargeWording: string;
    creditWording: string;
  },
): Promise<NoShowResult> {
  const { wallets, transactionId, label, idempotencyKey, kind, comp: c } = p;
  const charged = { pt: ZERO, gym: ZERO, platform: ZERO };
  const reserve = await unresolvedReserve(ops, wallets.revenueId, transactionId, p.rel);

  const charge = async (walletId: string, amount: Prisma.Decimal, key: 'pt' | 'gym' | 'platform') => {
    if (amount.lessThanOrEqualTo(0)) return;
    // Chỉ pending CỦA HỢP ĐỒNG NÀY, tức tiền để dành cho các buổi còn nợ và đây là một trong số đó, không phải bucket gộp của
    // ví (còn chứa tiền chưa kiếm của các hợp đồng khác của bên đó). Phần nó không trả nổi để lại chưa trả và thành
    // nghĩa vụ OPEN với client ở dưới.
    const own = (await ownPending(ops, walletId, transactionId)).minus(reserve[key]);
    const held = own.greaterThan(0) ? own : ZERO;
    const taken = held.lessThan(amount) ? held : amount;
    if (taken.greaterThan(0)) {
      await ops.debit(walletId, taken, `${label} — ${p.chargeWording}`, 'PENDING');
      charged[key] = charged[key].plus(taken);
    }
  };

  await charge(wallets.ptId, c.pt, 'pt');
  if (wallets.gymId) await charge(wallets.gymId, c.gym, 'gym');
  await charge(wallets.revenueId, c.platform, 'platform');

  const owed = c.compensation;
  // Escrow KHÔNG đổi: tiền mặt chưa rời nền tảng, chỉ quyền đòi nó chuyển từ các bên sang client. Hai vế của bất biến
  // giảm và tăng cùng một số tiền.
  // Client nhận đúng số đã rút.
  const paid = charged.pt.plus(charged.gym).plus(charged.platform);
  if (paid.greaterThan(0)) await ops.credit(wallets.clientId, paid, `${label} — ${p.creditWording}`);

  let obligationId: string | undefined;
  if (owed.minus(paid).greaterThan(0)) {
    obligationId = await recordObligation(ops, {
      key: idempotencyKey,
      transactionId,
      contractRef: label,
      kind,
      party: 'CLIENT',
      owed,
      paid,
    });
  }

  const unpaid = owed.minus(paid);
  return {
    compensation: paid.toFixed(2),
    charged: {
      pt: charged.pt.toFixed(2),
      gym: charged.gym.toFixed(2),
      platform: charged.platform.toFixed(2),
    },
    shortfall: unpaid.toFixed(2),
    owed: owed.toFixed(2),
    paid: paid.toFixed(2),
    unpaid: unpaid.toFixed(2),
    ...(obligationId ? { obligationId } : {}),
  };
}

/**
 * PT vắng mặt. Client được trả bằng tiền mặt giá trị một buổi, lấy bằng cách thu lại giá trị đó từ ba bên theo tỷ lệ;
 * nền tảng cũng trả lại hoa hồng vì nó không kiếm được gì từ buổi chưa từng diễn ra.
 *
 * Tiền CHỈ lấy từ pending riêng của hợp đồng này: không đủ thì client được ghi có phần nó trả nổi và phần còn lại là
 * nghĩa vụ OPEN (xem chargeCompensation).
 *
 * Caller phải tự tăng compensatedSessions của hợp đồng thêm một, không bao giờ giảm totalSessions (số này và price là
 * bất biến sau khi hợp đồng được ký). Bồi thường cho client mà vẫn để quyền lợi không bị đếm sẽ đưa họ giá trị của cùng
 * một buổi hai lần: một lần bằng tiền mặt ở đây, một lần nữa như buổi chưa dùng khi hợp đồng settle hoặc chấm dứt.
 * remainingValue() và computeTermination() trong contract-money.ts mới là nơi trừ compensatedSessions ra khỏi "còn nợ".
 */
export async function compensateNoShow(params: {
  transactionId: string;
  price: Prisma.Decimal;
  totalSessions: number;
  rates: RateTable;
  parties: ContractParties;
  label: string;
  /** Khoá nghiệp vụ `PT_NO_SHOW:<sessionId>`: gọi lại cùng khoá thì phát lại kết quả lần đầu
   * thay vì bồi thường cho client lần thứ hai. */
  idempotencyKey: string;
  /** Caller xác nhận việc đi trễ của buổi này đã được xác minh (xem settleLateOpen). */
  settleLateOpen?: boolean;
}): Promise<NoShowResult> {
  const { transactionId, price, totalSessions, rates, parties, label, idempotencyKey } = params;
  const opMeta = contractOpMeta('NO_SHOW', { transactionId, price, totalSessions, rates, parties });
  await assertRequestMatchesTransaction({ idempotencyKey, transactionId, price, rates, parties, meta: opMeta });
  const wallets = await resolveWallets(parties);
  const c = computeNoShowCompensation(price, totalSessions, rates);
  assertGymConsistency(wallets, c.gym);
  const rel = computeSessionRelease(price, totalSessions, rates);

  return walletService.withWallets(wallets.all, transactionId, (ops) =>
    withIdempotentLedgerOp(ops, idempotencyKey, opMeta, async () => {
      // Buổi đã có bồi thường đi trễ thì client được nợ V TỔNG CỘNG (L nằm trong V), không bao giờ V + L.
      // Phần MỞ của L được trả TRƯỚC, ngay trong thao tác này, từ pending riêng của buổi; phần còn lại của V (V - L) trả sau.
      const sessionId = sessionIdOfKey(idempotencyKey, 'PT_NO_SHOW:');
      const reserve = await unresolvedReserve(ops, wallets.revenueId, transactionId, rel);
      const lateOpen = await settleLateOpen(ops, {
        transactionId, wallets, rates, opKey: idempotencyKey, lateKey: sessionId ? LATE_ARRIVAL_KEY_PREFIX + sessionId : null, flag: !!params.settleLateOpen,
        sessionLimit: c.compensation, reserve, label,
      });
      const covered = lateOpen.hasL ? lateOpen.chargedTotal.plus(lateOpen.openBefore) : ZERO;
      const additional = lateOpen.hasL ? Prisma.Decimal.max(c.compensation.minus(covered), ZERO) : c.compensation;
      const comp = lateOpen.hasL ? { compensation: additional, ...splitThreeWays(additional, rates) } : c;
      const result = await chargeCompensation(ops, {
        wallets, transactionId, parties, label, idempotencyKey, kind: 'NO_SHOW', comp, rel,
        chargeWording: 'PT no-show charge',
        creditWording: 'compensation for a missed session',
      });
      if (!lateOpen.hasL) return result;
      // Các con số của bước này gồm cả phần nó đã trả của L (để màn trạng thái hoàn tiền và sổ sách của caller thấy cả buổi).
      const stillOwedL = lateOpen.openBefore.minus(lateOpen.paidNowTotal);
      const owedAll = additional.plus(lateOpen.openBefore);
      const paidAll = new Prisma.Decimal(result.paid).plus(lateOpen.paidNowTotal);
      return {
        ...result,
        compensation: paidAll.toFixed(2),
        charged: {
          pt: new Prisma.Decimal(result.charged.pt).plus(lateOpen.paidNow.pt).toFixed(2),
          gym: new Prisma.Decimal(result.charged.gym).plus(lateOpen.paidNow.gym).toFixed(2),
          platform: new Prisma.Decimal(result.charged.platform).plus(lateOpen.paidNow.platform).toFixed(2),
        },
        owed: owedAll.toFixed(2),
        paid: paidAll.toFixed(2),
        unpaid: owedAll.minus(paidAll).toFixed(2),
        shortfall: owedAll.minus(paidAll).toFixed(2),
        ...(lateOpen.info ? { lateOpenSettled: lateOpen.info } : {}),
        d77: {
          sessionValue: c.compensation.toFixed(2),
          lateArrivalPaid: lateOpen.chargedTotal.plus(lateOpen.paidNowTotal).toFixed(2),
          lateArrivalOpen: stillOwedL.toFixed(2),
          additional: additional.toFixed(2),
        },
      };
    }),
  );
}

/**
 * Buổi online ở phòng mở: PT vào phòng nhưng sau thời gian ân hạn kể từ giờ bắt đầu. Bằng một nửa mức của
 * compensateNoShow (computeLateArrivalCompensation), cùng cơ chế chỉ-lấy-tiền-của-hợp-đồng (chargeCompensation).
 */
export async function compensateLateArrival(params: {
  transactionId: string;
  price: Prisma.Decimal;
  totalSessions: number;
  rates: RateTable;
  parties: ContractParties;
  label: string;
  /** Khoá nghiệp vụ `PT_LATE_ARRIVAL:<sessionId>`: gọi lại cùng khoá thì phát lại kết quả
   * lần đầu thay vì bồi thường cho client lần thứ hai. */
  idempotencyKey: string;
}): Promise<NoShowResult> {
  const { transactionId, price, totalSessions, rates, parties, label, idempotencyKey } = params;
  const opMeta = contractOpMeta('LATE_ARRIVAL', { transactionId, price, totalSessions, rates, parties });
  await assertRequestMatchesTransaction({ idempotencyKey, transactionId, price, rates, parties, meta: opMeta });
  const wallets = await resolveWallets(parties);
  const c = computeLateArrivalCompensation(price, totalSessions, rates);
  assertGymConsistency(wallets, c.gym);
  const rel = computeSessionRelease(price, totalSessions, rates);

  return walletService.withWallets(wallets.all, transactionId, (ops) =>
    withIdempotentLedgerOp(ops, idempotencyKey, opMeta, async () => {
      // L được trả từ tiền CỦA CHÍNH buổi đó, trước khi buổi được trả. Buổi đã settle theo cách khác thì lấy L từ pending của
      // hợp đồng sẽ là lấy tiền của buổi khác, nên không tính gì và chỉ ghi lại sự việc.
      const sessionId = sessionIdOfKey(idempotencyKey, LATE_ARRIVAL_KEY_PREFIX);
      const prior = sessionId ? await sessionMoneyOps(ops, transactionId, sessionId) : null;
      const noShowRan = !!prior?.noShow;
      const notDelivered = (prior?.resolved?.result as { outcome?: string } | null)?.outcome === 'NOT_DELIVERED';
      if (prior && (noShowRan || notDelivered)) {
        // Client đã (hoặc đang) được nợ TOÀN BỘ giá trị buổi V bởi bước no-show / không giao, và L nằm trong V: không nợ thêm gì.
        return coveredLateArrivalResult(c.compensation);
      }
      if (prior && (prior.released || prior.resolved)) {
        // Buổi đã được trả đủ (DELIVERED) trước khi cơ chế này tới sổ cái: L không còn lấy được từ buổi và không được lấy từ buổi
        // khác. Ghi thành nghĩa vụ OPEN với client; không có tiền nào di chuyển.
        const obligationId = await recordObligation(ops, {
          key: idempotencyKey,
          transactionId,
          contractRef: label,
          kind: 'LATE_ARRIVAL',
          party: 'CLIENT',
          owed: c.compensation,
          paid: ZERO,
          reason: 'D77: the late-arrival compensation reached the ledger after the session had been paid out in full; recorded only, nothing taken from other sessions',
        });
        return {
          ...coveredLateArrivalResult(ZERO),
          shortfall: c.compensation.toFixed(2),
          owed: c.compensation.toFixed(2),
          unpaid: c.compensation.toFixed(2),
          obligationId,
          d77: { sessionValue: '0.00', lateArrivalPaid: '0.00', lateArrivalOpen: c.compensation.toFixed(2), additional: '0.00', arrivedAfterRelease: true as const },
        };
      }
      return chargeCompensation(ops, {
        wallets, transactionId, parties, label, idempotencyKey, kind: 'LATE_ARRIVAL', comp: c, rel,
        chargeWording: 'PT late-arrival charge',
        creditWording: "compensation for the PT's late arrival",
      });
    }),
  );
}

/** Kết quả của bước đi trễ không nợ client gì vì bước no-show / không giao của buổi đã nợ (hoặc đã trả) V. */
function coveredLateArrivalResult(_lateValue: Prisma.Decimal): NoShowResult {
  return {
    compensation: ZERO.toFixed(2),
    charged: { pt: ZERO.toFixed(2), gym: ZERO.toFixed(2), platform: ZERO.toFixed(2) },
    shortfall: ZERO.toFixed(2),
    owed: ZERO.toFixed(2),
    paid: ZERO.toFixed(2),
    unpaid: ZERO.toFixed(2),
    d77: { sessionValue: '0.00', lateArrivalPaid: '0.00', lateArrivalOpen: '0.00', additional: '0.00', coveredByNoShow: true as const },
  };
}

/**
 * Bồi thường đi trễ CHỈ GHI NHẬN. PT vào trễ, nhưng khi hợp đồng kết thúc payment-service chưa từng thực hiện bồi thường
 * `PT_LATE_ARRIVAL:<sessionId>` của buổi (user-service hỏi sổ cái trước và khoá chưa tồn tại). Lần kết thúc không được làm
 * mất nó và không được trả nó bằng tiền không phải của buổi đó, nên nó được ghi lại: một nghĩa vụ chưa trả OPEN với client
 * (kind LATE_ARRIVAL, owed = số computeLateArrivalCompensation tính, paid = 0, kèm lý do) dưới khoá GỐC. KHÔNG CÓ TIỀN DI CHUYỂN:
 * không ví nào bị debit hay credit, không rút pending (không của hợp đồng này, càng không của hàng xóm), không ứng trước, không
 * tạo PartnerReceivable. Thao tác này không tự trả được; người quyết định trả client sẽ trả ngoài sổ cái và đánh dấu nghĩa vụ
 * RESOLVED kèm tham chiếu (scripts/fh8-adjust.ts), hoặc waive.
 *
 * Idempotent trên CÙNG khoá với bồi thường thật và cùng fingerprint (kind LATE_ARRIVAL): retry hay lần kết thúc đồng thời phát
 * lại kết quả đã lưu và không bao giờ tạo nghĩa vụ thứ hai; còn một compensateLateArrival thật đến sau dưới khoá đó (lời gọi chậm
 * hơn timeout của caller) phát lại kết quả NÀY, nên cũng không thể trả client. loadLateArrivalDeductions đọc charged = 0 từ nó
 * nên release của chính buổi không bị giảm.
 */
export function recordLateArrivalObligation(params: RecordCompensationObligationParams): Promise<NoShowResult & { recordedOnly: true }> {
  return recordCompensationObligation('LATE_ARRIVAL', params);
}

/**
 * Bồi thường PT no-show CHỈ GHI NHẬN, cùng cơ chế với {@link recordLateArrivalObligation}, cho bước `PT_NO_SHOW:<sessionId>` mà sổ cái
 * chưa thực hiện trước khi hợp đồng kết thúc (hợp đồng hoàn tất tự nhiên không rút các dòng buổi trước). Kind NO_SHOW, owed =
 * computeNoShowCompensation (giá trị một buổi, làm tròn lên), paid 0, không có tiền di chuyển, cùng khoá và cùng fingerprint với
 * compensateNoShow thật (nên lời gọi thật đến muộn phát lại bản ghi này và không thể trả client). Caller KHÔNG được đếm buổi đó
 * vào compensatedSessions: chưa có gì được bồi thường.
 */
export function recordNoShowObligation(params: RecordCompensationObligationParams): Promise<NoShowResult & { recordedOnly: true }> {
  return recordCompensationObligation('NO_SHOW', params);
}

export interface RecordCompensationObligationParams {
  transactionId: string;
  price: Prisma.Decimal;
  totalSessions: number;
  rates: RateTable;
  parties: ContractParties;
  label: string;
  /** `PT_LATE_ARRIVAL:<sessionId>` / `PT_NO_SHOW:<sessionId>`: đúng khoá mà bồi thường đã dùng (hoặc sẽ dùng). */
  idempotencyKey: string;
  reason: string;
}

const COMPENSATION_KEY_PREFIX: Record<'NO_SHOW' | 'LATE_ARRIVAL', string> = { NO_SHOW: 'PT_NO_SHOW:', LATE_ARRIVAL: LATE_ARRIVAL_KEY_PREFIX };

async function recordCompensationObligation(
  kind: 'NO_SHOW' | 'LATE_ARRIVAL',
  params: RecordCompensationObligationParams,
): Promise<NoShowResult & { recordedOnly: true }> {
  const { transactionId, price, totalSessions, rates, parties, label, idempotencyKey, reason } = params;
  const prefix = COMPENSATION_KEY_PREFIX[kind];
  if (!idempotencyKey.startsWith(prefix) || idempotencyKey.length <= prefix.length) {
    throw new Error(`record-only ${kind} obligation needs a ${prefix}<sessionId> key`);
  }
  const opMeta = contractOpMeta(kind, { transactionId, price, totalSessions, rates, parties });
  await assertRequestMatchesTransaction({ idempotencyKey, transactionId, price, rates, parties, meta: opMeta });
  const wallets = await resolveWallets(parties);
  const fullOwed = (kind === 'NO_SHOW' ? computeNoShowCompensation(price, totalSessions, rates) : computeLateArrivalCompensation(price, totalSessions, rates)).compensation;

  return walletService.withWallets(wallets.all, transactionId, (ops) =>
    withIdempotentLedgerOp(ops, idempotencyKey, opMeta, async () => {
      // L nằm TRONG giá trị buổi V. No-show chỉ-ghi-nhận chỉ ghi V - (L đã trả + L còn nợ); đi trễ chỉ-ghi-nhận của buổi mà bước
      // no-show / không giao đã nợ V thì không ghi thêm gì.
      let owed = fullOwed;
      const sessionId = sessionIdOfKey(idempotencyKey, prefix);
      if (sessionId && kind === 'NO_SHOW') {
        const cover = await lateCoverage(ops, transactionId, LATE_ARRIVAL_KEY_PREFIX + sessionId, rates);
        if (cover) owed = Prisma.Decimal.max(fullOwed.minus(cover.chargedTotal).minus(cover.openTotal), ZERO);
      } else if (sessionId && kind === 'LATE_ARRIVAL') {
        const prior = await sessionMoneyOps(ops, transactionId, sessionId);
        if (prior.noShow || (prior.resolved?.result as { outcome?: string } | null)?.outcome === 'NOT_DELIVERED') owed = ZERO;
      }
      let obligationId: string | undefined;
      if (owed.greaterThan(0)) {
        obligationId = await recordObligation(ops, {
          key: idempotencyKey,
          transactionId,
          contractRef: label,
          kind,
          party: 'CLIENT',
          owed,
          paid: ZERO,
          reason,
        });
      }
      return {
        compensation: ZERO.toFixed(2),
        charged: { pt: ZERO.toFixed(2), gym: ZERO.toFixed(2), platform: ZERO.toFixed(2) },
        shortfall: owed.toFixed(2),
        owed: owed.toFixed(2),
        paid: ZERO.toFixed(2),
        unpaid: owed.toFixed(2),
        ...(obligationId ? { obligationId } : {}),
        recordedOnly: true as const,
      };
    }),
  );
}

/**
 * Quyết định của chủ dự án (cuối cùng): KHÔNG có việc tự động thu hồi nợ của đối tác bằng cách trừ vào thu nhập của họ, không từ hợp đồng
 * này, không từ hợp đồng nào khác. `recoverReceivables` đã bị gỡ; không biến môi trường hay cấu hình nào đưa nó trở lại. Các dòng
 * PartnerReceivable cũ (tạo trước đây bởi cơ chế nền tảng ứng trước đã gỡ) chỉ còn là lịch sử: không đường tiền nào đọc hay sửa chúng.
 * adjustment-operations.service là công cụ có kiểm toán để ghi quyết định về chúng. Hàm này chỉ cảnh báo, một lần, khi ai đó còn đặt công tắc cũ.
 */
export function warnIfRemovedReceivableRecoveryFlagSet(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.RECEIVABLE_RECOVERY_ENABLED === undefined) return false;
  logger.warn(
    `[ContractLedger] RECEIVABLE_RECOVERY_ENABLED is set ("${String(env.RECEIVABLE_RECOVERY_ENABLED).slice(0, 20)}") but automatic debt recovery was removed: the setting is ignored and every earning is paid in full. Remove it from the environment.`,
  );
  return true;
}
warnIfRemovedReceivableRecoveryFlagSet();

export interface TerminationLedgerResult {
  reason: TerminationReason;
  refund: string;
  entitlement: { pt: string; gym: string; platform: string };
  topUp: { pt: string; gym: string; platform: string };
  returnedToEscrow: string;
  /** Phần hoàn tiền mà các bucket pending không trả nổi, và phần cuối cùng của các bên. */
  shortfall: string;
  /**
   * `owed` là số CLIENT được nhận từ lần kết thúc này (hoàn tiền + bồi thường lỗi-PT từ holdback nếu có), `paid` là phần pending riêng của
   * hợp đồng trả nổi và đã ghi có (`refund` ở trên là phần hoàn tiền trong đó), `unpaid` là chênh lệch: nghĩa vụ OPEN (`obligationId`),
   * không bị nền tảng ứng và không phải nợ của PT. Bình thường paid = owed, unpaid = 0, không có nghĩa vụ.
   */
  owed: string;
  paid: string;
  unpaid: string;
  obligationId?: string;
  /**
   * Chỉ có khi `alreadyReleased` của một bên vượt quyền lợi cuối cùng (bộ đếm của caller đi trước sổ cái). Sổ cái KHÔNG còn thu hồi phần đó
   * từ số dư available gộp của bên đó: nó ghi một sự cố OVER_RELEASED cho admin và để yên mọi số dư.
   */
  overReleased?: Array<{ party: 'PT' | 'GYM' | 'PLATFORM'; amount: string; obligationId: string }>;
  /**
   * Chỉ có khi PT đang có tiền bị giữ trên hợp đồng lúc nó kết thúc (bucket HOLDBACK của giao dịch thanh toán riêng của hợp đồng). Bỏ hẳn
   * field khi không có nên kết quả, và bản lưu để phát lại idempotent, của mọi lần chấm dứt khác giống hệt trước khi field này tồn tại.
   * Tách khỏi `shortfall` ở trên để con số đó giữ nguyên nghĩa với những nơi đang đọc nó.
   */
  ptHoldback?: {
    /** H = h x (thu nhập dự kiến của PT trên hợp đồng) theo đồng nguyên; 0 khi caller không gửi tỷ lệ. */
    target: string;
    /** Số thật sự đang giữ cho PT trên hợp đồng lúc nó kết thúc. */
    held: string;
    /** Luôn 0.00 lúc chấm dứt: không tự động trả gì cho client từ tiền giữ (quyết định của chủ dự án). Khoản lỗi-PT đã xác minh được trả sau bởi holdback-review.service. */
    compensation: string;
    /** Chuyển từ HOLDBACK sang AVAILABLE của PT bởi lần kết thúc này: held - stillHeld. */
    returnedToPt: string;
    /** Vẫn giữ trong HOLDBACK làm dự trữ cho các khoản liên quan của CHÍNH hợp đồng này (mỗi khoản có một mục xem xét bền vững kèm hạn). 0 khi không có rủi ro. */
    stillHeld: string;
    /** Lý do `stillHeld` đang được giữ, theo từng nguyên nhân: OPEN_OBLIGATION / UNSECURED_DISPUTE / UNCOMPUTABLE. */
    reserves: Array<{ kind: string; reserve: string; reason: string }>;
  };
  /**
   * Chỉ có khi lần chấm dứt để lại các buổi chưa phân xử (unresolvedSessions > 0). Bỏ hẳn field khi không có nên mọi kết quả khác,
   * và bản lưu phát lại của nó, giống hệt trước khi field này tồn tại.
   */
  unresolved?: {
    sessions: number;
    /** Số tiền thật sự còn lại trong pending của ba bên cho hợp đồng này, theo đồng nguyên. */
    amountHeld: string;
    /** Cùng số tiền đó theo từng bên: mỗi bên nhận bao nhiêu nếu một buổi được phân xử là đã giao. */
    byParty: { pt: string; gym: string; platform: string };
  };
}

/**
 * Chốt an toàn cuối (P0). Một giao dịch thanh toán chỉ được chấm dứt MỘT lần. Lời gọi terminate đến với khoá idempotency KHÁC sau khi đã có thao tác TERMINATE
 * cho giao dịch (caller lạc, đường code thứ hai) từng thành công với hoàn tiền 0 và ghi một REFUND_SHORT ảo bằng cả giá (đã đo ngày 01/11). Nay bị từ chối 409
 * CONTRACT_ALREADY_TERMINATED trước khi ghi gì. Cùng khoá thì vẫn phát lại câu trả lời lần đầu (withIdempotentLedgerOp trả lời trước khi kiểm tra này chạy).
 */
export class ContractAlreadyTerminatedError extends Error {
  readonly status = 409;
  readonly code = 'CONTRACT_ALREADY_TERMINATED';
  constructor(message: string, readonly details: Record<string, unknown>) {
    super(message);
  }
}

/**
 * Chặn release (race, P0). Ảnh chụp hợp đồng của caller (đã release bao nhiêu, đếm bao nhiêu buổi đã bồi thường) CŨ hơn những gì sổ cái đang giữ: một bước
 * của buổi (release / no-show) đã vào sổ cái sau khi caller lấy số. Chấm dứt trên ảnh chụp cũ sẽ định giá lần kết thúc dựa trên tiền đã di chuyển
 * (đã tái hiện ngày 01/11: lần kết thúc ném "splitThreeWays needs a non-negative total" và để hợp đồng kết thúc dở dang; trước đó cùng race sinh REFUND_SHORT).
 * Bị từ chối 409 TERMINATE_SNAPSHOT_STALE TRƯỚC khi ghi gì: caller phải lấy ảnh chụp mới (park / đối soát).
 */
export class TerminateSnapshotStaleError extends Error {
  readonly status = 409;
  readonly code = 'TERMINATE_SNAPSHOT_STALE';
  constructor(message: string, readonly details: Record<string, unknown>) {
    super(message);
  }
}

/**
 * Gọi DƯỚI các khoá ví (nên không release / no-show nào commit được trong lúc chạy) và SAU bước kiểm tra phát lại idempotent (phát lại không bao giờ bị từ chối).
 * Sổ cái chỉ có thể thấy NHIỀU HƠN caller khi đua: một release mà caller không biết (tổng các kết quả RELEASE_SESSION > alreadyReleased của caller) hoặc một no-show
 * thật (không phải chỉ-ghi-nhận) mà caller chưa đếm. Caller biết NHIỀU HƠN sổ cái (hợp đồng cũ hơn bảng ledger_operations) thì để yên.
 */
async function assertTerminateSnapshotCurrent(
  ops: LedgerOps,
  transactionId: string,
  caller: { alreadyReleased: PartyAmounts; compensatedSessions: number },
): Promise<void> {
  const releases = await ops.tx.ledgerOperation.findMany({ where: { transactionId, kind: 'RELEASE_SESSION' }, select: { key: true, result: true } });
  const seen = NO_AMOUNTS();
  for (const r of releases) {
    const rel = (r.result as { released?: Record<string, string> } | null)?.released;
    if (!rel) continue;
    seen.pt = seen.pt.plus(rel.pt ?? 0);
    seen.gym = seen.gym.plus(rel.gym ?? 0);
    seen.platform = seen.platform.plus(rel.platform ?? 0);
  }
  const noShows = await ops.tx.ledgerOperation.findMany({ where: { transactionId, kind: 'NO_SHOW' }, select: { key: true, result: true } });
  // chỉ no-show ĐÃ di chuyển tiền mới tính (no-show không có quỹ, paid 0, không đổi số dư nào: caller không đếm nó thì không định giá sai được gì)
  const realNoShows = noShows.filter((n) => {
    const r = n.result as { recordedOnly?: boolean; paid?: string } | null;
    return r?.recordedOnly !== true && Number(r?.paid ?? 0) > 0;
  }).length;
  const stale: string[] = [];
  for (const k of ['pt', 'gym', 'platform'] as const) {
    if (seen[k].greaterThan(caller.alreadyReleased[k].plus(0.5))) stale.push(`released to ${k}: ledger ${seen[k].toFixed(2)} > caller ${caller.alreadyReleased[k].toFixed(2)}`);
  }
  if (realNoShows > caller.compensatedSessions) stale.push(`no-show compensations: ledger ${realNoShows} > caller ${caller.compensatedSessions}`);
  if (stale.length > 0) {
    throw new TerminateSnapshotStaleError(`the termination was priced on a stale snapshot (${stale.join('; ')}); nothing was written`, { stale });
  }
}

/** Câu chữ của dòng sổ cái hiển thị cho client theo từng lý do lỗi PT. Luôn chứa từ
 * "compensation": withdrawal.repository#sumRefundSourcedCredits khớp theo từ đó. */
export const PT_FAULT_WORDING: Partial<Record<TerminationReason, string>> = {
  PT_CANCELLED: "the PT's cancellation",
  PT_BANNED: "the PT's removal",
  PT_REPEATED_NO_SHOW: "the PT's repeated no-shows",
};

/**
 * Bước 3: hợp đồng dừng, vì một trong sáu lý do.
 *
 * Một đường code phục vụ tất cả vì kết quả luôn cùng hình dạng:
 *
 *   quyền lợi cuối cùng của một bên = rate × (P − refund)
 *
 * Tức là: hoàn tiền cho client, bù cho mỗi bên từ pending cho đủ phần quyền lợi cuối cùng vượt số đã release, rồi
 * rút sạch các bucket pending của hợp đồng; phần dư là tiền hoàn của client và quay về dưới sự lưu ký của escrow thay cho họ.
 *
 * PT holdback: tiền PT bị giữ trên hợp đồng nằm trong bucket HOLDBACK (không bao giờ ở pending nên việc rút khi hoàn tiền không
 * chạm tới). Lần kết thúc xử lý nó như sau, luôn trong chính thao tác này:
 *
 *   Quyết định của chủ dự án (cuối cùng): KHÔNG tự động trả gì cho client từ tiền giữ, bất kể lý do. PT kết thúc hay huỷ KHÔNG phải
 *   lý do để giữ holdback: client được hoàn đủ từ tiền riêng của hợp đồng, và nếu không còn gì treo thì TOÀN BỘ tiền giữ về thẳng
 *   PT (HOLDBACK -> AVAILABLE) trong cùng thao tác. Chỉ giữ một khoản DỰ TRỮ trong HOLDBACK cho một nghĩa vụ tài chính cụ thể, hiện
 *   có, chưa được đảm bảo của CHÍNH hợp đồng này:
 *     - phần PT gánh của các nghĩa vụ no-show / đi trễ còn MỞ (phần pending riêng của hợp đồng không trả nổi),
 *     - phần của PT trong một tranh chấp chưa được đảm bảo (các buổi chưa phân xử mà pending của hợp đồng không bao phủ),
 *     - hoặc tối đa TOÀN BỘ tiền giữ (UNCOMPUTABLE, kèm lý do) khi có nguyên nhân như vậy nhưng không tính nổi phần của PT.
 *   Mỗi khoản dự trữ có một mục pt_holdback_reviews bền vững (lý do, người xử lý, hạn xem xét). PT_BANNED, bị hạn chế,
 *   SERVICE_DISCONTINUED_BY_PLATFORM và client tự kết thúc cũng không dự trữ gì cho "lỗi của PT".
 *   Khoản dự trữ chỉ được trả theo quyết định của admin (holdback-review.service: VERIFIED / NOT_VERIFIED, bốn mắt, CAS, khoá
 *   idempotency HOLDBACK_FAULT_COMP:<contractId>:<approvalRef>), không bao giờ vượt phần PT đã xác minh, không từ hợp đồng khác,
 *   không bị nền tảng ứng trước, không phải receivable; phần dự trữ còn lại trả về PT.
 *
 *   PT nhận cuối cùng = quyền lợi (khoản dự trữ nếu có vẫn giữ cho họ đến khi có quyết định), tiền đi đường nào cũng vậy.
 *
 * Chạy trong cùng DB transaction đã khoá ví và cùng khoá idempotency với mọi thứ khác, nên nó vào sổ cùng lúc với
 * hoàn tiền hoặc không vào gì, và phát lại không bao giờ ghi hai lần.
 *
 * Buổi chưa phân xử (`unresolvedSessions` = n). Client rời đi khi n buổi chưa chắc đã giao cũng chưa chắc chưa giao: PT báo đã
 * dạy mà client chưa xác nhận, hoặc đang tranh chấp. Hoàn cho client thì PT không được gì cho buổi có thể đã dạy; release thì trả
 * cho buổi có thể chưa dạy. Nên giá trị của chúng (n × giá trị một buổi, cùng đơn vị và cách chia của releaseSession) bị lấy ra khỏi CẢ HAI phía:
 *
 *   refund      = hoàn tiền như thường trên các buổi chắc chắn chưa giao (P × (N − u − c − n)/N,
 *                 làm tròn lên; × 90% với CLIENT_CANCELLED)
 *   entitlement = rate × (P − compensation − refund) − phần giá trị đang giữ của bên đó
 *   held        = n × unit, để nguyên trong pending riêng của mỗi bên cho hợp đồng này
 *
 * và refund + Σ entitlement + held = P − compensation, chính xác đến đồng. Bồi thường lỗi-PT và phần bù holdback tính trên quyền lợi đã
 * giảm này, nên phần của PT trong các buổi chưa phân xử không thể bị trả thành holdback hay bị lấy làm bồi thường.
 * resolveUnresolvedSession sau đó chuyển giá trị giữ của từng buổi cho các bên (DELIVERED) hoặc trả lại client (NOT_DELIVERED).
 */
export async function terminateContract(params: {
  transactionId: string;
  price: Prisma.Decimal;
  totalSessions: number;
  usedSessions: number;
  /** Số buổi đã dùng nhờ bồi thường bằng tiền (PT no-show), không phải do được dạy. Phải tới được computeTermination,
   * nếu không giá trị của buổi đã bồi thường sẽ bị trả lại client lần thứ hai khi huỷ. Mặc định 0. */
  compensatedSessions?: number;
  /**
   * Số buổi PT báo đã giao mà client chưa xác nhận, hoặc đang tranh chấp: không phải đã dùng cũng không phải chưa dùng. Giá trị của
   * chúng bị loại khỏi hoàn tiền và khỏi phần bù của mọi bên, và ở lại trong pending của ba bên cho hợp đồng này, không bị rút, cho đến khi
   * resolveUnresolvedSession settle từng buổi. Số nguyên, 0..(N − used − compensated); giá trị khác ném lỗi trước khi tiền di chuyển.
   * 0 hoặc không có: mọi bút toán như xưa nay.
   */
  unresolvedSessions?: number;
  /** Id các buổi đang giữ, nếu caller biết (xem loadLateArrivalDeductions). */
  unresolvedSessionIds?: string[];
  rates: RateTable;
  reason: TerminationReason;
  /** Số đã chuyển sang bucket available của từng bên, theo từng buổi. */
  alreadyReleased: { pt: Prisma.Decimal; gym: Prisma.Decimal; platform: Prisma.Decimal };
  parties: ContractParties;
  label: string;
  /** Khoá nghiệp vụ `CONTRACT_TERMINATE:<contractId>`: gọi lại cùng khoá thì phát lại kết quả lần đầu
   * thay vì chấm dứt hợp đồng lần thứ hai. */
  idempotencyKey: string;
  /**
   * Tỷ lệ PT holdback CỦA hợp đồng này (0..1), theo snapshot lúc tạo. Không có hoặc 0 nghĩa là hợp đồng không giữ tiền, và chấm dứt
   * settle đúng như trước khi tham số này tồn tại. Nó chỉ dùng để tính trần bồi thường lỗi-PT và mức rủi ro của các buổi chưa phân xử:
   * số tiền ĐANG GIỮ đọc từ sổ cái (các dòng HOLDBACK của hợp đồng), không bao giờ từ tỷ lệ này. Không có fallback sang tỷ lệ toàn nền tảng
   * ở đây hay trong contract-money.ts: caller truyền giá trị của chính hợp đồng hoặc không truyền gì.
   */
  ptHoldbackRate?: Prisma.Decimal;
}): Promise<TerminationLedgerResult> {
  const { transactionId, price, totalSessions, usedSessions, compensatedSessions, unresolvedSessions, unresolvedSessionIds, rates, reason, alreadyReleased, parties, label, idempotencyKey, ptHoldbackRate } = params;

  const outcome = computeTermination(
    { price, totalSessions, usedSessions, compensatedSessions, unresolvedSessions, rates, ptHoldbackRate },
    reason,
  );
  const unresolvedCount = unresolvedSessions ?? 0;
  const holdbackPot = holdbackTarget(price, ptHoldbackRate, rates);
  // Chỉ kiểm tra/lấy fingerprint các field bất biến: usedSessions, compensatedSessions,
  // unresolvedSessions và alreadyReleased được phép khác nhau giữa một lời gọi và lần retry của nó.
  const opMeta = contractOpMeta('TERMINATE', { transactionId, price, totalSessions, rates, parties, reason });
  await assertRequestMatchesTransaction({ idempotencyKey, transactionId, price, rates, parties, meta: opMeta });
  const wallets = await resolveWallets(parties);
  assertGymConsistency(wallets, outcome.entitlement.gym);

  return walletService.withWallets(wallets.all, transactionId, (ops) =>
    withIdempotentLedgerOp(ops, idempotencyKey, opMeta, async () => {
    // Chốt an toàn cuối: mỗi giao dịch chỉ một lần kết thúc, bất kể khoá (dưới khoá ví, sau bước kiểm phát lại).
    if (await contractEndingRecorded(ops, transactionId)) {
      throw new ContractAlreadyTerminatedError('this payment transaction has already been terminated under another idempotency key; nothing was written', { transactionId, idempotencyKey });
    }
    // Chặn release: số của caller không được cũ hơn sổ cái (kiểm dưới khoá ví, sau bước kiểm phát lại).
    await assertTerminateSnapshotCurrent(ops, transactionId, { alreadyReleased, compensatedSessions: compensatedSessions ?? 0 });
    // Các khoản bồi thường đi trễ của hợp đồng lấy từ sổ cái, đọc dưới khoá ví, nên các con số bên dưới (và bản xem trước,
    // đọc cùng dữ kiện) tính đến chúng.
    const lateArrival = await loadLateArrivalDeductions(ops.tx, transactionId, unresolvedCount, unresolvedSessionIds);
    const outcome = computeTermination(
      { price, totalSessions, usedSessions, compensatedSessions, unresolvedSessions, rates, ptHoldbackRate, lateArrival },
      reason,
    );
    const topUp = { pt: ZERO, gym: ZERO, platform: ZERO };
    let shortfall = ZERO;
    // Các bên có `alreadyReleased` do caller gửi lớn hơn quyền lợi cuối cùng.
    const overReleased: Array<{ party: 'PT' | 'GYM' | 'PLATFORM'; amount: Prisma.Decimal }> = [];
    // Tổng khoảng thiếu dương của các bên khác (số họ còn được nhận thêm ngoài phần đã release).
    let positiveGapTotal = ZERO;

    // PT holdback, quyết định dưới khoá ví và từ SỔ CÁI chứ không từ caller: `held` là số PT thật sự có trong HOLDBACK cho hợp đồng này
    // (tỷ lệ mà caller không còn gửi không làm tiền đang giữ biến mất).
    //
    // Quyết định của chủ dự án (cuối cùng): KHÔNG tự động trả gì cho client từ tiền giữ, dù PT huỷ, bị cấm, bị hạn chế hay client khiếu nại.
    // Khoản dự trữ chỉ được GIỮ (bên dưới) cho một nghĩa vụ cụ thể, chưa được đảm bảo của CHÍNH hợp đồng này và do admin có thẩm quyền quyết
    // qua holdback-review.service.ts. Nên lần kết thúc không bao giờ debit HOLDBACK cho client.
    const held = await ptHeld(ops, wallets.ptId, transactionId);
    // Mọi thứ PT đang giữ đều tính là đã trả cho PT ở phần bù bên dưới: hoặc được release cho PT, hoặc giữ làm dự trữ cho một khoản liên quan của
    // CHÍNH hợp đồng này, hoặc (sau này, theo quyết định đã xác minh) trả cho client; không bao giờ bù lần thứ hai.
    const ptAlreadyHas = alreadyReleased.pt.plus(held);

    /**
     * Đưa một bên từ "số đã được trả" tới "số cuối cùng được nợ". Khoảng thiếu dương được bù từ bucket pending
     * của họ; khoảng thiếu âm nghĩa là họ đã được release nhiều hơn quyền lợi cuối cùng, phần dư ghi thành sự cố.
     *
     * `reserve` là tiền pending phải để lại để rút vào khoản ghi có của client, tức bồi thường của PT. Nó chỉ khác 0 khi PT
     * còn được nhận ít nhất chừng đó (xem trần ở trên), nên nó chỉ làm giảm phần bù và không bao giờ tạo thu hồi.
     */
    const settleParty = async (
      walletId: string | null,
      entitlement: Prisma.Decimal,
      released: Prisma.Decimal,
      key: 'pt' | 'gym' | 'platform',
      reserve: Prisma.Decimal = ZERO,
      keepBack: Prisma.Decimal = ZERO,
      /** Số lẻ do làm tròn được cắt khỏi phần bù của bên này để hoàn tiền của client vẫn đủ (xem trimTopUps). */
      trimmed: Prisma.Decimal = ZERO,
    ) => {
      if (!walletId) return;
      const gap = entitlement.minus(released).minus(reserve);
      if (gap.greaterThan(0)) positiveGapTotal = positiveGapTotal.plus(gap);
      if (gap.greaterThan(0)) {
        // `keepBack` là phần của bên này trong các buổi chưa phân xử. Nó nằm trong cùng hũ pending nhưng không phải số bên đó được nợ
        // lúc này, nên một phần bù thấy hũ thiếu (thiếu từ trước) không bao giờ được trả từ nó: nó báo khoảng thiếu.
        const pendingHeld = (await ownPending(ops, walletId, transactionId)).minus(reserve).minus(keepBack);
        const available = pendingHeld.greaterThan(0) ? pendingHeld : ZERO;
        const wanted = gap.minus(trimmed);
        const moving = available.lessThan(wanted) ? available : wanted;
        if (moving.greaterThan(0)) {
          await ops.debit(walletId, moving, `${label} — final settlement`, 'PENDING');
          await ops.credit(walletId, moving, `${label} — final settlement`, 'AVAILABLE');
          topUp[key] = moving;
        }
        shortfall = shortfall.plus(gap.minus(trimmed).minus(moving));
      } else if (gap.lessThan(0)) {
        // Caller nói bên này đã được release nhiều hơn quyền lợi cuối. Sổ sách ghi gì thì câu trả lời KHÔNG BAO GIỜ là rút từ
        // AVAILABLE gộp của bên đó (đó là tiền kiếm từ hợp đồng khác) và KHÔNG BAO GIỜ chuyển sang REVENUE như phần bị mất.
        // Ghi lệch cho admin; nếu tiền thật sự đã chi ra thì pending riêng của hợp đồng sẽ thiếu và hoàn tiền của client
        // hiện ra thành nghĩa vụ chưa trả ở dưới.
        overReleased.push({ party: key === 'pt' ? 'PT' : key === 'gym' ? 'GYM' : 'PLATFORM', amount: gap.abs() });
      }
    };

    // Số lẻ làm tròn. Phép chia ba luôn làm tròn xuống cho PT và gym và đưa phần dư cho nền tảng, ở mọi lần chia: release từng buổi
    // (computeSessionRelease), phần giữ chưa phân xử và quyền lợi cuối cùng. Các phần dư đó không cộng lại giống nhau, nên một bên có
    // thể kết thúc DƯ một hai đồng so với quyền lợi cuối (nền tảng) trong khi bên khác THIẾU chừng đó (phần bù PT / gym): tổng vẫn cân
    // nhưng pending còn lại để rút thiếu vài đồng so với số hoàn mà công thức (và bản xem trước) báo.
    // Client được trả trước: trước khi bù, các phần bù bị cắt theo thứ tự cố định (PT, gym, nền tảng) đúng bằng số mà hoàn tiền
    // sẽ thiếu. Phần dư release do số lẻ gây ra được bù trừ vào đó nên không hiện thành sự cố. Phần vượt hơn nữa KHÔNG phải số lẻ
    // (thiếu thật, hoặc bộ đếm của caller đi trước sổ cái nhiều) và được báo như trước.
    const trim = { pt: ZERO, gym: ZERO, platform: ZERO };
    let trimmedTotal = ZERO;
    {
      const plan: Array<{ key: 'pt' | 'gym' | 'platform'; walletId: string | null; ent: Prisma.Decimal; rel: Prisma.Decimal; reserve: Prisma.Decimal }> = [
        { key: 'pt', walletId: wallets.ptId, ent: outcome.entitlement.pt, rel: ptAlreadyHas, reserve: ZERO },
        { key: 'gym', walletId: wallets.gymId, ent: outcome.entitlement.gym, rel: alreadyReleased.gym, reserve: ZERO },
        { key: 'platform', walletId: wallets.revenueId, ent: outcome.entitlement.platform, rel: alreadyReleased.platform, reserve: ZERO },
      ];
      let projectedDrain = ZERO;
      const topups: Record<string, Prisma.Decimal> = { pt: ZERO, gym: ZERO, platform: ZERO };
      for (const q of plan) {
        if (!q.walletId) continue;
        const own = await ownPending(ops, q.walletId, transactionId);
        const wantedHeld = outcome.unresolvedHeld[q.key];
        const gap = q.ent.minus(q.rel).minus(q.reserve);
        const room = own.minus(q.reserve).minus(wantedHeld);
        const topup = gap.greaterThan(0) ? Prisma.Decimal.min(gap, room.greaterThan(0) ? room : ZERO) : ZERO;
        topups[q.key] = topup;
        const after = own.minus(topup);
        projectedDrain = projectedDrain.plus(after.greaterThan(wantedHeld) ? after.minus(wantedHeld) : ZERO);
      }
      // Chỉ số lẻ được hấp thụ theo cách này (tối đa 2 đồng mỗi buổi của hợp đồng): thiếu lớn hơn là thiếu thật,
      // phần bù đã kiếm của các bên không bị bỏ vì nó; nó thành nghĩa vụ chưa trả với client ở dưới.
      let short = Prisma.Decimal.min(outcome.refund.minus(projectedDrain), new Prisma.Decimal(2 * totalSessions));
      for (const q of plan) {
        if (short.lessThanOrEqualTo(0)) break;
        const cut = Prisma.Decimal.min(short, topups[q.key]);
        trim[q.key] = cut;
        short = short.minus(cut);
        trimmedTotal = trimmedTotal.plus(cut);
      }
    }

    await settleParty(wallets.ptId, outcome.entitlement.pt, ptAlreadyHas, 'pt', ZERO, outcome.unresolvedHeld.pt, trim.pt);
    await settleParty(wallets.gymId, outcome.entitlement.gym, alreadyReleased.gym, 'gym',
      ZERO, outcome.unresolvedHeld.gym, trim.gym);
    await settleParty(wallets.revenueId, outcome.entitlement.platform, alreadyReleased.platform, 'platform',
      ZERO, outcome.unresolvedHeld.platform, trim.platform);

    // Bù trừ số lẻ: phần bị cắt khỏi các phần bù chính là phần release dư mà nó phát sinh.
    if (trimmedTotal.greaterThan(0)) {
      let net = trimmedTotal;
      for (const o of overReleased) {
        const cut = Prisma.Decimal.min(net, o.amount);
        o.amount = o.amount.minus(cut);
        net = net.minus(cut);
      }
    }
    // Phần release dư còn lại vẫn là số lẻ (không phải sự cố) khi không quá các phần dư nguyên đồng mà việc chia theo từng buổi có thể tích lũy
    // (tối đa 2 đồng mỗi buổi của hợp đồng) VÀ phần bù của một bên khác trong chính lần settle này là vế đối của cùng phép làm tròn.
    // Lớn hơn, hoặc không có vế đối đó, là chênh lệch thật và vẫn là sự cố OVER_RELEASED.
    {
      let counterpart = positiveGapTotal.minus(trimmedTotal);
      const dustCeiling = new Prisma.Decimal(2 * totalSessions);
      for (const o of overReleased) {
        if (o.amount.lessThanOrEqualTo(dustCeiling) && o.amount.lessThanOrEqualTo(counterpart)) {
          counterpart = counterpart.minus(o.amount);
          o.amount = ZERO;
        }
      }
      for (let i = overReleased.length - 1; i >= 0; i--) if (overReleased[i].amount.lessThanOrEqualTo(0)) overReleased.splice(i, 1);
    }

    // Rút những gì HỢP ĐỒNG NÀY còn trong ba bucket pending: phần dư đó chính là tiền hoàn của client (cộng phần bị mất nếu có, cộng
    // bồi thường lỗi-PT đã dành ở trên), vẫn đang đứng tên các bên. Chỉ của hợp đồng này: mỗi bucket là một hũ còn chứa tiền chưa kiếm của mọi hợp đồng,
    // membership và giới thiệu khác, và rút cả hũ sẽ hoàn tiền cho client này bằng tiền của người lạ rồi ghi phần dư vào REVENUE.
    //
    // Giá trị các buổi chưa phân xử là ngoại lệ: nó ở lại. Phần của mỗi bên được để trong pending riêng của bên đó cho hợp đồng này
    // (không bao giờ nhiều hơn số pending của hợp đồng thật sự có ở đó, nên bucket không âm và phần thiếu được báo chứ không bịa ra).
    // `kept` là số thật sự đã ở lại.
    let drained = ZERO;
    const kept = { pt: ZERO, gym: ZERO, platform: ZERO };
    for (const [id, key] of [[wallets.ptId, 'pt'], [wallets.gymId, 'gym'], [wallets.revenueId, 'platform']] as const) {
      if (!id) continue;
      const own = await ownPending(ops, id, transactionId);
      const wanted = outcome.unresolvedHeld[key];
      const keep = own.lessThan(wanted) ? own : wanted;
      kept[key] = keep;
      const left = own.minus(keep);
      if (left.greaterThan(0)) {
        await ops.debit(id, left, `${label} — pending released on termination`, 'PENDING');
        drained = drained.plus(left);
      }
    }

    // Số client thật sự trả được dưới dạng HOÀN TIỀN: chỉ phần pending riêng của hợp đồng này đủ tiền. Bồi thường lỗi-PT thì lấy từ bucket
    // HOLDBACK cùng thao tác (vì thế đủ tiền theo thiết kế, compensation <= held). Ghi chú: ở bản hiện tại compensationPaid = ZERO,
    // tức lần kết thúc không tự trả bồi thường từ tiền giữ; khoản đó chỉ được trả theo quyết định của admin.
    const owedToClient = outcome.refund;
    const refundPaid = drained.lessThan(outcome.refund) ? drained : outcome.refund;
    const compensationPaid = ZERO;

    if (refundPaid.greaterThan(0)) {
      await ops.credit(wallets.clientId, refundPaid, `${label} — refund (${reason})`);
      // Escrow không đổi. Tiền mặt chưa rời nền tảng; quyền đòi nó chuyển từ các bucket pending của các bên sang số dư của
      // client. Chỉ khoản chi thật mới debit escrow.
    }

    // Mỗi đồng rút khỏi pending phải có chỗ đến, và hoàn tiền của client phải được cấp đủ. Đối chiếu hai vế.
    const residue = drained.minus(outcome.refund);
    let obligationId: string | undefined;
    if (residue.greaterThan(0)) {
      // Rút nhiều hơn client được nợ: phần dư là phần bị mất của các bên (ví dụ phí huỷ) và thuộc về nền tảng, không phải vô chủ.
      await ops.credit(wallets.revenueId, residue, `${label} — forfeited share`, 'AVAILABLE');
    } else if (residue.lessThan(0)) {
      // Rút ít hơn client được nợ: pending riêng của hợp đồng này vốn đã thiếu. Client được ghi có phần rút được; phần còn lại
      // là nghĩa vụ OPEN, không bị nền tảng ứng, không phải nợ của PT, và KHÔNG trả từ tiền giữ của PT (đó không phải khoản lỗi-PT).
      obligationId = await recordObligation(ops, {
        key: idempotencyKey,
        transactionId,
        contractRef: label,
        kind: 'REFUND_SHORT',
        party: 'CLIENT',
        owed: outcome.refund,
        paid: refundPaid,
      });
    }

    const overReleasedOut: NonNullable<TerminationLedgerResult['overReleased']> = [];
    for (const o of overReleased) {
      const id = await recordObligation(ops, {
        key: `${idempotencyKey}#OVER_RELEASED:${o.party}`,
        transactionId,
        contractRef: label,
        kind: 'OVER_RELEASED',
        party: o.party,
        owed: o.amount,
        paid: ZERO,
      });
      overReleasedOut.push({ party: o.party, amount: o.amount.toFixed(2), obligationId: id });
    }
    const paidToClient = refundPaid.plus(compensationPaid);
    const unpaidToClient = owedToClient.minus(paidToClient);

    // Dữ kiện cho các thao tác sau, chỉ ghi khi còn buổi chưa phân xử (số tiền 0: không số dư nào đổi). Số đếm cho phép
    // resolveUnresolvedSession từ chối buổi nằm ngoài các buổi lần kết thúc này để mở, và cho việc release holdback biết
    // hợp đồng chưa đối soát xong cho đến khi mọi buổi đã được quyết.
    const keptTotal = kept.pt.plus(kept.gym).plus(kept.platform);
    if (unresolvedCount > 0) {
      await ops.credit(wallets.revenueId, ZERO, `${label}${UNRESOLVED_HELD_MARKER}${unresolvedCount}`, 'PENDING');
    }

    // Phần tiền giữ còn lại của PT về lại PT ngay, trừ một khoản DỰ TRỮ cho những gì HỢP ĐỒNG NÀY còn có thể khiến PT phải gánh mà chưa có gì
    // khác của hợp đồng đảm bảo. Dự trữ được tính theo từng nguyên nhân, chỉ trên phần của PT, không bao giờ nhiều hơn số đang giữ, và
    // mỗi nguyên nhân để lại một mục xem xét bền vững (lý do, số tiền, hạn xem xét):
    //   - (không có cho chính lần kết thúc: PT_CANCELLED / PT_REPEATED_NO_SHOW không dự trữ gì vì client được hoàn đủ từ tiền riêng của hợp
    //     đồng nên không có nghĩa vụ nào chưa được đảm bảo. UNCOMPUTABLE bên dưới lo trường hợp có nguyên nhân cụ thể mà không tính nổi.)
    //   - OPEN_OBLIGATION: phần PT gánh của mỗi nghĩa vụ chưa trả còn MỞ của HỢP ĐỒNG NÀY (phần pending của hợp đồng không trả nổi).
    //   - UNSECURED_DISPUTE: phần của PT trong buổi chưa phân xử mà pending của hợp đồng không bao phủ. Khi giá trị buổi đang giữ
    //     trong pending (trường hợp bình thường) thì hoàn tiền của client đã được đảm bảo ở đó nên không giữ gì trong HOLDBACK cho nó.
    // Không tự động tịch thu gì, không giữ cho thứ không liên quan: không có nguyên nhân thì TOÀN BỘ tiền giữ được release ở đây.
    let reserveLeft = held;
    const reserves: Array<{ kind: HoldbackReviewKind; reserve: Prisma.Decimal; reason: string; relatedRef: string | null }> = [];
    const addReserve = (kind: HoldbackReviewKind, want: Prisma.Decimal, reason: string, relatedRef: string | null = null) => {
      const take = Prisma.Decimal.min(want, reserveLeft);
      if (take.lessThanOrEqualTo(0)) return;
      reserves.push({ kind, reserve: take, reason, relatedRef });
      reserveLeft = reserveLeft.minus(take);
    };
    // Chốt của chủ dự án: kết thúc do lỗi PT (PT_CANCELLED / PT_REPEATED_NO_SHOW) tự nó KHÔNG phải nguyên nhân. Client được hoàn đủ từ tiền riêng
    // của hợp đồng lúc kết thúc nên không có khoản lỗi tiềm năng nào để giữ: không có nghĩa vụ cụ thể chưa được đảm bảo ở dưới thì TOÀN BỘ tiền giữ
    // về PT ở đây, bất kể lý do.
    // UNCOMPUTABLE: có nguyên nhân cụ thể (nghĩa vụ PT gánh còn MỞ hoặc buổi chưa phân xử) nhưng không tính nổi phần của PT vì tỷ lệ đã
    // đóng băng của hợp đồng không dùng được; khi đó giữ tối đa toàn bộ số tiền giữ, kèm lý do, đến khi admin quyết định.
    const sizeable = ratesUsable(rates);
    if (!sizeable && held.greaterThan(0)) {
      const open0 = await ops.tx.contractUnpaidObligation.count({
        where: { transactionId, status: { in: [...OBLIGATION_STILL_OWED] }, party: 'CLIENT', kind: { in: [...PT_BORNE_OBLIGATION_KINDS] } },
      });
      if (open0 > 0 || unresolvedCount > 0) {
        addReserve('UNCOMPUTABLE', held, `${open0} open obligation(s) / ${unresolvedCount} unresolved session(s) on this contract, but the PT's share cannot be computed (the contract's frozen rates are not usable), so the whole hold of this contract is kept until an admin decides`);
      }
    }
    if (reserveLeft.greaterThan(0) && sizeable) {
      const open = await ops.tx.contractUnpaidObligation.findMany({
        where: { transactionId, status: { in: [...OBLIGATION_STILL_OWED] }, party: 'CLIENT', kind: { in: [...PT_BORNE_OBLIGATION_KINDS] } },
        orderBy: { createdAt: 'asc' },
        select: { id: true, kind: true, unpaid: true },
      });
      for (const o of open) {
        const want = ptBorneShare(new Prisma.Decimal(o.unpaid), rates);
        addReserve('OPEN_OBLIGATION', want, `an OPEN ${o.kind} obligation of this contract (${new Prisma.Decimal(o.unpaid).toFixed(2)} unpaid, the PT-borne part is ${want.toFixed(2)})`, o.id);
      }
    }
    if (reserveLeft.greaterThan(0) && unresolvedCount > 0 && sizeable) {
      // wanted = phần của PT mà lần kết thúc định giữ trong pending cho các buổi đó; kept = số pending của hợp đồng thật sự đã giữ.
      const unsecured = Prisma.Decimal.max(outcome.unresolvedHeld.pt.minus(kept.pt), ZERO);
      addReserve('UNSECURED_DISPUTE', unsecured, `${unresolvedCount} unresolved session(s): this contract's pending does not cover the PT's share (${unsecured.toFixed(2)})`);
    }
    const reservedTotal = held.minus(reserveLeft);
    for (const r of reserves) await createHoldbackReview(ops, { transactionId, ...r });
    // Không bao giờ trả PT từ HOLDBACK nhiều hơn tổng số họ còn được trả (bất thường thì giữ lại và báo, không ghi có quá);
    // mọi lần kết thúc bình thường không chạm trần này.
    const ptStillOwed = Prisma.Decimal.max(outcome.entitlement.pt.minus(alreadyReleased.pt), ZERO);
    const releasable = Prisma.Decimal.min(held.minus(reservedTotal), ptStillOwed);
    const returnedToPt = await releaseHeldToAvailable(ops, wallets.ptId, transactionId, label, releasable);
    const stillHeld = held.minus(returnedToPt);

    return {
      reason,
      refund: refundPaid.toFixed(2),
      entitlement: {
        pt: outcome.entitlement.pt.toFixed(2),
        gym: outcome.entitlement.gym.toFixed(2),
        platform: outcome.entitlement.platform.toFixed(2),
      },
      topUp: { pt: topUp.pt.toFixed(2), gym: topUp.gym.toFixed(2), platform: topUp.platform.toFixed(2) },
      returnedToEscrow: drained.toFixed(2),
      shortfall: shortfall.plus(residue.lessThan(0) ? residue.abs() : ZERO).toFixed(2),
      owed: owedToClient.toFixed(2),
      paid: paidToClient.toFixed(2),
      unpaid: unpaidToClient.toFixed(2),
      ...(obligationId ? { obligationId } : {}),
      ...(overReleasedOut.length > 0 ? { overReleased: overReleasedOut } : {}),
      // Spread thay vì gán, để key không tồn tại khi không có holdback: `undefined` tường minh sẽ biến mất khi kết quả được lưu thành JSON
      // để phát lại, và lần gọi đầu sẽ khác mọi lần retry của nó.
      ...(held.greaterThan(0)
        ? {
            ptHoldback: {
              target: holdbackPot.toFixed(2),
              held: held.toFixed(2),
              compensation: compensationPaid.toFixed(2),
              returnedToPt: returnedToPt.toFixed(2),
              stillHeld: stillHeld.toFixed(2),
              reserves: reserves.map((r) => ({ kind: r.kind, reserve: r.reserve.toFixed(2), reason: r.reason })),
            },
          }
        : {}),
      ...(unresolvedCount > 0
        ? {
            unresolved: {
              sessions: unresolvedCount,
              amountHeld: keptTotal.toFixed(2),
              byParty: { pt: kept.pt.toFixed(2), gym: kept.gym.toFixed(2), platform: kept.platform.toFixed(2) },
            },
          }
        : {}),
    };
    }),
  );
}

export interface ReleaseHoldbackResult {
  /** Số chuyển từ HOLDBACK sang AVAILABLE của PT bởi lần gọi NÀY. 0 khi không có gì giữ hoặc chưa đến hạn release. */
  released: string;
  /** Số hợp đồng còn trong HOLDBACK sau lần gọi này. */
  heldAfter: string;
  /** Lần kết thúc của hợp đồng đã được ghi trong sổ cái (release không bao giờ đến hạn trước đó). */
  ended: boolean;
  /** Đã kết thúc VÀ không còn khoản dự trữ nào của hợp đồng đang chờ: tiền giữ đến hạn trả, và sau lần gọi này không còn gì. */
  reconciled: boolean;
  /** Khi chưa đối soát xong: cái gì đang giữ phần còn lại (chỉ các mục của CHÍNH hợp đồng này). */
  blockedBy?: { notEnded?: true; openReviews: Array<{ kind: string; reserve: string; reviewBy: string; overdue: boolean }> };
}

/**
 * Release phần tiền còn giữ cho PT trên một hợp đồng, do sweep gọi.
 *
 * Chỉ đến hạn khi hợp đồng đã kết thúc (TERMINATE của nó đã ghi trong sổ cái) VÀ không còn khoản dự trữ nào đang chờ. Dự trữ là một mục xem xét
 * bền vững do lần kết thúc ghi (OPEN_OBLIGATION / UNSECURED_DISPUTE / UNCOMPUTABLE):
 *   - OPEN_OBLIGATION tự đóng khi nghĩa vụ đó không còn nợ (đã resolve / waive / trả và xác minh);
 *   - UNSECURED_DISPUTE tự đóng khi mọi buổi đang giữ của hợp đồng đã được quyết;
 *   - UNCOMPUTABLE CHỈ đóng bằng quyết định của admin (holdback-review.service); sweep không bao giờ quyết chúng nên không thể
 *     trả hay release tiền mà vẫn cần ai đó phán xét.
 * Khi đó TOÀN BỘ tiền giữ về AVAILABLE của PT, bằng một cặp dòng. Không bao giờ sớm (lời gọi trên hợp đồng đang chạy không đổi gì và
 * nói lý do), không bao giờ hai lần (số tiền suy từ các dòng HOLDBACK của chính hợp đồng mà lần release làm rỗng, nên lần gọi thứ hai hay
 * đồng thời không thấy gì), không từ hay cho hợp đồng khác.
 *
 * Lần kết thúc đã release mọi thứ không bị dự trữ ngay trong thao tác TERMINATE, sweep chỉ nhặt phần còn lại. Số tiền đọc từ sổ cái và
 * ghi vào sổ cái trong một transaction, nên không thể release mà không ghi nhận.
 *
 * Câu trả lời cuối (đã kết thúc, không còn gì chờ) được lưu dưới khoá nghiệp vụ (`HOLDBACK_RELEASE:<contractId>`) để phát lại trả cùng số tiền;
 * câu trả lời chưa cuối thì không bao giờ được lưu (lần sweep sau phải release được phần còn lại).
 */
export async function releasePtHoldback(params: {
  transactionId: string;
  parties: ContractParties;
  label: string;
  /** Khoá nghiệp vụ `HOLDBACK_RELEASE:<contractId>`. */
  idempotencyKey: string;
}): Promise<ReleaseHoldbackResult> {
  const { transactionId, parties, label, idempotencyKey } = params;
  const opMeta = contractOpMeta('RELEASE_HOLDBACK', { transactionId, parties });
  await assertRequestMatchesTransaction({ idempotencyKey, transactionId, parties, meta: opMeta });
  const wallets = await resolveWallets(parties);

  return walletService.withWallets(wallets.all, transactionId, async (ops) => {
    const stored = await ops.tx.ledgerOperation.findUnique({ where: { key: idempotencyKey } });
    if (stored) return stored.result as unknown as ReleaseHoldbackResult;

    const ended = await contractEndingRecorded(ops, transactionId);
    const heldBefore = await ptHeld(ops, wallets.ptId, transactionId);
    const unresolved = await unresolvedRemaining(ops, wallets.revenueId, transactionId);

    // Đóng các khoản dự trữ mà nguyên nhân đã hết; cái nào còn chờ thì chặn việc release.
    const reviews = await ops.tx.ptHoldbackReview.findMany({ where: { transactionId, status: 'OPEN' }, orderBy: { createdAt: 'asc' } });
    const waiting: typeof reviews = [];
    const closable: string[] = [];
    for (const r of reviews) {
      let cleared = false;
      if (r.kind === 'OPEN_OBLIGATION') {
        const ob = r.relatedRef ? await ops.tx.contractUnpaidObligation.findUnique({ where: { id: r.relatedRef }, select: { status: true, unpaid: true } }) : null;
        cleared = !ob || !(OBLIGATION_STILL_OWED as readonly string[]).includes(ob.status) || new Prisma.Decimal(ob.unpaid).lessThanOrEqualTo(0);
      } else if (r.kind === 'UNSECURED_DISPUTE') {
        cleared = unresolved === 0;
      }
      if (ended && cleared) closable.push(r.id);
      else waiting.push(r);
    }
    const reconciled = ended && waiting.length === 0;

    if (!reconciled) {
      const now = Date.now();
      return {
        released: '0.00',
        heldAfter: heldBefore.toFixed(2),
        ended,
        reconciled: false,
        blockedBy: {
          ...(ended ? {} : { notEnded: true as const }),
          openReviews: waiting.map((r) => ({ kind: r.kind, reserve: new Prisma.Decimal(r.reserve).toFixed(2), reviewBy: r.reviewBy.toISOString(), overdue: r.reviewBy.getTime() < now })),
        },
      };
    }

    const released = await releaseHeldToAvailable(ops, wallets.ptId, transactionId, label, heldBefore);
    if (closable.length > 0) {
      await ops.tx.ptHoldbackReview.updateMany({ where: { id: { in: closable }, status: 'OPEN' }, data: { status: 'RELEASED_AUTO', decidedAt: new Date(), decidedBy: 'SYSTEM', releasedToPt: new Prisma.Decimal(0), note: 'the cause of this reserve cleared; the hold was released' } });
    }
    const result: ReleaseHoldbackResult = { released: released.toFixed(2), heldAfter: heldBefore.minus(released).toFixed(2), ended: true, reconciled: true };
    await ops.tx.ledgerOperation.create({
      data: {
        key: idempotencyKey,
        result: result as unknown as Prisma.InputJsonValue,
        requestFingerprint: opMeta.fingerprint,
        transactionId: opMeta.transactionId,
        kind: opMeta.kind,
      },
    });
    logger.info(`[ContractLedger] ${label}: PT holdback of ${released.toFixed(2)} released (contract ended, nothing reserved any more)`);
    return result;
  });
}

export interface ResolveUnresolvedResult {
  outcome: 'DELIVERED' | 'NOT_DELIVERED';
  /** Giá trị một buổi, cùng đơn vị mà releaseSession dùng. */
  unit: string;
  /**
   * Số THẬT SỰ đã di chuyển. DELIVERED: phần của mỗi bên từ PENDING sang AVAILABLE (client 0).
   * NOT_DELIVERED: phần của mỗi bên ra khỏi pending của họ (pt/gym/platform) và, trong `client`, tổng số ghi có vào ví client.
   */
  moved: { pt: string; gym: string; platform: string; client: string };
  /** Chỉ có khi buổi có bồi thường đi trễ, được trừ khỏi phần đã giữ cho nó. */
  lateArrivalDeducted?: { pt: string; gym: string; platform: string };
  /**
   * Phần giá trị của buổi mà pending riêng của hợp đồng không trả nổi (unit − Σ moved), để sổ cái thiếu hiện ra
   * thay vì bị che đi. "0.00" khi sổ cái lành mạnh.
   */
  shortfall: string;
}

/** Bị từ chối trước khi tiền di chuyển; route map sang 409. */
export class UnresolvedSessionError extends Error {
  constructor(public readonly code: 'NO_UNRESOLVED_HELD' | 'ALL_UNRESOLVED_RESOLVED', message: string) {
    super(message);
  }
}

/**
 * Một buổi bị để lại chưa phân xử khi hợp đồng kết thúc (`unresolvedSessions` của terminateContract) nay đã được quyết.
 * Giá trị đang giữ cho nó là giá trị một buổi, `unit = floor(P / N)`, chia ba đúng như releaseSession chia, nằm trong
 * pending của các bên cho hợp đồng này.
 *
 *   DELIVERED      Buổi đã được dạy: phần của mỗi bên đi PENDING → AVAILABLE, cùng các dòng mà releaseSession ghi, kể cả việc
 *                  thu hồi nợ PT hay gym nợ nền tảng từ số vừa kiếm. KHÔNG áp PT holdback, và `ptHoldbackRate` (nhận để
 *                  caller gửi cùng body như release-session) chỉ được kiểm tra hợp lệ: hợp đồng đã xong, và lần kết thúc
 *                  để mở buổi này đã trả hũ tiền giữ ra (như mọi lần kết thúc không do lỗi PT) và đã ghi lại. Giữ phần của PT
 *                  thêm lần nữa sẽ kẹt nó trong hợp đồng không còn buổi nào để release, và trả PT ít hơn cùng một buổi
 *                  được xác nhận trước khi client rời đi.
 *   NOT_DELIVERED  Buổi không được dạy: ba phần bị rút khỏi pending của các bên và ghi có cho client trong MỘT dòng sổ cái riêng
 *                  có mô tả chứa "refund" (withdrawal.repository#sumRefundSourcedCredits khớp theo từ này nên client rút được).
 *                  Escrow không đổi: tiền mặt chưa rời đi; quyền đòi nó chuyển từ các bên sang client.
 *
 * Đảm bảo.
 *  · Chỉ tiền của chính hợp đồng: mọi số tiền bị kẹp vào `ownPending` (các dòng mang id giao dịch CỦA hợp đồng này) nên pending của
 *    hợp đồng, membership hay giới thiệu bên cạnh không với tới được và không bucket nào âm. Phần hợp đồng không trả nổi báo ở
 *    `shortfall`, không bịa ra, không ứng trước.
 *  · Đúng một lần cho mỗi buổi, một chiều duy nhất: khoá nghiệp vụ `UNRESOLVED_SESSION:<sessionId>` đi qua withIdempotentLedgerOp, nên
 *    retry, hoặc cùng buổi được phân xử theo chiều ngược lại, nhận lại kết quả đầu tiên và không ghi gì.
 *  · Chỉ cho hợp đồng thật sự đã kết thúc với buổi chưa phân xử, và chỉ bấy nhiêu buổi: terminateContract để lại hai dòng marker số tiền 0
 *    trong bucket pending của nền tảng (số buổi đang giữ, và một dòng cho mỗi lần phân xử). Thiếu chúng thì lời gọi này bị từ chối (409
 *    ở phía trên); nếu không nó có thể ăn pending của các buổi chưa giao của một hợp đồng ĐANG CHẠY, hoặc của buổi thứ hai không ai để mở.
 *  · Làm tròn. Mọi thứ ở đây là đồng nguyên và bằng đúng số releaseSession sẽ chuyển cho buổi đó. Phần lẻ dưới một đồng của P / N không thuộc
 *    giá trị đang giữ; nó đã vào các bên cùng lần settle lúc rời đi, nên sau khi mọi buổi được phân xử, tổng của client có thể thấp hơn nhiều nhất
 *    một đồng cho mỗi buổi NOT_DELIVERED so với việc phân loại buổi đó là chưa dùng ngay từ đầu; không bao giờ nhiều hơn, không bịa từ bên khác.
 */
export async function resolveUnresolvedSession(params: {
  transactionId: string;
  price: Prisma.Decimal;
  totalSessions: number;
  rates: RateTable;
  parties: ContractParties;
  label: string;
  /** Khoá nghiệp vụ `UNRESOLVED_SESSION:<sessionId>`. */
  idempotencyKey: string;
  outcome: 'DELIVERED' | 'NOT_DELIVERED';
  /** Chỉ được kiểm tra hợp lệ, xem DELIVERED ở trên. */
  ptHoldbackRate?: Prisma.Decimal;
  /** Caller xác nhận việc đi trễ của buổi này đã được xác minh (xem settleLateOpen). */
  settleLateOpen?: boolean;
}): Promise<ResolveUnresolvedResult> {
  const { transactionId, price, totalSessions, rates, parties, label, idempotencyKey, outcome, ptHoldbackRate } = params;
  if (outcome !== 'DELIVERED' && outcome !== 'NOT_DELIVERED') throw new Error(`unknown outcome ${String(outcome)}`);
  assertHoldbackRateValid(ptHoldbackRate);
  const opMeta = contractOpMeta('RESOLVE_UNRESOLVED', { transactionId, price, totalSessions, rates, parties, reason: outcome });
  await assertRequestMatchesTransaction({ idempotencyKey, transactionId, price, rates, parties, meta: opMeta });
  const wallets = await resolveWallets(parties);
  const rel = computeSessionRelease(price, totalSessions, rates);
  assertGymConsistency(wallets, rel.gym);

  return walletService.withWallets(wallets.all, transactionId, (ops) =>
    withIdempotentLedgerOp(ops, idempotencyKey, opMeta, async () => {
      const markerWhere = { walletId: wallets.revenueId, transactionId, bucket: 'PENDING' as const };
      const heldMarker = await ops.tx.walletLedgerEntry.findFirst({
        where: { ...markerWhere, description: { contains: UNRESOLVED_HELD_MARKER } },
        select: { description: true },
      });
      const openedWith = heldMarker?.description ? Number(heldMarker.description.split(UNRESOLVED_HELD_MARKER).pop()) : 0;
      if (!heldMarker || !Number.isInteger(openedWith) || openedWith <= 0) {
        throw new UnresolvedSessionError('NO_UNRESOLVED_HELD', `contract transaction ${transactionId} was not ended with unresolved sessions`);
      }
      const alreadyResolved = await ops.tx.walletLedgerEntry.count({
        where: { ...markerWhere, description: { contains: UNRESOLVED_RESOLVED_MARKER } },
      });
      if (alreadyResolved >= openedWith) {
        throw new UnresolvedSessionError('ALL_UNRESOLVED_RESOLVED', `all ${openedWith} unresolved session(s) of contract transaction ${transactionId} are already resolved`);
      }

      const moved = { pt: ZERO, gym: ZERO, platform: ZERO };
      // Giá trị đang giữ của buổi có bồi thường đi trễ là (phần chia - phần của bên đó trong khoản bồi thường).
      // Nghĩa vụ đi trễ còn MỞ của buổi này được trả cho client Ở ĐÂY, từ giá trị đang giữ cho nó, trước khi phần còn lại được phân xử.
      const lateOpen = await settleLateOpen(ops, { transactionId, wallets, rates, opKey: idempotencyKey, lateKey: lateArrivalKeyFor(idempotencyKey), flag: !!params.settleLateOpen, sessionLimit: rel.unit, reserve: NO_AMOUNTS(), label, afterEndingOk: true });
      const lateDeduction = lateOpen.deduction;
      const dueOf = (full: Prisma.Decimal, key: 'pt' | 'gym' | 'platform') =>
        lateDeduction ? Prisma.Decimal.max(full.minus(lateDeduction[key]), ZERO) : full;
      const parts: Array<{
        key: 'pt' | 'gym' | 'platform';
        walletId: string | null;
        amount: Prisma.Decimal;
      }> = [
        { key: 'pt', walletId: wallets.ptId, amount: dueOf(rel.pt, 'pt') },
        { key: 'gym', walletId: wallets.gymId, amount: dueOf(rel.gym, 'gym') },
        { key: 'platform', walletId: wallets.revenueId, amount: dueOf(rel.platform, 'platform') },
      ];

      for (const part of parts) {
        if (!part.walletId || part.amount.lessThanOrEqualTo(0)) continue;
        const own = await ownPending(ops, part.walletId, transactionId);
        const moving = own.lessThan(part.amount) ? own : part.amount;
        if (moving.lessThanOrEqualTo(0)) {
          logger.warn(`[ContractLedger] ${part.key} pending empty for ${label} — nothing to move for the unresolved session`);
          continue;
        }
        if (outcome === 'DELIVERED') {
          await ops.debit(part.walletId, moving, `${label} — unresolved session delivered (release to available)`, 'PENDING');
          await ops.credit(part.walletId, moving, `${label} — session earned`, 'AVAILABLE');
        } else {
          await ops.debit(part.walletId, moving, `${label} — unresolved session not delivered (pending returned)`, 'PENDING');
        }
        moved[part.key] = moving;
      }

      const movedTotal = moved.pt.plus(moved.gym).plus(moved.platform);
      let toClient = ZERO;
      if (outcome === 'NOT_DELIVERED' && movedTotal.greaterThan(0)) {
        toClient = movedTotal;
        await ops.credit(wallets.clientId, toClient, `${label} — refund (unresolved session not delivered)`);
      }
      await ops.credit(wallets.revenueId, ZERO, `${label}${UNRESOLVED_RESOLVED_MARKER}${outcome}`, 'PENDING');

      return {
        outcome,
        unit: rel.unit.toFixed(2),
        moved: {
          pt: moved.pt.toFixed(2),
          gym: moved.gym.toFixed(2),
          platform: moved.platform.toFixed(2),
          client: toClient.plus(lateOpen.paidNowTotal).toFixed(2),
        },
        shortfall: dueOf(rel.pt, 'pt').plus(dueOf(rel.gym, 'gym')).plus(dueOf(rel.platform, 'platform')).minus(movedTotal).toFixed(2),
        ...(lateDeduction ? { lateArrivalDeducted: amountsToStrings(lateDeduction) } : {}),
        ...(lateOpen.info ? { lateOpenSettled: lateOpen.info } : {}),
      };
    }),
  );
}

/** Đọc các bucket của ví mà không khoá, chỉ để hiển thị và đối soát. */
export async function readWallet(ownerType: 'CLIENT' | 'PT' | 'GYM' | 'PLATFORM', ownerId: string) {
  const w = await walletService.getOrCreateWallet(ownerType, ownerId);
  return {
    id: w.id,
    ownerType: w.ownerType,
    ownerId: w.ownerId,
    availableBalance: w.availableBalance.toFixed(2),
    pendingBalance: w.pendingBalance.toFixed(2),
    status: w.status,
  };
}

export { prisma as ledgerPrisma };
