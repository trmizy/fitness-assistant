// UNIT test of the pure merge/compare helpers of scripts/aws/dev-manual-config.mjs. No AWS call is made.
import test from "node:test";
import assert from "node:assert/strict";
import { ACCOUNT, DESIRED, mergeApiCors, mergeBucketCors, mergeEnv, policyDiffers, zalopayGuardProblem } from "../dev-manual-config.mjs";

const ORIGINS = ["https://gymini.vn", "https://www.gymini.vn"];

test("bucket CORS: adds the two origins, keeps every other rule field and origin, is idempotent", () => {
  const cur = {
    CORSRules: [
      { AllowedHeaders: ["content-type", "x-amz-*"], AllowedMethods: ["GET", "PUT", "POST", "HEAD"], AllowedOrigins: ["http://localhost:5173", "https://d1ub83a48p566t.cloudfront.net"], ExposeHeaders: ["ETag"], MaxAgeSeconds: 300 },
    ],
  };
  const { next, changed } = mergeBucketCors(cur, ORIGINS);
  assert.equal(changed, true);
  assert.deepEqual(next.CORSRules[0].AllowedOrigins, ["http://localhost:5173", "https://d1ub83a48p566t.cloudfront.net", ...ORIGINS]);
  assert.deepEqual(next.CORSRules[0].AllowedMethods, ["GET", "PUT", "POST", "HEAD"]);
  assert.equal(mergeBucketCors(next, ORIGINS).changed, false);
});

test("bucket CORS: no configuration yet -> a rule that allows presigned POST from the web origins", () => {
  const { next, changed } = mergeBucketCors(null, ORIGINS);
  assert.equal(changed, true);
  assert.ok(next.CORSRules[0].AllowedMethods.includes("POST"));
  assert.deepEqual(next.CORSRules[0].AllowedOrigins, ORIGINS);
});

test("api CORS: unions headers and origins, never drops an existing one, leaves methods and max-age alone", () => {
  const cur = { AllowOrigins: ["https://gymini.vn"], AllowHeaders: ["authorization", "content-type"], AllowMethods: ["GET", "*"], MaxAge: 300, AllowCredentials: false };
  const { next, changed } = mergeApiCors(cur, ORIGINS, DESIRED.api.allowHeaders, DESIRED.api.exposeHeaders);
  assert.equal(changed, true);
  assert.deepEqual(next.AllowOrigins, ORIGINS);
  assert.deepEqual(next.AllowHeaders, DESIRED.api.allowHeaders);
  assert.deepEqual(next.ExposeHeaders, DESIRED.api.exposeHeaders);
  assert.deepEqual(next.AllowMethods, ["GET", "*"]);
  assert.equal(next.MaxAge, 300);
  assert.equal(mergeApiCors(next, ORIGINS, DESIRED.api.allowHeaders, DESIRED.api.exposeHeaders).changed, false);
});

test("api CORS: Idempotency-Key (dispute-cases, complaint-cases, money-exceptions, plan-reviews, plans/adjust) is allowed, lowercase, and the read response headers are exposed", () => {
  assert.ok(DESIRED.api.allowHeaders.includes("idempotency-key"));
  for (const h of DESIRED.api.allowHeaders) assert.equal(h, h.toLowerCase(), h);
  for (const h of ["x-total-count", "idempotent-replay"]) assert.ok(DESIRED.api.exposeHeaders.includes(h), h);
  // a preflight asking for authorization,content-type,idempotency-key must be fully covered
  const want = "authorization,content-type,idempotency-key,x-gymini-client".split(",");
  const { next } = mergeApiCors({ AllowHeaders: ["authorization", "content-type"] }, ORIGINS, DESIRED.api.allowHeaders);
  for (const h of want) assert.ok(next.AllowHeaders.includes(h), h);
});

test("api CORS: the three x-gymini-* headers the web app sends are part of the desired state", () => {
  for (const h of ["x-gymini-client", "x-gymini-listing-flow", "x-gymini-venue-consent"]) assert.ok(DESIRED.api.allowHeaders.includes(h), h);
});

test("lambda env: sets wanted keys on top of the full current map and reports only what changed", () => {
  const cur = { DATABASE_SECRET_ID: "x", TZ: "UTC", KEEP: "1" };
  const { next, changedKeys } = mergeEnv(cur, { TZ: "Asia/Ho_Chi_Minh", REQUIRE_CONTRACT_ESIGN: "false" });
  assert.deepEqual(changedKeys, ["TZ", "REQUIRE_CONTRACT_ESIGN"]);
  assert.deepEqual(next, { DATABASE_SECRET_ID: "x", TZ: "Asia/Ho_Chi_Minh", KEEP: "1", REQUIRE_CONTRACT_ESIGN: "false" });
  assert.deepEqual(mergeEnv(next, { TZ: "Asia/Ho_Chi_Minh" }).changedKeys, []);
  assert.deepEqual(mergeEnv(undefined, { A: "1" }).next, { A: "1" });
});

test("policy compare: statement order does not matter, a missing policy or a different resource is drift", () => {
  const doc = DESIRED.iam[0].document;
  assert.equal(policyDiffers(doc, doc), false);
  assert.equal(policyDiffers({ ...doc, Statement: [...doc.Statement].reverse() }, doc), false);
  assert.equal(policyDiffers(null, doc), true);
  const widened = { ...doc, Statement: doc.Statement.map((s, i) => (i === 0 ? { ...s, Resource: "arn:aws:s3:::any/*" } : s)) };
  assert.equal(policyDiffers(widened, doc), true);
});

test("desired state stays least-privilege and covers every Lambda that must run on Vietnam time", () => {
  assert.equal(ACCOUNT, "191798898985");
  for (const p of DESIRED.iam) {
    for (const s of p.document.Statement) {
      const actions = [].concat(s.Action);
      assert.ok(!actions.some((a) => a === "*" || a === "s3:*" || a === "s3:ListBucket"), `${p.policy}: ${actions}`);
      for (const r of [].concat(s.Resource)) assert.ok(!r.endsWith(":*") && r !== "*" && !/uploads-dev-\d+$/.test(r), `${p.policy}: ${r}`);
    }
  }
  for (const name of ["user", "gym", "payment", "fitness", "auth", "user-jobs", "gym-jobs", "payment-jobs", "fitness-jobs"]) {
    assert.equal(DESIRED.lambdaEnv[name].TZ, "Asia/Ho_Chi_Minh", name);
  }
  assert.equal(DESIRED.lambdaEnv.user.REQUIRE_CONTRACT_ESIGN, "false");
});

test("ZaloPay guard: the production-verified flag is allowed only with the sandbox endpoint (explicit or the built-in default)", () => {
  assert.equal(zalopayGuardProblem({}), null);
  assert.equal(zalopayGuardProblem({ ZALOPAY_APP_ID: "1", ZALOPAY_KEY1: "k" }), null, "keys without the flag are fine");
  assert.equal(zalopayGuardProblem({ ZALOPAY_PRODUCTION_VERIFIED: "true" }), null, "no endpoint = built-in sandbox default");
  assert.equal(zalopayGuardProblem({ ZALOPAY_PRODUCTION_VERIFIED: "TRUE", ZALOPAY_ENDPOINT: "https://sb-openapi.zalopay.vn" }), null);
  assert.equal(zalopayGuardProblem({ ZALOPAY_PRODUCTION_VERIFIED: "true", ZALOPAY_ENDPOINT: "https://sb-openapi.zalopay.vn/v2/create" }), null);
  assert.match(zalopayGuardProblem({ ZALOPAY_PRODUCTION_VERIFIED: "true", ZALOPAY_ENDPOINT: "https://openapi.zalopay.vn" }), /SANDBOX/);
  assert.match(zalopayGuardProblem({ ZALOPAY_PRODUCTION_VERIFIED: "true", ZALOPAY_ENDPOINT: "https://sb-openapi.zalopay.vn.evil.example" }), /SANDBOX/);
  assert.match(zalopayGuardProblem({ ZALOPAY_PRODUCTION_VERIFIED: "true", ZALOPAY_ENDPOINT: "http://sb-openapi.zalopay.vn" }), /SANDBOX/);
  assert.equal(zalopayGuardProblem({ ZALOPAY_PRODUCTION_VERIFIED: "false", ZALOPAY_ENDPOINT: "https://openapi.zalopay.vn" }), null);
});
