/**
 * /translate không tồn tại trên AWS (API GW 404, không CORS): sau MỘT lần thất bại mobile ngừng gọi 5 phút (cùng bộ ngắt
 * với web), các request cùng chuỗi dùng chung một promise, và kết quả `fallback` không bao giờ được coi là bản dịch.
 */
import { resetTranslationBreaker, translationService, TRANSLATE_COOLDOWN_MS } from "../../api";
import { stubHttp, type HttpStub } from "./httpStub";

let http: HttpStub;

beforeEach(() => resetTranslationBreaker());
afterEach(() => http?.restore());

describe("translationService breaker", () => {
  it("một lần 404 thì các lời gọi sau không gửi request nào nữa", async () => {
    http = stubHttp(() => ({ status: 404 }));
    await expect(translationService.translate({ text: "hello", targetLang: "vi" })).rejects.toBeTruthy();
    await expect(translationService.translate({ text: "world", targetLang: "vi" })).rejects.toBeTruthy();
    expect(http.calls).toHaveLength(1);
    expect(http.calls[0].path).toBe("/api/translate");
    expect(TRANSLATE_COOLDOWN_MS).toBe(5 * 60 * 1000);
  });

  it("kết quả fallback không phải bản dịch: coi là lỗi và ngắt", async () => {
    http = stubHttp(() => ({ data: { translatedText: "hello", fallback: true } }));
    await expect(translationService.translate({ text: "hello", targetLang: "vi" })).rejects.toBeTruthy();
    await expect(translationService.translate({ text: "again", targetLang: "vi" })).rejects.toBeTruthy();
    expect(http.calls).toHaveLength(1);
  });

  it("cùng một chuỗi đang bay thì dùng chung một request", async () => {
    http = stubHttp(() => ({ data: { translatedText: "xin chào" } }));
    const [a, b] = await Promise.all([
      translationService.translate({ text: "hello", targetLang: "vi" }),
      translationService.translate({ text: "hello", targetLang: "vi" }),
    ]);
    expect([a, b]).toEqual(["xin chào", "xin chào"]);
    expect(http.calls).toHaveLength(1);
  });

  it("resetTranslationBreaker mở lại", async () => {
    http = stubHttp(() => ({ status: 500 }));
    await expect(translationService.translate({ text: "a", targetLang: "vi" })).rejects.toBeTruthy();
    http.restore();
    resetTranslationBreaker();
    http = stubHttp(() => ({ data: { translatedText: "ok" } }));
    await expect(translationService.translate({ text: "a", targetLang: "vi" })).resolves.toBe("ok");
  });
});
