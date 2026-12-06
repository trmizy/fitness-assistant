/**
 * Hàm hỗ trợ import dataset fitness Kaggle.
 *
 * ⚠️  CHỈ DÙNG CHO PHÂN TÍCH / DEMO ⚠️
 *
 * Các dataset Kaggle có giấy phép khác nhau - kiểm tra từng cái trước khi dùng.
 * Script này kiểm tra dataset có mặt và xem trước cấu trúc của chúng.
 *
 * Các dataset khuyến nghị cho dự án này:
 *
 *   1. Nutrition Dataset (ashwinik123/nutritional-facts-for-most-common-foods)
 *      Dùng cho: dữ liệu demo thực phẩm, test tìm kiếm thực phẩm
 *      Giấy phép: xem trang Kaggle
 *      kaggle datasets download ashwinik123/nutritional-facts-for-most-common-foods
 *
 *   2. Gym Exercise Dataset (trolukovich/11000-fitness-club-members)
 *      Dùng cho: phân tích hội viên, trực quan hoá demo
 *      Giấy phép: xem trang Kaggle
 *
 *   3. Fitness Exercises (nickh2/top-200-fitness-exercises-with-muscle-groups)
 *      Dùng cho: metadata bài tập, dữ liệu bài tập dự phòng
 *      Giấy phép: xem trang Kaggle
 *
 * Thiết lập:
  *   1. Cài Kaggle CLI: pip install kaggle
  *   2. Cấu hình API key: ~/.kaggle/kaggle.json
  *   3. Chạy: kaggle datasets download <owner/name> -p data/datasets/kaggle/<name>
  *   4. Giải nén các file đã tải
  *   5. Chạy: npm run import:kaggle
  *
  * Cách dùng:
  *   npm run import:kaggle
 */

import dotenv from "dotenv";
dotenv.config();

import path from "node:path";
import { kaggleProvider } from "../providers/kaggle/kaggle.provider";

const KAGGLE_DIR = path.join(process.cwd(), "data", "datasets", "kaggle");

async function main() {
  console.log("📊  Kaggle datasets import check");
  console.log(`    Directory: ${KAGGLE_DIR}`);

  const datasets = kaggleProvider.listDatasets(KAGGLE_DIR);

  if (datasets.length === 0) {
    console.warn(
      "⚠️   No Kaggle datasets found.\n" +
        "    Download datasets and place them in: " +
        KAGGLE_DIR +
        "\n" +
        "    Example:\n" +
        "      kaggle datasets download ashwinik123/nutritional-facts-for-most-common-foods\n" +
        `      -p ${path.join(KAGGLE_DIR, "nutritional-facts")}`,
    );
    return;
  }

  console.log(`    Found ${datasets.length} dataset(s):`);

  for (const dataset of datasets) {
    console.log(`\n    📁 ${dataset}`);
    const datasetDir = path.join(KAGGLE_DIR, dataset);

    // Find CSV files in this dataset directory
    const { readdirSync } = await import("node:fs");
    const csvFiles = readdirSync(datasetDir).filter((f) => f.endsWith(".csv"));

    for (const csv of csvFiles.slice(0, 3)) {
      const filePath = path.join(datasetDir, csv);
      const preview = await kaggleProvider.preview(filePath, 2);
      console.log(
        `      📄 ${csv}: ${preview.rowCount} rows, columns: ${preview.columns.slice(0, 5).join(", ")}`,
      );
    }
  }

  console.log("\n✅  Kaggle datasets scanned.");
  console.log(
    "    Remember: Kaggle data is for analytics/demo only — never live nutrition truth.",
  );
}

main().catch((err) => {
  console.error("❌  Kaggle import check failed:", err);
  process.exit(1);
});
