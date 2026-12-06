import test from "node:test";
import assert from "node:assert/strict";
import { userFacingFailReason, withReason } from "../services/generation-fail-reason";

test("provider overload and timeouts become plain Vietnamese reasons", () => {
  assert.equal(userFacingFailReason("LLM call failed: ThrottlingException: Too many requests, please wait before trying again."), "hệ thống AI đang quá tải, bạn thử lại sau ít phút");
  assert.equal(userFacingFailReason("Request timed out after 60000ms"), "AI phản hồi quá lâu");
});

test("other technical text is dropped; a reason written for users is kept", () => {
  assert.equal(userFacingFailReason("TypeError: Cannot read properties of undefined (reading 'meals')"), null);
  assert.equal(userFacingFailReason("max attempts exhausted"), null);
  assert.equal(userFacingFailReason("Không đủ món phù hợp với các món bạn loại trừ"), "Không đủ món phù hợp với các món bạn loại trừ");
  assert.equal(userFacingFailReason(null), null);
  assert.equal(withReason("ValidationException: bad input"), "");
});
