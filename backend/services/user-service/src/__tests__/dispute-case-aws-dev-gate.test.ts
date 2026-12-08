/**
 * Dispute runtime gate, chế độ aws-dev (stack DEV trên AWS Lambda) - logic thuần, KHÔNG database, fail-closed với mọi cấu hình sai.
 * Evidence label: CODE-LEVEL UNIT TEST của runtime-gate.ts / flags.ts / payment-peer.ts / evidence-storage.ts.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { DISPUTE_CASE_FLAGS, DEV_SHARED_PERMITTED_FLAGS, flagVerdict, __resetFlagWarnings } from "../services/dispute-case/flags";
import {
  evaluateRuntimeGate,
  AWS_DEV_MARKER_VALUE,
  AWS_DEV_FUNCTION_DB,
  AWS_DEV_DB_ALLOWLIST,
  DEV_MARKER_VALUE,
  MARKER_VALUE,
} from "../services/dispute-case/runtime-gate";
import { ensurePeerVerdictFresh, peerState, __setPeerState, PEER_MAX_AGE_MS, PEER_REFRESH_MS } from "../services/dispute-case/payment-peer";
import { __setLambdaInvokeForTests } from "../clients/lambda-http.client";
import { __setEvidenceS3ForTests, readVerified, removeFile, sha256Buffer, storeFile, useS3Storage, S3_EVIDENCE_PREFIX, type EvidenceS3Port } from "../services/dispute-case/evidence-storage";

const awsEnv = (over: Record<string, string | undefined> = {}): NodeJS.ProcessEnv =>
  ({
    NODE_ENV: "production",
    DISPUTE_RUNTIME_MODE: "aws-dev",
    DISPUTE_AWS_DEV_MARKER: AWS_DEV_MARKER_VALUE,
    AWS_EXECUTION_ENV: "AWS_Lambda_nodejs22.x",
    AWS_LAMBDA_FUNCTION_NAME: "fitness-assistant-dev-user",
    DATABASE_URL: "postgresql://u:pw@aurora.example:5432/fitness_assistant_user",
    ...over,
  }) as NodeJS.ProcessEnv;

function quiet<T>(fn: () => T): T {
  const warn = console.warn;
  console.warn = () => undefined;
  try {
    return fn();
  } finally {
    console.warn = warn;
  }
}

test("aws-dev gate opens ONLY when mode + NODE_ENV=production + marker + real dev Lambda + that Lambda's own DB all hold", () => {
  const ok = evaluateRuntimeGate(awsEnv(), false);
  assert.equal(ok.mode, "aws-dev");
  assert.equal(ok.open, true);
  assert.equal(ok.refusedBecause, undefined);
  assert.notEqual(AWS_DEV_MARKER_VALUE, DEV_MARKER_VALUE);
  assert.notEqual(AWS_DEV_MARKER_VALUE, MARKER_VALUE);
  assert.deepEqual([...AWS_DEV_DB_ALLOWLIST], ["fitness_assistant_user", "fitness_assistant_payment", "fitness_assistant_gym"]);
  // every real dev function opens with ITS OWN db, and only that one
  for (const [fn, db] of Object.entries(AWS_DEV_FUNCTION_DB)) {
    assert.equal(evaluateRuntimeGate(awsEnv({ AWS_LAMBDA_FUNCTION_NAME: fn, DATABASE_URL: `postgresql://u:pw@h/${db}` }), false).open, true, fn);
    for (const other of AWS_DEV_DB_ALLOWLIST.filter((d) => d !== db)) {
      const v = evaluateRuntimeGate(awsEnv({ AWS_LAMBDA_FUNCTION_NAME: fn, DATABASE_URL: `postgresql://u:pw@h/${other}` }), false);
      assert.equal(v.open, false, `${fn} with ${other}`);
      assert.equal(v.refusedBecause, "AWS_DEV_DB_NOT_ALLOWLISTED");
    }
  }
  const closed: Array<[string, NodeJS.ProcessEnv, string]> = [
    ["mode missing (production alone is closed)", awsEnv({ DISPUTE_RUNTIME_MODE: undefined }), "NOT_TEST_ENV"],
    ["mode typo", awsEnv({ DISPUTE_RUNTIME_MODE: "AWS-DEV" }), "NOT_TEST_ENV"],
    ["NODE_ENV unset", awsEnv({ NODE_ENV: undefined }), "AWS_DEV_NODE_ENV_NOT_ALLOWED"],
    ["NODE_ENV development", awsEnv({ NODE_ENV: "development" }), "AWS_DEV_NODE_ENV_NOT_ALLOWED"],
    ["marker missing", awsEnv({ DISPUTE_AWS_DEV_MARKER: undefined }), "AWS_DEV_MARKER_MISSING"],
    ["marker wrong", awsEnv({ DISPUTE_AWS_DEV_MARKER: "gymini-aws-dev-dispute-v2" }), "AWS_DEV_MARKER_MISSING"],
    ["dev-shared marker is not the aws marker", awsEnv({ DISPUTE_AWS_DEV_MARKER: DEV_MARKER_VALUE }), "AWS_DEV_MARKER_MISSING"],
    ["not a Lambda (no AWS_EXECUTION_ENV)", awsEnv({ AWS_EXECUTION_ENV: undefined }), "AWS_DEV_NOT_DEV_LAMBDA"],
    ["AWS_EXECUTION_ENV not Lambda", awsEnv({ AWS_EXECUTION_ENV: "AWS_ECS_FARGATE" }), "AWS_DEV_NOT_DEV_LAMBDA"],
    ["no function name", awsEnv({ AWS_LAMBDA_FUNCTION_NAME: undefined }), "AWS_DEV_NOT_DEV_LAMBDA"],
    ["function of another stage", awsEnv({ AWS_LAMBDA_FUNCTION_NAME: "fitness-assistant-prod-user" }), "AWS_DEV_NOT_DEV_LAMBDA"],
    ["dev prefix but not a listed function", awsEnv({ AWS_LAMBDA_FUNCTION_NAME: "fitness-assistant-dev-user-restore" }), "AWS_DEV_NOT_DEV_LAMBDA"],
    ["prototype key as function name", awsEnv({ AWS_LAMBDA_FUNCTION_NAME: "constructor" }), "AWS_DEV_NOT_DEV_LAMBDA"],
    ["db missing", awsEnv({ DATABASE_URL: undefined }), "AWS_DEV_DB_NOT_ALLOWLISTED"],
    ["db is a local dev db", awsEnv({ DATABASE_URL: "postgresql://u:pw@h/gymcoach_user" }), "AWS_DEV_DB_NOT_ALLOWLISTED"],
    ["db look-alike (suffix)", awsEnv({ DATABASE_URL: "postgresql://u:pw@h/fitness_assistant_user_prod" }), "AWS_DEV_DB_NOT_ALLOWLISTED"],
    ["db is the legacy shared db", awsEnv({ DATABASE_URL: "postgresql://u:pw@h/fitness_assistant" }), "AWS_DEV_DB_NOT_ALLOWLISTED"],
  ];
  for (const [label, env, why] of closed) {
    const v = evaluateRuntimeGate(env, false);
    assert.equal(v.open, false, label);
    assert.equal(v.mode, "locked", label);
    assert.equal(v.refusedBecause, why, label);
  }
  // an allowlist the environment tries to extend is ignored (hard-coded)
  assert.equal(evaluateRuntimeGate(awsEnv({ DISPUTE_E2E_DB_ALLOWLIST: "fitness_assistant_user_x", DATABASE_URL: "postgresql://u:pw@h/fitness_assistant_user_x" }), false).open, false);
});

test("production WITHOUT the aws-dev mode stays closed; NODE_ENV=test is the test mode only; the other modes do not open on Lambda", () => {
  assert.equal(evaluateRuntimeGate(awsEnv({ DISPUTE_RUNTIME_MODE: undefined, DISPUTE_AWS_DEV_MARKER: undefined }), false).refusedBecause, "NOT_TEST_ENV");
  assert.equal(evaluateRuntimeGate(awsEnv({ DISPUTE_RUNTIME_MODE: "dev-shared", DISPUTE_DEV_COMPOSE_MARKER: DEV_MARKER_VALUE }), false).open, false, "dev-shared refuses production");
  assert.equal(evaluateRuntimeGate(awsEnv({ DISPUTE_RUNTIME_MODE: "e2e-isolated", DISPUTE_E2E_COMPOSE_MARKER: MARKER_VALUE }), false).open, false, "e2e refuses production");
  // NODE_ENV=test: the aws-dev variables do not turn it into aws-dev
  const t = evaluateRuntimeGate(awsEnv({ NODE_ENV: "test" }), false);
  assert.equal(t.mode, "test");
  assert.equal(t.open, false);
  assert.equal(evaluateRuntimeGate(awsEnv({ NODE_ENV: "test" }), true).mode, "test");
});

test("flags in aws-dev: the dev-shared permitted list only; test-only flags (T0, late-open) stay OFF even when set; money flags need a fresh agreeing payment verdict", () => {
  quiet(() => {
    __resetFlagWarnings();
    const F = DISPUTE_CASE_FLAGS;
    const now = Date.now();
    __setPeerState({ status: "checked", checkedAt: now, payment: { mode: "aws-dev", open: true } });
    try {
      for (const name of DEV_SHARED_PERMITTED_FLAGS) {
        assert.equal(flagVerdict(name, awsEnv({ [name]: "true" }), now).effective, true, `${name} in aws-dev`);
        assert.equal(flagVerdict(name, awsEnv({ [name]: "TRUE" }), now).effective, false, `${name} value TRUE`);
        assert.equal(flagVerdict(name, awsEnv({ [name]: "true", DISPUTE_AWS_DEV_MARKER: undefined }), now).effective, false, `${name} without marker`);
        assert.equal(flagVerdict(name, awsEnv({ [name]: "true", DISPUTE_RUNTIME_MODE: undefined }), now).effective, false, `${name} production without mode`);
        assert.equal(flagVerdict(name, awsEnv({ [name]: "true", DATABASE_URL: "postgresql://u:pw@h/fitness_assistant_payment" }), now).effective, false, `${name} wrong db for the function`);
      }
      for (const name of [F.T0, F.LATE_OPEN_RECONCILIATION]) {
        const v = flagVerdict(name, awsEnv({ [name]: "true" }), now);
        assert.equal(v.effective, false, name);
        assert.equal(v.refusedBecause, "DEV_FLAG_NOT_PERMITTED", name);
      }
      // money flags: payment must report the SAME verdict (aws-dev:open)
      for (const payment of [{ mode: "locked", open: false }, { mode: "dev-shared", open: true }, { mode: "e2e-isolated", open: true }, { mode: "test", open: true }]) {
        __setPeerState({ status: "checked", checkedAt: now, payment });
        for (const name of [F.EXECUTION, F.D65B_RESOLUTION]) assert.equal(flagVerdict(name, awsEnv({ [name]: "true" }), now).refusedBecause, "PEER_MISMATCH", `${name} vs ${payment.mode}`);
        assert.equal(flagVerdict(F.TIMERS, awsEnv({ [F.TIMERS]: "true" }), now).effective, true, "timers are not peer-gated");
        assert.equal(flagVerdict(F.EVIDENCE_STORAGE, awsEnv({ [F.EVIDENCE_STORAGE]: "true" }), now).effective, true, "evidence storage is not peer-gated");
      }
      __setPeerState({ status: "unknown" });
      assert.equal(flagVerdict(F.EXECUTION, awsEnv({ [F.EXECUTION]: "true" }), now).refusedBecause, "PEER_UNCONFIRMED");
      __setPeerState({ status: "checked", checkedAt: now - PEER_MAX_AGE_MS - 1, payment: { mode: "aws-dev", open: true } });
      assert.equal(flagVerdict(F.EXECUTION, awsEnv({ [F.EXECUTION]: "true" }), now).refusedBecause, "PEER_STALE");
    } finally {
      __setPeerState({ status: "unknown" });
    }
  });
});

test("ensurePeerVerdictFresh (Lambda has no setInterval): asks payment only in an open aws-dev gate, only when the answer is missing / older than PEER_REFRESH_MS, one call for concurrent requests", async () => {
  const calls: Array<{ functionName: string; path: string }> = [];
  __setLambdaInvokeForTests(async ({ functionName, path }) => {
    calls.push({ functionName, path });
    await new Promise((r) => setTimeout(r, 10));
    return { statusCode: 200, body: { success: true, data: { service: "payment-service", mode: "aws-dev", open: true } } };
  });
  const env = awsEnv({ PAYMENT_LAMBDA_NAME: "fitness-assistant-dev-payment", INTERNAL_SERVICE_SECRET: "test-secret" });
  const log = console.log;
  console.log = () => undefined;
  try {
    __setPeerState({ status: "unknown" });
    // not aws-dev -> no call
    await ensurePeerVerdictFresh(awsEnv({ DISPUTE_RUNTIME_MODE: undefined }));
    await ensurePeerVerdictFresh(awsEnv({ DISPUTE_AWS_DEV_MARKER: undefined }));
    assert.equal(calls.length, 0);
    assert.equal(peerState().status, "unknown");
    // open aws-dev, concurrent requests -> exactly one payment call
    await Promise.all([ensurePeerVerdictFresh(env), ensurePeerVerdictFresh(env), ensurePeerVerdictFresh(env)]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].functionName, "fitness-assistant-dev-payment");
    assert.equal(calls[0].path, "/internal/dispute-runtime-verdict");
    const s = peerState();
    assert.equal(s.status, "checked");
    if (s.status === "checked") assert.deepEqual({ mode: s.payment.mode, open: s.payment.open }, { mode: "aws-dev", open: true });
    // fresh -> no new call
    await ensurePeerVerdictFresh(env);
    assert.equal(calls.length, 1);
    // older than the refresh window -> asks again
    await ensurePeerVerdictFresh(env, Date.now() + PEER_REFRESH_MS + 1);
    assert.equal(calls.length, 2);
    // payment unreachable -> never throws, state is unreachable (money flags stay off)
    __setPeerState({ status: "unknown" });
    __setLambdaInvokeForTests(async () => {
      throw new Error("boom");
    });
    await ensurePeerVerdictFresh(env);
    assert.equal(peerState().status, "unreachable");
  } finally {
    console.log = log;
    __setLambdaInvokeForTests(null);
    __setPeerState({ status: "unknown" });
  }
});

test("evidence storage: S3 only inside a real Lambda with the upload bucket configured; the DB key stays opaque, sha256 re-checked on read", async () => {
  const saved = { fn: process.env.AWS_LAMBDA_FUNCTION_NAME, bucket: process.env.USER_UPLOAD_BUCKET };
  const store = new Map<string, Buffer>();
  const seen: string[] = [];
  const port: EvidenceS3Port = {
    async put(bucket, key, body) {
      seen.push(`put ${bucket} ${key}`);
      store.set(`${bucket}/${key}`, Buffer.from(body));
    },
    async get(bucket, key) {
      return store.get(`${bucket}/${key}`) ?? null;
    },
    async del(bucket, key) {
      store.delete(`${bucket}/${key}`);
    },
  };
  try {
    delete process.env.AWS_LAMBDA_FUNCTION_NAME;
    process.env.USER_UPLOAD_BUCKET = "bucket-x";
    assert.equal(useS3Storage(), false, "bucket alone is not enough (not a Lambda)");
    process.env.AWS_LAMBDA_FUNCTION_NAME = "fitness-assistant-dev-user";
    delete process.env.USER_UPLOAD_BUCKET;
    assert.equal(useS3Storage(), false, "Lambda without bucket falls back to disk, never silently to S3");
    process.env.USER_UPLOAD_BUCKET = "bucket-x";
    assert.equal(useS3Storage(), true);
    __setEvidenceS3ForTests(port);
    const caseId = "11111111-1111-4111-8111-111111111111";
    const bytes = Buffer.concat([Buffer.from("%PDF-"), Buffer.from("synthetic evidence")]);
    const stored = await storeFile(caseId, bytes, "application/pdf");
    assert.match(stored.key, /^[0-9a-f-]{36}\/[0-9a-f-]{36}\.pdf$/, "the DB key is the same opaque key as on disk");
    assert.equal(stored.sha256, sha256Buffer(bytes));
    assert.equal(seen.length, 1);
    assert.ok(seen[0].startsWith(`put bucket-x ${S3_EVIDENCE_PREFIX}/${caseId}/`), seen[0]);
    assert.ok(S3_EVIDENCE_PREFIX.startsWith("contracts/"), "stays inside the IAM prefix the user Lambda already has");
    assert.deepEqual(await readVerified(stored.key, stored.sha256), bytes);
    await assert.rejects(() => readVerified(stored.key, "0".repeat(64)), (e: any) => e.code === "EVIDENCE_FILE_INTEGRITY");
    await assert.rejects(() => readVerified("not-a-key", stored.sha256), (e: any) => e.code === "EVIDENCE_FILE_MISSING");
    await removeFile(stored.key);
    await assert.rejects(() => readVerified(stored.key, stored.sha256), (e: any) => e.code === "EVIDENCE_FILE_MISSING");
  } finally {
    __setEvidenceS3ForTests(null);
    if (saved.fn === undefined) delete process.env.AWS_LAMBDA_FUNCTION_NAME;
    else process.env.AWS_LAMBDA_FUNCTION_NAME = saved.fn;
    if (saved.bucket === undefined) delete process.env.USER_UPLOAD_BUCKET;
    else process.env.USER_UPLOAD_BUCKET = saved.bucket;
  }
});
