import { logger } from '@gym-coach/shared';
import { Prisma, WalletOwnerType, WithdrawalRequestStatus } from '../generated/prisma';
import { withdrawalRepository } from '../repositories/withdrawal.repository';
import { walletRepository } from '../repositories/wallet.repository';
import { prisma } from '../repositories/prisma';
import { walletService } from './wallet.service';
import { computeWithdrawable } from './withdrawable-balance';
import { withIdempotentLedgerOp } from './ledger-idempotency';
import { notifyAdminsAwaitingSecondApproval, notifyWithdrawalOwner } from './withdrawal-notification.service';

function err(message: string, status: number, code?: string) {
  return Object.assign(new Error(message), { status, code });
}

/**
 * Số tiền rút tối thiểu mà ai cũng có thể yêu cầu, tính bằng đồng. Dưới mức này phí chuyển khoản ngân hàng và công xử lý thủ công của admin tốn
 * hơn số tiền chuyển, và một loạt yêu cầu 1.000đ là cách làm ngập hàng đợi của admin.
 *
 * Một hằng số, đọc một lần khi load module (cùng quy ước với các tỷ lệ trong contract-money.ts, nên không đổi được giữa lúc kiểm tra và lúc yêu cầu
 * được lưu), và được áp ở requestWithdrawal, hàm duy nhất mà mọi cửa vào đều đi qua: POST /me/withdrawals của CLIENT hoặc PT (wallet.routes.ts) và proxy GYM mà
 * gym-service gọi, POST /internal/withdrawals/gym/:gymId (internal.routes.ts). Route nào tự kiểm riêng thì chỉ cách một bản sao bị quên là thành lỗ hổng.
 */
const MIN_WITHDRAWAL_ENV = process.env.MIN_WITHDRAWAL_AMOUNT;
export const MIN_WITHDRAWAL_AMOUNT: Prisma.Decimal = (() => {
  if (MIN_WITHDRAWAL_ENV === undefined || MIN_WITHDRAWAL_ENV === '') return new Prisma.Decimal(10000);
  const parsed = new Prisma.Decimal(MIN_WITHDRAWAL_ENV);
  if (!parsed.isFinite() || parsed.lessThan(0)) {
    throw new Error(`MIN_WITHDRAWAL_AMOUNT must be a non-negative number, got ${MIN_WITHDRAWAL_ENV}`);
  }
  return parsed;
})();

/**
 * "Bốn mắt" cho các lần rút lớn: với yêu cầu có số tiền >= ngưỡng này, admin XÁC NHẬN ĐÃ CHI (markPaid, bước tiền ra) phải KHÁC admin đã duyệt nó
 * (WithdrawalRequest.reviewedBy). Dưới ngưỡng không có gì đổi. Vẫn chỉ có một vai trò ADMIN; đây là phân tách nhiệm vụ giữa hai người, không phải vai
 * trò mới. Hoàn tiền của admin không thuộc phạm vi này.
 *
 * Env WITHDRAWAL_FOUR_EYES_MIN_VND, mặc định 5.000.000. Parse nghiêm ngặt (số nguyên dương thuần); giá trị khác rơi về mặc định kèm một cảnh báo cho mỗi
 * giá trị sai khác nhau. Đọc mỗi lần gọi (không phải lúc load module) để test đặt được, và so sánh bằng Prisma.Decimal, không dùng số thực.
 */
export const DEFAULT_FOUR_EYES_MIN_VND = 5000000;
const warnedFourEyesValues = new Set<string>();

export function parseFourEyesMinAmount(raw: string | undefined | null): Prisma.Decimal {
  if (raw === undefined || raw === null || raw.trim() === '') return new Prisma.Decimal(DEFAULT_FOUR_EYES_MIN_VND);
  const text = raw.trim();
  if (/^[0-9]+$/.test(text)) {
    const parsed = new Prisma.Decimal(text);
    if (parsed.greaterThan(0)) return parsed;
  }
  if (!warnedFourEyesValues.has(text)) {
    warnedFourEyesValues.add(text);
    logger.warn({
      message: 'WITHDRAWAL_FOUR_EYES_MIN_VND is not a positive integer — using the default',
      value: text,
      default: DEFAULT_FOUR_EYES_MIN_VND,
    });
  }
  return new Prisma.Decimal(DEFAULT_FOUR_EYES_MIN_VND);
}

export function getFourEyesMinAmount(): Prisma.Decimal {
  return parseFourEyesMinAmount(process.env.WITHDRAWAL_FOUR_EYES_MIN_VND);
}

/** "5.000.000": ngưỡng hiển thị trong văn bản tiếng Việt (đồng nguyên, nhóm bằng dấu chấm). */
function formatThresholdVnd(threshold: Prisma.Decimal): string {
  return threshold.toFixed(0).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

export function isFourEyesRequired(amount: Prisma.Decimal, threshold: Prisma.Decimal = getFourEyesMinAmount()): boolean {
  return amount.greaterThanOrEqualTo(threshold);
}

/**
 * Ném FOUR_EYES_REQUIRED khi `adminId` không được xác nhận khoản chi này. Yêu cầu chưa từng được duyệt (còn PENDING, reviewedBy null) cũng bị từ chối với số
 * tiền lớn: lối tắt cũ "chi thẳng từ PENDING" sẽ cho một admin vừa duyệt VÀ vừa chi trong một lời gọi, đúng điều quy tắc cấm, nên yêu cầu lớn phải được một
 * admin duyệt trước và một admin khác chi.
 */
function assertFourEyes(
  request: { amount: Prisma.Decimal; status: string; reviewedBy: string | null },
  adminId: string,
) {
  const threshold = getFourEyesMinAmount();
  if (!isFourEyesRequired(request.amount, threshold)) return;
  const label = formatThresholdVnd(threshold);
  if (request.status === 'PENDING' || !request.reviewedBy) {
    throw err(
      `Khoản rút từ ${label} ₫ trở lên cần được duyệt trước bởi một quản trị viên, rồi một quản trị viên khác xác nhận đã chi.`,
      409,
      'FOUR_EYES_REQUIRED',
    );
  }
  if (request.reviewedBy === adminId) {
    throw err(
      `Khoản rút từ ${label} ₫ trở lên cần một quản trị viên khác với người đã duyệt xác nhận đã chi.`,
      409,
      'FOUR_EYES_REQUIRED',
    );
  }
}

/**
 * WalletLedgerEntry.transactionId là khoá ngoại cứng tới PaymentTransaction: mọi caller khác của withWallets đều truyền id của giao dịch cổng thật mà
 * khoản di chuyển truy ngược về. Khoản chi rút tiền là tiền đi ra không có nguồn như vậy (khác với REFUND dùng lại giao dịch mua gốc), nên cần một dòng
 * PaymentTransaction riêng của nó.
 *
 * Tạo với CÙNG khoá nghiệp vụ (`WITHDRAWAL:<id>`) như thao tác idempotency bên dưới, theo mẫu bắt-P2002-rồi-đọc-lại kiểu getOrCreateWallet đã dùng ở nơi khác
 * trong package, để markPaid đồng thời hay được retry dùng lại một dòng thay vì để lại dòng mồ côi. Bắt đầu ở PENDING và chuyển sang PAID trong cùng
 * transaction ví với lần debit, nên debit lỗi (ví dụ InsufficientBalanceError) không bao giờ để lại dòng PAID cho tiền chưa từng di chuyển.
 */
async function getOrCreatePayoutTransaction(request: {
  id: string;
  ownerId: string;
  amount: Prisma.Decimal;
}, adminId: string) {
  const idempotencyKey = `WITHDRAWAL:${request.id}`;
  try {
    return await prisma.paymentTransaction.create({
      data: {
        payerId: request.ownerId,
        purpose: 'WITHDRAWAL',
        amount: request.amount,
        status: 'PENDING',
        idempotencyKey,
        initiatedBy: adminId,
        sourceService: 'payment-service',
      },
    });
  } catch (e) {
    if ((e as { code?: string }).code !== 'P2002') throw e;
    return prisma.paymentTransaction.findUniqueOrThrow({ where: { idempotencyKey } });
  }
}

/**
 * Luồng rút tiền bán thủ công.
 *
 * Cố ý tối giản: file này không tích hợp API chi tiền nào. `markPaid` là nơi DUY NHẤT ghi bút toán sổ cái, và chỉ chạy sau khi admin xác nhận một lần chuyển
 * khoản ngân hàng/ví điện tử thật đã xảy ra ngoài hệ thống; service này theo dõi lần chuyển đó, không bao giờ kích hoạt nó.
 */
export const withdrawalService = {
  /**
   * `amount` (và, với PT / CLIENT, `payoutInfo`) do người yêu cầu gửi. Với ví GYM, caller (gym-service) truyền tài khoản nhận tiền ĐÃ ĐĂNG KÝ của đối tác làm
   * `payoutInfo` với `payoutSource: 'REGISTERED_ACCOUNT'` và `requestedByUserId` đã xác thực (xem route nội bộ). ownerType/ownerId phải đến từ danh tính đã xác
   * minh của chính caller (hoặc, với GYM, từ caller đã xác minh quyền sở hữu gym, xem /owner/gyms/:gymId/withdrawals của gym-service), không bao giờ từ body request,
   * cùng lý do mà giá hợp đồng không bao giờ lấy từ đó.
   */
  async requestWithdrawal(
    ownerType: WalletOwnerType,
    ownerId: string,
    amount: string,
    payoutInfo: string,
    opts: { requestedByUserId?: string | null; payoutSource?: string | null } = {},
  ) {
    const amountDecimal = new Prisma.Decimal(amount);
    if (!amountDecimal.isFinite() || amountDecimal.lessThanOrEqualTo(0)) {
      throw err('Số tiền rút phải lớn hơn 0', 400, 'INVALID_AMOUNT');
    }
    if (amountDecimal.lessThan(MIN_WITHDRAWAL_AMOUNT)) {
      throw err(
        `Số tiền rút tối thiểu là ${MIN_WITHDRAWAL_AMOUNT.toFixed(0).replace(/\B(?=(\d{3})+(?!\d))/g, '.')}đ`,
        400,
        'WITHDRAWAL_BELOW_MINIMUM',
      );
    }
    if (!payoutInfo?.trim()) {
      throw err('Cần thông tin tài khoản nhận tiền', 400, 'PAYOUT_INFO_REQUIRED');
    }

    const wallet = await walletRepository.findByOwner(ownerType, ownerId);
    if (!wallet) throw err('Ví không tồn tại', 404, 'WALLET_NOT_FOUND');
    if (wallet.status !== 'ACTIVE') throw err('Ví hiện không hoạt động', 409, 'WALLET_NOT_ACTIVE');

    // Một công thức rút được duy nhất (withdrawable-balance.ts): DTO ví GYM hiển thị đúng con số này.
    // (Yêu cầu PENDING bị trừ khỏi availableBalance; yêu cầu APPROVED đã chuyển sang LOCKED. Nợ nền tảng còn mở của gym được giữ lại.)
    const { withdrawable, gymDebt } = await computeWithdrawable(ownerType, ownerId, wallet);

    if (amountDecimal.greaterThan(withdrawable)) {
      throw err(
        ownerType === 'CLIENT'
          ? 'Số tiền vượt quá phần tiền hoàn trả có thể rút'
          : gymDebt.greaterThan(0)
            ? `Số tiền vượt quá số dư có thể rút: chi nhánh còn nợ nền tảng ${gymDebt.toFixed(0).replace(/\B(?=(\d{3})+(?!\d))/g, '.')}đ và khoản này được giữ lại để trừ nợ`
            : 'Số tiền vượt quá số dư khả dụng (đã trừ các yêu cầu đang chờ)',
        400,
        'EXCEEDS_WITHDRAWABLE_BALANCE',
      );
    }

    return withdrawalRepository.create({
      walletId: wallet.id,
      ownerType,
      ownerId,
      amount: amountDecimal,
      payoutInfo: payoutInfo.trim(),
      // Chỉ đặt khi biết, để yêu cầu PT / CLIENT ghi đúng những gì nó luôn ghi.
      ...(opts.requestedByUserId ? { requestedByUserId: opts.requestedByUserId } : {}),
      ...(opts.payoutSource ? { payoutSource: opts.payoutSource } : {}),
    });
  },

  async listMine(ownerType: WalletOwnerType, ownerId: string) {
    const wallet = await walletRepository.findByOwner(ownerType, ownerId);
    if (!wallet) return [];
    return withdrawalRepository.findByWallet(wallet.id);
  },

  /**
   * Hàng đợi của admin. Mỗi dòng giữ các field gốc; thêm cho mỗi mục (response vẫn là mảng phẳng để frontend cũ chạy được): `fourEyesRequired` (số tiền này cần
   * hai admin), `approvedBy` (= reviewedBy, admin đã duyệt; null khi còn PENDING) và `fourEyesMinAmount` (ngưỡng đang cấu hình dạng chuỗi chính xác, ví dụ "5000000.00").
   */
  async listPending() {
    const rows = await withdrawalRepository.listPending();
    const threshold = getFourEyesMinAmount();
    const minAmount = threshold.toFixed(2);
    return rows.map((r) => ({
      ...r,
      fourEyesRequired: isFourEyesRequired(r.amount, threshold),
      approvedBy: r.reviewedBy ?? null,
      fourEyesMinAmount: minAmount,
    }));
  },

  async listByStatus(status: WithdrawalRequestStatus) {
    return withdrawalRepository.listByStatus(status);
  },

  /**
   * Duyệt giờ THỰC SỰ di chuyển tiền, AVAILABLE -> LOCKED, không chỉ đổi trạng thái. LOCKED là chỗ giữ cứng: mọi đường di chuyển tiền khác trong service này
   * (thu hồi, hoàn tiền admin, ...) mặc định chỉ debit AVAILABLE (xem kiểu Bucket trong wallet.service.ts và tham số mặc định của applyDebit), nên về cấu
   * trúc không với tới LOCKED nếu không nêu rõ bucket, điều mà không chỗ nào ngoài file này làm. Nhờ vậy số tiền đã duyệt để chi thật sự an toàn khỏi một lần thu hồi
   * sau đó, thay vì cách giữ chỗ cũ chỉ tính toán withdrawalRepository.sumOpenAmount vốn không di chuyển gì và có thể bị một khoản debit không liên quan chạy
   * trong khoảng từ lúc duyệt đến lúc chi vượt qua một cách lặng lẽ.
   */
  async approve(id: string, adminId: string) {
    const request = await withdrawalRepository.findById(id);
    if (!request) throw err('Yêu cầu không tồn tại', 404, 'NOT_FOUND');
    if (request.status !== 'PENDING') {
      throw err(`Không thể duyệt yêu cầu ở trạng thái ${request.status}`, 409, 'INVALID_STATUS');
    }

    const payoutTxn = await getOrCreatePayoutTransaction(request, adminId);
    // Chỉ thông báo khi lần gọi NÀY thực sự chuyển PENDING -> APPROVED (phát lại một yêu cầu đã duyệt không đổi gì và không báo ai).
    let transitioned = false;
    const approved = await walletService.withWallets([request.walletId], payoutTxn.id, async (ops) => {
      transitioned = false;
      // Mọi chuyển trạng thái đều giữ khoá ví này. Đọc lại SAU khi lấy được khoá; ảnh chụp kiểm tra trước có thể cũ hơn một lần từ chối hay một lần chi.
      const current = await ops.tx.withdrawalRequest.findUniqueOrThrow({ where: { id } });
      if (current.status === 'APPROVED') return current;
      if (current.status !== 'PENDING') throw err(`Không thể duyệt yêu cầu ở trạng thái ${current.status}`, 409, 'INVALID_STATUS');
      return withIdempotentLedgerOp(ops, `WITHDRAWAL_LOCK:${request.id}`, async () => {
        await ops.debit(request.walletId, request.amount, `Withdrawal ${request.id} approved — locked for payout`, 'AVAILABLE');
        await ops.credit(request.walletId, request.amount, `Withdrawal ${request.id} approved — locked for payout`, 'LOCKED');
        const row = await ops.tx.withdrawalRequest.update({
          where: { id },
          data: { status: 'APPROVED', reviewedBy: adminId, reviewedAt: new Date() },
        });
        transitioned = true;
        return row;
      });
    });
    if (transitioned) {
      // Sau commit, best-effort, không bao giờ ném lỗi (withdrawal-notification.service.ts).
      await notifyWithdrawalOwner('APPROVED', approved);
      if (isFourEyesRequired(approved.amount)) await notifyAdminsAwaitingSecondApproval(approved, adminId);
    }
    return approved;
  },

  /** Yêu cầu bị từ chối SAU khi đã duyệt thì tiền đã chuyển sang LOCKED; phải trả về AVAILABLE ở đây, nếu không nó kẹt mãi trong LOCKED. Yêu cầu bị từ chối khi còn
   * PENDING chưa từng có gì di chuyển (xem approve ở trên): chỉ đổi trạng thái, như trước. */
  async reject(id: string, adminId: string, reason: string) {
    if (!reason?.trim()) throw err('Cần nêu lý do từ chối', 400, 'REASON_REQUIRED');
    const request = await withdrawalRepository.findById(id);
    if (!request) throw err('Yêu cầu không tồn tại', 404, 'NOT_FOUND');
    if (request.status === 'PAID') {
      throw err('Không thể từ chối một yêu cầu đã chi trả', 409, 'ALREADY_PAID');
    }

    const payoutTxn = await getOrCreatePayoutTransaction(request, adminId);
    let transitioned = false;
    const rejected = await walletService.withWallets([request.walletId], payoutTxn.id, async (ops) => {
      transitioned = false;
      const current = await ops.tx.withdrawalRequest.findUniqueOrThrow({ where: { id } });
      if (current.status === 'PAID') throw err('Không thể từ chối một yêu cầu đã chi trả', 409, 'ALREADY_PAID');
      if (current.status === 'REJECTED') return current;
      if (current.status === 'APPROVED') {
        await withIdempotentLedgerOp(ops, `WITHDRAWAL_UNLOCK:${request.id}`, async () => {
          await ops.debit(request.walletId, request.amount, `Withdrawal ${request.id} rejected — restored from lock`, 'LOCKED');
          await ops.credit(request.walletId, request.amount, `Withdrawal ${request.id} rejected — restored from lock`, 'AVAILABLE');
          return { unlocked: request.amount.toFixed(2) };
        });
      }
      const row = await ops.tx.withdrawalRequest.update({
        where: { id },
        data: { status: 'REJECTED', reviewedBy: adminId, reviewedAt: new Date(), rejectionReason: reason.trim() },
      });
      transitioned = true;
      return row;
    });
    if (transitioned) await notifyWithdrawalOwner('REJECTED', rejected, { reason: rejected.rejectionReason });
    return rejected;
  },

  /**
   * Nơi DUY NHẤT tiền thật sự RỜI NỀN TẢNG trong cả luồng này. `bankReference` là dấu vết giấy tờ của một lần chuyển khoản mà admin ĐÃ làm thủ công ngoài hệ
   * thống: lời gọi này ghi lại rằng nó đã xảy ra, không khiến một khoản chi nào được gửi đi.
   *
   * Admin vẫn có thể đi thẳng từ PENDING sang markPaid, bỏ qua lần bấm approve() riêng (giữ lại vì đây vốn là lối tắt được hỗ trợ và có test); khi đó bước
   * khoá-rồi-chi diễn ra ngay tại đây, trong cùng thao tác nguyên tử, nên dấu vết sổ cái giống hệt cách nào cũng vậy. Nếu yêu cầu ĐÃ được duyệt từ trước thì bước đó
   * đã xảy ra và ở đây chỉ cần debit LOCKED.
   */
  async markPaid(id: string, adminId: string, bankReference: string) {
    if (!bankReference?.trim()) throw err('Cần mã tham chiếu ngân hàng', 400, 'BANK_REFERENCE_REQUIRED');
    const request = await withdrawalRepository.findById(id);
    if (!request) throw err('Yêu cầu không tồn tại', 404, 'NOT_FOUND');
    if (request.status !== 'PENDING' && request.status !== 'APPROVED') {
      throw err(`Không thể chi trả một yêu cầu ở trạng thái ${request.status}`, 409, 'INVALID_STATUS');
    }
    // Đường nhanh bốn mắt: từ chối TRƯỚC khi tạo dòng PaymentTransaction của khoản chi, nên lần bị từ chối không ghi gì. Chỉ là đọc ảnh chụp; kiểm tra có thẩm quyền chạy
    // lại bên dưới trong khoá ví, trên dòng đã đọc lại.
    assertFourEyes(request, adminId);

    const payoutTxn = await getOrCreatePayoutTransaction(request, adminId);
    const escrowWallet = await walletService.getEscrowWallet();

    // applyDebit của withWallets tự ném InsufficientBalanceError nếu số dư available/locked thật của ví đã tụt dưới số này kể từ lúc yêu cầu (ví dụ một lần thu hồi
    // chen vào trước một yêu cầu còn PENDING chưa được khoá); lỗi đó hiện ra cho admin thay vì lặng lẽ rút lố ví. withIdempotentLedgerOp bảo vệ chính lần debit: hai lời
    // gọi markPaid đồng thời xếp hàng theo khoá FOR UPDATE của ví, bên thua thấy khoá nghiệp vụ đã bị chiếm và phát lại thay vì debit lần hai.
    let transitioned = false;
    return walletService.withWallets([request.walletId, escrowWallet.id], payoutTxn.id, async (ops) => {
      transitioned = false;
      const current = await ops.tx.withdrawalRequest.findUniqueOrThrow({ where: { id } });
      if (current.status === 'PAID') return current;
      if (current.status !== 'PENDING' && current.status !== 'APPROVED') {
        throw err(`Không thể chi trả một yêu cầu ở trạng thái ${current.status}`, 409, 'INVALID_STATUS');
      }
      // Kiểm tra bốn mắt có thẩm quyền: cùng khoá ví và cùng transaction với việc đổi trạng thái, trên dòng vừa đọc lại, nên một approve/chi đồng thời không lọt qua được.
      // Bị từ chối thì ném trong withWallets -> transaction rollback, không ghi gì.
      assertFourEyes(current, adminId);
      return withIdempotentLedgerOp(ops, `WITHDRAWAL:${request.id}`, async () => {
        if (current.status === 'PENDING') {
          // Chưa từng được duyệt tường minh: khoá ngay bây giờ, trong cùng thao tác, để yêu cầu chi theo cách này để lại đúng dấu vết sổ cái (một lần chuyển sang LOCKED rồi
          // một lần debit LOCKED) như yêu cầu đã đi qua approve() trước.
          await ops.debit(request.walletId, request.amount, `Withdrawal ${request.id} approved — locked for payout`, 'AVAILABLE');
          await ops.credit(request.walletId, request.amount, `Withdrawal ${request.id} approved — locked for payout`, 'LOCKED');
        }
        await ops.debit(request.walletId, request.amount, `Withdrawal ${request.id} paid — ref ${bankReference.trim()}`, 'LOCKED');
        // ESCROW.available là "mọi đồng đã nhận vào mà chưa chi ra" (xem comment bất biến trong reconcile.service.ts); lần debit ví của đối tác ở trên chỉ phân bổ lại
        // một *quyền đòi* trên số tiền mặt đó giữa các ví, không bao giờ lấy tiền ra khỏi nền tảng. Rút tiền là luồng đầu tiên mà tiền thật sự RỜI nền tảng, nên nó cũng phải
        // debit escrow cùng số tiền, nếu không bất biến lệch vĩnh viễn đúng bằng quy mô khoản chi (đã thấy khi chạy thật: đối soát báo drift bằng số tiền rút
        // trước khi có dòng này).
        await ops.debit(escrowWallet.id, request.amount, `Withdrawal ${request.id} paid out — ref ${bankReference.trim()}`);
        await ops.tx.paymentTransaction.update({ where: { id: payoutTxn.id }, data: { status: 'PAID', paidAt: new Date() } });
        const row = await ops.tx.withdrawalRequest.update({
          where: { id },
          data: {
            status: 'PAID',
            bankReference: bankReference.trim(),
            // Đi thẳng PENDING -> PAID (dưới ngưỡng bốn mắt) cũng ghi nhận việc duyệt: admin chi là người duyệt (reviewedBy / reviewedAt, cùng các cột mà approve() ghi và
            // lịch sử đọc thành approvedBy), nên một khoản rút đã chi không bao giờ thiếu người duyệt. Lần duyệt trước đó được giữ nguyên.
            reviewedBy: current.reviewedBy ?? adminId,
            reviewedAt: current.reviewedAt ?? new Date(),
            paidAt: new Date(),
          },
        });
        transitioned = true;
        return row;
      });
    }).then(async (paid) => {
      // Không có cột paidBy, nên người xác nhận khoản chi được ghi ở đây (sau commit).
      logger.info({
        message: 'Withdrawal paid',
        withdrawalId: id,
        approvedBy: paid.reviewedBy ?? null,
        paidBy: adminId,
        fourEyesRequired: isFourEyesRequired(paid.amount),
      });
      if (transitioned) await notifyWithdrawalOwner('PAID', paid, { bankReference: paid.bankReference });
      return paid;
    }).catch((e) => {
      logger.error({ error: 'Withdrawal markPaid failed', withdrawalId: id, message: (e as Error).message });
      throw e;
    });
  },
};
