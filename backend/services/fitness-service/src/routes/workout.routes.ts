import { Router } from "express";
import agentProgramRoutes from "./agent-program.routes";
import {
  authMiddleware,
  internalAuthMiddleware,
} from "../middleware/auth.middleware";
import { workoutController } from "../controllers/workout.controller";

const router = Router();
router.use("/agentic", agentProgramRoutes);

// LƯU Ý: route có tên phải khai báo TRƯỚC /:id để tránh bị route /:id che khuất
router.post(
  "/generate",
  authMiddleware,
  workoutController.generateWorkout as any,
);
router.post(
  "/from-ai-plan",
  internalAuthMiddleware,
  workoutController.importAiPlan as any,
);
router.get("/prs", authMiddleware, workoutController.getPRs as any);
// Điền sẵn "thành tích lần trước" — xem workout.service.ts getPreviousPerformance.
// Route có tên, phải nằm trước /:id (xem lưu ý ở trên).
router.get(
  "/exercises/:exerciseId/previous-performance",
  authMiddleware,
  workoutController.getPreviousPerformance as any,
);
// Progression tất định theo từng bài tập (docs/TRAINING_PROGRESSION_ARCHITECTURE.md).
// Route có tên, phải nằm trước /:id (xem lưu ý ở trên).
router.get(
  "/exercises/:exerciseId/progression",
  authMiddleware,
  workoutController.getExerciseProgression as any,
);
// openGym FINAL P0 CLOSURE PASS — anh em GIẢI THÍCH BẰNG AI, TÙY CHỌN của route
// /progression tất định ở trên. Là endpoint riêng (không phải query param của
// /progression) để route nhanh, luôn có sẵn, thuần tất định về cấu trúc không bao giờ
// gắn với việc ai-service có tới được hay không.
// Route có tên, phải nằm trước /:id (xem lưu ý ở trên).
router.get(
  "/exercises/:exerciseId/progression/explanation",
  authMiddleware,
  workoutController.getExerciseProgressionExplanation as any,
);
// Roadmap P3.6 "Exercise history detail page" — gộp biểu đồ/PR (P3.3), các buổi
// gần đây (có sẵn) và progression (ở trên) thành một phản hồi sẵn cho trang. Route có tên,
// phải nằm trước /:id (xem lưu ý ở trên).
router.get(
  "/exercises/:exerciseId/history",
  authMiddleware,
  workoutController.getExerciseHistoryDetail as any,
);
router.get(
  "/schedules",
  authMiddleware,
  workoutController.listSchedules as any,
);
router.post(
  "/schedules",
  authMiddleware,
  workoutController.createSchedule as any,
);
router.post(
  "/schedules/:id/start",
  authMiddleware,
  workoutController.startSchedule as any,
);
router.post(
  "/schedules/:id/exercises/:programExerciseId/complete",
  authMiddleware,
  workoutController.completeScheduleExercise as any,
);
// Roadmap P1.6 "undo last set" — anh em của /complete ở trên.
router.post(
  "/schedules/:id/exercises/:programExerciseId/undo-complete",
  authMiddleware,
  workoutController.undoCompleteScheduleExercise as any,
);
router.delete(
  "/schedules/:id",
  authMiddleware,
  workoutController.deleteSchedule as any,
);
router.post(
  "/schedules/:id/skip",
  authMiddleware,
  workoutController.skipSchedule as any,
);
// Roadmap P1.2 "Reschedule workout" — anh em của /skip và /cancel ở trên.
router.post(
  "/schedules/:id/reschedule",
  authMiddleware,
  workoutController.rescheduleSchedule as any,
);
router.post(
  "/schedules/:id/cancel",
  authMiddleware,
  workoutController.cancelSchedule as any,
);

// Phase 2 của docs/SESSION_FEEDBACK_AND_PT_PLAN_AUDIT.md
router.get(
  "/schedules/:id/feedback",
  authMiddleware,
  workoutController.getSessionFeedback as any,
);
router.post(
  "/schedules/:id/feedback",
  authMiddleware,
  workoutController.submitSessionFeedback as any,
);
router.patch(
  "/schedules/:id/feedback",
  authMiddleware,
  workoutController.updateSessionFeedback as any,
);
router.post(
  "/schedules/:id/feedback/dismiss",
  authMiddleware,
  workoutController.dismissSessionFeedback as any,
);

router.get(
  "/programs/current",
  authMiddleware,
  workoutController.getCurrentProgram as any,
);
router.post(
  "/programs/manual",
  authMiddleware,
  workoutController.createManualProgram as any,
);
router.patch(
  "/programs/:id",
  authMiddleware,
  workoutController.updateProgram as any,
);
router.delete(
  "/programs/:id",
  authMiddleware,
  workoutController.deleteProgram as any,
);

router.patch(
  "/program-days/:id",
  authMiddleware,
  workoutController.updateProgramDay as any,
);
router.post(
  "/program-days/:id/exercises",
  authMiddleware,
  workoutController.addProgramExercise as any,
);

router.patch(
  "/program-exercises/:id",
  authMiddleware,
  workoutController.updateProgramExercise as any,
);
router.delete(
  "/program-exercises/:id",
  authMiddleware,
  workoutController.deleteProgramExercise as any,
);

// Roadmap P1.3 "Superset / nhóm bài tập".
router.post(
  "/program-days/:id/exercise-groups",
  authMiddleware,
  workoutController.createExerciseGroup as any,
);
router.patch(
  "/exercise-groups/:id",
  authMiddleware,
  workoutController.updateExerciseGroup as any,
);
router.delete(
  "/exercise-groups/:id",
  authMiddleware,
  workoutController.ungroupExercises as any,
);

router.patch(
  "/sets/:setId",
  authMiddleware,
  workoutController.updateSet as any,
);
router.get("/", authMiddleware, workoutController.listWorkouts as any);
router.get("/:id", authMiddleware, workoutController.getWorkout as any);
router.post("/", authMiddleware, workoutController.createWorkout as any);
router.put("/:id", authMiddleware, workoutController.updateWorkout as any);
router.delete("/:id", authMiddleware, workoutController.deleteWorkout as any);
// Thêm một set vào workout đã có (BUG-007 / BR-WK-02).
router.post("/:id/sets", authMiddleware, workoutController.addSet as any);
// Tóm tắt PR/volume cuối buổi — xem workout.service.ts getSessionSummary.
router.get(
  "/:id/summary",
  authMiddleware,
  workoutController.getSessionSummary as any,
);

export default router;
