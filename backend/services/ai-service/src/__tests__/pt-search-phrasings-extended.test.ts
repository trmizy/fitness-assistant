/**
 * Kiểm tính toàn vẹn của bộ câu mở rộng (TEST FIXTURE, không gọi LLM) và thống kê đường regex (chỉ để thông tin, không ép đúng).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PT_SEARCH_PHRASINGS } from "./fixtures/pt-search-phrasings";
import {
  PT_FIELDS,
  PT_SEARCH_PHRASINGS_EXTENDED,
  countByCategory,
  scorePhrasing,
  type PtField,
} from "./fixtures/pt-search-phrasings-extended";
import { extractPtSlotsByRegex } from "../services/pt-search-extract";

describe("bộ câu mở rộng tìm PT: toàn vẹn dữ liệu", () => {
  it("có ít nhất 150 case và id không trùng", () => {
    assert.ok(PT_SEARCH_PHRASINGS_EXTENDED.length >= 150, `chỉ có ${PT_SEARCH_PHRASINGS_EXTENDED.length}`);
    const ids = new Set(PT_SEARCH_PHRASINGS_EXTENDED.map((p) => p.id));
    assert.equal(ids.size, PT_SEARCH_PHRASINGS_EXTENDED.length);
  });

  it("id không đụng với bộ 30 câu lõi", () => {
    const core = new Set(PT_SEARCH_PHRASINGS.map((p) => p.id));
    for (const p of PT_SEARCH_PHRASINGS_EXTENDED) assert.ok(!core.has(p.id), p.id);
  });

  it("hình dạng hợp lệ: message không rỗng, ngày 1..7 tăng dần, phút 15..180, budget có đủ cặp", () => {
    for (const p of PT_SEARCH_PHRASINGS_EXTENDED) {
      assert.ok(p.message.trim().length > 0, p.id);
      const e = p.expected;
      if (e.days) {
        assert.ok(e.days.every((d, i) => d >= 1 && d <= 7 && (i === 0 || d > e.days![i - 1])), `${p.id} days`);
      }
      if (e.sessionMinutes !== undefined) assert.ok(e.sessionMinutes >= 15 && e.sessionMinutes <= 180, `${p.id} minutes`);
      assert.equal(e.budgetVnd === undefined, e.budgetUnit === undefined, `${p.id} budget/unit phải đi cặp`);
      if (e.placeText) assert.equal(e.placeText, e.placeText.toLowerCase(), `${p.id} place phải chữ thường`);
    }
  });

  it("trường ambiguous hợp lệ", () => {
    for (const p of PT_SEARCH_PHRASINGS_EXTENDED) for (const f of p.ambiguous ?? []) assert.ok((PT_FIELDS as readonly PtField[]).includes(f), `${p.id}: ${f}`);
  });

  it("phủ đủ các nhóm yêu cầu, mỗi nhóm >= 3 câu", () => {
    const counts = countByCategory();
    const required = ["accents-typos", "money-abbrev", "ranges-caps", "unit-wording", "days", "durations-times", "mode", "places", "rambling", "english-mixed", "negation-correction", "nothing-stated", "contradictions", "injection", "very-long", "goals"];
    for (const cat of required) assert.ok((counts[cat] ?? 0) >= 3, `${cat}: ${counts[cat] ?? 0}`);
  });

  it("câu rất dài thật sự vượt 800 ký tự", () => {
    for (const p of PT_SEARCH_PHRASINGS_EXTENDED.filter((x) => x.category === "very-long")) assert.ok(p.message.length > 800, p.id);
  });

  it("đường regex không ném lỗi trên toàn bộ bộ câu, và thống kê (thông tin)", () => {
    let correct = 0, missing = 0, wrong = 0, hallucinated = 0;
    const hallucinatedIds: string[] = [];
    for (const p of PT_SEARCH_PHRASINGS_EXTENDED) {
      const s = scorePhrasing(p, extractPtSlotsByRegex(p.message));
      correct += s.correct.length; missing += s.missing.length; wrong += s.wrong.length; hallucinated += s.hallucinated.length;
      if (s.hallucinated.length) hallucinatedIds.push(`${p.id}:${s.hallucinated.join("+")}`);
    }
    console.log(`[pt-extended regex] correct=${correct} missing=${missing} wrong=${wrong} hallucinated=${hallucinated}`);
    if (hallucinatedIds.length) console.log(`[pt-extended regex] ảo giác: ${hallucinatedIds.join(", ")}`);
    assert.ok(correct > 0);
  });

  it("scorePhrasing: ambiguous không tính điểm, trường thừa tính là ảo giác", () => {
    const p = PT_SEARCH_PHRASINGS_EXTENDED.find((x) => x.id === "mod-04")!;
    assert.deepEqual(scorePhrasing(p, {}).missing, []);
    const nothing = PT_SEARCH_PHRASINGS_EXTENDED.find((x) => x.id === "non-01")!;
    assert.deepEqual(scorePhrasing(nothing, { mode: "ONLINE" }).hallucinated, ["mode"]);
  });
});
