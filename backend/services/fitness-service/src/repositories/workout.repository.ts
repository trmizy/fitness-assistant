import { prisma } from "./prisma";
import { todayAsScheduleDate } from "../utils/schedule-lock.util";

const workoutInclude = {
  exercises: {
    include: {
      exercise: true,
      workoutSets: {
        orderBy: { setNumber: "asc" as const },
        include: { segments: { orderBy: { segmentNumber: "asc" as const } } },
      },
    },
    orderBy: { order: "asc" as const },
  },
};

export const workoutRepository = {
  findMany: (where: Record<string, any>, limit = 50) =>
    prisma.workout.findMany({
      where,
      include: workoutInclude,
      orderBy: { date: "desc" },
      take: limit,
    }),

  findOne: (id: string, userId: string) =>
    prisma.workout.findFirst({
      where: { id, userId },
      include: workoutInclude,
    }),

  create: async (userId: string, data: any) => {
    // Snapshot bảo vệ lịch sử (Gate 4, doc schema của exerciseNameSnapshot) — xác định một
    // lần từ đầu để việc đổi tên bài tập về sau không bao giờ làm đổi retroactive những gì
    // set đã log này hiển thị.
    const exerciseIds = [...new Set(data.exercises.map((ex: any) => ex.exerciseId))] as string[];
    const exerciseRows = await prisma.exercise.findMany({
      where: { id: { in: exerciseIds } },
      select: { id: true, exerciseName: true },
    });
    const nameById = new Map(exerciseRows.map((e) => [e.id, e.exerciseName]));

    return prisma.$transaction(async (tx) => {
      const workout = await tx.workout.create({
        data: {
          userId,
          name: data.name,
          description: data.description,
          // Phòng thủ theo chiều sâu cho cùng lỗi mà createWorkout của workout.service.ts đã
          // được sửa (xem comment ở đó): một caller độc lập thứ hai của hàm repository này
          // (job workout do AI sinh của workout.worker.ts) cũng không bao giờ truyền `date`, và
          // nếu không sẽ rơi vào đúng nhánh dự phòng này. Dùng todayAsScheduleDate() (biết
          // múi giờ VN, nhãn ngày lịch neo UTC-midnight — cùng quy ước mà mọi phép so ngày
          // trong codebase này mong đợi), không phải một instant `new Date()` thô, vốn đọc là
          // "hôm qua" và bị khóa lịch ngay khoảng 7 tiếng mỗi ngày thật.
          date: data.date ? new Date(data.date) : todayAsScheduleDate(),
          duration: data.duration,
          notes: data.notes,
          exercises: {
            create: data.exercises.map((ex: any, index: number) => ({
              exerciseId: ex.exerciseId,
              programExerciseId: ex.programExerciseId ?? null,
              exerciseNameSnapshot: nameById.get(ex.exerciseId) ?? null,
              sets: ex.sets,
              reps: ex.reps,
              duration: ex.duration,
              weight: ex.weight,
              notes: ex.notes,
              order: index,
              workoutSets: {
                create: Array.from({ length: ex.sets }, (_, i) => ({
                  setNumber: i + 1,
                  reps: ex.reps ?? null,
                  weight: ex.weight ?? null,
                  rpe: ex.rpe ?? null,
                  rir: ex.rir ?? null,
                  bodyWeightAtSetKg: ex.bodyWeightAtSetKg ?? null,
                  durationSeconds: ex.durationSeconds ?? ex.duration ?? null,
                  distanceMeters: ex.distanceMeters ?? null,
                  completed: ex.completed === false ? false : true,
                })),
              },
            })),
          },
        },
        include: workoutInclude,
      });

      if (data.scheduleId) {
        const totalExercises = data.exercises.length;
        const totalSets = data.exercises.reduce(
          (sum: number, ex: any) => sum + Number(ex.sets || 0),
          0,
        );
        await tx.workoutSchedule.update({
          where: { id: data.scheduleId },
          data: {
            workoutId: workout.id,
            status: "COMPLETED",
            progressPercent: 100,
            completedAt: new Date(),
            totalExercises,
            completedExercises: totalExercises,
            totalSets,
            completedSets: totalSets,
            durationSeconds:
              typeof data.duration === "number"
                ? data.duration * 60
                : undefined,
          },
        });
      }

      return workout;
    });
  },

  async update(id: string, data: any) {
    // Cùng cách xác định snapshot bảo vệ lịch sử như create() ở trên.
    const exerciseIds = [...new Set(data.exercises.map((ex: any) => ex.exerciseId))] as string[];
    const exerciseRows = await prisma.exercise.findMany({
      where: { id: { in: exerciseIds } },
      select: { id: true, exerciseName: true },
    });
    const nameById = new Map(exerciseRows.map((e) => [e.id, e.exerciseName]));

    return prisma.$transaction(async (tx) => {
      await tx.workoutExercise.deleteMany({ where: { workoutId: id } });
      const workout = await tx.workout.update({
        where: { id },
        data: {
          name: data.name,
          description: data.description,
          date: data.date ? new Date(data.date) : undefined,
          duration: data.duration,
          notes: data.notes,
          exercises: {
            create: data.exercises.map((ex: any, index: number) => ({
              exerciseId: ex.exerciseId,
              programExerciseId: ex.programExerciseId ?? null,
              exerciseNameSnapshot: nameById.get(ex.exerciseId) ?? null,
              sets: ex.sets,
              reps: ex.reps,
              duration: ex.duration,
              weight: ex.weight,
              notes: ex.notes,
              order: index,
              workoutSets: {
                create: Array.from({ length: ex.sets }, (_, i) => ({
                  setNumber: i + 1,
                  reps: ex.reps ?? null,
                  weight: ex.weight ?? null,
                  rpe: ex.rpe ?? null,
                  rir: ex.rir ?? null,
                  bodyWeightAtSetKg: ex.bodyWeightAtSetKg ?? null,
                  durationSeconds: ex.durationSeconds ?? ex.duration ?? null,
                  distanceMeters: ex.distanceMeters ?? null,
                  completed: ex.completed === false ? false : true,
                })),
              },
            })),
          },
        },
        include: workoutInclude,
      });

      if (data.scheduleId) {
        const totalExercises = data.exercises.length;
        const totalSets = data.exercises.reduce(
          (sum: number, ex: any) => sum + Number(ex.sets || 0),
          0,
        );
        await tx.workoutSchedule.update({
          where: { id: data.scheduleId },
          data: {
            workoutId: id,
            status: "COMPLETED",
            progressPercent: 100,
            completedAt: new Date(),
            totalExercises,
            completedExercises: totalExercises,
            totalSets,
            completedSets: totalSets,
            durationSeconds:
              typeof data.duration === "number"
                ? data.duration * 60
                : undefined,
          },
        });
      }

      return workout;
    });
  },

  delete: (id: string) => prisma.workout.delete({ where: { id } }),

  updateSet: (
    setId: string,
    data: {
      reps?: number;
      weight?: number;
      rpe?: number;
      rir?: number;
      completed?: boolean;
      setType?: string | null;
      tempo?: string | null;
      rangeOfMotion?: string | null;
      side?: string | null;
      painScore?: number | null;
      techniqueNotes?: string | null;
      bodyWeightAtSetKg?: number | null;
      durationSeconds?: number | null;
      distanceMeters?: number | null;
    },
  ) =>
    prisma.workoutSet.update({
      where: { id: setId },
      data,
    }),

  findSetWithOwner: (setId: string, userId: string) =>
    prisma.workoutSet.findFirst({
      where: {
        id: setId,
        workoutExercise: { workout: { userId } },
      },
    }),

  async findExercisePRs(userId: string, exerciseId?: string) {
    const where: any = { workout: { userId } };
    if (exerciseId) where.exerciseId = exerciseId;

    const records = await prisma.workoutExercise.findMany({
      where,
      include: { exercise: true, workout: { select: { date: true } } },
      orderBy: { weight: "desc" },
    });

    // Gom theo bài tập, giữ tạ lớn nhất cho mỗi bài
    const prMap = new Map<string, any>();
    for (const r of records) {
      if (!r.weight) continue;
      const key = r.exerciseId;
      if (!prMap.has(key) || r.weight > prMap.get(key).weight) {
        prMap.set(key, {
          exerciseId: r.exerciseId,
          exerciseName: r.exercise?.exerciseName,
          weight: r.weight,
          reps: r.reps,
          sets: r.sets,
          date: r.workout?.date,
        });
      }
    }

    return Array.from(prMap.values());
  },

  // Mọi set đã log của các bài tập cho trước, của người dùng này, LOẠI TRỪ workout
  // được nêu tên — "lịch sử phải vượt" khi quyết định buổi vừa hoàn thành có lập PR mới không
  // (xem getSessionSummary của workout.service.ts). Chỉ dòng thô: phép so e1RM ước tính nằm
  // ở tầng service, cạnh nơi duy nhất công thức đó được import, không nhân đôi ở đây.
  findPriorSetsForExercises: (
    userId: string,
    exerciseIds: string[],
    excludeWorkoutId: string,
  ) => {
    if (exerciseIds.length === 0) return Promise.resolve([]);
    return prisma.workoutExercise.findMany({
      where: {
        exerciseId: { in: exerciseIds },
        workoutId: { not: excludeWorkoutId },
        weight: { not: null },
        workout: { userId },
      },
      select: { exerciseId: true, weight: true, reps: true },
    });
  },

  // Cùng truy vấn "lịch sử phải vượt" như findPriorSetsForExercises ở trên, nhưng cho
  // bài bodyweight (weight === null — không có tải ngoài). Giữ là method riêng thay vì nới
  // bộ lọc `weight` của truy vấn hiện có: phép so PR theo tạ của findPriorSetsForExercises sẽ
  // hỏng nếu các dòng bodyweight (weight null) bắt đầu chảy qua nó, nên đây là bổ sung, không
  // đổi hành vi hiện có. Xem hàng "Bodyweight exercise semantics" trong
  // docs/OPENGYM_VS_FITNESS_ASSISTANT_GAP_ANALYSIS.md: các bài chỉ-bodyweight trước đây không bao
  // giờ được tính PR, vì cả findPriorSetsForExercises lẫn findExercisePRs đều đòi weight != null.
  findPriorBodyweightRepsForExercises: (
    userId: string,
    exerciseIds: string[],
    excludeWorkoutId: string,
  ) => {
    if (exerciseIds.length === 0) return Promise.resolve([]);
    return prisma.workoutExercise.findMany({
      where: {
        exerciseId: { in: exerciseIds },
        workoutId: { not: excludeWorkoutId },
        weight: null,
        reps: { not: null },
        workout: { userId },
      },
      select: { exerciseId: true, reps: true },
    });
  },

  findForStats: (userId: string, startDate: Date) =>
    prisma.workout.findMany({
      where: { userId, date: { gte: startDate } },
      include: { exercises: true },
    }),

  // Điền sẵn "thành tích lần trước" (docs/TRAINING_PROGRESSION_ARCHITECTURE.md
  // §3, gap analysis P0 #1) — các set đã log thật theo từng set của buổi TRƯỚC gần nhất
  // cho một bài (không phải tổng ở mức WorkoutExercise mà findPriorSetsForExercises ở trên
  // dùng để so PR). Cố ý tách khỏi mọi phép tính mục tiêu đề xuất — chỉ là ngữ cảnh tham
  // khảo ("lần trước bạn thật sự làm gì"), không bao giờ trộn với nextTarget kê đơn của
  // exercise-progression.engine.ts.
  findLastCompletedSetsForExercise: async (
    userId: string,
    exerciseId: string,
    excludeWorkoutId?: string,
  ) => {
    // Lỗi thật tìm ra + sửa qua chính E2E của phiên này (cùng lớp lỗi với việc sửa mặc
    // định ngày của createWorkout ở nơi khác trong file này — xem comment đó về toàn bộ cơ
    // chế): một mệnh đề `date: { lt: new Date() }` từng nằm ở đây, nhằm "chỉ buổi đã xảy ra".
    // Nhưng `Workout.date` là một NHÃN ngày lịch neo UTC-midnight (khớp mọi ngày khác trong
    // codebase này, xem comment module của schedule-lock.util.ts), không phải instant thật —
    // so nó với một instant `new Date()` thô là cùng loại sai. Khoảng 7 tiếng mỗi ngày thật
    // (VN nửa đêm-7 giờ sáng), một workout thật sự hoàn thành "hôm nay" (giờ VN) có nhãn ngày
    // vẫn về mặt kỹ thuật nằm trong tương lai so với "bây giờ" UTC thô, nên bị loại sai — "thành
    // tích lần trước" lặng lẽ trả hasHistory:false cho một buổi người dùng vừa hoàn thành hôm
    // đó. Đã bỏ hẳn: `excludeWorkoutId` đã loại đúng buổi đang diễn ra theo id (ý định thật),
    // và `orderBy: date desc` + `findFirst` đã chọn buổi hoàn thành gần nhất — chưa bao giờ cần
    // bộ lọc instant ngày cho tính đúng ở đây.
    const priorWorkoutExercise = await prisma.workoutExercise.findFirst({
      where: {
        exerciseId,
        workout: { userId },
        ...(excludeWorkoutId ? { workoutId: { not: excludeWorkoutId } } : {}),
        workoutSets: { some: { completed: true } },
      },
      orderBy: { workout: { date: "desc" } },
      select: {
        workout: { select: { date: true } },
        workoutSets: {
          where: { completed: true },
          orderBy: { setNumber: "asc" },
          select: {
            setNumber: true,
            weight: true,
            bodyWeightAtSetKg: true,
            reps: true,
            rpe: true,
            rir: true,
            setType: true,
            durationSeconds: true,
            distanceMeters: true,
            isAmrap: true,
            amrapMinReps: true,
          },
        },
      },
    });
    return priorWorkoutExercise ?? null;
  },

  // Biến thể nhiều buổi của findLastCompletedSetsForExercise ở trên, cho
  // exercise-progression.engine.ts (docs/TRAINING_PROGRESSION_ARCHITECTURE.md §3), vốn cần
  // ít nhất 2 buổi gần đây để so sánh, không chỉ buổi gần nhất. Cùng lý do chỉ-set-đã-hoàn-
  // thành / không-bộ-lọc-instant-ngày như phiên bản một buổi.
  findRecentCompletedSessionsForExercise: async (
    userId: string,
    exerciseId: string,
    limit: number,
    excludeWorkoutId?: string,
  ) => {
    const workoutExercises = await prisma.workoutExercise.findMany({
      where: {
        exerciseId,
        workout: { userId },
        ...(excludeWorkoutId ? { workoutId: { not: excludeWorkoutId } } : {}),
        workoutSets: { some: { completed: true } },
      },
      orderBy: { workout: { date: "desc" } },
      take: limit,
      select: {
        workout: { select: { id: true, date: true, name: true } },
        // Roadmap P3.6 "Exercise history detail page" — mục "notes" của §26 đọc cái này
        // theo từng lần log thật. Thuần bổ sung (caller hiện có, vd ánh xạ đầu vào của
        // exercise-progression.engine.ts, chỉ destructure các field họ đã dùng).
        notes: true,
        workoutSets: {
          where: { completed: true },
          orderBy: { setNumber: "asc" },
          select: {
            setNumber: true,
            weight: true,
            reps: true,
            rpe: true,
            rir: true,
            setType: true,
            durationSeconds: true,
            distanceMeters: true,
            isAmrap: true,
            amrapMinReps: true,
          },
        },
      },
    });
    return workoutExercises;
  },

  // Số "buổi hoàn thành" chuẩn cho một khoảng ngày — các dòng WorkoutSchedule mà người
  // dùng thật sự đã xong (status === "COMPLETED"), khớp cùng định nghĩa mà adherence/metrics
  // training-cycle dùng ở nơi khác. Cố ý KHÔNG phải đếm các dòng Workout thô (xem findForStats
  // ở trên): một Workout có thể được log mà không gắn với lịch hoàn thành nào (hoặc một lịch
  // có thể được log lại), điều từng làm số "buổi hoàn thành" của trang này lệch khỏi báo cáo cycle.
  countCompletedSchedules: (userId: string, startDate: Date, endDate: Date) =>
    prisma.workoutSchedule.count({
      where: {
        userId,
        status: "COMPLETED",
        date: { gte: startDate, lte: endDate },
      },
    }),

  // Chỉ ngày của mọi lịch COMPLETED kể từ `since` — nguyên liệu thô cho phép tính
  // streak ngày liên tiếp thật, thay vì placeholder UI hard-code.
  findCompletedScheduleDates: (userId: string, since: Date) =>
    prisma.workoutSchedule.findMany({
      where: { userId, status: "COMPLETED", date: { gte: since } },
      select: { date: true },
      orderBy: { date: "desc" },
    }),

  // Thêm một set vào bài tập của workout đã có. Nếu cặp WorkoutExercise (workoutId, exerciseId)
  // chưa tồn tại, tạo nó trước với `order` kế tiếp.
  async appendSet(
    workoutId: string,
    exerciseId: string,
    setData: {
      setNumber?: number;
      weight?: number;
      reps?: number;
      rpe?: number;
      rir?: number;
      setType?: string | null;
      tempo?: string | null;
      rangeOfMotion?: string | null;
      side?: string | null;
      painScore?: number | null;
      techniqueNotes?: string | null;
    },
  ) {
    let workoutExercise = await prisma.workoutExercise.findFirst({
      where: { workoutId, exerciseId },
      include: {
        workoutSets: { orderBy: { setNumber: "desc" as const }, take: 1 },
      },
    });
    if (!workoutExercise) {
      const maxOrder = await prisma.workoutExercise.findFirst({
        where: { workoutId },
        orderBy: { order: "desc" },
        select: { order: true },
      });
      // Snapshot bảo vệ lịch sử — cùng lý do với create()/update()
      // ở trên.
      const exerciseRow = await prisma.exercise.findUnique({
        where: { id: exerciseId },
        select: { exerciseName: true },
      });
      workoutExercise = await prisma.workoutExercise.create({
        data: {
          workoutId,
          exerciseId,
          exerciseNameSnapshot: exerciseRow?.exerciseName ?? null,
          sets: 0,
          order: (maxOrder?.order ?? -1) + 1,
        },
        include: { workoutSets: true },
      });
    }
    if (!workoutExercise) {
      throw new Error("Workout exercise could not be created");
    }
    const nextSetNumber =
      setData.setNumber ?? (workoutExercise.workoutSets[0]?.setNumber ?? 0) + 1;
    return prisma.workoutSet.create({
      data: {
        workoutExerciseId: workoutExercise.id,
        setNumber: nextSetNumber,
        weight: setData.weight,
        reps: setData.reps,
        rpe: setData.rpe,
        rir: setData.rir,
        setType: setData.setType,
        tempo: setData.tempo,
        rangeOfMotion: setData.rangeOfMotion,
        side: setData.side,
        painScore: setData.painScore,
        techniqueNotes: setData.techniqueNotes,
      },
    });
  },
};
