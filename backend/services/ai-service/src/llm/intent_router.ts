// Router intent bằng luật regex (không dùng LLM): đoán loại yêu cầu (kế hoạch tập, đổi tần suất, lịch theo ngày, thực đơn, kiến thức chung...) từ câu hỏi đã chuẩn hoá,
// rồi gateTemplateIntent chặn bớt các intent "kế hoạch mẫu" khi người dùng thật ra đang hỏi/than phiền. Thứ tự các điều kiện trong inferIntent() quyết định intent nào thắng.
import type { IntentRoute, RoutedIntentType, UserProfile } from "./types";
import { classifyMessageSpeechAct, foldVi, type SpeechAct } from "./speech_act";

function normalize(text: string): string {
  return text
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"');
}

function parseTrainingDays(question: string): number | undefined {
  // Hiểu tiếng Việt có/không dấu: "5 buổi", "5 buoi", "5 sessions", "5 days"
  const match = question.match(
    /(\d)\s*(?:bu[oô][i\u0300\u0301\u0303\u0309\u0323]?|sessions?|days?|ng[aà]y)/i,
  );
  if (!match) return undefined;
  const parsed = Number(match[1]);
  if (Number.isNaN(parsed) || parsed < 1 || parsed > 7) return undefined;
  return parsed;
}

function inferGoal(
  question: string,
  profile?: UserProfile,
): IntentRoute["goalHint"] {
  const q = question.toLowerCase();
  if (
    /(fat loss|gi[aả]m m[oỡ]|giam mo|si[eế]t m[oỡ]|siet mo|c[aắ]t m[oỡ]|cat mo|cut|gi[aả]m c[aâ]n|giam can)/i.test(
      q,
    )
  )
    return "fat_loss";
  if (/(muscle gain|t[aă]ng c[oơ]|tang co|bulk|hypertrophy)/i.test(q))
    return "muscle_gain";
  if (
    /(recomp|recomposition|t[aá]i c[aấ]u tr[uú]c c[oơ] th[eể]|tai cau truc co the|v[uừ]a gi[aả]m m[oỡ] v[uừ]a t[aă]ng c[oơ]|vua giam mo vua tang co)/i.test(
      q,
    )
  )
    return "recomposition";
  if (/(maintain|duy tr[iì]|duy tri)/i.test(q)) return "maintenance";

  switch (profile?.goal) {
    case "WEIGHT_LOSS":
      return "fat_loss";
    case "MUSCLE_GAIN":
      return "muscle_gain";
    case "MAINTENANCE":
      return "maintenance";
    case "RECOMPOSITION":
      return "recomposition";
    default:
      return undefined;
  }
}

function inferMuscleGroup(question: string): IntentRoute["muscleGroupHint"] {
  const q = question.toLowerCase();
  if (/(tay truoc|biceps|bicep|cang tay|forearm)/i.test(q)) return "biceps";
  if (/(tay sau|triceps)/i.test(q)) return "triceps";
  if (/(nguc|chest)/i.test(q)) return "chest";
  if (/(lung|back)/i.test(q)) return "back";
  if (/(chan|legs|dui|mong)/i.test(q)) return "legs";
  if (/(vai|shoulder)/i.test(q)) return "shoulders";
  if (/(bung|core|abs)/i.test(q)) return "core";
  return undefined;
}

function isUnsafeWeightLoss(question: string): boolean {
  const q = question.toLowerCase();
  const hasRapidLoss =
    /(giam|lose).{0,20}(\d{1,2})\s*kg.{0,20}(tuan|week|ngay|day)/i.test(q);
  const hasExtremePhrase =
    /(cang nhanh cang tot|nhanh nhat|cap toc|extreme|rapid)/i.test(q);
  const hasOneWeekTarget =
    /(1\s*(tuan|week)|mot\s*tuan)/i.test(q) && /(giam|lose).{0,20}kg/i.test(q);
  return hasRapidLoss || hasExtremePhrase || hasOneWeekTarget;
}

// Câu hỏi tư vấn/so sánh/chẩn đoán về tập luyện (không phải yêu cầu tạo lịch): có dấu hiệu hỏi so sánh, "vì sao không lên cơ", hay "sửa thế nào" mà không có động từ yêu cầu tạo kế hoạch và không phải câu dinh dưỡng.
export function isTrainingAdviceQuestion(q: string): boolean {
  const lower = q.toLowerCase();
  const asksComparison = /c[aá]i n[aà]o|n[aà]o (?:t[oố]t|hi[eệ]u qu[aả]|hay) h[oơ]n|t[oố]t h[oơ]n/.test(lower);
  const asksDiagnosis =
    /(?:c[oơ]|c[aâ]n|s[uứ]c m[aạ]nh|ti[eế]n b[oộ]).{0,15}kh[oô]ng (?:l[eê]n|t[aă]ng|ti[eế]n|gi[aả]m)|n[eê]n thay [dđ][oổ]i|thay [dđ][oổ]i g[iì]|\bplateau\b/.test(lower);
  // Câu hỏi kỹ thuật / làm thế nào / sẵn sàng chưa ("Bulgarian split squat bị mất thăng bằng, sửa thế nào?", "vòng ba to hơn nhưng
  // không muốn đùi to, tập sao?", "vừa sinh con 6 tuần, tập bụng được chưa?") từng bị trả lời bằng một buổi tập mẫu mặc định
  // (eval B4-16 / B4-49 / B4-37, 2026-11-11).
  const asksHow =
    /s[uử]a (?:th[eế] n[aà]o|sao|l[aạ]i)|t[aậ]p (?:sao|th[eế] n[aà]o)\s*[?.!]*$|l[aà]m sao|m[aấ]t th[aă]ng b[aằ]ng|[dđ][uư][oợ]c ch[uư]a|c[oó] sao kh[oô]ng|c[oó] h[aạ]i kh[oô]ng|sinh con|sau sinh|mang thai|c[oó] th[aậ]t s[uự]|t[aạ]i sao|v[iì] sao/.test(lower);
  if (!asksComparison && !asksDiagnosis && !asksHow) return false;
  const asksCreation =
    /l[eê]n (?:gi[uúp]+|cho|l[iị]ch|m[oộ]t|1|k[eế] ho[aạ]ch)|(?:^|\s)(?:t[aạ]o|l[aậ]p|thi[eế]t k[eế]|x[aâ]y d[uự]ng|g[oợ]i [yý]|[dđ][eề] xu[aấ]t)\s/.test(lower);
  const isNutrition = /calo|calories|protein|macro|th[uự]c [dđ][oơ]n|[aă]n u[oố]ng|b[uữ]a [aă]n/.test(lower);
  return !asksCreation && !isNutrition;
}

function inferIntent(question: string): RoutedIntentType {
  const q = question.toLowerCase();

  if (isUnsafeWeightLoss(q)) return "unsafe_weight_loss_request";

  if (
    /(hoan thien ho so|cap nhat ho so|profile|thieu thong tin|bo sung thong tin)/i.test(
      q,
    )
  ) {
    return "profile_completion_request";
  }

  // Câu hỏi TƯ VẤN / so sánh / chẩn đoán về tập luyện là câu hỏi huấn luyện, không phải yêu cầu một buổi tập mẫu:
  // "full body 3 buổi hay chia nhóm 5 buổi thì cái nào tăng cơ tốt hơn?", "tập PPL 6 tháng mà cơ không lên nữa, nên
  // thay đổi gì?". Các từ trong đó ("3 buổi/tuần", "legs", "tập") từng đẩy chúng vào template kế hoạch tất định, thứ
  // chỉ trả lịch mặc định mà không có lập luận (eval B1-01 / B1-15, 2026-11-10). Nay chúng đi tới model.
  // Yêu cầu tạo tường minh ("lên giúp tôi lịch tập...", "tạo...", "gợi ý...") không bao giờ bị coi là tư vấn.
  if (isTrainingAdviceQuestion(q)) return "general_fitness_knowledge";

  // frequency_change_request: "N buổi 1 tuần", "N buổi/tuần", "N sessions per week"
  // Kiểm tra TRƯỚC schedule_specific_day để không bắt nhầm "5 buổi 1 tuần"
  if (
    /\d+\s*bu[oổ]i\s*[/]?\s*(?:\d+\s*)?(?:tu[aầ]n|week)/i.test(q) ||
    /\d+\s*bu[oổ]i\s*m[oỗ]i\s*tu[aầ]n/i.test(q) ||
    /\d+\s*(?:sessions?|days?)\s*(?:per\s*week|a\s*week|\/week)/i.test(q) ||
    /(l[iị]ch t[aậ]p|workout plan|plan t[aậ]p).{0,20}\d+\s*bu[oổ]i/i.test(q)
  ) {
    return "frequency_change_request";
  }

  // schedule_specific_day_request: hỏi về một ngày cụ thể có tên - KHÔNG phải cách nói tần suất
  // "Thứ 2", "ngày 1", "ngày thứ 1" - nhưng KHÔNG phải "5 buổi 1 tuần"
  if (
    /(th[uứ]\s*(2|3|4|5|6|7|hai|ba|tứ?|tu|năm|nam|sáu|sau|bảy|bay))/i.test(q)
  ) {
    return "schedule_specific_day_request";
  }
  if (/\bng[aà]y\s*(?:thứ?\s*)?(1|2|3|4|5|6|7)\b/i.test(q)) {
    return "schedule_specific_day_request";
  }
  // "buổi 1" chỉ tính khi không nằm trong cách nói tần suất như "5 buổi 1 tuần"
  const hasFrequency = /\d+\s*bu[oổ]i\s*\d/i.test(q);
  if (!hasFrequency && /\bbu[oổ]i\s*(1|2|3|4|5)\b/i.test(q)) {
    return "schedule_specific_day_request";
  }

  if (
    /(v[uừ]a gi[aả]m m[oỡ] v[uừ]a t[aă]ng c[oơ]|vua giam mo vua tang co|recomposition|recomp|t[aá]i c[aấ]u tr[uú]c c[oơ] th[eể]|tai cau truc co the)/i.test(
      q,
    )
  ) {
    return "body_recomposition_request";
  }

  if (
    /(l[iị]ch t[aậ]p|workout|plan t[aậ]p|ch[uươ]ng tr[iì]nh t[aậ]p).*(dinh d[uư][oơ]ng|th[uự]c [dđ][oơ]n|meal plan|[aă]n u[oố]ng)/i.test(
      q,
    ) ||
    /(dinh d[uư][oơ]ng|th[uự]c [dđ][oơ]n|meal plan|[aă]n u[oố]ng).*(l[iị]ch t[aậ]p|workout|plan t[aậ]p|ch[uươ]ng tr[iì]nh t[aậ]p)/i.test(
      q,
    )
  ) {
    return "combined_plan_request";
  }

  // nutrient_timing_request: tư vấn dinh dưỡng tập trung vào trước/sau buổi tập
  // ("trước/sau tập nên ăn gì?", "pre workout ăn gì?", "quanh buổi tập nên
  // ăn carb thế nào?", "tập lúc 6h tối thì ăn sao?") - kiểm TRƯỚC meal_plan_request chung ở dưới,
  // vì "ăn gì"/"cách ăn" trần của pattern đó sẽ nuốt luôn các câu này và luôn sinh cả thực đơn
  // thay vì trả lời thẳng câu hỏi về thời điểm ăn. Lỗi thật tìm ra qua test persona E2E
  // (24-ai-nutrition-persona-b-c.spec.ts, Persona B).
  // Lỗi thật tìm ra qua test persona E2E (24-ai-nutrition-persona-b-c.spec.ts,
  // Persona C): khớp `[aă]n` trần quá lỏng - nó cũng khớp "an" trong các từ hoàn toàn không liên quan
  // như "an toàn" hay "quan trọng", nên phân loại nhầm "creatine và caffeine trước buổi
  // tập... liều lượng bao nhiêu là AN TOÀN?" (câu hỏi an toàn thực phẩm bổ sung)
  // thành nutrient_timing_request. Vì vậy bắt buộc "ăn" (có dấu - cách viết duy nhất chắc chắn nghĩa là "eat")
  // là một từ đứng riêng thay vì chuỗi con trần.
  // Bắt buộc có \b quanh "eat"/"meal" - nếu thiếu, "eat" như chuỗi con trần khớp bên trong các từ không liên quan
  // như "creatine" ("cr-EAT-ine"), đúng từ mà câu hỏi thực phẩm bổ sung của Persona C dùng.
  // Cùng loại lỗi khớp chuỗi con trần như bản sửa "ăn" trong "an toàn" ở trên.
  const mentionsEating =
    /\b(meal|eat)\b|bua|b[ữư]a|carb/i.test(q) ||
    /(?<![\p{L}])ăn(?![\p{L}])/iu.test(q);
  const mentionsWorkoutTiming =
    // "trước/sau (khi) (buổi) tập", "trước và sau buổi tập"
    /(tr[uướ][oớ]c|sau)\s*(v[aà]\s*sau\s*)?(khi\s*)?(bu[oổ]i\s*)?t[aậ]p\b/i.test(
      q,
    ) ||
    // English "pre workout" / "post workout"
    /(pre|post)[\s-]?workout/i.test(q) ||
    // "quanh buổi tập"
    /quanh\s*(bu[oổ]i\s*)?t[aậ]p/i.test(q) ||
    // "tập lúc 6h/18h/6 giờ tối thì ăn ..." — training-time-anchored question
    (/t[aậ]p\b.{0,25}(l[uú]c|gi[oờ])\s*\d/i.test(q) && mentionsEating);
  if (mentionsWorkoutTiming && mentionsEating) {
    return "nutrient_timing_request";
  }

  const isSpecificExerciseRequest =
    /(l[iị]ch t[aậ]p c[uụ] th[eể]|t[uừ]ng b[aà]i|b[aà]i t[aậ]p c[uụ] th[eể] l[aà] g[iì]|specific exercise)/i.test(q);

  // Impersonal nutrition KNOWLEDGE questions ("Macro là gì?", "Protein có vai trò gì?", "Whey có bắt buộc không?",
  // "Protein bao nhiêu là đủ?") are not requests for a personalized meal plan. Without this the bare nutrient
  // keywords below turned every such question into the full meal-plan template (found by the full chat
  // verification). A question that refers to the user ("của tôi", "tôi cần") or asks to build/suggest a plan
  // still reaches meal_plan_request.
  const isKnowledgeQuestion =
    // "…có giúp đốt mỡ (thật sự) không?" asks whether something WORKS (B2-38, 2026-11-12: "fat burner" matched the bare
    // `fat` keyword below and the answer came out as a meal plan with an unrequested workout table).
    /(l[aà] g[iì]|vai tr[oò]|c[oó] (b[aắ]t bu[oộ]c|c[aầ]n thi[eế]t|t[oố]t|h[aạ]i|t[aá]c d[uụ]ng|hi[eệ]u qu[aả]|gi[uú]p|th[aậ]t)|bao nhi[eê]u l[aà] (đ[uủ]|an to[aà]n|t[oố]t)|t[aạ]i sao|v[iì] sao|kh[aá]c (g[iì]|nhau)|what is|why)/i.test(q) &&
    !/(c[uủ]a t[oô]i|t[oô]i c[aầ]n|cho t[oô]i|m[iì]nh c[aầ]n|c[uủ]a m[iì]nh|t[aạ]o |l[eê]n |x[aâ]y d[uự]ng|thi[eế]t k[eế]|g[oợ]i [yý]|[dđ][eề] xu[aấ]t|meal plan|th[uự]c [dđ][oơ]n)/i.test(q);
  // V1 RC1 (H-03, Nova Pro rc-verify-v1b): a COMPARISON asked as a question or a hypothetical ("3 bữa hay 5 bữa tốt hơn?",
  // "Nếu tạo thực đơn 5 bữa thì có tốt hơn 3 bữa không?", "eat clean và keto cái nào tốt hơn?") wants knowledge, even when it
  // contains "thực đơn" — it was answered with a full 5-meal plan. An explicit request for the user ("tạo/gợi ý … cho tôi")
  // stays a request.
  const fq = foldVi(q);
  const comparisonAsked = /\b(hay|hoac|voi|va|so voi)\b.{0,50}\b(tot hon|hieu qua hon|hon|nao tot|nao hon|khac gi|khac nhau)\b|\bso sanh\b|\b(cai|loai|kieu|cach) nao\b.{0,20}\b(tot|hon|hieu qua)\b|\bco (tot|hieu qua|loi) hon\b/.test(fq);
  const asksForMe = /\b(tao|len|lap|goi y|de xuat|xay dung|thiet ke|soan)\b.{0,30}\b(cho|giup|ho)\s+(toi|minh|em)\b|\b(giup|ho)\s+(toi|minh|em)\b.{0,10}\b(tao|len|lap|goi y)\b/.test(fq);
  const act = classifyMessageSpeechAct(q);
  if (comparisonAsked && !asksForMe && (act === "QUESTION" || act === "HYPOTHETICAL" || /\bso sanh\b/.test(fq)) && !isSpecificExerciseRequest) {
    return "general_fitness_knowledge";
  }

  if (isKnowledgeQuestion && !isSpecificExerciseRequest) {
    return "general_fitness_knowledge";
  }

  if (
    /(th[uứự]c [dđ][oơ]n|thực đơn|dinh d[uư][oơỡ]ng|dinh dưỡng|b[ưữ]a [aă]n|bua an|meal plan|calo\b|calories|macro|protein|carb|fat|[aă]n g[iì]|c[aá]ch [aă]n|meal prep|[aă]n u[oố]ng)/i.test(
      q,
    )
  ) {
    return "meal_plan_request";
  }

  if (
    /(push|pull|legs|ppl|upper|lower)/i.test(q) &&
    /(bu[oổ]i|session|routine|l[iị]ch t[aậ]p)/i.test(q)
  ) {
    return "muscle_group_routine_request";
  }

  if (
    /(tay tr[uướ]c|tay sau|ng[uự]c|l[uư]ng|ch[aâ]n|vai|b[uụ]ng|biceps|triceps|chest|back|legs|shoulders|core|forearm)/i.test(
      q,
    ) &&
    /(l[iị]ch t[aậ]p|routine|bu[oổ]i t[aậ]p)/i.test(q)
  ) {
    return "muscle_group_routine_request";
  }

  if (
    /(tay tr[uướ]c|tay sau|biceps|triceps|forearm)/i.test(q) &&
    /(b[aà]i t[aậ]p|b[aà]i n[aà]o|nh[uữ]ng b[aà]i|go[iị] y|g[iợ]i y|h[oỗ] tr[uợ] t[iố]t|n[eê]n t[aậ]p g[iì]|c[oó] nh[uữ]ng b[aà]i)/i.test(
      q,
    )
  ) {
    return "muscle_group_routine_request";
  }

  if (
    /(tay tr[uướ]c|tay sau|biceps|triceps|forearm)/i.test(q) &&
    /(t[aậ]p|train|work out|workout)/i.test(q)
  ) {
    return "muscle_group_routine_request";
  }

  // Yes/No advisory questions ("có thể X không", "có nên X không") are knowledge queries,
  // not plan-generation requests — check BEFORE the muscle-group catch-all below.
  if (/c[oó]\s*(th[eể]|n[eê]n)\b.{0,60}kh[oô]ng\b/i.test(q)) {
    return "general_fitness_knowledge";
  }

  // Injury / pain questions always route to knowledge so the LLM can give
  // contextual advice without being held to the strict workout-plan structure.
  if (
    /(injury|pain|ch[aấ]n\s*th[uươ][oơ]ng|chan\s*thuong|[dđ]au\s*g[oố]i|dau\s*goi|[dđ]au\s*l[uư]ng|dau\s*lung|[dđ]au\s*vai|dau\s*vai|[dđ]au\s*kh[oớ]p|knee\s*pain|shoulder\s*pain|back\s*pain)/i.test(
      q,
    )
  ) {
    return "general_fitness_knowledge";
  }

  // Legs, shoulders, core: "bài tập chân/vai/bụng" or bare "tập chân/vai/bụng"
  // Not covered by the lịch tập/routine block above because "bài tập" ≠ "lịch tập"
  if (
    /(ch[aâ]n|legs|đùi|mông|vai|shoulder|b[uụ]ng|core|abs)/i.test(q) &&
    /(b[aà]i t[aậ]p|t[aậ]p|train|workout)/i.test(q)
  ) {
    return "muscle_group_routine_request";
  }

  if (isSpecificExerciseRequest) {
    return "specific_exercise_request";
  }

  if (
    /(l[iị]ch t[aậ]p|ch[uươ][oơ]ng tr[iì]nh t[aậ]p|split|plan t[aậ]p|workout plan)/i.test(
      q,
    )
  ) {
    return "workout_plan_request";
  }

  return "general_fitness_knowledge";
}

// Các trường profile còn thiếu để cá nhân hoá câu trả lời (dùng cho câu hỏi bổ sung dữ liệu).
function computeMissingFields(profile?: UserProfile): string[] {
  if (!profile) return ["profile"];

  const missing: string[] = [];
  if (!profile.currentWeightKg && !profile.inBody?.weightKg)
    missing.push("weight");
  if (!profile.heightCm) missing.push("height");
  if (!profile.age) missing.push("age");
  if (!profile.gender) missing.push("gender");
  if (!profile.goal) missing.push("goal");
  if (!profile.activityLevel) missing.push("activity_level");
  if (!profile.experienceLevel) missing.push("experience_level");
  return missing;
}

// Các intent có câu trả lời là TEMPLATE kế hoạch/buổi tập tất định (orchestrator: không nằm trong llmIntents -> responseFormatter).
const TEMPLATE_INTENTS: ReadonlySet<RoutedIntentType> = new Set<RoutedIntentType>([
  "workout_plan_request",
  "frequency_change_request",
  "muscle_group_routine_request",
  "specific_exercise_request",
]);
// Người dùng xin DANH SÁCH bài tập ("có những bài nào", "nên tập bài gì") - câu trả lời kiểu routine là hình dạng đúng.
const ASKS_FOR_EXERCISE_LIST = /\b(nhung bai|bai (tap )?nao|bai gi|tap (bai )?gi|nen tap gi|liet ke|which exercises?|what exercises?)\b/;
// Yêu cầu tạo tường minh hoặc mong muốn có kế hoạch ("lên giúp em...", "cho tôi lịch...", "em muốn một lịch tập...").
const ASKS_FOR_PLAN = /\b(len|tao|lap|xay dung|thiet ke|soan|goi y|de xuat|cho (toi|em|minh)|xin)\b.{0,40}\b(lich|ke hoach|giao an|chuong trinh|buoi tap|bai tap|routine|plan|split)\b|\b(muon|can|thich) (co )?(mot |1 )?(lich|ke hoach|giao an|chuong trinh|buoi tap|routine)\b|^(lich tap|chuong trinh tap|ke hoach tap|giao an|workout plan|plan tap|buoi tap|bai tap)\b|\b(muon|can) tap (chan|nguc|lung|vai|tay|bung|mong|day du|full body|toan than)\b/;

/**
 * Cổng speech-act đặt trước các intent dạng template (eval 2026-11-11): luật từ khoá một mình từng quyết "4 buổi một tuần, chia
 * lịch thế nào...?" (B1-10), "Tập 5 buổi mỗi tuần có quá nhiều không?" (B2-14) và "...chưa thấy cơ bụng đâu, nản quá" (B3-44)
 * là yêu cầu kế hoạch và trả lời bằng template mặc định bỏ qua câu hỏi. Nay chỉ dùng template khi
 * người dùng xin kế hoạch hoặc danh sách bài tập; không thì router TỪ CHỐI (abstain) và model trả lời đúng câu hỏi thật.
 * Lệnh tạo kế hoạch tường minh giữ đường tất định (số ngày / số bài tối thiểu vẫn được ép ở đó).
 */
export function gateTemplateIntent(question: string, intent: RoutedIntentType): { intent: RoutedIntentType; speechAct: SpeechAct; abstainedFrom?: RoutedIntentType } {
  const speechAct = classifyMessageSpeechAct(question);
  if (!TEMPLATE_INTENTS.has(intent)) return { intent, speechAct };
  const f = foldVi(question);
  // Một câu KHẲNG ĐỊNH giữ template ("Chi tiết lịch tập 5 ngày tăng cơ bodyweight", "Tôi muốn giảm mỡ bụng, tập bụng mỗi ngày")
  // trừ khi đó là than phiền / báo vấn đề ("...chưa thấy cơ bụng đâu, nản quá") - cần câu trả lời có lập luận, không phải một kế hoạch.
  if (speechAct === "STATEMENT") {
    const venting = /\b(nan|chan|met moi|that vong|buon|chua thay|khong thay|van chua|mai khong|khong tien bo|khong len|bi dung|plateau|stuck)\b/.test(f);
    return venting && !ASKS_FOR_PLAN.test(f) ? { intent: "general_fitness_knowledge", speechAct, abstainedFrom: intent } : { intent, speechAct };
  }
  if (speechAct === "COMMAND" || ASKS_FOR_PLAN.test(f) || ASKS_FOR_EXERCISE_LIST.test(f)) {
    // ...trừ khi đó là câu hỏi đánh giá một kế hoạch ("...có nhiều không", "...được không") chứ không phải yêu cầu tạo kế hoạch
    const evaluates = speechAct === "QUESTION" && /\b(co (qua )?(nhieu|it|du|nang|hop ly|on|tot|nen)|duoc khong|duoc chua|co sao|co hai|lieu)\b/.test(f) && !ASKS_FOR_EXERCISE_LIST.test(f) && !/\b(len|tao|lap|xay dung|thiet ke|soan)\b/.test(f);
    if (!evaluates) return { intent, speechAct };
  }
  return { intent: "general_fitness_knowledge", speechAct, abstainedFrom: intent };
}

export const intentRouter = {
  route(question: string, profile?: UserProfile): IntentRoute {
    const normalizedQuestion = normalize(question);
    const gated = gateTemplateIntent(question, inferIntent(normalizedQuestion));
    return {
      normalizedQuestion,
      intent: gated.intent,
      speechAct: gated.speechAct,
      ...(gated.abstainedFrom ? { abstainedFrom: gated.abstainedFrom } : {}),
      goalHint: inferGoal(normalizedQuestion, profile),
      muscleGroupHint: inferMuscleGroup(normalizedQuestion),
      parsedTrainingDays: parseTrainingDays(normalizedQuestion),
      missingFields: computeMissingFields(profile),
    };
  },
};
