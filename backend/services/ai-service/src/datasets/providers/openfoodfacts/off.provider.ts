import { httpGet } from "../../utils/httpClient";
import {
  mapOffProductToDetail,
  mapOffProductToSearchItem,
  type OffProduct,
} from "./off.mapper";
import type { FoodDetail, FoodSearchItem } from "../../types";

interface OffSearchResponse {
  products: OffProduct[];
  count: number;
  page: number;
}

interface OffProductResponse {
  product: OffProduct;
  status: number; // 1 = found, 0 = not found
  status_verbose: string;
}

const BASE_URL = "https://world.openfoodfacts.org";

/**
 * Provider Open Food Facts (BỔ SUNG).
 *
 * Provider này dùng cho:
 *   - Tra cứu thực phẩm có thương hiệu và quét mã vạch
 *   - Bổ sung văn bản thành phần
 *   - Hình ảnh thực phẩm
 *
 * Nó KHÔNG có thẩm quyền về tổng macro. Khi đã có dữ liệu USDA cho cùng
 * thực phẩm, calo/protein/carb/fat của USDA luôn thắng.
 *
 * API: https://wiki.openfoodfacts.org/API
 * Giấy phép: ODbL - phải ghi nguồn nếu đăng lại dữ liệu.
 */
export const openFoodFactsProvider = {
  /**
   * Text search via Open Food Facts.
   * Returns lightweight search items (no full nutrition breakdown).
   */
  async searchFoods(query: string, pageSize = 10): Promise<FoodSearchItem[]> {
    const data = await httpGet<OffSearchResponse>(`${BASE_URL}/cgi/search.pl`, {
      search_terms: query,
      json: true,
      page_size: pageSize,
      fields: "_id,code,product_name,brands,categories",
    });

    return (data.products ?? []).map(mapOffProductToSearchItem);
  },

  /**
   * Fetch full product details including nutrition and barcode.
   * Use barcode (EAN-13 / UPC) as identifier.
   */
  async getProductByBarcode(barcode: string): Promise<FoodDetail | null> {
    const data = await httpGet<OffProductResponse>(
      `${BASE_URL}/api/v0/product/${barcode}.json`,
    );

    if (data.status !== 1 || !data.product) return null;
    return mapOffProductToDetail(data.product);
  },

  /**
   * Search and return full detail objects (slower — one detail call per item).
   * For most use cases, prefer searchFoods + getProductByBarcode instead.
   */
  async searchFoodsWithDetail(
    query: string,
    pageSize = 5,
  ): Promise<FoodDetail[]> {
    const data = await httpGet<OffSearchResponse>(`${BASE_URL}/cgi/search.pl`, {
      search_terms: query,
      json: true,
      page_size: pageSize,
      fields:
        "_id,code,product_name,brands,categories,nutriments,serving_size,ingredients_text,image_url",
    });

    return (data.products ?? []).map(mapOffProductToDetail);
  },
};
