/**
 * Vietnamese display names for the USDA food catalog (2026-12-06).
 *
 * `Food.name` stays the USDA English name: keyword rules (serving caps, everyday-food screening, exclusion checks, image
 * search, the AI catalog SQL) read it. What users SEE is `Food.nameVi` when it exists, applied only at the response edge.
 * The English name is still returned as `nameEn` so nothing that needs it is lost.
 */
type FoodLike = { name?: string | null; nameVi?: string | null };

export function foodDisplayName(food: FoodLike | null | undefined): string {
  return (food?.nameVi || food?.name || "").trim();
}

export function localizeFood<T extends FoodLike | null | undefined>(food: T): T {
  if (!food || !food.nameVi) return food;
  return { ...food, name: food.nameVi, nameEn: food.name } as T;
}

/**
 * A plan item's display name. Items saved from a plan copy the plan's food name into `customFoodName`, which was the
 * USDA English name for every non-curated food; that copy is replaced by the Vietnamese name. A name the user typed
 * themselves (different from the catalog name) is kept as it is.
 */
export function planItemDisplayName(item: { customFoodName?: string | null; food?: FoodLike | null }): string | null {
  const custom = item.customFoodName?.trim();
  const english = item.food?.name?.trim();
  if (custom && (!english || custom.toLowerCase() !== english.toLowerCase())) return custom;
  return foodDisplayName(item.food) || custom || null;
}

export function localizePlanItem<T extends { customFoodName?: string | null; food?: FoodLike | null }>(item: T): T {
  if (!item?.food?.nameVi) return item;
  return { ...item, customFoodName: planItemDisplayName(item), food: localizeFood(item.food) };
}

/** Program -> days -> meals -> items, every item localized; everything else untouched. */
export function localizeProgramFoods<T>(program: T): T {
  const p = program as any;
  if (!p || !Array.isArray(p.days)) return program;
  return {
    ...p,
    days: p.days.map((day: any) => ({
      ...day,
      meals: Array.isArray(day?.meals)
        ? day.meals.map((meal: any) => ({ ...meal, items: Array.isArray(meal?.items) ? meal.items.map(localizePlanItem) : meal?.items }))
        : day?.meals,
    })),
  } as T;
}
