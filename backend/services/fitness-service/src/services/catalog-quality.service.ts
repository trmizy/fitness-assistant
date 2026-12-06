/**
 * Roadmap P1.8 "Logging-mode catalog discoverability"
 * (docs/features/CATALOG_QUALITY_MATRIX_IMPACT_ANALYSIS.md).
 *
 * P0 chứng minh TIME_LOAD chạy được về mặt kỹ thuật, nhưng 3 dòng catalog của nó vẫn là
 * STAGING. Chỉ dẫn của chính roadmap rất rõ: "Do not publish rows just to claim feature
 * availability" — trước bất kỳ thay đổi status nào, kiểm tra vì sao các dòng còn staging, audit
 * giấy phép/nguồn gốc, xác minh phân loại, xác minh hướng dẫn/media, và (file này) "tạo một ma trận
 * chất lượng catalog" để quyết định đó được đưa ra bằng dữ liệu thật, cho TOÀN BỘ backlog STAGING
 * của catalog, không chỉ 3 dòng của TIME_LOAD.
 *
 * File này cố ý KHÔNG thêm endpoint "chuyển status sang PUBLISHED" — hiện không có hành động admin
 * nào như vậy trong codebase (883 dòng có sẵn được backfill một lần bằng script một lần, xem comment
 * của exercise.service.ts), và chính audit của lượt này tìm ra một cổng publish thật, đang chịu
 * tải sẵn trong dữ liệu: trong nhóm `original_curated`, việc có `video_url` là chỉ báo gần hoàn
 * hảo của status publish (25/26 dòng published có, 119/119 dòng staging không) — thêm một hành động
 * lật status mà không giải quyết media sẽ chỉ là đường tắt quanh chuẩn đã có đó. Xem mục "Real
 * findings" của impact analysis.
 */
import { prisma } from "../repositories/prisma";
import { boundedInt } from "./exercise.service";

export interface CatalogQualityRow {
  id: string;
  exerciseName: string;
  loggingMode: string;
  publicationStatus: string;
  equipment: string;
  muscles: string[];
  hasVideo: boolean;
  dataLicense: string | null;
  mediaLicense: string | null;
  sourceName: string | null;
  reviewStatus: string;
}

export interface CatalogQualitySummary {
  total: number;
  byPublicationStatus: Record<string, number>;
  byLoggingMode: Record<string, number>;
  missingVideo: number;
  missingMediaLicense: number;
  noReviewRecord: number;
}

export interface CatalogQualityMatrixResult {
  rows: CatalogQualityRow[];
  pagination: { page: number; limit: number; total: number };
  summary: CatalogQualitySummary;
}

/** "Import của bài tập này đã từng nhận một quyết định tường minh của con người chưa?"
 * `ExerciseReviewDecision` của Gate 7 khóa theo (source, externalRef), CÙNG cặp mà
 * `ExerciseSource` liên kết vào một Exercise — join qua đó, không qua Exercise.id trực tiếp
 * (ExerciseReviewDecision không bao giờ lưu nó). Một bài có thể có không, một hoặc (hiếm)
 * nhiều dòng ExerciseSource; hàm này báo trạng thái review của dòng source nào resolve được
 * một cái, ưu tiên dòng thật sự có quyết định được ghi. */
async function loadReviewStatusByExerciseId(exerciseIds: string[]): Promise<Map<string, string>> {
  if (exerciseIds.length === 0) return new Map();
  const sources = await prisma.exerciseSource.findMany({
    where: { exerciseId: { in: exerciseIds } },
    select: { exerciseId: true, sourceName: true, externalId: true },
  });
  const exerciseIdsWithSource = new Set(sources.map((s) => s.exerciseId));

  const pairs = sources.filter((s) => s.externalId);
  const decisions =
    pairs.length === 0
      ? []
      : await prisma.exerciseReviewDecision.findMany({
          where: {
            OR: [...new Set(pairs.map((p) => p.sourceName))].map((sourceName) => ({
              source: sourceName,
              externalRef: { in: pairs.filter((p) => p.sourceName === sourceName).map((p) => p.externalId as string) },
            })),
          },
          orderBy: { createdAt: "asc" },
          select: { source: true, externalRef: true, decision: true },
        });
  const latestDecisionByKey = new Map<string, string>();
  for (const d of decisions) latestDecisionByKey.set(`${d.source}|${d.externalRef}`, d.decision); // asc order — last write wins

  const result = new Map<string, string>();
  for (const s of sources) {
    if (result.has(s.exerciseId)) continue; // keep the first source row's status if an exercise somehow has >1
    const key = s.externalId ? `${s.sourceName}|${s.externalId}` : null;
    result.set(s.exerciseId, (key && latestDecisionByKey.get(key)) || "NO_REVIEW_RECORD");
  }
  for (const id of exerciseIds) {
    if (!exerciseIdsWithSource.has(id)) result.set(id, "NO_SOURCE_RECORD");
  }
  return result;
}

export async function getCatalogQualityMatrix(filters: {
  loggingMode?: string;
  status?: string;
  search?: string;
  page?: string | number;
  limit?: string | number;
}): Promise<CatalogQualityMatrixResult> {
  const page = boundedInt(filters.page, 1, 1, 10_000);
  const limit = boundedInt(filters.limit, 50, 1, 200);

  const where: any = {};
  if (filters.loggingMode) where.loggingMode = filters.loggingMode;
  if (filters.status) where.status = filters.status;
  if (filters.search) where.exerciseName = { contains: filters.search, mode: "insensitive" };

  const [pageRows, total, allMatchingForSummary] = await Promise.all([
    prisma.exercise.findMany({
      where,
      select: {
        id: true,
        exerciseName: true,
        loggingMode: true,
        status: true,
        typeOfEquipment: true,
        muscleGroupsActivated: true,
        videoUrl: true,
      },
      orderBy: [{ status: "asc" }, { loggingMode: "asc" }, { exerciseName: "asc" }],
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.exercise.count({ where }),
    // Tóm tắt được tính trên TOÀN BỘ tập đã lọc (không chỉ trang này) — một reviewer
    // lọc theo loggingMode=TIME_LOAD phải thấy số đếm cho cả 3 dòng, không chỉ trang đang xem.
    prisma.exercise.findMany({ where, select: { id: true, status: true, loggingMode: true, videoUrl: true } }),
  ]);

  const sourcesByExerciseId = await prisma.exerciseSource.findMany({
    where: { exerciseId: { in: pageRows.map((r) => r.id) } },
    select: { exerciseId: true, sourceName: true, dataLicense: true, mediaLicense: true },
  });
  const sourceMap = new Map(sourcesByExerciseId.map((s) => [s.exerciseId, s]));
  const reviewStatusMap = await loadReviewStatusByExerciseId(pageRows.map((r) => r.id));

  const rows: CatalogQualityRow[] = pageRows.map((r) => {
    const source = sourceMap.get(r.id) ?? null;
    return {
      id: r.id,
      exerciseName: r.exerciseName,
      loggingMode: r.loggingMode,
      publicationStatus: r.status,
      equipment: r.typeOfEquipment,
      muscles: r.muscleGroupsActivated,
      hasVideo: !!r.videoUrl,
      dataLicense: source?.dataLicense ?? null,
      mediaLicense: source?.mediaLicense ?? null,
      sourceName: source?.sourceName ?? null,
      reviewStatus: reviewStatusMap.get(r.id) ?? "NO_SOURCE_RECORD",
    };
  });

  // Số đếm review-status/media-license của phần tóm tắt cần CÙNG các tra cứu
  // source/review theo từng bài như trang, nhưng trên toàn bộ tập đã lọc — bị giới hạn bởi tổng
  // số dòng STAGING+PUBLISHED (~1000), nên một lượt gom thêm là rẻ và vẫn tránh N+1 truy vấn.
  const allIds = allMatchingForSummary.map((r) => r.id);
  const allSources = await prisma.exerciseSource.findMany({
    where: { exerciseId: { in: allIds } },
    select: { exerciseId: true, mediaLicense: true },
  });
  const mediaLicenseByExerciseId = new Map(allSources.map((s) => [s.exerciseId, s.mediaLicense]));
  const allReviewStatusMap = await loadReviewStatusByExerciseId(allIds);

  const byPublicationStatus: Record<string, number> = {};
  const byLoggingMode: Record<string, number> = {};
  let missingVideo = 0;
  let missingMediaLicense = 0;
  let noReviewRecord = 0;
  for (const r of allMatchingForSummary) {
    byPublicationStatus[r.status] = (byPublicationStatus[r.status] ?? 0) + 1;
    byLoggingMode[r.loggingMode] = (byLoggingMode[r.loggingMode] ?? 0) + 1;
    if (!r.videoUrl) missingVideo += 1;
    const mediaLicense = mediaLicenseByExerciseId.get(r.id);
    if (!mediaLicense) missingMediaLicense += 1;
    if (allReviewStatusMap.get(r.id)?.startsWith("NO_")) noReviewRecord += 1;
  }

  return {
    rows,
    pagination: { page, limit, total },
    summary: {
      total: allMatchingForSummary.length,
      byPublicationStatus,
      byLoggingMode,
      missingVideo,
      missingMediaLicense,
      noReviewRecord,
    },
  };
}
