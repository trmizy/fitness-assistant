/**
 * POST /internal/payments/checkout — the platform-only rules for AI_SUBSCRIPTION (a Gymini AI plan).
 * Every refused request is refused by validation, before any gateway or database is touched.
 * Evidence label: BACKEND INTEGRATION without a database (real router, real middleware; nothing reaches Postgres or a gateway).
 * Run: ./node_modules/.bin/tsx --test src/__tests__/ai-subscription-checkout-rules.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';

process.env.INTERNAL_SERVICE_SECRET ||= 'ai-subscription-checkout-rules-secret-0123456789';
const SECRET = process.env.INTERNAL_SERVICE_SECRET;

let server: http.Server;
let base = '';

test.before(async () => {
  const { default: internalRoutes } = await import('../routes/internal.routes');
  const app = express();
  app.use(express.json());
  app.use('/internal', internalRoutes);
  server = await new Promise<http.Server>((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
test.after(async () => {
  server.close();
  const { prisma } = await import('../repositories/prisma');
  await prisma.$disconnect();
});

const valid = () => ({
  purpose: 'AI_SUBSCRIPTION',
  relatedEntityType: 'AI_SUBSCRIPTION',
  relatedEntityId: 'order-1',
  amount: 99000,
  rates: { platformRate: '1', ptRate: '0', gymRate: '0' },
  parties: { clientUserId: 'client-1' },
  idempotencyKey: 'k-1',
  initiatedBy: 'client-1',
  sourceService: 'ai-service',
  provider: 'VNPAY',
});

async function post(body: unknown) {
  const res = await fetch(`${base}/internal/payments/checkout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-service-secret': SECRET },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

test('AI_SUBSCRIPTION with a PT party is refused', async () => {
  const r = await post({ ...valid(), parties: { clientUserId: 'client-1', ptUserId: 'pt-1' } });
  assert.equal(r.status, 400);
  assert.equal(r.body.error.code, 'VALIDATION_ERROR');
});

test('AI_SUBSCRIPTION with a gym party is refused', async () => {
  const r = await post({ ...valid(), parties: { clientUserId: 'client-1', gymId: 'gym-1' } });
  assert.equal(r.status, 400);
});

test('AI_SUBSCRIPTION that books any share to a PT or gym is refused', async () => {
  assert.equal((await post({ ...valid(), rates: { platformRate: '0.9', ptRate: '0.1', gymRate: '0' } })).status, 400);
  assert.equal((await post({ ...valid(), rates: { platformRate: '0.9', ptRate: '0', gymRate: '0.1' } })).status, 400);
});

test('AI_SUBSCRIPTION purpose must match its entity type', async () => {
  assert.equal((await post({ ...valid(), relatedEntityType: 'PT_CONTRACT' })).status, 400);
});

test('a PT purchase still requires its PT party (no regression from making ptUserId optional)', async () => {
  const r = await post({
    ...valid(),
    purpose: 'PERSONALIZED_SERVICE_PURCHASE',
    relatedEntityType: 'PERSONALIZED_SERVICE_PURCHASE',
    rates: { platformRate: '0.1', ptRate: '0.9', gymRate: '0' },
  });
  assert.equal(r.status, 400);
  // zod's flatten() files a nested-path issue under its first key
  assert.deepEqual(r.body.error.details.fieldErrors.parties, ['Required']);
});

test('without the service secret nothing is reachable', async () => {
  const res = await fetch(`${base}/internal/payments/checkout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(valid()),
  });
  assert.equal(res.status, 401);
});
