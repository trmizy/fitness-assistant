import { logger } from "@gym-coach/shared";
import { prisma } from "./prisma";
import { redisClient } from "./redis";

// N1 — cache này tùy chọn theo thiết kế (mọi lần đọc đều rơi về Prisma khi miss), nhưng một lỗi Redis từ
// get/setEx trước đây không được xử lý ở đây và lan lên caller thành lỗi request. Best-effort, cùng mẫu
// fail-soft đã dùng cho các lời gọi cache của training-cycle.service.ts và việc xóa cache trong create() của chính file này bên dưới.
async function cacheGet(key: string): Promise<string | null> {
  try {
    return await redisClient.get(key);
  } catch (err) {
    logger.warn({ err: (err as Error)?.message, key }, "[exercise.repository] cache read failed; falling back to DB");
    return null;
  }
}
async function cacheSetEx(key: string, seconds: number, value: string): Promise<void> {
  try {
    await redisClient.setEx(key, seconds, value);
  } catch (err) {
    logger.warn({ err: (err as Error)?.message, key }, "[exercise.repository] cache write failed; continuing without caching");
  }
}

export const exerciseRepository = {
  async findMany(
    where: Record<string, any>,
    options?: { skip?: number; take?: number },
  ) {
    const cacheKey = `exercises:${JSON.stringify({ where, options })}`;
    const cached = await cacheGet(cacheKey);
    if (cached) {
      return { data: JSON.parse(cached), fromCache: true };
    }

    const exercises = await prisma.exercise.findMany({
      where,
      orderBy: { exerciseName: "asc" },
      skip: options?.skip,
      take: options?.take,
    });

    await cacheSetEx(cacheKey, 300, JSON.stringify(exercises));
    return { data: exercises, fromCache: false };
  },

  count(where: Record<string, any>) {
    return prisma.exercise.count({ where });
  },

  async getFilterOptions() {
    const [bodyParts, equipments, activityTypes, types, muscleRows, difficultyRows, loggingModeRows] =
      await Promise.all([
        prisma.exercise.findMany({
          distinct: ["bodyPart"],
          select: { bodyPart: true },
          orderBy: { bodyPart: "asc" },
        }),
        prisma.exercise.findMany({
          distinct: ["typeOfEquipment"],
          select: { typeOfEquipment: true },
          orderBy: { typeOfEquipment: "asc" },
        }),
        prisma.exercise.findMany({
          distinct: ["typeOfActivity"],
          select: { typeOfActivity: true },
          orderBy: { typeOfActivity: "asc" },
        }),
        prisma.exercise.findMany({
          distinct: ["type"],
          select: { type: true },
          orderBy: { type: "asc" },
        }),
        prisma.exercise.findMany({ select: { muscleGroupsActivated: true } }),
        // Product Completeness pass — bộ lọc độ khó/chế độ log của Exercise Library
        // (spec §16), cùng quy ước giá trị riêng biệt như các field ở trên.
        prisma.exercise.findMany({
          distinct: ["difficultyLevel"],
          select: { difficultyLevel: true },
          where: { difficultyLevel: { not: null } },
          orderBy: { difficultyLevel: "asc" },
        }),
        prisma.exercise.findMany({
          distinct: ["loggingMode"],
          select: { loggingMode: true },
          orderBy: { loggingMode: "asc" },
        }),
      ]);

    return {
      bodyParts: bodyParts.map((row) => row.bodyPart),
      equipments: equipments.map((row) => row.typeOfEquipment),
      activityTypes: activityTypes.map((row) => row.typeOfActivity),
      types: types.map((row) => row.type),
      muscleGroups: Array.from(
        new Set(muscleRows.flatMap((row) => row.muscleGroupsActivated)),
      ).sort(),
      difficultyLevels: difficultyRows
        .map((row) => row.difficultyLevel)
        .filter((v): v is string => !!v),
      loggingModes: loggingModeRows.map((row) => row.loggingMode),
    };
  },

  async findById(id: string) {
    const cacheKey = `exercise:${id}`;
    const cached = await cacheGet(cacheKey);
    if (cached) return JSON.parse(cached);

    const exercise = await prisma.exercise.findUnique({ where: { id } });
    if (exercise)
      await cacheSetEx(cacheKey, 300, JSON.stringify(exercise));
    return exercise;
  },

  // Product Completeness pass — "Aliases if available" / "Media/license attribution" của trang
  // Exercise Detail (spec §17). Một khóa cache/method riêng thay vì nới `include` của findById:
  // caller khác của findById (kiểm tra tồn tại của getMuscleMap) chỉ đọc `.exerciseName` và không
  // nên trả giá alias/source ở mỗi lần tra bản đồ cơ, và một khóa cache dùng chung với hai hình dạng
  // khác nhau sẽ là một cái bẫy thật.
  async findByIdWithDetails(id: string) {
    const cacheKey = `exercise-detail:${id}`;
    const cached = await cacheGet(cacheKey);
    if (cached) return JSON.parse(cached);

    const exercise = await prisma.exercise.findUnique({
      where: { id },
      include: {
        aliases: { orderBy: [{ language: "asc" }, { aliasType: "asc" }] },
        sources: { orderBy: { importedAt: "asc" } },
      },
    });
    if (exercise)
      await cacheSetEx(cacheKey, 300, JSON.stringify(exercise));
    return exercise;
  },

  findManyByIds(ids: string[]) {
    return prisma.exercise.findMany({
      where: { id: { in: ids } },
      select: { id: true },
    });
  },

  async create(data: any) {
    const created = await prisma.exercise.create({ data });
    // Xóa cache best-effort — không gian khóa nhỏ, xóa theo pattern cho dễ.
    try {
      const keys = await redisClient.keys("exercises:*");
      if (keys.length) await redisClient.del(keys);
    } catch {}
    return created;
  },

  // Gate 6 (lộ trình mở rộng dữ liệu bài tập/giải phẫu) — các liên kết ExerciseMuscle thật cho UI bản
  // đồ cơ, giữ nguyên vai trò chính/phụ (không thể có từ cột phẳng muscleGroupsActivated cũ). Trả []
  // cho bài chưa có ánh xạ — việc của UI là hiển thị trạng thái "chưa có dữ liệu" tường minh, không bao giờ đoán từ tên bài.
  async findMuscleLinks(exerciseId: string) {
    return prisma.exerciseMuscle.findMany({
      where: { exerciseId },
      include: { muscle: true },
      orderBy: [{ role: "asc" }],
    });
  },

  async listAllMuscles() {
    return prisma.muscle.findMany({ orderBy: [{ anatomyRegion: "asc" }, { code: "asc" }] });
  },

  // Product Completeness pass — danh sách "bài tập liên quan" của trang chi tiết Muscle Library.
  // `:muscleId` trong route có thể là `id` uuid của Muscle hoặc `code` ổn định của nó (trang danh sách Muscle
  // Library liên kết theo `code` vì GET /exercises/muscles khóa các dòng của nó theo đó) — resolve cả hai theo
  // cùng cách GET /exercises/:id/muscle-map đã xem bảng ExerciseMuscle là nguồn sự thật duy nhất cho ánh xạ cơ,
  // không bao giờ là mảng muscleGroupsActivated cũ.
  findMuscleByIdOrCode(idOrCode: string) {
    return prisma.muscle.findFirst({
      where: { OR: [{ id: idOrCode }, { code: idOrCode }] },
    });
  },

  async findExercisesByMuscleId(
    muscleId: string,
    options?: { skip?: number; take?: number },
  ) {
    // Cùng cổng khả năng nhìn thấy như đường duyệt GET /exercises công khai
    // (listExercises của exercise.service.ts): chỉ PUBLISHED + SYSTEM, không bao giờ USER_CUSTOM của người khác.
    const where = {
      status: "PUBLISHED",
      source: "SYSTEM",
      muscleLinks: { some: { muscleId } },
    };
    const [rows, total] = await Promise.all([
      prisma.exercise.findMany({
        where,
        orderBy: { exerciseName: "asc" },
        skip: options?.skip,
        take: options?.take,
        include: {
          muscleLinks: { where: { muscleId }, select: { role: true } },
        },
      }),
      prisma.exercise.count({ where }),
    ]);
    const exercises = rows.map(({ muscleLinks, ...exercise }) => ({
      ...exercise,
      // Bài này tập cơ đó với vai trò chính hay phụ — một cơ chỉ có một vai trò cho mỗi bài
      // (`@@unique([exerciseId, muscleId, role])` không hẳn là vậy, nhưng thực tế dữ liệu seed không bao
      // giờ liên kết cùng một cặp với cả hai vai trò), nên lần khớp đầu tiên (duy nhất) là chuẩn.
      muscleRole: muscleLinks[0]?.role ?? null,
    }));
    return { exercises, total };
  },
};
