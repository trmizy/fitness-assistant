/**
 * AI Nutrition Cycle Engine (Gymini) — dữ liệu cá nhân hóa theo vùng miền cho
 * nutrition-food-suggestion.engine.ts và nutrition-food-substitution.engine.ts.
 *
 * Dựa trên nghiên cứu thật về ẩm thực vùng miền Việt Nam (không bịa), thực hiện 2026-09-07 — xem
 * các nguồn bên dưới. Cố ý chỉ 3 vùng lớn (Bắc/Trung/Nam), mức chi tiết mà người Việt thật sự tự nhận về văn hóa ăn
 * uống, không phải 63 tỉnh. `UserProfile.region` là tùy chọn — không đặt nghĩa là "toàn quốc"
 * (hành vi hiện có, không đổi).
 *
 * Nguồn:
 * - https://pasgo.vn/blog/dac-trung-am-thuc-ba-mien-bac-trung-nam-3799
 * - https://huongvietmart.vn/am-thuc-ba-mien-bac-trung-nam/
 * - https://buffetposeidon.com/tin-tuc/bi-mat-gia-vi-am-thuc-ba-mien-bac-trung-nam
 * - https://thucphamhuongduong.com/mam-tom-mam-nem-mam-ruoc/
 *
 * Các dữ kiện chính mà các danh sách này mã hóa:
 *   - Miền Bắc: thanh đạm, ít cay, ít ngọt; nước mắm pha loãng chanh/giấm,
 *     mắm tôm; ưa đậu phụ, cá nước ngọt, luộc/hấp.
 *   - Miền Trung: cay nồng, đậm đà; mắm ruốc/mắm nêm; ưa hải sản (cá biển,
 *     tôm), kho/rim đậm vị.
 *   - Miền Nam: vị ngọt (đường, nước dừa); ưa cá nước ngọt vùng đồng bằng
 *     sông Cửu Long (cá basa/cá tra), tôm, canh chua, kho nước dừa.
 *
 * QUAN TRỌNG — điều file này KHÔNG khẳng định: các con số dinh dưỡng bên dưới luôn đến từ
 * nguyên liệu chung trong catalog Food (vd "cá basa" = macro thật của cá basa sống/chín), không bao giờ
 * là ước lượng món hỗn hợp (không bịa "bún bò Huế có X kcal" — repo này không có CSDL dinh dưỡng món Việt
 * hỗn hợp, chỉ có nguyên liệu đơn dựa trên USDA + một lớp alias tiếng Việt). Nhãn kiểu chế biến là một
 * GỢI Ý cách nấu theo phong cách vùng của chính người dùng, được trình bày đúng như vậy — không bao giờ
 * ngụ ý làm đổi các con số macro đã nêu.
 */

export type VietnameseRegion = "BAC" | "TRUNG" | "NAM";

export const VIETNAMESE_REGIONS: VietnameseRegion[] = ["BAC", "TRUNG", "NAM"];

export function isVietnameseRegion(value: unknown): value is VietnameseRegion {
  return value === "BAC" || value === "TRUNG" || value === "NAM";
}

export const REGION_LABEL_VI: Record<VietnameseRegion, string> = {
  BAC: "Miền Bắc",
  TRUNG: "Miền Trung",
  NAM: "Miền Nam",
};

// Các nguồn protein đặc trưng văn hóa theo từng vùng, đặc trưng nhất đứng đầu. Chỉ dùng để
// SẮP XẾP LẠI một pool ứng viên đã lọc theo ngân sách (xem orderByRegionPriority bên dưới) —
// không bao giờ để vượt bậc ngân sách (một người dùng ngân sách LOW ở Miền Trung vẫn không bao giờ
// thấy tôm/cá hồi nếu chúng vốn không có trong PROTEIN_QUERIES.LOW).
export const REGION_PROTEIN_PRIORITY: Record<VietnameseRegion, string[]> = {
  // Thanh đạm, ít cay — đậu phụ và cá nước ngọt (rô phi) rất phổ biến,
  // luộc/hấp là cách chế biến hằng ngày phổ biến nhất.
  BAC: ["đậu hũ", "đậu phụ", "trứng", "cá rô phi", "ức gà", "thịt heo nạc"],
  // Hải sản + cay đậm là đặc trưng rõ nhất; cá thu là cá biển phổ thông,
  // rẻ, sẵn có quanh năm ở miền Trung.
  TRUNG: ["cá thu", "tôm", "thịt heo nạc", "ức gà", "trứng", "đậu hũ"],
  // Cá basa/cá tra (cá nước ngọt Đồng bằng sông Cửu Long) và tôm là nguồn
  // đạm hằng ngày rất phổ biến, giá rẻ.
  NAM: ["cá basa", "tôm", "đậu hũ", "ức gà", "thịt heo nạc"],
};

// Một gợi ý cách nấu ngắn, trung thực theo phong cách vùng của người dùng — chỉ là văn bản mô tả
// (xem header file), không bao giờ là một khẳng định dinh dưỡng.
export const REGION_PREP_STYLE_VI: Record<VietnameseRegion, string> = {
  BAC: "chế biến kiểu Bắc: luộc hoặc hấp thanh đạm, chấm nước mắm pha chanh/giấm, ít cay",
  TRUNG: "chế biến kiểu Trung: kho hoặc rim cay với ớt, dùng kèm mắm ruốc/mắm nêm",
  NAM: "chế biến kiểu Nam: kho với nước dừa hoặc nấu canh chua",
};

/**
 * Stable-reorders `candidateQueries` (already the budget-appropriate pool —
 * this function never adds anything not already in that list) so entries
 * that also appear in the region's priority list come first, in that
 * priority's relative order; everything else keeps its original relative
 * order. `region == null` (not set, or a request with no region context)
 * returns the input completely unchanged — the existing, pre-region
 * behavior for every profile that hasn't set this new, optional field.
 */
export function orderByRegionPriority(
  candidateQueries: string[],
  region: VietnameseRegion | null | undefined,
): string[] {
  if (!region) return candidateQueries;
  const priority = REGION_PROTEIN_PRIORITY[region];
  if (!priority) return candidateQueries;
  const priorityIndex = new Map(priority.map((q, i) => [q, i]));
  return [...candidateQueries].sort((a, b) => {
    const ai = priorityIndex.get(a) ?? Number.MAX_SAFE_INTEGER;
    const bi = priorityIndex.get(b) ?? Number.MAX_SAFE_INTEGER;
    if (ai !== bi) return ai - bi;
    return candidateQueries.indexOf(a) - candidateQueries.indexOf(b);
  });
}
