/**
 * Provider NHANES (National Health and Nutrition Examination Survey).
 *
 * ⚠️  CHỈ DÙNG CHO PHÂN TÍCH / DEMO ⚠️
 *
 * Dữ liệu NHANES do CDC công bố và thuộc phạm vi công cộng:
 *   https://www.cdc.gov/nchs/nhanes/
 *
 * Provider này KHÔNG BAO GIỜ được dùng làm nguồn sự thật dinh dưỡng chạy thật.
 * Nó chỉ dành riêng cho:
 *   - Phân tích offline và thống kê cấp quần thể
 *   - Sinh dữ liệu demo
 *   - Dữ liệu test/seed khi phát triển
 *
 * Dataset NHANES là các file CSV/SAS lớn. Phải tải thủ công
 * và đặt trong data/datasets/nhanes/ trước khi dùng.
 * Xem DATASETS.md để có hướng dẫn tải.
 */

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

export interface NhanesRecord {
  seqn: string; // Respondent sequence number
  [key: string]: string; // Dataset-specific columns (DRTOT*, DEMO*, etc.)
}

/**
 * Stream rows from a NHANES CSV file without loading the entire file into memory.
 * @param filePath   Absolute path to the CSV file
 * @param maxRows    Maximum number of rows to return (default: 1000)
 */
export async function loadNhanesCsv(
  filePath: string,
  maxRows = 1000,
): Promise<NhanesRecord[]> {
  if (!fs.existsSync(filePath)) {
    throw new Error(
      `[NHANES] File not found: ${filePath}. ` +
        "Download from https://www.cdc.gov/nchs/nhanes/ and place in data/datasets/nhanes/",
    );
  }

  return new Promise((resolve, reject) => {
    const records: NhanesRecord[] = [];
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
      const record: NhanesRecord = { seqn: "" };
      headers.forEach((h, i) => {
        record[h] = cols[i] ?? "";
      });
      records.push(record);
      rowCount++;
    });

    rl.on("close", () => resolve(records));
    rl.on("error", reject);
  });
}

/**
 * List available NHANES CSV files in the configured directory.
 */
export function listNhanesFiles(localPath: string): string[] {
  if (!fs.existsSync(localPath)) return [];
  return fs
    .readdirSync(localPath)
    .filter((f) => f.endsWith(".csv") || f.endsWith(".CSV"))
    .map((f) => path.join(localPath, f));
}

export const nhanesProvider = {
  loadCsv: loadNhanesCsv,
  listFiles: listNhanesFiles,
};
