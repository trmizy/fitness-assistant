import { useState, useEffect, useCallback, useRef, type CSSProperties } from "react";
import { buildInitialCoachText } from "../../utils/aiCoachGreeting";
import { Link, useSearchParams } from "react-router";
import { AI_PLAN_PATH, AI_QUOTA_EXCEEDED_MESSAGE } from "../../utils/aiQuota";
import { RobotIcon as Bot, WarningCircleIcon as AlertCircle, UserIcon as User, CircleNotchIcon as Loader2, BookOpenIcon as BookOpen, ArrowSquareOutIcon as ExternalLink, PlusIcon as Plus, ChatTextIcon as MessageSquare, PencilSimpleIcon as Pencil, TrashIcon as Trash2, CheckIcon as Check, XIcon as X, CaretLeftIcon as ChevronLeft, ImageIcon as ImagePlus, CrownSimpleIcon as Crown } from "@phosphor-icons/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { isSafeHttpUrl } from "../../utils/safeUrl";
import { inbodyService, coachService, type AiChatSessionSummary } from "../../services/api";
import { useApp } from "../../context/AppContext";
import { FitnessAgentBlock } from "../../components/agent/FitnessAgentBlocks";
import { fitnessAgentService, type AgentReply } from "../../services/fitnessAgent";
import { appendAgentReply, appendImageChatExchange } from "../../stores/pendingAiTasks";
import {
  getLastActiveCoachSessionId,
  useAiCoachSession,
  newDraftSessionKey,
  hydrateSessionMessages,
  setLastActiveCoachSessionId,
} from "../../stores/pendingAiTasks";
import { AutoText } from "../../components/i18n/AutoText";
import { useAutoTranslate } from "../../hooks/useAutoTranslate";
import { AiPromptBox452 } from "../../components/lucian/AiPromptBox452";
import { JumpToLatest450 } from "../../components/lucian/JumpToLatest450";
import { CoachThinking453 } from "../../components/lucian/CoachThinking453";
import { thinkingPhase } from "../../components/lucian/coachThinkingLogic";
import { ScrollFadeRail048 } from "../../components/lucian/ScrollFadeRail048";
import { CoachSessionsEmpty440, rowStagger } from "../../components/lucian/CoachSessionsEmpty440";
import { useScrollOverlay } from "../../hooks/useScrollOverlay";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../../components/ui/alert-dialog";

type ChatMessage = {
  id: number | string;
  from: "user" | "ai";
  text: string;
  time: string;
  evidenceUsed?: Array<{
    title: string;
    source_url: string;
    category: string;
    source_type: string;
    summary: string;
  }>;
};

const BASE_SUGGESTIONS = [
  "Lập lịch tập cho tôi",
  "Tôi nên ăn gì?",
  "Tạo lịch tập 3 ngày/tuần",
  "Tôi muốn giảm mỡ nhưng giữ cơ",
  "Tôi muốn tăng cơ",
] as const;

/** Index of a block in the panel's open animation (.lx-stg, see CoachFabMorph450.css); a no-op on the full page. */
const stg = (i: number) => ({ "--i": i }) as CSSProperties;

const initialMessage = (latest: any, prev: any) => ({
  id: 1,
  from: "ai" as const,
  text: buildInitialCoachText(latest, prev),
  time: "Bây giờ",
});

function relativeTime(iso: string): string {
  const diffMs = Date.now() - new Date(iso).getTime();
  const minutes = Math.floor(diffMs / 60000);
  if (minutes < 1) return "Vừa xong";
  if (minutes < 60) return `${minutes} phút trước`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} giờ trước`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} ngày trước`;
  return new Date(iso).toLocaleDateString("vi-VN");
}

/**
 * Ids of messages appended live (a send adds the question + the answer placeholder), so only they get the
 * entrance animation. A thread being loaded/hydrated (empty -> many) or switched never animates.
 */
function useFreshMessageIds(threadKey: string, ids: Array<number | string>): Set<number | string> {
  const ref = useRef<{ key: string; known: Set<number | string>; fresh: Set<number | string> } | null>(null);
  if (!ref.current || ref.current.key !== threadKey) {
    ref.current = { key: threadKey, known: new Set(ids), fresh: new Set() };
    return ref.current.fresh;
  }
  const state = ref.current;
  const added = ids.filter((id) => !state.known.has(id));
  if (added.length > 0) {
    const hadMessages = state.known.size > 0;
    added.forEach((id) => state.known.add(id));
    if (hadMessages && added.length <= 3) added.forEach((id) => state.fresh.add(id));
  }
  return state.fresh;
}

export function AICoachPage({ onClose, compact }: { onClose?: () => void; compact?: boolean }) {
  const { user } = useApp();
  const userScopeId = user?.id ?? "guest";
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const urlSessionId = searchParams.get("sessionId");
  const rememberedSessionId = getLastActiveCoachSessionId(userScopeId);
  const activeSessionId = urlSessionId ?? rememberedSessionId;
  const [draftKey, setDraftKey] = useState(() => newDraftSessionKey());
  const [mobileView, setMobileView] = useState<"list" | "chat">(
    activeSessionId ? "chat" : "list",
  );
  // `lg:` is a VIEWPORT-width breakpoint, not a container query — inside
  // AICoachFloatingPanel's ~400px card, the real viewport is still desktop
  // width, so `lg:flex`/`lg:w-72` fired anyway and squeezed a 288px session
  // list + chat pane into ~400px total (confirmed live: chat text wrapped
  // one word per line). `compact` drops every `lg:` override below so the
  // component always uses its single-pane mobileView toggle instead,
  // regardless of the real viewport — the correct behavior for a narrow
  // floating panel. The full-page route (no `compact` prop) is unaffected.
  const wideLayoutClass = compact ? "" : "lg:flex";
  const wideSidebarWidthClass = compact ? "" : "lg:w-72";
  const wideBackButtonHiddenClass = compact ? "" : "lg:hidden";
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [imageBusy, setImageBusy] = useState(false);
  const [imageError, setImageError] = useState("");
  const [showAttachMenu, setShowAttachMenu] = useState(false);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  // Staged attachment for the "Gửi ảnh & hỏi AI" flow — picking a file only
  // stages it (thumbnail + editable question) and does NOT call the API;
  // the API call fires on Send, together with whatever the user typed.
  // Real bug found during manual testing: the goal-image button fires
  // immediately on file pick, which is correct there (no accompanying
  // question), but was wrong for THIS feature (a real typed question the
  // user hasn't written yet would be skipped).
  const [stagedImageFile, setStagedImageFile] = useState<File | null>(null);
  const [stagedImagePreviewUrl, setStagedImagePreviewUrl] = useState<string | null>(null);
  const stagedImageInputRef = useRef<HTMLInputElement | null>(null);
  const [imageChatBusy, setImageChatBusy] = useState(false);
  function stageImage(file: File) {
    setStagedImagePreviewUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return URL.createObjectURL(file);
    });
    setStagedImageFile(file);
  }
  function clearStagedImage() {
    setStagedImagePreviewUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
    setStagedImageFile(null);
  }
  const receiveAgentReply = (reply: AgentReply) => {
    appendAgentReply(userScopeId, reply);
    setLastActiveCoachSessionId(userScopeId, reply.sessionId);
    if (reply.sessionId !== activeSessionId) setSearchParams({ sessionId: reply.sessionId });
    setMobileView("chat");
    void queryClient.invalidateQueries({ queryKey: ["ai-sessions", userScopeId] });
  };
  const [renameValue, setRenameValue] = useState("");
  const [archiveTarget, setArchiveTarget] =
    useState<AiChatSessionSummary | null>(null);

  const sessionKey = activeSessionId ?? draftKey;

  const { session, setInitialMessage, sendQuestion, retryQuestion, retryable } = useAiCoachSession(
    userScopeId,
    sessionKey,
  );

  const { data: sessions = [] } = useQuery({
    queryKey: ["ai-sessions", userScopeId],
    queryFn: coachService.listSessions,
    refetchInterval: 10000,
  });

  const { data: sessionMessages } = useQuery({
    queryKey: ["ai-session-messages", userScopeId, activeSessionId],
    queryFn: () =>
      activeSessionId
        ? coachService.getSessionMessages(activeSessionId)
        : Promise.resolve([]),
    enabled: !!activeSessionId,
  });

  useEffect(() => {
    if (activeSessionId && sessionMessages) {
      hydrateSessionMessages(userScopeId, activeSessionId, sessionMessages);
    }
  }, [userScopeId, activeSessionId, sessionMessages]);

  const { data: history = [], isLoading } = useQuery({
    queryKey: ["inbody-history", userScopeId],
    queryFn: inbodyService.getHistory,
  });

  const latest = history[0];
  const prev = history[1];

  const inBodySuggestion = latest
    ? "Phân tích InBody mới nhất của tôi"
    : "Phân tích InBody của tôi";
  const suggestions = [inBodySuggestion, ...BASE_SUGGESTIONS];

  const [input, setInput] = useState("");
  const { text: inputPlaceholder } = useAutoTranslate(
    "Hỏi huấn luyện viên AI bất cứ điều gì...",
    "vi",
  );
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  // The scrolling message list, for the "Xuống tin nhắn mới nhất" button (state, so the button re-binds when the list mounts).
  const [messagesEl, setMessagesEl] = useState<HTMLDivElement | null>(null);
  const sessionsScrollProps = useScrollOverlay();
  const messagesScrollProps = useScrollOverlay();
  const messages = session.messages;
  const aiLoading = session.status === "processing";
  const isStreaming = aiLoading;
  const latestMessage = messages[messages.length - 1];
  const freshMessageIds = useFreshMessageIds(sessionKey, messages.map((m) => m.id));

  const scrollToLatestMessage = useCallback(
    (behavior: ScrollBehavior = "smooth") => {
      messagesEndRef.current?.scrollIntoView({ behavior, block: "end" });
    },
    [],
  );

  // Only seed the InBody-stats greeting for a brand-new (draft) thread — a
  // real loaded thread's messages come from hydrateSessionMessages instead.
  useEffect(() => {
    if (!activeSessionId && !isLoading && messages.length === 0) {
      setInitialMessage(initialMessage(latest, prev));
    }
  }, [
    activeSessionId,
    isLoading,
    latest,
    prev,
    messages.length,
    setInitialMessage,
  ]);

  useEffect(() => {
    scrollToLatestMessage(messages.length <= 1 ? "auto" : "smooth");
  }, [
    latestMessage?.id,
    latestMessage?.text,
    messages.length,
    aiLoading,
    scrollToLatestMessage,
  ]);

  const handleSessionAdopted = useCallback(
    (newSessionId: string) => {
      setLastActiveCoachSessionId(userScopeId, newSessionId);
      setSearchParams({ sessionId: newSessionId }, { replace: true });
      void queryClient.invalidateQueries({
        queryKey: ["ai-sessions", userScopeId],
      });
    },
    [setSearchParams, queryClient, userScopeId],
  );

  //Client give question to AI Coach
  const send = useCallback(
    (text: string) => {
      if (!text.trim() || aiLoading) return;
      setInput("");
      sendQuestion(text.trim(), handleSessionAdopted);
      window.requestAnimationFrame(() => scrollToLatestMessage("smooth"));
    },
    [aiLoading, scrollToLatestMessage, sendQuestion, handleSessionAdopted],
  );

  // Separate from send() — an image-chat exchange doesn't go through the
  // RAG-based /ai/ask pipeline sendQuestion() uses, it's the standalone
  // /ai/agent/image-chat endpoint (see fitnessAgent.ts's imageChat). Fires
  // on Send, not on file pick — the staged thumbnail above the input is
  // what lets the user type their question first.
  const sendImageChat = useCallback(async () => {
    if (!stagedImageFile || imageChatBusy || aiLoading) return;
    const file = stagedImageFile;
    const previewUrl = stagedImagePreviewUrl ?? "";
    const question = input.trim();
    setInput("");
    clearStagedImage();
    setImageChatBusy(true);
    setImageError("");
    try {
      const reply = await fitnessAgentService.imageChat(file, question, activeSessionId ?? undefined);
      appendImageChatExchange(userScopeId, reply, question, previewUrl);
      setLastActiveCoachSessionId(userScopeId, reply.sessionId);
      if (reply.sessionId !== activeSessionId) setSearchParams({ sessionId: reply.sessionId });
      setMobileView("chat");
      void queryClient.invalidateQueries({ queryKey: ["ai-sessions", userScopeId] });
      window.requestAnimationFrame(() => scrollToLatestMessage("smooth"));
    } catch (error: any) {
      setImageError(error?.response?.data?.error?.message ?? error?.message ?? "Không thể phân tích ảnh. Vui lòng thử lại.");
    } finally {
      setImageChatBusy(false);
    }
  }, [stagedImageFile, stagedImagePreviewUrl, imageChatBusy, aiLoading, input, activeSessionId, userScopeId, queryClient, scrollToLatestMessage, setSearchParams]);

  const startNewChat = useCallback(() => {
    setDraftKey(newDraftSessionKey());
    setLastActiveCoachSessionId(userScopeId, null);
    setSearchParams({}, { replace: true });
    setMobileView("chat");
  }, [setSearchParams, userScopeId]);

  // A starter question picked from the empty conversation list: open a fresh chat, then send it through the normal send path
  // once that chat exists (its draft key / greeting are set on the next renders).
  const [pendingAsk, setPendingAsk] = useState<string | null>(null);
  const askFromList = useCallback(
    (text: string) => {
      setPendingAsk(text);
      startNewChat();
    },
    [startNewChat],
  );
  useEffect(() => {
    if (pendingAsk === null || mobileView !== "chat" || activeSessionId || isLoading || messages.length < 1 || aiLoading) return;
    const text = pendingAsk;
    setPendingAsk(null);
    send(text);
  }, [pendingAsk, mobileView, activeSessionId, isLoading, messages.length, aiLoading, send]);

  const selectSession = useCallback(
    (id: string) => {
      setLastActiveCoachSessionId(userScopeId, id);
      setSearchParams({ sessionId: id });
      setMobileView("chat");
    },
    [setSearchParams, userScopeId],
  );

  const renameMutation = useCallback(
    async (id: string, title: string) => {
      const trimmed = title.trim();
      if (!trimmed) {
        setRenamingId(null);
        return;
      }
      try {
        await coachService.renameSession(id, trimmed);
      } finally {
        setRenamingId(null);
        void queryClient.invalidateQueries({
          queryKey: ["ai-sessions", userScopeId],
        });
      }
    },
    [queryClient, userScopeId],
  );

  const confirmArchive = useCallback(async () => {
    if (!archiveTarget) return;
    const wasActive = archiveTarget.id === activeSessionId;
    await coachService.archiveSession(archiveTarget.id);
    setArchiveTarget(null);
    void queryClient.invalidateQueries({
      queryKey: ["ai-sessions", userScopeId],
    });
    if (wasActive) {
      setDraftKey(newDraftSessionKey());
      setLastActiveCoachSessionId(userScopeId, null);
      setSearchParams({}, { replace: true });
    }
  }, [archiveTarget, activeSessionId, queryClient, userScopeId, setSearchParams]);

  // Floating panel only (compact + onClose): a close control must be reachable in EVERY view, not just the chat header.
  const panelCloseButton = (
    <button
      type="button"
      onClick={onClose}
      aria-label="Đóng AI Coach"
      data-testid="ai-coach-close"
      className="inline-flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-lg text-zinc-500 transition-colors hover:text-zinc-200"
    >
      <X className="w-4 h-4" aria-hidden="true" />
    </button>
  );

  if (isLoading) {
    return (
      <div className="relative flex-1 flex items-center justify-center bg-zinc-950">
        {compact && onClose && <div className="absolute right-3 top-3">{panelCloseButton}</div>}
        <Loader2 className="w-8 h-8 text-green-500 animate-spin" />
      </div>
    );
  }

  const renderInline = (text: string, key: number) => {
    const parts = text.split(/(\*\*[^*]+\*\*)/g);
    return (
      <span key={key}>
        {parts.map((part, j) =>
          part.startsWith("**") && part.endsWith("**") ? (
            <strong key={j} className="font-semibold text-zinc-100">
              {part.slice(2, -2)}
            </strong>
          ) : (
            <span key={j}>{part}</span>
          ),
        )}
      </span>
    );
  };

  const renderTable = (
    lines: string[],
    startIdx: number,
  ): { el: React.ReactNode; consumed: number } => {
    const tableLines = [];
    let i = startIdx;
    while (i < lines.length && lines[i].trim().startsWith("|")) {
      tableLines.push(lines[i]);
      i++;
    }
    if (tableLines.length < 2) return { el: null, consumed: 0 };

    const isHeaderSep = (l: string) => {
      const cells = l
        .trim()
        .replace(/^\||\|$/g, "")
        .split("|")
        .map((c) => c.trim());
      return cells.length > 0 && cells.every((c) => /^[\-:]*$/.test(c));
    };
    const parseRow = (l: string) =>
      l
        .trim()
        .replace(/^\||\|$/g, "")
        .split("|")
        .map((c) => c.trim());

    const headers = parseRow(tableLines[0]);
    const dataRows = tableLines
      .filter((l, idx) => idx > 0 && !isHeaderSep(l))
      .map(parseRow);

    return {
      consumed: tableLines.length,
      el: (
        <div
          key={startIdx}
          className="overflow-x-auto my-2 rounded-lg border border-zinc-700/60"
        >
          <table className="w-full text-xs border-collapse">
            <thead>
              <tr className="bg-zinc-800/80">
                {headers.map((h, j) => (
                  <th
                    key={j}
                    className="px-2 py-1.5 text-left font-semibold text-zinc-200 border-b border-zinc-700/60 whitespace-nowrap"
                  >
                    {renderInline(h, j)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {dataRows.map((row, ri) => (
                <tr
                  key={ri}
                  className={ri % 2 === 0 ? "bg-zinc-900/40" : "bg-zinc-800/20"}
                >
                  {row.map((cell, ci) => (
                    <td
                      key={ci}
                      className="px-2 py-1.5 text-zinc-300 border-b border-zinc-800/40 whitespace-nowrap"
                    >
                      {renderInline(cell, ci)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ),
    };
  };

  const renderText = (text: string) => {
    const lines = text.split("\n");
    const result: React.ReactNode[] = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];

      // Markdown table
      if (line.trim().startsWith("|")) {
        const { el, consumed } = renderTable(lines, i);
        if (consumed > 0) {
          result.push(el);
          i += consumed;
          continue;
        }
      }

      if (line.startsWith("## ")) {
        result.push(
          <p key={i} className="font-bold text-zinc-100 text-base mt-3 mb-0.5">
            {renderInline(line.slice(3), i)}
          </p>,
        );
      } else if (line.startsWith("### ")) {
        result.push(
          <p key={i} className="font-semibold text-zinc-200 text-sm mt-2">
            {renderInline(line.slice(4), i)}
          </p>,
        );
      } else if (line.startsWith("> ")) {
        result.push(
          <p
            key={i}
            className="text-xs text-zinc-500 border-l-2 border-zinc-700 pl-2 italic my-0.5"
          >
            {line.slice(2)}
          </p>,
        );
      } else if (line.startsWith("- ")) {
        result.push(
          <p key={i} className="ml-2 flex gap-1.5">
            <span className="text-green-500 mt-0.5 shrink-0">•</span>
            <span>{renderInline(line.slice(2), i)}</span>
          </p>,
        );
      } else if (line.match(/^\d+\. /)) {
        const m = line.match(/^(\d+)\. (.*)$/);
        if (m)
          result.push(
            <p key={i} className="ml-2 flex gap-1.5">
              <span className="text-green-400 font-medium min-w-[16px] shrink-0">
                {m[1]}.
              </span>
              <span>{renderInline(m[2], i)}</span>
            </p>,
          );
      } else if (!line.trim()) {
        result.push(<div key={i} className="h-1" />);
      } else {
        result.push(<p key={i}>{renderInline(line, i)}</p>);
      }
      i++;
    }
    return result;
  };

  const renderEvidenceSources = (msg: ChatMessage) => {
    const evidence = Array.isArray(msg.evidenceUsed)
      ? msg.evidenceUsed.slice(0, 3)
      : [];
    if (msg.from !== "ai" || evidence.length === 0) return null;

    return (
      <div className="mt-3 border-t border-zinc-800/80 pt-2 space-y-1.5">
        <div className="flex items-center gap-1.5 text-[10px] font-semibold text-cyan-300">
          <BookOpen className="w-3 h-3" />
          Sources
        </div>
        {evidence.map((item, index) => (
          <a
            key={`${item.source_url || item.title}-${index}`}
            href={isSafeHttpUrl(item.source_url) ? item.source_url : undefined}
            target="_blank"
            rel="noreferrer"
            className="group block rounded-lg border border-zinc-800 bg-zinc-950/70 px-2.5 py-2 hover:border-cyan-500/50 transition-colors"
          >
            <div className="flex items-start gap-2">
              <span className="mt-0.5 shrink-0 text-[10px] font-mono text-cyan-400">
                E{index + 1}
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex items-start gap-1.5">
                  <span className="truncate text-xs font-medium text-zinc-200 group-hover:text-cyan-200">
                    {item.title || item.source_url}
                  </span>
                  {item.source_url && (
                    <ExternalLink className="mt-0.5 h-3 w-3 shrink-0 text-zinc-500 group-hover:text-cyan-300" />
                  )}
                </div>
                <div className="mt-0.5 text-[10px] text-zinc-500">
                  {[item.source_type, item.category]
                    .filter(Boolean)
                    .join(" · ")}
                </div>
              </div>
            </div>
          </a>
        ))}
      </div>
    );
  };

  return (
    <div className="h-full flex bg-zinc-950">
      {/* Session sidebar */}
      <div
        className={`${mobileView === "chat" ? "hidden" : "flex"} ${wideLayoutClass} flex-col w-full ${wideSidebarWidthClass} bg-zinc-900 border-r border-zinc-800/60 flex-shrink-0 lx-sessions`}
      >
        <div className="lx-stg p-3 border-b border-zinc-800/60 flex items-center justify-between gap-2" style={stg(0)}>
          <button
            type="button"
            onClick={startNewChat}
            data-coach-autofocus
            className={`lx-newchat${compact ? "" : " w-full"}`}
          >
            <Plus weight="bold" aria-hidden="true" />
            Cuộc trò chuyện mới
          </button>
          {compact && onClose && panelCloseButton}
        </div>
        <div className="lx-stg flex-1 overflow-y-auto scroll-overlay" style={stg(1)} {...sessionsScrollProps}>
          {sessions.length > 0 ? (
            sessions.map((s, rowIndex) => (
              <div
                key={s.id}
                onClick={() => renamingId !== s.id && selectSession(s.id)}
                style={rowStagger(rowIndex)}
                className={`lx-row group flex items-start gap-2 px-3 py-3 border-b border-zinc-800/40 cursor-pointer transition-colors ${
                  activeSessionId === s.id
                    ? "bg-green-500/8 border-l-2 border-l-green-500"
                    : "hover:bg-zinc-800/40"
                }`}
              >
                <MessageSquare className="w-4 h-4 text-zinc-600 mt-0.5 flex-shrink-0" />
                <div className="flex-1 min-w-0">
                  {renamingId === s.id ? (
                    <div className="flex items-center gap-1">
                      <input
                        autoFocus
                        value={renameValue}
                        onChange={(e) => setRenameValue(e.target.value)}
                        onClick={(e) => e.stopPropagation()}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") renameMutation(s.id, renameValue);
                          if (e.key === "Escape") setRenamingId(null);
                        }}
                        className="flex-1 min-w-0 bg-zinc-800 border border-zinc-700 rounded px-1.5 py-0.5 text-xs text-zinc-200 outline-none focus:border-green-500/50"
                      />
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          renameMutation(s.id, renameValue);
                        }}
                        className="text-green-400 hover:text-green-300 flex-shrink-0"
                      >
                        <Check className="w-3.5 h-3.5" />
                      </button>
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          setRenamingId(null);
                        }}
                        className="text-zinc-500 hover:text-zinc-300 flex-shrink-0"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ) : (
                    <>
                      <div className="text-sm text-zinc-200 truncate">
                        {s.title}
                      </div>
                      <div className="text-xs text-zinc-600 mt-0.5">
                        {relativeTime(s.lastMessageAt)}
                      </div>
                    </>
                  )}
                </div>
                {renamingId !== s.id && (
                  <div className="hidden group-hover:flex items-center gap-1 flex-shrink-0">
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        setRenamingId(s.id);
                        setRenameValue(s.title);
                      }}
                      className="p-1 text-zinc-500 hover:text-zinc-200 transition-colors"
                      title="Đổi tên"
                    >
                      <Pencil className="w-3.5 h-3.5" />
                    </button>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        setArchiveTarget(s);
                      }}
                      className="p-1 text-zinc-500 hover:text-red-400 transition-colors"
                      title="Xoá"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}
              </div>
            ))
          ) : (
            <CoachSessionsEmpty440
              icon={<Bot weight="duotone" aria-hidden="true" />}
              title="Chưa có cuộc trò chuyện nào"
              hint="Hỏi AI Coach về lịch tập, bữa ăn hoặc chỉ số InBody của bạn."
              suggestions={suggestions.slice(0, 3)}
              onAsk={askFromList}
            />
          )}
        </div>
      </div>

      {/* Chat panel */}
      <div
        className={`lx-chat ${mobileView === "list" ? "hidden" : "flex"} ${wideLayoutClass} flex-col flex-1 min-w-0`}
      >
        {/* Header */}
        <div className="lx-stg bg-zinc-900 border-b border-zinc-800/60 px-4 py-3 flex items-center gap-3 flex-shrink-0" style={stg(0)}>
          <button
            onClick={() => setMobileView("list")}
            className={`${wideBackButtonHiddenClass} text-zinc-500 hover:text-zinc-300 transition-colors`}
          >
            <ChevronLeft className="w-5 h-5" />
          </button>
          <div className="w-9 h-9 bg-green-500/15 border border-green-500/30 rounded-xl flex items-center justify-center flex-shrink-0">
            <Bot className="w-5 h-5 text-green-400" />
          </div>
          <div className="min-w-0">
            <div className="text-sm font-semibold text-zinc-200 truncate">
              {compact ? "AI Coach" : "Huấn luyện viên AI"}
            </div>
            {!compact && (
              <div className="flex items-center gap-1 text-xs text-green-400">
                <div className="w-1.5 h-1.5 bg-green-500 rounded-full shadow-[0_0_6px_rgba(34,197,94,0.8)]" />
                Đang phân tích dữ liệu của bạn
              </div>
            )}
          </div>
          <div className="ml-auto flex items-center gap-2">
            {compact ? (
              <span
                title="Không phải tư vấn y tế"
                className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-full border border-amber-500/20 bg-amber-500/10 text-amber-400"
              >
                <AlertCircle className="w-3 h-3" />
              </span>
            ) : (
              <span className="text-xs bg-amber-500/10 text-amber-400 border border-amber-500/20 px-2 py-0.5 rounded-full flex items-center gap-1">
                <AlertCircle className="w-3 h-3" />
                <AutoText>Không phải tư vấn y tế</AutoText>
              </span>
            )}
            {onClose && (
              <button
                type="button"
                onClick={onClose}
                className="text-zinc-500 hover:text-zinc-200 transition-colors flex-shrink-0"
                aria-label="Đóng"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>

        {/* Messages */}
        <div className="lx-stg relative flex min-h-0 flex-1 flex-col" style={stg(1)}>
          <div
            ref={setMessagesEl}
            className="flex-1 overflow-y-auto scroll-overlay p-4 space-y-4 bg-zinc-950"
            {...messagesScrollProps}
            onClick={() => scrollToLatestMessage("smooth")}
          >

            {messages.map((msg) => {
              // Reply being produced right now: the real processing steps replace the "AI đang trả lời..." placeholder text.
              const liveReply = msg.from === "ai" && aiLoading && msg.id === latestMessage?.id;
              const showThinkingOnly = liveReply && !!msg.thinking && thinkingPhase(msg.thinking) === "running";
              return (
              <div
                key={msg.id}
                className={`flex ${msg.from === "user" ? "justify-end" : "justify-start"} gap-2${freshMessageIds.has(msg.id) ? " lx-msg-in" : ""}`}
                onAnimationEnd={(e) => {
                  if (e.target !== e.currentTarget) return;
                  freshMessageIds.delete(msg.id);
                  e.currentTarget.classList.remove("lx-msg-in");
                }}
              >
                {msg.from === "ai" && (
                  <div className="w-7 h-7 bg-green-500/15 border border-green-500/20 rounded-full flex items-center justify-center flex-shrink-0 mt-1">
                    <Bot className="w-4 h-4 text-green-400" />
                  </div>
                )}
                <div
                  className={`${msg.structuredBlocks?.some(b => b.type === "PT_RECOMMENDATIONS" && b.candidates?.length) ? "max-w-[92%]" : `${msg.thinking ? "max-w-[92%]" : "max-w-[85%]"} sm:max-w-[70%]`} text-sm space-y-1 ${
                    msg.from === "user"
                      ? "rounded-2xl rounded-br-sm bg-green-500 px-4 py-3 font-medium text-black"
                      : "px-1 py-1 leading-relaxed text-zinc-200"
                  }`}
                >
                  {msg.imagePreviewUrl && (
                    <img src={msg.imagePreviewUrl} alt="" className="mb-1.5 max-h-40 rounded-lg object-cover" />
                  )}
                  {msg.from === "ai" && <CoachThinking453 thinking={msg.thinking} live={liveReply} />}
                  {!showThinkingOnly && renderText(msg.text)}
                  {renderEvidenceSources(msg)}
                  {msg.structuredBlocks?.map((block, index) => <FitnessAgentBlock key={`${msg.id}-block-${index}`} block={block} sessionId={activeSessionId ?? undefined} onReply={receiveAgentReply} onQuickReply={send} />)}
                </div>
                {msg.from === "user" && (
                  <div className="w-7 h-7 bg-zinc-800 rounded-full flex items-center justify-center flex-shrink-0 mt-1 border border-zinc-700">
                    <User className="w-4 h-4 text-zinc-400" />
                  </div>
                )}
              </div>
              );
            })}
            {/* Bounce dots only for non-streaming fallback; streaming messages render inline above. */}
            {aiLoading && !isStreaming && (
              <div className="flex items-center gap-2">
                <div className="w-7 h-7 bg-green-500/15 border border-green-500/20 rounded-full flex items-center justify-center">
                  <Bot className="w-4 h-4 text-green-400" />
                </div>
                <div className="bg-zinc-900 border border-zinc-800/60 rounded-2xl rounded-bl-sm px-4 py-3">
                  <div className="flex gap-1">
                    {[0, 1, 2].map((i) => (
                      <div
                        key={i}
                        className="w-2 h-2 bg-green-500 rounded-full animate-bounce"
                        style={{ animationDelay: `${i * 0.15}s` }}
                      />
                    ))}
                  </div>
                </div>
              </div>
            )}
            {/* Explicit retry of a failed/uncertain send: re-sends the SAME request id, so the server never creates a duplicate generation. */}
            {/* Hết lượt AI của gói: thử lại không giúp được, trang gói AI thì được. */}
            {session.status === "failed" && session.lastError === AI_QUOTA_EXCEEDED_MESSAGE && (
              <div className="flex justify-center" data-testid="ai-quota-exceeded-cta">
                <Link
                  to={AI_PLAN_PATH}
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-green-500 text-zinc-950 text-sm font-semibold hover:bg-green-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-green-400 focus-visible:ring-offset-2 focus-visible:ring-offset-zinc-950"
                >
                  <Crown className="w-4 h-4" weight="fill" aria-hidden="true" /> Xem gói AI
                </Link>
              </div>
            )}
            {session.status === "failed" && retryable && session.lastError !== AI_QUOTA_EXCEEDED_MESSAGE && (
              <div className="flex justify-center">
                <button
                  type="button"
                  onClick={() => retryQuestion(handleSessionAdopted)}
                  className="px-4 py-2 rounded-xl border border-green-500/40 text-green-400 text-sm hover:bg-green-500/10"
                >
                  Thử lại
                </button>
              </div>
            )}
            <div ref={messagesEndRef} aria-hidden="true" />
          </div>
          <JumpToLatest450 scroller={messagesEl} onJump={scrollToLatestMessage} watch={`${sessionKey}:${messages.length}:${latestMessage?.text.length ?? 0}:${aiLoading}`} />
        </div>

        {/* Hidden file input — triggered from the "+" attach menu below,
            not shown directly (a native OS file-picker button can't be
            styled reliably and truncates ugly inside a narrow panel). */}
        <input
          ref={imageInputRef}
          aria-label="Ảnh mục tiêu hình thể"
          type="file"
          accept="image/png,image/jpeg"
          disabled={imageBusy || aiLoading}
          className="sr-only"
          onChange={async (e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (!file) return;
            setImageBusy(true);
            setImageError("");
            try {
              receiveAgentReply(await fitnessAgentService.image(file, activeSessionId ?? undefined));
            } catch (error: any) {
              setImageError(error.response?.data?.error?.message ?? error.message ?? "Không thể phân tích ảnh. Bạn có thể nhập mục tiêu bằng lời.");
            } finally {
              setImageBusy(false);
            }
          }}
        />
        {/* Second hidden input for the staged "Gửi ảnh & hỏi AI" flow —
            picking a file here only stages it (see stageImage); it does
            NOT fire any request. */}
        <input
          ref={stagedImageInputRef}
          aria-label="Ảnh để hỏi AI"
          type="file"
          accept="image/png,image/jpeg"
          disabled={imageChatBusy || aiLoading}
          className="sr-only"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (!file) return;
            if (file.size > 4 * 1024 * 1024) {
              setImageError("Chọn ảnh JPEG/PNG dưới 4 MB.");
              return;
            }
            setImageError("");
            stageImage(file);
          }}
        />

        {(imageBusy || imageChatBusy || imageError) && (
          <div className="px-4 pt-2 text-xs">
            {imageBusy && (
              <p className="flex items-center gap-1.5 text-emerald-300">
                <Loader2 className="h-3 w-3 animate-spin" /> Đang phân tích ảnh mục tiêu…
              </p>
            )}
            {imageChatBusy && (
              <p className="flex items-center gap-1.5 text-emerald-300">
                <Loader2 className="h-3 w-3 animate-spin" /> Đang phân tích ảnh…
              </p>
            )}
            {imageError && (
              <p role="alert" className="text-red-300">
                {imageError}
              </p>
            )}
          </div>
        )}

        {/* Suggestions */}
        {messages.length <= 1 && (
          <div className="px-4 pt-2 flex-shrink-0">
            <ScrollFadeRail048 className="flex gap-2 pb-1">
              {suggestions.map((s) => (
                <button
                  key={s}
                  onClick={() => send(s)}
                  className="lx-chip whitespace-nowrap rounded-full border border-zinc-800 px-3 py-1.5 text-xs text-zinc-400 transition-colors hover:border-zinc-700 hover:text-zinc-200"
                >
                  {s}
                </button>
              ))}
            </ScrollFadeRail048>
          </div>
        )}

        {/* Input — one rounded pill, "+" attach menu on the left like ChatGPT's
            composer, instead of a separate always-visible image-upload row. */}
        <div className="lx-stg relative flex-shrink-0 p-3" style={stg(2)}>
          {showAttachMenu && (
            <>
              <div className="fixed inset-0 z-10" onClick={() => setShowAttachMenu(false)} />
              <div className="absolute bottom-full left-3 z-20 mb-2 w-64 overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900 shadow-xl">
                <button
                  type="button"
                  disabled={imageChatBusy || aiLoading}
                  onClick={() => {
                    setShowAttachMenu(false);
                    stagedImageInputRef.current?.click();
                  }}
                  className="flex w-full items-center gap-2.5 px-3 py-2.5 text-left text-sm text-zinc-200 hover:bg-zinc-800 disabled:opacity-50"
                >
                  <ImagePlus className="h-4 w-4 flex-shrink-0 text-emerald-400" />
                  <span>
                    <span className="block">Gửi ảnh &amp; hỏi AI</span>
                    <span className="block text-xs text-zinc-500">Máy tập, lịch tập chụp ảnh... hỏi gì cũng được</span>
                  </span>
                </button>
                <button
                  type="button"
                  disabled={imageBusy || aiLoading}
                  onClick={() => {
                    setShowAttachMenu(false);
                    imageInputRef.current?.click();
                  }}
                  className="flex w-full items-center gap-2.5 border-t border-zinc-800 px-3 py-2.5 text-left text-sm text-zinc-200 hover:bg-zinc-800 disabled:opacity-50"
                >
                  <ImagePlus className="h-4 w-4 flex-shrink-0 text-emerald-400" />
                  <span>
                    <span className="block">Ảnh hình thể tham khảo</span>
                    <span className="block text-xs text-zinc-500">Gợi ý mục tiêu — không lưu làm phép đo cơ thể</span>
                  </span>
                </button>
              </div>
            </>
          )}
          {stagedImagePreviewUrl && (
            <div className="mb-2 flex items-center gap-2 rounded-xl border border-zinc-800 bg-zinc-900 p-2">
              <img src={stagedImagePreviewUrl} alt="" className="h-12 w-12 flex-shrink-0 rounded-lg object-cover" />
              <p className="min-w-0 flex-1 truncate text-xs text-zinc-400">Đã đính kèm ảnh — gõ câu hỏi rồi gửi</p>
              <button
                type="button"
                onClick={clearStagedImage}
                aria-label="Bỏ ảnh đính kèm"
                className="flex-shrink-0 rounded-full p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          )}
          <AiPromptBox452
            value={input}
            onChange={setInput}
            onSubmit={() => (stagedImageFile ? void sendImageChat() : send(input))}
            canSend={Boolean(input.trim()) || Boolean(stagedImageFile)}
            busy={aiLoading || imageChatBusy}
            failed={session.status === "failed" || Boolean(imageError)}
            readOnly={aiLoading}
            placeholder={stagedImageFile ? "Hỏi gì về ảnh này?" : inputPlaceholder}
            onFocus={() => scrollToLatestMessage("smooth")}
            onAttach={() => setShowAttachMenu((s) => !s)}
            attachDisabled={aiLoading}
          />
          <p
            className="text-center text-xs mt-2"
            style={{ color: "var(--muted-text-color)" }}
          >
            <AutoText>
              Phản hồi của AI dựa trên dữ liệu tập luyện của bạn và không phải tư vấn y tế.
            </AutoText>
          </p>
        </div>
      </div>

      <AlertDialog
        open={Boolean(archiveTarget)}
        onOpenChange={(open) => {
          if (!open) setArchiveTarget(null);
        }}
      >
        <AlertDialogContent className="bg-zinc-950 border-zinc-800 text-zinc-100">
          <AlertDialogHeader>
            <AlertDialogTitle>Xoá cuộc trò chuyện?</AlertDialogTitle>
            <AlertDialogDescription className="text-zinc-400">
              Cuộc trò chuyện sẽ bị ẩn khỏi danh sách. Hành động này không thể
              hoàn tác từ giao diện.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="border-zinc-700 text-zinc-200 hover:bg-zinc-900">
              Huỷ
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={() => void confirmArchive()}
              className="bg-red-500 text-white hover:bg-red-400"
            >
              Xoá
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
