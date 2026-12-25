import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Which x-service-secret values /internal/* of user-service accepts, per environment. serviceSecret.middleware.ts reads its env once at import,
 * so every case runs in a fresh child process. Evidence label: TEST FIXTURE (middleware called directly, no HTTP server).
 * No secret value is printed: the dev default is read from the source, the "real" secrets are made up for the test.
 */
const MIDDLEWARE = path.join(__dirname, '../middleware/serviceSecret.middleware.ts');
const REAL = 'r'.repeat(8) + '-configured-strong-secret-for-test-only-0123456789';

function devDefault(): string {
  const src = fs.readFileSync(MIDDLEWARE, 'utf8');
  const lit = src.match(/DEV_DEFAULTS\s*=\s*\[\s*["']([^"']+)["']/);
  assert.ok(lit, 'DEV_DEFAULTS literal not found (code changed — update this test)');
  return lit![1];
}

/** true when the middleware lets `provided` through, under `env`. */
function accepts(env: Record<string, string | undefined>, provided: string | undefined): boolean {
  const script = `
    const { serviceSecretMiddleware } = require(${JSON.stringify(MIDDLEWARE)});
    let passed = false;
    const res = { status() { return this; }, json() { return this; } };
    const headers = ${provided === undefined ? '{}' : `{ 'x-service-secret': ${JSON.stringify(provided)} }`};
    serviceSecretMiddleware({ headers }, res, () => { passed = true; });
    process.stdout.write(passed ? 'PASS' : 'BLOCK');
  `;
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const k of ['NODE_ENV', 'INTERNAL_SERVICE_SECRET', 'INTERNAL_API_SECRET', 'ALLOW_INSECURE_DEV_SECRETS']) delete childEnv[k];
  for (const [k, v] of Object.entries(env)) if (v !== undefined) childEnv[k] = v;
  const out = execFileSync(process.execPath, ['--import', 'tsx', '-e', script], { env: childEnv, encoding: 'utf8' });
  return out.trim().endsWith('PASS');
}

test('a configured real secret is accepted; a wrong, empty or near-miss one is not', () => {
  const env = { NODE_ENV: 'staging', INTERNAL_SERVICE_SECRET: REAL };
  assert.equal(accepts(env, REAL), true);
  assert.equal(accepts(env, REAL.slice(0, -1)), false, 'one character short');
  assert.equal(accepts(env, REAL + 'x'), false, 'one character long');
  assert.equal(accepts(env, ''), false);
  assert.equal(accepts(env, undefined), false);
});

test('with a real secret configured, the public dev default is refused outside production too — unless explicitly allowed', () => {
  assert.equal(accepts({ NODE_ENV: 'staging', INTERNAL_SERVICE_SECRET: REAL }, devDefault()), false);
  assert.equal(accepts({ NODE_ENV: 'development', INTERNAL_SERVICE_SECRET: REAL }, devDefault()), false);
  assert.equal(accepts({ NODE_ENV: 'development', INTERNAL_SERVICE_SECRET: REAL, ALLOW_INSECURE_DEV_SECRETS: 'true' }, devDefault()), true);
});

test('plain local dev (only the compose defaults configured) keeps working', () => {
  assert.equal(accepts({ NODE_ENV: 'development', INTERNAL_SERVICE_SECRET: devDefault() }, devDefault()), true);
  assert.equal(accepts({ NODE_ENV: 'development' }, devDefault()), true, 'nothing configured at all: dev defaults');
});

test('production never accepts the dev default, even with ALLOW_INSECURE_DEV_SECRETS=true', () => {
  assert.equal(
    accepts({ NODE_ENV: 'production', INTERNAL_SERVICE_SECRET: REAL, ALLOW_INSECURE_DEV_SECRETS: 'true' }, devDefault()),
    false,
  );
  assert.equal(accepts({ NODE_ENV: 'production', INTERNAL_SERVICE_SECRET: REAL }, REAL), true);
});
