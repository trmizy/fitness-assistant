import type { InBodyEntrySnapshot } from "../clients/user.client";
import { cycleThresholds } from "../config/cycle-thresholds.config";

export interface InBodyOutlierFlag {
  entryId: string;
  reason: string;
}

export interface InBodyIntervalWarning {
  entryId: string;
  reason: string;
}

export interface InBodyTrendPoint {
  entryId: string;
  date: string;
  weight: number;
  bodyFatPct: number | null;
  muscleMass: number;
}

export interface InBodyQualityResult {
  recordCount: number;
  comparableRecordCount: number; // non-outlier records usable for trend
  hasSufficientData: boolean; // >= cycleThresholds.assessment.minimumComparableInBodyRecords
  outlierFlags: InBodyOutlierFlag[];
  intervalWarnings: InBodyIntervalWarning[];
  deviceConsistencyWarning: string | null;
  /** Hiện luôn là false — InBodyEntry không có field nước toàn thân/ECW trong schema
     * này, nên luật "dao động cân nặng lớn + dao động nước lớn → hạ độ tin cậy" của spec không
     * đánh giá được. Là no-op được ghi chú, không phải yêu cầu bị bỏ qua âm thầm — xem ghi chú
     * cuối file. */
  weightWaterConflict: boolean;
  /** 0-1, nhân vào confidenceScore tổng của Decision Engine. */
  confidenceMultiplier: number;
  /** Chuỗi audit đọc được, an toàn để đưa ra trong reasonCodes. */
  qualityFlags: string[];
  /** Các điểm so sánh được (không ngoại lai) sắp từ cũ nhất, để tính xu hướng. */
  comparablePoints: InBodyTrendPoint[];
}

function daysBetween(a: string, b: string): number {
  return Math.abs(new Date(b).getTime() - new Date(a).getTime()) / 86_400_000;
}

/**
 * Đánh giá một tập bản ghi InBody của một training cycle (từ CycleInBodyLink cộng các snapshot
 * đầu/cuối) về các vấn đề chất lượng dữ liệu trước khi rút ra bất kỳ kết luận thành phần cơ thể
 * nào từ chúng. Không bao giờ bỏ/xóa bản ghi — chỉ gắn cờ và giảm trọng số, theo quy tắc tường
 * minh của spec "không xóa dữ liệu bất thường; chỉ đánh dấu và giảm trọng số".
 */
export function evaluateInBodyQuality(entries: InBodyEntrySnapshot[]): InBodyQualityResult {
  const t = cycleThresholds.inbodyQuality;
  const sorted = [...entries].sort(
    (a, b) => new Date(a.date).getTime() - new Date(b.date).getTime(),
  );

  const outlierFlags: InBodyOutlierFlag[] = [];
  const intervalWarnings: InBodyIntervalWarning[] = [];
  const qualityFlags: string[] = [];
  const outlierIds = new Set<string>();

  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const cur = sorted[i];
    const gapDays = daysBetween(prev.date, cur.date);

    if (gapDays > 0 && gapDays < t.minMeaningfulIntervalDays) {
      intervalWarnings.push({
        entryId: cur.id,
        reason: `Chỉ cách lần đo trước ${gapDays.toFixed(1)} ngày — dưới khoảng cách tối thiểu ${t.minMeaningfulIntervalDays} ngày để có giá trị xu hướng.`,
      });
    }

    if (gapDays > 0) {
      const weightRate = Math.abs(cur.weight - prev.weight) / gapDays;
      if (weightRate > t.maxPlausibleWeightChangeKgPerDay) {
        outlierFlags.push({
          entryId: cur.id,
          reason: `Cân nặng thay đổi ${(cur.weight - prev.weight).toFixed(1)}kg trong ${gapDays.toFixed(1)} ngày (${weightRate.toFixed(2)}kg/ngày) — vượt ngưỡng hợp lý ${t.maxPlausibleWeightChangeKgPerDay}kg/ngày; nhiều khả năng do nước/thời điểm ăn uống hơn là thay đổi mô thực sự.`,
        });
        outlierIds.add(cur.id);
      }

      if (
        cur.bodyFatPct != null &&
        prev.bodyFatPct != null &&
        Math.abs(cur.bodyFatPct - prev.bodyFatPct) > t.maxPlausibleBodyFatPctChange
      ) {
        outlierFlags.push({
          entryId: cur.id,
          reason: `Tỉ lệ mỡ cơ thể thay đổi ${(cur.bodyFatPct - prev.bodyFatPct).toFixed(1)}pp trong ${gapDays.toFixed(1)} ngày — vượt ngưỡng hợp lý ${t.maxPlausibleBodyFatPctChange}pp; nhiều khả năng do sai số điều kiện đo hơn là thay đổi thực sự.`,
        });
        outlierIds.add(cur.id);
      }
    }
  }

  // Nhất quán thiết bị/phương pháp đo — status ("manual"/"extracted") là chỉ báo gần
  // nhất có trong schema này thay cho một field thiết bị/model thật.
  const statuses = new Set(sorted.map((e) => e.status).filter((s): s is string => !!s));
  const deviceConsistencyWarning =
    statuses.size > 1
      ? `Các lần đo dùng nguồn khác nhau (${[...statuses].join(", ")}) — so sánh giữa các nguồn khác nhau kém tin cậy hơn so với cùng một nguồn.`
      : null;
  if (deviceConsistencyWarning) qualityFlags.push(deviceConsistencyWarning);

  const comparablePoints: InBodyTrendPoint[] = sorted
    .filter((e) => !outlierIds.has(e.id))
    .map((e) => ({
      entryId: e.id,
      date: e.date,
      weight: e.weight,
      bodyFatPct: e.bodyFatPct ?? null,
      muscleMass: e.muscleMass,
    }));

  const comparableRecordCount = comparablePoints.length;
  const hasSufficientData =
    comparableRecordCount >= cycleThresholds.assessment.minimumComparableInBodyRecords;

  if (sorted.length === 1) {
    qualityFlags.push(
      "Chỉ có 1 lần đo InBody trong chu kỳ này — không đủ để kết luận đáng tin cậy về thay đổi cơ/mỡ chỉ từ một điểm dữ liệu.",
    );
  }
  if (outlierFlags.length > 0) {
    qualityFlags.push(`${outlierFlags.length} lần đo bị đánh dấu là bất thường và bị loại khỏi tính toán xu hướng.`);
  }
  if (!hasSufficientData) {
    qualityFlags.push(
      `Chỉ có ${comparableRecordCount} lần đo có thể so sánh được — thấp hơn mức tối thiểu ${cycleThresholds.assessment.minimumComparableInBodyRecords} lần cần thiết để kết luận đáng tin cậy về xu hướng thể trạng.`,
    );
  }

  // Hệ số độ tin cậy: bắt đầu ở 1, bị trừ vì thiếu dữ liệu, có ngoại lai và nguồn đo
  // lẫn lộn. Sàn ở 0.2 chứ không phải 0 — kể cả dữ liệu InBody yếu cũng không nên làm
  // triệt tiêu một tín hiệu workout vốn mạnh trong Decision Engine.
  let confidenceMultiplier = 1;
  if (sorted.length === 0) confidenceMultiplier = 0;
  else if (sorted.length === 1) confidenceMultiplier = 0.3;
  else if (!hasSufficientData) confidenceMultiplier = 0.5;
  if (outlierFlags.length > 0) confidenceMultiplier *= 0.85;
  if (deviceConsistencyWarning) confidenceMultiplier *= 0.9;
  // Sàn 0.2 cho "có dữ liệu, chỉ là yếu" — nhưng không có bản ghi nào là một trường hợp
  // khác hẳn về bản chất (không có tín hiệu) và phải giữ 0, không được nâng lên một mức
  // tin cậy tối thiểu giả.
  confidenceMultiplier =
    sorted.length === 0 ? 0 : Math.max(0.2, Math.min(1, confidenceMultiplier));

  return {
    recordCount: sorted.length,
    comparableRecordCount,
    hasSufficientData,
    outlierFlags,
    intervalWarnings,
    deviceConsistencyWarning,
    weightWaterConflict: false,
    confidenceMultiplier: Math.round(confidenceMultiplier * 100) / 100,
    qualityFlags,
    comparablePoints,
  };
}

// LƯU Ý về weightWaterConflict: spec yêu cầu hạ độ tin cậy khi một dao động cân nặng
// lớn trùng với một dao động nước toàn thân lớn (vì điều đó gợi ý mức hydrat hóa, không phải
// thay đổi mỡ/cơ, đã gây ra delta cân nặng). InBodyEntry của repo này (user-service) hiện không
// lưu nước toàn thân / ECW-TBW — chỉ weight/bodyFat/muscleMass/visceralFat/bmr được lộ qua
// InBodyEntrySnapshot. Hàm này luôn trả false cho field đó thay vì bịa một tín hiệu từ dữ liệu
// không có; nếu TBW được thêm vào InBodyEntry sau này, nối nó vào ở đây.
