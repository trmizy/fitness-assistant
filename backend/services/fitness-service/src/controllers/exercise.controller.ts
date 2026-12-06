import { Request, Response } from "express";
import { logger } from "@gym-coach/shared";
import { exerciseService } from "../services/exercise.service";
import { exerciseSubstitutionService } from "../services/exercise-substitution.service";
import { equipmentRepository } from "../repositories/equipment.repository";
import type { AuthRequest } from "../middleware/auth.middleware";

export const exerciseController = {
  async listExercises(req: Request, res: Response): Promise<void> {
    try {
      const {
        search,
        bodyPart,
        muscleGroup,
        equipment,
        activityType,
        type,
        typeOfActivity,
        typeOfEquipment,
        ids,
        difficulty,
        loggingMode,
        hasVideo,
        page,
        limit,
      } = req.query as Record<string, string>;
      const exercises = await exerciseService.listExercises({
        search,
        bodyPart,
        muscleGroup,
        equipment,
        activityType,
        type,
        typeOfActivity,
        typeOfEquipment,
        ids,
        difficulty,
        loggingMode,
        hasVideo,
        page,
        limit,
      });
      res.json(exercises);
    } catch (error: any) {
      logger.error(
        {
          message: error?.message,
          stack: error?.stack,
          name: error?.name,
          code: error?.code,
        },
        "Error fetching exercises",
      );
      res.status(500).json({ error: "Failed to fetch exercises" });
    }
  },

  async getFilterOptions(_req: Request, res: Response): Promise<void> {
    try {
      const options = await exerciseService.getFilterOptions();
      res.json(options);
    } catch (error: any) {
      logger.error({ err: error }, "Error fetching exercise filter options");
      res
        .status(500)
        .json({ error: "Failed to fetch exercise filter options" });
    }
  },

  async getExercise(req: Request, res: Response): Promise<void> {
    try {
      const exercise = await exerciseService.getExercise(req.params.id);
      res.json(exercise);
    } catch (error: any) {
      if (error.status) {
        res.status(error.status).json({ error: error.message });
        return;
      }
      logger.error("Error fetching exercise:", error);
      res.status(500).json({ error: "Failed to fetch exercise" });
    }
  },

  // Gate 6 — GET /exercises/muscles: phân loại cơ chuẩn (29 mục được seed
  // từ data/catalog/taxonomy/ref_muscles.csv), danh sách chú giải/tham chiếu mà
  // hình người của UI bản đồ cơ được dựng dựa trên.
  async listMuscles(_req: Request, res: Response): Promise<void> {
    try {
      const muscles = await exerciseService.listMuscles();
      res.json({ muscles });
    } catch (error: any) {
      logger.error({ err: error }, "Error fetching muscle taxonomy");
      res.status(500).json({ error: "Failed to fetch muscle taxonomy" });
    }
  },

  // Gate 6 — GET /exercises/:id/muscle-map: dữ liệu ExerciseMuscle chính/phụ
  // thật của một bài tập. `mapped: false` (primary/secondary rỗng) là phản hồi hợp lệ,
  // được kỳ vọng với bài chưa có ánh xạ — không bao giờ là 404/lỗi cho trường hợp đó.
  async getMuscleMap(req: Request, res: Response): Promise<void> {
    try {
      const muscleMap = await exerciseService.getMuscleMap(req.params.id);
      res.json(muscleMap);
    } catch (error: any) {
      if (error.status) {
        res.status(error.status).json({ error: error.message });
        return;
      }
      logger.error({ err: error }, "Error fetching exercise muscle map");
      res.status(500).json({ error: "Failed to fetch exercise muscle map" });
    }
  },

  // Product Completeness pass — GET /exercises/muscles/:muscleId/exercises:
  // danh sách "bài tập liên quan" của trang chi tiết Muscle Library, lấy đúng từ
  // ExerciseMuscle (không phải bộ lọc chuỗi muscleGroupsActivated cũ mà
  // GET /exercises?muscleGroup= dùng).
  async listExercisesByMuscle(req: Request, res: Response): Promise<void> {
    try {
      const { muscleId } = req.params;
      const { page, limit } = req.query as Record<string, string>;
      const result = await exerciseService.listExercisesByMuscle(muscleId, {
        page,
        limit,
      });
      res.json(result);
    } catch (error: any) {
      if (error.status) {
        res.status(error.status).json({ error: error.message });
        return;
      }
      logger.error({ err: error }, "Error listing exercises by muscle");
      res.status(500).json({ error: "Failed to list exercises for muscle" });
    }
  },

  // POST /exercises — chỉ admin (BUG-027 / TC-ADMIN-ADV-05). Chấp nhận cả schema chuẩn
  // (exerciseName, typeOfActivity, ...) lẫn dạng alias thân thiện hơn mà các test case
  // dùng ({ name, muscleGroups, equipment, difficulty }).
  async create(req: AuthRequest, res: Response): Promise<void> {
    try {
      if (req.user?.role !== "ADMIN") {
        res.status(403).json({ error: "Admin role required" });
        return;
      }
      const b = req.body || {};
      const payload = {
        exerciseName: b.exerciseName ?? b.name,
        typeOfActivity: b.typeOfActivity ?? "STRENGTH",
        typeOfEquipment:
          b.typeOfEquipment ??
          (Array.isArray(b.equipment) ? b.equipment[0] : b.equipment) ??
          "BODYWEIGHT",
        bodyPart: b.bodyPart ?? "FULL_BODY",
        type: b.type ?? "PUSH",
        muscleGroupsActivated: b.muscleGroupsActivated ?? b.muscleGroups ?? [],
        instructions: b.instructions ?? b.description ?? "TBD",
        videoUrl: b.videoUrl ?? null,
      };
      if (!payload.exerciseName) {
        res.status(400).json({ error: "name / exerciseName is required" });
        return;
      }
      const created = await exerciseService.create(payload);
      res.status(201).json(created);
    } catch (error: any) {
      if (error.status) {
        res.status(error.status).json({ error: error.message });
        return;
      }
      logger.error("Error creating exercise:", error);
      res.status(500).json({ error: "Failed to create exercise" });
    }
  },

  // Roadmap P1.5 "Custom exercises" — mọi người dùng đã xác thực (không chỉ
  // admin, khác create() ở trên, vốn giữ nguyên là đường tuyển chọn catalog).
  async createCustom(req: AuthRequest, res: Response): Promise<void> {
    try {
      const result = await exerciseService.createCustomExercise(req.user!.id, req.body ?? {});
      res.status(result.blocked ? 409 : 201).json(result);
    } catch (error: any) {
      if (error.status) {
        res.status(error.status).json({ error: error.message });
        return;
      }
      logger.error("Error creating custom exercise:", error);
      res.status(500).json({ error: "Failed to create custom exercise" });
    }
  },

  async listMyCustom(req: AuthRequest, res: Response): Promise<void> {
    try {
      const exercises = await exerciseService.listMyCustomExercises(req.user!.id);
      res.json({ exercises });
    } catch (error: any) {
      logger.error("Error listing custom exercises:", error);
      res.status(500).json({ error: "Failed to list custom exercises" });
    }
  },

  async archiveCustom(req: AuthRequest, res: Response): Promise<void> {
    try {
      const result = await exerciseService.archiveCustomExercise(req.user!.id, req.params.id);
      res.json(result);
    } catch (error: any) {
      if (error.status) {
        res.status(error.status).json({ error: error.message });
        return;
      }
      logger.error("Error archiving custom exercise:", error);
      res.status(500).json({ error: "Failed to archive custom exercise" });
    }
  },

  // Gym-onboarding project §17 — "bài này không hợp thiết bị của tôi, tôi có thể
  // làm bài nào thay?", giới hạn trong thiết bị đã lưu của chính người gọi (Profile →
  // Training Setup → Available Equipment). Trả một DANH SÁCH xếp hạng (không chỉ một kết
  // quả khớp nhất) để UI "Đổi bài" cho người dùng thấy vài lựa chọn thật, mỗi cái có lý
  // do, thay vì chọn thay họ một cách lặng lẽ. `?limit=` giới hạn số lượng (mặc định 5).
  async getSubstitute(req: AuthRequest, res: Response): Promise<void> {
    try {
      const userId = req.user!.id;
      const { id } = req.params;
      const excludeParam = typeof req.query.exclude === "string" ? req.query.exclude : "";
      const excludeExerciseIds = excludeParam.split(",").map((s) => s.trim()).filter(Boolean);
      const limitParam = Number(req.query.limit);
      const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(10, Math.trunc(limitParam)) : 5;

      const equipmentIds = await equipmentRepository.listUserEquipmentIds(userId);
      const substitutes = await exerciseSubstitutionService.rankSubstitutes(
        id,
        new Set(equipmentIds),
        { excludeExerciseIds, limit },
      );
      if (substitutes.length === 0) {
        res.status(404).json({ error: "No suitable substitute found for your available equipment" });
        return;
      }
      // `substitute` (số ít, kết quả khớp nhất) được giữ cho mọi caller hiện có còn mong
      // dạng object đơn cũ; `substitutes` là danh sách xếp hạng mới mà UI thật sự dùng.
      res.json({ substitute: substitutes[0], substitutes });
    } catch (error: any) {
      logger.error({ message: error?.message }, "Error finding exercise substitute");
      res.status(500).json({ error: "Failed to find a substitute exercise" });
    }
  },
};
