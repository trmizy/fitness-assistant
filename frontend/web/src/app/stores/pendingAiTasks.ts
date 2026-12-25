import { useEffect, useSyncExternalStore } from "react";
import { AI_QUOTA_EXCEEDED_MESSAGE } from "../utils/aiQuota";
import {
  planService,
  coachService,
  type CoachEvidenceItem,
  type CoachStreamDonePayload,
  type AiSessionMessage,
} from "../services/api";
import { describeChatRequest, findRetryable, newChatRequestFields, recoverInterrupted } from "./chat-request-identity";
import {
  applyFailure,
  applyFirstToken,
  applyStatus,
  startThinking,
  type CoachThinking,
} from "../components/lucian/coachThinkingLogic";

export type PendingAiTaskKind = "plan-generate" | "plan-adjust" | "chat-ask";
export type PendingAiTaskStatus =
  | "QUEUED"
  | "PROCESSING"
  | "COMPLETED"
  | "FAILED";

export interface PendingAiTask {
  id: string;
  userId: string;
  kind: PendingAiTaskKind;
  title: string;
  status: PendingAiTaskStatus;
  createdAt: string;
  updatedAt: string;
  link: string;
  jobId?: string | null;
  planId?: string | null;
  conversationId?: string | null;
  goal?: string;
  daysPerWeek?: number;
  durationWeeks?: number;
  error?: string | null;
  // Định danh bền của một lần gửi chat (xem chat-request-identity.ts): tạo một lần cho mỗi hành động có chủ ý, lưu TRƯỚC khi
  // gửi request, dùng lại ở mọi lần thử lại của hành động đó, gắn với userId.
  clientRequestId?: string | null;
  question?: string | null;
  sessionKey?: string | null;
  uncertain?: boolean;
}

export interface AiChatMessage {
  structuredBlocks?: import("../services/fitnessAgent").AgentChatBlock[];
  id: number | string;
  from: "user" | "ai";
  text: string;
  time: string;
  evidenceUsed?: CoachEvidenceItem[];
  // Các bước xử lý THẬT của lượt trả lời đang chờ (sự kiện status SSE từ ai-service) + mốc thời gian, để bong bóng hiện
  // "Đang suy nghĩ…" / "Đã suy nghĩ trong N giây". Chỉ có ở tin nhắn sinh trong phiên này (và cache cục bộ của đúng user);
  // thread nạp từ server không có trường này. Giữ nhỏ: tối đa 8 nhãn ngắn.
  thinking?: CoachThinking;
  // blob: URL cục bộ của ảnh người dùng đính kèm (tính năng chat ảnh). Chỉ tạm thời — như mọi blob: URL, nó
  // không sống qua reload, nên tin nhắn được lưu/nạp lại sẽ không hiện lại thumbnail. Không bao giờ là dữ liệu
  // ảnh thật (ảnh được gửi thẳng tới AI service, không lưu ở đây) — chỉ là tiện ích xem trước trong cùng tab.
  imagePreviewUrl?: string;
}

export interface AiCoachSessionState {
  messages: AiChatMessage[];
  status: "idle" | "processing" | "completed" | "failed";
  activeTaskId: string | null;
  lastError: string | null;
  updatedAt: string;
}

const TASK_STORAGE_PREFIX = "ai_pending_tasks_v1";
const COACH_STORAGE_PREFIX = "ai_coach_session_v1";
const LAST_ACTIVE_COACH_SESSION_PREFIX = "ai_coach_last_active_session_v1";
// Tiền tố sessionKey giữ chỗ cho thread chưa được server nhận (chưa có dòng ChatSession thật
// cho tới khi tin nhắn đầu tiên tới nơi).
const DRAFT_SESSION_PREFIX = "draft:";

const taskTimers = new Map<string, ReturnType<typeof setInterval>>();
// Khoá `${userId}:${sessionKey}` — mỗi thread chat đang mở một mục, không phải mỗi người dùng.
const coachRequests = new Map<string, { token: string; cancel: () => void }>();
const taskCache = new Map<string, PendingAiTask[]>();
const coachCache = new Map<string, AiCoachSessionState>();
const listeners = new Set<() => void>();

function nowIso(): string {
  return new Date().toISOString();
}

function safeUuid(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `task_${Date.now()}_${Math.random().toString(16).slice(2)}`;
}

function isBrowser(): boolean {
  return typeof window !== "undefined" && typeof localStorage !== "undefined";
}

function taskStorageKey(userId: string): string {
  return `${TASK_STORAGE_PREFIX}:${userId}`;
}

function coachKey(userId: string, sessionKey: string): string {
  return `${userId}:${sessionKey}`;
}

function coachStorageKey(userId: string, sessionKey: string): string {
  return `${COACH_STORAGE_PREFIX}:${userId}:${sessionKey}`;
}

function lastActiveCoachSessionKey(userId: string): string {
  return `${LAST_ACTIVE_COACH_SESSION_PREFIX}:${userId}`;
}

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function readJson<T>(key: string, fallback: T): T {
  if (!isBrowser()) return fallback;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown): void {
  if (!isBrowser()) return;
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Bỏ qua lỗi hết quota storage và lỗi serialize.
  }
}

function persistTasks(userId: string): void {
  writeJson(taskStorageKey(userId), taskCache.get(userId) ?? []);
}

function persistCoach(userId: string, sessionKey: string): void {
  writeJson(
    coachStorageKey(userId, sessionKey),
    coachCache.get(coachKey(userId, sessionKey)) ?? null,
  );
}

function normalizeTask(task: PendingAiTask): PendingAiTask {
  return {
    ...task,
    updatedAt: task.updatedAt || task.createdAt || nowIso(),
    createdAt: task.createdAt || nowIso(),
  };
}

function getUserTasks(userId?: string): PendingAiTask[] {
  if (!userId) return [];
  if (!taskCache.has(userId)) {
    const persisted = readJson<PendingAiTask[]>(taskStorageKey(userId), []);
    taskCache.set(
      userId,
      Array.isArray(persisted) ? persisted.map(normalizeTask) : [],
    );
  }
  return taskCache.get(userId) ?? [];
}

function setUserTasks(userId: string, tasks: PendingAiTask[]): void {
  taskCache.set(userId, tasks.map(normalizeTask));
  persistTasks(userId);
  emit();
}

function emptyCoachSession(): AiCoachSessionState {
  return {
    messages: [],
    status: "idle",
    activeTaskId: null,
    lastError: null,
    updatedAt: nowIso(),
  };
}

function getCoachSession(
  userId?: string,
  sessionKey?: string,
): AiCoachSessionState {
  if (!userId || !sessionKey) return emptyCoachSession();

  const key = coachKey(userId, sessionKey);
  if (!coachCache.has(key)) {
    const persisted = readJson<AiCoachSessionState | null>(
      coachStorageKey(userId, sessionKey),
      null,
    );
    coachCache.set(key, persisted ?? emptyCoachSession());
  }

  return coachCache.get(key) ?? emptyCoachSession();
}

function setCoachSession(
  userId: string,
  sessionKey: string,
  session: AiCoachSessionState,
): void {
  coachCache.set(coachKey(userId, sessionKey), session);
  persistCoach(userId, sessionKey);
  emit();
}

function deleteCoachSession(userId: string, sessionKey: string): void {
  coachCache.delete(coachKey(userId, sessionKey));
  if (isBrowser()) {
    localStorage.removeItem(coachStorageKey(userId, sessionKey));
  }
}

function isPendingStatus(status: PendingAiTaskStatus): boolean {
  return status === "QUEUED" || status === "PROCESSING";
}

function startPlanPolling(userId: string, taskId: string): void {
  const timerKey = `${userId}:${taskId}`;
  if (taskTimers.has(timerKey)) return;

  const poll = async () => {
    const tasks = getUserTasks(userId);
    const task = tasks.find((item) => item.id === taskId);
    if (!task || !task.jobId || !isPendingStatus(task.status)) {
      const timer = taskTimers.get(timerKey);
      if (timer) clearInterval(timer);
      taskTimers.delete(timerKey);
      return;
    }

    try {
      const status = await planService.getJobStatus(task.jobId);
      const nextStatus: PendingAiTaskStatus =
        status.status === "FAILED"
          ? "FAILED"
          : status.status === "COMPLETED"
            ? "COMPLETED"
            : "PROCESSING";

      const nextTask: PendingAiTask = {
        ...task,
        status: nextStatus,
        planId: status.planId ?? task.planId ?? null,
        error: status.failReason ?? null,
        updatedAt: nowIso(),
      };

      setUserTasks(
        userId,
        tasks.map((item) => (item.id === taskId ? nextTask : item)),
      );

      if (nextStatus === "COMPLETED" || nextStatus === "FAILED") {
        const timer = taskTimers.get(timerKey);
        if (timer) clearInterval(timer);
        taskTimers.delete(timerKey);
      }
    } catch (error: any) {
      if (error?.response?.status === 404) {
        // Không tìm thấy job nghĩa là nó đã mất khỏi backend (vd. DB bị reset hoặc tạo không thành công)
        updateTask(userId, taskId, {
          status: "FAILED",
          error: "Kế hoạch không tồn tại hoặc đã bị xóa.",
          updatedAt: nowIso(),
        });
        const timer = taskTimers.get(timerKey);
        if (timer) clearInterval(timer);
        taskTimers.delete(timerKey);
      }
      // Các lỗi mạng/API tạm thời khác thì cứ tiếp tục poll
    }
  };

  void poll();
  const timer = setInterval(() => {
    void poll();
  }, 2500);
  taskTimers.set(timerKey, timer);
}

function upsertTask(
  userId: string,
  task: Omit<PendingAiTask, "userId" | "createdAt" | "updatedAt"> &
    Partial<Pick<PendingAiTask, "createdAt" | "updatedAt">>,
): PendingAiTask {
  const current = getUserTasks(userId);
  const nextTask: PendingAiTask = normalizeTask({
    ...task,
    userId,
    createdAt: task.createdAt ?? nowIso(),
    updatedAt: task.updatedAt ?? nowIso(),
  });
  const next = current.some((item) => item.id === nextTask.id)
    ? current.map((item) => (item.id === nextTask.id ? nextTask : item))
    : [nextTask, ...current];
  setUserTasks(userId, next);
  if (isPendingStatus(nextTask.status) && nextTask.kind !== "chat-ask") {
    startPlanPolling(userId, nextTask.id);
  }
  return nextTask;
}

function updateTask(
  userId: string,
  taskId: string,
  patch: Partial<PendingAiTask>,
): void {
  const current = getUserTasks(userId);
  const next = current.map((item) =>
    item.id === taskId
      ? normalizeTask({ ...item, ...patch, updatedAt: nowIso() })
      : item,
  );
  setUserTasks(userId, next);
}

function removeTask(userId: string, taskId: string): void {
  const current = getUserTasks(userId);
  const next = current.filter((item) => item.id !== taskId);
  setUserTasks(userId, next);
  const timerKey = `${userId}:${taskId}`;
  const timer = taskTimers.get(timerKey);
  if (timer) clearInterval(timer);
  taskTimers.delete(timerKey);
}

/**
 * Xoá toàn bộ trạng thái AI đang chờ của MỘT người dùng: dừng timer poll, huỷ request chat đang bay,
 * xoá cache trong bộ nhớ và các key localStorage (`ai_pending_tasks_v1:<userId>`, `ai_coach_session_v1:<userId>:*`).
 * Được gọi khi đăng xuất (AppContext.logout). Mọi key đều gắn userId nên tài khoản khác không đọc nhầm dữ liệu này.
 */
export function clearPendingAiState(userId: string): void {
  const tasks = taskCache.get(userId) ?? [];
  for (const task of tasks) {
    const timerKey = `${userId}:${task.id}`;
    const timer = taskTimers.get(timerKey);
    if (timer) clearInterval(timer);
    taskTimers.delete(timerKey);
  }
  taskCache.delete(userId);

  // coachCache/coachRequests có khoá `${userId}:${sessionKey}` — mỗi thread chat đang mở một mục,
  // nên quét mọi mục thuộc người dùng này thay vì một khoá cố định.
  const prefix = `${userId}:`;
  for (const key of Array.from(coachCache.keys())) {
    if (key.startsWith(prefix)) coachCache.delete(key);
  }
  for (const key of Array.from(coachRequests.keys())) {
    if (key.startsWith(prefix)) {
      coachRequests.get(key)?.cancel?.();
      coachRequests.delete(key);
    }
  }

  if (isBrowser()) {
    localStorage.removeItem(taskStorageKey(userId));
    const coachPrefix = `${COACH_STORAGE_PREFIX}:${userId}:`;
    for (const storageKey of Object.keys(localStorage)) {
      if (storageKey.startsWith(coachPrefix)) {
        localStorage.removeItem(storageKey);
      }
    }
  }
  emit();
}

export function usePendingAiTasks(userId?: string) {
  const tasks = useSyncExternalStore(
    subscribe,
    () => getUserTasks(userId),
    () => [],
  );

  useEffect(() => {
    if (!userId) return;
    for (const task of tasks) {
      if (task.kind !== "chat-ask" && isPendingStatus(task.status)) {
        startPlanPolling(userId, task.id);
      }
    }
  }, [tasks, userId]);

  return {
    tasks,
    pendingCount: tasks.filter((task) => isPendingStatus(task.status)).length,
    hasPending: tasks.some((task) => isPendingStatus(task.status)),
    upsertTask: (
      task: Omit<PendingAiTask, "userId" | "createdAt" | "updatedAt">,
    ) => (userId ? upsertTask(userId, task) : null),
    updateTask: (taskId: string, patch: Partial<PendingAiTask>) =>
      userId ? updateTask(userId, taskId, patch) : undefined,
    removeTask: (taskId: string) =>
      userId ? removeTask(userId, taskId) : undefined,
  };
}

/** Sinh key giữ chỗ cục bộ mới cho thread "New Chat" chưa được server nhận. */
export function newDraftSessionKey(): string {
  return `${DRAFT_SESSION_PREFIX}${safeUuid()}`;
}

export function getLastActiveCoachSessionId(userId?: string): string | null {
  if (!userId || !isBrowser()) return null;
  try {
    return localStorage.getItem(lastActiveCoachSessionKey(userId));
  } catch {
    return null;
  }
}

export function setLastActiveCoachSessionId(userId: string | undefined, sessionId: string | null): void {
  if (!userId || !isBrowser()) return;
  try {
    if (sessionId) localStorage.setItem(lastActiveCoachSessionKey(userId), sessionId);
    else localStorage.removeItem(lastActiveCoachSessionKey(userId));
  } catch {
    // Bỏ qua lỗi hết quota storage.
  }
}

function isDraftSessionKey(sessionKey: string): boolean {
  return sessionKey.startsWith(DRAFT_SESSION_PREFIX);
}

/** Đổi các lượt hội thoại đã lưu ở server (GET /ai/sessions/:id/messages) sang dạng tin nhắn của store.
 * Chỉ nạp khi bucket đích đang rỗng, để refetch nền không bao giờ ghi đè thread mà người dùng đang gõ dở. */
export function hydrateSessionMessages(
  userId: string,
  sessionId: string,
  conversations: AiSessionMessage[],
): void {
  const current = getCoachSession(userId, sessionId);
  if (current.messages.length > 0) return;

  const messages: AiChatMessage[] = conversations.flatMap((c) => [
    { id: `${c.id}-q`, from: "user" as const, text: c.question, time: c.createdAt },
    {
      id: `${c.id}-a`,
      from: "ai" as const,
      text: c.answer,
      time: c.createdAt,
      evidenceUsed: c.evidenceUsed,
      structuredBlocks: c.structuredBlocks,
    },
  ]);

  setCoachSession(userId, sessionId, {
    messages,
    status: "idle",
    activeTaskId: null,
    lastError: null,
    updatedAt: nowIso(),
  });
}

export function appendAgentReply(userId: string, reply: import("../services/fitnessAgent").AgentReply) {
  const current = getCoachSession(userId, reply.sessionId);
  const id = `${reply.conversationId}-a`;
  if (current.messages.some(m => m.id === id)) return;
  setCoachSession(userId, reply.sessionId, { ...current, messages: [...current.messages, {
    id, from: "ai", text: reply.block.type === "ACTION_RESULT" ? "Thao tác đã hoàn tất." : "Kiểm tra thông tin bên dưới.",
    time: nowIso(), structuredBlocks: [reply.block],
  }], updatedAt: nowIso() });
}

/** Gửi chat kèm ảnh (luồng đính kèm "+" của AICoachPage) — khác appendAgentReply (dùng cho nút goal-image
 * một lần, không có câu hỏi gõ nên không hiện bong bóng người dùng), tính năng này ghép ảnh với một câu hỏi
 * thật, nên thiếu tin nhắn của chính người dùng sẽ trông như chat bị hỏng ("câu hỏi của mình có gửi không?").
 * Đẩy cả bong bóng người dùng (câu hỏi + ảnh xem trước cùng tab) và câu trả lời của AI trong MỘT lần cập nhật
 * state, để không tab/listener nào thấy chỉ một trong hai. */
export function appendImageChatExchange(
  userId: string,
  reply: import("../services/fitnessAgent").AgentReply,
  userText: string,
  imagePreviewUrl: string,
) {
  const current = getCoachSession(userId, reply.sessionId);
  const aiId = `${reply.conversationId}-a`;
  if (current.messages.some(m => m.id === aiId)) return;
  const userMessage: AiChatMessage = {
    id: `${reply.conversationId}-u`, from: "user", text: userText || "Phân tích ảnh này", time: nowIso(), imagePreviewUrl,
  };
  const aiMessage: AiChatMessage = {
    id: aiId, from: "ai", text: "Kiểm tra thông tin bên dưới.", time: nowIso(), structuredBlocks: [reply.block],
  };
  setCoachSession(userId, reply.sessionId, { ...current, messages: [...current.messages, userMessage, aiMessage], updatedAt: nowIso() });
}

/** Id task của các request chat hiện còn đối tượng request sống trong vòng đời trang NÀY. */
const liveChatTasks = new Set<string>();

/**
 * Sau reload, lần gửi bị gián đoạn không còn request sống: đánh dấu FAILED + uncertain (vẫn giữ id) để người dùng có thể
 * thử lại đúng nghĩa, và phản ánh điều đó trong thread. Không bao giờ tự phát lại.
 */
function recoverInterruptedChats(userId: string, sessionKey: string): void {
  const tasks = getUserTasks(userId);
  const recovered = recoverInterrupted(tasks, userId, liveChatTasks);
  if (recovered.some((t, i) => t !== tasks[i])) setUserTasks(userId, recovered);
  const session = getCoachSession(userId, sessionKey);
  if (session.status === "processing" && !coachRequests.has(coachKey(userId, sessionKey))) {
    const view = describeChatRequest({ id: "", userId, kind: "chat-ask", status: "FAILED", uncertain: true, clientRequestId: "x", question: "x" });
    const lastAi = [...session.messages].reverse().find((m) => m.from === "ai");
    setCoachSession(userId, sessionKey, {
      ...session,
      messages: session.messages.map((m) =>
        lastAi && m.id === lastAi.id
          ? { ...m, text: `⚠️ ${view.label}`, ...(m.thinking ? { thinking: applyFailure(m.thinking) } : {}) }
          : m,
      ),
      status: "failed",
      activeTaskId: null,
      lastError: view.label,
      updatedAt: nowIso(),
    });
  }
}

export function useAiCoachSession(userId?: string, sessionKey?: string) {
  const key = sessionKey ?? "";
  const session = useSyncExternalStore(
    subscribe,
    () => getCoachSession(userId, key),
    () => emptyCoachSession(),
  );

  const setInitialMessage = (message: AiChatMessage): void => {
    if (!userId || !key) return;
    const current = getCoachSession(userId, key);
    if (current.messages.length > 0) return;
    setCoachSession(userId, key, {
      ...current,
      messages: [message],
      status: "idle",
      activeTaskId: null,
      lastError: null,
      updatedAt: nowIso(),
    });
  };

  const sendQuestion = (
    question: string,
    onSessionAdopted?: (sessionId: string) => void,
    opts?: { retryOfTaskId?: string },
  ): string | null => {
    // Thử lại tường minh sẽ gửi lại câu hỏi đã lưu của request lỗi CỦA NGƯỜI DÙNG NÀY với clientRequestId GỐC của nó.
    const retry = opts?.retryOfTaskId ? findRetryable(getUserTasks(userId), userId, key) : null;
    if (opts?.retryOfTaskId && (!retry || retry.id !== opts.retryOfTaskId)) return null;
    if (!userId || !key || (!retry && !question.trim())) return null;
    if (retry) question = retry.question as string;

    const current = getCoachSession(userId, key);
    if (current.status === "processing") return null;

    // Thread nháp chưa có dòng ChatSession thật — đừng gửi nó cho backend làm sessionId, để server tự tạo.
    const outgoingSessionId = isDraftSessionKey(key) ? undefined : key;

    // Một định danh cho mỗi hành động có chủ ý, sinh một lần và lưu (cùng câu hỏi) trước khi gửi bất cứ gì.
    const fresh = retry ? null : newChatRequestFields(userId, key, question, safeUuid);
    const taskId = retry ? retry.id : (fresh as { id: string }).id;
    const clientRequestId = retry ? (retry.clientRequestId as string) : (fresh as { clientRequestId: string }).clientRequestId;
    const userMessage: AiChatMessage = {
      id: Date.now(),
      from: "user",
      text: question.trim(),
      time: "Bây giờ",
    };
    const failedPlaceholder = retry ? [...current.messages].reverse().find((m) => m.from === "ai") : undefined;
    const placeholderMessage: AiChatMessage = failedPlaceholder
      ? { ...failedPlaceholder, text: "AI đang trả lời...", thinking: startThinking(Date.now()) }
      : {
          id: `ai-${taskId}`,
          from: "ai",
          text: "AI đang trả lời...",
          time: "Bây giờ",
          thinking: startThinking(Date.now()),
        };
    const nextTask: PendingAiTask = upsertTask(userId, {
      id: taskId,
      kind: "chat-ask",
      title: "AI đang trả lời câu hỏi",
      status: "PROCESSING",
      link: "/client/ai-coach",
      conversationId: null,
      error: null,
      clientRequestId,
      question: question.trim(),
      sessionKey: key,
      uncertain: false,
      ...(retry ? { createdAt: retry.createdAt } : {}),
    });
    liveChatTasks.add(taskId);

    setCoachSession(userId, key, {
      messages: retry
        ? current.messages.map((m) => (failedPlaceholder && m.id === failedPlaceholder.id ? placeholderMessage : m))
        : [...current.messages, userMessage, placeholderMessage],
      status: "processing",
      activeTaskId: taskId,
      lastError: null,
      updatedAt: nowIso(),
    });

    const bucketKey = coachKey(userId, key);
    const requestToken = safeUuid();
    coachRequests.set(bucketKey, {
      token: requestToken,
      cancel: () => {
        const active = coachRequests.get(bucketKey);
        if (active?.token === requestToken) {
          coachRequests.delete(bucketKey);
        }
      },
    });

    const applyIfCurrent = (
      updater: (session: AiCoachSessionState) => AiCoachSessionState,
    ) => {
      const active = coachRequests.get(bucketKey);
      if (!active || active.token !== requestToken) return;
      const latest = getCoachSession(userId, key);
      setCoachSession(userId, key, updater(latest));
    };

    const updateTaskState = (
      status: PendingAiTaskStatus,
      error?: string | null,
      patch: Partial<PendingAiTask> = {},
    ) => {
      if (status !== "PROCESSING") liveChatTasks.delete(taskId);
      updateTask(userId, taskId, {
        ...patch,
        status,
        error: error ?? null,
      });
    };

    // Nếu thread này vừa nhận sessionId đầu tiên do server cấp, chuyển state của bucket nháp sang bucket thật
    // và báo cho trang để cập nhật URL/state phiên đang hoạt động trong cùng một nhịp.
    const adoptSessionIfNeeded = (newSessionId: string | undefined) => {
      if (!newSessionId || !isDraftSessionKey(key) || newSessionId === key) {
        return;
      }
      const finalState = getCoachSession(userId, key);
      setCoachSession(userId, newSessionId, finalState);
      deleteCoachSession(userId, key);
      onSessionAdopted?.(newSessionId);
    };

    let isFirstToken = true;

    const streamAvailable =
      typeof window !== "undefined" && "ReadableStream" in window;
    if (!streamAvailable) {
      void coachService
        .chat(question.trim(), outgoingSessionId, clientRequestId)
        .then((result) => {
          const replyText =
            result?.answer ||
            "Sorry, I could not get a response. Please try again.";
          const evidenceUsed = Array.isArray(result?.evidenceUsed)
            ? (result.evidenceUsed as CoachEvidenceItem[])
            : [];
          applyIfCurrent((sessionState) => {
            const nextMessages = sessionState.messages.map((message) =>
              message.id === placeholderMessage.id
                ? {
                    ...message,
                    text: replyText,
                    evidenceUsed,
                    structuredBlocks: result?.structuredBlocks ?? [],
                    ...(message.thinking ? { thinking: applyFirstToken(message.thinking, Date.now()) } : {}),
                  }
                : message,
            );
            return {
              ...sessionState,
              messages: nextMessages,
              status: "completed",
              activeTaskId: null,
              lastError: null,
              updatedAt: nowIso(),
            };
          });
          updateTaskState("COMPLETED", null, {
            conversationId:
              typeof result?.conversationId === "string"
                ? result.conversationId
                : null,
          });
          adoptSessionIfNeeded(
            typeof result?.sessionId === "string"
              ? result.sessionId
              : undefined,
          );
        })
        .catch((err: unknown) => {
          // A used-up AI allowance is a definite "no", not an uncertain outcome: say so instead of suggesting a retry.
          const quotaExceeded = (err as Error)?.message === AI_QUOTA_EXCEEDED_MESSAGE;
          const errorText = quotaExceeded
            ? AI_QUOTA_EXCEEDED_MESSAGE
            : describeChatRequest({ id: taskId, userId, kind: "chat-ask", status: "FAILED", uncertain: true, clientRequestId, question }).label;
          applyIfCurrent((sessionState) => ({
            ...sessionState,
            messages: sessionState.messages.map((message) =>
              message.id === placeholderMessage.id
                ? { ...message, text: `⚠️ ${errorText}`, ...(message.thinking ? { thinking: applyFailure(message.thinking) } : {}) }
                : message,
            ),
            status: "failed",
            activeTaskId: null,
            lastError: errorText,
            updatedAt: nowIso(),
          }));
          updateTaskState("FAILED", errorText, { uncertain: !quotaExceeded });
        })
        .finally(() => {
          coachRequests.delete(bucketKey);
        });

      return taskId;
    }

    const cancelStream = coachService.chatStream(
      question.trim(),
      {
        onStatus: (status) => {
          // Token thật đã bắt đầu stream về — một sự kiện status tới muộn (vd. thông báo "model chậm" 10s
          // phía client) không được thay đổi phần câu trả lời đang hiển thị.
          if (!isFirstToken) return;
          // Status KHÔNG còn ghi đè text của placeholder: nó được ghi thành một bước thật trong `thinking`
          // (thông báo "chậm" 10s chỉ bật cờ slowNotice, không phải bước).
          applyIfCurrent((sessionState) => ({
            ...sessionState,
            messages: sessionState.messages.map((message) =>
              message.id === placeholderMessage.id && message.thinking
                ? { ...message, thinking: applyStatus(message.thinking, status) }
                : message,
            ),
            updatedAt: nowIso(),
          }));
        },
        onToken: (token) => {
          applyIfCurrent((sessionState) => {
            return {
              ...sessionState,
              messages: sessionState.messages.map((message) => {
                if (message.id !== placeholderMessage.id) return message;
                if (isFirstToken) {
                  isFirstToken = false;
                  return {
                    ...message,
                    text: token,
                    ...(message.thinking ? { thinking: applyFirstToken(message.thinking, Date.now()) } : {}),
                  };
                }
                return { ...message, text: `${message.text}${token}` };
              }),
              updatedAt: nowIso(),
            };
          });
        },
        onDone: (payload: CoachStreamDonePayload) => {
          const evidenceUsed = Array.isArray(payload.evidenceUsed)
            ? payload.evidenceUsed
            : [];
          applyIfCurrent((sessionState) => ({
            ...sessionState,
            messages: sessionState.messages.map((message) =>
              message.id === placeholderMessage.id
                ? {
                    ...message,
                    evidenceUsed,
                    structuredBlocks: payload.structuredBlocks ?? [],
                    // `done` mà chưa có token nào: coi như câu trả lời đã tới (idempotent nếu token đã tới trước).
                    ...(message.thinking ? { thinking: applyFirstToken(message.thinking, Date.now()) } : {}),
                  }
                : message,
            ),
            status: "completed",
            activeTaskId: null,
            lastError: null,
            updatedAt: nowIso(),
          }));
          updateTaskState("COMPLETED", null, {
            conversationId:
              typeof payload.conversationId === "string"
                ? payload.conversationId
                : null,
          });
          coachRequests.delete(bucketKey);
          adoptSessionIfNeeded(payload.sessionId);
        },
        onError: (message) => {
          const quotaExceeded = message === AI_QUOTA_EXCEEDED_MESSAGE;
          const errorText = quotaExceeded
            ? AI_QUOTA_EXCEEDED_MESSAGE
            : describeChatRequest({ id: taskId, userId, kind: "chat-ask", status: "FAILED", uncertain: true, clientRequestId, question }).label;
          applyIfCurrent((sessionState) => ({
            ...sessionState,
            messages: sessionState.messages.map((item) =>
              item.id === placeholderMessage.id
                ? { ...item, text: `⚠️ ${errorText}`, ...(item.thinking ? { thinking: applyFailure(item.thinking) } : {}) }
                : item,
            ),
            status: "failed",
            activeTaskId: null,
            lastError: errorText,
            updatedAt: nowIso(),
          }));
          updateTaskState("FAILED", errorText, { uncertain: !quotaExceeded });
          coachRequests.delete(bucketKey);
        },
      },
      outgoingSessionId,
      clientRequestId,
    );

    coachRequests.set(bucketKey, {
      token: requestToken,
      cancel: cancelStream,
    });

    return nextTask.id;
  };

  /** Gửi lại câu hỏi lỗi/không chắc mới nhất của thread này với id request GỐC (server không bao giờ tạo lượt sinh thứ hai cho nó). */
  const retryQuestion = (onSessionAdopted?: (sessionId: string) => void): string | null => {
    if (!userId || !key) return null;
    const r = findRetryable(getUserTasks(userId), userId, key);
    return r ? sendQuestion("", onSessionAdopted, { retryOfTaskId: r.id }) : null;
  };
  const retryable = !!userId && !!key && !!findRetryable(getUserTasks(userId), userId, key);

  useEffect(() => {
    if (userId && key) recoverInterruptedChats(userId, key);
  }, [userId, key]);

  /** Huỷ request đang bay và bỏ cache cục bộ của thread này (bộ nhớ + localStorage) — vd. sau khi thread được lưu trữ. */
  const resetSession = (): void => {
    if (!userId || !key) return;
    const bucketKey = coachKey(userId, key);
    coachRequests.get(bucketKey)?.cancel?.();
    coachRequests.delete(bucketKey);
    deleteCoachSession(userId, key);
    emit();
  };

  return {
    session,
    setInitialMessage,
    sendQuestion,
    retryQuestion,
    retryable,
    resetSession,
  };
}

export function enqueuePlanTask(
  userId: string,
  input: {
    jobId: string;
    planId: string;
    type: "generate" | "adjust";
    status: PendingAiTaskStatus;
    goal: string;
    daysPerWeek: number;
    durationWeeks: number;
  },
): PendingAiTask {
  return upsertTask(userId, {
    id: input.jobId,
    kind: input.type === "generate" ? "plan-generate" : "plan-adjust",
    title: input.type === "generate" ? "Tạo AI Plan" : "Điều chỉnh AI Plan",
    status: input.status,
    link: "/client/plans",
    jobId: input.jobId,
    planId: input.planId,
    goal: input.goal,
    daysPerWeek: input.daysPerWeek,
    durationWeeks: input.durationWeeks,
    error: null,
  });
}

export function acknowledgeTask(userId: string, taskId: string): void {
  removeTask(userId, taskId);
}
