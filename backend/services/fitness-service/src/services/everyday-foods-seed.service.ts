/**
 * Catalog món ăn hằng ngày được tuyển chọn cho thực đơn AI (src/data/everyday_foods.vi.json).
 *
 * Vì sao: test/ai-quality-eval (2026-11-08, chấm bởi một giám khảo khác họ model) thấy các plan AI dựng từ lát USDA thô
 * ("Apples, dehydrated", "Wagyu seam fat, raw", "Puddings, dry mix") — mọi bất biến macro đều qua, nhưng món ăn không
 * phải thứ người ta ăn. Mỗi mục ghim MỘT dòng `Food` USDA có sẵn theo fdcId và chỉ thêm tên hiển thị tiếng Việt của nó
 * thành một `FoodAlias` (language "vi", source "everyday_curated") cùng một mức khẩu phần tối đa thực tế cho mỗi bữa. Không
 * có con số dinh dưỡng nào được ghi: macro vẫn là của dòng USDA. `/internal/foods/for-ai-nutrition` trả các dòng này và
 * ai-service ưu tiên chúng.
 *
 * Idempotent: chạy lại không tạo gì mới; các alias tuyển chọn không còn trong file bị xóa (các nguồn alias khác không bao giờ
 * bị đụng). fdcId không có trong database được báo, không bao giờ bịa.
 *
 * Một cách cài, hai điểm vào: prisma/seed_everyday_foods.ts (CLI, DB cục bộ) và Lambda jobs của fitness
 * (`{ "job": "seed-everyday-foods" }`, đường duy nhất vào Aurora bên trong VPC). Dữ liệu nằm dưới src/ để build
 * đưa nó vào dist/ — artifact Lambda không có thư mục prisma/.
 */
import type { PrismaClient } from "../generated/prisma";
import { normalizeVietnamese } from "../utils/normalizeVietnamese";
import catalog from "../data/everyday_foods.vi.json";

export const EVERYDAY_ALIAS_SOURCE = "everyday_curated";

export interface EverydayFood { vi: string; fdcId: number; group: string; maxG?: number }

export interface EverydayFoodsSeedResult {
  total: number;
  found: number;
  created: number;
  unchanged: number;
  /** các alias cùng nghĩa có sẵn (từ importer khác) được tiếp quản làm tên hiển thị tuyển chọn */
  adopted: number;
  removedStale: number;
  portionCapsSet: number;
  missingFdcIds: number[];
}

export function everydayFoodsCatalog(): EverydayFood[] {
  return (catalog as { foods: EverydayFood[] }).foods;
}

export async function seedEverydayFoods(prisma: PrismaClient, foods: EverydayFood[] = everydayFoodsCatalog()): Promise<EverydayFoodsSeedResult> {
  const byFdc = new Map(foods.map((f) => [f.fdcId, f]));
  if (byFdc.size !== foods.length) throw new Error("duplicate fdcId in everyday_foods.vi.json");
  const rows = await prisma.food.findMany({ where: { fdcId: { in: [...byFdc.keys()] } }, select: { id: true, fdcId: true, realisticServingMaxG: true } });
  const missingFdcIds = [...byFdc.keys()].filter((id) => !rows.some((r) => r.fdcId === id));

  let created = 0, unchanged = 0, adopted = 0, portionCapsSet = 0;
  const keep = new Set<string>();
  for (const food of rows) {
    const entry = byFdc.get(food.fdcId!)!;
    // Khẩu phần thực tế mỗi bữa (gram) chỉ cho các dòng tuyển chọn này — cột Food mà bộ dựng bữa của AI đã đọc
    // (realisticServingCapG); thiếu nó thì cơm/mì bị kẹp ở mức chung 250 g và một ngày 2370 kcal không đạt được
    // từ món hằng ngày, còn vai trò chất béo bị lấp bằng 150 g bơ mỗi bữa.
    if (entry.maxG && food.realisticServingMaxG !== entry.maxG) {
      await prisma.food.update({ where: { id: food.id }, data: { realisticServingMaxG: entry.maxG } });
      portionCapsSet++;
    }
    keep.add(`${food.id}|${entry.vi}`);
    const aliasNormalized = normalizeVietnamese(entry.vi);
    // Một alias cho cùng món, bằng nhau sau chuẩn hóa, có thể đã tồn tại từ importer khác (DB AWS có các dòng
    // food_aliases.vi.json; 2026-11-09 lần chạy AWS đầu tiên chết ở khóa unique (food_id, alias_normalized, language)).
    // Tiếp quản dòng đó làm tên hiển thị tuyển chọn thay vì chèn bản trùng; một alias khớp chính xác từ nguồn khác cũng
    // được tiếp quản, nếu không món đó sẽ không bao giờ được đánh dấu là đã tuyển chọn.
    const existing = await prisma.foodAlias.findFirst({ where: { foodId: food.id, language: "vi", OR: [{ alias: entry.vi }, { aliasNormalized }] } });
    if (existing) {
      if (existing.source === EVERYDAY_ALIAS_SOURCE && existing.alias === entry.vi) { unchanged++; continue; }
      await prisma.foodAlias.update({ where: { id: existing.id }, data: { alias: entry.vi, aliasNormalized, source: EVERYDAY_ALIAS_SOURCE } });
      adopted++;
      continue;
    }
    await prisma.foodAlias.create({ data: { foodId: food.id, alias: entry.vi, aliasNormalized, language: "vi", source: EVERYDAY_ALIAS_SOURCE } });
    created++;
  }
  const stale = (await prisma.foodAlias.findMany({ where: { source: EVERYDAY_ALIAS_SOURCE }, select: { id: true, foodId: true, alias: true } }))
    .filter((a) => !keep.has(`${a.foodId}|${a.alias}`));
  if (stale.length) await prisma.foodAlias.deleteMany({ where: { id: { in: stale.map((a) => a.id) } } });

  return { total: foods.length, found: rows.length, created, unchanged, adopted, removedStale: stale.length, portionCapsSet, missingFdcIds };
}
