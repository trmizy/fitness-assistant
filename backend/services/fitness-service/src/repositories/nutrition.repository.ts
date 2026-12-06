import { prisma } from "./prisma";
import { randomUUID } from "crypto";

type NutritionGoalRow = {
  id: string;
  userId: string;
  calories: number;
  protein: number;
  carbs: number;
  fat: number;
  waterMl: number | null;
  status?: string;
  validFrom?: Date;
  triggeredBy?: string | null;
  reason?: string | null;
  goalMode?: string;
  trainingCycleId?: string | null;
  createdByUserId?: string | null;
  previousGoalId?: string | null;
  sourceAssessmentId?: string | null;
};

export const nutritionRepository = {
  findMany: (where: Record<string, any>) =>
    prisma.nutritionLog.findMany({
      where,
      orderBy: { date: "desc" },
      take: 100,
    }),

  findOne: (id: string, userId: string) =>
    prisma.nutritionLog.findFirst({ where: { id, userId } }),

  create: (userId: string, data: any) =>
    prisma.nutritionLog.create({
      data: {
        userId,
        date: data.date ? new Date(data.date) : new Date(),
        mealType: data.mealType,
        foodName: data.foodName,
        calories: data.calories,
        protein: data.protein,
        carbs: data.carbs,
        fats: data.fats,
        notes: data.notes,
      },
    }),

  delete: (id: string) => prisma.nutritionLog.delete({ where: { id } }),

  // Cập nhật một phần — chỉ chấp nhận các field snapshot có thể sửa.
  update: (id: string, data: any) => {
    const patch: Record<string, any> = {};
    if (data.mealType !== undefined) patch.mealType = data.mealType;
    if (data.foodName !== undefined) patch.foodName = data.foodName;
    if (data.calories !== undefined) patch.calories = data.calories;
    if (data.protein !== undefined) patch.protein = data.protein;
    if (data.carbs !== undefined) patch.carbs = data.carbs;
    if (data.fats !== undefined) patch.fats = data.fats;
    if (data.notes !== undefined) patch.notes = data.notes;
    if (data.date !== undefined) patch.date = new Date(data.date);
    return prisma.nutritionLog.update({ where: { id }, data: patch });
  },

  findForStats: (userId: string, startDate: Date) =>
    prisma.nutritionLog.findMany({
      where: { userId, date: { gte: startDate } },
    }),

  // Chỉ đơn kê đang ACTIVE hiện tại — caller muốn lịch sử thì dùng
  // findGoalHistoryByUserId.
  findGoalByUserId: async (
    userId: string,
  ): Promise<NutritionGoalRow | null> => {
    const rows = await prisma.$queryRaw<NutritionGoalRow[]>`
      SELECT
        id,
        user_id AS "userId",
        calories,
        protein,
        carbs,
        fat,
        water_ml AS "waterMl",
        status,
        valid_from AS "validFrom",
        triggered_by AS "triggeredBy",
        reason,
        goal_mode AS "goalMode",
        training_cycle_id AS "trainingCycleId",
        created_by_user_id AS "createdByUserId",
        previous_goal_id AS "previousGoalId",
        source_assessment_id AS "sourceAssessmentId"
      FROM nutrition_goals
      WHERE user_id = ${userId} AND status = 'ACTIVE'
      LIMIT 1
    `;
    return rows[0] ?? null;
  },

  /** Theo id, mọi status — để hiển thị "Hiện tại: X -> Đề xuất: Y" trong một UI review
     * của PT, cần đọc một dòng cụ thể (có thể đã SUPERSEDED). */
  findGoalById: async (id: string): Promise<NutritionGoalRow | null> => {
    const rows = await prisma.$queryRaw<NutritionGoalRow[]>`
      SELECT
        id, user_id AS "userId", calories, protein, carbs, fat,
        water_ml AS "waterMl", status, valid_from AS "validFrom",
        triggered_by AS "triggeredBy", reason, goal_mode AS "goalMode",
        training_cycle_id AS "trainingCycleId",
        created_by_user_id AS "createdByUserId",
        previous_goal_id AS "previousGoalId",
        source_assessment_id AS "sourceAssessmentId"
      FROM nutrition_goals
      WHERE id = ${id}
    `;
    return rows[0] ?? null;
  },

  /** Toàn bộ lịch sử phiên bản, mới nhất trước — cho một view audit "vì sao calo của tôi
     * đổi" sau này. Hiện chưa route nào dùng. */
  findGoalHistoryByUserId: async (userId: string): Promise<NutritionGoalRow[]> =>
    prisma.$queryRaw<NutritionGoalRow[]>`
      SELECT
        id, user_id AS "userId", calories, protein, carbs, fat,
        water_ml AS "waterMl", status, valid_from AS "validFrom",
        triggered_by AS "triggeredBy", reason, goal_mode AS "goalMode",
        training_cycle_id AS "trainingCycleId",
        created_by_user_id AS "createdByUserId",
        previous_goal_id AS "previousGoalId",
        source_assessment_id AS "sourceAssessmentId"
      FROM nutrition_goals
      WHERE user_id = ${userId}
      ORDER BY valid_from DESC
    `,

  /**
     * Tạo một phiên bản mục tiêu dinh dưỡng active MỚI, thay thế (supersede) bất cứ thứ gì đang
     * ACTIVE của người dùng này thay vì ghi đè tại chỗ — dòng cũ (và mọi dòng trước nó) ở lại
     * bảng mãi mãi, `status = 'SUPERSEDED'`, để "mục tiêu calo của tôi 3 tuần trước là gì và vì
     * sao đổi" vẫn trả lời được. Phản chiếu mẫu DELIVERED/ACCEPTED/SUPERSEDED của
     * PersonalizedServicePlanVersion (ai-service). NutritionGoal là nguồn chuẩn của calo/macro.
     */
  upsertGoal: async (
    userId: string,
    data: {
      calories: number;
      protein: number;
      carbs: number;
      fat: number;
      waterMl?: number | null;
      goalMode?: "RECOMMENDED" | "CUSTOM";
    },
    options?: {
      reason?: string;
      triggeredBy?: "ONBOARDING" | "MANUAL" | "AI_ADAPTIVE" | "PT";
      trainingCycleId?: string | null;
      createdByUserId?: string | null;
      sourceAssessmentId?: string | null;
    },
  ): Promise<NutritionGoalRow> => {
    const newId = randomUUID();
    // Phase 2 (workflow dinh dưỡng của PT) — ghi lại bất cứ thứ gì ĐANG active ngay
    // trước lời gọi này làm previousGoalId. Chuỗi SUPERSEDED chỉ-thêm đã làm điều này dựng lại
    // được từ thứ tự validFrom, nhưng một con trỏ tường minh là thứ UI review "Hiện tại ->
    // Đề xuất" của PT đọc trực tiếp, không mơ hồ.
    const current = await nutritionRepository.findGoalByUserId(userId);
    await prisma.$transaction([
      prisma.$executeRaw`
        UPDATE nutrition_goals
        SET status = 'SUPERSEDED', superseded_at = NOW()
        WHERE user_id = ${userId} AND status = 'ACTIVE'
      `,
      prisma.$executeRaw`
        INSERT INTO nutrition_goals (
          id, user_id, calories, protein, carbs, fat, water_ml,
          status, valid_from, reason, triggered_by, goal_mode, training_cycle_id,
          created_by_user_id, previous_goal_id, source_assessment_id, created_at, updated_at
        )
        VALUES (
          ${newId}, ${userId}, ${data.calories}, ${data.protein}, ${data.carbs}, ${data.fat},
          ${data.waterMl ?? null}, 'ACTIVE', NOW(), ${options?.reason ?? null},
          ${options?.triggeredBy ?? "MANUAL"}, ${data.goalMode ?? "RECOMMENDED"},
          ${options?.trainingCycleId ?? null}, ${options?.createdByUserId ?? null},
          ${current?.id ?? null}, ${options?.sourceAssessmentId ?? null}, NOW(), NOW()
        )
      `,
    ]);
    const rows = await prisma.$queryRaw<NutritionGoalRow[]>`
      SELECT
        id, user_id AS "userId", calories, protein, carbs, fat,
        water_ml AS "waterMl", status, valid_from AS "validFrom",
        triggered_by AS "triggeredBy", reason, goal_mode AS "goalMode",
        training_cycle_id AS "trainingCycleId",
        created_by_user_id AS "createdByUserId",
        previous_goal_id AS "previousGoalId",
        source_assessment_id AS "sourceAssessmentId"
      FROM nutrition_goals
      WHERE id = ${newId}
    `;
    return rows[0];
  },

  /**
     * Get-or-create nguyên tử cho goal active ĐẦU TIÊN của người dùng (onboarding bootstrap).
     * Một khóa advisory trong phạm vi transaction theo từng người dùng tuần tự hóa các bên tạo đồng
     * thời CHỈ CHO CÙNG MỘT NGƯỜI DÙNG (người dùng khác nhau không bao giờ chặn nhau); bên thắng
     * insert, mọi bên còn lại đọc lại trong khóa, thấy dòng ACTIVE của bên thắng và nhận
     * `created: false`. Unique index một phần `nutrition_goals_user_id_active_unique` vẫn là tuyến
     * phòng thủ cuối — method này chỉ ngăn các race dự kiến lộ ra thành 23505/P2010.
     * Không bao giờ supersede một goal ACTIVE sẵn có (bootstrap không được làm xáo trộn một goal).
     */
  createFirstActiveGoalIfAbsent: async (
    userId: string,
    data: { calories: number; protein: number; carbs: number; fat: number; waterMl?: number | null },
    options: { reason?: string; trainingCycleId?: string | null },
  ): Promise<{ goal: NutritionGoalRow; created: boolean }> => {
    const newId = randomUUID();
    return prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"nutrition-bootstrap:" + userId}, 0))`;
      const existing = await tx.$queryRaw<NutritionGoalRow[]>`
        SELECT
          id, user_id AS "userId", calories, protein, carbs, fat,
          water_ml AS "waterMl", status, valid_from AS "validFrom",
          triggered_by AS "triggeredBy", reason, goal_mode AS "goalMode",
          training_cycle_id AS "trainingCycleId",
          created_by_user_id AS "createdByUserId",
          previous_goal_id AS "previousGoalId",
          source_assessment_id AS "sourceAssessmentId"
        FROM nutrition_goals
        WHERE user_id = ${userId} AND status = 'ACTIVE'
        LIMIT 1
      `;
      if (existing[0]) return { goal: existing[0], created: false };
      const rows = await tx.$queryRaw<NutritionGoalRow[]>`
        INSERT INTO nutrition_goals (
          id, user_id, calories, protein, carbs, fat, water_ml,
          status, valid_from, reason, triggered_by, goal_mode, training_cycle_id,
          created_at, updated_at
        )
        VALUES (
          ${newId}, ${userId}, ${data.calories}, ${data.protein}, ${data.carbs}, ${data.fat},
          ${data.waterMl ?? null}, 'ACTIVE', NOW(), ${options.reason ?? null},
          'ONBOARDING', 'RECOMMENDED', ${options.trainingCycleId ?? null}, NOW(), NOW()
        )
        RETURNING
          id, user_id AS "userId", calories, protein, carbs, fat,
          water_ml AS "waterMl", status, valid_from AS "validFrom",
          triggered_by AS "triggeredBy", reason, goal_mode AS "goalMode",
          training_cycle_id AS "trainingCycleId",
          created_by_user_id AS "createdByUserId",
          previous_goal_id AS "previousGoalId",
          source_assessment_id AS "sourceAssessmentId"
      `;
      return { goal: rows[0], created: true };
    });
  },
};
