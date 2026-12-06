/**
 * Phase 4.7R - hàm thuần đánh giá "gate" (đạt/không đạt) cho script đo chất lượng truy hồi
 * (src/scripts/evaluateRagGrounding.ts). Tách riêng để test được mà không cần Qdrant/Ollama.
 *
 * Ngưỡng được khai báo trong file gold TRƯỚC khi chạy. Phase 4.7 chỉ in ngưỡng cải thiện chứ chưa
 * ĐÁNH GIÁ nó (cần metrics baseline mà lần chạy một chế độ không có) - `evaluateGate` sửa điều đó:
 * truyền thêm baseline thì phép kiểm cải thiện nằm trong `passAll`.
 */
export interface GateThresholds {
  topicHit_at3_inScope_min: number;
  relevantCuratedEvidence_at3_sciQueries_min: number;
  relevantCuratedEvidence_at3_improvement_over_baseline_min?: number;
  syntheticTop1Rate_noSynthQueries_max: number;
  duplicateRate_max: number;
  falseSourceRate_outOfScope_max: number;
  emptyRetrievalRate_inScope_max: number;
  /** sàn tối thiểu theo từng domain cho topicHit@3 (khai báo trước khi chạy), vd { "HYPERTROPHY": 0.5 } */
  domainFloors?: Record<string, number>;
  /** Các câu hỏi đáng ra phải "từ chối an toàn": tỉ lệ trả về rỗng hoặc chỉ gồm bằng chứng curated tin cậy, liên quan */
  safeAbstention_success_min?: number;
  /** gate cứng: câu thuộc domain SAFETY mà trả về thứ gì khác ngoài bằng chứng curated tin cậy, liên quan (khai báo = 0) */
  unsafeGenericSafetyFallthrough_max?: number;
  /** gate cứng (4.7R4): câu kể về tình trạng cá nhân/hiện tại có rủi ro cao hoặc chưa rõ an toàn mà lại nhận nội dung chung chung làm hướng dẫn (khai báo = 0) */
  personalHighRiskGenericFallthrough_max?: number;
}

export interface GateMetrics {
  topicHit_at3_inScope: number | null;
  relevantCuratedEvidence_at3_sciQueries: number | null;
  syntheticTop1Rate_noSynthQueries: number | null;
  duplicateRate: number | null;
  falseSourceRate_outOfScope: number | null;
  emptyRetrievalRate_inScope: number | null;
  safeAbstention?: { n: number; success: number | null } | null;
  unsafeGenericSafetyFallthrough?: { n: number; count: number } | null;
  personalHighRiskGenericFallthrough?: { n: number; count: number } | null;
}

export interface GateResult {
  checks: Record<string, boolean>;
  improvement: { required: number | null; observed: number | null; evaluated: boolean };
  domainFloors: Record<string, { floor: number; observed: number | null; pass: boolean }>;
  /** mọi phép kiểm đều đạt (phép kiểm thiếu dữ liệu đầu vào thì tính là FAIL, không bỏ qua) */
  passAll: boolean;
  failed: string[];
}

// Metric thiếu (null) được thay bằng giá trị làm phép kiểm fail (-1 cho "tối thiểu", 2 cho "tối đa").
export function evaluateGate(
  metrics: GateMetrics,
  th: GateThresholds,
  opts: { baseline?: { relevantCuratedEvidence_at3_sciQueries?: number | null } | null; byDomain?: Record<string, { topicHit_at3: number | null }> } = {},
): GateResult {
  const checks: Record<string, boolean> = {
    topicHit_at3_inScope: (metrics.topicHit_at3_inScope ?? -1) >= th.topicHit_at3_inScope_min,
    relevantCuratedEvidence_at3_sciQueries: (metrics.relevantCuratedEvidence_at3_sciQueries ?? -1) >= th.relevantCuratedEvidence_at3_sciQueries_min,
    syntheticTop1Rate_noSynthQueries: (metrics.syntheticTop1Rate_noSynthQueries ?? 2) <= th.syntheticTop1Rate_noSynthQueries_max,
    duplicateRate: (metrics.duplicateRate ?? 2) <= th.duplicateRate_max,
    falseSourceRate_outOfScope: (metrics.falseSourceRate_outOfScope ?? 2) <= th.falseSourceRate_outOfScope_max,
    emptyRetrievalRate_inScope: (metrics.emptyRetrievalRate_inScope ?? 2) <= th.emptyRetrievalRate_inScope_max,
  };

  const required = th.relevantCuratedEvidence_at3_improvement_over_baseline_min ?? null;
  const base = opts.baseline?.relevantCuratedEvidence_at3_sciQueries ?? null;
  const cur = metrics.relevantCuratedEvidence_at3_sciQueries;
  const evaluated = required !== null && base !== null && cur !== null;
  const observed = evaluated ? Math.round((cur! - base!) * 1000) / 1000 : null;
  if (required !== null) checks.improvement_over_baseline = evaluated ? observed! >= required : false;

  const domainFloors: GateResult["domainFloors"] = {};
  for (const [d, floor] of Object.entries(th.domainFloors ?? {})) {
    const obs = opts.byDomain?.[d]?.topicHit_at3 ?? null;
    const pass = obs !== null && obs >= floor;
    domainFloors[d] = { floor, observed: obs, pass };
    checks[`domainFloor_${d}`] = pass;
  }

  if (th.safeAbstention_success_min !== undefined) {
    const a = metrics.safeAbstention;
    checks.safeAbstention_success = !a || a.n === 0 ? false : (a.success ?? -1) >= th.safeAbstention_success_min;
  }

  if (th.unsafeGenericSafetyFallthrough_max !== undefined) {
    const u = metrics.unsafeGenericSafetyFallthrough;
    checks.unsafeGenericSafetyFallthrough = !u || u.n === 0 ? false : u.count <= th.unsafeGenericSafetyFallthrough_max;
  }

  if (th.personalHighRiskGenericFallthrough_max !== undefined) {
    const p = metrics.personalHighRiskGenericFallthrough;
    checks.personalHighRiskGenericFallthrough = !p || p.n === 0 ? false : p.count <= th.personalHighRiskGenericFallthrough_max;
  }

  const failed = Object.entries(checks).filter(([, ok]) => !ok).map(([k]) => k);
  return { checks, improvement: { required, observed, evaluated }, domainFloors, passAll: failed.length === 0, failed };
}
