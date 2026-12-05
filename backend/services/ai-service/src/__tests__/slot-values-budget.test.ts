import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseBudgetVnd } from "../agent-workflow/slot-values";

/**
 * parseBudgetVnd used to take the FIRST number in the reply with an optional unit, and only checked `> 0`:
 * "Thứ 2, 4, 6, ngân sách 3 triệu" was read as 2 VND. The day numbers must never become the budget, and a bare number
 * only counts as money from 10,000 (same floor as fitness-agent-intent.ts).
 */
function value(raw: string): number | undefined {
  const r = parseBudgetVnd(raw);
  return r.ok ? r.value : undefined;
}

describe("parseBudgetVnd — number choice inside a longer reply", () => {
  it("reads the amount after 'ngân sách', not the day numbers (reported bug: 2 VND)", () => {
    assert.equal(value("Thứ 2, 4, 6, ngân sách 3 triệu"), 3_000_000);
    assert.equal(value("thứ 2 4 6 ngân sách 3tr"), 3_000_000);
    assert.equal(value("ngân sách 3tr, tập 3 buổi"), 3_000_000);
  });

  it("takes an amount that carries a money unit even without the word 'ngân sách'", () => {
    assert.equal(value("tập 4 buổi, 500k"), 500_000);
    assert.equal(value("3 buổi mỗi tuần khoảng 2 triệu"), 2_000_000);
    assert.equal(value("dưới 2 triệu"), 2_000_000);
    assert.equal(value("500 nghìn"), 500_000);
  });

  it("keeps the Vietnamese grouped / shorthand notations (and they win over day numbers)", () => {
    assert.equal(value("ngân sách 1.500.000, thứ 2 4 6"), 1_500_000);
    assert.equal(value("thứ 2, 4, 1tr5"), 1_500_000);
  });
});

describe("parseBudgetVnd — the existing matrix still means 1,500,000", () => {
  for (const input of ["1500000", "1.500.000", "1,500,000", "1.5 triệu", "1,5 triệu", "1tr5", "1tr500", "1 triệu 500"]) {
    it(`"${input}"`, () => assert.equal(value(input), 1_500_000));
  }
});

describe("parseBudgetVnd — numbers that cannot be money are rejected, not accepted", () => {
  it("a reply that only holds day numbers is not a budget", () => {
    for (const input of ["Thứ 2, 4, 6", "2", "60", "500", "9999"]) {
      const r = parseBudgetVnd(input);
      assert.equal(r.ok, false, `"${input}" must not become a budget`);
      if (!r.ok) assert.equal(r.reason, "out_of_range");
    }
  });

  it("10,000 is the floor and 100,000,000 the ceiling", () => {
    assert.equal(value("10000"), 10_000);
    assert.equal(value("100 triệu"), 100_000_000);
    const tooBig = parseBudgetVnd("200 triệu");
    assert.equal(tooBig.ok, false);
  });

  it("no number at all asks again", () => {
    const r = parseBudgetVnd("không giới hạn");
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.reason, "no_number_found");
  });
});
