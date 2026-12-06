/**
 * AWS DEV regression 2026-12-06: once fitness returned translated names as `name`, the chat food grounding matched the
 * Vietnamese text — "phở bò" lost its exact USDA dish match and "ức gà luộc" was proposed as a chicken sandwich
 * (Vietnamese names carry no "sandwich" word for the composite filter, and the sandwich had the shortest name).
 * pickCatalogFood must read the English name (`nameEn`, or `name` from an older fitness without translations).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { pickCatalogFood } from "../services/fitness-agent-tools";

const m = { calories: 100, protein: 10, carbs: 10, fats: 1 };

test("the composite filter and shortest-name rule read the English name, not the translated one", () => {
  const foods = [
    { id: "sandwich", name: "Bánh mì gà", nameEn: "Fast foods, chicken fillet sandwich, plain", ...m },
    { id: "breast", name: "Ức gà, chỉ thịt, hầm chín", nameEn: "Chicken, broilers or fryers, breast, meat only, cooked, stewed", ...m },
  ];
  assert.equal(pickCatalogFood(foods, "ức gà")?.id, "breast");
});

test("an exact USDA dish name still matches when the visible name is Vietnamese", () => {
  const foods = [
    { id: "pho", name: "Phở (có thịt)", nameEn: "Soup, pho, with meat", ...m },
    { id: "noodles", name: "Bánh phở", nameEn: "Rice noodles, cooked", ...m },
  ];
  assert.equal(pickCatalogFood(foods, "Soup, pho, with meat")?.id, "pho");
});

test('"NS as to cooking method" is preferred through the English name', () => {
  const foods = [
    { id: "breaded", name: "Gà", nameEn: "Chicken, tenders, breaded, uncooked", ...m },
    { id: "ns", name: "Ức gà, không rõ cách chế biến", nameEn: "Chicken breast, NS as to cooking method, skin not eaten", ...m },
  ];
  assert.equal(pickCatalogFood(foods, "ức gà")?.id, "ns");
});

test("a cooking oil is never picked for a dish (\"cá hồi áp chảo\" -> salmon oil, AWS DEV 2026-12-06) unless the user names an oil", () => {
  const foods = [
    { id: "salmon-oil", name: "Dầu cá hồi", nameEn: "Fish oil, salmon", calories: 902, protein: 0, carbs: 0, fats: 100 },
    { id: "salmon", name: "Cá hồi nướng", nameEn: "Fish, salmon, Atlantic, farmed, cooked, dry heat", ...m },
  ];
  assert.equal(pickCatalogFood(foods, "cá hồi")?.id, "salmon");
  assert.equal(pickCatalogFood(foods, "dầu cá hồi")?.id, "salmon-oil");
  assert.equal(pickCatalogFood([foods[0]], "cá hồi"), null, "only an oil matched a non-oil mention: not found, never the oil");
});

test("rows from an older fitness (English name only, no nameEn) are read as before", () => {
  const foods = [
    { id: "soup", name: "Soup, tomato", ...m },
    { id: "tomato", name: "Tomatoes, red, ripe, raw, year round average", ...m },
  ];
  assert.equal(pickCatalogFood(foods, "cà chua")?.id, "tomato");
  assert.equal(pickCatalogFood([], "cà chua"), null);
});
