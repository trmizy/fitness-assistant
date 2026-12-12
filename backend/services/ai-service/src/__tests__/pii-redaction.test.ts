import test from "node:test";
import assert from "node:assert/strict";
import { PII_PLACEHOLDER, passesLuhn, piiRedactionEnabled, redactPii } from "../llm/pii-redaction";

const r = (s: string) => redactPii(s).text;

test("phone numbers in the common Vietnamese spellings are removed", () => {
  for (const phone of ["0912345678", "0912 345 678", "0912.345.678", "0912-345-678", "+84912345678", "+84 912 345 678", "84912345678", "0283 123 4567"]) {
    const out = r(`Gọi em số ${phone} nhé`);
    assert.equal(out, `Gọi em số ${PII_PLACEHOLDER.phone} nhé`, phone);
  }
});

test("the number right after a phone is kept (fixed digit count, nothing swallowed)", () => {
  assert.equal(r("sđt 0912345678 3 lần/tuần"), `sđt ${PII_PLACEHOLDER.phone} 3 lần/tuần`);
});

test("email, 12-digit CCCD and Luhn-valid bank cards are removed", () => {
  assert.equal(r("mail: lan.nguyen+gym@gmail.com."), `mail: ${PII_PLACEHOLDER.email}.`);
  assert.equal(r("CCCD 001099012345"), `CCCD ${PII_PLACEHOLDER.idCard}`);
  assert.equal(r("thẻ 4111 1111 1111 1111 hết hạn"), `thẻ ${PII_PLACEHOLDER.bankCard} hết hạn`);
  assert.equal(r("thẻ 4111111111111111"), `thẻ ${PII_PLACEHOLDER.bankCard}`);
});

test("fitness numbers, dates, money and ids are NOT touched", () => {
  const keep = [
    "Tôi nặng 70kg, cao 172cm, mỡ 18.5%, muốn giảm 5 kg trong 10 tuần",
    "Tập 3x12 với 60 kg, nghỉ 90 giây, 2.500 kcal/ngày, 150g protein",
    "Đo InBody ngày 2026-11-27 lúc 09:30, lần trước 27/10/2026",
    "Gói PT giá 1.500.000đ, tổng 12.000.000 VND",
    "plan id 3f2a9c1e-1234-4abc-9def-123456789012",
    "timestamp 1732680000000 trong log",
    "Bước chân hôm nay: 12000, tháng này 345000",
    "1234 5678 9012 3456 là số không qua Luhn",
  ];
  for (const s of keep) assert.equal(r(s), s, s);
});

test("counts are reported per kind and no value leaks into them", () => {
  const { counts } = redactPii("0912345678 và a@b.vn và 0987654321");
  assert.deepEqual(counts, { email: 1, phone: 2, idCard: 0, bankCard: 0 });
});

test("Luhn checksum", () => {
  assert.equal(passesLuhn("4111111111111111"), true);
  assert.equal(passesLuhn("1234567890123456"), false);
});

test("LLM_PII_REDACTION=off disables it; default is on", () => {
  assert.equal(piiRedactionEnabled({}), true);
  assert.equal(piiRedactionEnabled({ LLM_PII_REDACTION: "off" }), false);
  assert.equal(piiRedactionEnabled({ LLM_PII_REDACTION: "false" }), false);
});
