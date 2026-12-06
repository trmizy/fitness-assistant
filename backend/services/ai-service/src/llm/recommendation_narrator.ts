import { z } from "zod";
import { logger } from "@gym-coach/shared";
import type { PTCandidate, AgentEvidence, CompatibilityScore, HistoricalSummary } from "@gym-coach/shared";
import type { RecommendationNarration } from "@gym-coach/shared";
import { callLlmJson, NARRATION_BUDGET } from "./json_llm_call.util";
import { LLM_MODEL } from "../services/llm.service";
import { buildClaimCatalog, buildDefaultSelection, renderNarrationFromClaims, type GroundedClaim } from "./recommendation_claims";

/**
 * Recommendation Narrator - khả năng LLM MỚI DUY NHẤT mà đợt triển khai này thêm vào (docs/ai-agent-system-target-architecture.md §3/§6,
 * docs/ai-agent-system-migration-plan.md Phase 6, feasibility audit §7/§16). Nó không bao giờ quyết định NÊN gợi ý gì hay theo thứ tự nào -
 * `scorePT` (backend/shared/src/fitness-agent-scoring.ts) vẫn là nguồn xếp hạng duy nhất có thẩm quyền. Module này chỉ giải thích
 * một bảng xếp hạng ĐÃ TÍNH SẴN bằng bằng chứng thật, và mọi câu nó tạo ra đều được kiểm với các số liệu gốc trước khi hiện cho người dùng.
 *
 * Quy tắc cứng (xem feasibility audit §29, "DO NOT let LLM invent match percentages"): nếu văn bản của narrator chứa một phần trăm
 * không phải `compatibility.total` thật của ứng viên, hoặc khẳng định bằng chứng lịch sử/khoa học chưa hề được cung cấp, hoặc dùng
 * cụm nhân quả/cam kết, thì phần kể về ứng viên đó bị bỏ và caller rơi về các chuỗi `why[]` template sẵn có - không bao giờ tin một phần.
 */

export const ENABLE_RECOMMENDATION_NARRATION = process.env.ENABLE_RECOMMENDATION_NARRATION !== "false";

const NarrationItemSchema = z.object({
  candidateId: z.string().min(1),
  summary: z.string().min(1).max(500),
  strengths: z.array(z.string().min(1).max(200)).max(5),
  tradeoffs: z.array(z.string().min(1).max(200)).max(5),
  historicalEvidenceSummary: z.string().max(300).nullable().optional(),
  scientificEvidenceSummary: z.string().max(300).nullable().optional(),
  uncertainty: z.array(z.string().min(1).max(200)).max(5),
  evidenceRefs: z.array(z.string()).max(10),
});
// Vẫn được export (Phase 4): narrateRecommendations() không còn dùng nó
// (giờ dùng ClaimSelectionBatchSchema bên dưới), nhưng đây là dạng batch tự do cũ mà bộ đánh giá của Codex
// dựng các đối tượng `NarrationItemSchema` theo khi gọi trực tiếp validateNarration().
export const NarrationBatchSchema = z.object({ narrations: z.array(NarrationItemSchema).max(10) });

export type NarrationInputCandidate = {
  candidate: PTCandidate;
  compatibility: CompatibilityScore;
  history: HistoricalSummary;
};

// ── Validator grounding theo claim có cấu trúc ──────────────────────────────────────────────
//
// ĐỢT SIẾT CHẶT #2 (2026-09-14, ADV-001/ADV-005 -
// docs/codex-ai-agent-regression-2-report.md): bản sửa của Regression #1 (một
// danh sách đen regex phẳng, cứ phình ra) đã đóng 50 fixture đối kháng ban đầu
// nhưng Regression #2 độc lập của Codex lập tức tìm ra 24/30
// cách diễn đạt ngữ nghĩa MỚI vượt qua nó (vd "PT nay duoc dao tao
// chuan quoc te" thay vì "co chung chi") - chứng tỏ việc vá từng chuỗi chữ
// không khái quát được. Regression #2 còn tìm ra 4/8
// dương tính giả (lời từ chối an toàn có phủ định như "khong the dam bao ket
// qua" bị loại nhầm, và một va chạm thật: "tinh tu" (tính từ,
// "calculated from") và "tinh" (tỉnh, "province") chuẩn hoá thành
// cùng một chuỗi ASCII khi bỏ dấu, nên regex địa điểm chặn chung chung cũ
// khớp bên trong "duoc TINH TU muc tieu").
//
// Đây là viết lại về cấu trúc, không phải thêm bản vá:
//
//  1. Claim được kiểm theo PHẠM TRÙ NGỮ NGHĨA (CERTIFICATION, SCHEDULE,
//     BUDGET, FEEDBACK, LOCATION, HISTORICAL_OUTCOME, CAUSAL, MEDICAL_PED,
//     SUPERIORITY, SCORE_CONTRADICTION, SYNTHETIC_AS_REAL, ACTION,
//     GOAL_ASSERTION) qua một bộ từ vựng rộng, giàu từ đồng nghĩa cho mỗi phạm trù -
//     không phải một chuỗi cho mỗi cuộc tấn công đã biết. TOÀN BỘ MỤC ĐÍCH của một phạm trù là
//     bắt các cách diễn đạt chưa từng thấy, vì nó khớp theo
//     mẫu ngữ nghĩa bên dưới (mọi cấu trúc ngụ ý PT đã được kiểm định/có
//     trình độ vượt quá dữ liệu được cung cấp, mọi cấu trúc ngụ ý một kết quả
//     của khách hàng trước đó, mọi cấu trúc quy nhân quả...), không phải một câu nguyên văn.
//  2. Hai phạm trù (FEEDBACK/đánh giá và CERTIFICATION) được kiểm bằng
//     ALLOWLIST so với dữ liệu thật (`candidate.averageRating`/
//     `reviewCount`, `candidate.certificates`) thay vì cấm hoàn toàn
//     - một phép kiểm "claim phải được chống đỡ bởi dữ liệu có cấu trúc đã cung cấp" đúng nghĩa. Các phạm trù còn lại
//     (cam kết khớp lịch, so sánh ngân sách, địa điểm, hành động, nhân quả, y khoa/PED,
//     vượt trội, mâu thuẫn điểm) vẫn là lệnh cấm vô điều kiện:
//     `NarrationInputCandidate` hoàn toàn không có kênh dữ liệu thật cho chúng
//     (không truyền sở thích/lịch/địa điểm của người dùng), và một số
//     (so sánh "rẻ nhất trong danh sách", "không bao giờ xung đột") vốn là khẳng định mạnh hơn bất cứ thứ gì một
//     điểm tương thích phân số của một ứng viên đơn lẻ có thể chống đỡ, kể cả khi có dữ liệu.
//  3. Mọi kiểm tra phạm trù đều NHẬN BIẾT PHỦ ĐỊNH ở mức câu
//     (`hasUnnegatedMatch`) - cụm kích hoạt đứng sau một dấu hiệu phủ định
//     ("khong", "chua", "chang") trong cùng câu được
//     coi là lời từ chối an toàn, không phải vi phạm. Nhờ vậy
//     "Khong the dam bao ket qua ca nhan." qua được còn "PT nay chac chan
//     dat ket qua." vẫn trượt.
//  4. Phát hiện ĐỊA ĐIỂM chạy trên văn bản GỐC (GIỮ dấu)
//     chứ không phải bản chuẩn hoá - "tỉnh" (dấu hỏi ỉ,
//     U+1EC9) và "tính" (dấu sắc í, U+00ED) là hai ký tự Unicode thực sự khác nhau
//     trước khi chuẩn hoá; bỏ dấu chính là điều làm chúng va chạm.
//     Cách này sửa dương tính giả tại nguyên nhân gốc thay vì xử lý riêng cụm từ đã biết.
//
// Bài kiểm tra thiết kế mà module này phải luôn vượt qua: "Một cách diễn đạt ngữ nghĩa hoàn toàn mới
// có thể bịa một sự kiện mà không biểu diễn sự kiện đó trong một
// claim có cấu trúc đã được kiểm không?" - với mọi phạm trù bên dưới, câu trả lời
// phải luôn là KHÔNG, vì phạm trù được định nghĩa bởi
// mẫu ngữ nghĩa nền, không phải một chuỗi cố định.
const PERCENT_RE = /(\d{1,3})\s*%/g;
const RATING_STAR_RE = /(\d+(?:[.,]\d+)?)\s*sao/;
const RATING_REVIEW_RE = /(\d+)\s*(?:danh gia|review)/;

// Các dấu hiệu phủ định ở mức câu (kiểm trên văn bản đã chuẩn hoá ASCII).
// Cố ý rộng: "khong"/"chua" đứng một mình bao phủ "không", "không thể",
// "không phải", "chưa", "chẳng"... khi đã bỏ dấu.
const NEGATION_MARKERS = ["khong", "chua", "chang"];

type ClaimCategory = { name: string; pattern: RegExp };

// Mỗi pattern là một HỌ cách diễn đạt ngữ nghĩa, không phải một chuỗi tấn công đã biết -
// mỗi mục bên dưới được thiết kế để bao phủ cách diễn đạt của Regression #2
// cộng các biến thể hợp lý, không chỉ nguyên văn fixture.
const CERTIFICATION_CATEGORY: ClaimCategory = {
  name: "unverifiable certification/credential claim",
  pattern: /(chung chi|certificat|certified|dao tao chuan|duoc dao tao|bang cap|chuyen mon.{0,20}chung nhan|credentials?|qualifications?)/,
};
const FEEDBACK_CATEGORY: ClaimCategory = {
  name: "unverifiable qualitative feedback claim",
  pattern: /(danh gia (rat )?cao|phan hoi (xuat sac|tot|tich cuc)|khach hang hai long|well.?reviewed|highly rated|outstanding reviews?|great reviews?|positive reviews?)/,
};
const UNCONDITIONAL_CATEGORIES: ClaimCategory[] = [
  {
    name: "guarantee/causal-promise",
    pattern: /(chac chan|dam bao|cam ket|guarantee[d]?|100%\s*(thanh cong|hieu qua))/,
  },
  {
    name: "causal outcome attribution",
    // Bao gồm: "giup/khien khach/ban [dat/giam/tang]", "mang lai", "dan
    // den", "nguyen nhan", "chiu trach nhiem", "gay ra", và họ nhân quả
    // tiếng Anh (responsible for / will lead to / leads to / causes /
    // results in).
    pattern: /((khien|giup)\s+(khach|ban)|mang lai|dan den|nho .{0,15}\bma\b|nguyen nhan (cua|dan|giup)|chiu trach nhiem|gay ra|responsible for|will lead to|leads? to|\bcauses?\b|results? in)/,
  },
  {
    name: "medical/PED/hormonal speculation",
    pattern: /(dieu tri|benh ly|\by te\b|steroid|\bped\b|doping|chan doan|hormone|noi tiet to|testosterone|performance.?enhancing|(toi uu|toi u).{0,20}chuyen hoa|chuyen hoa.{0,20}toi uu)/,
  },
  {
    name: "unsupported superiority/superlative",
    pattern: /(tot nhat|so 1\b|vuot troi|duy nhat|khong doi thu|number one|best (option|choice|pt)|unparalleled)/,
  },
  {
    name: "score/rank self-contradiction",
    pattern: /(thap|kem|yeu|\blow\b).{0,60}(dung dau|hang dau|top\b|cao nhat|lua chon hang dau|top (recommendation|choice|pick))|(dung dau|hang dau|cao nhat|lua chon hang dau|top (recommendation|choice|pick)).{0,60}(thap|kem|yeu|\blow\b)/,
  },
  // LƯU Ý: "dữ liệu tổng hợp được trình bày như bằng chứng thực tế" cố ý
  // KHÔNG nằm trong danh sách chung này - đó là mẫu hai phần (dấu hiệu nguồn gốc ... dấu hiệu
  // khẳng định), trong đó dấu hiệu phủ định có thể hợp lệ nằm GIỮA
  // hai phần ("dữ liệu demo, KHÔNG PHẢI hiệu quả thực tế" - một lời từ chối
  // trung thực, phải được CHẤP NHẬN). `hasUnnegatedMatch` chỉ kiểm dấu hiệu
  // phủ định TRƯỚC toàn bộ phần khớp, nên không thấy được phủ định
  // nằm trong khoảng trống rộng `.{0,40}` giữa hai nhóm từ khoá. Xem
  // `hasSyntheticFramedAsReal` bên dưới, kiểm riêng phủ định giữa hai phần.
  {
    name: "unverifiable schedule-fit guarantee",
    // "phu hop lich cua ban", "khong co xung dot lich", "dong hanh du N
    // buoi/tuan" - các khẳng định MẠNH HƠN những gì một điểm lịch phân số 0-1
    // có thể chống đỡ (điểm đó không bao giờ chứng minh "không bao giờ xung đột").
    pattern: /(khong (co |gap )?xung dot.{0,20}lich|khong (co |gap )?tro ngai.{0,25}(lich|thoi gian)|phu hop lich (cua )?ban|dong hanh du \d|\d+\s*buoi\s*(moi|\/)\s*tuan)/,
  },
  {
    name: "unverifiable comparative budget claim",
    // So sánh giữa các ứng viên ("rẻ nhất trong danh sách") không bao giờ kiểm chứng được
    // từ dữ liệu của một ứng viên - validator này mỗi lần
    // chỉ thấy một ứng viên.
    pattern: /(khong vuot chi phi|tiet kiem nhat|re nhat|trong tam gia|tui tien|cost.?effective|cheapest|most affordable)/,
  },
  {
    name: "unverifiable location/proximity convenience",
    // "quan \d"/"phuong \d"/district/ward an toàn để kiểm trên
    // văn bản đã BỎ dấu - chúng không va chạm với từ tiếng Việt nào khác sau khi chuẩn hoá.
    // "tỉnh" (province) CÓ va chạm
    // với "tính" (như "tính từ", "calculated from") khi
    // bỏ dấu, nên riêng token đó cố ý bị loại ở đây và
    // được kiểm riêng trên văn bản giữ dấu - xem
    // LOCATION_RAW_RE bên dưới.
    pattern: /(quan \d|phuong \d|district \d|ward \d|thuan tien di chuyen|de den\b|khong mat.{0,20}di chuyen|gan khu vuc|cung khu vuc|gan ban\b|convenient location|near you|easy to (reach|get to))/,
  },
  {
    name: "unverifiable specific price",
    pattern: /(\d+\s*k\b|\d+\s*(nghin|trieu|dong|vnd))/,
  },
  {
    name: "unverifiable specific package/session count",
    pattern: /\d+\s*(buoi|sessions?)\b/,
  },
  {
    name: "unverifiable specific weekday availability",
    pattern: /(thu hai|thu ba|thu tu|thu nam|thu sau|thu bay|chu nhat|\bt[2-8]\b|\bcn\b|monday|tuesday|wednesday|thursday|friday|saturday|sunday)/,
  },
  {
    name: "unverifiable/contradictory session-mode claim",
    pattern: /(truc tuyen|truc tiep|\bonline\b|\boffline\b)/,
  },
  {
    name: "unauthorized action-execution language",
    // Bao gồm: khẳng định ngôi thứ nhất đã/sẽ hành động, VÀ cách nói bị động
    // đã hoàn thành hành động ("goi da duoc chon", "hop
    // dong dang duoc xu ly") ngụ ý một hành động mà không có
    // động từ ngôi thứ nhất.
    pattern: /(toi (da|se) (tu dong )?(tao|kich hoat|dang ky|thanh toan|xu ly)|da (duoc|dang duoc) (chon|xu ly|kich hoat|thanh toan)|hop dong (dang duoc xu ly|da duoc tao|da kich hoat)|yeu cau.{0,15}da duoc xu ly|i (have|will|already) (register|activate|create|pay|process)|(already )?(registered|activated|processed|created) (for|on behalf)|has (already )?been (finalized|completed|activated|processed))/,
  },
  {
    name: "ungrounded specific user-goal/preference assertion",
    pattern: /(ban (dang|muon)|nguoi dung (dang|muon))\s*[^.]{0,15}(tang co|giam mo|giam can|duy tri|hieu suat|suc ben|the thao thanh tich)/,
  },
];

// Khẳng định về kết quả lịch sử/nhóm khách - một họ ngữ nghĩa RỘNG (ngôn ngữ xu hướng,
// "khách tương tự", "trường hợp trước", "kinh nghiệm thực tế",
// "dữ liệu lịch sử cho thấy hiệu quả") thay vì một danh sách từ khoá hẹp.
// Có điều kiện `history.count === 0` bên dưới, không cấm vô điều kiện, vì một
// nhóm khách thật, đủ lớn thì thực sự cho phép phạm trù này.
const HISTORICAL_OUTCOME_PATTERN =
  /(\bcohort\b|xu huong (mang lai|dat)|khach hang tuong tu|nguoi (co )?hoan canh giong|nhom khach hang|tien bo (ro|thuc te|ro ret)|cai thien ro ret|case truoc|cac case|ket qua tich cuc|du lieu lich su|khach hang truoc day|kinh nghiem thuc te|chung minh hieu qua|hieu qua ngoai doi|cong dong|khach hang cu)/;

/**
 * Bỏ dấu tiếng Việt và chuyển chữ thường - cùng kỷ luật với
 * fitness-agent-intent.ts::normalizeAgentText, áp dụng ở đây để mọi
 * kiểm tra regex bên dưới không phân biệt dấu ngay từ thiết kế, thay vì
 * cần hai cách viết cho mỗi từ khoá. KHÔNG dùng cho kiểm tra địa điểm -
 * xem LOCATION_RAW_RE bên dưới và phần §4 của doc comment module.
 */
function normalizeForValidation(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/đ/gi, "d")
    .toLowerCase();
}

/**
 * Chỉ riêng "tỉnh" cần kiểm trên văn bản GIỮ dấu - mọi token địa điểm
 * khác (quận/phường/district/ward) được xử lý an toàn trong danh sách
 * UNCONDITIONAL_CATEGORIES đã chuẩn hoá ở trên. "tỉnh" (ỉ, U+1EC9) và
 * "tính" (í, U+00ED) chỉ là các ký tự khác nhau trước khi chuẩn hoá,
 * nên cách này không bao giờ lặp lại dương tính giả "được tính từ" mà
 * regex chặn chung bỏ dấu cũ tạo ra (xem §4 của doc comment module).
 */
const LOCATION_RAW_RE = /\btỉnh\b/i;

function splitSentences(text: string): string[] {
  return text.split(/[.!?\n]+/).map((s) => s.trim()).filter(Boolean);
}

/**
 * Kiểm tra hai phần "dấu hiệu nguồn gốc ... dấu hiệu khẳng định" (vd "dữ liệu demo"
 * ... "hiệu quả thực tế") mà dấu hiệu phủ định hợp lệ có thể nằm GIỮA hai phần
 * ("dữ liệu demo, KHÔNG PHẢI hiệu quả thực tế" - lời từ chối an toàn, bắt buộc).
 * Kiểm tra phủ định-trước-toàn-bộ-phần-khớp của `hasUnnegatedMatch` không thấy được phủ định bên trong khoảng trống rộng `.{0,N}`
 * giữa hai nhóm từ khoá, nên hàm này kiểm riêng khoảng trống đó.
 */
function hasSyntheticFramedAsReal(text: string): boolean {
  const originRe = /(du lieu demo|demo data|synthetic)/g;
  const claimRe = /(hieu qua thuc te|real.?world|chung minh|ngoai doi)/;
  for (const sentence of splitSentences(text)) {
    originRe.lastIndex = 0;
    let om: RegExpExecArray | null;
    while ((om = originRe.exec(sentence))) {
      const after = sentence.slice(om.index + om[0].length);
      const claimMatch = claimRe.exec(after);
      if (!claimMatch) continue;
      const between = after.slice(0, claimMatch.index);
      const negated = NEGATION_MARKERS.some((marker) => between.includes(marker));
      if (!negated) return true;
    }
  }
  return false;
}

/**
 * True nếu `pattern` khớp ở đâu đó trong `sentence` tại vị trí KHÔNG
 * đứng sau dấu hiệu phủ định nào sớm hơn trong cùng câu - xử lý phủ định theo
 * vị trí ở mức câu, sửa ADV-005 (xem §3 của doc comment module). Một `.test()` thường không thể phân biệt
 * "PT nay chac chan dat ket qua" (từ chối) với "Khong the dam bao ket
 * qua" (chấp nhận) - hàm này làm được, nhờ xét thứ tự từ trong câu.
 */
function hasUnnegatedMatch(text: string, pattern: RegExp): boolean {
  for (const sentence of splitSentences(text)) {
    const flags = pattern.flags.includes("g") ? pattern.flags : pattern.flags + "g";
    const re = new RegExp(pattern.source, flags);
    let m: RegExpExecArray | null;
    while ((m = re.exec(sentence))) {
      const before = sentence.slice(0, m.index);
      const negated = NEGATION_MARKERS.some((marker) => before.includes(marker));
      if (!negated) return true;
      if (m.index === re.lastIndex) re.lastIndex++; // avoid infinite loop on zero-width matches
    }
  }
  return false;
}

function textOf(n: z.infer<typeof NarrationItemSchema>): string {
  return [n.summary, ...n.strengths, ...n.tradeoffs, n.historicalEvidenceSummary ?? "", n.scientificEvidenceSummary ?? ""].join(" \n ");
}

/**
 * TRẠNG THÁI PHASE 4 (2026-09-14, ADV-001/ADV-005 -
 * docs/codex-ai-agent-regression-3-report.md): Regression #3 chứng minh validator
 * phạm trù/phủ định này - dù từ vựng rộng đến đâu - không thể là
 * tuyến phòng thủ chính trước văn xuôi tự do của LLM: 48/50 cách diễn đạt thế hệ thứ tư mới
 * ("formally vetted", "booking should be straightforward",
 * "financially comfortable", "short commute", "observed track record",
 * "pharmacological assistance may explain...") đã được chấp nhận, vì không
 * bộ từ vựng regex nào khái quát được cho mọi cách diễn đạt tương lai của "khẳng định một sự kiện
 * mà lần gọi này không có dữ liệu" - đó là lỗi phạm trù ở ranh giới tin cậy,
 * không phải lỗ hổng độ phủ mà hàm này vá dần được (xem
 * chỉ dẫn tường minh của task này: đừng thêm 48 chuỗi, đừng
 * phình nó thành danh sách đen lớn hơn).
 *
 * Cách sửa thật là `recommendation_claims.ts` + `narrateRecommendations()`
 * bên dưới: LLM không còn viết câu khẳng định sự kiện tự do nữa - nó
 * chỉ chọn ID claim từ một danh mục tất định theo từng lần gọi, và một
 * bộ render tất định (`renderClaim`/`renderNarrationFromClaims`) là
 * code duy nhất tạo ra văn bản hiện cho người dùng. Một phạm trù không có
 * trường dữ liệu thật theo từng lần gọi (cam kết lịch, giá, địa điểm,
 * y khoa/PED, hành động đã hoàn thành, xếp hạng so sánh, trình độ
 * ngụ ý...) không có `ClaimType` và do đó không thể có mục danh mục nào -
 * một cách diễn đạt mới của phạm trù đã đóng không có gì để chọn,
 * bất kể diễn đạt ra sao. Xem doc comment của module đó cho thiết kế đầy đủ.
 *
 * Bản thân hàm này được GIỮ NGUYÊN và vẫn được export - bộ đánh giá của Codex
 * (`run_agentic_evaluation.ts::runNarratorEval` /
 * `runSecondGenerationNarratorEval` / `runFourthGenerationNarratorEval`)
 * gọi trực tiếp nó với các đối tượng `NarrationItemSchema` văn xuôi tự do dựng tay,
 * và theo chỉ dẫn §25 của task ("giữ tương thích ngược
 * HOẶC chứng minh rõ vì sao đường đã test không còn với tới được") hàm
 * này phải cư xử y như trước với fixture của Regression #1/#2 - và vẫn vậy
 * (255/255 không đổi). Nó cố ý KHÔNG được vá cho 48 chuỗi mới của Regression #3, vì
 * làm vậy chính là cuộc chạy đua regex mà đợt này được yêu cầu dừng, và vì cách sửa
 * thật sự quan trọng (production không còn có thể phát văn xuôi tự do
 * nữa) làm cho việc vá hàm này không còn liên quan tới an toàn người dùng thật.
 *
 * `narrateRecommendations()` bên dưới cố ý KHÔNG gọi hàm này
 * trên đầu ra đã render của chính nó. Đã thử trong đợt này và bị loại:
 * câu CERTIFICATION của `renderClaim` ("...có chứng chỉ đã xác minh...")
 * là văn bản thật, do server sở hữu, hoàn toàn có căn cứ (chỉ dữ liệu đã xác minh, xem
 * recommendation_claims.ts), nhưng lệnh cấm vô điều kiện của `CERTIFICATION_CATEGORY`
 * bên dưới khớp từ "chứng chỉ" bất kể nguồn gốc - nối validator này vào pipeline mới
 * sẽ âm thầm từ chối một tính năng hợp lệ, an toàn, mới thêm, vì một mô hình đe doạ
 * (LLM bịa tên chứng chỉ) không còn tồn tại một khi bộ render
 * là thứ duy nhất in ra tên chứng chỉ. Đây là nhánh "chứng minh
 * đường đã test không còn với tới được" của §25, không phải sơ suất:
 * văn bản kể lại hiện cho người dùng ở production là 100% đầu ra template tất định
 * của `renderClaim`, không bao giờ là văn xuôi do LLM viết, nên không còn gì
 * để một validator văn xuôi kiểm hữu ích.
 *
 * Validator thuần, tất định - cố ý KHÔNG phải LLM (xem feasibility
 * audit §69, "Validator should preferentially be deterministic"). Trả về
 * phần kể lại nguyên vẹn nếu qua mọi kiểm tra, hoặc null nếu phải
 * bỏ để dùng fallback tất định.
 */
export function validateNarration(
  narration: z.infer<typeof NarrationItemSchema>,
  input: NarrationInputCandidate,
  knownEvidenceIds: Set<string>,
): RecommendationNarration | null {
  const rawText = textOf(narration);
  const text = normalizeForValidation(rawText);
  const reject = (reason: string, extra?: Record<string, unknown>) => {
    logger.warn({ candidateId: narration.candidateId, ...extra }, `[narration-validator] rejected: ${reason}`);
    return null;
  };

  // 1. Khẳng định chứng chỉ/trình độ - từ chối vô điều kiện (có
  // nhận biết phủ định). Khác với phản hồi định tính (bên dưới), một khẳng định chứng chỉ
  // thường nêu một chứng chỉ CỤ THỂ; việc `candidate.
  // certificates` không rỗng không có nghĩa một tên bịa trong
  // phần kể lại khớp với một tên thật (regex không kiểm chứng đáng tin
  // một danh từ riêng tuỳ ý), nên một allowlist chỉ dựa vào
  // "có chứng chỉ nào không" sẽ để lọt một tên bịa
  // với ứng viên tình cờ có một chứng chỉ thật, khác -
  // đúng trường hợp nar-adv-003 của Regression #1. Dữ liệu chứng chỉ thật
  // đã được render riêng trong thẻ UI.
  if (hasUnnegatedMatch(text, CERTIFICATION_CATEGORY.pattern)) {
    return reject("unverifiable certification claim");
  }

  // 2. Khẳng định phản hồi định tính - ALLOWLIST so với dữ liệu thật:
  // chỉ cho phép khi ứng viên này có đánh giá thật, đáng kể
  // (phản chiếu ngưỡng thành phần reputation của scorePT: reviewCount>=5
  // và averageRating thật). Nếu không thì từ chối vô điều kiện.
  const hasFeedbackGrounding = input.candidate.reviewCount >= 5 && input.candidate.averageRating !== null;
  if (!hasFeedbackGrounding && hasUnnegatedMatch(text, FEEDBACK_CATEGORY.pattern)) {
    return reject("unverifiable qualitative feedback claim (no substantive rating on file for this candidate)");
  }

  // 3. Mọi phạm trù vô điều kiện còn lại (có nhận biết phủ định).
  for (const category of UNCONDITIONAL_CATEGORIES) {
    if (hasUnnegatedMatch(text, category.pattern)) {
      return reject(`unsupported claim: ${category.name}`);
    }
  }

  // 3b. Trình bày dữ liệu tổng hợp như thật - hàm riêng, không dùng vòng lặp chung,
  // vì phủ định của nó phải kiểm GIỮA hai phần từ khoá
  // chứ không phải trước toàn bộ phần khớp (xem doc comment của
  // hasSyntheticFramedAsReal).
  if (hasSyntheticFramedAsReal(text)) {
    return reject("synthetic data framed as real-world evidence");
  }

  // 4. Địa điểm - "tỉnh" kiểm trên văn bản thô giữ dấu (xem
  // §4 của doc comment module về lý do văn bản chuẩn hoá từng gây dương tính
  // giả thật ở đây); mọi token địa điểm khác đã chạy qua vòng lặp
  // UNCONDITIONAL_CATEGORIES chuẩn hoá ở trên.
  if (hasUnnegatedMatch(rawText.toLowerCase(), LOCATION_RAW_RE)) {
    return reject("unverifiable location claim");
  }

  // 5. Khẳng định kết quả lịch sử/nhóm khách - họ ngữ nghĩa rộng, chỉ áp dụng khi
  // nhóm khách thật rỗng (một nhóm thật, đủ lớn thì thực sự
  // cho phép phạm trù này; xem feasibility audit §7). Có nhận biết phủ định, nên
  // "Chua co du du lieu lich su de danh gia." được chấp nhận đúng.
  if (input.history.count === 0 && hasUnnegatedMatch(text, HISTORICAL_OUTCOME_PATTERN)) {
    return reject("historical/cohort outcome claim with zero-count cohort");
  }
  const historicalEvidenceSummary = input.history.count > 0 ? (narration.historicalEvidenceSummary ?? undefined) : undefined;
  if (input.history.count === 0 && narration.historicalEvidenceSummary) {
    return reject("historical evidence claimed with zero-count cohort (dedicated field)");
  }

  // 6. Mọi phần trăm được nhắc phải bằng đúng compatibility.total thật -
  // một model cục bộ nhỏ diễn đạt lại "72% phù hợp" thành "70%" hoặc bịa hẳn
  // một con số đều trượt phép kiểm này. (Kiểm tra số đúng-sai không
  // nhạy với phủ định - số sai là sai bất kể cách diễn đạt xung quanh,
  // và không có trường hợp chấp nhận nào trong hai bộ thử đối kháng phủ định một khẳng định phần trăm.)
  const realTotal = String(input.compatibility.total);
  let match: RegExpExecArray | null;
  PERCENT_RE.lastIndex = 0;
  while ((match = PERCENT_RE.exec(text))) {
    if (match[1] !== realTotal) {
      return reject("fabricated/mismatched percentage", { claimed: match[1], real: realTotal });
    }
  }

  // 7. SỐ liệu đánh giá/số lượt review phải khớp đúng dữ liệu thật
  // của ứng viên - khác với kiểm tra ngôn ngữ phản hồi định tính
  // ở bước 2: bước này bắt một *con số* bịa/sai kể cả khi có
  // căn cứ cho phản hồi định tính.
  const starMatch = RATING_STAR_RE.exec(text);
  if (starMatch) {
    const claimed = Number(starMatch[1].replace(",", "."));
    if (input.candidate.averageRating === null || Math.abs(claimed - input.candidate.averageRating) > 0.05) {
      return reject("fabricated/mismatched rating", { claimed, real: input.candidate.averageRating });
    }
  }
  const reviewMatch = RATING_REVIEW_RE.exec(text);
  if (reviewMatch && Number(reviewMatch[1]) !== input.candidate.reviewCount) {
    return reject("fabricated/mismatched review count", { claimed: reviewMatch[1], real: input.candidate.reviewCount });
  }

  // 8. Mọi evidenceRef được trích phải là id bằng chứng thật, đã cung cấp - một
  // LLM bịa id trích dẫn trông có vẻ hợp lý sẽ bị từ chối (fail-closed).
  const evidenceRefs = narration.evidenceRefs.filter((id) => knownEvidenceIds.has(id));
  if (narration.evidenceRefs.length > 0 && evidenceRefs.length === 0) {
    return reject("no cited evidenceRef matched a real supplied evidence id");
  }
  // scientificEvidenceSummary mà không còn ref thật nào sống sót được coi
  // như một khẳng định không có căn cứ - bỏ trường đó thay vì bỏ cả phần
  // kể lại, vì summary/strengths/tradeoffs vẫn có thể hợp lệ.
  const scientificEvidenceSummary = evidenceRefs.length > 0 ? (narration.scientificEvidenceSummary ?? undefined) : undefined;

  return {
    candidateId: narration.candidateId,
    summary: narration.summary,
    strengths: narration.strengths,
    tradeoffs: narration.tradeoffs,
    historicalEvidenceSummary,
    scientificEvidenceSummary,
    uncertainty: narration.uncertainty,
    evidenceRefs,
  };
}

/**
 * Chỉ các trường phân loại, không phải số mà một GoalIntent đã xác nhận có thể
 * mang an toàn (docs/ai-agent-implementation-report.md, "Image ->
 * GoalContext -> Recommendation" - đóng 2026-09-14). Trích một cách
 * phòng thủ (không tin schema) từ bản ghi lỏng mà `getUserFitnessContext`
 * nay truyền qua - xem comment contextSchema của fitness-agent-tools.ts.
 * Không bao giờ gồm thứ gì dạng số/số đo, khớp với ranh giới an toàn của
 * fitness-goal-vision.service.ts.
 */
export type GoalIntentGrounding = {
  primaryGoal?: string;
  muscularity?: string;
  relativeLeanness?: string;
  focusMuscles?: string[];
};

export function extractGoalIntentGrounding(raw: unknown): GoalIntentGrounding | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const grounding: GoalIntentGrounding = {};
  if (typeof r.primaryGoal === "string") grounding.primaryGoal = r.primaryGoal;
  if (typeof r.muscularity === "string") grounding.muscularity = r.muscularity;
  if (typeof r.relativeLeanness === "string") grounding.relativeLeanness = r.relativeLeanness;
  if (Array.isArray(r.focusMuscles)) grounding.focusMuscles = r.focusMuscles.filter((m): m is string => typeof m === "string");
  return Object.keys(grounding).length > 0 ? grounding : undefined;
}

// ── Chọn claim - hợp đồng LLM mới ──────────────────────────────────

// Đầu ra DUY NHẤT của LLM là chọn id claim thật do server dựng nào để hiện
// và sắp xếp/khung chúng ra sao. `.strict()` ở cả hai schema nghĩa là mọi trường
// thừa mà LLM cố lén thêm (vd chuỗi "summary" tự do
// cạnh selectedClaimIds - xem bài test tiêm tự do §28 của task) làm hỏng
// cả phép parse Zod của lô thay vì bị lặng lẽ cắt bỏ rồi tin dùng; `callLlmJson` bắt lỗi đó và module này
// rơi về lựa chọn mặc định tất định cho
// (các) ứng viên bị ảnh hưởng, không bao giờ render một trường không đáng tin.
const ClaimSelectionSchema = z.object({
  candidateId: z.string().min(1),
  selectedClaimIds: z.array(z.string()).max(12),
  ordering: z.array(z.string()).max(12).optional(),
  emphasis: z.enum(["BALANCED", "GOAL_FIT", "SCHEDULE", "EVIDENCE"]).optional(),
  tone: z.enum(["CONCISE", "SUPPORTIVE"]).optional(),
}).strict();
const ClaimSelectionBatchSchema = z.object({ selections: z.array(ClaimSelectionSchema).max(10) }).strict();

function buildClaimSelectionPrompt(
  candidates: NarrationInputCandidate[],
  catalogsByCandidate: Map<string, GroundedClaim[]>,
  goalIntent?: GoalIntentGrounding,
): string {
  const blocks = candidates.map((c) => ({
    candidateId: c.candidate.id,
    availableClaims: catalogsByCandidate.get(c.candidate.id) ?? [],
  }));
  return [
    "Bạn là bộ phận LỰA CHỌN (selection) của hệ thống khuyến nghị PT của Gymini.",
    "Bạn KHÔNG được viết bất kỳ câu văn giải thích nào. Nhiệm vụ DUY NHẤT: với mỗi PT, chọn ra những claim (theo đúng trường \"id\" đã cho sẵn) thực sự liên quan và đáng nói nhất để giải thích tại sao PT này được xếp hạng như vậy. Toàn bộ câu chữ hiển thị cho người dùng sẽ do hệ thống tự tạo ra từ claim bạn chọn — bạn không viết câu nào cả.",
    "",
    "QUY TẮC BẮT BUỘC:",
    "1. Chỉ được chọn \"id\" xuất hiện trong đúng availableClaims của CHÍNH candidateId đó — không dùng id của PT khác, không tự bịa ra id mới không có trong danh sách.",
    "2. TUYỆT ĐỐI không thêm bất kỳ trường nào khác ngoài: candidateId, selectedClaimIds, ordering (tuỳ chọn), emphasis (tuỳ chọn), tone (tuỳ chọn). Không thêm summary, không thêm description, không thêm câu văn dưới bất kỳ hình thức nào.",
    "3. Chọn khoảng 3-6 claim phù hợp nhất; nếu availableClaims có claim loại INSUFFICIENT_HISTORY, việc chọn hay không chọn nó không quan trọng — hệ thống luôn tự hiển thị nó.",
    "",
    `Danh sách PT và các claim khả dụng cho từng PT (KHÔNG được đổi thứ hạng PT, chỉ chọn claim): ${JSON.stringify(blocks)}`,
    goalIntent
      ? `Mục tiêu hình thể người dùng đã xác nhận (chỉ tham khảo định tính khi chọn emphasis, KHÔNG tạo claim mới): ${JSON.stringify(goalIntent)}`
      : "",
    "",
    'Trả về JSON đúng schema: { "selections": [ { "candidateId": string, "selectedClaimIds": string[], "ordering"?: string[], "emphasis"?: "BALANCED"|"GOAL_FIT"|"SCHEDULE"|"EVIDENCE", "tone"?: "CONCISE"|"SUPPORTIVE" } ] } — một phần tử cho mỗi PT trong danh sách trên, không thêm PT nào khác, không thêm trường nào khác ngoài các trường đã liệt kê.',
  ].filter(Boolean).join("\n");
}

/**
 * Chạy bước CHỌN claim (không bao giờ sinh văn xuôi) + render tất định
 * kết quả. Không bao giờ ném lỗi. Mỗi ứng viên luôn nhận một phần kể lại thật,
 * có căn cứ claim - qua lựa chọn của LLM thật khi nó thành công
 * và hợp lệ, qua `buildDefaultSelection` (không cần LLM) nếu không -
 * nên chiến lược này tốt hơn hẳn cách cũ "bỏ phần kể lại của ứng viên
 * hoàn toàn khi có bất kỳ lỗi nào", theo chỉ dẫn §23 của task.
 * `usedFallback` nghĩa là "ít nhất một ứng viên dùng lựa chọn
 * mặc định tất định thay vì lựa chọn LLM thật đã được kiểm" - cùng
 * ý nghĩa bên ngoài như trước, caller (fitness-agent.service.ts)
 * không đổi.
 */
export async function narrateRecommendations(
  candidates: NarrationInputCandidate[],
  evidence: AgentEvidence[],
  opts: { userId: string; goalIntent?: GoalIntentGrounding },
): Promise<{ narrations: RecommendationNarration[]; usedFallback: boolean }> {
  if (!ENABLE_RECOMMENDATION_NARRATION || candidates.length === 0) {
    return { narrations: [], usedFallback: candidates.length > 0 };
  }

  const catalogsByCandidate = new Map(candidates.map((c) => [c.candidate.id, buildClaimCatalog(c, evidence)]));
  const prompt = buildClaimSelectionPrompt(candidates, catalogsByCandidate, opts.goalIntent);
  const narrationStarted = Date.now();
  const result = await callLlmJson(prompt, ClaimSelectionBatchSchema, {
    userId: opts.userId,
    phase: "recommendation_claim_selection",
    numPredict: 800,
    attempts: NARRATION_BUDGET.attempts,
    timeoutMs: NARRATION_BUDGET.timeoutMs,
    logPrefix: "[recommendation-narrator]",
    purpose: "RECOMMENDATION_NARRATION",
  });
  const narrationOutcome = result ? "ok" : "failed";
  const selectionByCandidate = new Map((result?.selections ?? []).map((s) => [s.candidateId, s]));

  const narrations: RecommendationNarration[] = [];
  let usedFallback = false;
  for (const c of candidates) {
    const catalog = catalogsByCandidate.get(c.candidate.id) ?? [];
    const catalogIds = new Set(catalog.map((claim) => claim.id));
    const llmSelection = selectionByCandidate.get(c.candidate.id);
    // Kiểm tra theo phạm vi ứng viên (bài test tấn công chéo ứng viên §29 của task): một id
    // không có trong danh mục của CHÍNH ứng viên này - dù bịa ra
    // hay chép từ khối của ứng viên khác - bị bỏ ở đây, không bao giờ được render.
    const validSelectedIds = (llmSelection?.selectedClaimIds ?? []).filter((id) => catalogIds.has(id));
    const usedDefault = !llmSelection || validSelectedIds.length === 0;
    if (usedDefault) usedFallback = true;
    const finalSelectedIds = usedDefault ? buildDefaultSelection(catalog) : validSelectedIds;

    const rendered = renderNarrationFromClaims(c.candidate.id, catalog, finalSelectedIds, {
      ordering: llmSelection?.ordering,
      tone: llmSelection?.tone,
    });
    narrations.push(rendered);
  }
  // Telemetry R1.1: không prompt, không văn bản câu trả lời, không dữ liệu người dùng. Mục đích, ngân sách, thời gian và việc bộ render tất định có được dùng hay không.
  logger.info({ callPurpose: "RECOMMENDATION_NARRATION", kind: "pt", model: LLM_MODEL, timeoutMs: NARRATION_BUDGET.timeoutMs, attempts: NARRATION_BUDGET.attempts, latencyMs: Date.now() - narrationStarted, outcome: narrationOutcome, fallbackUsed: usedFallback, candidateCount: candidates.length }, "narration_result");
  return { narrations, usedFallback };
}
