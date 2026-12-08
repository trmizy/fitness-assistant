/**
 * Mua gói tập PT ở chợ kế hoạch (TRAINING_PACKAGE_PURCHASE) qua cổng thanh toán.
 *
 * Chứng minh bằng sổ cái thật (DB *_test cô lập) rằng: webhook đã ký -> escrow + pending chia 90/10 -> gọi ai-service kích hoạt
 * -> pending của PT và nền tảng được nhả sang available đúng một lần; ai-service từ chối (409 NOT_ACTIVATABLE) thì client được hoàn
 * đủ và PT/nền tảng không nhận gì; lỗi truyền thì không nhả và sweep thử lại; callback trùng / song song / sweep không nhả hai lần.
 * ai-service là một HTTP server cục bộ (postServiceJson đọc AI_SERVICE_URL mỗi lời gọi), nên handleEvent -> settlePurchase ->
 * callActivateEndpoint (axios) -> releasePackagePurchase chạy thật.
 *
 * BACKEND INTEGRATION (TEST FIXTURE: dòng giao dịch PENDING + metadata tỷ lệ/bên được dựng tay đúng hình dạng checkout đóng băng;
 * checkout route được test riêng ở checkout-purpose-guard.test.ts). Run THIS FILE ALONE (it TRUNCATEs the shared ledger tables):
 *   DATABASE_URL="postgresql://gymcoach_test:gymcoach_test_password@localhost:55433/gymcoach_payment_pkg_test?schema=public" \
 *   FITNESS_DISABLE_REDIS=true ./node_modules/.bin/tsx --test src/__tests__/training-package-purchase.integration.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'crypto';
import type { AddressInfo } from 'node:net';
import { isTestDatabaseUrl } from './support/test-db-guard';

const canUseIntegrationDb = isTestDatabaseUrl(process.env.DATABASE_URL || '');
const skipOpts = { skip: canUseIntegrationDb ? false : 'Requires DATABASE_URL pointing at a *_test database.' };

type Answer = { status: number; body: unknown } | 'DROP';
const calls: Array<{ path: string; body: any; secret: string | undefined }> = [];
let responder: (path: string, body: any) => Answer = () => ({ status: 200, body: { success: true } });

const NOT_ACTIVATABLE: Answer = {
  status: 409,
  body: { success: false, error: { code: 'NOT_ACTIVATABLE', message: 'already purchased by another payment', currentStatus: 'PAID' } },
};

const server = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    calls.push({ path: req.url ?? '', body, secret: req.headers['x-service-secret'] as string | undefined });
    const answer = responder(req.url ?? '', body);
    if (answer === 'DROP') return void req.socket.destroy();
    res.writeHead(answer.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(answer.body));
  });
});
let serverReady: Promise<void> | undefined;
function startServer(): Promise<void> {
  serverReady ??= new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      process.env.AI_SERVICE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      delete process.env.AI_LAMBDA_NAME;
      resolve();
    });
  });
  return serverReady;
}

type Mods = {
  prisma: (typeof import('../repositories/prisma'))['prisma'];
  webhook: typeof import('../services/webhook.service');
  recon: typeof import('../services/reconciliation.service');
  reconcile: typeof import('../services/reconcile.service');
  wallet: (typeof import('../services/wallet.service'))['walletService'];
};
let mods: Mods | undefined;
async function load(): Promise<Mods> {
  await startServer();
  if (!mods) {
    mods = {
      prisma: (await import('../repositories/prisma')).prisma,
      webhook: await import('../services/webhook.service'),
      recon: await import('../services/reconciliation.service'),
      reconcile: await import('../services/reconcile.service'),
      wallet: (await import('../services/wallet.service')).walletService,
    };
  }
  return mods;
}

test.after(async () => {
  server.close();
  if (mods) await mods.prisma.$disconnect();
});

async function resetLedger(m: Mods) {
  await m.prisma.$executeRawUnsafe(
    'TRUNCATE wallet_ledger_entries, platform_commissions, partner_receivables, contract_unpaid_obligations, payment_transactions, wallets, ledger_operations RESTART IDENTITY CASCADE',
  );
  calls.length = 0;
  responder = () => ({ status: 200, body: { success: true } });
}

interface Checkout {
  purchaseId: string;
  txnId: string;
  providerTxnId: string;
  price: number;
  client: string;
  pt: string;
}

/** Một checkout client đã bắt đầu, đúng hình dạng đóng băng mà POST /internal/payments/checkout ghi (rates + parties). */
async function checkout(m: Mods, o: { price?: number; platformRate?: string; ptRate?: string } = {}): Promise<Checkout> {
  const price = o.price ?? 1_000_000;
  const id = randomUUID().slice(0, 8);
  const client = `client-${id}`;
  const pt = `pt-${id}`;
  const purchaseId = `purchase-${id}`;
  const providerTxnId = `vnpay_${randomUUID()}`;
  const txn = await m.prisma.paymentTransaction.create({
    data: {
      payerId: client,
      purpose: 'TRAINING_PACKAGE_PURCHASE',
      amount: price,
      currency: 'VND',
      status: 'PENDING',
      provider: 'VNPAY',
      providerTransactionId: providerTxnId,
      idempotencyKey: `checkout-${id}-${randomUUID()}`,
      relatedEntityType: 'TRAINING_PACKAGE_PURCHASE',
      relatedEntityId: purchaseId,
      activationStatus: 'PENDING',
      sourceService: 'ai-service',
      metadata: {
        rates: { platformRate: o.platformRate ?? '0.1000', ptRate: o.ptRate ?? '0.9000', gymRate: '0' },
        parties: { ptUserId: pt, gymId: null, clientUserId: client },
      },
    },
  });
  return { purchaseId, txnId: txn.id, providerTxnId, price, client, pt };
}

async function gatewayConfirms(m: Mods, c: Checkout, eventId = `evt_${randomUUID()}`) {
  return m.webhook.handleEvent({
    provider: 'VNPAY',
    providerEventId: eventId,
    providerTransactionId: c.providerTxnId,
    payload: {},
    status: 'PAID',
    paidAmountVnd: String(c.price),
  });
}

const txnRow = (m: Mods, c: Checkout) => m.prisma.paymentTransaction.findUniqueOrThrow({ where: { id: c.txnId } });
async function bal(m: Mods, type: 'CLIENT' | 'PT', id: string) {
  const w = await m.wallet.getOrCreateWallet(type, id);
  const fresh = await m.prisma.wallet.findUniqueOrThrow({ where: { id: w.id } });
  return { available: fresh.availableBalance.toFixed(2), pending: fresh.pendingBalance.toFixed(2) };
}
async function revenue(m: Mods) {
  const w = await m.wallet.getRevenueWallet();
  const fresh = await m.prisma.wallet.findUniqueOrThrow({ where: { id: w.id } });
  return { available: fresh.availableBalance.toFixed(2), pending: fresh.pendingBalance.toFixed(2) };
}
async function escrow(m: Mods) {
  const w = await m.wallet.getEscrowWallet();
  return (await m.prisma.wallet.findUniqueOrThrow({ where: { id: w.id } })).availableBalance.toFixed(2);
}
const activatePath = (c: Checkout) => `/internal/training-packages/purchases/${c.purchaseId}/activate-after-payment`;
const activateCalls = (c: Checkout) => calls.filter((x) => x.path === activatePath(c));
const releaseKey = (c: Checkout) => `TRAINING_PACKAGE_RELEASE:${c.txnId}`;

test('thanh toán xác nhận + ai-service kích hoạt -> PT nhận 90% available, nền tảng 10% available, escrow giữ đủ, ACTIVATED', skipOpts, async () => {
  const m = await load();
  await resetLedger(m);
  const c = await checkout(m, { price: 1_000_000 });

  const outcome = await gatewayConfirms(m, c);

  assert.equal(outcome, 'SETTLED');
  assert.equal(activateCalls(c).length, 1, 'ai-service được hỏi đúng một lần, đúng đường dẫn');
  assert.equal(activateCalls(c)[0].body.transactionId, c.txnId, 'body mang đúng transactionId để ai-service tự xác minh');
  assert.ok(activateCalls(c)[0].secret, 'có header x-service-secret');
  assert.deepEqual(await bal(m, 'PT', c.pt), { available: '900000.00', pending: '0.00' }, 'PT nhận 90%, đã rút được');
  assert.deepEqual(await revenue(m), { available: '100000.00', pending: '0.00' }, 'nền tảng giữ 10%');
  assert.deepEqual(await bal(m, 'CLIENT', c.client), { available: '0.00', pending: '0.00' }, 'client không nhận lại gì');
  assert.equal(await escrow(m), '1000000.00', 'tiền mặt vẫn nằm ở escrow, chỉ quyền đòi đổi chủ');
  const t = await txnRow(m, c);
  assert.equal(t.status, 'PAID');
  assert.equal(t.activationStatus, 'ACTIVATED');
  assert.equal((await m.prisma.ledgerOperation.findMany({ where: { key: releaseKey(c) } })).length, 1);
  await m.reconcile.assertInvariant('package purchase normal');
});

test('ai-service trả 409 NOT_ACTIVATABLE (đã mua bằng giao dịch khác) -> client được hoàn đủ, PT và nền tảng không nhận đồng nào, không nhả', skipOpts, async () => {
  const m = await load();
  await resetLedger(m);
  const c = await checkout(m, { price: 500_000 });
  responder = () => NOT_ACTIVATABLE;

  await gatewayConfirms(m, c);

  assert.equal(activateCalls(c).length, 1);
  assert.deepEqual(await bal(m, 'CLIENT', c.client), { available: '500000.00', pending: '0.00' }, 'hoàn đủ về ví client');
  assert.deepEqual(await bal(m, 'PT', c.pt), { available: '0.00', pending: '0.00' });
  assert.deepEqual(await revenue(m), { available: '0.00', pending: '0.00' });
  assert.equal(await escrow(m), '500000.00');
  const t = await txnRow(m, c);
  assert.equal(t.status, 'PAID', 'cổng đã thu tiền thật');
  assert.equal(t.activationStatus, 'ACTIVATION_FAILED', 'không kích hoạt, đóng cho sweep');
  assert.equal((await m.prisma.ledgerOperation.findMany({ where: { key: releaseKey(c) } })).length, 0, 'không có lần nhả nào');
  assert.equal((await m.prisma.ledgerOperation.findMany({ where: { key: `CONTRACT_UNACTIVATED_REFUND:${c.txnId}` } })).length, 1);
  await m.reconcile.assertInvariant('package purchase not activatable');
});

test('ai-service không với tới được (transport) -> tiền ở lại pending, KHÔNG nhả; sweep thử lại thì kích hoạt và nhả đúng một lần', skipOpts, async () => {
  const m = await load();
  await resetLedger(m);
  const c = await checkout(m, { price: 1_000_000 });
  responder = () => 'DROP';

  await gatewayConfirms(m, c);

  assert.deepEqual(await bal(m, 'PT', c.pt), { available: '0.00', pending: '900000.00' }, 'chưa kích hoạt thì PT chưa rút được');
  assert.deepEqual(await revenue(m), { available: '0.00', pending: '100000.00' });
  assert.equal((await txnRow(m, c)).activationStatus, 'PENDING');
  assert.equal((await m.prisma.ledgerOperation.findMany({ where: { key: releaseKey(c) } })).length, 0);

  responder = () => ({ status: 200, body: { success: true } });
  await m.recon.runReconciliation();

  assert.deepEqual(await bal(m, 'PT', c.pt), { available: '900000.00', pending: '0.00' });
  assert.deepEqual(await revenue(m), { available: '100000.00', pending: '0.00' });
  assert.equal((await txnRow(m, c)).activationStatus, 'ACTIVATED');
  assert.equal((await m.prisma.ledgerOperation.findMany({ where: { key: releaseKey(c) } })).length, 1);
  await m.reconcile.assertInvariant('package purchase transport retry');
});

test('callback trùng / event khác id / sweep / chạy lại activateOrRefund -> không nhả hai lần, số dư không đổi', skipOpts, async () => {
  const m = await load();
  await resetLedger(m);
  const c = await checkout(m, { price: 1_000_000 });
  const evt = `evt_${randomUUID()}`;

  await gatewayConfirms(m, c, evt);
  assert.equal(await gatewayConfirms(m, c, evt), 'DUPLICATE_EVENT');
  assert.equal(await gatewayConfirms(m, c, `evt_${randomUUID()}`), 'ALREADY_PAID');
  await m.recon.runReconciliation();
  // Admin/sweep chạy lại activateOrRefund trên dòng đã kích hoạt: hỏi ai-service lại (idempotent) và phát lại lần nhả cũ.
  assert.equal(await m.recon.activateOrRefund(await txnRow(m, c)), 'ACTIVATED');

  assert.deepEqual(await bal(m, 'PT', c.pt), { available: '900000.00', pending: '0.00' }, 'vẫn đúng 90%, không nhân đôi');
  assert.deepEqual(await revenue(m), { available: '100000.00', pending: '0.00' });
  assert.equal((await m.prisma.ledgerOperation.findMany({ where: { key: releaseKey(c) } })).length, 1);
  await m.reconcile.assertInvariant('package purchase duplicates');
});

test('ba callback song song cho cùng giao dịch -> PT chỉ nhận một lần', skipOpts, async () => {
  const m = await load();
  await resetLedger(m);
  const c = await checkout(m, { price: 1_000_000 });

  await Promise.allSettled([gatewayConfirms(m, c), gatewayConfirms(m, c), gatewayConfirms(m, c)]);
  await m.recon.runReconciliation();

  assert.deepEqual(await bal(m, 'PT', c.pt), { available: '900000.00', pending: '0.00' }, 'đúng một lần');
  assert.deepEqual(await revenue(m), { available: '100000.00', pending: '0.00' });
  assert.equal((await m.prisma.ledgerOperation.findMany({ where: { key: releaseKey(c) } })).length, 1);
  assert.equal((await txnRow(m, c)).activationStatus, 'ACTIVATED');
  await m.reconcile.assertInvariant('package purchase concurrent');
});

test('số tiền cổng báo sai -> AMOUNT_MISMATCH: không escrow, không gọi ai-service, không nhả', skipOpts, async () => {
  const m = await load();
  await resetLedger(m);
  const c = await checkout(m, { price: 1_000_000 });

  const outcome = await m.webhook.handleEvent({
    provider: 'VNPAY',
    providerEventId: `evt_${randomUUID()}`,
    providerTransactionId: c.providerTxnId,
    payload: {},
    status: 'PAID',
    paidAmountVnd: '1000',
  });

  assert.equal(outcome, 'AMOUNT_MISMATCH');
  assert.equal(activateCalls(c).length, 0);
  assert.notEqual((await txnRow(m, c)).status, 'PAID', 'không được settle (recordGatewayDiscrepancy đóng nó FAILED để admin xử lý)');
  assert.deepEqual(await bal(m, 'PT', c.pt), { available: '0.00', pending: '0.00' });
  assert.equal(await escrow(m), '0.00');
});

test('tỷ lệ nền tảng khác 10% (snapshot lúc checkout) được tôn trọng khi nhả: 85/15', skipOpts, async () => {
  const m = await load();
  await resetLedger(m);
  const c = await checkout(m, { price: 200_000, platformRate: '0.1500', ptRate: '0.8500' });

  await gatewayConfirms(m, c);

  assert.deepEqual(await bal(m, 'PT', c.pt), { available: '170000.00', pending: '0.00' });
  assert.deepEqual(await revenue(m), { available: '30000.00', pending: '0.00' });
  await m.reconcile.assertInvariant('package purchase 85/15');
});

test('dòng giao dịch thiếu snapshot tỷ lệ/bên -> settle từ chối (không phân bổ bừa), không kích hoạt', skipOpts, async () => {
  const m = await load();
  await resetLedger(m);
  const c = await checkout(m);
  await m.prisma.paymentTransaction.update({ where: { id: c.txnId }, data: { metadata: {} } });

  await assert.rejects(() => gatewayConfirms(m, c), /no frozen rate\/party snapshot/);

  assert.equal(activateCalls(c).length, 0);
  assert.equal(await escrow(m), '0.00');
});
