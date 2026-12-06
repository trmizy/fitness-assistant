/**
 * Partner report 2026-12-06/07 (fallback regex of the PT-search opening sentence): "thứ 2,4,6" gave only Monday and "ở Gò Vấp giúp mình nhé" gave
 * placeText "go vap giup minh". TEST FIXTURE: pure parser functions, hand-labelled expectations. Budget behaviour is asserted UNCHANGED.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { parseConstraintPhrase, parsePlacePhrase } from "../services/fitness-agent-intent";

const days = (text: string) => parseConstraintPhrase(text).days;

test("days: every way of writing a weekday list gives [1,3,5] (Mon/Wed/Fri)", () => {
  for (const t of ["thứ 2,4,6", "thứ 2, 4, 6", "Thứ 2, 4, 6.", "t2,4,6", "T2, T4, T6", "thứ 2/4/6", "thứ 2 4 6", "thứ hai, tư, sáu", "thứ 2 và 4 và 6", "thu2,4,6", "tập thứ 2, thứ 4, thứ 6"]) {
    assert.deepEqual(days(t), [1, 3, 5], t);
  }
});

test("days: single day and Sunday keep working", () => {
  assert.deepEqual(days("tập thứ 2"), [1]);
  assert.deepEqual(days("t7"), [6]);
  assert.deepEqual(days("thứ 7 và chủ nhật"), [6, 7]);
  assert.deepEqual(days("thứ 3, 5, cn"), [2, 4, 7]);
  assert.equal(days("tim PT giam mo"), undefined);
});

test("days: numbers in a duration / price / count are never read as days", () => {
  assert.deepEqual(days("thứ 2 90 phút"), [1]);
  assert.deepEqual(days("thứ 2 5 buổi mỗi tuần"), [1]);
  assert.deepEqual(days("thứ 2, 4,5 triệu"), [1], "4,5 trieu is a price");
  assert.equal(days("buổi tập 90 phút, giá 500k, 1tr, 3 buổi"), undefined);
  assert.equal(days("tập 60 phút giá 2 triệu"), undefined);
  assert.deepEqual(days("thứ 2 tư vấn giúp mình"), [1], "'tu van' (consulting) is not Wednesday");
  assert.equal(days("tìm PT ở Thủ Đức"), undefined, "'thu duc' is a place, not a weekday");
});

test("place: polite tails are cut, real names survive", () => {
  const cases: Array<[string, string | undefined]> = [
    ["ở Gò Vấp giúp mình nhé", "go vap"],
    ["gần Thủ Đức giúp mình", "thu duc"],
    ["ở quận 7 nhé", "quan 7"],
    ["ở Gò Vấp nha", "go vap"],
    ["ở Bình Thạnh giúp mình với", "binh thanh"],
    ["ở Gò Vấp giúp em nhé", "go vap"],
    ["ở Hồ Chí Minh giúp mình", "ho chi minh"],
    ["ở Củ Chi giúp mình", "cu chi"],
    ["ở Đông Anh giúp mình", "dong anh"],
    ["ở Dĩ An giúp mình", "di an"],
    ["ở Gò Vấp", "go vap"],
    ["tại phòng gym", undefined],
  ];
  for (const [text, expected] of cases) assert.equal(parsePlacePhrase(text), expected, text);
});

test("the partner's reference sentence: days [1,3,5], placeText 'go vap', 90 minutes, OFFLINE, goal, budget unchanged (500k)", () => {
  const text = "Tìm giúp mình PT giảm mỡ, một buổi tập tầm 90 phút và tập ngày thứ 2,4,6. Giá tầm 500k-1tr. Ưu tiên offline và ở Gò Vấp giúp mình nhé";
  const p = parseConstraintPhrase(text);
  assert.deepEqual(p.days, [1, 3, 5]);
  assert.equal(p.sessionMinutes, 90);
  assert.equal(p.goal, "WEIGHT_LOSS");
  assert.equal(p.mode, "OFFLINE");
  assert.equal(p.budgetVnd, 500_000, "budget behaviour is deliberately unchanged");
  assert.equal(parsePlacePhrase(text), "go vap");
});
