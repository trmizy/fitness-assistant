import { useCallback, useMemo } from "react";
import { RefreshControl, ScrollView, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { router, useFocusEffect } from "expo-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import Svg, { Polyline } from "react-native-svg";
import {
  Activity,
  Apple,
  BarChart3,
  Bell,
  CalendarClock,
  Beef,
  CalendarCheck,
  ChevronRight,
  ClipboardList,
  Droplets,
  Dumbbell,
  Flame,
  Compass,
  ScanLine,
  Search,
  TrendingUp,
  type LucideIcon,
} from "lucide-react-native";

import {
  Badge,
  Button,
  Card,
  CountUp,
  EmptyState,
  ProgressRing,
  SectionHeader,
  Skeleton,
  Stagger,
  StaggerItem,
  Tappable,
} from "../../src/components/ui";
import { useApp } from "../../src/context/AppContext";
import { fullName, givenName } from "../../src/lib/personName";
import {
  contractService,
  inbodyService,
  nutritionService,
  profileService,
  sessionService,
  statsService,
  workoutService,
} from "../../src/services/api";
import { useCalendarDay } from "../../src/hooks/useCalendarDay";
import { usePullToRefresh } from "../../src/hooks/usePullToRefresh";
import { useUnreadNotifications } from "../../src/features/notifications/useNotifications";
import { AvatarWithAiPlan } from "../../src/features/aiPlan/AiPlanBadge";
import {
  addDays,
  formatScheduleDate,
  greetingForHour,
  parseApiDateOnly,
  sortInBodyNewestFirst,
  startOfWeek,
  toDateInputValue,
} from "../../src/utils/date";
import {
  buildActivityWeek,
  changeLabel,
  currentStreak,
  isSameLocalDay as isToday,
  heroDateLabel,
  selectUpcomingSchedules,
  weekPlanProgress,
} from "../../src/features/dashboard/dashboardWeek";
import { normalizeLogs, sumTotals } from "../../src/features/nutrition/nutritionMath";
import {
  bodySeries,
  programSummary,
  recentWorkouts,
  seriesDelta,
  sparklinePoints,
  workoutDateLabel,
  type TrendPoint,
} from "../../src/features/dashboard/dashboardBody";
import { pickNextPtSession } from "../../src/features/services/nextPtSession";
import { normalizeContracts } from "../../src/features/services/contracts";
import { clientUpcomingKey, mergeSessionSources, normalizeSessions, rawSessionsForRole, SESSION_STATUS } from "../../src/features/services/sessions";
import { useWorkspaceAccent } from "../../src/theme/workspace";
import { designTokens } from "../../src/theme/colors";
import { anchorOptionsFor } from "../../src/config/returnPath";

/**
 * CL-01 — client dashboard.
 *
 * Visual authority: `New Frontend/src/screens/Home.tsx`. Behavioural authority: web's
 * `pages/client/ClientDashboard.tsx` — same five queries, same date conventions, same
 * newest-first InBody ordering (the web file carries a comment about a real bug where a bare
 * `["profile"]` key stopped matching the InBody upload's invalidation; the key here is the same
 * `["profile", userId]` for the same reason).
 *
 * Two cards from the reference are deliberately NOT rendered yet, rather than filled with
 * invented content: the "AI Coach có gợi ý mới" nudge (there is no suggestion endpoint until the
 * chat/AI work in Phase 9) and the "buổi tập chờ xác nhận" nudge (session confirmation is Phase
 * 7's contract/session flow). Both are recorded as PARTIAL in MOBILE_MIGRATION_MANIFEST.md.
 * Rendering either one now would mean hardcoding a claim the backend never made.
 *
 * The reference's stat tiles are calories and water. Calories are real and now rendered from the
 * nutrition domain (same figures as the nutrition screen: the server's `actualProgress` when a
 * program is running, the day's own logs otherwise). Water is NOT: `waterMl` exists on
 * NutritionGoal as a *target* only, and nothing in the product logs water intake — the same reason
 * the monthly summary drops its water tile. Rather than draw a tile that can only ever read
 * "— / 3.0 L", the second nutrition tile shows protein, the macro the app does track, and the gap
 * is recorded in MOBILE_BACKEND_GAPS.md. The body pair (weight, muscle) web already shows on this
 * screen stays above it.
 *
 * 14B.7 (PG-C1) adds what web's dashboard has and this screen lacked: weight/muscle trend lines, body
 * fat, the 30-day session count, the active program card and recent workouts. Two web blocks are NOT
 * ported: "Calories tuần này" is a permanent "Không có dữ liệu" placeholder on web, and "AI Insights"
 * is two sentences templated from the latest InBody numbers under an "AI · Trực tiếp" label — no AI
 * call is made, so showing it here would claim something the product does not do.
 */
export default function ClientDashboardScreen() {
  const { user } = useApp();
  const accent = useWorkspaceAccent();
  const queryClient = useQueryClient();
  const insets = useSafeAreaInsets();

  // Not read once at mount: this tab outlives midnight (see useCalendarDay).
  const { now: today, dayKey } = useCalendarDay();
  const range = useMemo(() => {
    const todayStart = parseApiDateOnly(dayKey);
    return {
      todayStart,
      startDate: toDateInputValue(todayStart),
      endDate: toDateInputValue(addDays(todayStart, 30)),
      weekStart: startOfWeek(todayStart),
      monthAgo: toDateInputValue(addDays(todayStart, -30)),
      // fitness-service compares `date <= endDate` at midnight, so tomorrow keeps today's sessions in.
      tomorrow: toDateInputValue(addDays(todayStart, 1)),
    };
  }, [dayKey]);

  const profileQuery = useQuery({
    // Must match the key the InBody upload flow invalidates — see the web file's comment.
    queryKey: ["profile", user?.id],
    queryFn: async () => {
      const res = await profileService.getProfile();
      return res.profile;
    },
    enabled: !!user?.id,
  });

  const unreadNotifications = useUnreadNotifications();

  const inbodyQuery = useQuery({
    queryKey: ["inbody-history"],
    queryFn: inbodyService.getHistory,
  });

  const programQuery = useQuery({
    queryKey: ["current-workout-program"],
    queryFn: () => workoutService.getCurrentProgram(),
  });

  const schedulesQuery = useQuery({
    queryKey: ["workout-schedules", "dashboard-upcoming"],
    queryFn: () =>
      workoutService.getSchedules(10, {
        startDate: range.startDate,
        endDate: range.endDate,
      }),
  });

  // This week's real schedules, for the streak card's "X/Y buổi". Same key and request as Tập luyện > Lịch tuần,
  // so the two screens share one cache entry and cannot disagree about the week.
  const weekSchedulesQuery = useQuery({
    queryKey: ["workout-schedules", "week", toDateInputValue(range.weekStart)],
    queryFn: () =>
      workoutService.getSchedules(50, {
        startDate: toDateInputValue(range.weekStart),
        endDate: toDateInputValue(addDays(range.weekStart, 6)),
      }),
  });

  // The reference's "Hoạt động tuần" bars. Web's dashboard has no equivalent (its own weekly
  // panel is an explicit "no data" placeholder), so this reads the real activity heatmap the
  // stats screens use instead of inventing a series.
  const activityQuery = useQuery({
    queryKey: ["activity-heatmap", "dashboard-week"],
    queryFn: () =>
      statsService.getActivityHeatmap(
        toDateInputValue(range.weekStart),
        toDateInputValue(addDays(range.weekStart, 6)),
      ),
  });

  // Nutrition (Phase 6): the two tiles the reference puts on this screen. Same three sources the
  // nutrition screen uses, so the two screens can never disagree about today's number.
  const nutritionGoalQuery = useQuery({
    queryKey: ["nutrition-goal"],
    queryFn: () => nutritionService.getGoal(),
  });
  const nutritionLogsQuery = useQuery({
    queryKey: ["nutrition-logs", range.startDate],
    queryFn: () => nutritionService.getLogs(range.startDate, range.startDate),
  });
  const nutritionTaskQuery = useQuery({
    queryKey: ["nutrition-daily-task", range.startDate],
    queryFn: () => nutritionService.getDailyTask(range.startDate),
  });

  // 14B.7 (PG-C1) — web's "Tập luyện gần đây" (4 rows) and the "Buổi tập · 30 ngày qua" tile. Web
  // counts the 4-row page, so its tile can never pass 4; this counts the real 30-day window.
  const recentQuery = useQuery({
    queryKey: ["workout-history", "dashboard-recent"],
    queryFn: () => workoutService.getHistory(1, 4),
  });
  const monthQuery = useQuery({
    queryKey: ["workout-history", "dashboard-30d", range.monthAgo],
    queryFn: () => workoutService.getInRange(range.monthAgo, range.tomorrow),
  });

  // The dashboard is a tab root: it stays mounted while the user logs a meal on another screen, so
  // without this the tile would still show the figure from before the meal (global staleTime 30s).
  useFocusEffect(
    useCallback(() => {
      void queryClient.refetchQueries({ queryKey: ["nutrition-logs", range.startDate], type: "active" }, { cancelRefetch: false });
      void queryClient.refetchQueries({ queryKey: ["nutrition-daily-task", range.startDate], type: "active" }, { cancelRefetch: false });
    }, [queryClient, range.startDate]),
  );

  const { refreshing, onRefresh } = usePullToRefresh([
    ["profile", user?.id],
    ["inbody-history"],
    ["current-workout-program"],
    ["workout-schedules", "dashboard-upcoming"],
    ["workout-schedules", "week"],
    ["activity-heatmap", "dashboard-week"],
    ["nutrition-goal"],
    ["nutrition-logs", range.startDate],
    ["nutrition-daily-task", range.startDate],
    ["workout-history"],
  ]);

  // Prefer the server's own progress figure when a nutrition program is running, exactly as
  // app/client/workout/nutrition/index.tsx does; fall back to summing the day's logs.
  const loggedTotals = useMemo(
    () => sumTotals(normalizeLogs(nutritionLogsQuery.data)),
    [nutritionLogsQuery.data],
  );
  const eaten = {
    calories: nutritionTaskQuery.data?.actualProgress?.calories ?? loggedTotals.calories,
    protein: nutritionTaskQuery.data?.actualProgress?.protein ?? loggedTotals.protein,
  };
  const nutritionGoal = nutritionGoalQuery.data;
  const nutritionLoading = nutritionLogsQuery.isLoading || nutritionGoalQuery.isLoading;

  const sortedInBody = useMemo(
    () => sortInBodyNewestFirst(Array.isArray(inbodyQuery.data) ? inbodyQuery.data : []),
    [inbodyQuery.data],
  );
  const latest: any = sortedInBody[0];
  const prev: any = sortedInBody[1];

  const weightSeries = useMemo(() => bodySeries(inbodyQuery.data, "weight"), [inbodyQuery.data]);
  const muscleSeries = useMemo(() => bodySeries(inbodyQuery.data, "muscleMass"), [inbodyQuery.data]);
  const recent = useMemo(() => recentWorkouts(recentQuery.data), [recentQuery.data]);
  const sessions30 = Array.isArray(monthQuery.data) ? monthQuery.data.length : null;

  const week = useMemo(() => buildActivityWeek(range.weekStart, activityQuery.data?.days), [
    range.weekStart,
    activityQuery.data,
  ]);
  const { planned: plannedThisWeek, done: doneThisWeek } = useMemo(
    () => weekPlanProgress(weekSchedulesQuery.data, range.weekStart),
    [weekSchedulesQuery.data, range.weekStart],
  );
  const weekProgress = plannedThisWeek > 0 ? doneThisWeek / plannedThisWeek : 0;
  const streak = useMemo(() => currentStreak(activityQuery.data?.days), [activityQuery.data]);

  const program = programQuery.data as any;
  const activeProgram = programSummary(program);
  // A started session stays "next" (it is the one to resume) and "Sắp tới" starts after it — both
  // rules live in selectUpcomingSchedules, where they are tested.
  const {
    upcoming,
    next: nextSchedule,
    later: laterSchedules,
  } = useMemo(() => selectUpcomingSchedules(schedulesQuery.data), [schedulesQuery.data]);
  const nextDay = nextSchedule?.programDay;
  const nextExerciseCount = nextDay?.exercises?.length ?? 0;

  const loading =
    profileQuery.isLoading ||
    inbodyQuery.isLoading ||
    programQuery.isLoading ||
    schedulesQuery.isLoading;

  return (
    <ScrollView
      className="flex-1 bg-background"
      contentContainerStyle={{ paddingTop: insets.top + 16, paddingBottom: 112 }}
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={onRefresh}
          tintColor={accent.primary}
          colors={[accent.primary]}
        />
      }
    >
      {/* Header */}
      <View className="flex-row items-center justify-between px-5">
        <View className="flex-1">
          <Text className="font-body text-sm text-muted-foreground">
            {greetingForHour(today.getHours())}
          </Text>
          <Text className="font-display text-2xl text-foreground" numberOfLines={1}>
            {givenName(user, "Bạn")}
          </Text>
        </View>
        <View className="flex-row items-center gap-3">
          <RoundButton icon={Search} onPress={() => router.push("/client/library/search")} />
          <RoundButton icon={Bell} dot={unreadNotifications > 0} onPress={() => router.push("/client/notifications")} />
          <AvatarWithAiPlan name={fullName(user, "Bạn")} size={44} />
        </View>
      </View>

      <Stagger className="gap-5 px-5 pt-6">
        {/* Streak hero */}
        <StaggerItem>
          <Card className="overflow-hidden p-5">
            <View className="flex-row items-center justify-between">
              <View className="flex-1 pr-3">
                <View className="flex-row items-center gap-2">
                  <Flame size={18} color={accent.primary} strokeWidth={2.5} />
                  <Text className="font-body-semibold text-sm text-primary">Chuỗi ngày tập</Text>
                </View>
                {activityQuery.isLoading ? (
                  <Skeleton className="mt-2 h-10 w-32 rounded-xl" />
                ) : (
                  <Text className="font-display mt-1 text-4xl text-foreground">
                    <CountUp to={streak} /> ngày
                  </Text>
                )}
                <Text className="mt-1 font-body text-sm text-muted-foreground">
                  {weekSchedulesQuery.isLoading
                    ? "Đang tải lịch tuần…"
                    : plannedThisWeek > 0
                    ? `Tuần này ${doneThisWeek}/${plannedThisWeek} buổi đã hoàn thành`
                    : "Chưa có buổi nào lên lịch cho tuần này"}
                </Text>
              </View>
              <ProgressRing progress={weekProgress} size={92}>
                <Text className="font-display text-xl text-foreground">
                  <CountUp to={Math.round(weekProgress * 100)} suffix="%" />
                </Text>
                <Text className="font-body text-[11px] text-muted-foreground">tuần này</Text>
              </ProgressRing>
            </View>
          </Card>
        </StaggerItem>

        {/* Quick access */}
        <StaggerItem>
          <View className="flex-row gap-2.5">
            <QuickAction icon={ClipboardList} label="Kế hoạch" onPress={() => router.push("/client/plans")} />
            <QuickAction icon={BarChart3} label="Thống kê" onPress={() => router.push("/client/stats/activity")} />
            <QuickAction icon={ScanLine} label="InBody" onPress={() => router.push("/client/inbody")} />
            {/* Was "Tin nhắn", a duplicate of the Trò chuyện tab — replaced by the Discover hub (29/9). */}
            <QuickAction icon={Compass} label="Khám phá" onPress={() => router.push("/client/library")} />
          </View>
        </StaggerItem>

        {/* Today's / next planned session */}
        <StaggerItem>
          <Card className="p-4">
            {loading ? (
              <Skeleton className="h-28 rounded-xl" />
            ) : nextSchedule ? (
              <>
                <View className="mb-3 flex-row items-center justify-between">
                  <View className="flex-1 flex-row items-center gap-2 pr-2">
                    <Badge tone={isToday(nextSchedule.date) ? "success" : "info"}>
                      {heroDateLabel(nextSchedule.date, formatScheduleDate(nextSchedule.date), today)}
                    </Badge>
                    <Text className="flex-1 font-body-semibold text-sm text-foreground" numberOfLines={1}>
                      {nextDay?.title ?? nextDay?.name ?? nextSchedule?.name ?? "Buổi tập"}
                    </Text>
                  </View>
                  {nextExerciseCount > 0 ? (
                    <Text className="font-body text-xs text-muted-foreground">
                      {nextExerciseCount} bài
                    </Text>
                  ) : null}
                </View>
                {nextExerciseCount > 0 ? (
                  <View className="mb-4 flex-row gap-1.5">
                    {Array.from({ length: Math.min(nextExerciseCount, 10) }).map((_, i) => (
                      <View key={i} className="h-1.5 flex-1 rounded-full bg-panel" />
                    ))}
                  </View>
                ) : null}
                <Tappable
                  className="flex-row items-center justify-center gap-2 rounded-xl bg-primary py-3"
                  onPress={() => router.push("/client/workout")}
                >
                  <Dumbbell size={18} color={accent.onPrimary} strokeWidth={2.5} />
                  <Text className="font-body-semibold text-on-primary">
                    {nextSchedule?.workoutId || nextSchedule?.workout?.id
                      ? "Tiếp tục buổi tập"
                      : isToday(nextSchedule.date)
                        ? "Bắt đầu buổi tập"
                        : "Xem lịch tập"}
                  </Text>
                </Tappable>
              </>
            ) : (
              <EmptyState
                icon={Dumbbell}
                title="Chưa có buổi nào được lên lịch"
                description={
                  program
                    ? "Kế hoạch của bạn chưa xếp buổi nào trong 30 ngày tới."
                    : "Tạo kế hoạch tập để bắt đầu."
                }
                actionLabel="Mở Tập luyện"
                onAction={() => router.push("/client/workout")}
              />
            )}
          </Card>
        </StaggerItem>

        {/* Shortcut to "Lịch tập luyện" with the PT — only while a session is still ahead. */}
        <NextPtSessionCard />

        {/* 14B.7 (PG-C1) — web "Kế hoạch đang dùng". */}
        {activeProgram ? (
          <StaggerItem>
            <Tappable onPress={() => router.push("/client/workout/programs")} accessibilityLabel="Kế hoạch đang dùng">
              <Card className="flex-row items-center gap-3 p-4">
                <View className="h-10 w-10 items-center justify-center rounded-xl bg-primary/15">
                  <ClipboardList size={19} color={accent.primary} />
                </View>
                <View className="min-w-0 flex-1">
                  <Text className="font-body text-xs text-muted-foreground">Kế hoạch đang dùng</Text>
                  <Text className="font-body-semibold text-sm text-foreground" numberOfLines={1}>
                    {activeProgram.name}
                  </Text>
                  <Text className="font-body text-xs text-muted-foreground">
                    {`${activeProgram.days ?? "--"} ngày · ${activeProgram.exercises || "--"} bài tập`}
                  </Text>
                </View>
                <ChevronRight size={18} color="#8b9299" />
              </Card>
            </Tappable>
          </StaggerItem>
        ) : null}

        {/* Nutrition — the reference's own tile pair (calories; water has no data source, see the
            file header, so protein takes its place). Both open the nutrition screen. */}
        <StaggerItem>
          <View className="flex-row gap-3">
            <StatTile
              icon={Flame}
              tint={accent.chart1}
              label="Calo hôm nay"
              value={nutritionLoading ? "" : String(Math.round(eaten.calories))}
              sub={
                nutritionGoal?.id && nutritionGoal.calories
                  ? `/ ${nutritionGoal.calories.toLocaleString("vi-VN")} kcal`
                  : "Chưa đặt mục tiêu calo"
              }
              loading={nutritionLoading}
              onPress={() => router.push("/client/workout/nutrition")}
            />
            <StatTile
              icon={Beef}
              tint={accent.primary}
              label="Đạm hôm nay"
              value={nutritionLoading ? "" : `${Math.round(eaten.protein)}g`}
              sub={
                nutritionGoal?.id && nutritionGoal.protein
                  ? `/ ${Math.round(nutritionGoal.protein)} g`
                  : "Chưa đặt mục tiêu đạm"
              }
              loading={nutritionLoading}
              onPress={() => router.push("/client/workout/nutrition")}
            />
          </View>
        </StaggerItem>

        {/* Body metrics — what web already shows on this screen. */}
        <StaggerItem>
          <View className="flex-row gap-3">
            <StatTile
              icon={TrendingUp}
              tint={accent.chart2}
              label="Cân nặng"
              value={latest?.weight != null ? `${latest.weight} kg` : "Chưa có"}
              sub={changeLabel(latest?.weight, prev?.weight, "kg")}
              loading={inbodyQuery.isLoading}
            />
            <StatTile
              icon={Apple}
              tint={accent.chart3}
              label="Cơ bắp"
              value={latest?.muscleMass != null ? `${latest.muscleMass} kg` : "Chưa có"}
              sub={changeLabel(latest?.muscleMass, prev?.muscleMass, "kg")}
              loading={inbodyQuery.isLoading}
            />
          </View>
        </StaggerItem>

        {/* 14B.7 (PG-C1) — web's other two KPI tiles: body fat and sessions in the last 30 days. */}
        <StaggerItem>
          <View className="flex-row gap-3">
            <StatTile
              icon={Droplets}
              tint={designTokens.warning}
              label="Mỡ cơ thể"
              value={latest?.bodyFatPct != null && Number(latest.bodyFatPct) > 0 ? `${latest.bodyFatPct}%` : "Chưa có"}
              sub={changeLabel(latest?.bodyFatPct, prev?.bodyFatPct, "%")}
              loading={inbodyQuery.isLoading}
            />
            <StatTile
              icon={CalendarCheck}
              tint={accent.primary}
              label="Buổi tập"
              value={sessions30 == null ? "Chưa có" : String(sessions30)}
              sub="30 ngày qua"
              loading={monthQuery.isLoading}
            />
          </View>
        </StaggerItem>

        {/* 14B.7 (PG-C1) — web "Xu hướng cân nặng" + "Cơ bắp" charts. */}
        {weightSeries.length > 1 || muscleSeries.length > 1 ? (
          <StaggerItem>
            <Card className="gap-4 p-4">
              <View className="flex-row items-center justify-between">
                <Text className="font-display text-base text-foreground">Xu hướng cơ thể</Text>
                <Tappable onPress={() => router.push("/client/inbody")} hitSlop={8}>
                  <Text className="font-body-semibold text-xs text-primary">InBody</Text>
                </Tappable>
              </View>
              {weightSeries.length > 1 ? <TrendLine title="Cân nặng" unit="kg" points={weightSeries} color={accent.chart2} lowerIsGood /> : null}
              {muscleSeries.length > 1 ? <TrendLine title="Cơ bắp" unit="kg" points={muscleSeries} color={accent.chart3} /> : null}
            </Card>
          </StaggerItem>
        ) : null}

        {/* Weekly activity */}
        <StaggerItem>
          <Card className="p-4">
            <View className="mb-4 flex-row items-center justify-between">
              <View className="flex-row items-center gap-2">
                <Activity size={18} color={accent.primary} />
                <Text className="font-display text-base text-foreground">Hoạt động tuần</Text>
              </View>
              <Text className="font-body-semibold text-xs text-primary">
                {doneThisWeek}/{week.length} ngày
              </Text>
            </View>
            <View className="h-28 flex-row items-end justify-between gap-2">
              {week.map((day) => (
                <View key={day.label} className="flex-1 items-center gap-2">
                  {/* flex-1, not h-full: h-full made the bar track 100% of the row on top of the
                      label and gap below it, so a fully-trained day overflowed upward over the
                      card title. */}
                  <View className="w-full flex-1 justify-end">
                    <View
                      className={`w-full rounded-md ${day.value >= 1 ? "bg-primary" : "bg-primary/35"}`}
                      style={{ height: `${Math.max(day.value * 100, 4)}%` }}
                    />
                  </View>
                  <Text className="font-body text-[11px] text-muted-foreground">{day.label}</Text>
                </View>
              ))}
            </View>
          </Card>
        </StaggerItem>

        {/* Upcoming */}
        <StaggerItem>
          <View>
            <SectionHeader
              title="Sắp tới"
              action="Xem lịch"
              onAction={() => router.push("/client/workout")}
            />
            <Card>
              {schedulesQuery.isLoading ? (
                <View className="p-4">
                  <Skeleton className="h-12 rounded-xl" />
                </View>
              ) : laterSchedules.length === 0 ? (
                <View className="p-4">
                  <Text className="font-body text-sm text-muted-foreground">
                    {upcoming.length === 0
                      ? "Không có buổi nào trong 30 ngày tới."
                      : "Không có buổi nào khác trong 30 ngày tới."}
                  </Text>
                </View>
              ) : (
                laterSchedules.map((s: any, i: number) => (
                  <View
                    key={s.id ?? `${s.date}-${i}`}
                    className={`flex-row items-center gap-3 p-4 ${i > 0 ? "border-t border-border" : ""}`}
                  >
                    <View className="w-20 shrink-0">
                      <Text className="font-display text-sm text-primary">
                        {formatScheduleDate(s.date)}
                      </Text>
                    </View>
                    <View className="flex-1">
                      <Text className="font-body text-sm text-foreground" numberOfLines={1}>
                        {s?.programDay?.title ?? s?.programDay?.name ?? s?.name ?? "Buổi tập"}
                      </Text>
                    </View>
                    <Badge tone="neutral">
                      {(s?.programDay?.exercises?.length ?? 0) > 0
                        ? `${s.programDay.exercises.length} bài`
                        : "Cá nhân"}
                    </Badge>
                  </View>
                ))
              )}
            </Card>
          </View>
        </StaggerItem>

        {/* 14B.7 (PG-C1) — web "Tập luyện gần đây". */}
        <StaggerItem>
          <View>
            <SectionHeader title="Tập luyện gần đây" action="Xem tất cả" onAction={() => router.push("/client/workout")} />
            <Card>
              {recentQuery.isLoading ? (
                <View className="p-4">
                  <Skeleton className="h-12 rounded-xl" />
                </View>
              ) : recent.length === 0 ? (
                <View className="p-4">
                  <Text className="font-body text-sm text-muted-foreground">Chưa có buổi tập nào được ghi lại.</Text>
                </View>
              ) : (
                recent.map((w, i) => (
                  <View key={w.id} className={`flex-row items-center gap-3 p-4 ${i > 0 ? "border-t border-border" : ""}`}>
                    <View className="min-w-0 flex-1">
                      <Text className="font-body-semibold text-sm text-foreground" numberOfLines={1}>
                        {w.name}
                      </Text>
                      <Text className="font-body text-xs text-muted-foreground">
                        {[workoutDateLabel(w.date), w.minutes ? `${w.minutes} phút` : null, w.exercises ? `${w.exercises} bài` : null]
                          .filter(Boolean)
                          .join(" · ")}
                      </Text>
                    </View>
                  </View>
                ))
              )}
            </Card>
          </View>
        </StaggerItem>
      </Stagger>
    </ScrollView>
  );
}

// ── helpers ────────────────────────────────────────────────────────────────────────────────

// Week bars, streak, next/later schedules and change labels: src/features/dashboard/dashboardWeek.ts.

/** Small line of one InBody field over the last measurements (oldest → newest), newest value + change. */
const WEEKDAY_SHORT = ["CN", "T2", "T3", "T4", "T5", "T6", "T7"];
const hhmm = (d: Date) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;

/**
 * "Buổi tập với PT" — the nearest REQUESTED/CONFIRMED/PENDING_CLIENT_CONFIRMATION session. Reads the
 * same queries (same keys) as the booking screen, so the cache is shared; the whole cache is cleared on
 * account switch (AppContext). Renders nothing while loading, on error or with no upcoming session, so it
 * can never break the home screen.
 */
function NextPtSessionCard() {
  const { user } = useApp();
  const uid = user?.id ?? "guest";
  const upcomingQuery = useQuery({
    queryKey: clientUpcomingKey(uid),
    queryFn: () => sessionService.getMyUpcoming("client"),
  });
  const pendingQuery = useQuery({
    queryKey: ["sessions-pending-confirmation"],
    queryFn: () => sessionService.listPendingConfirmation(),
  });
  const contractsQuery = useQuery({
    queryKey: ["client-contracts"],
    queryFn: () => contractService.getByClient(),
  });

  const sessions = useMemo(() => {
    try {
      return mergeSessionSources(normalizeSessions(rawSessionsForRole(upcomingQuery.data, "client", uid)), normalizeSessions(pendingQuery.data));
    } catch {
      return [];
    }
  }, [upcomingQuery.data, pendingQuery.data, uid]);
  const next = useMemo(() => pickNextPtSession(sessions, new Date()), [sessions]);

  if (upcomingQuery.isLoading || upcomingQuery.isError || !next) return null;
  const start = next.startAt ? new Date(next.startAt) : null;
  if (!start || Number.isNaN(start.getTime())) return null;
  const end = next.endAt ? new Date(next.endAt) : null;
  const when = `${WEEKDAY_SHORT[start.getDay()]} ${String(start.getDate()).padStart(2, "0")}/${String(start.getMonth() + 1).padStart(2, "0")} · ${hhmm(start)}${
    end && !Number.isNaN(end.getTime()) ? `–${hhmm(end)}` : ""
  }`;
  let ptName = "";
  try {
    ptName = normalizeContracts(contractsQuery.data).find((c) => c.ptUserId === next.ptUserId)?.ptName ?? "";
  } catch {
    ptName = "";
  }
  const status = SESSION_STATUS[next.status];
  const awaiting = sessions.some((s) => s.status === "PENDING_CLIENT_CONFIRMATION");

  return (
    <StaggerItem>
      <Card className="gap-3 p-4">
        <View className="flex-row items-center justify-between gap-2">
          <View className="flex-1 flex-row items-center gap-2">
            <CalendarClock size={18} color="#8b9299" />
            <Text className="font-body-semibold text-sm text-foreground">Buổi tập với PT</Text>
          </View>
          {status ? <Badge tone={status.tone}>{status.label}</Badge> : null}
        </View>
        <View>
          <Text className="font-body-semibold text-base text-foreground">{when}</Text>
          {ptName ? (
            <Text className="font-body text-xs text-muted-foreground" numberOfLines={1}>
              {ptName}
            </Text>
          ) : null}
        </View>
        {awaiting ? (
          <Text className="font-body text-xs text-muted-foreground">Có buổi chờ bạn xác nhận</Text>
        ) : null}
        <Button variant="secondary" size="sm" icon={CalendarClock} onPress={() => router.push("/client/services/booking" as never, anchorOptionsFor("/client/services/booking"))}>
          Xem lịch
        </Button>
      </Card>
    </StaggerItem>
  );
}

function TrendLine({
  title,
  unit,
  points,
  color,
  lowerIsGood,
}: {
  title: string;
  unit: string;
  points: TrendPoint[];
  color: string;
  lowerIsGood?: boolean;
}) {
  const W = 300;
  const H = 64;
  const delta = seriesDelta(points, unit);
  const good = delta == null || delta.diff === 0 ? null : lowerIsGood ? delta.diff < 0 : delta.diff > 0;
  return (
    <View className="gap-1.5">
      <View className="flex-row items-center justify-between">
        <Text className="font-body text-xs text-muted-foreground">
          {`${title} · `}
          <Text className="font-body-semibold text-foreground">{`${points[points.length - 1].value} ${unit}`}</Text>
        </Text>
        {delta ? (
          <Badge tone={good == null ? "neutral" : good ? "success" : "warning"}>{delta.text}</Badge>
        ) : null}
      </View>
      <Svg width="100%" height={H} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
        <Polyline
          points={sparklinePoints(points.map((p) => p.value), W, H)}
          fill="none"
          stroke={color}
          strokeWidth={2.5}
          strokeLinejoin="round"
          strokeLinecap="round"
        />
      </Svg>
      <View className="flex-row justify-between">
        <Text className="font-body text-[10px] text-muted-foreground">{points[0].label}</Text>
        <Text className="font-body text-[10px] text-muted-foreground">{points[points.length - 1].label}</Text>
      </View>
    </View>
  );
}

function RoundButton({
  icon: Icon,
  dot,
  onPress,
}: {
  icon: LucideIcon;
  dot?: boolean;
  onPress: () => void;
}) {
  return (
    <Tappable
      className="h-11 w-11 items-center justify-center rounded-full border border-border bg-card"
      onPress={onPress}
    >
      <Icon size={20} color="#8b9299" />
      {dot ? (
        <View className="absolute right-2.5 top-2.5 h-2 w-2 rounded-full bg-primary" />
      ) : null}
    </Tappable>
  );
}

function QuickAction({
  icon: Icon,
  label,
  onPress,
}: {
  icon: LucideIcon;
  label: string;
  onPress: () => void;
}) {
  const accent = useWorkspaceAccent();
  return (
    <Tappable
      className="flex-1 items-center gap-2 rounded-2xl border border-border bg-card py-3.5"
      onPress={onPress}
    >
      <View className="h-10 w-10 items-center justify-center rounded-xl bg-primary/15">
        <Icon size={19} color={accent.primary} />
      </View>
      <Text className="font-body-medium text-[11px] text-muted-foreground">{label}</Text>
    </Tappable>
  );
}

function StatTile({
  icon: Icon,
  tint,
  label,
  value,
  sub,
  loading,
  onPress,
}: {
  icon: LucideIcon;
  tint: string;
  label: string;
  value: string;
  sub: string;
  loading?: boolean;
  onPress?: () => void;
}) {
  // `flex-1` only when the Card itself is the row child. Inside the Tappable it must be `grow`:
  // flex-1 there means flex-basis 0 in a column whose height comes from its children, so the
  // Card collapsed to its padding and the value text was clipped (same bug as the Phase 13
  // admin KPI tiles).
  const body = (
    <Card className={onPress ? "grow p-4" : "flex-1 p-4"}>
      <View
        className="mb-3 h-9 w-9 items-center justify-center rounded-lg"
        style={{ backgroundColor: `${tint}26` }}
      >
        <Icon size={18} color={tint} />
      </View>
      <Text className="font-body text-xs text-muted-foreground">{label}</Text>
      {loading ? (
        <Skeleton className="my-1 h-7 w-20 rounded-lg" />
      ) : (
        <Text className="font-display text-2xl leading-tight text-foreground">{value}</Text>
      )}
      <Text className="font-body text-xs text-muted-foreground" numberOfLines={2}>
        {sub}
      </Text>
    </Card>
  );

  if (!onPress) return body;
  return (
    <Tappable className="flex-1" onPress={onPress} accessibilityLabel={label}>
      {body}
    </Tappable>
  );
}
