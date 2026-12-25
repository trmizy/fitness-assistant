/**
 * Gymini AI plans (purpose AI_SUBSCRIPTION) — the platform-only money flow, end to end inside payment-service:
 * gateway confirms -> settlePlatformSale -> ai-service activate callback -> releasePlatformSale (or, on a 409
 * NOT_ACTIVATABLE, refundUnactivatedPlatformSale). ai-service is a local HTTP server (postServiceJson reads
 * AI_SERVICE_URL per call), so the real handleEvent / activateOrRefund / ledger code runs against the isolated DB.
 *
 * BACKEND INTEGRATION. Run THIS FILE ALONE (it TRUNCATEs the shared ledger tables):
 *   DATABASE_URL="postgresql://gymcoach_test:gymcoach_test_password@localhost:55433/gymcoach_payment_test?schema=public" \
 *   FITNESS_DISABLE_REDIS=true ./node_modules/.bin/tsx --test src/__tests__/ai-subscription-ledger.integration.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'crypto';
import type { AddressInfo } from 'node:net';
import { isTestDatabaseUrl } from './support/test-db-guard';

const skipOpts = { skip: isTestDatabaseUrl(process.env.DATABASE_URL || '') ? false : 'Requires DATABASE_URL pointing at a *_test database.' };

type Answer = { status: number; body: unknown };
const calls: Array<{ path: string; body: any }> = [];
let responder: (path: string) => Answer = () => ({ status: 200, body: { success: true } });

const server = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    calls.push({ path: req.url ?? '', body });
    const a = responder(req.url ?? '');
    res.writeHead(a.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(a.body));
  });
});
let ready: Promise<void> | undefined;
const start = () =>
  (ready ??= new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      process.env.AI_SERVICE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      delete process.env.AI_LAMBDA_NAME;
      resolve();
    });
  }));

type Mods = {
  prisma: (typeof import('../repositories/prisma'))['prisma'];
  webhook: typeof import('../services/webhook.service');
  recon: typeof import('../services/reconciliation.service');
  wallet: (typeof import('../services/wallet.service'))['walletService'];
};
let mods: Mods | undefined;
async function load(): Promise<Mods> {
  await start();
  mods ??= {
    prisma: (await import('../repositories/prisma')).prisma,
    webhook: await import('../services/webhook.service'),
    recon: await import('../services/reconciliation.service'),
    wallet: (await import('../services/wallet.service')).walletService,
  };
  return mods;
}
test.after(async () => {
  server.close();
  if (mods) await mods.prisma.$disconnect();
});

async function reset(m: Mods) {
  await m.prisma.$executeRawUnsafe(
    'TRUNCATE wallet_ledger_entries, platform_commissions, partner_receivables, payment_transactions, wallets, ledger_operations, contract_unpaid_obligations RESTART IDENTITY CASCADE',
  );
  calls.length = 0;
  responder = () => ({ status: 200, body: { success: true } });
}

const PRICE = 99_000;

/** The exact frozen shape ai-service's checkoutAiSubscription sends (rates 1/0/0, client only). */
async function checkout(m: Mods, orderId: string) {
  const client = `client-${orderId}`;
  const providerTxnId = `vnpay_${randomUUID()}`;
  const txn = await m.prisma.paymentTransaction.create({
    data: {
      payerId: client,
      purpose: 'AI_SUBSCRIPTION',
      amount: PRICE,
      currency: 'VND',
      status: 'PENDING',
      provider: 'VNPAY',
      providerTransactionId: providerTxnId,
      idempotencyKey: `checkout-${orderId}-${randomUUID()}`,
      relatedEntityType: 'AI_SUBSCRIPTION',
      relatedEntityId: orderId,
      activationStatus: 'PENDING',
      sourceService: 'integration-test',
      metadata: { rates: { platformRate: '1', ptRate: '0', gymRate: '0' }, parties: { ptUserId: null, gymId: null, clientUserId: client } },
    },
  });
  return { orderId, client, providerTxnId, txnId: txn.id };
}
type Co = Awaited<ReturnType<typeof checkout>>;

const confirm = (m: Mods, c: Co, eventId = `evt_${randomUUID()}`) =>
  m.webhook.handleEvent({
    provider: 'VNPAY',
    providerEventId: eventId,
    providerTransactionId: c.providerTxnId,
    payload: {},
    status: 'PAID',
    paidAmountVnd: String(PRICE),
  });

async function wallet(m: Mods, w: { id: string }) {
  const f = await m.prisma.wallet.findUniqueOrThrow({ where: { id: w.id } });
  return { available: f.availableBalance.toFixed(2), pending: f.pendingBalance.toFixed(2) };
}
const revenue = async (m: Mods) => wallet(m, await m.wallet.getRevenueWallet());
const escrow = async (m: Mods) => (await wallet(m, await m.wallet.getEscrowWallet())).available;
const client = async (m: Mods, c: Co) => wallet(m, await m.wallet.getOrCreateWallet('CLIENT', c.client));
const activatePath = (c: Co) => `/internal/ai-subscriptions/orders/${c.orderId}/activate-after-payment`;

test('paid + activated: escrow holds the price, all of it is platform revenue (released), no PT wallet touched', skipOpts, async () => {
  const m = await load();
  await reset(m);
  const c = await checkout(m, 'order-a');

  await confirm(m, c);

  const asked = calls.filter((x) => x.path === activatePath(c));
  assert.equal(asked.length, 1, 'ai-service asked exactly once');
  assert.equal(asked[0].body.transactionId, c.txnId);
  assert.equal(await escrow(m), '99000.00');
  assert.deepEqual(await revenue(m), { available: '99000.00', pending: '0.00' });
  const txn = await m.prisma.paymentTransaction.findUniqueOrThrow({ where: { id: c.txnId } });
  assert.equal(txn.status, 'PAID');
  assert.equal(txn.activationStatus, 'ACTIVATED');
  assert.equal(await m.prisma.wallet.count({ where: { ownerType: 'PT' } }), 0, 'a platform-only sale creates no PT wallet');
});

test('a replayed gateway callback neither settles nor releases twice', skipOpts, async () => {
  const m = await load();
  await reset(m);
  const c = await checkout(m, 'order-b');
  // Two DIFFERENT gateway events for the same payment (fresh ids each run: the webhook dedupes event ids across runs).
  await confirm(m, c, `evt_${randomUUID()}`);
  await confirm(m, c, `evt_${randomUUID()}`);
  await m.recon.activateOrRefund(await m.prisma.paymentTransaction.findUniqueOrThrow({ where: { id: c.txnId } }));

  assert.equal(await escrow(m), '99000.00');
  assert.deepEqual(await revenue(m), { available: '99000.00', pending: '0.00' });
});

test('ai-service says NOT_ACTIVATABLE: the client gets the full price back once, the platform keeps nothing', skipOpts, async () => {
  const m = await load();
  await reset(m);
  const c = await checkout(m, 'order-c');
  responder = () => ({
    status: 409,
    body: { success: false, error: { code: 'NOT_ACTIVATABLE', message: 'cancelled', currentStatus: 'CANCELLED' } },
  });

  await confirm(m, c);
  // a second drive (sweep / admin retry) must not refund again
  assert.equal(await m.recon.activateOrRefund(await m.prisma.paymentTransaction.findUniqueOrThrow({ where: { id: c.txnId } })), 'REFUNDED');

  assert.deepEqual(await client(m, c), { available: '99000.00', pending: '0.00' });
  assert.deepEqual(await revenue(m), { available: '0.00', pending: '0.00' });
  assert.equal(await escrow(m), '99000.00', 'cash still held; the claim moved to the client');
  const txn = await m.prisma.paymentTransaction.findUniqueOrThrow({ where: { id: c.txnId } });
  assert.equal(txn.activationStatus, 'ACTIVATION_FAILED');
  assert.equal((txn.metadata as any).unactivatedRefund.amount, '99000.00');
  assert.equal((txn.metadata as any).unactivatedRefund.reason, 'NOT_ACTIVATABLE');
});

test('ai-service down: money stays pending, nothing released or refunded; the retry then releases', skipOpts, async () => {
  const m = await load();
  await reset(m);
  const c = await checkout(m, 'order-d');
  responder = () => ({ status: 503, body: { success: false } });

  await confirm(m, c);
  assert.deepEqual(await revenue(m), { available: '0.00', pending: '99000.00' }, 'held, not earned yet');
  let txn = await m.prisma.paymentTransaction.findUniqueOrThrow({ where: { id: c.txnId } });
  assert.equal(txn.activationStatus, 'PENDING', 'left for the sweep');

  responder = () => ({ status: 200, body: { success: true } });
  assert.equal(await m.recon.activateOrRefund(txn), 'ACTIVATED');
  assert.deepEqual(await revenue(m), { available: '99000.00', pending: '0.00' });
  txn = await m.prisma.paymentTransaction.findUniqueOrThrow({ where: { id: c.txnId } });
  assert.equal(txn.activationStatus, 'ACTIVATED');
});
