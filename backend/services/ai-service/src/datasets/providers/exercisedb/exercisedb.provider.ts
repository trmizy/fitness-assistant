/**
 * Provider ExerciseDB (BỔ SUNG - TUỲ CHỌN).
 *
 * ⚠️  LƯU Ý GIẤY PHÉP - ĐỌC TRƯỚC KHI BẬT ⚠️
 *
 * ExerciseDB được host trên RapidAPI:
 *   https://rapidapi.com/justin-WFnsXH_t6/api/exercisedb
 *
 * Việc sử dụng chịu sự điều chỉnh của:
 *   1. Điều khoản dịch vụ RapidAPI (https://rapidapi.com/terms/)
 *   2. Điều khoản riêng của ExerciseDB như nêu trên trang RapidAPI.
 *
 * Điểm chính:
 *   - Gói miễn phí có giới hạn tốc độ (thường 50 request/ngày).
 *   - Dùng thương mại hoặc khối lượng lớn cần gói trả phí.
 *   - File GIF do ExerciseDB host - xem điều khoản của họ trước khi
 *     cache hoặc đăng lại.
 *   - Có thể phải ghi nguồn tuỳ trường hợp sử dụng.
 *
 * Provider này MẶC ĐỊNH TẮT.
 * Để bật: đặt EXERCISEDB_ENABLED=true và EXERCISEDB_API_KEY trong .env.
 * Xem DATASETS.md để có checklist quyết định đầy đủ.
 */

import { httpGet } from "../../utils/httpClient";
import { mapExerciseDbEntry, type ExerciseDbEntry } from "./exercisedb.mapper";
import type { ExerciseItem, ExerciseSearchResult } from "../../types";

const BASE_URL = "https://exercisedb.p.rapidapi.com";

export const exerciseDbProvider = {
  /**
   * Fetch exercises by body part.
   * Requires a valid RapidAPI key for ExerciseDB.
   */
  async getByBodyPart(
    bodyPart: string,
    apiKey: string,
    limit = 20,
    offset = 0,
  ): Promise<ExerciseSearchResult> {
    const items = await httpGet<ExerciseDbEntry[]>(
      `${BASE_URL}/exercises/bodyPart/${encodeURIComponent(bodyPart)}`,
      { limit, offset },
      {
        "X-RapidAPI-Key": apiKey,
        "X-RapidAPI-Host": "exercisedb.p.rapidapi.com",
      },
    );

    const mapped = (items ?? []).map(mapExerciseDbEntry);
    return { items: mapped, total: mapped.length, sources: ["ExerciseDB"] };
  },

  /**
   * Fetch exercises by target muscle.
   */
  async getByTarget(
    target: string,
    apiKey: string,
    limit = 20,
    offset = 0,
  ): Promise<ExerciseSearchResult> {
    const items = await httpGet<ExerciseDbEntry[]>(
      `${BASE_URL}/exercises/target/${encodeURIComponent(target)}`,
      { limit, offset },
      {
        "X-RapidAPI-Key": apiKey,
        "X-RapidAPI-Host": "exercisedb.p.rapidapi.com",
      },
    );

    const mapped = (items ?? []).map(mapExerciseDbEntry);
    return { items: mapped, total: mapped.length, sources: ["ExerciseDB"] };
  },

  /**
   * Fetch a single exercise by ID.
   */
  async getById(id: string, apiKey: string): Promise<ExerciseItem | null> {
    try {
      const item = await httpGet<ExerciseDbEntry>(
        `${BASE_URL}/exercises/exercise/${encodeURIComponent(id)}`,
        {},
        {
          "X-RapidAPI-Key": apiKey,
          "X-RapidAPI-Host": "exercisedb.p.rapidapi.com",
        },
      );
      return mapExerciseDbEntry(item);
    } catch {
      return null;
    }
  },
};
