/**
 * Bộ ~30 câu tiếng Việt tự do cho bộ trích điều kiện tìm PT (services/pt-search-extract.ts), dùng chung cho test đơn vị và cho harness đo model thật.
 * Nhãn tay (oracle). Quy ước ngày: 1 = Thứ 2 ... 6 = Thứ 7, 7 = Chủ nhật. Không phải mã sản phẩm: chỉ test/harness import file này.
 *
 *  - `expected`: các trường mà một lần trích ĐÚNG phải ra (so sánh chính xác, trường vắng = người dùng không nói).
 *  - `fallback`: kết quả của đường regex-thuần (LLM lỗi/timeout). "same" = bằng `expected`; còn lại là phần regex thật sự ra, thường yếu hơn (ghi rõ lý do ở `fallbackWhy`).
 *  - `llm`: JSON mà một model tốt trả cho câu đó (TEST FIXTURE do người viết, không phải đầu ra model thật). Harness bỏ qua trường này và dùng đầu ra model thật.
 */
import type { PtSearchSlots } from "../../services/pt-search-extract";

export interface PtSearchPhrasing {
  id: string;
  message: string;
  llm: Record<string, unknown>;
  expected: PtSearchSlots;
  fallback: PtSearchSlots | "same";
  fallbackWhy?: string;
}

const NONE = { goal: null, days: null, sessionMinutes: null, budget: null, mode: null, place: null };
const q = (value: unknown, quote: string) => ({ value, quote });
const budget = (min: number | null, max: number | null, unit: string, quote: string) => ({ min, max, unit, quote });

export const PT_SEARCH_PHRASINGS: PtSearchPhrasing[] = [
  { id: "01-range-per-session", message: "Tìm PT giảm mỡ tầm 500k-1tr một buổi, tập thứ 2 4 6 ở Gò Vấp",
    llm: { ...NONE, goal: q("WEIGHT_LOSS", "giảm mỡ"), days: q(["T2", "T4", "T6"], "thứ 2 4 6"), budget: budget(500000, 1000000, "SESSION", "500k-1tr một buổi"), place: q("Gò Vấp", "Gò Vấp") },
    expected: { goal: "WEIGHT_LOSS", days: [1, 3, 5], budgetVnd: 1_000_000, budgetUnit: "SESSION", placeText: "go vap" }, fallback: "same" },
  { id: "02-no-accents-under-per-session-range-days", message: "tim pt tang co ngan sach duoi 800k moi buoi, tap T2-T6",
    llm: { ...NONE, goal: q("MUSCLE_GAIN", "tang co"), days: q(["T2", "T3", "T4", "T5", "T6"], "T2-T6"), budget: budget(null, 800000, "SESSION", "duoi 800k moi buoi") },
    expected: { goal: "MUSCLE_GAIN", days: [1, 2, 3, 4, 5], budgetVnd: 800_000, budgetUnit: "SESSION" },
    fallback: { goal: "MUSCLE_GAIN", days: [1, 5], budgetVnd: 800_000, budgetUnit: "SESSION" }, fallbackWhy: "regex đọc 'T2-T6' là danh sách 2 ngày (T2, T6), không phải khoảng" },
  { id: "03-weekend-minutes", message: "Mình muốn tăng cơ, tập cuối tuần, khoảng 90 phút mỗi buổi",
    llm: { ...NONE, goal: q("MUSCLE_GAIN", "tăng cơ"), days: q(["T7", "CN"], "cuối tuần"), sessionMinutes: q(90, "90 phút") },
    expected: { goal: "MUSCLE_GAIN", days: [6, 7], sessionMinutes: 90 }, fallback: { goal: "MUSCLE_GAIN", sessionMinutes: 90 }, fallbackWhy: "regex không hiểu 'cuối tuần'" },
  { id: "04-online-package", message: "tìm PT online giảm cân, ngân sách 3 triệu cả khóa",
    llm: { ...NONE, goal: q("WEIGHT_LOSS", "giảm cân"), mode: q("ONLINE", "online"), budget: budget(null, 3000000, "PACKAGE", "3 triệu cả khóa") },
    expected: { goal: "WEIGHT_LOSS", mode: "ONLINE", budgetVnd: 3_000_000, budgetUnit: "PACKAGE" }, fallback: "same" },
  { id: "05-near-home-slash-session", message: "cần PT gần nhà, giá khoảng 1tr/buổi",
    llm: { ...NONE, mode: q("OFFLINE", "gần nhà"), budget: budget(null, 1000000, "SESSION", "1tr/buổi") },
    expected: { mode: "OFFLINE", budgetVnd: 1_000_000, budgetUnit: "SESSION" }, fallback: "same" },
  { id: "06-abbrev-district-polite-tail", message: "Tim PT o Q.7 giup minh nhe, tap thu 3 thu 5",
    llm: { ...NONE, days: q(["T3", "T5"], "thu 3 thu 5"), place: q("Q.7", "Q.7") },
    expected: { days: [2, 4], placeText: "q 7" }, fallback: "same" },
  { id: "07-thu-duc-decimal-million-shorthand", message: "tìm huấn luyện viên ở Thủ Đức, tăng cơ, 2tr5",
    llm: { ...NONE, goal: q("MUSCLE_GAIN", "tăng cơ"), budget: budget(null, 2500000, "UNSPECIFIED", "2tr5"), place: q("Thủ Đức", "Thủ Đức") },
    expected: { goal: "MUSCLE_GAIN", budgetVnd: 2_500_000, budgetUnit: "PACKAGE", placeText: "thu duc" }, fallback: "same" },
  { id: "08-days-spelled-out", message: "PT giảm mỡ, tối đa 600k một buổi, tập thứ hai thứ tư thứ sáu",
    llm: { ...NONE, goal: q("WEIGHT_LOSS", "giảm mỡ"), days: q(["T2", "T4", "T6"], "thứ hai thứ tư thứ sáu"), budget: budget(null, 600000, "SESSION", "600k một buổi") },
    expected: { goal: "WEIGHT_LOSS", days: [1, 3, 5], budgetVnd: 600_000, budgetUnit: "SESSION" }, fallback: "same" },
  { id: "09-package-million-minutes", message: "tôi cần PT, ngân sách khoảng 5 triệu, tập 60 phút",
    llm: { ...NONE, sessionMinutes: q(60, "60 phút"), budget: budget(null, 5000000, "UNSPECIFIED", "5 triệu") },
    expected: { sessionMinutes: 60, budgetVnd: 5_000_000, budgetUnit: "PACKAGE" }, fallback: "same" },
  { id: "10-no-limit", message: "Tìm PT tăng cơ, ngân sách không giới hạn",
    llm: { ...NONE, goal: q("MUSCLE_GAIN", "tăng cơ") }, expected: { goal: "MUSCLE_GAIN" }, fallback: "same" },
  { id: "11-nothing-stated", message: "tìm pt cho tôi với",
    llm: { ...NONE }, expected: {}, fallback: "same" },
  { id: "12-range-no-first-unit-online", message: "PT online 500-800k/buổi",
    llm: { ...NONE, mode: q("ONLINE", "online"), budget: budget(500000, 800000, "SESSION", "500-800k/buổi") },
    expected: { mode: "ONLINE", budgetVnd: 800_000, budgetUnit: "SESSION" }, fallback: "same" },
  { id: "13-gym-place-per-month", message: "Muốn tập với PT tại phòng gym ở Gò Vấp, 1,5 triệu một tháng",
    llm: { ...NONE, mode: q("OFFLINE", "tại phòng gym"), budget: budget(null, 1500000, "PACKAGE", "1,5 triệu một tháng"), place: q("Gò Vấp", "Gò Vấp") },
    expected: { mode: "OFFLINE", budgetVnd: 1_500_000, budgetUnit: "PACKAGE", placeText: "go vap" }, fallback: "same" },
  { id: "14-days-list-with-sunday", message: "tìm pt giảm mỡ thứ 2, 4, 6 hoặc cn",
    llm: { ...NONE, goal: q("WEIGHT_LOSS", "giảm mỡ"), days: q(["T2", "T4", "T6", "CN"], "thứ 2, 4, 6 hoặc cn") },
    expected: { goal: "WEIGHT_LOSS", days: [1, 3, 5, 7] }, fallback: "same" },
  { id: "15-hours", message: "Tìm PT giảm mỡ cho mình tập 1 tiếng mỗi buổi",
    llm: { ...NONE, goal: q("WEIGHT_LOSS", "giảm mỡ"), sessionMinutes: q(60, "1 tiếng") },
    expected: { goal: "WEIGHT_LOSS", sessionMinutes: 60 }, fallback: { goal: "WEIGHT_LOSS" }, fallbackWhy: "regex chỉ đọc số phút, không đọc 'tiếng'" },
  { id: "16-per-month-t-days", message: "tim pt tang co 3tr/thang, T3 T5 T7",
    llm: { ...NONE, goal: q("MUSCLE_GAIN", "tang co"), days: q(["T3", "T5", "T7"], "T3 T5 T7"), budget: budget(null, 3000000, "PACKAGE", "3tr/thang") },
    expected: { goal: "MUSCLE_GAIN", days: [2, 4, 6], budgetVnd: 3_000_000, budgetUnit: "PACKAGE" }, fallback: "same" },
  { id: "17-nghin-per-session-district", message: "Em cần PT giảm cân ở Bình Thạnh, tập tối thứ 2 thứ 4, ngân sách 700 nghìn/buổi",
    llm: { ...NONE, goal: q("WEIGHT_LOSS", "giảm cân"), days: q(["T2", "T4"], "thứ 2 thứ 4"), budget: budget(null, 700000, "SESSION", "700 nghìn/buổi"), place: q("Bình Thạnh", "Bình Thạnh") },
    expected: { goal: "WEIGHT_LOSS", days: [1, 3], budgetVnd: 700_000, budgetUnit: "SESSION", placeText: "binh thanh" }, fallback: "same" },
  { id: "18-spoken-amount", message: "mình muốn tìm PT, tầm một triệu rưỡi",
    llm: { ...NONE, budget: budget(null, 1500000, "UNSPECIFIED", "một triệu rưỡi") },
    expected: { budgetVnd: 1_500_000, budgetUnit: "PACKAGE" }, fallback: {}, fallbackWhy: "regex không đọc số tiền viết bằng chữ" },
  { id: "19-small-amount-heuristic", message: "Tìm PT cho người mới tập, giảm mỡ, 300k",
    llm: { ...NONE, goal: q("WEIGHT_LOSS", "giảm mỡ"), budget: budget(null, 300000, "UNSPECIFIED", "300k") },
    expected: { goal: "WEIGHT_LOSS", budgetVnd: 300_000, budgetUnit: "SESSION" }, fallback: "same" },
  { id: "20-big-amount-heuristic", message: "Tìm PT tăng cơ, 12 triệu",
    llm: { ...NONE, goal: q("MUSCLE_GAIN", "tăng cơ"), budget: budget(null, 12000000, "UNSPECIFIED", "12 triệu") },
    expected: { goal: "MUSCLE_GAIN", budgetVnd: 12_000_000, budgetUnit: "PACKAGE" }, fallback: "same" },
  { id: "21-city-online", message: "tìm PT ở Hồ Chí Minh tập online",
    llm: { ...NONE, mode: q("ONLINE", "online"), place: q("Hồ Chí Minh", "Hồ Chí Minh") },
    expected: { mode: "ONLINE", placeText: "ho chi minh" }, fallback: "same" },
  { id: "22-hyphen-list-spoken-shorthand", message: "tìm PT giảm mỡ T2-T4-T6, dưới 1tr2 một buổi",
    llm: { ...NONE, goal: q("WEIGHT_LOSS", "giảm mỡ"), days: q(["T2", "T4", "T6"], "T2-T4-T6"), budget: budget(null, 1200000, "SESSION", "1tr2 một buổi") },
    expected: { goal: "WEIGHT_LOSS", days: [1, 3, 5], budgetVnd: 1_200_000, budgetUnit: "SESSION" }, fallback: "same" },
  { id: "23-count-after-million", message: "Tìm PT giảm mỡ tập 5 buổi một tuần, 4 triệu 8 buổi",
    llm: { ...NONE, goal: q("WEIGHT_LOSS", "giảm mỡ"), budget: budget(null, 4000000, "PACKAGE", "4 triệu") },
    expected: { goal: "WEIGHT_LOSS", budgetVnd: 4_000_000, budgetUnit: "PACKAGE" }, fallback: { goal: "WEIGHT_LOSS", budgetVnd: 4_000_000, budgetUnit: "PACKAGE" } },
  { id: "24-profile-noise", message: "Mình 25 tuổi, nặng 70 kg, muốn giảm mỡ, tìm PT giá 2 triệu",
    llm: { ...NONE, goal: q("WEIGHT_LOSS", "giảm mỡ"), budget: budget(null, 2000000, "UNSPECIFIED", "2 triệu") },
    expected: { goal: "WEIGHT_LOSS", budgetVnd: 2_000_000, budgetUnit: "PACKAGE" }, fallback: "same" },
  { id: "25-range-den-offline-place", message: "tìm pt tập trực tiếp gần Gò Vấp từ 500k đến 1 triệu",
    llm: { ...NONE, mode: q("OFFLINE", "trực tiếp"), budget: budget(500000, 1000000, "UNSPECIFIED", "500k đến 1 triệu"), place: q("Gò Vấp", "Gò Vấp") },
    expected: { mode: "OFFLINE", budgetVnd: 1_000_000, budgetUnit: "SESSION", placeText: "go vap" }, fallback: "same" },
  { id: "26-any-day", message: "tìm pt, tuần nào cũng được, giảm mỡ, 6 triệu cả gói, 45 phút",
    llm: { ...NONE, goal: q("WEIGHT_LOSS", "giảm mỡ"), sessionMinutes: q(45, "45 phút"), budget: budget(null, 6000000, "PACKAGE", "6 triệu cả gói") },
    expected: { goal: "WEIGHT_LOSS", sessionMinutes: 45, budgetVnd: 6_000_000, budgetUnit: "PACKAGE" }, fallback: "same" },
  { id: "27-no-accents-all", message: "tim pt giam mo, ngan sach 2tr, tap thu 2 thu 4, online",
    llm: { ...NONE, goal: q("WEIGHT_LOSS", "giam mo"), days: q(["T2", "T4"], "thu 2 thu 4"), mode: q("ONLINE", "online"), budget: budget(null, 2000000, "UNSPECIFIED", "2tr") },
    expected: { goal: "WEIGHT_LOSS", days: [1, 3], mode: "ONLINE", budgetVnd: 2_000_000, budgetUnit: "PACKAGE" }, fallback: "same" },
  { id: "28-generic-places-are-not-places", message: "Tìm PT ở gym gần nhà, 400k",
    llm: { ...NONE, mode: q("OFFLINE", "gần nhà"), budget: budget(null, 400000, "UNSPECIFIED", "400k") },
    expected: { mode: "OFFLINE", budgetVnd: 400_000, budgetUnit: "SESSION" }, fallback: "same" },
  { id: "29-district-number-weekend", message: "PT nữ giảm mỡ ở Quận 3, 2 triệu một tháng, thứ 7 chủ nhật",
    llm: { ...NONE, goal: q("WEIGHT_LOSS", "giảm mỡ"), days: q(["T7", "CN"], "thứ 7 chủ nhật"), budget: budget(null, 2000000, "PACKAGE", "2 triệu một tháng"), place: q("Quận 3", "Quận 3") },
    expected: { goal: "WEIGHT_LOSS", days: [6, 7], budgetVnd: 2_000_000, budgetUnit: "PACKAGE", placeText: "quan 3" }, fallback: "same" },
  { id: "30-floor-only-is-not-a-cap", message: "tìm PT tăng cơ giá trên 2 triệu cũng được",
    llm: { ...NONE, goal: q("MUSCLE_GAIN", "tăng cơ"), budget: budget(2000000, null, "UNSPECIFIED", "trên 2 triệu") },
    expected: { goal: "MUSCLE_GAIN" }, fallback: { goal: "MUSCLE_GAIN", budgetVnd: 2_000_000, budgetUnit: "PACKAGE" }, fallbackWhy: "regex đọc 'trên 2 triệu' là trần 2 triệu (sai ý: đó là mức sàn)" },
];
