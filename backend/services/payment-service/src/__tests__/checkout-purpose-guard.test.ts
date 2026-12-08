/**
 * Luật checkout theo loại mua cho TRAINING_PACKAGE_PURCHASE (checkout-purpose-guard.ts) + hợp đồng của bảng tỷ lệ mà checkout dùng.
 * Thuần logic, không cần DB. (TEST FIXTURE / CODE AUDIT cấp unit: chưa đi qua HTTP route.)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Prisma } from '../generated/prisma';
import { checkoutPurposeViolation } from '../services/checkout-purpose-guard';
import { assertRatesValid, MIN_PLATFORM_RATE } from '../services/contract-money';

const D = (v: string) => new Prisma.Decimal(v);
const base = () => ({
  purpose: 'TRAINING_PACKAGE_PURCHASE',
  relatedEntityType: 'TRAINING_PACKAGE_PURCHASE',
  rates: { gymRate: D('0') },
  parties: { ptUserId: 'pt-1', clientUserId: 'client-1', gymId: null as string | null },
});

test('gói tập hợp lệ: không vi phạm', () => {
  assert.equal(checkoutPurposeViolation(base()), null);
});

test('loại mua khác không bị luật gói tập đụng tới (giữ nguyên hành vi cũ)', () => {
  assert.equal(
    checkoutPurposeViolation({ ...base(), purpose: 'GYM_MEMBERSHIP', relatedEntityType: 'GYM_MEMBERSHIP', rates: { gymRate: D('0.9') }, parties: { ptUserId: 'p', clientUserId: 'c', gymId: 'g' } }),
    null,
  );
  assert.equal(checkoutPurposeViolation({ ...base(), purpose: 'PERSONALIZED_SERVICE_PURCHASE', relatedEntityType: 'PERSONALIZED_SERVICE_PURCHASE' }), null);
});

test('relatedEntityType khác purpose -> từ chối (tránh định tuyến kích hoạt sai service)', () => {
  const v = checkoutPurposeViolation({ ...base(), relatedEntityType: 'PT_CONTRACT' });
  assert.equal(v?.code, 'INVALID_CHECKOUT');
});

test('có phần gym (gymRate > 0 hoặc gymId) -> từ chối', () => {
  assert.equal(checkoutPurposeViolation({ ...base(), rates: { gymRate: D('0.2') } })?.code, 'INVALID_RATE_TABLE');
  assert.equal(checkoutPurposeViolation({ ...base(), parties: { ptUserId: 'pt-1', clientUserId: 'client-1', gymId: 'gym-1' } })?.code, 'INVALID_RATE_TABLE');
});

test('PT tự mua gói của mình -> từ chối', () => {
  assert.equal(checkoutPurposeViolation({ ...base(), parties: { ptUserId: 'x', clientUserId: 'x', gymId: null } })?.code, 'INVALID_CHECKOUT');
});

test('bảng tỷ lệ checkout dùng: sàn nền tảng 10% và tổng = 1 được ép (assertRatesValid)', () => {
  assert.equal(MIN_PLATFORM_RATE.toString(), '0.1');
  assertRatesValid({ platformRate: D('0.1'), ptRate: D('0.9'), gymRate: D('0') });
  assert.throws(() => assertRatesValid({ platformRate: D('0.05'), ptRate: D('0.95'), gymRate: D('0') }), /platformRate must be >=/);
  assert.throws(() => assertRatesValid({ platformRate: D('0.1'), ptRate: D('0.8'), gymRate: D('0') }), /must equal exactly 1/);
});
