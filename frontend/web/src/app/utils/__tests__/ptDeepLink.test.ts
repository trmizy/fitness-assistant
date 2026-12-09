import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readPtDeepLinkId, stripPtDeepLinkParams } from "../ptDeepLink";

describe("readPtDeepLinkId", () => {
  it("đọc ptId, bỏ qua giá trị rỗng/thiếu", () => {
    assert.equal(readPtDeepLinkId(new URLSearchParams("tab=coaches&ptId=abc")), "abc");
    assert.equal(readPtDeepLinkId(new URLSearchParams("tab=coaches&ptId=")), null);
    assert.equal(readPtDeepLinkId(new URLSearchParams("tab=coaches")), null);
  });
});

describe("stripPtDeepLinkParams", () => {
  it("xoá ptId và tham số resume, giữ tab", () => {
    const next = stripPtDeepLinkParams(new URLSearchParams("tab=coaches&ptId=a&resume=request&packageId=p&gymId=g"));
    assert.equal(next.toString(), "tab=coaches");
  });
  it("trả về chính đối tượng khi không có gì để xoá", () => {
    const p = new URLSearchParams("tab=coaches");
    assert.equal(stripPtDeepLinkParams(p), p);
  });
  it("không sửa đối tượng đầu vào", () => {
    const p = new URLSearchParams("ptId=a");
    stripPtDeepLinkParams(p);
    assert.equal(p.get("ptId"), "a");
  });
});
