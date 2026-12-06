import {
  PROTEIN_QUERIES,
  CARB_QUERIES,
  VEGETARIAN_QUERIES,
  firstUsableFood,
  usableFoodCandidates,
  macrosForQuantity,
  type BudgetLevel,
  type FoodSuggestionItem,
} from "./nutrition-food-suggestion.engine";
import { orderByRegionPriority, REGION_PREP_STYLE_VI, type VietnameseRegion } from "../config/vietnamese-region-food.config";

import { foodDisplayName } from "../utils/localizeFood";
/**
 * AI Nutrition Cycle Engine (Gymini) — các biến thể Smart Substitute (spec §XIV,
 * Production Hardening report §16 "các biến thể Smart Substitute còn lại").
 * `buildFoodSuggestions` (nutrition-food-suggestion.engine.ts) trả lời "tôi nên ăn gì";
 * hàm này trả lời "tôi không muốn/không thể ăn món CỤ THỂ NÀY — thay bằng gì được".
 * Cùng thiết kế tất định, không LLM, chỉ dùng catalog Food (spec §L) — một yêu cầu thay
 * món không bao giờ được kích hoạt lời gọi AI chỉ để đổi một nguyên liệu.
 *
 * Bốn chế độ:
 *   REPLACE        — món khác, cùng vai trò (protein/carb), cùng bậc ngân sách,
 *                     khối lượng tương đương calo.
 *   CHEAPER        — cùng vai trò, ép về pool ngân sách LOW bất kể thiết lập ngân sách
 *                     của người dùng (một yêu cầu "tôi muốn món rẻ" tường minh ghi đè mặc định).
 *   HIGHER_PROTEIN — cùng vai trò, nhưng chỉ đưa ra cho món vai trò PROTEIN (xem
 *                     inferRole bên dưới): ứng viên có protein trên 100g CAO HƠN hẳn món hiện
 *                     tại, ở cùng ngân sách calo.
 *   VEGETARIAN     — cùng vai trò, giới hạn trong pool ăn chay/thuần chay
 *                     (LACTO_OVO gồm trứng, VEGAN loại nó) — chỉ đưa ra cho món vai trò
 *                     PROTEIN; món vai trò CARB (cơm, khoai...) vốn đã chay mặc định.
 *
 * Vùng miền (tùy chọn) sắp xếp lại pool nào áp dụng theo ưu tiên vùng của người dùng và
 * thêm một ghi chú cách nấu ngắn, trung thực — xem vietnamese-region-food.config.ts về
 * nghiên cứu làm nền và chính xác nó khẳng định/không khẳng định gì về số dinh dưỡng.
 */

export type SubstituteMode = "REPLACE" | "CHEAPER" | "HIGHER_PROTEIN" | "VEGETARIAN";
export type FoodRole = "PROTEIN" | "CARB";

export interface SubstituteRequest {
  currentFoodId?: string | null;
  currentFoodName: string;
  currentQuantityG: number;
  currentCalories: number;
  currentProtein: number;
  mode: SubstituteMode;
  budgetLevel: BudgetLevel;
  region?: VietnameseRegion | null;
  vegetarianMode?: "LACTO_OVO" | "VEGAN" | null;
  /** Hành động agent AI-coach (2026-09-07, docs/agentic-fitness/01_NUTRITION_
     * AGENT_TOOLS_PLAN.md) — khi đặt, caller nêu một món thay thế CỤ THỂ ("tôi muốn ăn
     * cá hồi thay ức gà" — cá hồi, không phải "một lựa chọn khác"), khác mọi chế độ ở trên vốn
     * chọn CHO người dùng từ một pool đã tuyển. Bỏ qua hẳn việc tìm pool và xác định chính
     * món đó theo tên — vẫn qua cùng tìm kiếm catalog có alias tiếng Việt
     * (foodRepository.searchByName qua firstUsableFood) và cùng phép tính khối lượng tương
     * đương calo bên dưới, nên kết quả đáng tin như một kết quả chọn từ pool; chỉ việc CHỌN
     * ứng viên khác. `mode` vẫn được ghi trên kết quả để audit/giải thích nhưng không còn
     * quyết định pool nào được tìm khi đặt field này. */
  desiredFoodName?: string | null;
}

export interface SubstituteResult {
  role: FoodRole;
  mode: SubstituteMode;
  candidates: FoodSuggestionItem[];
  note: string;
}

const NOT_APPLICABLE_NOTES: Record<string, string> = {
  "CARB.HIGHER_PROTEIN":
    "Món này thuộc nhóm tinh bột (carb) — Gymini không đề xuất \"nhiều đạm hơn\" cho nhóm này, hãy thử đổi món ở phần protein của bữa ăn.",
  "CARB.VEGETARIAN":
    "Món này thuộc nhóm tinh bột (carb), đã là món chay sẵn — không cần đổi.",
};

/** Vai trò protein nếu riêng protein đã chiếm một phần đáng kể calo của món —
 * không thì coi là vai trò carb. Catalog này không có phân loại nhóm thực phẩm (xem ghi chú
 * của food.repository.ts), nên vai trò luôn suy từ macro của chính món, không bao giờ là
 * field được lưu.
 *
 * Ngưỡng là 20%, không phải quy tắc "30% = món giàu protein" thường gặp hơn — tìm ra qua
 * kiểm chứng E2E thật trên catalog đã seed: một mục "Fish, catfish, NFS" thường (255kcal/
 * 13.5g protein trên 100g, cách chế biến béo hơn tilapia chẳng hạn) nằm ở 21%, và là một
 * trong các món REGION_PROTEIN_PRIORITY của tính năng này (cá basa, protein ưu tiên của
 * Miền Nam) — ở 30% nó đã bị phân loại nhầm là món vai trò CARB, nên "cá basa" của một
 * người dùng thật sẽ nhận "không đổi món chay/nhiều đạm hơn cho nhóm tinh bột" thay vì một
 * câu trả lời thật. 20% vẫn tách rõ mọi món vai trò carb thật đã kiểm (cơm ~8%, khoai tây
 * ~6%, khoai lang ~6%) với biên rộng, nên không chỉ đuổi theo một dòng cá. */
export function inferFoodRole(currentCalories: number, currentProtein: number): FoodRole {
  if (currentCalories <= 0) return currentProtein > 0 ? "PROTEIN" : "CARB";
  const proteinCalorieShare = (currentProtein * 4) / currentCalories;
  return proteinCalorieShare >= 0.2 ? "PROTEIN" : "CARB";
}

function poolForProteinMode(req: SubstituteRequest): string[] {
  if (req.mode === "CHEAPER") return PROTEIN_QUERIES.LOW;
  if (req.mode === "VEGETARIAN") return [...VEGETARIAN_QUERIES[req.vegetarianMode ?? "LACTO_OVO"]];
  return PROTEIN_QUERIES[req.budgetLevel] ?? PROTEIN_QUERIES.NORMAL;
}

function poolForCarbMode(req: SubstituteRequest): string[] {
  if (req.mode === "CHEAPER") return CARB_QUERIES.LOW;
  return CARB_QUERIES[req.budgetLevel] ?? CARB_QUERIES.NORMAL;
}

function buildNote(region: VietnameseRegion | null | undefined): string {
  const base = "Lượng gợi ý đã quy đổi để giữ nguyên tổng calo của món cũ.";
  return region ? `${base} Gợi ý ${REGION_PREP_STYLE_VI[region]}.` : base;
}

/** Xác định tối đa `limit` ứng viên riêng biệt, dùng được từ một pool truy vấn,
 * loại món hiện tại (theo id, rơi về theo tên khi không biết id — vd một món NutritionLog
 * văn bản tự do chưa từng khớp một Food thật). */
async function resolveDistinctCandidates(
  queries: string[],
  excludeFoodId: string | null | undefined,
  excludeFoodName: string,
  limit: number,
): Promise<any[]> {
  const excludeIds = new Set<string>(excludeFoodId ? [excludeFoodId] : []);
  const results: any[] = [];
  for (const query of queries) {
    if (results.length >= limit) break;
    const food = await firstUsableFood(query, excludeIds);
    if (!food) continue;
    if (sameFoodName(food, excludeFoodName)) continue;
    excludeIds.add(food.id);
    results.push(food);
  }
  return results;
}

async function findHigherProteinCandidates(
  req: SubstituteRequest,
  queries: string[],
  limit: number,
): Promise<any[]> {
  const currentProteinPer100g =
    req.currentQuantityG > 0 ? (req.currentProtein / req.currentQuantityG) * 100 : req.currentProtein;
  const excludeIds = new Set<string>(req.currentFoodId ? [req.currentFoodId] : []);
  const pool: any[] = [];
  for (const query of queries) {
    const candidates = await usableFoodCandidates(query);
    for (const food of candidates) {
      if (excludeIds.has(food.id)) continue;
      if (sameFoodName(food, req.currentFoodName)) continue;
      if ((food.protein ?? 0) <= currentProteinPer100g) continue; // must be a genuine improvement
      pool.push(food);
      excludeIds.add(food.id);
    }
  }
  pool.sort((a, b) => (b.protein ?? 0) - (a.protein ?? 0));
  return pool.slice(0, limit);
}

/** The same food, by its English (USDA) or Vietnamese display name. */
function sameFoodName(food: { name?: string | null; nameVi?: string | null }, other: string): boolean {
  const o = other.trim().toLowerCase();
  return Boolean(o) && (food.name?.trim().toLowerCase() === o || food.nameVi?.trim().toLowerCase() === o);
}

const MAX_CANDIDATES = 3;

export async function findFoodSubstitute(req: SubstituteRequest): Promise<SubstituteResult> {
  const role = inferFoodRole(req.currentCalories, req.currentProtein);

  if (req.desiredFoodName) {
    const excludeIds = new Set<string>(req.currentFoodId ? [req.currentFoodId] : []);
    const food = await firstUsableFood(req.desiredFoodName, excludeIds);
    if (!food) {
      return {
        role,
        mode: req.mode,
        candidates: [],
        note: `Không tìm thấy "${req.desiredFoodName}" trong danh mục món ăn hiện có.`,
      };
    }
    const rawQtyG = food.calories > 0 ? (req.currentCalories / food.calories) * 100 : req.currentQuantityG;
    const maxQtyG = food.realisticServingMaxG ?? 300;
    const quantityG = Math.max(20, Math.min(Math.round(rawQtyG / 10) * 10, maxQtyG));
    return {
      role,
      mode: req.mode,
      candidates: [{ foodId: food.id, foodName: foodDisplayName(food), quantityG, ...macrosForQuantity(food, quantityG) }],
      note: buildNote(req.region),
    };
  }

  if (role === "CARB" && (req.mode === "HIGHER_PROTEIN" || req.mode === "VEGETARIAN")) {
    return { role, mode: req.mode, candidates: [], note: NOT_APPLICABLE_NOTES[`CARB.${req.mode}`] };
  }

  let foods: any[];
  if (req.mode === "HIGHER_PROTEIN") {
    const basePool = PROTEIN_QUERIES[req.budgetLevel] ?? PROTEIN_QUERIES.NORMAL;
    foods = await findHigherProteinCandidates(req, orderByRegionPriority(basePool, req.region), MAX_CANDIDATES);
    if (foods.length === 0) {
      return {
        role,
        mode: req.mode,
        candidates: [],
        note: "Không tìm được món nào giàu đạm hơn trong danh mục hiện có — món hiện tại đã ở mức đạm khá tốt.",
      };
    }
  } else {
    const rawPool = role === "PROTEIN" ? poolForProteinMode(req) : poolForCarbMode(req);
    const pool = orderByRegionPriority(rawPool, req.region);
    foods = await resolveDistinctCandidates(pool, req.currentFoodId, req.currentFoodName, MAX_CANDIDATES);
  }

  const candidates: FoodSuggestionItem[] = foods.map((food) => {
    // Thay món tương đương calo: giữ tổng calo của bữa gần như ổn định khi thay một
    // món, cùng nguyên tắc mà buildFoodSuggestions dùng cho các món của nó — không bao giờ
    // một mặc định cố định 100g sẽ lặng lẽ đổi tổng của bữa.
    const rawQtyG = food.calories > 0 ? (req.currentCalories / food.calories) * 100 : req.currentQuantityG;
    const maxQtyG = food.realisticServingMaxG ?? 300;
    const quantityG = Math.max(20, Math.min(Math.round(rawQtyG / 10) * 10, maxQtyG));
    return {
      foodId: food.id,
      foodName: foodDisplayName(food),
      quantityG,
      ...macrosForQuantity(food, quantityG),
    };
  });

  return { role, mode: req.mode, candidates, note: buildNote(req.region) };
}
