// Các endpoint /internal/* dành cho service khác gọi (ai-service, user-service) — xác thực bằng internalAuthMiddleware,
// danh tính lấy từ req.user.id do middleware đặt, không từ body. Phần lớn là cấp dữ liệu catalog/dinh dưỡng cho AI sinh plan.
import { Request, Response } from "express";
import { exerciseRepository } from "../repositories/exercise.repository";
import { equipmentRepository } from "../repositories/equipment.repository";
import { logger } from "@gym-coach/shared";
import { prisma } from "../repositories/prisma";
import type { AuthRequest } from "../middleware/auth.middleware";
import {
  isExerciseAvailable,
  type ExerciseEquipmentLink,
} from "../utils/equipment-availability.util";
import { planEquipmentValidatorService, type PlanDayRef } from "../services/plan-equipment-validator.service";
import { workoutService } from "../services/workout.service";
import { createManualProgramSchema } from "../models/fitness.models";
import { z } from "zod";
import { formatZodErrors } from "../utils/workout-validation";
import { bootstrapNutritionForUser } from "../services/nutrition-onboarding-bootstrap.service";
import { maybeAutoTriggerInBodyReassessment } from "../services/inbody-reassessment.service";

// Thiết bị được phép theo địa điểm tập / lựa chọn thiết bị
const HOME_EQUIPMENT = [
  "BODYWEIGHT",
  "DUMBBELLS",
  "RESISTANCE_BAND",
  "KETTLEBELL",
  "MEDICINE_BALL",
  "FOAM_ROLLER",
];
// Fisher-Yates — dùng để khử thiên lệch cho các nhóm ứng viên được lấy theo thứ tự
// sắp xếp cố định (xem exercisesForAiPlans) trước khi cắt về giới hạn.
function shuffleInPlace<T>(arr: T[]): T[] {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/**
 * Các bài tập một người dùng được thấy (phạm vi user): chưa archive, và là bài SYSTEM đã PUBLISHED hoặc bài USER_CUSTOM CỦA CHÍNH họ.
 * Cùng quy tắc với plan-equipment-validator.service.ts / exercise-reference-resolver.service.ts (visibilityWhere, phạm vi user).
 */
export function muscleProfileVisibilityWhere(userId: string) {
  return {
    archivedAt: null,
    OR: [
      { status: "PUBLISHED" as const, source: "SYSTEM" },
      { source: "USER_CUSTOM", ownerId: userId },
    ],
  };
}

const MACHINE_ONLY_EQUIPMENT = ["MACHINE", "CABLE"];
const MIXED_GYM_EQUIPMENT = [
  "MACHINE",
  "CABLE",
  "BARBELL",
  "DUMBBELLS",
  "BODYWEIGHT",
  "KETTLEBELL",
];

export const internalController = {
  async exercisesForAiPlans(req: AuthRequest, res: Response): Promise<void> {
    try {
      const {
        goal,
        bodyPart,
        equipment,
        typeOfActivity,
        limit,
        muscleGroup,
        trainingLocation,
        equipmentPreference,
      } = req.query as Record<string, string>;

      // Dự án Gym-onboarding: nếu người dùng này đã hoàn thành bước chọn thiết bị chi
      // tiết (các dòng UserEquipment thật), nó chính xác hơn hẳn bộ chọn thô cũ
      // trainingLocation/equipmentPreference và thay thế hoàn toàn bộ đó — không bao giờ
      // dùng cả hai, vì giao nhau chỉ có thể thu hẹp pool sai (vd người có medicine ball
      // nhưng chọn equipmentPreference=MIXED_GYM, vốn không gồm MEDICINE_BALL, sẽ mất
      // những bài họ thật sự làm được). Người dùng chưa đặt thiết bị chi tiết (trường hợp
      // phổ biến với mọi người dùng cũ, và người mới bỏ qua bước onboarding đó) rơi về
      // đúng hành vi cũ — tương thích ngược hoàn toàn, xem §48.
      const userId = req.user?.id;
      let ownedEquipmentIds: Set<string> | null = null;
      if (userId && !equipment) {
        const ids = await equipmentRepository.listUserEquipmentIds(userId);
        if (ids.length > 0) ownedEquipmentIds = new Set(ids);
      }

      const where: Record<string, any> = {};
      if (bodyPart) where.bodyPart = bodyPart;
      if (typeOfActivity) where.typeOfActivity = typeOfActivity;

      // Bộ lọc thiết bị: tham số tường minh > UserEquipment chi tiết (lọc sau,
      // không áp vào `where`) > equipmentPreference > trainingLocation
      if (equipment) {
        where.typeOfEquipment = equipment;
      } else if (ownedEquipmentIds) {
        // không có mệnh đề where.typeOfEquipment — được lọc tất định ở bên dưới
      } else if (equipmentPreference) {
        const pref = String(equipmentPreference).toUpperCase();
        if (pref === "MACHINE_ONLY") {
          where.typeOfEquipment = { in: MACHINE_ONLY_EQUIPMENT };
        } else if (pref === "MIXED_GYM") {
          where.typeOfEquipment = { in: MIXED_GYM_EQUIPMENT };
        }
      } else if (trainingLocation) {
        const loc = String(trainingLocation).toUpperCase();
        if (loc === "HOME") {
          where.typeOfEquipment = { in: HOME_EQUIPMENT };
        }
        // GYM không có lựa chọn riêng → không giới hạn thiết bị
      }

      // Bộ lọc nhóm cơ (tường minh)
      if (muscleGroup) {
        where.muscleGroupsActivated = { has: muscleGroup };
      } else if (goal) {
        const g = String(goal).trim().toUpperCase();
        const resistanceEquip = [
          "BARBELL",
          "DUMBBELLS",
          "MACHINE",
          "KETTLEBELL",
          "CABLE",
        ];
        const coreGroups = [
          "legs",
          "chest",
          "back",
          "shoulders",
          "core",
          "arms",
        ];
        let mapped: Record<string, any> | null = null;

        if (
          g === "WEIGHT_LOSS" ||
          g === "RECOMPOSITION" ||
          g === "FAT_LOSS" ||
          g === "GIAM_MO" ||
          g === "LOSE_FAT"
        ) {
          mapped = {
            OR: [
              { typeOfActivity: "CARDIO" },
              { typeOfActivity: "STRENGTH" },
              { typeOfEquipment: { in: ["BODYWEIGHT", ...resistanceEquip] } },
              { muscleGroupsActivated: { hasSome: coreGroups } },
            ],
          };
        } else if (
          g === "MUSCLE_GAIN" ||
          g === "HYPERTROPHY" ||
          g === "TANG_CO" ||
          g === "MUSCLE"
        ) {
          // Với tăng cơ: ưu tiên NGHIÊM NGẶT bài sức mạnh/kháng lực, loại bài cardio thuần
          mapped = {
            AND: [
              { NOT: { typeOfActivity: "CARDIO" } },
              {
                OR: [
                  { typeOfActivity: "STRENGTH" },
                  { typeOfEquipment: { in: resistanceEquip } },
                  { muscleGroupsActivated: { hasSome: coreGroups } },
                ],
              },
            ],
          };
        } else if (g === "STRENGTH" || g === "INCREASE_STRENGTH") {
          mapped = {
            OR: [
              { typeOfActivity: "STRENGTH" },
              {
                typeOfEquipment: {
                  in: ["BARBELL", "MACHINE", "DUMBBELLS", "CABLE"],
                },
              },
            ],
          };
        } else if (g === "ENDURANCE" || g === "CARDIO" || g === "SUC_BENH") {
          mapped = {
            OR: [
              { typeOfActivity: "CARDIO" },
              { typeOfEquipment: { in: ["BODYWEIGHT"] } },
            ],
          };
        }

        if (mapped) Object.assign(where, mapped);
      }

      // Lấy với giới hạn cao hơn để worker có đủ catalog để lọc theo từng ngày
      let lim = 300;
      if (limit) {
        const n = Number(limit);
        if (Number.isFinite(n) && n > 0) lim = Math.min(500, Math.trunc(n));
      }

      // Gate 6/12 hardening (lộ trình mở rộng dữ liệu bài tập/giải phẫu): không bao
      // giờ để một bài tập mới import chưa review lọt vào một plan do AI sinh thật.
      // Người dùng không ghi đè được — đây là sàn cứng, không phải tùy chọn lọc. Cả 883
      // dòng có sẵn đã được migration thêm cột này backfill tường minh thành 'PUBLISHED',
      // nên với mọi bài tồn tại trước hôm nay điều này thuần là bổ sung; nó chỉ thu hẹp
      // pool cho các import MỚI còn ở STAGING/REVIEW_REQUIRED.
      where.status = "PUBLISHED";
      // Sự cố thật ngày 2026-10-22: pool ứng viên của endpoint này thiếu điều kiện loại
      // archivedAt mà phép kiểm tra visibility cuối của plan-equipment-validator.service.ts
      // đã đòi (status=PUBLISHED AND archivedAt=null) — một bài đã archive nhưng vẫn
      // PUBLISHED có thể vào pool ứng viên của worker AI, được chọn vào plan, rồi bị check
      // cuối từ chối, làm cả plan fail closed. Cùng bất biến "đã archive = không bao giờ vào
      // plan" như cổng status ở trên, chỉ là nửa còn thiếu của nó.
      where.archivedAt = null;

      const result = await exerciseRepository.findMany(where);
      // Sự cố thật ngày 2026-10-25: PUBLISHED một mình không phải "người dùng này thấy
      // được" — check cuối của plan-equipment-validator.service.ts chỉ chấp nhận
      // (PUBLISHED + SYSTEM) hoặc bài USER_CUSTOM CỦA CHÍNH người gọi. Một dòng
      // USER_CUSTOM PUBLISHED của người dùng khác (vd "Hip Thrust" tự tạo) lọt vào pool
      // ứng viên của mọi người dùng, được chọn vào plan, rồi fail check cuối ->
      // "equipment_constraint_violation" và cả plan fail closed. Ở đây lọc theo từng người
      // dùng, sau findMany (dùng chung, có cache), theo đúng cùng quy tắc visibility.
      let candidates = (result.data as any[]).filter(
        (ex) => ex.source === "SYSTEM" || (ex.source === "USER_CUSTOM" && !!userId && ex.ownerId === userId),
      );

      // Cổng thiết bị tất định (không bao giờ giao cho LLM — xem
      // equipment-availability.util.ts). Áp ở đây, trước bước xáo/cắt bên dưới, nên pool
      // ứng viên mà worker AI thật sự thấy không bao giờ chứa bài người dùng này không làm được.
      let equipmentFilteredCount = 0;
      if (ownedEquipmentIds) {
        const links = await prisma.exerciseEquipment.findMany({
          where: { exerciseId: { in: candidates.map((c) => c.id) } },
          select: { exerciseId: true, equipmentId: true, requirementType: true },
        });
        const linksByExercise = new Map<string, ExerciseEquipmentLink[]>();
        for (const link of links) {
          const arr = linksByExercise.get(link.exerciseId) ?? [];
          arr.push({ equipmentId: link.equipmentId, requirementType: link.requirementType });
          linksByExercise.set(link.exerciseId, arr);
        }
        const before = candidates.length;
        candidates = candidates.filter((ex) =>
          isExerciseAvailable(linksByExercise.get(ex.id) ?? [], ownedEquipmentIds!),
        );
        equipmentFilteredCount = before - candidates.length;
      }

      // exerciseRepository.findMany luôn sắp theo exerciseName ASC (mặc định đúng cho
      // trang catalog duyệt được). Khi một bộ lọc `where` khớp nhiều dòng hơn `lim`, cắt
      // thẳng từ thứ tự bảng chữ cái đó từng đưa cho worker AI một pool ứng viên bị chi
      // phối bởi các bài tên A/B mọi lần — việc chấm điểm theo ngày của chính worker và
      // thứ tự mà LLM yêu cầu chỉ làm việc được với những gì có trong pool này, nên pool
      // lệch theo bảng chữ cái tạo ra plan co cụm theo bảng chữ cái dù các bước sau tốt đến
      // đâu. Xáo trước khi cắt để pool ứng viên là một mẫu đại diện thay vì tiền tố bảng
      // chữ cái cố định.
      const pool = shuffleInPlace([...candidates]);
      const selectedPool = pool.slice(0, lim);
      const [equipmentLinksForResponse, muscleLinksForResponse] =
        selectedPool.length > 0
          ? await Promise.all([
              prisma.exerciseEquipment.findMany({
                where: { exerciseId: { in: selectedPool.map((exercise) => exercise.id) } },
                include: { equipment: { select: { id: true, slug: true, name: true } } },
                orderBy: { equipment: { slug: "asc" } },
              }),
              prisma.exerciseMuscle.findMany({
                where: { exerciseId: { in: selectedPool.map((exercise) => exercise.id) } },
                include: { muscle: { select: { id: true, code: true, nameVi: true, nameEn: true } } },
                orderBy: [{ role: "asc" }, { muscle: { code: "asc" } }],
              }),
            ])
          : [[], []];
      const equipmentByExercise = new Map<string, any[]>();
      for (const link of equipmentLinksForResponse) {
        const list = equipmentByExercise.get(link.exerciseId) ?? [];
        list.push(link);
        equipmentByExercise.set(link.exerciseId, list);
      }
      const musclesByExercise = new Map<string, any[]>();
      for (const link of muscleLinksForResponse) {
        const list = musclesByExercise.get(link.exerciseId) ?? [];
        list.push(link);
        musclesByExercise.set(link.exerciseId, list);
      }

      let exercises = selectedPool.map((ex) => ({
        id: ex.id,
        exerciseName: ex.exerciseName,
        bodyPart: ex.bodyPart,
        typeOfEquipment: ex.typeOfEquipment,
        typeOfActivity: ex.typeOfActivity,
        type: ex.type,
        movementPattern: ex.movementPattern,
        mechanics: ex.mechanics,
        difficultyLevel: ex.difficultyLevel,
        loggingMode: ex.loggingMode,
        contraindications: ex.contraindications,
        muscleGroupsActivated: ex.muscleGroupsActivated,
        equipmentRequirements: (equipmentByExercise.get(ex.id) ?? []).map((link) => ({
          equipmentId: link.equipmentId,
          slug: link.equipment.slug,
          name: link.equipment.name,
          requirementType: link.requirementType,
        })),
        muscles: (musclesByExercise.get(ex.id) ?? []).map((link) => ({
          muscleId: link.muscleId,
          code: link.muscle.code,
          nameVi: link.muscle.nameVi,
          nameEn: link.muscle.nameEn,
          role: link.role,
        })),
        instructions: ex.instructions,
        updatedAt: ex.updatedAt,
      }));

      logger.info(
        {
          goal,
          muscleGroup,
          trainingLocation,
          equipmentPreference,
          usedGranularUserEquipment: !!ownedEquipmentIds,
          ownedEquipmentCount: ownedEquipmentIds?.size ?? undefined,
          equipmentFilteredCount,
          returned: exercises.length,
        },
        "internal.exercisesForAiPlans result",
      );

      res.json({ success: true, data: { exercises } });
    } catch (err) {
      logger.error({ err }, "internal.exercisesForAiPlans failed");
      res
        .status(500)
        .json({ success: false, error: "Failed to fetch exercises" });
    }
  },

  async foodsForAiNutrition(_req: Request, res: Response): Promise<void> {
    try {
      const { prisma } = await import("../repositories/prisma");
      const commonKeywords = [
        "chicken",
        "egg",
        "rice",
        "oat",
        "banana",
        "salmon",
        "tuna",
        "beef",
        "pork",
        "turkey",
        "milk",
        "yogurt",
        "tofu",
        "soy",
        "beans",
        "potato",
        "broccoli",
        "spinach",
        "apple",
        "orange",
        "peanut",
        "almond",
        "bread",
        "pasta",
        "cheese",
        "shrimp",
        "fish",
      ];
      const excludedKeywords = [
        "oil",
        "shortening",
        "candy",
        "candies",
        "chewing gum",
        "sweetener",
        "sugar substitute",
        "gelatin dessert",
        "beverage",
        "alcoholic",
        "babyfood",
        "infant formula",
        "protein powder",
        "powder mix",
        "soy protein isolate",
        "dried, powder",
        "dried, stabilized",
        "dried, flakes",
        "dried",
        "protein concentrate",
        "pork skin",
        "snacks",
        "powder",
      ];
      const escapeLike = (value: string) => value.replace(/'/g, "''");
      const excludedSql = excludedKeywords
        .map((keyword) => `name NOT ILIKE '%${escapeLike(keyword)}%'`)
        .join(" AND ");
      const commonSql = commonKeywords
        .map((keyword) => `name ILIKE '%${escapeLike(keyword)}%'`)
        .join(" OR ");
      // Part 6/8 hardening: is_supplement (được migration
      // 20260819000000_add_food_serving_metadata backfill từ chính cách phân loại tên mà
      // danh sách excludedKeywords ở trên đã dùng, giờ dựa trên dữ liệu thật theo từng dòng
      // thay vì regex lúc truy vấn) bị loại hẳn — "thực phẩm trước, thực phẩm bổ sung là
      // tùy chọn" (Part 8) nghĩa là catalog tự sinh mà một plan bữa ăn AI lấy từ đó không bao
      // giờ được tự ý chứa chúng. food_form/realistic_serving_max_g được chuyển tiếp để
      // nutrition.processor.ts dùng mức trần thật theo từng món thay vì dự đoán theo từ khóa
      // của riêng nó.
      //
      // Sửa tận gốc (tìm ra qua một lần sinh E2E tăng cơ thật luôn thiếu mục tiêu
      // carb/calo): một truy vấn đơn sắp thuần `ORDER BY protein DESC LIMIT 500` là lát
      // top-500-theo-protein của ~13k dòng — mọi nguồn carb nguyên thực phẩm ít protein thật
      // (cơm, khoai tây, chuối, yến mạch — đều có trong commonKeywords ở trên) xếp xa ngoài
      // ngưỡng đó và không bao giờ được trả về. Bộ dựng bữa của nutrition.processor.ts khi
      // đó buộc phải dựng "vai trò carb" từ những món giàu protein tình cờ lọt (vd sữa bột
      // gầy), thứ về cấu trúc không thể đạt mục tiêu gram carb mà không làm vượt mục tiêu
      // protein. Thay vào đó lấy ba lát được xếp hạng riêng, cân bằng — giàu protein, giàu
      // carb, giàu chất béo — rồi gộp, để việc chọn theo vai trò ở hạ nguồn thật sự có ứng
      // viên cho mọi macro, không chỉ protein.
      const whereClause = `
        calories BETWEEN 20 AND 600
        AND is_supplement = false
        AND ${excludedSql}
        AND (${commonSql})
      `;
      const PER_AXIS_LIMIT = 300;
      const selectCols =
        "id, name, name_vi, calories, protein, carbs, fats, food_form, realistic_serving_max_g";
      const [proteinRows, carbRows, fatRows] = await Promise.all([
        prisma.$queryRawUnsafe<any[]>(`
          SELECT ${selectCols} FROM foods WHERE ${whereClause}
          ORDER BY protein DESC, calories ASC
          LIMIT ${PER_AXIS_LIMIT}
        `),
        prisma.$queryRawUnsafe<any[]>(`
          SELECT ${selectCols} FROM foods WHERE ${whereClause}
          ORDER BY carbs DESC, calories ASC
          LIMIT ${PER_AXIS_LIMIT}
        `),
        prisma.$queryRawUnsafe<any[]>(`
          SELECT ${selectCols} FROM foods WHERE ${whereClause}
          ORDER BY fats DESC, calories ASC
          LIMIT ${PER_AXIS_LIMIT}
        `),
      ]);
      // Món ăn hằng ngày được tuyển chọn (prisma/seed_everyday_foods.ts): các dòng USDA thật có
      // tên hiển thị tiếng Việt, được trả bất kể bộ lọc từ khóa ở trên (dầu ăn và bơ là nguồn
      // chất béo hằng ngày mà nó loại). Liệt kê trước để tên của chúng còn nguyên sau khi gộp.
      // ai-service ưu tiên chúng cho plan bữa ăn (test/ai-quality-eval, 2026-11-08).
      const curatedRows = await prisma.$queryRawUnsafe<any[]>(`
        SELECT f.id, f.name, f.name_vi, f.calories, f.protein, f.carbs, f.fats, f.food_form, f.realistic_serving_max_g, a.alias AS vi_name
        FROM foods f JOIN food_aliases a ON a.food_id = f.id AND a.source = 'everyday_curated' AND a.language = 'vi'
        WHERE f.is_supplement = false
      `);
      const foodsById = new Map<string, any>();
      for (const row of [...curatedRows, ...proteinRows, ...carbRows, ...fatRows]) {
        if (!foodsById.has(row.id)) foodsById.set(row.id, row);
      }
      const foods = [...foodsById.values()];
      const mappedFoods = foods.map((f: any) => ({
        id: f.id,
        name: f.name,
        calories: f.calories,
        protein: f.protein,
        carbs: f.carbs,
        fat: f.fats,
        fats: f.fats,
        servingSize: 100,
        servingUnit: "g",
        tags: [],
        foodForm: f.food_form ?? null,
        realisticServingMaxG: f.realistic_serving_max_g ?? null,
        // Display name: the curated alias first, else the catalog's Vietnamese name (foods.name_vi). Only the curated
        // alias marks a food as curated (that drives catalog tiering in ai-service, not the display).
        viName: f.vi_name ?? f.name_vi ?? null,
        curated: Boolean(f.vi_name),
      }));
      res.json({ success: true, data: { foods: mappedFoods } });
    } catch (err) {
      logger.error({ err }, "internal.foodsForAiNutrition failed");
      res.status(500).json({ success: false, error: "Failed to fetch foods" });
    }
  },

  // ai-service gọi cái này để chặn việc đánh giá plan marketplace: chỉ người dùng thật sự
  // đã kết thúc một training cycle dựng trên plan này mới được đánh giá.
  // COMPLETED và ANALYZED đều tính — một cycle là "đã kết thúc" ngay khi nó đóng, bất kể phân
  // tích AI (fire-and-forget) đã về hay chưa.
  async hasCompletedCycleForPlan(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { sourcePlanId } = req.query as Record<string, string>;
      const userId = req.user!.id;
      if (!sourcePlanId) {
        res.status(400).json({ success: false, error: "sourcePlanId is required" });
        return;
      }
      const cycle = await prisma.trainingCycle.findFirst({
        where: { userId, planId: sourcePlanId, status: { in: ["COMPLETED", "ANALYZED"] } },
        select: { id: true },
      });
      res.json({ success: true, data: { completed: !!cycle } });
    } catch (err) {
      logger.error({ err }, "internal.hasCompletedCycleForPlan failed");
      res.status(500).json({ success: false, error: "Failed to check cycle completion" });
    }
  },

  // ai-service gọi cái này khi sinh/chỉnh một plan, để đưa quyết định/progressSignals của
  // cycle vừa kết thúc gần nhất vào prompt.
  async getLatestClosedCycle(req: AuthRequest, res: Response): Promise<void> {
    try {
      const userId = req.user!.id;
      const cycle = await prisma.trainingCycle.findFirst({
        where: { userId, status: { in: ["COMPLETED", "ANALYZED"] } },
        orderBy: { endDate: "desc" },
      });
      res.json({ success: true, data: { cycle } });
    } catch (err) {
      logger.error({ err }, "internal.getLatestClosedCycle failed");
      res.status(500).json({ success: false, error: "Failed to fetch latest closed cycle" });
    }
  },

  // AI Nutrition Cycle Engine (Gymini) — user-service gọi đúng một lần cho mỗi
  // người dùng, ngay sau khi lần gửi cuối của OnboardingWizardPage đổi
  // hasCompletedOnboarding false->true (xem profileService.upsertProfile). Idempotent — xem
  // doc của nutrition-onboarding-bootstrap.service.ts về lý do retry/refresh không bao giờ
  // tạo plan active trùng.
  async bootstrapNutrition(req: AuthRequest, res: Response): Promise<void> {
    try {
      const userId = req.user!.id;
      const result = await bootstrapNutritionForUser(userId);
      res.json({ success: true, data: result });
    } catch (err) {
      logger.error({ err }, "internal.bootstrapNutrition failed");
      res.status(500).json({ success: false, error: "Failed to bootstrap nutrition" });
    }
  },

  // INTERNAL — dữ liệu cơ chuẩn cho tối đa 200 Exercise id: { exercises: [{ id, name, bodyPart, muscleGroups }] }.
  // Id không biết thì đơn giản không có trong kết quả (caller phải coi "không trả về" là "chưa biết", không bao giờ là "an toàn").
  // Phân quyền (2026-11-12, V2 Gate 2): chỉ trả các bài người gọi THẤY ĐƯỢC — cùng quy tắc với
  // plan-equipment-validator.service.ts và exercise-reference-resolver.service.ts (phạm vi user): chưa archive, và là bài SYSTEM đã
  // PUBLISHED hoặc bài USER_CUSTOM CỦA CHÍNH người gọi. Người gọi là req.user.id do internalAuthMiddleware đặt (x-user-id từ một service
  // nội bộ tin cậy có x-internal-token) — không bao giờ là id từ body. Một id người gọi không được thấy được đối xử y hệt một id không
  // tồn tại (vắng mặt, cùng dạng 200, không có gì trong phản hồi hay log nêu tên nó).
  async exerciseMuscleProfiles(req: AuthRequest, res: Response): Promise<void> {
    try {
      const userId = typeof req.user?.id === "string" ? req.user.id.trim() : "";
      if (!userId) {
        res.status(401).json({ success: false, error: "Missing user identity in internal headers" });
        return;
      }
      const ids = (req.body as { exerciseIds?: unknown })?.exerciseIds;
      if (!Array.isArray(ids) || ids.length === 0 || ids.length > 200 || !ids.every((x) => typeof x === "string" && x.length > 0 && x.length <= 64)) {
        res.status(400).json({ success: false, error: "exerciseIds must be a non-empty array of at most 200 ids" });
        return;
      }
      const rows = await prisma.exercise.findMany({
        where: { id: { in: [...new Set(ids as string[])] }, ...muscleProfileVisibilityWhere(userId) },
        select: { id: true, exerciseName: true, bodyPart: true, muscleGroupsActivated: true, source: true, ownerId: true, status: true, archivedAt: true },
      });
      type Row = { id: string; exerciseName: string; bodyPart: string; muscleGroupsActivated: string[]; source: string; ownerId: string | null; status: string; archivedAt: Date | null };
      // phòng thủ theo chiều sâu: cùng quy tắc được kiểm lại trên các dòng, nên một thay đổi truy vấn không bao giờ mở rộng được thứ được trả về
      const visible = (rows as Row[]).filter((r) => r.archivedAt === null && ((r.source === "SYSTEM" && r.status === "PUBLISHED") || (r.source === "USER_CUSTOM" && r.ownerId === userId)));
      res.json({
        success: true,
        data: { exercises: visible.map((r) => ({ id: r.id, name: r.exerciseName, bodyPart: r.bodyPart, muscleGroups: r.muscleGroupsActivated })) },
      });
    } catch (err) {
      logger.error({ err }, "internal.exerciseMuscleProfiles failed");
      res.status(500).json({ success: false, error: "Failed to load exercise muscle profiles" });
    }
  },

  // Tên tiếng Việt + tên gốc, cách làm, lỗi thường gặp và lưu ý an toàn cho một tập nhỏ Exercise id chuẩn. Nguồn = catalog (không bao giờ là model);
  // chỉ trả hướng dẫn đã CURATED/REVIEWED, dữ liệu thiếu được báo là thiếu để caller rơi về tên tiếng Anh.
  async exerciseLocalized(req: AuthRequest, res: Response): Promise<void> {
    try {
      const userId = typeof req.user?.id === "string" ? req.user.id.trim() : "";
      if (!userId) { res.status(401).json({ success: false, error: "Missing user identity in internal headers" }); return; }
      const ids = (req.body as { exerciseIds?: unknown })?.exerciseIds;
      if (!Array.isArray(ids) || ids.length === 0 || ids.length > 200 || !ids.every((x) => typeof x === "string" && x.length > 0 && x.length <= 64)) {
        res.status(400).json({ success: false, error: "exerciseIds must be a non-empty array of at most 200 ids" });
        return;
      }
      const { exerciseLocalizationService } = await import("../services/exercise-localization.service");
      const exercises = await exerciseLocalizationService.getLocalizations(ids as string[], muscleProfileVisibilityWhere(userId));
      res.json({ success: true, data: { exercises } });
    } catch (err) {
      logger.error({ err }, "internal.exerciseLocalized failed");
      res.status(500).json({ success: false, error: "Failed to load exercise localizations" });
    }
  },

  // Hardening pass §7/§8 — ai-service gọi cái này như một check CUỐI, có thẩm quyền về
  // tuân thủ thiết bị trên đúng exerciseIds của một plan đã sinh, ngay trước khi lưu. Cố ý tách
  // khỏi /internal/exercises/for-ai-plans (vốn là mẫu/có giới hạn — tối đa 500 bài mỗi lần
  // gọi — nên không an toàn để coi là sự thật đầy đủ cho check sau-sự-kiện); endpoint này chỉ
  // kiểm tập nhỏ chính xác mà một plan thật đã dùng, nên không bao giờ cho dương tính giả.
  async validatePlanEquipment(req: AuthRequest, res: Response): Promise<void> {
    try {
      const userId = req.user!.id;
      const { weeklySchedule } = req.body as { weeklySchedule?: PlanDayRef[] };
      if (!Array.isArray(weeklySchedule)) {
        res.status(400).json({ success: false, error: "weeklySchedule must be an array" });
        return;
      }
      const result = await planEquipmentValidatorService.validate(weeklySchedule, userId);
      res.json({ success: true, data: result });
    } catch (err) {
      logger.error({ err }, "internal.validatePlanEquipment failed");
      res.status(500).json({ success: false, error: "Failed to validate plan equipment" });
    }
  },

  // INTERNAL — ai-service gọi khi một đơn Marketplace Personalized PT Service được
  // người mua CHẤP NHẬN, để commit bản nháp mà PT đã giao (lưu trên
  // PersonalizedServiceOrder.draftContent, cùng dạng với createManualProgramSchema) thành
  // WorkoutProgram + WorkoutSchedule thật của CLIENT. x-user-id là người MUA/client (người mà
  // lịch này sẽ thuộc về), không phải PT — dùng nguyên workoutService.createManualProgram, đúng
  // đường commit mà createAndAssignPlan của coach.service.ts đã dùng cho PT theo Contract, nên
  // chỉ có đúng một cách cài đặt "gán một program cho một người dùng".
  async commitManualProgram(req: AuthRequest, res: Response): Promise<void> {
    try {
      const userId = req.user!.id;
      const data = createManualProgramSchema.parse(req.body);
      const result = await workoutService.createManualProgram(userId, data);
      res.status(201).json({ success: true, data: result });
    } catch (err: any) {
      if (err instanceof z.ZodError) {
        res.status(400).json({ success: false, error: "Invalid program data", details: formatZodErrors(err.errors) });
        return;
      }
      if (err?.status) {
        res.status(err.status).json({ success: false, error: err.message });
        return;
      }
      logger.error({ err }, "internal.commitManualProgram failed");
      res.status(500).json({ success: false, error: "Failed to commit program" });
    }
  },

  // AI Nutrition Cycle Engine (Gymini) Phase 3 — user-service gọi (fire-and-forget,
  // best-effort) ngay sau khi một bản ghi InBody mới được ghi. Trả về ngay — việc đánh giá thật
  // (nếu được kích hoạt) chạy tách rời bên trong service này; xem inbody-reassessment.service.ts
  // về thiết kế đầy đủ của việc chặn/chống spam.
  async checkInBodyReassessment(req: AuthRequest, res: Response): Promise<void> {
    try {
      const userId = req.user!.id;
      const result = await maybeAutoTriggerInBodyReassessment(userId);
      res.json({ success: true, data: result });
    } catch (err) {
      logger.error({ err }, "internal.checkInBodyReassessment failed");
      res.status(500).json({ success: false, error: "Failed to check InBody reassessment" });
    }
  },

  // INTERNAL — được marketplace browse() của ai-service gọi để lọc bỏ các listing có
  // bài tập không ánh xạ được vào catalog bài tập thật của service này (thường là nội dung
  // fixture E2E còn sót — "Fixture Exercise 1" v.v.) trước khi một người dùng thật chạm tới
  // và gặp "Unable to map AI exercises to exercise master" khi Apply. Theo lô (một lần
  // lấy catalog cho cả pool) thay vì một lời gọi mỗi listing.
  async validateMarketplaceSchedules(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { schedules } = req.body as {
        schedules?: Array<{ listingId: string; weeklySchedule: unknown }>;
      };
      if (!Array.isArray(schedules)) {
        res.status(400).json({ success: false, error: "schedules must be an array" });
        return;
      }
      if (schedules.length > 500) {
        res.status(400).json({ success: false, error: "schedules cannot exceed 500 items" });
        return;
      }
      const results = await workoutService.validateMarketplaceSchedules(schedules);
      res.json({ success: true, data: { results } });
    } catch (err) {
      logger.error({ err }, "internal.validateMarketplaceSchedules failed");
      res.status(500).json({ success: false, error: "Failed to validate marketplace schedules" });
    }
  },
};
