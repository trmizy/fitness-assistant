/**
 * Provider dataset fitness của Kaggle.
 *
 * ⚠️  CHỈ DÙNG CHO PHÂN TÍCH / DEMO ⚠️
 *
 * Các dataset Kaggle có giấy phép khác nhau. Kiểm tra trang giấy phép của từng dataset
 * trước khi dùng trong bất kỳ sản phẩm thương mại hay phân phối lại nào:
 *   https://www.kaggle.com/datasets
 *
 * Provider này KHÔNG BAO GIỜ được dùng làm nguồn sự thật dinh dưỡng chạy thật.
 * Mục đích dự kiến:
 *   - Dữ liệu seed khi phát triển
 *   - Thử nghiệm phân tích
 *   - Fixture test cho pipeline ML/AI
 *
 * Dataset phải được tải thủ công qua Kaggle CLI hoặc API
 * và đặt trong data/datasets/kaggle/<tên-dataset>/
 * Xem DATASETS.md để có ví dụ và hướng dẫn tải.
 */

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

export interface KaggleRow {
  [key: string]: string;
}

export interface KaggleDatasetInfo {
  name: string;
  filePath: string;
  rowCount: number;
  columns: string[];
}

/**
 * Stream rows from a Kaggle CSV file.
 * @param filePath  Absolute path to the CSV file
 * @param maxRows   Maximum rows to load (default: 5000)
 */
export async function loadKaggleCsv(
  filePath: string,
  maxRows = 5000,
): Promise<KaggleRow[]> {
  if (!fs.existsSync(filePath)) {
    throw new Error(
      `[Kaggle] File not found: ${filePath}. ` +
        "Download via Kaggle CLI: kaggle datasets download <owner/name> " +
        "and extract to data/datasets/kaggle/",
    );
  }

  return new Promise((resolve, reject) => {
    const rows: KaggleRow[] = [];
    const rl = readline.createInterface({
      input: fs.createReadStream(filePath),
    });
    let headers: string[] = [];
    let rowCount = 0;

    rl.on("line", (line) => {
      if (rowCount >= maxRows) {
        rl.close();
        return;
      }
      const cols = line.split(",").map((c) => c.trim().replace(/^"|"$/g, ""));
      if (headers.length === 0) {
        headers = cols;
        return;
      }
      const row: KaggleRow = {};
      headers.forEach((h, i) => {
        row[h] = cols[i] ?? "";
      });
      rows.push(row);
      rowCount++;
    });

    rl.on("close", () => resolve(rows));
    rl.on("error", reject);
  });
}

/**
 * Inspect the first N rows of a Kaggle CSV without full loading.
 */
export async function previewKaggleCsv(
  filePath: string,
  previewRows = 5,
): Promise<KaggleDatasetInfo> {
  const rows = await loadKaggleCsv(filePath, previewRows);
  const columns = rows.length > 0 ? Object.keys(rows[0]) : [];
  return {
    name: path.basename(filePath, ".csv"),
    filePath,
    rowCount: rows.length,
    columns,
  };
}

/**
 * Enumerate available Kaggle dataset directories.
 */
export function listKaggleDatasets(localPath: string): string[] {
  if (!fs.existsSync(localPath)) return [];
  return fs
    .readdirSync(localPath, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);
}

export const kaggleProvider = {
  loadCsv: loadKaggleCsv,
  preview: previewKaggleCsv,
  listDatasets: listKaggleDatasets,
};
