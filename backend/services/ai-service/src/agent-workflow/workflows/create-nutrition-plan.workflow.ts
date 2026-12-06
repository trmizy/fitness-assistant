import type { SlotDefinition, WorkflowContext, WorkflowDefinition } from "../types";
import { parseMealsPerDay } from "../slot-values";
import { normalizeAgentText } from "../../services/fitness-agent-intent";
import {
  extractNutritionConstraints, constraintSetIsEmpty, type NutritionConstraintSet,
} from "../../services/nutrition-food-constraints";

/**
 * CREATE_NUTRITION_PLAN: workflow riêng "tạo kế hoạch dinh dưỡng cho tôi". Xem docs/standalone-nutrition-workflow-audit.md và docs/ai-coach-product-remediation-1.md để biết audit đầy đủ; tóm tắt: mục tiêu/chỉ số cơ thể/hoạt động/kinh nghiệm đến từ EnterpriseContext/profileExtractor, MỤC TIÊU calo/macro đến từ NutritionGoal có thẩm quyền / khuyến nghị xác định (fitness-service),
 * `durationWeeks` cứng bằng 1, và slot DUY NHẤT được hỏi thật là `mealsPerDay`.
 *
 * `nutritionConstraints` là slot thứ hai, KHÔNG bắt buộc, WORKFLOW_ONLY, tồn tại thuần để các ràng buộc ăn uống nêu trong tin nhắn KHỞI TẠO ("Tạo kế hoạch dinh dưỡng cho tôi. Tôi không ăn cá.") sống sót qua việc thu slot (khắc phục M1): orchestrator chỉ giữ các khoá đã trích khớp một slot đã khai báo, và câu trả lời cuối "4 bữa" tới ở một lượt sau.
 * Không bao giờ được hỏi, không bao giờ lưu vào UserProfile/UserMemory/NutritionGoal (không có chỗ schema có thẩm quyền: xem mục product-schema-gap của audit). Giới hạn đã biết: vì slot đã biết không bao giờ bị ghi đè khi thu thập, một ràng buộc THỨ HAI nêu ở lượt giữa được proposeNutritionPlan gộp về sau từ text của chính lượt cuối.
 */

const mealsPerDaySlot: SlotDefinition<number> = {
  key: "mealsPerDay", label: "số bữa mỗi ngày", source: "USER_PROFILE", persistence: "WORKFLOW_ONLY", required: true,
  readFromContext: () => undefined, // no EnterpriseContext equivalent exists — always a real ask unless extractFromMessage catches it
  parse: parseMealsPerDay,
  question: () => "Bạn muốn chia thành mấy bữa mỗi ngày (2-6, mặc định 3)?",
  format: (v) => `${v} bữa/ngày`,
};

const nutritionConstraintsSlot: SlotDefinition<NutritionConstraintSet> = {
  key: "nutritionConstraints", label: "ràng buộc thực đơn", source: "USER_PROFILE", persistence: "WORKFLOW_ONLY", required: false,
  readFromContext: () => undefined,
  parse: (raw) => {
    const set = extractNutritionConstraints(raw);
    return constraintSetIsEmpty(set) ? { ok: false, reason: "no_constraint", clarifyingQuestion: "Bạn muốn loại trừ thực phẩm nào?" } : { ok: true, value: set };
  },
  question: () => "Bạn có thực phẩm nào cần loại trừ không?",
  format: (v) => [...v.exclusions.map((e) => `không ${e.label}`), ...v.hints].join("; ") || "không có",
};

export const createNutritionPlanSlots: SlotDefinition<any>[] = [mealsPerDaySlot, nutritionConstraintsSlot];

export const createNutritionPlanWorkflow: WorkflowDefinition = {
  type: "CREATE_NUTRITION_PLAN",
  gatesIntentKind: "CREATE_NUTRITION_PLAN",
  slots: createNutritionPlanSlots,
  // "chia làm 4 bữa" nêu ngay từ đầu: resolve mealsPerDay từ tin nhắn kích hoạt để người dùng không bị hỏi cái vừa nói. Cố ý CHẶT hơn đường trả lời chữ số trần của chính parseMealsPerDay (vốn chỉ chạy với câu trả lời cho chính câu hỏi có đích, không bao giờ với văn bản tự do tuỳ ý): đòi chữ "bữa/meal" ngay cạnh chữ số,
  // nên một số không liên quan ở chỗ khác trong tin nhắn khởi tạo (tuổi, cân nặng) không bao giờ bị đọc nhầm là mealsPerDay.
  extractFromMessage: (message: string, _ctx: WorkflowContext) => {
    const out: Record<string, unknown> = {};
    const s = normalizeAgentText(message);
    const match = s.match(/(\d)\s*(?:bua|meals?)\b/);
    if (match) {
      const result = parseMealsPerDay(match[0]);
      if (result.ok) out.mealsPerDay = result.value;
    }
    const constraints = extractNutritionConstraints(message);
    if (!constraintSetIsEmpty(constraints)) out.nutritionConstraints = constraints;
    return out;
  },
};
