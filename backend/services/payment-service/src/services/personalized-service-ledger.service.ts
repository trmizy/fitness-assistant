import { logger } from '@gym-coach/shared';
import { Prisma } from '../generated/prisma';
import { walletService } from './wallet.service';
import { withIdempotentLedgerOp } from './ledger-idempotency';
import { splitThreeWays, ZERO } from './contract-money';
import { ownPending, recordObligation } from './contract-ledger.service';

/**
 * Escrow cho đơn Personalized PT Service (ai-service).
 *
 * Cố ý là anh em nhỏ của contract-ledger.service.ts, không tái dùng các hàm có hình dạng hợp đồng PT của nó: đơn personalized-service không có khái niệm totalSessions/usedSessions,
 * mà là một khoản giá trọn gói, được giữ cho đến khi người mua chấp nhận phần việc đã giao (hoặc sweep tự chấp nhận làm thay họ sau khi hết thời gian xem xét) hoặc được hoàn. Cùng các
 * primitive bên dưới (walletService.withWallets, withIdempotentLedgerOp, recordObligation), chỉ khác dạng công thức.
 *
 * Ở đây không có `holdOrder`: bước "giữ" (giá → escrow, phần PT/nền tảng → PENDING) chính là việc đường checkout + webhook chung đã làm cho mọi khoản mua qua cổng (settleContractPayment,
 * gọi từ settlePurchase của webhook.service.ts); personalized-service chỉ cần chuyển sang dùng đường đó thay vì chuyển ví trực tiếp cũ. Viết primitive "giữ" thứ hai ở đây chỉ trùng lặp, không thêm gì.
 *
 * Không có phần của gym: PersonalizedService không có gymId, nên mọi phép chia ở đây chỉ giữa PT và nền tảng.
 */

export interface OrderParties {
  ptUserId: string;
  clientUserId: string;
}

export interface OrderRates {
  ptRate: Prisma.Decimal;
  platformRate: Prisma.Decimal;
}

interface ResolvedWallets {
  revenueId: string;
  ptId: string;
  clientId: string;
  all: string[];
}

async function resolveWallets(parties: OrderParties): Promise<ResolvedWallets> {
  const [revenue, pt, client] = await Promise.all([
    walletService.getRevenueWallet(),
    walletService.getOrCreateWallet('PT', parties.ptUserId),
    walletService.getOrCreateWallet('CLIENT', parties.clientUserId),
  ]);
  return { revenueId: revenue.id, ptId: pt.id, clientId: client.id, all: [revenue.id, pt.id, client.id] };
}

function split(amount: Prisma.Decimal, rates: OrderRates) {
  return splitThreeWays(amount, { ptRate: rates.ptRate, gymRate: ZERO, platformRate: rates.platformRate });
}

export interface ReleaseResult {
  released: { pt: string; platform: string };
}

/**
 * Bước 2 của vòng đời: người mua chấp nhận (hoặc tự chấp nhận). Toàn bộ phần pending của PT và nền tảng cho đơn này thành rút được. Không có khái niệm release một phần
 * (một đơn, một lần giao, chấp nhận hoặc hoàn cả đơn), nên hàm này luôn chuyển mọi thứ còn nằm trong pending của hai bên cho đơn đó.
 */
export async function releaseOrder(params: {
  transactionId: string;
  price: Prisma.Decimal;
  rates: OrderRates;
  parties: OrderParties;
  label: string;
  /** Khoá nghiệp vụ `PERSONALIZED_RELEASE:<orderId>`: một đơn chỉ được chấp nhận một lần, nên khoá này ổn định qua
   * các lần retry của CÙNG một lần chấp nhận (thủ công hay tự chấp nhận). */
  idempotencyKey: string;
}): Promise<ReleaseResult> {
  const { transactionId, price, rates, parties, label, idempotencyKey } = params;
  const wallets = await resolveWallets(parties);
  const shares = split(price, rates);

  return walletService.withWallets(wallets.all, transactionId, (ops) =>
    withIdempotentLedgerOp(ops, idempotencyKey, async () => {
      const move = async (
        walletId: string,
        amount: Prisma.Decimal,
        who: string,
      ): Promise<Prisma.Decimal> => {
        if (amount.lessThanOrEqualTo(0)) return ZERO;
        // Pending của đơn NÀY, không phải bucket gộp của ví: pending của PT và nền tảng còn chứa tiền chưa kiếm của các hợp đồng, membership và đơn khác.
        const held = await ownPending(ops, walletId, transactionId);
        const moving = held.lessThan(amount) ? held : amount;
        if (moving.lessThanOrEqualTo(0)) {
          logger.warn(`[PersonalizedServiceLedger] ${who} pending bucket empty for ${label} — nothing to release`);
          return ZERO;
        }
        await ops.debit(walletId, moving, `${label} — release to available`, 'PENDING');
        await ops.credit(walletId, moving, `${label} — order accepted`, 'AVAILABLE');
        return moving;
      };

      const pt = await move(wallets.ptId, shares.pt, 'PT');
      const platform = await move(wallets.revenueId, shares.platform, 'platform');

      return { released: { pt: pt.toFixed(2), platform: platform.toFixed(2) } };
    }),
  );
}

export interface RefundResult {
  /** Số client thật sự được ghi có (== `paid`). */
  refund: string;
  clawedBack: { pt: string; platform: string };
  /** Cùng con số với `unpaid` (giữ cho caller đọc field cũ). */
  shortfall: string;
  /** Số mà hoàn tiền yêu cầu, số mà tiền riêng của đơn này trả nổi, và phần còn lại. */
  owed: string;
  paid: string;
  unpaid: string;
  /** Chỉ có khi `unpaid > 0`: dòng REFUND_SHORT đang MỞ trong contract_unpaid_obligations. */
  obligationId?: string;
}

/**
 * Trả lại client `refundAmount`, chỉ tài trợ bằng tiền RIÊNG của đơn này.
 *
 * Phần hoàn của PT và nền tảng lấy từ số mỗi bên còn giữ trong PENDING cho đơn này (ownPending). Không đụng gì khác: không đụng số dư AVAILABLE gộp của PT hay nền tảng (chứa công việc khác của họ),
 * và nền tảng không ứng phần thiếu hay ghi PartnerReceivable. Client được ghi có đúng số đã rút (`paid`). Khi tiền riêng của đơn không đủ (thường vì nó đã được chấp nhận và release, nên pending
 * không còn), phần chênh (`unpaid`) thành nghĩa vụ REFUND_SHORT OPEN bền vững, idempotent với client trong contract_unpaid_obligations, ghi trong cùng DB transaction với các dòng sổ cái,
 * để admin xử lý qua công cụ nghĩa vụ có kiểm toán.
 *
 * Escrow không đổi: tiền mặt chưa rời nền tảng, chỉ quyền đòi nó đổi chủ.
 *
 * Đây là bất biến tài chính: không cờ, env hay API nào khôi phục kiểu rút gộp / nền tảng ứng / PartnerReceivable cũ.
 */
export async function refundOrder(params: {
  transactionId: string;
  refundAmount: Prisma.Decimal;
  rates: OrderRates;
  parties: OrderParties;
  label: string;
  /** Khoá nghiệp vụ `PERSONALIZED_REFUND:<orderId>:<refundAmount>`: gắn theo số tiền (không chỉ `<orderId>`) vì, như đường hoàn tiền chung trước đây mà nó thay thế, một đơn có thể được hoàn một
   * phần nhiều lần (các lần duyệt một phần có theo dõi trần của adminResolveRefund). Khoá cố định theo đơn sẽ biến mọi lần hoàn sau lần đầu thành phát lại vô hiệu của lần đầu thay vì một lần di chuyển thật thứ hai. */
  idempotencyKey: string;
}): Promise<RefundResult> {
  const { transactionId, refundAmount, rates, parties, label, idempotencyKey } = params;
  if (refundAmount.lessThanOrEqualTo(0)) throw new Error('refundAmount must be > 0');
  const wallets = await resolveWallets(parties);
  const shares = split(refundAmount, rates);

  return walletService.withWallets(wallets.all, transactionId, (ops) =>
    withIdempotentLedgerOp(ops, idempotencyKey, async () => {
      const clawedBack = { pt: ZERO, platform: ZERO };

      const clawback = async (walletId: string, amount: Prisma.Decimal, key: 'pt' | 'platform') => {
        if (amount.lessThanOrEqualTo(0)) return;
        // Chỉ pending của chính đơn này: hoàn lấy từ hũ gộp sẽ bị trả bằng các hợp đồng và đơn khác của PT. Phần còn lại là nghĩa vụ chưa trả của client, ghi bên dưới.
        const pending = await ownPending(ops, walletId, transactionId);
        const fromPending = pending.lessThan(amount) ? pending : amount;
        if (fromPending.greaterThan(0)) {
          await ops.debit(walletId, fromPending, `${label} — refund funded from pending`, 'PENDING');
          clawedBack[key] = clawedBack[key].plus(fromPending);
        }
      };

      await clawback(wallets.ptId, shares.pt, 'pt');
      await clawback(wallets.revenueId, shares.platform, 'platform');

      // Client nhận đúng số mà tiền riêng của đơn đã tài trợ.
      const paid = clawedBack.pt.plus(clawedBack.platform);
      if (paid.greaterThan(0)) {
        await ops.credit(wallets.clientId, paid, `${label} — refund`);
      }
      const unpaid = refundAmount.minus(paid);

      let obligationId: string | undefined;
      if (unpaid.greaterThan(0)) {
        obligationId = await recordObligation(ops, {
          key: idempotencyKey,
          transactionId,
          contractRef: label,
          kind: 'REFUND_SHORT',
          party: 'CLIENT',
          owed: refundAmount,
          paid,
          reason: "Personalized-service refund: the order's own pending money could not fund the full amount",
        });
      }
      return {
        refund: paid.toFixed(2),
        clawedBack: { pt: clawedBack.pt.toFixed(2), platform: clawedBack.platform.toFixed(2) },
        shortfall: unpaid.toFixed(2),
        owed: refundAmount.toFixed(2),
        paid: paid.toFixed(2),
        unpaid: unpaid.toFixed(2),
        ...(obligationId ? { obligationId } : {}),
      };
    }),
  );
}
