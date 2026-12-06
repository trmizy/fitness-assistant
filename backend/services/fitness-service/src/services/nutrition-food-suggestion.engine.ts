import { foodRepository } from "../repositories/food.repository";
import {
  orderByRegionPriority,
  REGION_PREP_STYLE_VI,
  type VietnameseRegion,
} from "../config/vietnamese-region-food.config";

import { foodDisplayName } from "../utils/localizeFood";
/**
 * AI Nutrition Cycle Engine (Gymini) — spec §XII (UX thực phẩm trước: đổi macro còn lại thành
 * món ăn thật, không chỉ là con số) và §XIII (ưu tiên món Việt giá thấp). Tất định — không gọi
 * LLM (spec §L: người mới mở dashboard Dinh dưỡng không bao giờ được kích hoạt một lần gọi
 * LLM chỉ để xem "ăn gì tiếp").
 *
 * Dùng lại catalog `Food` sẵn có + lớp alias tiếng Việt đã tuyển chọn
 * (prisma/data/food_aliases.vi.json — đã xác nhận phủ mọi từ dùng bên dưới) qua
 * foodRepository.searchByName, thay vì một CSDL thực phẩm mới hay số dinh dưỡng hard-code.
 *
 * Cá nhân hóa vùng miền (bước tiếp của Smart Substitute) sắp xếp lại CHÍNH các pool đã chặn
 * theo ngân sách này theo vùng của người dùng (xem vietnamese-region-food.config.ts) — không
 * bao giờ vượt bậc ngân sách, chỉ đổi lựa chọn rẻ nào đứng đầu.
 */

export type BudgetLevel = "LOW" | "NORMAL" | "FLEXIBLE";

// Các món Việt chủ lực phổ biến, rẻ, dễ kiếm cho LOW; NORMAL/FLEXIBLE thêm dần các
// lựa chọn đắt hơn (cá hồi, bò, tôm) theo quy tắc tường minh của spec §XIII "không mặc
// định recommend salmon/avocado/whey" cho ngân sách LOW.
export const PROTEIN_QUERIES: Record<BudgetLevel, string[]> = {
  LOW: ["trứng", "đậu hũ", "ức gà", "thịt heo nạc", "cá basa"],
  NORMAL: ["ức gà", "trứng", "thịt heo nạc", "cá basa", "đậu hũ"],
  FLEXIBLE: ["ức gà", "cá hồi", "thịt bò nạc", "tôm", "trứng"],
};
export const CARB_QUERIES: Record<BudgetLevel, string[]> = {
  LOW: ["cơm trắng", "khoai lang", "khoai tây"],
  NORMAL: ["cơm trắng", "khoai lang", "yến mạch"],
  FLEXIBLE: ["cơm gạo lứt", "yến mạch", "khoai lang"],
};
// Pool "chay" (vegetarian/vegan) của Smart Substitute — lacto-ovo gồm các món có
// trứng/sữa, vegan loại hẳn chúng. Cùng catalog, không có nguồn dữ liệu mới: mọi từ ở đây
// đã có trong food_aliases.vi.json.
export const VEGETARIAN_QUERIES = {
  LACTO_OVO: ["đậu hũ", "trứng", "đậu đen", "đậu xanh", "nấm", "đậu nành"],
  VEGAN: ["đậu hũ", "đậu đen", "đậu xanh", "nấm", "đậu nành", "đậu lăng"],
} as const;
const VEG_LABEL = "rau xanh tùy thích (rau muống, cải, bông cải xanh...)";

const MAX_OPTIONS = 3;
const DEFAULT_REALISTIC_MAX_G = 300;
const MIN_ITEM_QUANTITY_G = 30;

/** "Ăn chay (có trứng/sữa)" / "Thuần chay" từ UserProfile.dietaryPreference
 * (danh sách lựa chọn của ProfilePage.tsx) — so khớp chuỗi con, phân biệt hoa thường/dấu
 * nhưng chịu được đúng hai nhãn đã có trên production. */
export function dietaryPreferenceToVegetarianMode(
  dietaryPreference: string | null | undefined,
): "LACTO_OVO" | "VEGAN" | null {
  if (!dietaryPreference) return null;
  const v = dietaryPreference.toLowerCase();
  if (v.includes("thuần chay")) return "VEGAN";
  if (v.includes("chay")) return "LACTO_OVO";
  return null;
}

export interface FoodSuggestionItem {
  foodId: string;
  foodName: string;
  quantityG: number;
  calories: number;
  protein: number;
  carbs: number;
  fat: number;
}

export interface FoodSuggestionOption {
  label: string;
  items: FoodSuggestionItem[];
  sideNote: string;
  totalCalories: number;
  totalProtein: number;
  totalCarbs: number;
  totalFat: number;
}

function roundTo(value: number, step: number): number {
  return Math.round(value / step) * step;
}

// Tìm ra khi seed dữ liệu USDA thật lần đầu ở môi trường này (2026-09-07): thứ tự
// bảng chữ cái thuần của `searchByName` thường đưa một món có thương hiệu của nhà hàng
// hay một món thức ăn trẻ em lên trước nguyên liệu chung thông thường — vd "cá basa"
// (catfish) theo bảng chữ cái dẫn đầu bằng "CRACKER BARREL, farm raised catfish platter"
// trước mọi dòng "Fish, catfish, ..." thường, và "trứng" (egg) bằng "Babyfood, cereal,
// egg yolks and bacon, junior". Cả hai đều không phải gợi ý hợp lý cho "một quả trứng"
// hay "một miếng cá". Quy ước đặt tên của chính USDA làm cả hai nhận diện được đáng tin:
// món có thương hiệu là IN HOA toàn bộ trước dấu phẩy đầu tiên, thức ăn trẻ em bắt đầu
// bằng "Baby"/"Babyfood". Các món hỗn hợp chỉ CHỨA nguyên liệu truy vấn (không phải danh
// mục chính) cũng thường dài — "Beef, tofu, and vegetables excluding carrots, ..." cho
// "đậu hũ" — nên trong những gì còn lại sau hai phép loại, tên NGẮN NHẤT được ưu tiên,
// thực tế đáng tin là mục nguyên liệu đơn thông thường.
function isBrandedOrInfantFood(name: string): boolean {
  if (/^baby/i.test(name)) return true;
  const firstSegment = (name.split(",")[0] ?? name).trim();
  const hasLowercase = /[a-z]/.test(firstSegment);
  const upperCount = firstSegment.match(/[A-Z]/g)?.length ?? 0;
  // Không có chữ thường nào VÀ ít nhất 2 chữ hoa — quy ước sản phẩm có thương hiệu của
  // USDA ("CRACKER BARREL, ...", "HORMEL ALWAYS TENDER, ..."). Một từ danh mục thường như
  // "Beef"/"Fish"/"Egg" luôn có chữ thường sau chữ hoa đầu, nên không bao giờ bị gắn cờ nhầm.
  return !hasLowercase && upperCount >= 2;
}

function pickBestCandidate(candidates: any[]): any[] {
  const usable = candidates.filter((f) => f.isSupplement !== true && !isBrandedOrInfantFood(f.name ?? ""));
  const pool = usable.length > 0 ? usable : candidates.filter((f) => f.isSupplement !== true);
  return [...pool].sort((a, b) => {
    // Ưu tiên dấu "NFS" (Not Further Specified) của chính USDA — mục đại diện
    // chung tường minh cho danh mục đó — trước khi rơi về tên ngắn nhất thường. Khớp
    // cách xếp hạng giống hệt của prisma/seed_food_aliases.ts, nơi quyết định tối đa
    // 50 dòng nào thậm chí trở thành alias ngay từ đầu.
    const aNfs = /,\s*NFS$/i.test(a.name ?? "") ? 0 : 1;
    const bNfs = /,\s*NFS$/i.test(b.name ?? "") ? 0 : 1;
    if (aNfs !== bNfs) return aNfs - bNfs;
    return (a.name?.length ?? 0) - (b.name?.length ?? 0);
  });
}

// Một từ alias tiếng Việt có thể có tới 50 dòng Food thật liên kết (xem
// MAX_ALIASES_PER_TERM trong seed_food_aliases.ts); lấy ít hơn thế ở đây sẽ cắt cụt pool
// âm thầm TRƯỚC khi phần xếp hạng của chính file này thấy các ứng viên tốt nhất — thứ tự
// bảng chữ cái (orderBy của searchByName) không có lý do gì đặt cái tốt nhất vào N đầu.
const CANDIDATE_FETCH_LIMIT = 100;

export async function firstUsableFood(query: string, exclude?: Set<string>): Promise<any | null> {
  const results = await foodRepository.searchByName(query, CANDIDATE_FETCH_LIMIT);
  const ranked = pickBestCandidate(results);
  return ranked.find((f: any) => !exclude?.has(f.id)) ?? null;
}

/** Mọi ứng viên dùng được cho một truy vấn (loại món có thương hiệu/thức ăn trẻ em,
 * tốt nhất — NFS rồi tên trông như nguyên liệu đơn ngắn nhất — đứng đầu), vd để sắp
 * theo mật độ protein cho phép thay thế "nhiều đạm hơn" — firstUsableFood chỉ trả đúng
 * một kết quả đầu. */
export async function usableFoodCandidates(query: string): Promise<any[]> {
  const results = await foodRepository.searchByName(query, CANDIDATE_FETCH_LIMIT);
  return pickBestCandidate(results);
}

export function macrosForQuantity(food: any, quantityG: number) {
  const factor = quantityG / 100;
  return {
    calories: Math.round((food.calories ?? 0) * factor),
    protein: Math.round((food.protein ?? 0) * factor * 10) / 10,
    carbs: Math.round((food.carbs ?? 0) * factor * 10) / 10,
    fat: Math.round((food.fats ?? 0) * factor * 10) / 10,
  };
}

/**
 * Dựng tối đa MAX_OPTIONS combo món cụ thể phủ xấp xỉ calo/protein còn lại của người dùng
 * trong ngày — không bao giờ chỉ "bạn còn 450 kcal và 35g protein" (spec §XII). Mỗi lựa
 * chọn ghép một nguồn protein với một nguồn carb, định lượng theo mục tiêu còn lại và kẹp
 * về một khẩu phần một bữa thực tế.
 *
 * `region` (tùy chọn, UserProfile.region) sắp xếp lại pool protein theo ưu tiên vùng
 * (xem vietnamese-region-food.config.ts) — không bao giờ đổi những món NÀO đủ điều kiện
 * cho bậc ngân sách, chỉ đổi món rẻ nào đứng đầu, và thêm một ghi chú ngắn về cách chế biến
 * vùng miền.
 * `vegetarianMode` (từ UserProfile.dietaryPreference) thay cả pool protein bằng pool ăn
 * chay/thuần chay khi người dùng đặt vậy — trước đây là dữ liệu chết, engine này chưa từng đọc.
 */
export async function buildFoodSuggestions(
  remainingCalories: number,
  remainingProtein: number,
  budgetLevel: BudgetLevel = "NORMAL",
  region?: VietnameseRegion | null,
  vegetarianMode?: "LACTO_OVO" | "VEGAN" | null,
): Promise<FoodSuggestionOption[]> {
  if (remainingCalories <= 50) return [];

  const basProteinQueries = vegetarianMode
    ? [...VEGETARIAN_QUERIES[vegetarianMode]]
    : PROTEIN_QUERIES[budgetLevel] ?? PROTEIN_QUERIES.NORMAL;
  const proteinQueries = orderByRegionPriority(basProteinQueries, region);
  const carbQueries = CARB_QUERIES[budgetLevel] ?? CARB_QUERIES.NORMAL;
  const includeProteinItem = remainingProtein > 5;

  const options: FoodSuggestionOption[] = [];
  const usedProteinFoodIds = new Set<string>();

  for (let i = 0; i < MAX_OPTIONS && proteinQueries.length > 0; i++) {
    const proteinQuery = proteinQueries[i % proteinQueries.length];
    const carbQuery = carbQueries[i % carbQueries.length];

    const [proteinFood, carbFood] = await Promise.all([
      includeProteinItem ? firstUsableFood(proteinQuery) : Promise.resolve(null),
      firstUsableFood(carbQuery),
    ]);

    if (includeProteinItem && (!proteinFood || usedProteinFoodIds.has(proteinFood.id))) continue;
    if (!carbFood) continue;
    if (proteinFood) usedProteinFoodIds.add(proteinFood.id);

    const items: FoodSuggestionItem[] = [];
    let caloriesUsedByProtein = 0;

    if (proteinFood && proteinFood.protein > 0) {
      const targetProteinG = remainingProtein * 0.85;
      const rawQtyG = (targetProteinG / proteinFood.protein) * 100;
      const maxQtyG = proteinFood.realisticServingMaxG ?? 250;
      const proteinQtyG = roundTo(Math.min(Math.max(rawQtyG, MIN_ITEM_QUANTITY_G), maxQtyG), 10);
      const proteinMacros = macrosForQuantity(proteinFood, proteinQtyG);
      caloriesUsedByProtein = proteinMacros.calories;
      items.push({
        foodId: proteinFood.id,
        foodName: foodDisplayName(proteinFood),
        quantityG: proteinQtyG,
        ...proteinMacros,
      });
    }

    if (carbFood.calories > 0) {
      const remainingCalForCarb = Math.max(0, remainingCalories - caloriesUsedByProtein);
      const rawQtyG = (remainingCalForCarb / carbFood.calories) * 100;
      const maxQtyG = carbFood.realisticServingMaxG ?? DEFAULT_REALISTIC_MAX_G;
      const carbQtyG = roundTo(Math.min(Math.max(rawQtyG, MIN_ITEM_QUANTITY_G), maxQtyG), 10);
      items.push({
        foodId: carbFood.id,
        foodName: foodDisplayName(carbFood),
        quantityG: carbQtyG,
        ...macrosForQuantity(carbFood, carbQtyG),
      });
    }

    if (items.length === 0) continue;

    const totals = items.reduce(
      (acc, item) => ({
        calories: acc.calories + item.calories,
        protein: acc.protein + item.protein,
        carbs: acc.carbs + item.carbs,
        fat: acc.fat + item.fat,
      }),
      { calories: 0, protein: 0, carbs: 0, fat: 0 },
    );

    options.push({
      label: `Phương án ${String.fromCharCode(65 + options.length)}`,
      items,
      sideNote: region ? `${VEG_LABEL} — gợi ý ${REGION_PREP_STYLE_VI[region]}` : VEG_LABEL,
      totalCalories: Math.round(totals.calories),
      totalProtein: Math.round(totals.protein * 10) / 10,
      totalCarbs: Math.round(totals.carbs * 10) / 10,
      totalFat: Math.round(totals.fat * 10) / 10,
    });
  }

  return options;
}
