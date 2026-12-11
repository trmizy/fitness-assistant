import { test } from "node:test";
import assert from "node:assert/strict";
import { adviseGoal, GOAL_ADVICE_UNAVAILABLE_VI, type BodyRecommendation, type GoalAdviceDeps } from "../services/goal-advice.service";
import { parseConstraintPhrase } from "../services/fitness-agent-intent";
import { parseGoal } from "../agent-workflow/slot-values";

const rec = (over: Partial<BodyRecommendation> = {}): BodyRecommendation => ({
  status: "RECOMMENDED", headline: "Gợi ý: Giảm mỡ", reasons: ["Tỷ lệ mỡ 23,8% cao hơn khoảng tham khảo."], caveats: [],
  evidence: [{ label: "Tỷ lệ mỡ cơ thể", value: "23,8%", kind: "MEASURED" }],
  allowedGoals: ["WEIGHT_LOSS", "RECOMPOSITION", "MAINTENANCE"], ...over,
});

function deps(recommendation: BodyRecommendation, answer: Awaited<ReturnType<GoalAdviceDeps["ask"]>>) {
  const calls: string[] = [];
  const d: GoalAdviceDeps = {
    fetchRecommendation: async () => recommendation,
    ask: async (_userId, _system, prompt) => { calls.push(prompt); return answer; },
  };
  return { d, calls };
}
const good = "Bạn muốn làm cả hai cùng lúc, và số đo hiện tại cho phép. RECOMPOSITION giúp bạn bớt mỡ mà vẫn thêm cơ nếu tập sức mạnh đều.";

test("trả mục tiêu AI chọn trong danh sách cho phép, không để mã enum lọt ra", async () => {
  const { d, calls } = deps(rec(), { goal: "RECOMPOSITION", explanation: good });
  const r = await adviseGoal("u1", "Bearer x", { wish: "vừa giảm cân vừa tăng cơ" }, d);
  assert.equal(r.goal, "RECOMPOSITION");
  assert.equal(r.source, "llm");
  assert.ok(r.explanation!.includes("Giảm mỡ + tăng cơ") && !r.explanation!.includes("RECOMPOSITION"));
  assert.ok(calls[0].includes("vừa giảm cân vừa tăng cơ"));
  assert.ok(!calls[0].includes("- MUSCLE_GAIN:"), "mục tiêu không được phép không được đưa cho model");
});

test("bỏ câu trả lời chọn mục tiêu ngoài danh sách an toàn", async () => {
  const { d } = deps(rec(), { goal: "MUSCLE_GAIN", explanation: good });
  const r = await adviseGoal("u1", undefined, {}, d);
  assert.equal(r.goal, null);
  assert.equal(r.message, GOAL_ADVICE_UNAVAILABLE_VI);
});

test("bỏ câu trả lời tự bịa số calo hay gram", async () => {
  for (const bad of ["Bạn nên ăn khoảng 1800 kcal mỗi ngày để vừa giảm mỡ vừa tăng cơ hiệu quả nhé.", "Bạn nên nạp 160 g đạm mỗi ngày để vừa giảm mỡ vừa tăng cơ hiệu quả nhé."]) {
    const { d } = deps(rec(), { goal: "RECOMPOSITION", explanation: bad });
    assert.equal((await adviseGoal("u1", undefined, {}, d)).goal, null);
  }
});

test("cần chuyên gia xem trước hoặc thiếu dữ liệu: không gọi model", async () => {
  for (const status of ["REVIEW_FIRST", "INSUFFICIENT_DATA"]) {
    const { d, calls } = deps(rec({ status, allowedGoals: status === "REVIEW_FIRST" ? ["MAINTENANCE"] : [] }), null);
    const r = await adviseGoal("u1", undefined, { wish: "giảm cân" }, d);
    assert.equal(r.goal, null);
    assert.ok(r.message);
    assert.equal(calls.length, 0);
  }
});

test("model lỗi: nói thật là chưa trả lời được", async () => {
  const { d } = deps(rec(), null);
  assert.equal((await adviseGoal("u1", undefined, {}, d)).message, GOAL_ADVICE_UNAVAILABLE_VI);
});

test("hiểu câu nói muốn cả hai; một hướng thì vẫn là một hướng", () => {
  for (const t of ["tôi muốn tăng cơ và giảm cân cùng lúc", "vừa giảm mỡ vừa tăng cơ", "Giảm mỡ + tăng cơ", "tìm PT recomp"]) {
    assert.equal(parseConstraintPhrase(t).goal, "RECOMPOSITION", t);
    assert.deepEqual(parseGoal(t), { ok: true, value: "RECOMPOSITION" }, t);
  }
  assert.equal(parseConstraintPhrase("giảm mỡ nhưng giữ cơ").goal, "WEIGHT_LOSS");
  assert.equal(parseConstraintPhrase("đổi từ tăng cơ sang giảm mỡ").goal, "WEIGHT_LOSS");
  assert.equal(parseConstraintPhrase("tăng cơ").goal, "MUSCLE_GAIN");
});
