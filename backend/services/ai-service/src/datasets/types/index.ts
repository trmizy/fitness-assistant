// ─── Authoritativeness levels ────────────────────────────────────────────────

/**
 * authoritative  -> chỉ USDA. Tổng macro (calo, protein, carb, fat)
 *                  từ nguồn này ghi đè mọi nguồn khác.
 * supplementary  -> Open Food Facts, wger, free-exercise-db, ExerciseDB.
 *                  Dùng để làm giàu (thương hiệu, mã vạch, metadata bài tập).
 * analytics_only -> NHANES, Kaggle. Không bao giờ dùng trong câu trả lời dinh dưỡng chạy thật.
 *                  Giới hạn ở phân tích offline / demo / kiểm thử.
 */
export type AuthoritativenessLevel =
  | "authoritative"
  | "supplementary"
  | "analytics_only";

export interface SourceAttribution {
  providerName: string;
  sourceUrl?: string;
  authoritative: boolean;
  level: AuthoritativenessLevel;
}

export interface DatasetProviderMetadata {
  name: string;
  version?: string;
  level: AuthoritativenessLevel;
  enabled: boolean;
  baseUrl?: string;
  licenseNote?: string;
}

// ─── Food / Nutrition ────────────────────────────────────────────────────────

/**
 * Dạng dinh dưỡng chuẩn dùng trong toàn app.
 * Mọi mapper của provider phải tạo ra dạng này.
 * Khi có dữ liệu USDA, bốn trường macro cốt lõi của nó là sự thật duy nhất.
 */
export interface NutritionFacts {
  calories: number | null; // kcal
  proteinG: number | null; // grams
  carbsG: number | null; // grams
  fatG: number | null; // grams
  fiberG?: number | null; // grams (optional enrichment)
  servingSize?: number | null;
  servingUnit?: string | null;
}

export interface FoodSearchItem {
  id: string;
  name: string;
  brand?: string;
  category?: string;
  dataType?: string; // e.g. "Branded", "Foundation", "SR Legacy"
  source: SourceAttribution;
}

export interface FoodDetail extends FoodSearchItem {
  nutrition: NutritionFacts;
  barcode?: string;
  ingredients?: string;
  imageUrl?: string;
}

// ─── Exercise ────────────────────────────────────────────────────────────────

export interface ExerciseItem {
  id: string;
  name: string;
  bodyPart: string;
  targetMuscle: string;
  secondaryMuscles?: string[];
  equipment: string;
  level?: string;
  force?: string;
  mechanic?: string;
  category?: string;
  instructions?: string[];
  images?: string[];
  gifUrl?: string;
  source: SourceAttribution;
}

export interface ExerciseSearchResult {
  items: ExerciseItem[];
  total: number;
  sources: string[];
}
