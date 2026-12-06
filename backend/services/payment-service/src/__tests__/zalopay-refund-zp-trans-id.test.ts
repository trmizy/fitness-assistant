/**
 * B5 (partner audit 2026-12-06): ZaloPay /v2/refund needs zp_trans_id, not app_trans_id.
 * TEST FIXTURE: axios.post is stubbed in-process (no network, no DB); the MAC is recomputed from the documented formula
 * app_id|zp_trans_id|amount|description|timestamp.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

process.env.ZALOPAY_APP_ID = '2553';
process.env.ZALOPAY_KEY1 = 'test-key1';
process.env.ZALOPAY_KEY2 = 'test-key2';
process.env.ZALOPAY_ENDPOINT = 'https://zalopay.invalid';

// Imported after the env is set because the provider reads it at module load.
const axios = require('axios') as { post: (url: string, body: string, cfg: unknown) => Promise<{ data: unknown }> };
const { ZaloPayProvider } = require('../providers/zalopay.provider') as typeof import('../providers/zalopay.provider');

const APP_TRANS_ID = '261206_abcdef0123456789abcd';
const ZP_TRANS_ID = '261206000012345';

function stubZaloPay(queryReply: unknown) {
  const calls: { url: string; form: URLSearchParams }[] = [];
  const original = axios.post;
  axios.post = async (url: string, body: string) => {
    const form = new URLSearchParams(body);
    calls.push({ url, form });
    if (url.endsWith('/v2/query')) return { data: queryReply };
    return { data: { return_code: 1, return_message: 'ok', refund_id: 'rf-1' } };
  };
  return { calls, restore: () => { axios.post = original; } };
}

test('refund sends the zp_trans_id from /v2/query (never the app_trans_id) and signs over it', async () => {
  const stub = stubZaloPay({ return_code: 1, amount: 50000, zp_trans_id: ZP_TRANS_ID });
  try {
    const res = await new ZaloPayProvider().refund({ transactionId: 'txn-1', providerTransactionId: APP_TRANS_ID, amount: 50000, reason: 'refund' });
    assert.equal(res.success, true);
    const refund = stub.calls.find((c) => c.url.endsWith('/v2/refund'));
    assert.ok(refund, 'refund endpoint was called');
    assert.equal(refund.form.get('zp_trans_id'), ZP_TRANS_ID);
    assert.notEqual(refund.form.get('zp_trans_id'), APP_TRANS_ID);
    const expectedMac = crypto
      .createHmac('sha256', 'test-key1')
      .update(`2553|${ZP_TRANS_ID}|50000|refund|${refund.form.get('timestamp')}`)
      .digest('hex');
    assert.equal(refund.form.get('mac'), expectedMac);
    // the lookup asked ZaloPay about OUR app_trans_id
    assert.equal(stub.calls[0].form.get('app_trans_id'), APP_TRANS_ID);
  } finally {
    stub.restore();
  }
});

test('refund is refused (and /v2/refund never called) when ZaloPay does not report the order as paid', async () => {
  for (const reply of [{ return_code: 3 }, { return_code: 2 }, { return_code: 1, amount: 50000 }]) {
    const stub = stubZaloPay(reply);
    try {
      await assert.rejects(
        () => new ZaloPayProvider().refund({ transactionId: 'txn-2', providerTransactionId: APP_TRANS_ID, amount: 50000 }),
        /refund refused/,
      );
      assert.equal(stub.calls.some((c) => c.url.endsWith('/v2/refund')), false);
    } finally {
      stub.restore();
    }
  }
});
