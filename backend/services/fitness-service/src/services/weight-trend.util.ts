/**
 * Tính xu hướng cân nặng rolling thuần — giữ không phụ thuộc thư viện và không
 * DB để unit test trực tiếp bằng node:test (quy ước đã có của repo này; xem
 * cycle-metrics.engine.test.ts cho cùng mẫu trong service này).
 *
 * Bối cảnh gốc (refactor hồ sơ cơ thể thời gian thực, spec §8): cân nặng của một
 * ngày đơn lẻ nhiễu (nước, giờ ăn, điều kiện đo — xem BODYCOMP-002 trong
 * docs/research/fitness-nutrition-evidence.md) và không bao giờ được tự mình
 * quyết định một điều chỉnh dinh dưỡng thích ứng. Hàm này tính một `trendWeight`
 * đã làm mượt cùng nhãn độ tin cậy từ số lần đo thật sự có trong cửa sổ gần nhất,
 * dùng ngưỡng từ cycleThresholds.weightTrend (không bao giờ hard-code ở đây —
 * spec §26).
 *
 * Đây là HEURISTIC KỸ THUẬT (một cửa sổ làm mượt), không phải mô hình khoa học về
 * thay đổi cân nặng thật — không bao giờ được mô tả cho người dùng hay AI là chính xác hơn
 * thế. Xem nhãn PRODUCT_HEURISTIC trong docs/research/fitness-nutrition-evidence.md.
 */

export type TrendConfidence = "LOW" | "MEDIUM" | "HIGH";

export interface WeightSample {
  date: string | Date;
  weight: number;
}

export interface WeightTrendConfig {
  minWeightSamples: number;
  trendWindowDays: number;
  highConfidenceSamples: number;
}

export interface WeightTrendResult {
  /** Trung bình trượt đơn giản trên các mẫu trong cửa sổ, hoặc null nếu hoàn
     * toàn không có — không bao giờ bịa. */
  trendWeight: number | null;
  /** Lần đo MỚI NHẤT trong cửa sổ — khác trendWeight; xem phân biệt
     * latestWeight với trendWeight ở spec §8. */
  latestWeight: number | null;
  sampleCount: number;
  confidence: TrendConfidence;
  windowDays: number;
}

// Xu hướng = trung bình các lần đo trong cửa sổ trendWindowDays gần nhất (làm tròn 0.1 kg).
// Độ tin cậy: ít hơn minWeightSamples => LOW; từ highConfidenceSamples trở lên => HIGH; ở giữa => MEDIUM.
export function computeWeightTrend(
  samples: readonly WeightSample[],
  asOf: Date,
  config: WeightTrendConfig,
): WeightTrendResult {
  const windowStartMs = asOf.getTime() - config.trendWindowDays * 86_400_000;
  const inWindow = samples
    .filter((s) => {
      const t = new Date(s.date).getTime();
      return Number.isFinite(t) && t >= windowStartMs && t <= asOf.getTime();
    })
    .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());

  const sampleCount = inWindow.length;

  if (sampleCount === 0) {
    return {
      trendWeight: null,
      latestWeight: null,
      sampleCount: 0,
      confidence: "LOW",
      windowDays: config.trendWindowDays,
    };
  }

  const latestWeight = inWindow[inWindow.length - 1].weight;
  const sum = inWindow.reduce((acc, s) => acc + s.weight, 0);
  const trendWeight = Math.round((sum / sampleCount) * 10) / 10;

  let confidence: TrendConfidence;
  if (sampleCount < config.minWeightSamples) {
    confidence = "LOW";
  } else if (sampleCount >= config.highConfidenceSamples) {
    confidence = "HIGH";
  } else {
    confidence = "MEDIUM";
  }

  return { trendWeight, latestWeight, sampleCount, confidence, windowDays: config.trendWindowDays };
}
