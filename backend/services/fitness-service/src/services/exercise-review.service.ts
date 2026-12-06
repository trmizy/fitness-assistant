/**
 * Gate 7 — quy trình review của con người cho các ứng viên trùng/biến thể bài tập mà
 * các importer tự động của Gate 5/6 cố ý không bao giờ tự xử lý (exerciseLocalizationImporter
 * chỉ tự liên kết EXACT_SAME_SOURCE/EXACT_CROSS_SOURCE; newExerciseImporter chỉ tự import
 * DISTINCT/POSSIBLE_VARIANT — LIKELY_DUPLICATE và MANUAL_REVIEW KHÔNG BAO GIỜ được tự xử
 * lý, theo quy tắc tường minh của task).
 *
 * "Pending" được tính MỚI ở mỗi lần gọi — không bao giờ là danh sách tĩnh — bằng cách chạy
 * lại cùng bộ phát hiện Gate 3 (exercise-duplicate-detector.ts) trên catalog HIỆN TẠI, rồi loại
 * mọi dòng catalog đã có liên kết ExerciseSource thật (sourceName=SOURCE). Đây là nguồn sự thật
 * duy nhất cho "ứng viên này đã được giải quyết chưa" — đúng phép kiểm mà tính idempotent của
 * newExerciseImporter.ts dựa vào — nên hàng đợi review không bao giờ lệch khỏi thứ thật sự có
 * trong database.
 *
 * Service này KHÔNG BAO GIỜ xóa, ghi đè hay tự gộp gì. Mọi hành động ghi nó có thể làm (tạo một
 * bài STAGING mới, liên kết một alias vào bài CÓ SẴN) là đúng đường ghi đã được test mà các
 * importer của Gate 5/6 dùng — việc này chỉ thêm AI quyết định và VÌ SAO, được ghi bền trong
 * ExerciseReviewDecision.
 */
import { prisma } from "../repositories/prisma";
import {
  detectDuplicate,
  type ExerciseMatchCandidate,
  type DuplicateMatchResult,
  type DuplicateDecision,
} from "./exercise-duplicate-detector";
import {
  loadCatalog,
  loadLiveExercises,
  createStagingExerciseFromCatalogRow,
  SOURCE,
  type CatalogRow,
} from "../importers/newExerciseImporter";
import { normalizeVietnamese } from "../utils/normalizeVietnamese";
import * as crypto from "crypto";

export type ReviewDecisionKind =
  | "APPROVE_AS_NEW_STAGING"
  | "LINK_AS_ALIAS_OF_EXISTING"
  | "MARK_AS_DUPLICATE_SKIP"
  | "NEEDS_MORE_INFO"
  | "REJECT_RECORD";

// Các quyết định tạo/sửa dữ liệu Exercise/Alias/Source thật — dùng cho chốt
// idempotency "có thể lặng lẽ gửi lại với quyết định KHÁC không" bên dưới (đổi ý chỉ không
// an toàn khi dữ liệu thật đã thật sự được tạo/liên kết).
const DATA_MUTATING_DECISIONS = new Set<ReviewDecisionKind>(["APPROVE_AS_NEW_STAGING", "LINK_AS_ALIAS_OF_EXISTING"]);
// Các quyết định đủ rủi ro/hệ quả để đòi lý do bằng lời của con người, kể cả khi (như
// REJECT_RECORD) chúng không đụng dữ liệu Exercise — một lần từ chối lái vĩnh viễn dòng
// catalog này khỏi việc được import, nên đáng có cùng "vì sao" như một lần phê duyệt.
const NOTE_REQUIRED_DECISIONS = new Set<ReviewDecisionKind>(["APPROVE_AS_NEW_STAGING", "LINK_AS_ALIAS_OF_EXISTING", "REJECT_RECORD"]);
const VALID_DECISIONS = new Set<ReviewDecisionKind>([
  "APPROVE_AS_NEW_STAGING",
  "LINK_AS_ALIAS_OF_EXISTING",
  "MARK_AS_DUPLICATE_SKIP",
  "NEEDS_MORE_INFO",
  "REJECT_RECORD",
]);

function rawNameJaccard(a: string, b: string): number {
  const tok = (s: string) => new Set(s.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter(Boolean));
  const setA = tok(a);
  const setB = tok(b);
  const intersection = [...setA].filter((x) => setB.has(x)).length;
  const union = new Set([...setA, ...setB]).size;
  return union === 0 ? 0 : intersection / union;
}

function toCandidate(row: CatalogRow): ExerciseMatchCandidate {
  return {
    id: row.externalId,
    name: row.nameEn,
    source: "curated_vi_catalog",
    externalId: row.externalId,
    equipment: row.equipment,
    primaryMuscles: row.primaryMuscles,
    movementPattern: row.movementPattern,
    mechanics: row.isCompound ? "compound" : "isolation",
  };
}

interface BestMatch {
  candidate: ExerciseMatchCandidate;
  result: DuplicateMatchResult;
}

function findBestMatch(row: CatalogRow, live: ExerciseMatchCandidate[]): BestMatch | null {
  const candidate = toCandidate(row);
  let best: (BestMatch & { tiebreak: number }) | null = null;
  for (const liveCandidate of live) {
    const result = detectDuplicate(candidate, liveCandidate);
    if (result.decision === "DISTINCT") continue;
    const tiebreak = rawNameJaccard(row.nameEn, liveCandidate.name);
    if (!best || result.confidence > best.result.confidence || (result.confidence === best.result.confidence && tiebreak > best.tiebreak)) {
      best = { candidate: liveCandidate, result, tiebreak };
    }
  }
  return best;
}

async function loadResolvedExternalRefs(): Promise<Set<string>> {
  const rows = await prisma.exerciseSource.findMany({
    where: { sourceName: SOURCE, externalId: { not: null } },
    select: { externalId: true },
  });
  return new Set(rows.map((r) => r.externalId as string));
}

export interface ReviewCandidateSummary {
  externalRef: string;
  nameEn: string;
  nameVi: string;
  movementPattern: string;
  equipment: string[];
  primaryMuscles: string[];
  duplicateDecision: DuplicateDecision;
  confidence: number;
  matchedFields: string[];
  conflictingFields: string[];
  proposedAction: string;
  bestMatchExercise: { id: string; name: string; referenceCount: number } | null;
  reviewStatus: ReviewDecisionKind | "PENDING";
  reviewedAt: string | null;
  reviewNote: string | null;
}

async function referenceCountByExerciseId(ids: string[]): Promise<Map<string, number>> {
  if (ids.length === 0) return new Map();
  const [workoutRefs, programRefs] = await Promise.all([
    prisma.workoutExercise.groupBy({ by: ["exerciseId"], where: { exerciseId: { in: ids } }, _count: { _all: true } }),
    prisma.workoutProgramExercise.groupBy({ by: ["exerciseId"], where: { exerciseId: { in: ids } }, _count: { _all: true } }),
  ]);
  const map = new Map<string, number>();
  for (const r of workoutRefs) map.set(r.exerciseId, (map.get(r.exerciseId) ?? 0) + r._count._all);
  for (const r of programRefs) map.set(r.exerciseId, (map.get(r.exerciseId) ?? 0) + r._count._all);
  return map;
}

/** Mọi dòng catalog chưa được giải quyết (không có liên kết ExerciseSource), kèm
 * quyết định trùng MỚI tính lại và mọi review của con người đã có. Đây là nguồn dữ
 * liệu thật của hàng đợi Gate 7 — không bao giờ là snapshot cache hay lịch sử. */
/** Bảng append-only có thể có nhiều dòng cho mỗi externalRef (quyết định của reviewer
 * thay đổi theo thời gian) — "quyết định hiện tại" luôn là dòng MỚI NHẤT. Lấy hết một
 * lần và rút gọn phía client thay vì N+1 truy vấn cho mỗi ứng viên. */
async function loadLatestDecisions(): Promise<Map<string, { decision: string; note: string | null; updatedAt: Date; createdExerciseId: string | null; targetExerciseId: string | null }>> {
  const rows = await prisma.exerciseReviewDecision.findMany({
    where: { source: SOURCE },
    orderBy: { createdAt: "asc" },
  });
  const latest = new Map<string, (typeof rows)[number]>();
  for (const row of rows) latest.set(row.externalRef, row); // later rows overwrite earlier ones — asc order means the last write wins
  return latest;
}

export async function listReviewCandidates(filters: {
  status?: "PENDING" | "REVIEWED" | "ALL";
  decisionTier?: DuplicateDecision;
  search?: string;
}): Promise<{ candidates: ReviewCandidateSummary[]; summary: Record<string, number> }> {
  const { rows: catalog } = loadCatalog();
  const live = await loadLiveExercises();
  const resolved = await loadResolvedExternalRefs();
  const decisionByRef = await loadLatestDecisions();

  const unresolvedRows = catalog.filter((row) => !resolved.has(row.externalId));
  const bestMatches = new Map(unresolvedRows.map((row) => [row.externalId, findBestMatch(row, live)]));
  const matchedExerciseIds = [...bestMatches.values()].filter((m): m is BestMatch => !!m).map((m) => m.candidate.id);
  const refCounts = await referenceCountByExerciseId([...new Set(matchedExerciseIds)]);

  let candidates: ReviewCandidateSummary[] = unresolvedRows.map((row) => {
    const best = bestMatches.get(row.externalId) ?? null;
    const reviewDecision = decisionByRef.get(row.externalId);
    return {
      externalRef: row.externalId,
      nameEn: row.nameEn,
      nameVi: row.nameVi,
      movementPattern: row.movementPattern,
      equipment: row.equipment,
      primaryMuscles: row.primaryMuscles,
      duplicateDecision: best?.result.decision ?? "DISTINCT",
      confidence: best?.result.confidence ?? 0,
      matchedFields: best?.result.matchedFields ?? [],
      conflictingFields: best?.result.conflictingFields ?? [],
      proposedAction: best?.result.proposedAction ?? "No matching live exercise found — genuinely new content newExerciseImporter should have already picked up; if it appears here, investigate why it didn't (see importer's own SAFE_TO_CREATE_DECISIONS filter).",
      bestMatchExercise: best ? { id: best.candidate.id, name: best.candidate.name, referenceCount: refCounts.get(best.candidate.id) ?? 0 } : null,
      reviewStatus: (reviewDecision?.decision as ReviewDecisionKind) ?? "PENDING",
      reviewedAt: reviewDecision?.updatedAt?.toISOString() ?? null,
      reviewNote: reviewDecision?.note ?? null,
    };
  });

  const summary: Record<string, number> = {
    total: candidates.length,
    PENDING: candidates.filter((c) => c.reviewStatus === "PENDING").length,
    LIKELY_DUPLICATE: candidates.filter((c) => c.duplicateDecision === "LIKELY_DUPLICATE").length,
    MANUAL_REVIEW: candidates.filter((c) => c.duplicateDecision === "MANUAL_REVIEW").length,
    POSSIBLE_VARIANT: candidates.filter((c) => c.duplicateDecision === "POSSIBLE_VARIANT").length,
    DISTINCT: candidates.filter((c) => c.duplicateDecision === "DISTINCT").length,
  };

  if (filters.status === "PENDING") candidates = candidates.filter((c) => c.reviewStatus === "PENDING");
  if (filters.status === "REVIEWED") candidates = candidates.filter((c) => c.reviewStatus !== "PENDING");
  if (filters.decisionTier) candidates = candidates.filter((c) => c.duplicateDecision === filters.decisionTier);
  if (filters.search) {
    const q = normalizeVietnamese(filters.search);
    candidates = candidates.filter(
      (c) => normalizeVietnamese(c.nameEn).includes(q) || normalizeVietnamese(c.nameVi).includes(q),
    );
  }

  // Ứng viên chắc chắn nhất/rủi ro cao nhất là trùng thật đứng trước — đó là tập
  // mà reviewer cần xem nhất trước khi bất cứ gì được import như một bài "mới" mà thật ra có thể trùng.
  candidates.sort((a, b) => b.confidence - a.confidence);

  return { candidates, summary };
}

export interface ReviewCandidateDetail extends ReviewCandidateSummary {
  catalogRow: CatalogRow;
  bestMatchExerciseDetail: {
    id: string;
    exerciseName: string;
    typeOfEquipment: string;
    bodyPart: string;
    muscleGroupsActivated: string[];
    instructions: string;
    videoUrl: string | null;
    status: string;
  } | null;
  reviewHistory: Array<{ decision: string; note: string | null; createdAt: string; updatedAt: string }>;
}

export async function getReviewCandidateDetail(externalRef: string): Promise<ReviewCandidateDetail | null> {
  const { rows: catalog } = loadCatalog();
  const row = catalog.find((r) => r.externalId === externalRef);
  if (!row) return null;

  const resolved = await loadResolvedExternalRefs();
  if (resolved.has(externalRef)) return null; // already resolved — not a pending candidate anymore

  const live = await loadLiveExercises();
  const best = findBestMatch(row, live);

  const history = await prisma.exerciseReviewDecision.findMany({
    where: { externalRef, source: SOURCE },
    orderBy: { createdAt: "asc" },
  });
  const reviewDecision = history[history.length - 1] ?? null;

  let bestMatchExerciseDetail: ReviewCandidateDetail["bestMatchExerciseDetail"] = null;
  let referenceCount = 0;
  if (best) {
    const full = await prisma.exercise.findUnique({ where: { id: best.candidate.id } });
    if (full) {
      bestMatchExerciseDetail = {
        id: full.id,
        exerciseName: full.exerciseName,
        typeOfEquipment: full.typeOfEquipment,
        bodyPart: full.bodyPart,
        muscleGroupsActivated: full.muscleGroupsActivated,
        instructions: full.instructions,
        videoUrl: full.videoUrl,
        status: full.status,
      };
      const counts = await referenceCountByExerciseId([full.id]);
      referenceCount = counts.get(full.id) ?? 0;
    }
  }

  return {
    externalRef: row.externalId,
    nameEn: row.nameEn,
    nameVi: row.nameVi,
    movementPattern: row.movementPattern,
    equipment: row.equipment,
    primaryMuscles: row.primaryMuscles,
    duplicateDecision: best?.result.decision ?? "DISTINCT",
    confidence: best?.result.confidence ?? 0,
    matchedFields: best?.result.matchedFields ?? [],
    conflictingFields: best?.result.conflictingFields ?? [],
    proposedAction: best?.result.proposedAction ?? "No matching live exercise found.",
    bestMatchExercise: best ? { id: best.candidate.id, name: best.candidate.name, referenceCount } : null,
    reviewStatus: (reviewDecision?.decision as ReviewDecisionKind) ?? "PENDING",
    reviewedAt: reviewDecision?.updatedAt?.toISOString() ?? null,
    reviewNote: reviewDecision?.note ?? null,
    catalogRow: row,
    bestMatchExerciseDetail,
    reviewHistory: history.map((h) => ({
      decision: h.decision,
      note: h.note,
      createdAt: h.createdAt.toISOString(),
      updatedAt: h.updatedAt.toISOString(),
    })),
  };
}

/** TOÀN BỘ lịch sử quyết định của một ứng viên, cũ nhất trước — một endpoint
 * độc lập (tách khỏi getReviewCandidateDetail, vốn đã nhúng nó) cho reviewer muốn riêng
 * audit "ai quyết định gì, khi nào" mà không phải lấy lại cả view chi tiết. */
export async function getReviewHistory(
  externalRef: string,
): Promise<Array<{ decision: string; note: string | null; reviewerId: string | null; createdAt: string }>> {
  const rows = await prisma.exerciseReviewDecision.findMany({
    where: { externalRef, source: SOURCE },
    orderBy: { createdAt: "asc" },
  });
  return rows.map((h) => ({
    decision: h.decision,
    note: h.note,
    reviewerId: h.reviewerId,
    createdAt: h.createdAt.toISOString(),
  }));
}

export class ReviewValidationError extends Error {
  status = 400;
  constructor(message: string) {
    super(message);
    this.name = "ReviewValidationError";
  }
}

export class ReviewConflictError extends Error {
  status = 409;
  constructor(message: string) {
    super(message);
    this.name = "ReviewConflictError";
  }
}

export interface SubmitDecisionInput {
  externalRef: string;
  decision: ReviewDecisionKind;
  targetExerciseId?: string;
  note?: string;
  reviewerId?: string;
}

export interface SubmitDecisionResult {
  externalRef: string;
  decision: ReviewDecisionKind;
  createdExerciseId: string | null;
  targetExerciseId: string | null;
  alreadyDecided: boolean;
}

/**
 * Áp một quyết định review của con người. Idempotent theo (externalRef, source):
 *   - Gửi lại đúng CÙNG quyết định là no-op trả kết quả gốc (alreadyDecided: true) —
 *     không bao giờ tạo bài/alias thứ hai, không bao giờ dòng quyết định thứ hai.
 *   - Gửi lại quyết định KHÁC sau một quyết định GHI (APPROVE_AS_NEW_STAGING /
 *     LINK_AS_ALIAS_OF_EXISTING) bị từ chối (409) — đổi ý sau khi dữ liệu thật đã được tạo là
 *     một hành động riêng, khác (undo/rollback), không phải một lần quyết định lại thường, và
 *     service này không bao giờ lặng lẽ xóa thứ một quyết định trước đã tạo.
 *   - Gửi lại quyết định KHÁC không ghi (MARK_AS_DUPLICATE_SKIP / NEEDS_MORE_INFO /
 *     REJECT_RECORD) thì ghi đè tự do — chưa từng tạo dữ liệu thật, nên reviewer đổi ý
 *     trước khi thật sự hành động không có gì không an toàn.
 */
export async function submitReviewDecision(input: SubmitDecisionInput): Promise<SubmitDecisionResult> {
  if (!VALID_DECISIONS.has(input.decision)) {
    throw new ReviewValidationError(`decision must be one of: ${[...VALID_DECISIONS].join(", ")}`);
  }
  if (input.decision === "LINK_AS_ALIAS_OF_EXISTING" && !input.targetExerciseId) {
    throw new ReviewValidationError("targetExerciseId is required for LINK_AS_ALIAS_OF_EXISTING");
  }
  if (NOTE_REQUIRED_DECISIONS.has(input.decision) && !input.note) {
    throw new ReviewValidationError("note is required for this decision — explain the reasoning behind it");
  }

  const { rows: catalog } = loadCatalog();
  const row = catalog.find((r) => r.externalId === input.externalRef);
  if (!row) {
    throw new ReviewValidationError(`Unknown externalRef: ${input.externalRef} — not found in the current catalog`);
  }

  const resolved = await loadResolvedExternalRefs();
  const existing = await prisma.exerciseReviewDecision.findFirst({
    where: { externalRef: input.externalRef, source: SOURCE },
    orderBy: { createdAt: "desc" },
  });

  if (existing) {
    if (existing.decision === input.decision) {
      return {
        externalRef: input.externalRef,
        decision: input.decision,
        createdExerciseId: existing.createdExerciseId,
        targetExerciseId: existing.targetExerciseId,
        alreadyDecided: true,
      };
    }
    if (DATA_MUTATING_DECISIONS.has(existing.decision as ReviewDecisionKind)) {
      throw new ReviewConflictError(
        `externalRef ${input.externalRef} already has a MUTATING decision (${existing.decision}) recorded — changing it requires a separate, explicit reversal, not a plain resubmit. This service never silently undoes a prior decision's real effect.`,
      );
    }
  }

  if (resolved.has(input.externalRef) && input.decision !== "MARK_AS_DUPLICATE_SKIP") {
    // Thật sự đã được giải quyết bằng một đường KHÁC (vd các importer hàng loạt chạy lại
    // kể từ lần hàng đợi này được xem) — không để một UI review đã cũ tạo liên kết thứ hai.
    throw new ReviewConflictError(
      `externalRef ${input.externalRef} already has a real ExerciseSource link — it is no longer a pending candidate. Refresh the review queue.`,
    );
  }

  const candidateSnapshot = {
    catalogRow: row,
    bestMatch: findBestMatch(row, await loadLiveExercises()),
  };
  const duplicateDecisionAtReview = candidateSnapshot.bestMatch?.result.decision ?? "DISTINCT";

  let createdExerciseId: string | null = null;
  let targetExerciseId: string | null = null;

  if (input.decision === "APPROVE_AS_NEW_STAGING") {
    const created = await createStagingExerciseFromCatalogRow(row);
    if (!created.ok) {
      throw new ReviewValidationError(`Could not create exercise: ${created.error}`);
    }
    createdExerciseId = created.exerciseId;
  } else if (input.decision === "LINK_AS_ALIAS_OF_EXISTING") {
    const targetId = input.targetExerciseId!;
    const target = await prisma.exercise.findUnique({ where: { id: targetId }, select: { id: true, status: true } });
    if (!target) {
      throw new ReviewValidationError(`targetExerciseId ${targetId} does not exist`);
    }
    targetExerciseId = targetId;
    const aliasNormalized = normalizeVietnamese(row.nameVi);
    const [existingAlias, existingSource] = await Promise.all([
      prisma.exerciseAlias.findFirst({ where: { exerciseId: targetId, language: "vi", aliasNormalized } }),
      prisma.exerciseSource.findFirst({ where: { exerciseId: targetId, sourceName: SOURCE, externalId: row.externalId } }),
    ]);
    if (!existingAlias) {
      await prisma.exerciseAlias.create({
        data: {
          exerciseId: targetId,
          language: "vi",
          alias: row.nameVi,
          aliasNormalized,
          aliasType: "localized_name",
          source: SOURCE,
        },
      });
    }
    if (!existingSource) {
      await prisma.exerciseSource.create({
        data: {
          exerciseId: targetId,
          sourceName: SOURCE,
          externalId: row.externalId,
          dataLicense: "original_curated",
          sourceVersion: "gate7-review",
          rawHash: crypto.createHash("sha256").update(JSON.stringify(row)).digest("hex"),
        },
      });
    }
  }
  // MARK_AS_DUPLICATE_SKIP / NEEDS_MORE_INFO / REJECT_RECORD: không ghi dữ liệu.

  // Insert append-only — xem doc của model. Idempotency (không có dòng trùng cho một quyết
  // định giống hệt gửi lại) đã được xử lý ở trên qua early return
  // `existing.decision === input.decision`.
  await prisma.exerciseReviewDecision.create({
    data: {
      externalRef: input.externalRef,
      source: SOURCE,
      decision: input.decision,
      targetExerciseId,
      createdExerciseId,
      note: input.note ?? null,
      duplicateDecisionAtReview,
      candidateSnapshot: candidateSnapshot as any,
      reviewerId: input.reviewerId ?? null,
    },
  });

  return {
    externalRef: input.externalRef,
    decision: input.decision,
    createdExerciseId,
    targetExerciseId,
    alreadyDecided: false,
  };
}
