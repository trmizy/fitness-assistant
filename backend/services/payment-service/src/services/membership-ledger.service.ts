import { Prisma } from '../generated/prisma';
import { ZERO, splitThreeWays, type RateTable } from './contract-money';
import { pendingForTransaction, walletService, type LedgerOps } from './wallet.service';
import { ownPending, recordObligation } from './contract-ledger.service';
import { withIdempotentLedgerOp } from './ledger-idempotency';

/**
 * Di chuyển tiền cho membership gym: hoa hồng giới thiệu mà PT nhận khi đưa client vào, và settle phần pending của một membership khi nó kết thúc (hết hạn tự
 * nhiên, client tự huỷ, hoặc admin hoàn tiền ngoại lệ).
 *
 * Membership settle qua CHÍNH `settleContractPayment` như hợp đồng PT, với `ptRate: '0'`: toàn bộ phần không thuộc nền tảng nằm trong bucket pending của gym. Mọi
 * thứ ở đây hoặc chuyển ngang một phần pending của gym sang pending của PT (giới thiệu), hoặc rút phần còn lại của các bucket pending của membership về bucket
 * available của chủ của chúng (release). Escrow không bao giờ đổi: không có khoản chi thật nào ở đây, chỉ phân bổ lại số tiền mặt nền tảng đã giữ; xem comment
 * đầu contract-ledger.service.ts cho cùng nguyên tắc áp dụng cho hợp đồng PT.
 *
 * "Pending nào thuộc membership này" không bao giờ tính lại từ giá. Bucket PENDING của gym là một HŨ dùng chung cho mọi membership nó đã bán, nên không dùng trực
 * tiếp `ops.balance(gymWallet, 'PENDING')` được: sẽ đụng tiền của membership khác. Mọi dòng file này ghi dùng chung MỘT transactionId cho mỗi membership
 * (`membership.paymentTxnId`, dùng lại qua các lời gọi settlement/referral/clawback/release, cùng quy ước mà contract-payout.service.ts đã dùng cho hợp đồng PT bằng cách
 * truyền `contract.paymentTransactionId` cho mọi lời gọi sổ cái). `pendingRemainingForTxn` cộng đúng các dòng sổ cái gắn transactionId đó, nên đọc được phần pending CỦA
 * membership này, bỏ qua đúng đắn mọi membership khác dùng chung ví gym.
 */

/** Đọc bao nhiêu trong bucket PENDING của một ví thuộc về một transactionId, tức tiền riêng của một membership chứ không phải tổng gộp của ví trên mọi membership.
 * Export để personalized-service-ledger.service.ts dùng lại, nơi cần đúng cách khoanh "PENDING gộp của ví trừ phần của MỌI đơn khác" (lý lẽ giống hệt: bucket PENDING
 * của PT/nền tảng dùng chung cho mọi đơn họ giữ). */
export async function pendingRemainingForTxn(ops: LedgerOps, walletId: string, transactionId: string): Promise<Prisma.Decimal> {
  // Phần cài đặt nằm ở wallet.service.ts để contract-ledger.service.ts cũng dùng được mà không phải import file này (file này đã import file kia).
  return pendingForTransaction(ops, walletId, transactionId);
}

export interface ReferralSettleResult {
  /** Chế độ chặt: đúng số đã di chuyển từ pending gym CỦA membership này sang pending của PT. Chế độ cũ: đã di chuyển + phần nền tảng ứng. */
  moved: string;
  /** Chế độ chặt: phần hoa hồng mà pending riêng của membership không trả nổi (== `unpaid`). Chế độ cũ: phần nền tảng ứng. */
  shortfall: string;
  /** Hoa hồng được yêu cầu, số đã di chuyển và phần còn lại. Vắng ở trường hợp số tiền 0 (no-op). */
  owed?: string;
  paid?: string;
  unpaid?: string;
  /** Chỉ có khi `unpaid > 0`: dòng OVER_RELEASED đang MỞ trong contract_unpaid_obligations. */
  obligationId?: string;
}

/**
 * (1) Membership được kích hoạt: chuyển hoa hồng giới thiệu từ bucket pending của gym sang bucket pending của PT giới thiệu. `amount` do gym-service cố định lúc mua
 * (GYM_MEMBERSHIP_REFERRAL_RATE × giá gộp); file này không tính lại, cùng quy tắc "một cài đặt của công thức" mà phía hợp đồng PT theo, chỉ khác công thức này là phép
 * nhân-rồi-làm-tròn đơn giản mà gym-service đã sở hữu, không phải phép chia ba cần bộ máy đối soát của contract-money.ts.
 *
 * Chỉ dùng tiền riêng: chỉ phần mà pending gym CỦA membership này đang giữ mới được di chuyển. Nếu nó giữ ít hơn hoa hồng thì PT KHÔNG được ghi có phần chênh từ hư không,
 * nền tảng KHÔNG ứng và không tạo PartnerReceivable với gym: hoa hồng chưa trả là một dòng OVER_RELEASED OPEN bền vững, idempotent (bên PT, cùng quy ước kind/party/hậu tố khoá như
 * `clawbackMembershipReferral`) trong contract_unpaid_obligations cho admin. Không dùng REFUND_SHORT vì nó nghĩa là "nợ client", còn đây là hoa hồng PT, tức sự cố cho admin.
 * Đây là bất biến tài chính: không cờ, env hay API nào khôi phục việc nền tảng ứng trước như xưa.
 */
export async function settleMembershipReferral(params: {
  transactionId: string;
  gymId: string;
  ptUserId: string;
  amount: Prisma.Decimal;
  label: string;
  /** Khoá nghiệp vụ `MEMBERSHIP_REFERRAL:<membershipId>`: gọi lại cùng khoá thì phát lại kết quả lần đầu
   * thay vì di chuyển hoa hồng lần thứ hai. */
  idempotencyKey: string;
}): Promise<ReferralSettleResult> {
  const { transactionId, gymId, ptUserId, amount, label, idempotencyKey } = params;
  if (amount.lessThanOrEqualTo(0)) return { moved: '0.00', shortfall: '0.00' };

  const [gymWallet, ptWallet, revenueWallet] = await Promise.all([
    walletService.getOrCreateWallet('GYM', gymId),
    walletService.getOrCreateWallet('PT', ptUserId),
    walletService.getRevenueWallet(),
  ]);

  return walletService.withWallets([gymWallet.id, ptWallet.id, revenueWallet.id], transactionId, (ops) =>
    withIdempotentLedgerOp(ops, idempotencyKey, async () => {
      // Pending riêng của membership này, đồng thời bị kẹp bởi số bucket gộp thật sự đang giữ (không bao giờ đẩy ví gym xuống âm).
      const gymPendingForTxn = await ownPending(ops, gymWallet.id, transactionId);
      const moving = gymPendingForTxn.lessThan(amount) ? gymPendingForTxn : amount;
      if (moving.greaterThan(0)) {
        await ops.debit(gymWallet.id, moving, `${label} — referral commission`, 'PENDING');
        await ops.credit(ptWallet.id, moving, `${label} — referral commission`, 'PENDING');
      }
      const shortfall = amount.minus(moving);
      // Lẽ ra không xảy ra (hoa hồng luôn là một lát của phần settle riêng của gym), nhưng nếu pending của membership này thiếu thì không đụng gì ngoài nó. Hoa hồng
      // chưa trả của PT là sự cố MỞ cho admin, không phải nợ của gym và không phải tiền ứng.
      let obligationId: string | undefined;
      if (shortfall.greaterThan(0)) {
        obligationId = await recordObligation(ops, {
          key: `${idempotencyKey}#OVER_RELEASED:PT`,
          transactionId,
          contractRef: label,
          kind: 'OVER_RELEASED',
          party: 'PT',
          owed: amount,
          paid: moving,
          reason: `Referral commission: this membership's own gym pending could not fund the commission owed to PT ${ptUserId}`,
        });
      }
      return {
        moved: moving.toFixed(2),
        shortfall: shortfall.toFixed(2),
        owed: amount.toFixed(2),
        paid: moving.toFixed(2),
        unpaid: shortfall.toFixed(2),
        ...(obligationId ? { obligationId } : {}),
      };
    }),
  );
}

export interface ClawbackResult {
  /** Số thật sự thu hồi được từ tiền pending của PT giới thiệu cho membership NÀY. */
  recovered: string;
  /** Số không thu hồi được (== `unpaid`). */
  shortfall: string;
  /** Số mà clawback yêu cầu, số đã thu hồi và phần còn lại. Vắng ở trường hợp số tiền 0 (no-op). */
  owed?: string;
  paid?: string;
  unpaid?: string;
  /** Chỉ có khi `unpaid > 0`: dòng OVER_RELEASED đang MỞ trong contract_unpaid_obligations. */
  obligationId?: string;
}

/**
 * (2) Hoàn tiền của admin đang đảo một phần hoặc toàn bộ membership. Thu lại phần hoa hồng giới thiệu tương ứng từ PT và trả về bucket pending của gym, tài trợ cho khoản hoàn
 * theo cùng cách mà hoa hồng gốc đã được tài trợ.
 *
 * PENDING khoanh theo transactionId của membership NÀY được thu hồi trước: đó là nơi khoản hoa hồng bị thu lại thật sự nằm nếu nó chưa chín, và rút nó giữ sổ pending của
 * chính giao dịch này nhất quán với giá client đã trả.
 *
 * Không bao giờ rút gì ngoài pending riêng của membership này. Nếu hoa hồng đã chín thành AVAILABLE (và có thể đã được rút), phần không thu hồi được KHÔNG lấy từ AVAILABLE gộp
 * của PT (thu nhập của việc khác), KHÔNG do nền tảng ứng và KHÔNG ghi thành PartnerReceivable: nó là sự cố OVER_RELEASED OPEN bền vững, idempotent (bên PT) trong
 * contract_unpaid_obligations cho admin, và `recovered`/`shortfall` báo đúng số đã di chuyển. Đây là bất biến tài chính: không cờ, env hay API nào khôi phục kiểu rút AVAILABLE gộp + receivable cũ.
 *
 * Lịch sử: trước đây hàm này chạy AVAILABLE-trước, gộp trên mọi khoản giới thiệu PT từng kiếm (cùng tiền lệ compensateNoShow dùng cho phí no-show của hợp đồng PT), hợp lý với phí
 * no-show vì đó là khoản nợ mới không có giao dịch riêng để khoanh, nhưng sai ở đây: khi PT có AVAILABLE từ một lần giới thiệu khác đã settle (ví dụ membership client tự huỷ,
 * vốn không bao giờ kích hoạt clawback), rút hũ đó trước để PENDING của chính giao dịch này nguyên vẹn trong khi ghi có số thu hồi vào bucket pending gym CỦA giao dịch này,
 * làm tổng pending của nó phình vượt giá gốc và phá bất biến tỷ lệ-hiện-tại của `releaseMembershipPending` (đã thấy khi chạy thật: `platformRate must be >= 0.1` trên một lần hoàn
 * membership 500k vốn đúng, vì gymPending+platformPending+ptPending cộng ra ~550k thay vì 500k). Khoanh PENDING-trước tránh không bao giờ đụng tiền mà giao dịch hiện tại không sở hữu.
 */
export async function clawbackMembershipReferral(params: {
  transactionId: string;
  gymId: string;
  ptUserId: string;
  amount: Prisma.Decimal;
  label: string;
  /** Khoá nghiệp vụ `REFERRAL_CLAWBACK:<membershipId>`: gọi lại cùng khoá thì phát lại kết quả lần đầu
   * thay vì thu hồi hoa hồng lần thứ hai. */
  idempotencyKey: string;
}): Promise<ClawbackResult> {
  const { transactionId, gymId, ptUserId, amount, label, idempotencyKey } = params;
  if (amount.lessThanOrEqualTo(0)) return { recovered: '0.00', shortfall: '0.00' };

  const [gymWallet, ptWallet] = await Promise.all([
    walletService.getOrCreateWallet('GYM', gymId),
    walletService.getOrCreateWallet('PT', ptUserId),
  ]);

  return walletService.withWallets([gymWallet.id, ptWallet.id], transactionId, (ops) =>
    withIdempotentLedgerOp(ops, idempotencyKey, async () => {
    let outstanding = amount;
    let recovered = ZERO;

    const pendingForTxn = await pendingRemainingForTxn(ops, ptWallet.id, transactionId);
    const fromPending = pendingForTxn.lessThan(outstanding) ? pendingForTxn : outstanding;
    if (fromPending.greaterThan(0)) {
      await ops.debit(ptWallet.id, fromPending, `${label} — referral clawback`, 'PENDING');
      recovered = recovered.plus(fromPending);
      outstanding = outstanding.minus(fromPending);
    }

    // Không bao giờ đụng gì ngoài pending riêng của membership NÀY. Hoa hồng đã chín và đã rút thì không bị thu lại từ thu nhập khác của PT.

    if (recovered.greaterThan(0)) {
      await ops.credit(gymWallet.id, recovered, `${label} — referral clawback returned`, 'PENDING');
    }

    const shortfall = outstanding;
    let obligationId: string | undefined;
    if (shortfall.greaterThan(0)) {
      // Hoa hồng của PT cho membership này đã chín (và có thể đã được rút), nên phần mà lần hoàn này lẽ ra phải thu lại không còn trong pending của membership. Đó là release
      // dư, không phải nợ của PT: sự cố OPEN cho admin (cùng quy ước kind và party như lần chấm dứt hợp đồng thấy một bên bị release dư). Không PartnerReceivable, không rút
      // gộp, không ứng trước: nguồn hoàn của gym chỉ đơn giản vẫn thiếu chừng đó và bước release hoàn từ những gì membership còn giữ.
      obligationId = await recordObligation(ops, {
        key: `${idempotencyKey}#OVER_RELEASED:PT`,
        transactionId,
        contractRef: label,
        kind: 'OVER_RELEASED',
        party: 'PT',
        owed: amount,
        paid: recovered,
        reason: `Referral clawback: the commission was already released to PT ${ptUserId}; this membership's own pending could not reclaim it`,
      });
    }

    return {
      recovered: recovered.toFixed(2),
      shortfall: shortfall.toFixed(2),
      owed: amount.toFixed(2),
      paid: recovered.toFixed(2),
      unpaid: shortfall.toFixed(2),
      ...(obligationId ? { obligationId } : {}),
    };
    }),
  );
}

export interface MembershipReleaseResult {
  released: { gym: string; platform: string; ptReferral: string };
  refundedToClient: string;
  forfeitedToRevenue: string;
  shortfall: string;
}

/**
 * (3)/(4) Membership đạt trạng thái cuối: hết hạn tự nhiên, client tự huỷ (không hoàn tiền), hoặc admin duyệt hoàn tiền ngoại lệ. Một hàm phục vụ cả hai endpoint HTTP
 * (`membership-release`, `membership-cancel-forfeit`): chúng chỉ khác ở phần khẳng định trạng thái của chính caller và ở `refundToClient`, là KHÔNG cho hai trigger đầu và
 * số theo tỷ lệ mà admin tính cho trigger thứ ba. Xem các route về chốt CANCELLED/EXPIRED tường minh; bản thân hàm này không có cách tự xác minh trạng thái của gym-service,
 * nên chốt nằm ở ranh giới mà caller không thể nói dối nếu không có bug code.
 *
 * Pending hiện tại của ba bên (GYM, PLATFORM(revenue), và PT giới thiệu nếu có) được đọc qua `pendingRemainingForTxn` và, theo bảo toàn, cộng lại bằng đúng giá gốc P: settle đưa toàn
 * bộ giá vào pending của gym+nền tảng, và việc chuyển giới thiệu chỉ dịch tiền giữa gym và PT, không bao giờ làm mất. `refundToClient` bị trừ khỏi tổng đó, và phần còn lại được chia
 * về bucket AVAILABLE của ba bên theo tỷ lệ phần pending HIỆN TẠI của họ (không phải tỷ lệ đóng băng ban đầu: chuyển giới thiệu hay clawback có thể đã làm đổi phần gym so với PT kể từ
 * lúc settle, và bên đang thực sự giữ tiền mới là bên release phải trả). Dùng lại `splitThreeWays` thay vì tự chia ba giữ nguyên các quy tắc đối soát chính xác đến đồng và làm tròn
 * (PT/gym làm tròn xuống, nền tảng nhận phần dư) giống mọi phép chia ba khác trong hệ thống.
 */
export async function releaseMembershipPending(params: {
  transactionId: string;
  gymId: string;
  clientId: string;
  ptUserId?: string | null;
  refundToClient: Prisma.Decimal;
  label: string;
  /** Khoá nghiệp vụ `MEMBERSHIP_RELEASE:<membershipId>`: gọi lại cùng khoá thì phát lại kết quả lần đầu thay vì chạy release lại. Điều này cũng đóng chỗ vướng có sẵn
   * mà lời gọi lại với `refundToClient > 0` trên membership đã rút hết từng ném lỗi ("pending is already fully released") thay vì phát lại, đúng kiểu retry mà
   * caller làm khi lần này đã commit nhưng nó crash trước khi ghi nhận thành công ở phía mình. */
  idempotencyKey: string;
}): Promise<MembershipReleaseResult> {
  const { transactionId, gymId, clientId, ptUserId, refundToClient, label, idempotencyKey } = params;

  const [gymWallet, revenueWallet, clientWallet, ptWallet] = await Promise.all([
    walletService.getOrCreateWallet('GYM', gymId),
    walletService.getRevenueWallet(),
    walletService.getOrCreateWallet('CLIENT', clientId),
    ptUserId ? walletService.getOrCreateWallet('PT', ptUserId) : Promise.resolve(null),
  ]);

  const walletIds = [gymWallet.id, revenueWallet.id, clientWallet.id, ...(ptWallet ? [ptWallet.id] : [])];

  return walletService.withWallets(walletIds, transactionId, (ops) =>
    withIdempotentLedgerOp(ops, idempotencyKey, async () => {
    const gymPending = await pendingRemainingForTxn(ops, gymWallet.id, transactionId);
    const platformPending = await pendingRemainingForTxn(ops, revenueWallet.id, transactionId);
    const ptPending = ptWallet ? await pendingRemainingForTxn(ops, ptWallet.id, transactionId) : ZERO;
    const totalPending = gymPending.plus(platformPending).plus(ptPending);

    // Idempotent: lời gọi thứ hai (ví dụ sweep hết hạn retry, hoặc gửi trùng) không thấy còn gì gắn với transactionId này và không làm gì.
    if (totalPending.isZero()) {
      if (refundToClient.greaterThan(0)) {
        throw new Error(
          `[MembershipLedger] ${label}: asked to refund ${refundToClient.toString()} but this membership's pending is already fully released`,
        );
      }
      return {
        released: { gym: '0.00', platform: '0.00', ptReferral: '0.00' },
        refundedToClient: '0.00',
        forfeitedToRevenue: '0.00',
        shortfall: '0.00',
      };
    }
    if (refundToClient.greaterThan(totalPending)) {
      throw new Error(
        `[MembershipLedger] ${label}: refund ${refundToClient.toString()} exceeds this membership's remaining pending ${totalPending.toString()}`,
      );
    }

    const withheld = totalPending.minus(refundToClient);
    // Tỷ lệ theo phần hiện tại, suy từ phép chia pending thực tế chứ không từ tỷ lệ settle đã đóng băng: phép chia Decimal chính xác tới dưới một đồng (xem contract-money.ts), nên
    // nó dựng lại đúng các số nguyên khi không có gì dịch (không giới thiệu) và đúng phép chia sau giới thiệu khi có.
    const rates: RateTable = {
      gymRate: gymPending.div(totalPending),
      platformRate: platformPending.div(totalPending),
      ptRate: ptPending.div(totalPending),
    };
    const entitlement = splitThreeWays(withheld, rates);

    if (gymPending.greaterThan(0)) await ops.debit(gymWallet.id, gymPending, `${label} — pending drained`, 'PENDING');
    if (platformPending.greaterThan(0)) await ops.debit(revenueWallet.id, platformPending, `${label} — pending drained`, 'PENDING');
    if (ptWallet && ptPending.greaterThan(0)) await ops.debit(ptWallet.id, ptPending, `${label} — pending drained`, 'PENDING');

    if (entitlement.gym.greaterThan(0)) {
      await ops.credit(gymWallet.id, entitlement.gym, `${label} — released`, 'AVAILABLE');
    }
    if (entitlement.platform.greaterThan(0)) {
      await ops.credit(revenueWallet.id, entitlement.platform, `${label} — released`, 'AVAILABLE');
    }
    if (ptWallet && entitlement.pt.greaterThan(0)) {
      await ops.credit(ptWallet.id, entitlement.pt, `${label} — released`, 'AVAILABLE');
    }

    if (refundToClient.greaterThan(0)) {
      await ops.credit(clientWallet.id, refundToClient, `${label} — refund`);
    }

    // Chênh lệch giữa số rút ra theo từng bên và số được ghi có lại chính là số đã tài trợ khoản hoàn: theo bảo đảm của splitThreeWays, tổng entitlement bằng `withheld`, nên
    // rút (totalPending) − tổng entitlement (withheld) === refundToClient chính xác. Ở đây không có gì có thể thiếu (refundToClient đã được kiểm biên ở trên), nên không có
    // đường thiếu như ở settleMembershipReferral/clawback.
    return {
      released: {
        gym: entitlement.gym.toFixed(2),
        platform: entitlement.platform.toFixed(2),
        ptReferral: entitlement.pt.toFixed(2),
      },
      refundedToClient: refundToClient.toFixed(2),
      forfeitedToRevenue: '0.00',
      shortfall: '0.00',
    };
    }),
  );
}
