import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { aiCoachRouteKey } from "../aiCoachRoute";

describe("aiCoachRouteKey", () => {
  it("bỏ qua sessionId: mở/tạo cuộc trò chuyện không phải điều hướng", () => {
    assert.equal(aiCoachRouteKey("/client/services", "?sessionId=abc"), aiCoachRouteKey("/client/services", ""));
    assert.equal(aiCoachRouteKey("/client/services", "?tab=coaches&sessionId=abc"), aiCoachRouteKey("/client/services", "?tab=coaches"));
  });
  it("vẫn nhận ra điều hướng thật (đổi đường dẫn hoặc tham số khác)", () => {
    assert.notEqual(aiCoachRouteKey("/client/services", ""), aiCoachRouteKey("/client/dashboard", ""));
    assert.notEqual(
      aiCoachRouteKey("/client/services", "?tab=coaches&ptId=a"),
      aiCoachRouteKey("/client/services", "?tab=coaches&ptId=b"),
    );
  });
});
