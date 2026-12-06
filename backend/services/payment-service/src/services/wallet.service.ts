import { logger } from '@gym-coach/shared';
import { Prisma, WalletOwnerType, PartnerType } from '../generated/prisma';
import { prisma } from '../repositories/prisma';
import { recoverGymDebtFromCredit } from './gym-debt-recovery';

export class InsufficientBalanceError extends Error {
  constructor(walletId: string) {
    super(`Insufficient balance in wallet ${walletId}`);
    this.name = 'InsufficientBalanceError';
  }
}

export class WalletNotActiveError extends Error {
  constructor(walletId: string) {
    super(`Wallet ${walletId} is not ACTIVE`);
    this.name = 'WalletNotActiveError';
  }
}

/**
 * Hai ví hệ thống. Cả hai có ownerType PLATFORM; chỉ ownerId phân biệt.
 *
 * ESCROW là ví lưu ký: mọi đồng đã vào qua cổng mà chưa chi ra đều nằm ở đây, nhờ vậy bất biến đối soát
 * (xem reconcile.service) mới kiểm tra được. REVENUE là hoa hồng nền tảng đã thực sự kiếm được.
 */
export const PLATFORM_ESCROW_ID = 'ESCROW';
export const PLATFORM_REVENUE_ID = 'REVENUE';

export type Bucket = 'PENDING' | 'AVAILABLE' | 'LOCKED' | 'HOLDBACK';

type TxClient = Prisma.TransactionClient;

interface WalletRow {
  id: string;
  owner_type: string;
  owner_id: string;
  available_balance: string;
  pending_balance: string;
  locked_balance: string;
  holdback_balance: string;
  status: string;
}

/** Khoá các ví theo thứ tự id tăng dần (tránh deadlock giữa các lần chuyển tiền đồng thời). */
async function lockWallets(tx: TxClient, walletIds: string[]): Promise<Map<string, WalletRow>> {
  const sorted = [...new Set(walletIds)].sort();
  const locked = new Map<string, WalletRow>();
  for (const id of sorted) {
    const rows = await tx.$queryRaw<WalletRow[]>`SELECT * FROM wallets WHERE id = ${id} FOR UPDATE`;
    if (rows.length === 0) throw new Error(`Wallet ${id} not found`);
    locked.set(id, rows[0]);
  }
  return locked;
}

/**
 * Dòng ví bị khoá mang số dư đọc dưới FOR UPDATE, nhưng một DB transaction thường chạm cùng một bucket của một
 * ví nhiều lần (nhả, rồi nạp thêm, rồi settle). Đọc lại từ DB sẽ không thấy các lần ghi trước đó, nên giá trị
 * đang chạy được giữ ngay trên đối tượng dòng này và mỗi bút toán nối tiếp từ nó.
 */
function readBucket(wallet: WalletRow, bucket: Bucket): Prisma.Decimal {
  const raw =
    bucket === 'PENDING' ? wallet.pending_balance
    : bucket === 'LOCKED' ? wallet.locked_balance
    : bucket === 'HOLDBACK' ? wallet.holdback_balance
    : wallet.available_balance;
  return new Prisma.Decimal(raw);
}

function writeBucket(wallet: WalletRow, bucket: Bucket, value: Prisma.Decimal): void {
  if (bucket === 'PENDING') wallet.pending_balance = value.toString();
  else if (bucket === 'LOCKED') wallet.locked_balance = value.toString();
  else if (bucket === 'HOLDBACK') wallet.holdback_balance = value.toString();
  else wallet.available_balance = value.toString();
}

/** Payload update của Prisma cho bucket vừa thay đổi. */
function bucketUpdate(bucket: Bucket, value: Prisma.Decimal): Prisma.WalletUpdateInput {
  if (bucket === 'PENDING') return { pendingBalance: value };
  if (bucket === 'LOCKED') return { lockedBalance: value };
  if (bucket === 'HOLDBACK') return { holdbackBalance: value };
  return { availableBalance: value };
}

async function applyDebit(
  tx: TxClient,
  wallet: WalletRow,
  amount: Prisma.Decimal,
  transactionId: string,
  description: string,
  bucket: Bucket = 'AVAILABLE',
): Promise<void> {
  const before = readBucket(wallet, bucket);
  if (before.lessThan(amount)) throw new InsufficientBalanceError(wallet.id);
  const after = before.minus(amount);
  await tx.wallet.update({
    where: { id: wallet.id },
    data: bucketUpdate(bucket, after),
  });
  writeBucket(wallet, bucket, after);
  await tx.walletLedgerEntry.create({
    data: {
      walletId: wallet.id,
      transactionId,
      entryType: 'DEBIT',
      bucket,
      amount,
      balanceBefore: before,
      balanceAfter: after,
      description,
    },
  });
}

async function applyCredit(
  tx: TxClient,
  wallet: WalletRow,
  amount: Prisma.Decimal,
  transactionId: string,
  description: string,
  bucket: Bucket = 'AVAILABLE',
): Promise<string> {
  const before = readBucket(wallet, bucket);
  const after = before.plus(amount);
  await tx.wallet.update({
    where: { id: wallet.id },
    data: bucketUpdate(bucket, after),
  });
  writeBucket(wallet, bucket, after);
  const entry = await tx.walletLedgerEntry.create({
    data: {
      walletId: wallet.id,
      transactionId,
      entryType: 'CREDIT',
      bucket,
      amount,
      balanceBefore: before,
      balanceAfter: after,
      description,
    },
    select: { id: true },
  });
  return entry.id;
}

/**
 * Dựng các thao tác sổ cái đã gắn với các ví đã khoá FOR UPDATE trong `tx`.
 *
 * Mọi khoản credit vào bucket AVAILABLE của ví GYM trước hết dùng chính khoản đó trả các nghĩa vụ GYM_DEBT còn mở
 * của gym (gym-debt-recovery.ts), trong cùng DB transaction. Ví REVENUE được khoá cùng ví gym chính vì lý do này
 * (xem withWallets / transferInternal) để việc thu hồi có thể ghi có vào nó.
 */
function buildOps(tx: TxClient, locked: Map<string, WalletRow>, transactionId: string, revenueWalletId: string | null): LedgerOps {
  const need = (walletId: string): WalletRow => {
    const w = locked.get(walletId);
    if (!w) throw new Error(`Wallet ${walletId} was not locked for this operation`);
    return w;
  };
  const ops: LedgerOps = {
    tx,
    balance: (walletId, bucket) => readBucket(need(walletId), bucket),
    debit: (walletId, amount, description, bucket = 'AVAILABLE') =>
      applyDebit(tx, need(walletId), amount, transactionId, description, bucket),
    credit: async (walletId, amount, description, bucket = 'AVAILABLE') => {
      const wallet = need(walletId);
      const entryId = await applyCredit(tx, wallet, amount, transactionId, description, bucket);
      if (bucket === 'AVAILABLE' && wallet.owner_type === 'GYM' && amount.greaterThan(0)) {
        if (!revenueWalletId || !locked.has(revenueWalletId)) throw new Error('REVENUE wallet must be locked together with a GYM wallet');
        await recoverGymDebtFromCredit(ops, { gymWalletId: walletId, gymId: wallet.owner_id, revenueWalletId, creditEntryId: entryId, creditAmount: amount, creditDescription: description });
      }
    },
  };
  return ops;
}

/**
 * Debit/credit trên một tập ví đã khoá FOR UPDATE trong một DB transaction.
 *
 * Một lần di chuyển tiền của hợp đồng chạm tới tối đa năm ví và nhiều bucket cùng lúc. Đưa cho caller các thao
 * tác đã gắn sẵn này, thay vì để nó tự khoá và ghi, là cách giữ mọi luồng cùng một thứ tự khoá và cùng một đoạn
 * code ghi sổ cái.
 */
export interface LedgerOps {
  debit(walletId: string, amount: Prisma.Decimal, description: string, bucket?: Bucket): Promise<void>;
  credit(walletId: string, amount: Prisma.Decimal, description: string, bucket?: Bucket): Promise<void>;
  /** Giá trị hiện tại của một bucket, đã phản ánh các lần ghi trước đó trong transaction này. */
  balance(walletId: string, bucket: Bucket): Prisma.Decimal;
  tx: TxClient;
}

/**
 * Một giao dịch còn bao nhiêu trong bucket PENDING của ví: tổng credit PENDING trừ tổng debit PENDING mang id
 * giao dịch đó.
 *
 * Ví của PT, của gym và ví REVENUE của nền tảng mỗi bên chỉ có MỘT bucket pending gộp chung số tiền chưa kiếm
 * được của mọi thứ bên đó đang chạy, nên `ops.balance(walletId, 'PENDING')` không bao giờ là "pending của hợp
 * đồng này" mà là của mọi hợp đồng, membership và hoa hồng giới thiệu. Mọi lời gọi sổ cái cho một hợp đồng,
 * membership hay đơn đều chạy dưới id giao dịch thanh toán riêng của mục đó (withWallets đóng dấu nó lên mọi
 * dòng), nên các dòng mang id đó CHÍNH LÀ pending của mục đó.
 *
 * Kết quả có thể sai trên DB đã từng chạy kiểu rút pending gộp cũ: một lần chấm dứt trước đây đã debit pending
 * của các hợp đồng bên cạnh dưới id CỦA NÓ, nên tổng của nó có thể âm và tổng của hợp đồng bên cạnh có thể vượt
 * số ví còn giữ. Vì vậy caller phải kẹp kết quả vào [0, ops.balance]; xem `ownPending` trong
 * contract-ledger.service.ts.
 */
export async function pendingForTransaction(ops: LedgerOps, walletId: string, transactionId: string): Promise<Prisma.Decimal> {
  const rows = await ops.tx.walletLedgerEntry.findMany({
    where: { walletId, transactionId, bucket: 'PENDING' },
    select: { entryType: true, amount: true },
  });
  return rows.reduce(
    (sum, r) => (r.entryType === 'CREDIT' ? sum.plus(r.amount) : sum.minus(r.amount)),
    new Prisma.Decimal(0),
  );
}

export const walletService = {
  /**
   * upsert của Prisma không nguyên tử trước một insert đồng thời: nó đọc, không thấy, rồi insert, và hai caller
   * đua trên ví chưa tồn tại sẽ cùng tới insert và một bên chết vì unique constraint. Chuyện này có thật ở đây
   * vì return của cổng và IPN đến cùng lúc, và cả hai cùng lấy ví của cùng một PT khi nó chưa được dùng lần
   * nào. Coi lỗi vi phạm constraint là bằng chứng bên kia đã tạo trước và đọc lại.
   */
  async getOrCreateWallet(ownerType: WalletOwnerType, ownerId: string) {
    try {
      return await prisma.wallet.upsert({
        where: { ownerType_ownerId: { ownerType, ownerId } },
        create: { ownerType, ownerId },
        update: {},
      });
    } catch (err) {
      if ((err as { code?: string }).code !== 'P2002') throw err;
      return prisma.wallet.findUniqueOrThrow({ where: { ownerType_ownerId: { ownerType, ownerId } } });
    }
  },

  /** Ví lưu ký: giữ mọi đồng đã nhận vào mà chưa chi ra. */
  async getEscrowWallet() {
    return this.getOrCreateWallet('PLATFORM', PLATFORM_ESCROW_ID);
  },

  /** Hoa hồng nền tảng đã thực sự kiếm được. */
  async getRevenueWallet() {
    return this.getOrCreateWallet('PLATFORM', PLATFORM_REVENUE_ID);
  },

  /**
   * Alias cũ giữ cho các luồng chuyển ví-sang-ví/hoàn tiền có từ trước, vốn cộng và thu hồi hoa hồng; đó là
   * doanh thu chứ không bao giờ là tiền lưu ký.
   */
  async getOrCreatePlatformWallet() {
    return this.getRevenueWallet();
  },

  /**
   * Chạy `fn` trong một DB transaction với mọi ví được liệt kê bị khoá theo thứ tự id tăng dần. Hễ callback ném
   * lỗi là cả lần di chuyển bị rollback, nên một khoản chia tiền không bao giờ được áp dụng nửa chừng.
   */
  async withWallets<T>(
    walletIds: string[],
    transactionId: string,
    fn: (ops: LedgerOps) => Promise<T>,
  ): Promise<T> {
    return prisma.$transaction(async (tx) => {
      // Có ví GYM trong tập thì kéo ví REVENUE vào cùng lượt khoá có thứ tự, để GYM_DEBT có thể được trả từ bất kỳ
      // khoản credit nào của gym đó (một thứ tự khoá cho mọi người, không deadlock). Chỉ thêm một khoá dòng; không
      // ghi gì vào REVENUE trừ khi thật sự thu hồi được nợ.
      let ids = [...new Set(walletIds)];
      let revenueId: string | null = null;
      const gymRows = await tx.wallet.findMany({ where: { id: { in: ids }, ownerType: 'GYM' }, select: { id: true } });
      if (gymRows.length > 0) {
        const revenue = await tx.wallet.findUnique({ where: { ownerType_ownerId: { ownerType: 'PLATFORM', ownerId: PLATFORM_REVENUE_ID } }, select: { id: true } });
        if (revenue) {
          revenueId = revenue.id;
          if (!ids.includes(revenue.id)) ids = [...ids, revenue.id];
        }
      }
      const locked = await lockWallets(tx, ids);
      for (const [id, w] of locked) {
        if (w.status !== 'ACTIVE') throw new WalletNotActiveError(id);
      }
      return fn(buildOps(tx, locked, transactionId, revenueId));
    });
  },

  /**
   * Credit một ví và đồng thời chuyển giao dịch sang PAID, dùng cho luồng webhook nạp ví (nay chỉ còn cho dòng
   * cũ; chỉ một ví nên không có rủi ro deadlock). Cộng ví và đánh dấu PAID nằm trong cùng một DB transaction: nếu
   * tách làm hai lời gọi thì crash giữa chừng sẽ để ví đã được cộng mà giao dịch chưa PAID, và webhook gửi lại
   * sẽ cộng lần nữa.
   */
  async creditWalletAndMarkPaid(walletId: string, amount: Prisma.Decimal, transactionId: string, description: string): Promise<void> {
    await prisma.$transaction(async (tx) => {
      const locked = await lockWallets(tx, [walletId]);
      const wallet = locked.get(walletId)!;
      if (wallet.status !== 'ACTIVE') throw new WalletNotActiveError(walletId);

      // Compare-and-swap trạng thái giao dịch TRƯỚC khi cộng: chỉ caller thật sự chuyển được status sang PAID
      // (điều kiện where là status khác PAID) mới được cộng. Hai lần gửi đồng thời của cùng một khoản nạp (ví dụ
      // return VNPay và IPN đến cùng lúc) đều qua bước kiểm tra status sơ bộ của handleEvent, nhưng ở đây chúng
      // xếp hàng theo khoá FOR UPDATE của ví, lần thứ hai thấy status đã PAID nên flipped.count === 0 và bỏ qua việc
      // cộng. Đây là chốt thật sự chống cộng hai lần.
      const flipped = await tx.paymentTransaction.updateMany({
        where: { id: transactionId, status: { not: 'PAID' } },
        data: { status: 'PAID', paidAt: new Date() },
      });
      if (flipped.count === 0) {
        logger.info(`[WalletService] Transaction ${transactionId} already PAID — skipping duplicate credit`);
        return;
      }

      await applyCredit(tx, wallet, amount, transactionId, description);
    });
  },

  /**
   * Chuyển ví-sang-ví có chia hoa hồng nền tảng. Kiểm tra đầu vào, khoá ví người trả / người nhận / nền tảng
   * trong một lượt theo id tăng dần (tránh deadlock giữa các lần chuyển đồng thời chạm các ví chồng nhau), rồi
   * debit người trả, credit người nhận (trừ hoa hồng), credit nền tảng (hoa hồng), ghi PlatformCommission và
   * chuyển giao dịch sang PAID, tất cả trong một DB transaction.
   */
  async transferInternal(params: {
    payerWalletId: string;
    receiverWalletId: string;
    amount: Prisma.Decimal;
    commissionRate: Prisma.Decimal;
    transactionId: string;
    partnerType: PartnerType;
    partnerId: string;
  }): Promise<void> {
    const { payerWalletId, receiverWalletId, amount, commissionRate, transactionId, partnerType, partnerId } = params;

    if (amount.lessThanOrEqualTo(0)) throw new Error('amount must be > 0');
    if (commissionRate.lessThan(0) || commissionRate.greaterThan(1)) {
      throw new Error('commissionRate must be between 0 and 1');
    }
    if (payerWalletId === receiverWalletId) throw new Error('payerWalletId and receiverWalletId must differ');

    const platformWallet = await this.getOrCreatePlatformWallet();
    const commissionAmount = amount.mul(commissionRate);
    const netToReceiver = amount.minus(commissionAmount);

    const transferred = await prisma.$transaction(async (tx) => {
      const locked = await lockWallets(tx, [payerWalletId, receiverWalletId, platformWallet.id]);
      const payer = locked.get(payerWalletId)!;
      const receiver = locked.get(receiverWalletId)!;

      if (payer.status !== 'ACTIVE') throw new WalletNotActiveError(payerWalletId);
      if (receiver.status !== 'ACTIVE') throw new WalletNotActiveError(receiverWalletId);

      // Khoá ví chỉ xếp hàng các lần gửi trùng; còn compare-and-swap này mới làm status của giao dịch thành ranh giới
      // idempotency. Thiếu nó, caller thứ hai lấy được khoá sau khi caller đầu commit sẽ lặp lại mọi bút toán.
      const claimed = await tx.paymentTransaction.updateMany({
        where: { id: transactionId, status: { in: ['PENDING', 'PROCESSING'] } },
        data: { status: 'PROCESSING' },
      });
      if (claimed.count === 0) {
        logger.info(`[WalletService] Transfer ${transactionId} already claimed/completed — skipping duplicate`);
        return false;
      }

      // Dùng buildOps để nợ GYM_DEBT còn mở của gym nhận cũng được trả từ khoản thu này (ví nền tảng đã khoá ở trên).
      const ops = buildOps(tx, locked, transactionId, platformWallet.id);
      await ops.debit(payerWalletId, amount, 'Payment');
      await ops.credit(receiverWalletId, netToReceiver, 'Payment received');
      await ops.credit(platformWallet.id, commissionAmount, 'Platform commission');

      await tx.platformCommission.create({
        data: {
          paymentTransactionId: transactionId,
          partnerType,
          partnerId,
          grossAmount: amount,
          platformFeeAmount: commissionAmount,
          partnerPayoutAmount: netToReceiver,
          commissionRate,
          status: 'PENDING',
        },
      });

      await tx.paymentTransaction.update({
        where: { id: transactionId },
        data: { status: 'PAID', paidAt: new Date() },
      });
      return true;
    });

    if (transferred) logger.info(`[WalletService] Transfer ${transactionId} completed: ${payerWalletId} -> ${receiverWalletId} (commission ${commissionAmount.toString()})`);
  },

  /**
   * Đảo các bút toán của một lần chuyển đã hoàn tất: ghi có lại người trả, ghi nợ ví người nhận và ví nền tảng.
   * Caller phải đã xác nhận cả hai ví đủ số dư để chịu việc đảo (checkRefundAffordable) trước khi gọi.
   */
  async reverseTransfer(params: {
    payerWalletId: string;
    receiverWalletId: string;
    amount: Prisma.Decimal;
    commissionAmount: Prisma.Decimal;
    refundTransactionId: string;
    originalTransactionId: string;
    platformCommissionId: string;
  }): Promise<void> {
    const { payerWalletId, receiverWalletId, amount, commissionAmount, refundTransactionId, originalTransactionId, platformCommissionId } = params;
    const platformWallet = await this.getOrCreatePlatformWallet();
    const netToReceiver = amount.minus(commissionAmount);

    const reversed = await prisma.$transaction(async (tx) => {
      const locked = await lockWallets(tx, [payerWalletId, receiverWalletId, platformWallet.id]);
      const payer = locked.get(payerWalletId)!;
      const receiver = locked.get(receiverWalletId)!;
      const platform = locked.get(platformWallet.id)!;

      const claimed = await tx.paymentTransaction.updateMany({
        where: { id: refundTransactionId, status: { in: ['PENDING', 'PROCESSING'] } },
        data: { status: 'PROCESSING' },
      });
      if (claimed.count === 0) {
        logger.info(`[WalletService] Refund ${refundTransactionId} already claimed/completed — skipping duplicate`);
        return false;
      }

      // Chiều đảo: credit lại người trả, debit người nhận + nền tảng.
      await applyCredit(tx, payer, amount, refundTransactionId, `Refund of ${originalTransactionId}`);
      await applyDebit(tx, receiver, netToReceiver, refundTransactionId, `Refund reversal of ${originalTransactionId}`);
      await applyDebit(tx, platform, commissionAmount, refundTransactionId, `Refund commission reversal of ${originalTransactionId}`);

      await tx.platformCommission.update({
        where: { id: platformCommissionId },
        data: { status: 'CANCELLED' },
      });

      await tx.paymentTransaction.update({
        where: { id: refundTransactionId },
        data: { status: 'PAID', paidAt: new Date() },
      });
      await tx.paymentTransaction.update({
        where: { id: originalTransactionId },
        data: { status: 'REFUNDED', refundedAt: new Date() },
      });
      return true;
    });

    if (reversed) logger.info(`[WalletService] Refund ${refundTransactionId} reversed transfer ${originalTransactionId}`);
  },

  /**
   * Kiểm tra (không khoá, không ghi) ví người nhận và ví nền tảng có đủ availableBalance để chịu việc đảo hoàn
   * tiền không.
   */
  async checkRefundAffordable(receiverWalletId: string, netToReceiver: Prisma.Decimal, commissionAmount: Prisma.Decimal): Promise<boolean> {
    const platformWallet = await this.getOrCreatePlatformWallet();
    const [receiver, platform] = await Promise.all([
      prisma.wallet.findUniqueOrThrow({ where: { id: receiverWalletId } }),
      prisma.wallet.findUniqueOrThrow({ where: { id: platformWallet.id } }),
    ]);
    return receiver.availableBalance.greaterThanOrEqualTo(netToReceiver) && platform.availableBalance.greaterThanOrEqualTo(commissionAmount);
  },
};
