import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

/**
 * SECURITY HARDENING (D75 item 4) — was a `todo` demonstrating the weakness; fixed 2026-12-25, now a real test.
 *
 * serviceSecret.middleware.ts used to accept the well-known in-repo dev defaults for
 * `x-service-secret` whenever NODE_ENV !== "production" — even if the deployment HAD configured
 * a real INTERNAL_SERVICE_SECRET. These /internal/* routes move money (wallet credit/debit,
 * contract settlement), so a deployment run without NODE_ENV=production (plain `node`, dev
 * compose file on a public host, a typo) was open to anyone who had read the repo.
 *
 * Now: with a real secret configured, a default is rejected unless ALLOW_INSECURE_DEV_SECRETS=true
 * (the other cases are in service-secret-acceptance.test.ts).
 * No secret value is printed — defaults are read from source at run time and never logged.
 */
process.env.NODE_ENV = "staging";
// A properly configured, strong, non-default secret:
process.env.INTERNAL_SERVICE_SECRET = "x".repeat(8) + "-configured-strong-secret-for-test-only-0123456789";
delete process.env.INTERNAL_API_SECRET;
delete process.env.ALLOW_INSECURE_DEV_SECRETS;

function firstDevDefault(): string {
  const src = fs.readFileSync(path.join(__dirname, "../middleware/serviceSecret.middleware.ts"), "utf8");
  const block = src.match(/DEV_DEFAULTS\s*=\s*\[([\s\S]*?)\]/);
  assert.ok(block, "DEV_DEFAULTS block not found (code changed — update this test)");
  const lit = block![1].match(/'([^']+)'|"([^"]+)"/);
  assert.ok(lit, "no literal inside DEV_DEFAULTS");
  return (lit![1] ?? lit![2]) as string;
}

test(
  "payment-service /internal/* must reject the in-repo default x-service-secret even when NODE_ENV!=production and a real secret IS configured",
  async () => {
    const { serviceSecretMiddleware } = await import("../middleware/serviceSecret.middleware");

    let status = 200;
    let nextCalled = false;
    const res: any = {
      status(code: number) { status = code; return this; },
      json() { return this; },
    };
    const req: any = { headers: { "x-service-secret": firstDevDefault() } };
    serviceSecretMiddleware(req, res, () => { nextCalled = true; });

    assert.equal(
      nextCalled,
      false,
      "WEAKNESS CONFIRMED: payment-service /internal/* accepted the public dev-default service secret (NODE_ENV!=production)",
    );
    assert.equal(status, 401);
  },
);
