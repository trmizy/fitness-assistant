/** Payment-side dispute runtime gate: pure logic, no database. Evidence label: CODE-LEVEL UNIT TEST. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { lateOpenSettlementVerdict, paymentGateVerdict, LATE_OPEN_SETTLEMENT_FLAG } from '../services/late-open-settlement-flag';
import { MARKER_VALUE, DEV_MARKER_VALUE, AWS_DEV_MARKER_VALUE, verdictSignature } from '../services/dispute-runtime-gate';

const e2e = (over: Record<string, string | undefined> = {}): NodeJS.ProcessEnv =>
  ({
    NODE_ENV: 'development',
    DISPUTE_RUNTIME_MODE: 'e2e-isolated',
    DISPUTE_E2E_COMPOSE_MARKER: MARKER_VALUE,
    DISPUTE_E2E_DB_ALLOWLIST: 'gymini_payment_e2e',
    DATABASE_URL: 'postgresql://u:pw@h:5432/gymini_payment_e2e',
    ...over,
  }) as NodeJS.ProcessEnv;

test('payment gate: opens in e2e only with every condition, closes on every misconfiguration', () => {
  assert.equal(verdictSignature(paymentGateVerdict(e2e())), 'e2e-isolated:open');
  for (const [label, env] of [
    ['production', e2e({ NODE_ENV: 'production' })],
    ['no marker', e2e({ DISPUTE_E2E_COMPOSE_MARKER: undefined })],
    ['no mode', e2e({ DISPUTE_RUNTIME_MODE: undefined })],
    ['db not allowlisted', e2e({ DATABASE_URL: 'postgresql://u:pw@h/gymcoach_payment' })],
    ['allowlisted but not _e2e', e2e({ DISPUTE_E2E_DB_ALLOWLIST: 'gymcoach_payment', DATABASE_URL: 'postgresql://u:pw@h/gymcoach_payment' })],
  ] as Array<[string, NodeJS.ProcessEnv]>) {
    assert.equal(paymentGateVerdict(env).open, false, label);
    assert.equal(verdictSignature(paymentGateVerdict(env)), 'locked:closed', label);
  }
});

test('late-open OPEN-L settlement is NEVER effective in the e2e environment, even when the variable asks for on', () => {
  const warn = console.warn;
  console.warn = () => undefined;
  try {
    const v = lateOpenSettlementVerdict(e2e({ [LATE_OPEN_SETTLEMENT_FLAG]: 'true' }));
    assert.equal(v.effective, false);
    assert.equal(v.refusedBecause, 'E2E_FLAG_NOT_PERMITTED');
    assert.equal(lateOpenSettlementVerdict(e2e({ [LATE_OPEN_SETTLEMENT_FLAG]: 'true', NODE_ENV: 'production' })).effective, false);
  } finally {
    console.warn = warn;
  }
});

test('test mode unchanged: NODE_ENV=test + DB ending _test is open', () => {
  const env = { NODE_ENV: 'test', [LATE_OPEN_SETTLEMENT_FLAG]: 'true', DATABASE_URL: 'postgresql://u:pw@localhost:55433/x_test' } as NodeJS.ProcessEnv;
  assert.equal(lateOpenSettlementVerdict(env).effective, true);
});

// ───────────────────────── dev-shared mode (docker-compose.dispute-dev.yml, owner approval 09/11/2026) ─────────────────────────
const dev = (over: Record<string, string | undefined> = {}): NodeJS.ProcessEnv =>
  ({
    NODE_ENV: 'development',
    DISPUTE_RUNTIME_MODE: 'dev-shared',
    DISPUTE_DEV_COMPOSE_MARKER: DEV_MARKER_VALUE,
    DATABASE_URL: 'postgresql://u:pw@postgres:5432/gymcoach_payment',
    ...over,
  }) as NodeJS.ProcessEnv;

test('payment gate dev-shared: opens only with every condition, closes on every single wrong item', () => {
  assert.equal(verdictSignature(paymentGateVerdict(dev())), 'dev-shared:open');
  assert.notEqual(DEV_MARKER_VALUE, MARKER_VALUE);
  for (const db of ['gymcoach_user', 'gymcoach_payment', 'gymcoach_gym', 'gymcoach_user_official', 'gymcoach_payment_official', 'gymcoach_gym_official']) assert.equal(paymentGateVerdict(dev({ DATABASE_URL: `postgresql://u:pw@h/${db}` })).open, true, db);
  for (const [label, env, why] of [
    ['wrong mode', dev({ DISPUTE_RUNTIME_MODE: 'Dev-shared' }), 'NOT_TEST_ENV'],
    ['no mode', dev({ DISPUTE_RUNTIME_MODE: undefined }), 'NOT_TEST_ENV'],
    ['no marker', dev({ DISPUTE_DEV_COMPOSE_MARKER: undefined }), 'DEV_MARKER_MISSING'],
    ['e2e marker instead of dev marker', dev({ DISPUTE_DEV_COMPOSE_MARKER: MARKER_VALUE }), 'DEV_MARKER_MISSING'],
    ['production', dev({ NODE_ENV: 'production' }), 'DEV_NODE_ENV_NOT_ALLOWED'],
    ['NODE_ENV unset', dev({ NODE_ENV: undefined }), 'DEV_NODE_ENV_NOT_ALLOWED'],
    ['db gymcoach_payment_prod', dev({ DATABASE_URL: 'postgresql://u:pw@h/gymcoach_payment_prod' }), 'DEV_DB_NOT_ALLOWLISTED'],
    ['db gymcoach_payment_e2e', dev({ DATABASE_URL: 'postgresql://u:pw@h/gymcoach_payment_e2e' }), 'DEV_DB_NOT_ALLOWLISTED'],
    ['db gymini_payment_e2e', dev({ DATABASE_URL: 'postgresql://u:pw@h/gymini_payment_e2e' }), 'DEV_DB_NOT_ALLOWLISTED'],
    ['db gymcoach_payment_official2 (near miss)', dev({ DATABASE_URL: 'postgresql://u:pw@h/gymcoach_payment_official2' }), 'DEV_DB_NOT_ALLOWLISTED'],
    ['db gymcoach_payment_official_old (near miss)', dev({ DATABASE_URL: 'postgresql://u:pw@h/gymcoach_payment_official_old' }), 'DEV_DB_NOT_ALLOWLISTED'],
    ['db xgymcoach_payment_official (prefix)', dev({ DATABASE_URL: 'postgresql://u:pw@h/xgymcoach_payment_official' }), 'DEV_DB_NOT_ALLOWLISTED'],
    ['db GYMCOACH_PAYMENT_OFFICIAL (case)', dev({ DATABASE_URL: 'postgresql://u:pw@h/GYMCOACH_PAYMENT_OFFICIAL' }), 'DEV_DB_NOT_ALLOWLISTED'],
    ['db gymcoach_auth_official (not a dispute service)', dev({ DATABASE_URL: 'postgresql://u:pw@h/gymcoach_auth_official' }), 'DEV_DB_NOT_ALLOWLISTED'],
    ['official DB but production', dev({ DATABASE_URL: 'postgresql://u:pw@h/gymcoach_payment_official', NODE_ENV: 'production' }), 'DEV_NODE_ENV_NOT_ALLOWED'],
    ['official DB but no marker', dev({ DATABASE_URL: 'postgresql://u:pw@h/gymcoach_payment_official', DISPUTE_DEV_COMPOSE_MARKER: undefined }), 'DEV_MARKER_MISSING'],
    ['db unset', dev({ DATABASE_URL: undefined }), 'DEV_DB_NOT_ALLOWLISTED'],
    ['env-provided allowlist ignored (dev var)', dev({ DATABASE_URL: 'postgresql://u:pw@h/other_db', DISPUTE_DEV_DB_ALLOWLIST: 'other_db' }), 'DEV_DB_NOT_ALLOWLISTED'],
    ['env-provided allowlist ignored (e2e var)', dev({ DATABASE_URL: 'postgresql://u:pw@h/other_db', DISPUTE_E2E_DB_ALLOWLIST: 'other_db' }), 'DEV_DB_NOT_ALLOWLISTED'],
  ] as Array<[string, NodeJS.ProcessEnv, string]>) {
    const v = paymentGateVerdict(env);
    assert.equal(v.open, false, label);
    assert.equal(verdictSignature(v), 'locked:closed', label);
    assert.equal(v.refusedBecause, why, label);
  }
  // NODE_ENV=test is test mode only (and needs a *_test database): dev-shared variables do not open anything there
  assert.equal(paymentGateVerdict(dev({ NODE_ENV: 'test' })).mode, 'test');
  assert.equal(paymentGateVerdict(dev({ NODE_ENV: 'test' })).open, false);
});

test('payment gate dev-shared on the OFFICIAL database: opens with the same signature as dev; late-open OPEN-L stays off', () => {
  const official = dev({ DATABASE_URL: 'postgresql://u:pw@h/gymcoach_payment_official' });
  assert.equal(verdictSignature(paymentGateVerdict(official)), 'dev-shared:open');
  assert.equal(paymentGateVerdict(official).database, 'gymcoach_payment_official');
  // the peer comparison ignores the database name: official and dev signatures are identical (user-service compares exactly this)
  assert.equal(verdictSignature(paymentGateVerdict(official)), verdictSignature(paymentGateVerdict(dev())));
  const warn = console.warn;
  console.warn = () => undefined;
  try {
    const v = lateOpenSettlementVerdict({ ...official, [LATE_OPEN_SETTLEMENT_FLAG]: 'true' } as NodeJS.ProcessEnv);
    assert.equal(v.effective, false);
    assert.equal(v.refusedBecause, 'DEV_FLAG_NOT_PERMITTED');
  } finally {
    console.warn = warn;
  }
});

test('late-open OPEN-L settlement is NEVER effective in dev-shared, even when the variable asks for on', () => {
  const warn = console.warn;
  console.warn = () => undefined;
  try {
    const v = lateOpenSettlementVerdict(dev({ [LATE_OPEN_SETTLEMENT_FLAG]: 'true' }));
    assert.equal(v.effective, false);
    assert.equal(v.refusedBecause, 'DEV_FLAG_NOT_PERMITTED');
    // a closed dev gate (wrong marker) is refused as well
    assert.equal(lateOpenSettlementVerdict(dev({ [LATE_OPEN_SETTLEMENT_FLAG]: 'true', DISPUTE_DEV_COMPOSE_MARKER: undefined })).effective, false);
    assert.equal(lateOpenSettlementVerdict(dev({ [LATE_OPEN_SETTLEMENT_FLAG]: 'true', NODE_ENV: 'production' })).effective, false);
  } finally {
    console.warn = warn;
  }
});

// ───────────────────────── aws-dev mode (stack DEV trên AWS Lambda, chủ dự án duyệt 08/12/2026) ─────────────────────────
const aws = (over: Record<string, string | undefined> = {}): NodeJS.ProcessEnv =>
  ({
    NODE_ENV: 'production',
    DISPUTE_RUNTIME_MODE: 'aws-dev',
    DISPUTE_AWS_DEV_MARKER: AWS_DEV_MARKER_VALUE,
    AWS_EXECUTION_ENV: 'AWS_Lambda_nodejs22.x',
    AWS_LAMBDA_FUNCTION_NAME: 'fitness-assistant-dev-payment',
    DATABASE_URL: 'postgresql://u:pw@aurora.example:5432/fitness_assistant_payment',
    ...over,
  }) as NodeJS.ProcessEnv;

test('payment gate aws-dev: opens only with every condition (own Lambda + own DB), closes on every single wrong item', () => {
  assert.equal(verdictSignature(paymentGateVerdict(aws())), 'aws-dev:open');
  assert.equal(verdictSignature(paymentGateVerdict(aws({ AWS_LAMBDA_FUNCTION_NAME: 'fitness-assistant-dev-payment-jobs' }))), 'aws-dev:open');
  for (const [label, env, why] of [
    ['production without mode', aws({ DISPUTE_RUNTIME_MODE: undefined }), 'NOT_TEST_ENV'],
    ['NODE_ENV development', aws({ NODE_ENV: 'development' }), 'AWS_DEV_NODE_ENV_NOT_ALLOWED'],
    ['marker missing', aws({ DISPUTE_AWS_DEV_MARKER: undefined }), 'AWS_DEV_MARKER_MISSING'],
    ['dev-shared marker', aws({ DISPUTE_AWS_DEV_MARKER: DEV_MARKER_VALUE }), 'AWS_DEV_MARKER_MISSING'],
    ['not a Lambda', aws({ AWS_EXECUTION_ENV: undefined }), 'AWS_DEV_NOT_DEV_LAMBDA'],
    ['other stage function', aws({ AWS_LAMBDA_FUNCTION_NAME: 'fitness-assistant-prod-payment' }), 'AWS_DEV_NOT_DEV_LAMBDA'],
    ['function of another service (user Lambda)', aws({ AWS_LAMBDA_FUNCTION_NAME: 'fitness-assistant-dev-user' }), 'AWS_DEV_DB_NOT_ALLOWLISTED'],
    ['user db on the payment Lambda', aws({ DATABASE_URL: 'postgresql://u:pw@h/fitness_assistant_user' }), 'AWS_DEV_DB_NOT_ALLOWLISTED'],
    ['local dev db', aws({ DATABASE_URL: 'postgresql://u:pw@h/gymcoach_payment' }), 'AWS_DEV_DB_NOT_ALLOWLISTED'],
    ['db unset', aws({ DATABASE_URL: undefined }), 'AWS_DEV_DB_NOT_ALLOWLISTED'],
  ] as Array<[string, NodeJS.ProcessEnv, string]>) {
    const g = paymentGateVerdict(env);
    assert.equal(g.open, false, label);
    assert.equal(g.mode, 'locked', label);
    assert.equal(g.refusedBecause, why, label);
  }
  assert.notEqual(AWS_DEV_MARKER_VALUE, MARKER_VALUE);
  assert.notEqual(AWS_DEV_MARKER_VALUE, DEV_MARKER_VALUE);
  // NODE_ENV=test is the test mode only; the aws-dev variables do not open anything there
  assert.equal(paymentGateVerdict(aws({ NODE_ENV: 'test' })).mode, 'test');
});

test('late-open OPEN-L settlement is NEVER effective in aws-dev, even when the variable asks for on', () => {
  const warn = console.warn;
  console.warn = () => undefined;
  try {
    const v = lateOpenSettlementVerdict(aws({ [LATE_OPEN_SETTLEMENT_FLAG]: 'true' }));
    assert.equal(v.effective, false);
    assert.equal(v.refusedBecause, 'DEV_FLAG_NOT_PERMITTED');
    assert.equal(lateOpenSettlementVerdict(aws({ [LATE_OPEN_SETTLEMENT_FLAG]: 'true', DISPUTE_AWS_DEV_MARKER: undefined })).effective, false);
    assert.equal(lateOpenSettlementVerdict(aws({ [LATE_OPEN_SETTLEMENT_FLAG]: 'true', DISPUTE_RUNTIME_MODE: undefined })).effective, false);
  } finally {
    console.warn = warn;
  }
});
