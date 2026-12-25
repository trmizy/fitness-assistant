import { logger } from '@gym-coach/shared';
import { Prisma } from '../generated/prisma';
import { walletService } from './wallet.service';
import { withIdempotentLedgerOp } from './ledger-idempotency';
import { ZERO } from './contract-money';
import { ownPending, recordObligation } from './contract-ledger.service';

/**
 * Ledger for a platform-only sale — a Gymini AI plan (purpose AI_SUBSCRIPTION, owned by ai-service).
 *
 * A deliberately small sibling of contract-ledger.service.ts and personalized-service-ledger.service.ts:
 * there is no PT and no gym, the whole price is the platform's. Same primitives (withWallets,
 * withIdempotentLedgerOp, ownPending, recordObligation) and the same three steps as every other
 * gateway purchase, so the reconciliation invariant (escrow == sum of everyone's claims) holds:
 *
 *   1. settle   (gateway confirmed)  escrow +price AVAILABLE, REVENUE +price PENDING
 *   2. release  (ai-service activated the plan)  REVENUE PENDING -> AVAILABLE, same amount
 *   3. refund   (ai-service said NOT_ACTIVATABLE instead)  REVENUE PENDING -> client wallet
 *
 * Every row is stamped with the purchase's own transaction id, and steps 2/3 only ever move what THAT
 * transaction put in pending (ownPending) — never the revenue wallet's pooled bucket.
 */

export interface PlatformSaleSettlement {
  escrowAfter: string;
  revenuePendingAfter: string;
}

/** Step 1. Compare-and-swap on the transaction status first: only the caller that flips it to PAID moves money. */
export async function settlePlatformSale(params: {
  transactionId: string;
  price: Prisma.Decimal;
  label: string;
}): Promise<PlatformSaleSettlement> {
  const { transactionId, price, label } = params;
  if (price.lessThanOrEqualTo(0)) throw new Error('price must be > 0');
  const [escrow, revenue] = await Promise.all([walletService.getEscrowWallet(), walletService.getRevenueWallet()]);

  return walletService.withWallets([escrow.id, revenue.id], transactionId, async (ops) => {
    const flipped = await ops.tx.paymentTransaction.updateMany({
      where: { id: transactionId, status: { not: 'PAID' } },
      data: { status: 'PAID', paidAt: new Date() },
    });
    if (flipped.count > 0) {
      await ops.credit(escrow.id, price, `${label} — received`);
      await ops.credit(revenue.id, price, `${label} — platform share`, 'PENDING');
    } else {
      logger.info(`[AiSubscriptionLedger] Transaction ${transactionId} already settled — skipping`);
    }
    return {
      escrowAfter: ops.balance(escrow.id, 'AVAILABLE').toFixed(2),
      revenuePendingAfter: ops.balance(revenue.id, 'PENDING').toFixed(2),
    };
  });
}

/**
 * Step 2. The plan is active, so the price is earned: this transaction's pending moves to AVAILABLE.
 * Idempotent per transaction — the activation sweep may call it again after a crash between this and
 * markActivated, and the replay moves nothing.
 */
export async function releasePlatformSale(params: { transactionId: string; label: string }): Promise<{ released: string }> {
  const { transactionId, label } = params;
  const revenue = await walletService.getRevenueWallet();
  return walletService.withWallets([revenue.id], transactionId, (ops) =>
    withIdempotentLedgerOp(ops, `AI_SUBSCRIPTION_RELEASE:${transactionId}`, async () => {
      const held = await ownPending(ops, revenue.id, transactionId);
      if (held.greaterThan(0)) {
        await ops.debit(revenue.id, held, `${label} — release to available`, 'PENDING');
        await ops.credit(revenue.id, held, `${label} — plan activated`, 'AVAILABLE');
      } else {
        logger.warn(`[AiSubscriptionLedger] ${label}: nothing pending to release`);
      }
      return { released: held.toFixed(2) };
    }),
  );
}

export interface PlatformSaleRefund {
  refunded: string;
  owed: string;
  unpaid: string;
  obligationId?: string;
}

/**
 * Step 3, instead of 2. ai-service answered that this payment cannot activate the order. The client gets
 * this transaction's money back in full, funded only by its own pending (D48: the platform never fronts
 * a gap; a shortfall — impossible unless the sale was already released — becomes an OPEN REFUND_SHORT
 * obligation for the admin). Marks the transaction ACTIVATION_FAILED with the same `unactivatedRefund`
 * marker the contract flow writes, so the sweep stops retrying and activateOrRefund never re-activates.
 */
export async function refundUnactivatedPlatformSale(params: {
  transactionId: string;
  clientUserId: string;
  label: string;
  reason: string;
  targetStatus: string | null;
}): Promise<PlatformSaleRefund> {
  const { transactionId, clientUserId, label, reason, targetStatus } = params;
  const idempotencyKey = `AI_SUBSCRIPTION_UNACTIVATED_REFUND:${transactionId}`;
  const [revenue, client] = await Promise.all([
    walletService.getRevenueWallet(),
    walletService.getOrCreateWallet('CLIENT', clientUserId),
  ]);

  return walletService.withWallets([revenue.id, client.id], transactionId, (ops) =>
    withIdempotentLedgerOp(ops, idempotencyKey, async () => {
      const txn = await ops.tx.paymentTransaction.findUniqueOrThrow({ where: { id: transactionId } });
      const price = new Prisma.Decimal(txn.amount);
      if (price.lessThanOrEqualTo(0)) throw new Error(`transaction ${transactionId} has no positive amount to refund`);

      const held = await ownPending(ops, revenue.id, transactionId);
      const paid = held.lessThan(price) ? held : price;
      if (paid.greaterThan(0)) {
        await ops.debit(revenue.id, paid, `${label} — pending reversed (payment refunded)`, 'PENDING');
        await ops.credit(client.id, paid, `${label} — refund (plan could not be activated)`);
      }
      const unpaid = price.minus(paid);
      let obligationId: string | undefined;
      if (unpaid.greaterThan(ZERO)) {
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
              contractStatus: targetStatus,
              idempotencyKey,
            },
          } as unknown as Prisma.InputJsonValue,
        },
      });

      logger.warn(`[AiSubscriptionLedger] ${label}: not activatable (${targetStatus ?? 'unknown'}) — refunded ${paid.toFixed(2)} of ${price.toFixed(2)} to client ${clientUserId}`);
      return {
        refunded: paid.toFixed(2),
        owed: price.toFixed(2),
        unpaid: unpaid.toFixed(2),
        ...(obligationId ? { obligationId } : {}),
      };
    }),
  );
}
