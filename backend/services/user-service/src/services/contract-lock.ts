import os from "node:os";
import { ContractStatus, Prisma } from "../generated/prisma";
import { prisma } from "../repositories/profile.repository";
import { contractRepository } from "../repositories/contract.repository";
import { sessionSettlementRepository } from "../repositories/session-settlement.repository";

/**
 * Mutex theo từng hợp đồng (advisory lock trong transaction, cùng hàm sinh khoá mà bookSession đã lấy SAU khoá PT:
 * PT trước, hợp đồng sau, không bao giờ ngược lại).
 *
 * Hai việc phải là MỘT sự kiện có thứ tự trên một hợp đồng:
 *   (a) "hợp đồng đã kết thúc": lệnh tiền và việc ghi trạng thái có điều kiện của settleContractTermination, và
 *   (b) "một bước tiền của buổi tập đã xảy ra": việc claim đổi buổi sang đã giao / tính vào hợp đồng, khoản tính phí khi huỷ muộn,
 *       tiền đền khi PT vắng mặt, tiền đền của sweep đóng phòng, một lần thử lại tất toán.
 * Ai lấy khoá trước thì thắng; bên kia thấy kết quả. Nhờ vậy ảnh chụp của việc kết thúc về
 * {số buổi đã dùng / đã đền, đã giải ngân, buổi đang chờ / đang tranh chấp} được chụp hoàn toàn trước hoặc hoàn toàn sau mọi bước như vậy, và
 * một buổi được quyết định SAU khi hợp đồng kết thúc nhận biết được là buổi mà payment-service đã GIỮ giá trị của nó lúc kết thúc.
 *
 * Khoá chỉ là mutex: không ghi gì qua connection của riêng nó (`fn` dùng client chung hoặc `tx` được đưa vào), nên lỗi trong `fn`
 * chỉ rollback mỗi cái khoá.
 *
 * ── Quy tắc về tài nguyên (đánh giá việc giữ khoá qua lời gọi mạng) ───────────────────────────────────────────────
 *  1. THỨ TỰ KHOÁ. Khoá PT (hashtext(ptUserId)) trước, khoá hợp đồng sau, không bao giờ ngược lại. `fn` không được lấy khoá PT và không
 *     được gọi lại withContractLock (gọi lồng cần connection THỨ HAI của pool trong khi connection này đang chờ chính nó: tự deadlock tới
 *     khi transaction hết hạn). Các bước kết thúc/hoàn thành hợp đồng (checkAndCompleteContract, có lấy khoá) vì vậy chạy SAU khi nhả khoá.
 *  2. NGƯỜI CHỜ KHÔNG GIỮ CONNECTION DB. Transaction khoá là một connection của pool. Trước đây request chờ khoá do request khác giữ cũng giữ
 *     connection của mình trong lúc chờ, nên N request đồng thời trên một hợp đồng chiếm N connection, và bên đang giữ khoá, cần thêm
 *     một connection cho việc của nó, bị đói. Giờ các lời gọi cùng hợp đồng trong tiến trình này xếp hàng trong bộ nhớ (FIFO), chỉ đầu hàng
 *     mới mở transaction. Giới hạn toàn tiến trình số bên giữ khoá (mặc định khoảng nửa pool) chừa connection cho việc của họ,
 *     nên việc kết thúc đồng thời các hợp đồng KHÁC NHAU cũng không làm cạn pool.
 *  3. Khoá do tiến trình KHÁC giữ (nhiều replica) chỉ được chờ tối đa LOCK_WAIT_MS (`lock_timeout`, 55P03); bên gọi nhận 503 CONTRACT_LOCK_BUSY
 *     thay vì một connection bị treo hàng phút. Thời gian chờ bị chặn để không ăn vào `timeout` của transaction: nếu transaction hết hạn
 *     trong khi `fn` còn chạy, advisory lock sẽ bị nhả ngay dưới chân nó và loại trừ lẫn nhau lặng lẽ biến mất.
 *  4. `fn` được phép chạy bao lâu. Việc lâu nhất bên trong là một lời gọi payment-service; payment.client.ts giới hạn mọi lời gọi
 *     (10-20 giây, không retry). Lượt thử của việc kết thúc bị chặn bởi SETTLEMENT_DRAIN_LIMIT x 15 giây + 20 giây + vài truy vấn, thấp
 *     hơn nhiều so với TX_TIMEOUT_MS (contract-lock-bounds.test.ts cố định phép tính này).
 */
export const LOCK_WAIT_MS = 30_000;
export const TX_MAX_WAIT_MS = 15_000;
export const TX_TIMEOUT_MS = 120_000;

export const CONTRACT_ENDED = "CONTRACT_ENDED";
export const SESSION_ALREADY_PROCESSED = "SESSION_ALREADY_PROCESSED";
export const SESSION_STATE_NOT_ALLOWED = "SESSION_STATE_NOT_ALLOWED";
export const CONTRACT_LOCK_BUSY = "CONTRACT_LOCK_BUSY";
export const SESSION_SETTLEMENT_PENDING = "SESSION_SETTLEMENT_PENDING";
/**
 * Việc kết thúc hợp đồng đã được CHẤP NHẬN (ghi bền) nhưng payment-service chưa xác nhận tiền. Mọi hành động tạo hoặc đổi nghĩa vụ tiền trên
 * hợp đồng (đặt lịch, báo xong, xác nhận / tự xác nhận, luồng no-show và đến muộn, giải ngân, đền bù, chặn ngày, đóng phòng, phán quyết admin)
 * đều bị TỪ CHỐI bằng mã này, không xếp hàng. Các thao tác đọc vẫn chạy. Việc kết thúc vẫn tiếp tục (lần gọi lại của bên gọi, hoặc sweep tất toán,
 * hoàn tất nó với CÙNG lý do đã ghi, không tính lại gì) và việc từ chối chấm dứt khi nó được xác nhận.
 */
export const CONTRACT_ENDING = "CONTRACT_ENDING";
/** The ending's recorded intent and payment-service's answer disagree (another reason / held count): needs a human. */
export const CONTRACT_ENDING_CONFLICT = "CONTRACT_ENDING_CONFLICT";
export const PT_LOCK_BUSY = "PT_LOCK_BUSY";

/** A deliberate, coded business refusal (the controllers spread `code` into the JSON body, see errorCodeBody). */
export function codedError(message: string, status: number, code: string): Error & { status: number; code: string } {
  return Object.assign(new Error(message), { status, code });
}

/** D59 - see {@link CONTRACT_ENDING}. */
export function contractEndingError() {
  return codedError(
    "Hợp đồng đang được kết thúc: yêu cầu kết thúc đã được ghi nhận nhưng khoản tiền chưa được xác nhận xong. Thao tác này tạm thời chưa thực hiện được - hệ thống sẽ tự hoàn tất, vui lòng thử lại sau ít phút.",
    409,
    CONTRACT_ENDING,
  );
}

/** D45 / L2 - the contract the session belongs to has ended: nothing money-triggering may be done on its sessions. */
export function contractEndedError() {
  return codedError(
    "Hợp đồng đã kết thúc - buổi tập này không còn thuộc một hợp đồng đang chạy nên không thực hiện được thao tác này.",
    409,
    CONTRACT_ENDED,
  );
}

/** D54 - the session was already decided by someone else (another request, a sweep): this request changed nothing. */
export function sessionAlreadyProcessedError(message = "Buổi tập đã được xử lý bởi một thao tác khác - yêu cầu này không thay đổi gì.") {
  return codedError(message, 409, SESSION_ALREADY_PROCESSED);
}

/**
 * A compare-and-set on a session was lost. Say WHY, as a business error: the contract ended meanwhile
 * (CONTRACT_ENDED) or another request already decided the session (SESSION_ALREADY_PROCESSED). Never a silent no-op.
 */
export async function throwSessionRaceLost(contractId: string): Promise<never> {
  const c = await contractRepository.findById(contractId);
  if (c && c.status !== ContractStatus.ACTIVE) throw contractEndedError();
  // The ending was accepted and has called the session off, but its money is not confirmed yet (D59).
  if (c && (await sessionSettlementRepository.hasUnconfirmedTermination(contractId))) throw contractEndingError();
  throw sessionAlreadyProcessedError();
}

/** True while the contract's ending is recorded but not confirmed by payment-service (a RUNNING contract only). */
export async function isContractEnding(contractId: string, db?: Prisma.TransactionClient): Promise<boolean> {
  return sessionSettlementRepository.hasUnconfirmedTermination(contractId, db);
}

/** D59 - refuse (409 CONTRACT_ENDING) when the contract's ending is recorded but not confirmed. Call it under the contract lock. */
export async function assertNotEnding(contractId: string, db?: Prisma.TransactionClient): Promise<void> {
  if (await isContractEnding(contractId, db)) throw contractEndingError();
}

// ── in-process queue + holder cap ───────────────────────────────────────────────────────────────────────────────

const tails = new Map<string, Promise<void>>();

/** FIFO per key. Resolves when every earlier caller of the same key has released; returns this caller's release. */
async function enterQueue(key: string): Promise<() => void> {
  const prev = tails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => (release = r));
  const tail = prev.then(() => mine);
  tails.set(key, tail);
  await prev;
  return () => {
    release();
    if (tails.get(key) === tail) tails.delete(key);
  };
}

/** The pool Prisma opens: `connection_limit` of DATABASE_URL, else its default (physical CPUs x 2 + 1). */
export function poolSizeOf(url = process.env.DATABASE_URL ?? ""): number {
  const m = /[?&]connection_limit=(\d+)/.exec(url);
  const n = m ? Number(m[1]) : os.cpus().length * 2 + 1;
  return Math.max(1, n);
}

/** Lock holders allowed at once: each needs its lock connection PLUS at least one more for its own work. */
export function defaultMaxHolders(poolSize = poolSizeOf()): number {
  const fromEnv = Number(process.env.CONTRACT_LOCK_MAX_HOLDERS);
  if (Number.isInteger(fromEnv) && fromEnv > 0) return fromEnv;
  return Math.max(1, Math.floor((poolSize - 1) / 2));
}

class Semaphore {
  private free: number;
  private waiters: Array<() => void> = [];
  constructor(private readonly size: number) {
    this.free = size;
  }
  async acquire(): Promise<() => void> {
    if (this.free > 0) this.free--;
    else await new Promise<void>((r) => this.waiters.push(r));
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const next = this.waiters.shift();
      if (next) next();
      else this.free++;
    };
  }
  get capacity() {
    return this.size;
  }
}
const holders = new Semaphore(defaultMaxHolders());

function isLockTimeout(e: unknown): boolean {
  const msg = String((e as any)?.message ?? "");
  return /55P03|lock timeout/i.test(msg) || (e as any)?.meta?.code === "55P03";
}

/** Takes the contract's advisory lock on `tx` (bounded wait: 503 CONTRACT_LOCK_BUSY), then clears the wait bound. */
async function acquireContractLock(tx: Prisma.TransactionClient, contractId: string, waitMs?: number): Promise<void> {
  await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = ${waitMs ?? Math.floor(Number(process.env.CONTRACT_LOCK_WAIT_MS) || LOCK_WAIT_MS)}`);
  try {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${contractId}))`;
  } catch (e) {
    if (isLockTimeout(e)) {
      throw codedError("Hợp đồng đang được xử lý bởi một thao tác khác - vui lòng thử lại sau ít phút.", 503, CONTRACT_LOCK_BUSY);
    }
    throw e;
  }
  // The wait is over; whatever `fn` does behaves exactly as it did before this setting existed.
  await tx.$executeRawUnsafe("SET LOCAL lock_timeout = 0");
}

export async function withContractLock<T>(
  contractId: string,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
  opts: { maxWait?: number; timeout?: number } = {},
): Promise<T> {
  const leaveQueue = await enterQueue(contractId);
  let leaveHolders: (() => void) | undefined;
  try {
    leaveHolders = await holders.acquire();
    return await prisma.$transaction(
      async (tx) => {
        await acquireContractLock(tx, contractId);
        return fn(tx);
      },
      { maxWait: opts.maxWait ?? TX_MAX_WAIT_MS, timeout: opts.timeout ?? TX_TIMEOUT_MS },
    );
  } finally {
    leaveHolders?.();
    leaveQueue();
  }
}

// ── the PT lock (Phase 0 / D58 unit 4) ──────────────────────────────────────────────────────────────────────────────

/**
 * The PT's schedule / restriction lock (`hashtext(ptUserId)`, transaction-scoped) had no `lock_timeout`, no in-process
 * queue and the default 5 s Prisma transaction timeout (audit G6): behind a held contract lock every booking /
 * confirmation / completion of that PT, and of its OTHER contracts, waited ~8 s and died with 500 "Transaction already
 * closed", holding a pool connection the whole time. Now it behaves like the contract lock:
 *   - waiters of one PT in this process queue in memory first and hold NO connection while they wait;
 *   - the process-wide holder cap applies (a lock transaction needs a second connection for its own work);
 *   - a lock held by ANOTHER process is waited for at most PT_LOCK_WAIT_MS (`lock_timeout`), then 503 PT_LOCK_BUSY;
 *   - the transaction timeout is explicit and far above the wait, so the wait can never outlive its transaction.
 * LOCK ORDER (unchanged, now in one place): PT lock first, contract lock second. `fn` must never take a PT lock.
 * Since an ending no longer holds the contract lock across payment-service calls (it holds it for milliseconds - see
 * contract-payout.service.ts), the only long waits left are lock holders doing local DB work.
 */
export const PT_LOCK_WAIT_MS = 15_000;
const ptLockWaitMs = () => Math.floor(Number(process.env.PT_LOCK_WAIT_MS) || PT_LOCK_WAIT_MS);

/**
 * How long a transaction that ALREADY HOLDS the PT lock waits for the contract lock. While it waits it blocks every other
 * schedule operation of that PT (including those of the PT's unrelated contracts - audit G6 head-of-line coupling), so the wait
 * is short: since an ending no longer holds the contract lock across payment-service calls, every legitimate holder keeps it for
 * milliseconds, and a longer wait means something pathological (another process stuck on it) - answer 503 CONTRACT_LOCK_BUSY and let go.
 */
export const PT_HELD_CONTRACT_WAIT_MS = 3_000;
const ptHeldContractWaitMs = () => Math.floor(Number(process.env.PT_HELD_CONTRACT_WAIT_MS) || PT_HELD_CONTRACT_WAIT_MS);

/** Prisma interactive-transaction options for ANY transaction that takes the PT lock (see above). */
export function ptTxOptions(): { maxWait: number; timeout: number } {
  return { maxWait: TX_MAX_WAIT_MS, timeout: TX_TIMEOUT_MS };
}

/** Takes the PT's advisory lock on `tx` with a bounded wait (503 PT_LOCK_BUSY). */
export async function acquirePtLock(tx: Prisma.TransactionClient, ptUserId: string): Promise<void> {
  await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = ${ptLockWaitMs()}`);
  try {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${ptUserId}))`;
  } catch (e) {
    if (isLockTimeout(e)) {
      throw codedError("Huấn luyện viên đang được xử lý bởi một thao tác khác - vui lòng thử lại sau ít phút.", 503, PT_LOCK_BUSY);
    }
    throw e;
  }
  await tx.$executeRawUnsafe("SET LOCAL lock_timeout = 0");
}

/**
 * P0 cluster B2 - serialises concurrent writes that could otherwise both pass a check before either commits (two clients
 * booking one PT's slot, two bookings squeezing under one contract's quota): the PT lock, then (optionally) the contract
 * lock, in ONE transaction. Same queue / holder cap / bounded waits as {@link withContractLock}.
 */
export async function withPtScheduleLock<T>(
  ptUserId: string,
  contractId: string | null,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  const leaveQueue = await enterQueue(`pt:${ptUserId}`);
  let leaveHolders: (() => void) | undefined;
  try {
    leaveHolders = await holders.acquire();
    return await prisma.$transaction(async (tx) => {
      await acquirePtLock(tx, ptUserId);
      if (contractId) await acquireContractLock(tx, contractId, ptHeldContractWaitMs());
      return fn(tx);
    }, ptTxOptions());
  } finally {
    leaveHolders?.();
    leaveQueue();
  }
}

/**
 * The lock, plus the one question every money-triggering session step asks FIRST - "is the contract still running?" -
 * read under the lock, so it is ordered against an ending in flight (which holds the lock until its status is
 * written). A contract that has ended answers 409 CONTRACT_ENDED and `fn` never runs. Put the session's state
 * change, the quota / compensation counters and the payment-service call ALL inside `fn`: that is what makes the
 * ending's snapshot see the final state, and what makes the session's money step happen at most once.
 */
export async function withRunningContract<T>(contractId: string, fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return withContractLock(contractId, async (tx) => {
    const c = await contractRepository.findById(contractId, tx);
    if (!c) throw codedError("Contract not found", 404, "CONTRACT_NOT_FOUND");
    if (c.status !== ContractStatus.ACTIVE) throw contractEndedError();
    await assertNotEnding(contractId, tx);
    return fn(tx);
  });
}
