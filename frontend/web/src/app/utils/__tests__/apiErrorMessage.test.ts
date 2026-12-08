/** apiErrorMessage: không lộ mã lỗi thô. Evidence: TEST FIXTURE (pure function). */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { apiErrorMessage, SYNTHETIC_NOTICE } from "../apiErrorMessage";

const err = (data: unknown) => ({ response: { data } });

describe("apiErrorMessage", () => {
  it("maps the synthetic code, even when the server message is English/absent", () => {
    assert.equal(apiErrorMessage(err({ error: { code: "SYNTHETIC_RECORD_NOT_TRANSACTABLE" } }), "x"), SYNTHETIC_NOTICE);
    assert.equal(apiErrorMessage(err({ error: "SYNTHETIC_RECORD_NOT_TRANSACTABLE" }), "x"), SYNTHETIC_NOTICE);
  });
  it("uses the Vietnamese server message for unknown codes", () => {
    assert.equal(apiErrorMessage(err({ error: { code: "FOO", message: "Không được phép" } }), "x"), "Không được phép");
  });
  it("never returns a raw code", () => {
    assert.equal(apiErrorMessage(err({ error: { code: "SOME_CODE", message: "SOME_CODE" } }), "Dự phòng"), "Dự phòng");
    assert.equal(apiErrorMessage(null, "Dự phòng"), "Dự phòng");
  });
  it("honours caller-specific code messages first", () => {
    assert.equal(apiErrorMessage(err({ error: { code: "A" } }), "x", { A: "Thông báo A" }), "Thông báo A");
  });
});
