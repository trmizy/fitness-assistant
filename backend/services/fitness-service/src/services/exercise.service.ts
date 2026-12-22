import { logger } from "@gym-coach/shared";
import { exerciseRepository } from "../repositories/exercise.repository";
import { prisma } from "../repositories/prisma";
import { detectDuplicate, type ExerciseMatchCandidate } from "./exercise-duplicate-detector";
import { dedupeByNormalizedName, rankExerciseSearch } from "../utils/exercise-search-ranking.util";

const BODY_PARTS = new Set(["UPPER_BODY", "LOWER_BODY", "CORE", "FULL_BODY"]);
const EQUIPMENTS = new Set([
  "BODYWEIGHT",
  "BARBELL",
  "DUMBBELLS",
  "KETTLEBELL",
  "MACHINE",
  "RESISTANCE_BAND",
  "CABLE",
  "MEDICINE_BALL",
  "FOAM_ROLLER",
]);
const ACTIVITY_TYPES = new Set([
  "STRENGTH",
  "CARDIO",
  "MOBILITY",
  "STRENGTH_CARDIO",
  "STRENGTH_MOBILITY",
]);
const MOVEMENT_TYPES = new Set(["PUSH", "PULL", "HOLD", "STRETCH"]);
// Roadmap P1.5 "Custom exercises" — đúng 5 giá trị mà loggingMode của mọi bài tập
// khác đã được validate ở nơi khác (không có hằng số dùng chung để import; phản chiếu
// union inline của chính ai.client.ts).
const LOGGING_MODES = new Set(["REPS_LOAD", "BODYWEIGHT_REPS", "TIME", "TIME_LOAD", "DISTANCE_TIME"]);
const MUSCLE_GROUP_ALIASES: Record<string, string[]> = {
  back: ["lats", "middle back", "lower back", "traps"],
  arms: ["biceps", "triceps", "forearms"],
  legs: [
    "quadriceps",
    "hamstrings",
    "glutes",
    "calves",
    "adductors",
    "abductors",
  ],
  chest: ["chest"],
  shoulders: ["shoulders"],
  biceps: ["biceps"],
  triceps: ["triceps"],
  core: ["abdominals"],
};

function normalizeEnum(value?: string) {
  return value
    ?.trim()
    .replace(/[\s-]+/g, "_")
    .toUpperCase();
}

function normalizeEquipment(value?: string) {
  const normalized = normalizeEnum(value);
  if (normalized === "DUMBBELL" || normalized === "DUMBBELL_SINGLE")
    return "DUMBBELLS";
  if (normalized === "BAND") return "RESISTANCE_BAND";
  return normalized;
}

export function boundedInt(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

export const exerciseService = {
  async listExercises(filters: {
    bodyPart?: string;
    muscleGroup?: string;
    activityType?: string;
    typeOfActivity?: string;
    equipment?: string;
    typeOfEquipment?: string;
    type?: string;
    search?: string;
    ids?: string;
    // Product Completeness pass — "Difficulty filter if real" / "Logging-mode
    // filter" của Exercise Library (spec §16). Cả hai là cột thật, đã seed
    // (difficultyLevel, loggingMode) mà trước đây chưa có bộ lọc nào nối vào.
    difficulty?: string;
    loggingMode?: string;
    hasVideo?: string | boolean;
    page?: string | number;
    limit?: string | number;
  }) {
    const idsFilter = filters.ids
      ?.split(",")
      .map((id) => id.trim())
      .filter(Boolean);
    // Tra cứu theo lô id (vd hiển thị AI plan giải quyết exerciseId -> metadata
    // cơ/thiết bị) là kiểu truy cập khác với duyệt/tìm catalog — nó cần mọi id được yêu
    // cầu trả về trong một trang, không phải giới hạn duyệt mặc định 30/trang.
    const page = idsFilter?.length ? 1 : boundedInt(filters.page, 1, 1, 10_000);
    const limit = idsFilter?.length
      ? boundedInt(idsFilter.length, 30, 1, 100)
      : boundedInt(filters.limit, 30, 1, 100);
    const and: any[] = [];
    if (idsFilter?.length) {
      and.push({ id: { in: idsFilter } });
      // Cố ý KHÔNG chặn theo status: đây là đường giải quyết theo id (vd hiển thị một bài
            // tập đã được tham chiếu bởi một plan/lịch sử workout có sẵn) — một bài đã nằm trong
            // lịch sử của ai đó phải tiếp tục resolve được bất kể status catalog hiện tại, cùng quy
            // tắc "không bao giờ để thay đổi catalog làm hỏng lịch sử" áp ở mọi nơi khác của roadmap này.
    } else {
      // Gate 6/12 hardening: đường duyệt/tìm/khám phá chung không bao giờ được hiện một
      // import chưa review. Cả 883 dòng có sẵn đã được backfill tường minh thành 'PUBLISHED',
      // nên đây thuần là bổ sung cho mọi thứ tồn tại trước hôm nay.
      and.push({ status: "PUBLISHED" });
      // Roadmap P1.5 "Custom exercises" — một bài USER_CUSTOM cố ý cũng được tạo với
      // status: "PUBLISHED" (để CHỦ của nó dùng/log ngay, không có bước admin duyệt cho bài
      // riêng tư của chính họ — xem Scope decision của impact analysis), nên `status` một mình
      // không bao giờ là thứ giữ nó ra khỏi tìm kiếm CÔNG KHAI, không xác thực, không biết chủ
      // sở hữu này. Mọi dòng có sẵn mặc định là source: "SYSTEM" — thuần bổ sung.
      and.push({ source: "SYSTEM" });
    }
    const bodyPart = normalizeEnum(filters.bodyPart);
    const equipment = normalizeEquipment(
      filters.equipment ?? filters.typeOfEquipment,
    );
    const activityType = normalizeEnum(
      filters.activityType ?? filters.typeOfActivity,
    );
    const type = normalizeEnum(filters.type);
    const muscleGroup = filters.muscleGroup?.trim().toLowerCase();
    const search = filters.search?.trim();

    if (bodyPart && BODY_PARTS.has(bodyPart)) and.push({ bodyPart });
    if (equipment && EQUIPMENTS.has(equipment))
      and.push({ typeOfEquipment: equipment });
    if (activityType && ACTIVITY_TYPES.has(activityType))
      and.push({ typeOfActivity: activityType });
    if (type && MOVEMENT_TYPES.has(type)) and.push({ type });
    // difficultyLevel là văn bản tự do mang tính tư vấn ("beginner"|"intermediate"|
    // "expert" theo comment schema), không bao giờ là enum được validate cứng, nên bộ lọc này
    // khớp không phân biệt hoa thường thay vì so với một Set cố định như các bộ lọc enum ở trên
    // — giá trị không nhận ra chỉ cho ra không kết quả thay vì bị bỏ âm thầm.
    const difficulty = filters.difficulty?.trim().toLowerCase();
    if (difficulty) and.push({ difficultyLevel: { equals: difficulty, mode: "insensitive" } });
    const loggingMode = filters.loggingMode?.trim().toUpperCase();
    if (loggingMode && LOGGING_MODES.has(loggingMode)) and.push({ loggingMode });
    if (filters.hasVideo === true || filters.hasVideo === "true") {
      and.push({ videoUrl: { not: null } });
    }
    if (muscleGroup) {
      const muscleValues = MUSCLE_GROUP_ALIASES[muscleGroup] || [muscleGroup];
      and.push({
        OR: muscleValues.map((value) => ({
          muscleGroupsActivated: { has: value },
        })),
      });
    }
    if (search) {
      const searchEnum = normalizeEnum(search);
      const searchOr: any[] = [
        { exerciseName: { contains: filters.search, mode: "insensitive" } },
        { instructions: { contains: filters.search, mode: "insensitive" } },
      ];
      // Nhiều từ ("bench dumbbell"): tên chứa MỌI từ dù không liền nhau (xếp hạng ở bước sau).
      const searchTokens = search.split(/\s+/).filter(Boolean);
      if (searchTokens.length > 1) {
        searchOr.push({ AND: searchTokens.map((token) => ({ exerciseName: { contains: token, mode: "insensitive" } })) });
      }
      if (searchEnum && BODY_PARTS.has(searchEnum))
        searchOr.push({ bodyPart: searchEnum });
      if (searchEnum && EQUIPMENTS.has(searchEnum))
        searchOr.push({ typeOfEquipment: searchEnum });
      if (searchEnum && ACTIVITY_TYPES.has(searchEnum))
        searchOr.push({ typeOfActivity: searchEnum });
      searchOr.push({ muscleGroupsActivated: { has: search.toLowerCase() } });
      and.push({ OR: searchOr });
    }

    const where = and.length > 0 ? { AND: and } : {};

    // Tra cứu theo id: giữ nguyên (mọi id được yêu cầu phải trả về đúng như đã yêu cầu, không khử trùng/xếp hạng lại).
    if (idsFilter?.length) {
      const [result, total, options] = await Promise.all([
        exerciseRepository.findMany(where, { skip: (page - 1) * limit, take: limit }),
        exerciseRepository.count(where),
        exerciseRepository.getFilterOptions(),
      ]);
      if (result.fromCache) logger.info("Cache hit for exercises");
      return { success: true, data: { exercises: result.data, pagination: { page, limit, total }, filters: options } };
    }

    // Duyệt/tìm catalog: một bài chỉ xuất hiện MỘT lần (catalog có nhiều dòng PUBLISHED cùng tên — không xóa dòng nào, chỉ khử trùng khi hiển thị),
    // và khi có `search` thì xếp theo độ liên quan (khớp tên trước, hướng dẫn chỉ khi không còn gì tốt hơn) thay vì A-Z trên mọi nơi khớp.
    const [all, options] = await Promise.all([
      exerciseRepository.findMany(where),
      exerciseRepository.getFilterOptions(),
    ]);
    if (all.fromCache) logger.info("Cache hit for exercises");
    const rows = all.data as Array<Record<string, any>>;
    let visible: Array<Record<string, any>>;
    if (search) {
      const searchEnum = normalizeEnum(search);
      const searchLower = search.toLowerCase();
      visible = rankExerciseSearch({
        rows: rows as any,
        query: search,
        isStructuredMatch: (row: any) =>
          (!!searchEnum && ((BODY_PARTS.has(searchEnum) && row.bodyPart === searchEnum)
            || (EQUIPMENTS.has(searchEnum) && row.typeOfEquipment === searchEnum)
            || (ACTIVITY_TYPES.has(searchEnum) && row.typeOfActivity === searchEnum)))
          || (Array.isArray(row.muscleGroupsActivated) && row.muscleGroupsActivated.includes(searchLower)),
      });
    } else {
      visible = dedupeByNormalizedName(rows as any);
    }
    const total = visible.length;
    const pageRows = visible.slice((page - 1) * limit, page * limit);
    return {
      success: true,
      data: {
        exercises: pageRows,
        pagination: { page, limit, total },
        filters: options,
      },
    };
  },

  async getFilterOptions() {
    return {
      success: true,
      data: await exerciseRepository.getFilterOptions(),
    };
  },

  // Product Completeness pass — giờ còn gồm alias và ghi nhận nguồn media/giấy phép
  // (spec §17) bên cạnh mọi field endpoint này đã trả. Thuần bổ sung cho hình dạng phản hồi.
  async getExercise(id: string) {
    const exercise = await exerciseRepository.findByIdWithDetails(id);
    if (!exercise) throw { status: 404, message: "Exercise not found" };
    return exercise;
  },

  async create(data: any) {
    return exerciseRepository.create(data);
  },

  // Gate 6 — dữ liệu bản đồ cơ thật cho UI SVG. Không bao giờ đoán: một bài không có
  // dòng ExerciseMuscle nào trả mảng primary/secondary rỗng cùng cờ tường minh
  // `mapped: false`, để frontend hiện trạng thái "chưa có dữ liệu nhóm cơ" rõ ràng thay
  // vì sập hay hiện trống không giải thích.
  async getMuscleMap(exerciseId: string) {
    const exercise = await exerciseRepository.findById(exerciseId);
    if (!exercise) throw { status: 404, message: "Exercise not found" };

    const links = await exerciseRepository.findMuscleLinks(exerciseId);
    const primary = links
      .filter((l) => l.role === "primary")
      .map((l) => ({ code: l.muscle.code, nameVi: l.muscle.nameVi, nameEn: l.muscle.nameEn, anatomyRegion: l.muscle.anatomyRegion }));
    const secondary = links
      .filter((l) => l.role === "secondary")
      .map((l) => ({ code: l.muscle.code, nameVi: l.muscle.nameVi, nameEn: l.muscle.nameEn, anatomyRegion: l.muscle.anatomyRegion }));

    return {
      exerciseId,
      exerciseName: exercise.exerciseName,
      mapped: links.length > 0,
      primary,
      secondary,
    };
  },

  async listMuscles() {
    const muscles = await exerciseRepository.listAllMuscles();
    return muscles.map((m) => ({
      // `id` là bổ sung (caller hiện có chỉ destructure các field bên dưới) — Muscle
      // Library cần một định danh ổn định để truyền cho listExercisesByMuscle, và `code` vốn
      // đã làm được việc đó, nhưng lộ `id` thật cũng giữ hai cái khớp với cách lưu
      // ExerciseMuscle.muscleId.
      id: m.id,
      code: m.code,
      nameVi: m.nameVi,
      nameEn: m.nameEn,
      anatomyRegion: m.anatomyRegion,
      parentMuscleId: m.parentMuscleId,
    }));
  },

  // Product Completeness pass — trang chi tiết Muscle Library. Dùng lại đúng ánh xạ dựa
  // trên ExerciseMuscle mà getMuscleMap đã tin (không bao giờ là mảng muscleGroupsActivated
  // cũ), chỉ đảo chiều: các bài tập CHO một cơ thay vì các cơ CHO một bài tập.
  async listExercisesByMuscle(
    muscleIdOrCode: string,
    filters: { page?: string | number; limit?: string | number },
  ) {
    const muscle = await exerciseRepository.findMuscleByIdOrCode(muscleIdOrCode);
    if (!muscle) throw { status: 404, message: "Muscle not found" };

    const page = boundedInt(filters.page, 1, 1, 10_000);
    const limit = boundedInt(filters.limit, 30, 1, 100);
    const { exercises, total } = await exerciseRepository.findExercisesByMuscleId(
      muscle.id,
      { skip: (page - 1) * limit, take: limit },
    );

    return {
      muscle: {
        id: muscle.id,
        code: muscle.code,
        nameVi: muscle.nameVi,
        nameEn: muscle.nameEn,
        anatomyRegion: muscle.anatomyRegion,
      },
      exercises,
      pagination: { page, limit, total },
    };
  },

  /**
     * Roadmap P1.5 "Custom exercises"
     * (docs/features/CUSTOM_EXERCISES_IMPACT_ANALYSIS.md). Dùng lại NGUYÊN
     * detectDuplicate (pipeline chống trùng khi import hàng loạt của catalog) — một
     * kết quả khớp độ tin cậy cao chặn việc tạo và trả (các) ứng viên cho NGƯỜI DÙNG
     * xác nhận, giống hệt một reviewer admin, trừ khi `confirmCreateAnyway` được đặt tường minh.
     */
  async createCustomExercise(
    userId: string,
    input: {
      exerciseName?: string;
      typeOfActivity?: string;
      typeOfEquipment?: string;
      bodyPart?: string;
      type?: string;
      muscleGroupsActivated?: string[];
      instructions?: string;
      loggingMode?: string;
      confirmCreateAnyway?: boolean;
    },
  ) {
    const exerciseName = input.exerciseName?.trim();
    if (!exerciseName) throw { status: 400, message: "exerciseName is required" };
    const typeOfActivity = normalizeEnum(input.typeOfActivity);
    const typeOfEquipment = normalizeEquipment(input.typeOfEquipment);
    const bodyPart = normalizeEnum(input.bodyPart);
    const type = normalizeEnum(input.type);
    const loggingMode = input.loggingMode?.trim().toUpperCase();
    // Cùng các enum mà mọi bài tập khác (kể cả catalog đã seed 1002 dòng) được validate
    // — một bài tự tạo không bao giờ qua mặt điều này ("không cho bài tự tạo qua mặt
    // validate an toàn/dữ liệu" của chính roadmap).
    if (!typeOfActivity || !ACTIVITY_TYPES.has(typeOfActivity)) {
      throw { status: 400, message: `typeOfActivity must be one of: ${[...ACTIVITY_TYPES].join(", ")}` };
    }
    if (!typeOfEquipment || !EQUIPMENTS.has(typeOfEquipment)) {
      throw { status: 400, message: `typeOfEquipment must be one of: ${[...EQUIPMENTS].join(", ")}` };
    }
    if (!bodyPart || !BODY_PARTS.has(bodyPart)) {
      throw { status: 400, message: `bodyPart must be one of: ${[...BODY_PARTS].join(", ")}` };
    }
    if (!type || !MOVEMENT_TYPES.has(type)) {
      throw { status: 400, message: `type must be one of: ${[...MOVEMENT_TYPES].join(", ")}` };
    }
    if (!loggingMode || !LOGGING_MODES.has(loggingMode)) {
      throw { status: 400, message: `loggingMode must be one of: ${[...LOGGING_MODES].join(", ")}` };
    }
    const muscleGroupsActivated = Array.isArray(input.muscleGroupsActivated)
      ? input.muscleGroupsActivated.filter((m) => typeof m === "string" && m.trim().length > 0)
      : [];
    const instructions = input.instructions?.trim() || "Bài tập tùy chỉnh do người dùng tạo.";

    if (!input.confirmCreateAnyway) {
      const candidate: ExerciseMatchCandidate = {
        id: "__new__",
        name: exerciseName,
        source: "user_custom_pending",
        equipment: [typeOfEquipment.toLowerCase()],
        primaryMuscles: muscleGroupsActivated.map((m) => m.toLowerCase()),
        movementPattern: null,
        mechanics: null,
      };
      const liveRows = await prisma.exercise.findMany({
        where: { archivedAt: null },
        select: { id: true, exerciseName: true, typeOfEquipment: true, muscleGroupsActivated: true, movementPattern: true, mechanics: true },
      });
      const liveCandidates: ExerciseMatchCandidate[] = liveRows.map((r) => ({
        id: r.id,
        name: r.exerciseName,
        source: "live_catalog",
        equipment: [r.typeOfEquipment.toLowerCase()],
        primaryMuscles: r.muscleGroupsActivated.map((m) => m.toLowerCase()),
        movementPattern: r.movementPattern,
        mechanics: r.mechanics === "compound" || r.mechanics === "isolation" ? (r.mechanics as "compound" | "isolation") : null,
      }));
      const matches = liveCandidates
        .map((live) => ({ live, result: detectDuplicate(candidate, live) }))
        .filter(({ result }) => result.decision === "EXACT_SAME_SOURCE" || result.decision === "EXACT_CROSS_SOURCE");
      if (matches.length > 0) {
        return {
          blocked: true,
          candidates: matches.map(({ live, result }) => ({
            id: live.id,
            name: live.name,
            confidence: result.confidence,
            proposedAction: result.proposedAction,
          })),
        };
      }
    }

    const created = await prisma.exercise.create({
      data: {
        exerciseName,
        typeOfActivity: typeOfActivity as any,
        typeOfEquipment: typeOfEquipment as any,
        bodyPart: bodyPart as any,
        type: type as any,
        muscleGroupsActivated,
        instructions,
        loggingMode,
        status: "PUBLISHED",
        source: "USER_CUSTOM",
        ownerId: userId,
      },
    });
    return { blocked: false, exercise: created };
  },

  /** Chỉ theo chủ sở hữu — không bao giờ hiện qua tìm kiếm công khai
     * GET /exercises (xem Scope decision của impact analysis: không làm bẩn catalog theo
     * cách xây, không phải bằng một bộ lọc có thể bị quên ở nơi khác). */
  async listMyCustomExercises(userId: string) {
    return prisma.exercise.findMany({
      where: { source: "USER_CUSTOM", ownerId: userId, archivedAt: null },
      orderBy: { createdAt: "desc" },
    });
  },

  /** Chỉ xóa mềm — dòng (và mọi FK của WorkoutExercise/
     * WorkoutProgramExercise tới nó) vẫn nguyên; nó chỉ không còn xuất hiện trong
     * listMyCustomExercises. */
  async archiveCustomExercise(userId: string, exerciseId: string) {
    const existing = await prisma.exercise.findFirst({
      where: { id: exerciseId, source: "USER_CUSTOM" },
    });
    if (!existing) throw { status: 404, message: "Custom exercise not found" };
    if (existing.ownerId !== userId) {
      throw { status: 403, message: "You can only archive your own custom exercises" };
    }
    if (existing.archivedAt) return existing;
    return prisma.exercise.update({
      where: { id: exerciseId },
      data: { archivedAt: new Date() },
    });
  },
};
