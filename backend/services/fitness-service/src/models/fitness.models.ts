// Schema zod validate request cho workout/nutrition/import/template. Giới hạn số lấy từ WORKOUT_LIMITS và cycleThresholds, không hard-code ở đây.
import { z } from "zod";
import { WORKOUT_LIMITS } from "../utils/workout-validation";
import { cycleThresholds } from "../config/cycle-thresholds.config";

const L = WORKOUT_LIMITS;

// Các field log set nâng cao/vận động viên chuyên nghiệp (WorkoutSet.setType,
// .side). Là string enum thường được validate ở tầng app thay vì enum DB, khớp quy ước có sẵn
// của codebase này cho WorkoutSchedule.status. Cách đặt tên "Top set"/"back-off set" theo thực
// hành coaching powerlifting phổ biến (không phải một phân loại có bình duyệt) — xem
// docs/advanced-set-logging.md.
export const SET_TYPES = ["WARMUP", "WORKING", "TOP", "BACKOFF", "FAILURE"] as const;
export const SET_SIDES = ["LEFT", "RIGHT", "BOTH"] as const;

const advancedSetFields = {
  setType: z.enum(SET_TYPES).optional().nullable(),
  tempo: z.string().max(20).optional().nullable(),
  rangeOfMotion: z.string().max(40).optional().nullable(),
  side: z.enum(SET_SIDES).optional().nullable(),
  painScore: z.number().int().min(0).max(10).optional().nullable(),
  techniqueNotes: z.string().max(500).optional().nullable(),
};

export const aiPlanExerciseSchema = z.object({
  exerciseId: z.string().min(1, "Exercise ID is required"),
  order: z.number().int().min(1).max(30).optional(),
  name: z.string().min(1, "Exercise name is required").max(200),
  sets: z.number().int().min(1).max(10),
  reps: z
    .union([z.number().int().positive(), z.string().min(1).max(50)])
    .transform(String),
  restSeconds: z.number().int().min(0).max(600),
  note: z.string().max(300).optional(),
  muscleGroup: z.string().max(120).optional(),
  equipment: z.string().max(120).optional(),
  intensity: z.string().max(120).optional(),
});

export const aiPlanDaySchema = z.object({
  day: z
    .union([z.string().min(1).max(50), z.number().int().min(1).max(31)])
    .optional(),
  goal: z.string().max(200).optional(),
  focus: z.string().max(200).optional(),
  notes: z.string().max(500).optional(),
  cardio: z.string().max(300).optional(),
  exercises: z
    .array(aiPlanExerciseSchema)
    .min(1, "each day must have at least one exercise"),
});

export const importAiPlanSchema = z.object({
  sourcePlanId: z.string().uuid("sourcePlanId must be a valid UUID"),
  sourcePlanVersion: z.number().int().min(1).optional(),
  sourcePlanName: z.string().min(1).max(200).optional(),
  goal: z.string().min(1).max(200),
  durationWeeks: z.number().int().min(1).max(52),
  daysPerWeek: z.number().int().min(1).max(7),
  startDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "startDate must be YYYY-MM-DD")
    .optional(),
  repeatWeeks: z.number().int().min(1).max(52).optional(),
  selectedWeekdays: z.array(z.number().int().min(0).max(6)).max(7).optional(),
  weeklySchedule: z
    .array(aiPlanDaySchema)
    .min(1, "weeklySchedule must not be empty"),
  /** true (mặc định) = archive các program hiện có + xóa các lịch chưa hoàn thành của chúng trước khi import */
  replaceExisting: z.boolean().default(true).optional(),
});

export const manualSetPrescriptionSchema = z.object({
  setNumber: z.number().int().min(1).max(20),
  targetReps: z.number().int().min(1).max(100).optional().nullable(),
  targetWeight: z.number().nonnegative().max(L.WEIGHT_MAX).optional().nullable(),
  targetRpe: z.number().min(1).max(10).optional().nullable(),
  targetRir: z.number().int().min(0).max(5).optional().nullable(),
  targetSetType: z.enum(SET_TYPES).optional().nullable(),
  targetTempo: z.string().regex(/^\d{1,2}-\d{1,2}-\d{1,2}-\d{1,2}$/).max(20).optional().nullable(),
  targetDurationSeconds: z.number().int().positive().max(36000).optional().nullable(),
  targetDistanceMeters: z.number().nonnegative().max(1000000).optional().nullable(),
  isAmrap: z.boolean().default(false).optional(),
  minReps: z.number().int().min(1).max(100).optional().nullable(),
  restSeconds: z.number().int().min(0).max(600).optional().nullable(),
  notes: z.string().max(300).optional().nullable(),
});

export const manualProgramExerciseSchema = z
  .object({
    exerciseId: z.string().min(1, "Exercise ID is required"),
    order: z.number().int().min(1).max(30).optional(),
    sets: z.number().int().min(1).max(10).default(3),
    reps: z.number().int().min(1).max(100).default(10),
    restSeconds: z.number().int().min(0).max(600).default(90),
    notes: z.string().max(300).optional().nullable(),
    setPrescriptions: z.array(manualSetPrescriptionSchema).max(20).optional(),
  })
  .superRefine((exercise, ctx) => {
    const prescriptions = exercise.setPrescriptions ?? [];
    const seen = new Set<number>();
    for (const [index, prescription] of prescriptions.entries()) {
      if (seen.has(prescription.setNumber)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["setPrescriptions", index, "setNumber"],
          message: "setNumber must be unique per exercise",
        });
      }
      seen.add(prescription.setNumber);
      if (prescription.setNumber > exercise.sets) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["setPrescriptions", index, "setNumber"],
          message: "setNumber cannot exceed exercise sets",
        });
      }
    }
  });

export const manualProgramDaySchema = z.object({
  dayNumber: z.number().int().min(1).max(7),
  title: z.string().min(1).max(200),
  description: z.string().max(500).optional().nullable(),
  exercises: z
    .array(manualProgramExerciseSchema)
    .min(1, "each day must have at least one exercise"),
});

export const createManualProgramSchema = z.object({
  name: z.string().min(1).max(200),
  goal: z.string().max(200).optional().nullable(),
  durationWeeks: z.number().int().min(1).max(52),
  daysPerWeek: z.number().int().min(1).max(7),
  startDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "startDate must be YYYY-MM-DD"),
  repeatWeeks: z.number().int().min(1).max(52).optional(),
  selectedWeekdays: z.array(z.number().int().min(0).max(6)).min(1).max(7),
  replaceExisting: z.boolean().default(true).optional(),
  days: z.array(manualProgramDaySchema).min(1).max(7),
});

export type AiPlanExerciseDto = z.infer<typeof aiPlanExerciseSchema>;
export type AiPlanDayDto = z.infer<typeof aiPlanDaySchema>;
export type ImportAiPlanDto = z.infer<typeof importAiPlanSchema>;
export type CreateManualProgramDto = z.infer<typeof createManualProgramSchema>;
export type ManualSetPrescriptionDto = z.infer<typeof manualSetPrescriptionSchema>;

export const createWorkoutSchema = z
  .object({
    scheduleId: z.string().uuid().optional(),
    name: z.string().min(1, "Workout name is required"),
    description: z.string().optional(),
    date: z.string().datetime("Invalid date format").optional(),
    duration: z
      .number()
      .int()
      .min(L.DURATION_MIN, `Duration must be at least ${L.DURATION_MIN} minute`)
      .max(L.DURATION_MAX, `Duration cannot exceed ${L.DURATION_MAX} minutes`)
      .optional(),
    notes: z.string().optional(),
    exercises: z
      .array(
        z.object({
          // Lưu ý: các dataset có sẵn dùng id không phải UUID như seed_ex_001
          exerciseId: z.string().min(1, "Exercise ID is required"),
          programExerciseId: z.string().min(1).optional().nullable(),
          sets: z
            .number()
            .int("Sets must be a whole number")
            .min(L.SETS_MIN, `Sets must be at least ${L.SETS_MIN}`)
            .max(L.SETS_MAX, `Sets cannot exceed ${L.SETS_MAX}`),
          reps: z
            .number()
            .int("Reps must be a whole number")
            .min(L.REPS_MIN, `Reps must be at least ${L.REPS_MIN}`)
            .max(L.REPS_MAX, `Reps cannot exceed ${L.REPS_MAX}`)
            .optional(),
          duration: z.number().int().positive().optional(),
          bodyWeightAtSetKg: z.number().positive().max(500).optional(),
          durationSeconds: z.number().int().positive().max(36000).optional(),
          distanceMeters: z.number().nonnegative().max(1000000).optional(),
          weight: z
            .number()
            .min(L.WEIGHT_MIN, "Weight cannot be negative")
            .max(L.WEIGHT_MAX, `Weight cannot exceed ${L.WEIGHT_MAX} kg`)
            .optional(),
          rpe: z.number().min(1).max(10).optional(),
          rir: z.number().int().min(0).max(5).optional(),
          completed: z.boolean().optional(),
          notes: z.string().optional(),
          ...advancedSetFields,
        }),
      )
      .min(L.EXERCISES_MIN, "At least one exercise is required")
      .max(
        L.EXERCISES_MAX,
        `A workout session cannot have more than ${L.EXERCISES_MAX} exercises`,
      ),
  })
  .superRefine((data, ctx) => {
    if (!data.date || data.scheduleId) return;
    const maxFuture = new Date(
      Date.now() + L.DATE_MAX_FUTURE_DAYS * 86_400_000,
    );
    if (new Date(data.date) > maxFuture) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["date"],
        message: `Date cannot be more than ${L.DATE_MAX_FUTURE_DAYS} days in the future`,
      });
    }
  });

export const workoutSetSegmentSchema = z.object({
  segmentNumber: z.number().int().min(1).max(10),
  technique: z.enum(["DROP_SET", "REST_PAUSE"]),
  reps: z.number().int().positive().max(500),
  weight: z.number().nonnegative().max(2000).optional().nullable(),
  rpe: z.number().min(1).max(10).optional().nullable(),
  rir: z.number().int().min(0).max(5).optional().nullable(),
  restBeforeSeconds: z.number().int().min(0).max(600).optional().nullable(),
  notes: z.string().trim().max(300).optional().nullable(),
});

export const updateWorkoutSetSchema = z.object({
  reps: z.number().int().positive().optional(),
  weight: z.number().nonnegative().optional(),
  rpe: z.number().min(1).max(10).optional(),
  rir: z.number().int().min(0).max(5).optional(),
  bodyWeightAtSetKg: z.number().positive().max(500).optional().nullable(),
  durationSeconds: z.number().int().positive().max(36000).optional().nullable(),
  distanceMeters: z.number().nonnegative().max(1000000).optional().nullable(),
  completed: z.boolean().optional(),
  segments: z.array(workoutSetSegmentSchema).max(10).optional(),
  // Số phút thật của buổi theo đồng hồ của client — chỉ dùng khi set này làm buổi hoàn thành (xem
  // recomputeScheduleProgress); không bao giờ được ghi vào WorkoutSet.
  sessionDurationMinutes: z.number().int().min(1).max(600).optional(),
  ...advancedSetFields,
}).superRefine((data, ctx) => {
  if (!data.segments) return;
  data.segments.forEach((segment, index) => {
    if (segment.segmentNumber !== index + 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["segments", index, "segmentNumber"],
        message: "Segment numbers must be contiguous and start at 1",
      });
    }
    if (index > 0 && segment.technique !== data.segments![0].technique) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["segments", index, "technique"],
        message: "All segments in one set chain must use the same technique",
      });
    }
  });
});

// Hardening pass §3 — POST /workouts/schedules/:id/exercises/:programExerciseId/complete
// trước đây không nhận body nào, nên luôn log exerciseId/tạ/rep của KẾ HOẠCH bất kể người dùng
// thật sự nhập gì trong thẻ "Ghi chép" của WorkoutLogPage, và việc đổi bài chỉ trong buổi
// (SwapExerciseModal) bị mất lặng lẽ ngay khi bài được đánh dấu hoàn thành qua đường này (đường
// phổ biến, gắn với lịch) — chỉ đường createWorkout ad-hoc hiếm gặp mới ghi lại những gì thật sự
// đã làm. Mọi field đều tùy chọn và bổ sung: bỏ body thì giữ đúng hành vi cũ (rơi về giá trị kế
// hoạch), không bao giờ là thay đổi phá vỡ.
export const completeScheduleExerciseSchema = z.object({
  exerciseId: z.string().uuid().optional(),
  weight: z.number().nonnegative().optional(),
  reps: z.number().int().positive().optional(),
  rpe: z.number().min(1).max(10).optional(),
  rir: z.number().int().min(0).max(5).optional(),
  bodyWeightAtSetKg: z.number().positive().max(500).optional(),
  notes: z.string().max(500).optional(),
  // Các chế độ log TIME / TIME_LOAD / DISTANCE_TIME (openGym P0-completion
  // pass — docs/OPENGYM_P0_COMPLETION_REPORT.md). Bổ sung, cùng mẫu với mọi field ở trên:
  // bỏ chúng thì giữ đúng hành vi cũ. Là các cột thật sự riêng biệt với `weight`/`reps` —
  // thời lượng plank không bao giờ được lưu lặng lẽ thành "kg" (một lỗi thật mà lượt này tìm ra và
  // sửa; xem mục "Bugs found" của báo cáo về cơ chế).
  durationSeconds: z.number().int().positive().max(36000).optional(),
  distanceMeters: z.number().nonnegative().max(1000000).optional(),
  // Số phút thật của buổi theo đồng hồ của client — chỉ dùng khi bài này làm buổi hoàn thành.
  sessionDurationMinutes: z.number().int().min(1).max(600).optional(),
});

export const createNutritionSchema = z.object({
  date: z.string().datetime().optional(),
  mealType: z.enum(["breakfast", "lunch", "dinner", "snack"]),
  foodName: z.string().min(1),
  // 0 là giá trị hợp lệ (nước/cà phê đen: 0 kcal; trứng/thịt: 0 g carb) — `.positive()` cũ
  // làm POST /nutrition trả 400 khi một món có 0 g carb/fat và các món sau trong lượt lưu bị mất.
  calories: z.number().int().nonnegative(),
  protein: z.number().nonnegative().optional(),
  carbs: z.number().nonnegative().optional(),
  fats: z.number().nonnegative().optional(),
  notes: z.string().optional(),
});

export const upsertNutritionGoalSchema = z.object({
  // Safety-floor audit (2026-09-07): trước đây là `.positive()` — không có sàn nào,
  // nên việc client tự sửa goal thủ công là ĐƯỜNG DUY NHẤT được bảo vệ yếu hơn cả đường
  // PT-modify (vốn cũng không nhất quán riêng). Xem doc của assertCalorieFloor trong
  // nutrition-goal-macro-validator.ts về toàn bộ ba chỗ không nhất quán mà việc này đóng lại;
  // check ở tầng service là check có thẩm quyền, kèm thông báo tiếng Việt hành động được, còn
  // đây chỉ là check hình dạng request.
  calories: z
    .number()
    .int()
    .min(
      cycleThresholds.nutritionAdaptive.minPrescriptionCalories,
      `Calo phải từ ${cycleThresholds.nutritionAdaptive.minPrescriptionCalories} kcal trở lên`,
    ),
  protein: z.number().positive(),
  // Carb/chất béo = 0 là hợp lệ (chế độ keto/low-carb); sàn calo ở trên vẫn là rào chắn an toàn.
  carbs: z.number().nonnegative(),
  fat: z.number().nonnegative(),
  waterMl: z.number().int().positive().optional().nullable(),
  // "RECOMMENDED" (do app tính, mặc định) | "CUSTOM" (người dùng tự nhập tay).
  // Tùy chọn để các caller hiện có không bao giờ gửi nó vẫn chạy y như trước.
  goalMode: z.enum(["RECOMMENDED", "CUSTOM"]).optional(),
});

export type CreateWorkoutDto = z.infer<typeof createWorkoutSchema>;
export type UpdateWorkoutSetDto = z.infer<typeof updateWorkoutSetSchema>;
export type CompleteScheduleExerciseDto = z.infer<typeof completeScheduleExerciseSchema>;

// Roadmap P2 "Canonical import framework" + P2.1 "Hevy import" + P2.2
// "Strong import" (docs/features/CANONICAL_IMPORT_FRAMEWORK_IMPACT_ANALYSIS.md,
// docs/features/STRONG_IMPORT_IMPACT_ANALYSIS.md). Một dạng cho request preview của
// mọi nhà cung cấp — body không bao giờ đổi theo nguồn.
export const previewImportSchema = z.object({
  fileName: z.string().min(1).max(200),
  csvContent: z.string().min(1).max(15 * 1024 * 1024), // matches the route-scoped body-size limit
});

const createCustomResolutionSchema = z.object({
  action: z.literal("CREATE_CUSTOM"),
  input: z.object({
    exerciseName: z.string().min(1).max(200).optional(), // defaults to the imported exercise title if omitted
    typeOfActivity: z.string().min(1),
    typeOfEquipment: z.string().min(1),
    bodyPart: z.string().min(1),
    type: z.string().min(1),
    loggingMode: z.string().min(1),
    muscleGroupsActivated: z.array(z.string()).optional(),
    instructions: z.string().max(2000).optional(),
  }),
});

export const importExerciseResolutionSchema = z.union([
  z.object({ action: z.literal("USE_EXISTING"), exerciseId: z.string().min(1) }),
  createCustomResolutionSchema,
  z.object({ action: z.literal("SKIP") }),
]);

export const commitImportBatchSchema = z.object({
  resolutions: z.record(z.string(), importExerciseResolutionSchema),
});

export type PreviewImportDto = z.infer<typeof previewImportSchema>;
export type ImportExerciseResolution = z.infer<typeof importExerciseResolutionSchema>;
export type CommitImportBatchDto = z.infer<typeof commitImportBatchSchema>;

// Roadmap P2.6 "Workout template sharing/import"
// (docs/features/WORKOUT_TEMPLATE_SHARING_IMPACT_ANALYSIS.md).
export const createTemplateFromProgramSchema = z.object({
  programId: z.string().min(1),
  name: z.string().min(1).max(200).optional(),
  description: z.string().max(500).optional(),
});

export const shareTemplateSchema = z.object({
  recipientUserId: z.string().min(1),
});

export const importTemplateSchema = z.object({
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "startDate must be YYYY-MM-DD"),
  selectedWeekdays: z.array(z.number().int().min(0).max(6)).min(1).max(7),
  repeatWeeks: z.number().int().min(1).max(52).optional(),
  replaceExisting: z.boolean().optional(),
});

export type CreateTemplateFromProgramDto = z.infer<typeof createTemplateFromProgramSchema>;
export type ShareTemplateDto = z.infer<typeof shareTemplateSchema>;
export type ImportTemplateDto = z.infer<typeof importTemplateSchema>;
export type CreateNutritionDto = z.infer<typeof createNutritionSchema>;
export type UpsertNutritionGoalDto = z.infer<typeof upsertNutritionGoalSchema>;
