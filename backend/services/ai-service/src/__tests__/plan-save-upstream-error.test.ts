import test from "node:test";
import assert from "node:assert/strict";
import { AxiosError, AxiosHeaders } from "axios";
import { upstreamHttpError } from "../clients/upstream-http-error";
import { throwForLambdaHttpError } from "../clients/lambda-http.client";

// Regression for AWS DEV 2026-12-01: saving an AI plan returned 500 "An unexpected error occurred" because on AWS the
// fitness-service call goes through Lambda invoke, whose error is axios-SHAPED but not `instanceof AxiosError`.
// TEST FIXTURE (no network): the real thrower from lambda-http.client is used to build the AWS-side error.

const FITNESS_409 = { error: "Chu kỳ tập hiện tại chưa thuộc giai đoạn đang chạy của lộ trình nên chưa lưu được lịch tập." };

test("the Lambda-invoke error (AWS) keeps fitness-service's status and body", () => {
  let thrown: unknown;
  try {
    throwForLambdaHttpError({ statusCode: 409, body: FITNESS_409 });
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown && !(thrown instanceof AxiosError), "the AWS-side error is not an AxiosError");
  assert.deepEqual(upstreamHttpError(thrown), { status: 409, data: FITNESS_409 });
});

test("a real AxiosError (local HTTP) is read exactly as before", () => {
  const withResponse = new AxiosError("conflict", "ERR_BAD_REQUEST", undefined, undefined, {
    status: 409, statusText: "Conflict", data: FITNESS_409, headers: {}, config: { headers: new AxiosHeaders() },
  });
  assert.deepEqual(upstreamHttpError(withResponse), { status: 409, data: FITNESS_409 });
  // no response (timeout / network): still 500, as the old `err.response?.status || 500` did
  assert.deepEqual(upstreamHttpError(new AxiosError("timeout", "ECONNABORTED")), { status: 500, data: undefined });
});

test("anything else is not an upstream HTTP error (falls through to next(err))", () => {
  assert.equal(upstreamHttpError(new Error("boom")), null);
  assert.equal(upstreamHttpError(null), null);
  assert.equal(upstreamHttpError({ response: { status: "409" } }), null);
});
