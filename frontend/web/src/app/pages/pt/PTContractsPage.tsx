import { useState } from "react";
import { ActivePill } from "../../components/ui/ActivePill";
import { FileTextIcon as FileText, MagnifyingGlassIcon as Search, CheckCircleIcon as CheckCircle, ClockIcon as Clock, XCircleIcon as XCircle, WarningIcon as AlertTriangle, UserIcon as User, CaretDownIcon as ChevronDown, CaretUpIcon as ChevronUp, CurrencyDollarIcon as DollarSign, BarbellIcon as Dumbbell, PlayCircleIcon as PlayCircle, ProhibitIcon as Ban, CircleNotchIcon as Loader2, CheckIcon as Check, CopyIcon as Copy, XIcon as X, ChatTextIcon as MessageSquare, CalendarIcon as Calendar, WarningOctagonIcon as AlertOctagon, StarIcon as Star } from "@phosphor-icons/react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { contractService, sessionService } from "../../services/api";
import { toast } from "sonner";
import type {
  Contract,
  ContractStatus,
  Session,
  SessionStatus,
} from "../../types";
import { formatVND } from "../../utils/currency";
import { Stars } from "../../components/gym/Stars";
import { Modal, ModalTitle } from "../../components/ui/Modal";
import { ConfirmDialog } from "../../components/ui/ConfirmDialog";
import { ptCancelDoneMessage, ptCancelNotice } from "./ptCancelNotice";
import { PtTermsBanner } from "../../components/pt-terms/PtTerms";
import { isPtTermsRefusal, PT_TERMS_REFUSAL_MESSAGE } from "../../utils/ptTerms";
import { ptContractShare } from "../../utils/ptContractShare";
import { withRefundLabel } from "../../utils/sessionRefund";
import { INDEPENDENT_VENUE_NOTE, isIndependentVenue } from "../../utils/independentVenue";
import { fullName } from "../../utils/fullName";
import { Avatar, AvatarFallback, AvatarImage } from "../../components/ui/avatar";
import { contractPlaceLabel } from "../../utils/contractPlace";
import { FilterChips } from "../../components/ui/nav/FilterChips";
import { isWebPresentation } from "../../utils/webPresentation";
import { isSessionless, sessionsLabel, sessionsPercent } from "../../utils/contractSessions";
import { QueryErrorNotice } from "../../components/ui/QueryErrorNotice";
import { listFailed, QUERY_ERROR_TEXT } from "../../utils/queryErrorState";

// WEB UI prototype: web gets the shared navigation patterns; the previous markup is only reachable via the DEV `?ui=legacy` preview.
const WEB_UI = isWebPresentation();

const SESSION_STATUS: Record<
  SessionStatus,
  { label: string; color: string; bg: string }
> = {
  REQUESTED: {
    label: "Chờ xác nhận",
    color: "text-amber-400",
    bg: "bg-amber-500/10 border-amber-500/20",
  },
  CONFIRMED: {
    label: "Đã xác nhận",
    color: "text-green-400",
    bg: "bg-green-500/10 border-green-500/20",
  },
  COMPLETED: {
    label: "Hoàn thành",
    color: "text-blue-400",
    bg: "bg-blue-500/10 border-blue-500/20",
  },
  CANCELLED: {
    label: "Đã hủy",
    color: "text-red-400",
    bg: "bg-red-500/10 border-red-500/20",
  },
  NO_SHOW: {
    label: "Không diễn ra", // the refund-aware text comes from withRefundLabel at the render site
    color: "text-zinc-400",
    bg: "bg-zinc-700/50 border-zinc-700",
  },
  // Merge note: these SessionStatus values exist on the payment-gateways branch's session
  // lifecycle (client-confirmation window, dispute flow, reschedule requests) but predate
  // this map — added so Record<SessionStatus, ...>'s completeness check stays meaningful.
  PENDING_CLIENT_CONFIRMATION: {
    label: "Chờ khách xác nhận",
    color: "text-amber-400",
    bg: "bg-amber-500/10 border-amber-500/20",
  },
  DISPUTED: {
    label: "Đang tranh chấp",
    color: "text-red-400",
    bg: "bg-red-500/10 border-red-500/20",
  },
  RESCHEDULE_PENDING: {
    label: "Chờ đổi lịch",
    color: "text-amber-400",
    bg: "bg-amber-500/10 border-amber-500/20",
  },
};

function partyName(c: Contract) {
  // Profile display name only — never the e-mail or an id.
  return fullName(c.clientProfile, "Học viên");
}

/** The client's photo for the PT's contract card: the contract-level `clientAvatarUrl` when the API sends it, else the profile's signed `photoUrl`. */
function partyPhoto(c: Contract): string | null {
  const url = c.clientAvatarUrl ?? c.clientProfile?.photoUrl;
  return typeof url === "string" && url.trim() !== "" ? url : null;
}

function PartyAvatar({ c, className = "size-6" }: { c: Contract; className?: string }) {
  const name = partyName(c);
  const photo = partyPhoto(c);
  return (
    <Avatar className={className}>
      {photo ? <AvatarImage src={photo} alt={name} /> : null}
      <AvatarFallback className="bg-zinc-800 text-[10px] font-semibold text-zinc-300">
        {fullName(c.clientProfile) ? name.charAt(0).toLocaleUpperCase("vi-VN") : <User className="w-3 h-3" />}
      </AvatarFallback>
    </Avatar>
  );
}

function formatSessionTime(iso: string) {
  const d = new Date(iso);
  return (
    d.toLocaleDateString("vi-VN", { day: "2-digit", month: "2-digit" }) +
    " " +
    d.toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" })
  );
}

const STATUS_CONFIG: Record<
  ContractStatus,
  { label: string; color: string; bg: string; icon: React.ElementType }
> = {
  PENDING_REVIEW: {
    label: "Chờ duyệt",
    color: "text-amber-400",
    bg: "bg-amber-500/10 border-amber-500/20",
    icon: Clock,
  },
  PENDING_SIGNATURE: {
    label: "Chờ ký",
    color: "text-purple-400",
    bg: "bg-purple-500/10 border-purple-500/20",
    icon: FileText,
  },
  // Missing entirely before this fix — STATUS_CONFIG is typed Record<ContractStatus, ...>,
  // which should have made a missing key a compile error, but this project has no
  // tsconfig.json so `vite build` (esbuild) never actually type-checks it. A contract lands
  // here as soon as the PT accepts (accepting goes straight to
  // PENDING_PAYMENT), so this crashed on every single Accept.
  PENDING_PAYMENT: {
    label: "Chờ thanh toán",
    color: "text-orange-400",
    bg: "bg-orange-500/10 border-orange-500/20",
    icon: DollarSign,
  },
  ACTIVE: {
    label: "Đang hiệu lực",
    color: "text-green-400",
    bg: "bg-green-500/10 border-green-500/20",
    icon: CheckCircle,
  },
  COMPLETED: {
    label: "Hoàn thành",
    color: "text-blue-400",
    bg: "bg-blue-500/10 border-blue-500/20",
    icon: CheckCircle,
  },
  EXPIRED: {
    label: "Đã hết hạn",
    color: "text-zinc-400",
    bg: "bg-zinc-700/50 border-zinc-700",
    icon: AlertTriangle,
  },
  CANCELLED: {
    label: "Đã hủy",
    color: "text-red-400",
    bg: "bg-red-500/10 border-red-500/20",
    icon: XCircle,
  },
  REJECTED: {
    label: "Đã từ chối",
    color: "text-red-400",
    bg: "bg-red-500/10 border-red-500/20",
    icon: XCircle,
  },
};

const TABS: { label: string; value: string }[] = [
  { label: "Tất cả", value: "" },
  { label: "Chờ duyệt", value: "PENDING_REVIEW" },
  { label: "Đang hiệu lực", value: "ACTIVE" },
  { label: "Hoàn thành", value: "COMPLETED" },
  { label: "Đã hủy", value: "CANCELLED" },
];

/** Ngày kết thúc; hợp đồng dịch vụ 1-1 không có ngày kết thúc nên ghi "Không thời hạn" thay vì "—". */
function endDateLabel(c: { endDate?: string | null; totalSessions?: number | null }) {
  return c.endDate ? formatDate(c.endDate) : isSessionless(c) ? "Không thời hạn" : "—";
}

function formatDate(d?: string | null) {
  if (!d) return "—";
  return new Date(d).toLocaleDateString("vi-VN", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  });
}

function formatPrice(p?: number | null) {
  if (p == null) return "—";
  return formatVND(p);
}

export function PTContractsPage() {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState("");
  const [search, setSearch] = useState("");
  const [expanded, setExpanded] = useState<string | null>(null);
  const [copiedRefId, setCopiedRefId] = useState<string | null>(null);
  const copyContractRef = async (id: string) => {
    try {
      await navigator.clipboard.writeText(id);
      setCopiedRefId(id);
      toast.success("Đã sao chép mã hợp đồng");
      setTimeout(() => setCopiedRefId((cur) => (cur === id ? null : cur)), 2000);
    } catch {
      toast.error("Không sao chép được — thử lại hoặc dùng mã ngắn khi liên hệ hỗ trợ");
    }
  };
  const [rejectId, setRejectId] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState("");
  const [cancelId, setCancelId] = useState<string | null>(null);
  const [sessionCancel, setSessionCancel] = useState<{ id: string; status: string; reason: string; name: string } | null>(null);
  // Roadmap P4.1 "Notifications/reminders" (§27) — PT feedback.
  const [feedbackId, setFeedbackId] = useState<string | null>(null);
  const [feedbackText, setFeedbackText] = useState("");

  const contractsQuery = useQuery({
    queryKey: ["pt-contracts", tab],
    queryFn: () => contractService.getByPT(tab || undefined),
  });
  const { data: contracts = [], isLoading } = contractsQuery;
  // A failed list must not read as "Tổng 0 / Chưa có hợp đồng" (FE2-FIX group B).
  const contractsFailed = listFailed(contractsQuery);

  // D25: a PT who has not confirmed the current PT terms is refused on accept - say so in plain words and open the terms.
  const [termsOpen, setTermsOpen] = useState(false);
  const acceptMutation = useMutation({
    mutationFn: (id: string) => contractService.acceptContract(id),
    onSuccess: () => {
      toast.success("Đã chấp nhận hợp đồng!");
      queryClient.invalidateQueries({ queryKey: ["pt-contracts"] });
    },
    onError: (err: any) => {
      if (isPtTermsRefusal(err)) {
        toast.error(PT_TERMS_REFUSAL_MESSAGE);
        queryClient.invalidateQueries({ queryKey: ["pt-terms"] });
        setTermsOpen(true);
        return;
      }
      toast.error(err?.response?.data?.error || "Không chấp nhận được hợp đồng");
    },
  });

  const rejectMutation = useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string }) =>
      contractService.rejectContract(id, reason),
    onSuccess: () => {
      toast.success("Đã từ chối hợp đồng");
      setRejectId(null);
      setRejectReason("");
      queryClient.invalidateQueries({ queryKey: ["pt-contracts"] });
    },
    onError: (err: any) =>
      toast.error(err?.response?.data?.error || "Không từ chối được hợp đồng"),
  });

  const feedbackMutation = useMutation({
    mutationFn: ({ id, text }: { id: string; text: string }) => contractService.sendFeedback(id, text),
    onSuccess: () => {
      toast.success("Đã gửi phản hồi cho khách hàng");
      setFeedbackId(null);
      setFeedbackText("");
    },
    onError: (err: any) => toast.error(err?.response?.data?.error || "Không thể gửi phản hồi"),
  });

  // This button only ever shows for status === "ACTIVE" (real, paid money already split into
  // pending buckets) — cancelContract (a plain status flip, no money) must never be used
  // here. terminate settles everyone per PT_CANCELLED's formula: client gets 100% of the
  // unused value back. No extra penalty is charged to the PT today — payment-service only
  // applies one when the contract itself carries a compensation rate, and no contract does yet.
  const cancelMutation = useMutation({
    mutationFn: (id: string) => contractService.terminateContract(id, "PT_CANCELLED"),
    onSuccess: (result: any) => {
      const refund = Number(result?.settlement?.refund ?? 0);
      toast.success(
        refund > 0
          ? `Đã hủy hợp đồng — khách được hoàn ${refund.toLocaleString("vi-VN")}đ`
          : "Đã hủy hợp đồng",
      );
      setCancelId(null);
      queryClient.invalidateQueries({ queryKey: ["pt-contracts"] });
    },
    onError: (err: any) =>
      toast.error(err?.response?.data?.error || "Không hủy được hợp đồng"),
  });

  // ── Session queries & mutations ──────────────────────────────────
  const { data: expandedSessions = [] } = useQuery({
    queryKey: ["contract-sessions", expanded],
    queryFn: () =>
      expanded
        ? sessionService.getContractSessions(expanded)
        : Promise.resolve([]),
    enabled: !!expanded,
  });

  const confirmSessionMut = useMutation({
    mutationFn: (id: string) => sessionService.confirmSession(id),
    onSuccess: () => {
      toast.success("Đã xác nhận buổi tập");
      queryClient.invalidateQueries({ queryKey: ["contract-sessions"] });
    },
    onError: (err: any) =>
      toast.error(err?.response?.data?.error || "Không xác nhận được buổi tập"),
  });

  const completeSessionMut = useMutation({
    mutationFn: (id: string) => sessionService.completeSession(id),
    onSuccess: () => {
      toast.success("Đã đánh dấu buổi tập hoàn thành");
      queryClient.invalidateQueries({ queryKey: ["contract-sessions"] });
      queryClient.invalidateQueries({ queryKey: ["pt-contracts"] });
    },
    onError: (err: any) =>
      toast.error(err?.response?.data?.error || "Không đánh dấu hoàn thành được"),
  });

  const cancelSessionMut = useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string; status: string }) =>
      sessionService.cancelSession(id, reason),
    onSuccess: (_data, vars) => {
      toast.success(ptCancelDoneMessage(vars.status));
      queryClient.invalidateQueries({ queryKey: ["contract-sessions"] });
      queryClient.invalidateQueries({ queryKey: ["pt-contracts"] });
    },
    onError: (err: any) =>
      toast.error(err?.response?.data?.error || "Không hủy được buổi tập"),
  });

  const noShowMut = useMutation({
    mutationFn: ({ id, noShowBy }: { id: string; noShowBy: "CLIENT" | "PT" }) =>
      sessionService.markNoShow(id, noShowBy),
    onSuccess: () => {
      toast.success("Đã ghi nhận vắng mặt");
      queryClient.invalidateQueries({ queryKey: ["contract-sessions"] });
      queryClient.invalidateQueries({ queryKey: ["pt-contracts"] });
    },
    onError: (err: any) =>
      toast.error(err?.response?.data?.error || "Không ghi nhận được vắng mặt"),
  });

  // Mirror-image of the client's session review (BookingPage.tsx) — PT rates the client
  // instead of the client rating the PT.
  const [reviewClientId, setReviewClientId] = useState<string | null>(null);
  const [reviewClientRating, setReviewClientRating] = useState(5);
  const [reviewClientComment, setReviewClientComment] = useState("");
  const reviewClientMut = useMutation({
    mutationFn: () => {
      if (!reviewClientId) throw new Error("Missing data");
      return sessionService.reviewClient(
        reviewClientId,
        reviewClientRating,
        reviewClientComment,
      );
    },
    onSuccess: () => {
      toast.success("Đã gửi đánh giá về khách hàng");
      setReviewClientId(null);
      setReviewClientRating(5);
      setReviewClientComment("");
      queryClient.invalidateQueries({ queryKey: ["contract-sessions"] });
    },
    onError: (err: any) =>
      toast.error(err?.response?.data?.error || "Không gửi được đánh giá"),
  });

  const filtered = (contracts as Contract[]).filter((c) => {
    if (search) {
      const q = search.toLowerCase();
      return (
        c.packageName.toLowerCase().includes(q) ||
        c.clientUserId.toLowerCase().includes(q)
      );
    }
    return true;
  });

  const kpis = {
    total: (contracts as Contract[]).length,
    pending: (contracts as Contract[]).filter(
      (c) => c.status === "PENDING_REVIEW",
    ).length,
    active: (contracts as Contract[]).filter((c) => c.status === "ACTIVE")
      .length,
    completed: (contracts as Contract[]).filter((c) => c.status === "COMPLETED")
      .length,
  };

  return (
    <div className="w-full p-4 md:p-6 max-w-7xl mx-auto space-y-5">
      {/* Header */}
      <div>
        <h1 className="text-zinc-100 flex items-center gap-2 text-xl font-bold">
          <FileText className="w-5 h-5 text-green-400" /> Hợp đồng
        </h1>
        <p className="text-zinc-500 text-sm mt-0.5">
          Quản lý yêu cầu huấn luyện và hợp đồng của khách hàng
        </p>
      </div>

      <PtTermsBanner open={termsOpen} onOpenChange={setTermsOpen} />

      {/* KPI cards */}
      {!contractsFailed && (
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {[
          {
            label: "Tổng",
            value: kpis.total,
            icon: FileText,
            accent: "text-zinc-300",
          },
          {
            label: "Chờ duyệt",
            value: kpis.pending,
            icon: Clock,
            accent: "text-amber-400",
          },
          {
            label: "Đang hiệu lực",
            value: kpis.active,
            icon: CheckCircle,
            accent: "text-green-400",
          },
          {
            label: "Hoàn thành",
            value: kpis.completed,
            icon: CheckCircle,
            accent: "text-blue-400",
          },
        ].map((kpi) => (
          <div
            key={kpi.label}
            className="bg-zinc-900 rounded-xl border border-zinc-800/60 p-4"
          >
            <div className="flex items-center gap-2 mb-1">
              <kpi.icon className={`w-4 h-4 ${kpi.accent}`} />
              <span className="text-xs text-zinc-500">{kpi.label}</span>
            </div>
            <div className={`text-2xl font-bold ${kpi.accent}`}>
              {kpi.value}
            </div>
          </div>
        ))}
      </div>
      )}

      {/* Search + Tabs */}
      <div className="flex flex-col sm:flex-row gap-3">
        <div className="flex items-center gap-2 bg-zinc-900 border border-zinc-700/60 rounded-xl px-4 py-2.5 flex-1">
          <Search className="w-4 h-4 text-zinc-500" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Tìm theo tên gói..."
            className="flex-1 text-sm outline-none bg-transparent text-zinc-300 placeholder-zinc-600"
          />
        </div>
        {WEB_UI ? (
          <FilterChips label="Lọc hợp đồng theo trạng thái" options={TABS.map((t) => ({ value: t.value, label: t.label, badge: t.value === "PENDING_REVIEW" ? kpis.pending : undefined }))} value={tab} onChange={(v) => setTab(v)} testId="pt-contracts-filter" />
        ) : (
        <div className="flex gap-2 overflow-x-auto g-scroll-x">
          {TABS.map((t) => (
            <button
              key={t.value}
              onClick={() => setTab(t.value)}
              aria-pressed={tab === t.value}
              className={`relative px-3 py-2 rounded-xl text-xs font-semibold whitespace-nowrap transition-colors ${
                tab === t.value
                  ? "text-black border border-transparent"
                  : "bg-zinc-900 border border-zinc-700/60 text-zinc-400 hover:text-zinc-200"
              }`}
            >
              {tab === t.value && <ActivePill group="pt-contracts-tab" className="rounded-xl bg-green-500 shadow-lg shadow-green-500/20" />}
              <span className="relative">{t.label}</span>
              {t.value === "PENDING_REVIEW" && kpis.pending > 0 && (
                <span className="ml-1.5 bg-amber-500 text-black text-[10px] font-bold px-1.5 py-0.5 rounded-full">
                  {kpis.pending}
                </span>
              )}
            </button>
          ))}
        </div>
        )}
      </div>

      {/* Loading */}
      {isLoading && (
        <div className="flex items-center justify-center py-20">
          <Loader2 className="w-6 h-6 text-green-500 animate-spin" />
        </div>
      )}

      {contractsFailed && (
        <QueryErrorNotice testId="pt-contracts-error" text={QUERY_ERROR_TEXT.ptContracts} onRetry={() => contractsQuery.refetch()} busy={contractsQuery.isFetching} />
      )}

      {/* Empty state */}
      {!isLoading && !contractsFailed && filtered.length === 0 && (
        <div className="bg-zinc-900 rounded-2xl border border-zinc-800/60 p-20 text-center">
          <FileText className="w-12 h-12 text-zinc-800 mx-auto mb-4" />
          <h3 className="text-zinc-200 font-bold mb-1">Chưa có hợp đồng</h3>
          <p className="text-sm text-zinc-500 max-w-xs mx-auto">
            Yêu cầu huấn luyện của khách hàng sẽ hiện ở đây khi họ đăng ký dịch vụ của bạn.
          </p>
        </div>
      )}

      {/* Contract list */}
      {!isLoading && filtered.length > 0 && (
        <div className="space-y-3">
          {filtered.map((c) => {
            const cfg = STATUS_CONFIG[c.status];
            const isExpanded = expanded === c.id;
            const sessionPct = sessionsPercent(c);

            return (
              <div
                key={c.id}
                className={`bg-zinc-900 rounded-xl border overflow-hidden ${c.status === "PENDING_REVIEW" ? "border-amber-500/30" : "border-zinc-800/60"}`}
              >
                {/* A11Y (nested-interactive): the row is NOT a button, because it holds the quick Accept/Reject buttons.
                    The one real <button aria-expanded> is the package name; its ::after stretches over the whole row
                    so the row is still one big click target, and the quick actions sit above it (z-10). */}
                <div className="relative w-full text-left p-4 hover:bg-zinc-800/30 transition-colors">
                  <div className="flex flex-wrap sm:flex-nowrap items-center gap-x-3 gap-y-3 sm:gap-4">
                    <div
                      className={`w-10 h-10 shrink-0 rounded-xl flex items-center justify-center border ${cfg.bg}`}
                    >
                      <cfg.icon className={`w-5 h-5 ${cfg.color}`} />
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <button
                          type="button"
                          aria-expanded={isExpanded}
                          onClick={() => setExpanded(isExpanded ? null : c.id)}
                          className="text-sm font-bold text-zinc-200 break-words min-w-0 max-w-full text-left cursor-pointer outline-none after:absolute after:inset-0 after:content-[''] focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-green-500/70"
                          data-testid="pt-contract-toggle"
                        >
                          {c.packageName}
                        </button>
                        <span
                          className={`text-xs px-2 py-0.5 rounded-full font-semibold border ${cfg.bg} ${cfg.color}`}
                        >
                          {cfg.label}
                        </span>
                      </div>
                      <div className="flex items-center flex-wrap gap-x-3 gap-y-1 mt-1 text-xs text-zinc-500">
                        <span className="flex items-center gap-1.5">
                          <PartyAvatar c={c} /> {partyName(c)}
                        </span>
                        {/* Client's rating from OTHER PTs' past sessions with them — the
                            counterpart to a client already seeing a PT's rating up front.
                            Most useful exactly on a PENDING_REVIEW request, before Accept. */}
                        {c.clientRating && c.clientRating.ratingCount > 0 && (
                          <span className="flex items-center gap-1" title={`${c.clientRating.ratingCount} đánh giá từ PT khác`}>
                            <Stars value={c.clientRating.avgRating ?? 0} size={12} />
                            <span>({c.clientRating.ratingCount})</span>
                          </span>
                        )}
                        <span className="flex items-center gap-1">
                          <Dumbbell className="w-3 h-3" /> {isSessionless(c) ? "Dịch vụ 1-1" : sessionsLabel(c)}
                        </span>
                        {c.price != null && (
                          <span className="flex items-center gap-1">
                            <DollarSign className="w-3 h-3" />{" "}
                            {formatPrice(c.price)}
                          </span>
                        )}
                        {contractPlaceLabel(c.gymInfo) && (
                          <span className="min-w-0 break-words text-zinc-400" data-testid="pt-contract-place">
                            Nơi tập: {contractPlaceLabel(c.gymInfo)}
                          </span>
                        )}
                        {isIndependentVenue(c.sessionMode, c.gymId) && (
                          <span className="text-amber-500" data-testid="contract-independent-venue-note">
                            {INDEPENDENT_VENUE_NOTE}
                          </span>
                        )}
                        {/* The PT's own cut, from this contract's frozen split - shown before they accept. */}
                        {c.status === "PENDING_REVIEW" && ptContractShare(c) && (
                          <span className="font-semibold text-green-400">
                            {ptContractShare(c)!.text}
                          </span>
                        )}
                      </div>
                    </div>

                    {/* Quick accept/reject for pending. Under sm it drops to its own full-width line (after the
                        chevron) so it can never overlap the package / client name. */}
                    {c.status === "PENDING_REVIEW" && (
                      <div className="relative z-10 flex gap-2 order-last w-full sm:order-none sm:w-auto">
                        <button
                          onClick={() => acceptMutation.mutate(c.id)}
                          disabled={acceptMutation.isPending}
                          className="flex flex-1 sm:flex-none items-center justify-center gap-1 bg-green-500 hover:bg-green-400 text-black px-3 py-1.5 rounded-lg text-xs font-bold transition-all"
                        >
                          <Check className="w-3.5 h-3.5" /> Chấp nhận
                        </button>
                        <button
                          onClick={() => setRejectId(c.id)}
                          className="flex flex-1 sm:flex-none items-center justify-center gap-1 border border-red-500/30 text-red-400 hover:bg-red-500/10 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors"
                        >
                          <X className="w-3.5 h-3.5" /> Từ chối
                        </button>
                      </div>
                    )}

                    <div className="hidden lg:block text-right">
                      <div className="text-xs text-zinc-500">
                        {formatDate(c.startDate)}
                      </div>
                      <div className="text-xs text-zinc-600">
                        {endDateLabel(c)}
                      </div>
                    </div>

                    {isExpanded ? (
                      <ChevronUp className="w-4 h-4 shrink-0 text-zinc-600" />
                    ) : (
                      <ChevronDown className="w-4 h-4 shrink-0 text-zinc-600" />
                    )}
                  </div>
                </div>

                {isExpanded && (
                  <div className="border-t border-zinc-800/60 p-4 space-y-4">
                    {/* Identity of the agreement — the reference a dispute is filed against. */}
                    <div className="flex flex-wrap items-center gap-x-6 gap-y-2 bg-zinc-800/40 rounded-lg px-3 py-2">
                      <div className="min-w-0">
                        <div className="text-xs text-zinc-600 mb-0.5">
                          Mã hợp đồng
                        </div>
                        {/* N14T-09: mã ngắn dễ đọc/đọc qua điện thoại; nút sao chép lấy MÃ ĐẦY ĐỦ để nộp khiếu nại. */}
                        <div className="flex items-center gap-1.5">
                          <code
                            className="text-[11px] font-mono font-semibold tracking-wider text-zinc-300"
                            title="Mã đầy đủ có trong nút sao chép"
                            data-testid="pt-contract-short-ref"
                          >
                            #{c.id.slice(0, 8).toUpperCase()}
                          </code>
                          <button
                            type="button"
                            onClick={() => copyContractRef(c.id)}
                            className="inline-flex h-10 w-10 items-center justify-center rounded-lg text-zinc-500 hover:bg-zinc-800 hover:text-green-400 transition-colors"
                            aria-label="Sao chép mã hợp đồng đầy đủ"
                          >
                            {copiedRefId === c.id ? <Check className="w-4 h-4 text-green-400" /> : <Copy className="w-4 h-4" />}
                          </button>
                        </div>
                      </div>
                      <div className="min-w-0">
                        <div className="text-xs text-zinc-600 mb-0.5">
                          Khách hàng
                        </div>
                        <div className="flex items-center gap-1.5 text-xs text-zinc-300 min-w-0">
                          <PartyAvatar c={c} className="size-5 shrink-0" />
                          <span className="truncate">{partyName(c)}</span>
                        </div>
                      </div>
                      <div>
                        <div className="text-xs text-zinc-600 mb-0.5">
                          Ngày tạo
                        </div>
                        <div className="text-xs text-zinc-300">
                          {formatDate(c.createdAt)}
                        </div>
                      </div>
                    </div>

                    <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                      <div>
                        <div className="text-xs text-zinc-600 mb-0.5">
                          Loại gói
                        </div>
                        <div className="text-sm text-zinc-300">
                          {c.packageType === "PER_SESSION"
                            ? "Theo buổi"
                            : "Theo gói"}
                        </div>
                      </div>
                      <div>
                        <div className="text-xs text-zinc-600 mb-0.5">
                          Ngày bắt đầu
                        </div>
                        <div className="text-sm text-zinc-300">
                          {formatDate(c.startDate)}
                        </div>
                      </div>
                      <div>
                        <div className="text-xs text-zinc-600 mb-0.5">
                          Ngày kết thúc
                        </div>
                        <div className="text-sm text-zinc-300">
                          {endDateLabel(c)}
                        </div>
                      </div>
                      <div>
                        <div className="text-xs text-zinc-600 mb-0.5">
                          Giá
                        </div>
                        <div className="text-sm text-zinc-300 font-bold">
                          {formatPrice(c.price)}
                        </div>
                        {ptContractShare(c) && (
                          <div className="text-xs text-green-400 font-semibold mt-0.5">
                            {ptContractShare(c)!.text}
                          </div>
                        )}
                      </div>
                    </div>

                    {/* Session progress */}
                    <div>
                      <div className="text-xs text-zinc-600 mb-2">
                        {isSessionless(c) ? "Dịch vụ 1-1: không tính theo buổi" : `Số buổi: ${c.usedSessions + (c.compensatedSessions ?? 0)} / ${c.totalSessions}`}
                      </div>
                      {!isSessionless(c) && (
                        <div className="h-2.5 bg-zinc-800 rounded-full overflow-hidden">
                          <div
                            className={`h-full rounded-full transition-all ${sessionPct >= 90 ? "bg-red-500" : sessionPct >= 60 ? "bg-amber-500" : "bg-green-500"}`}
                            style={{ width: `${sessionPct}%` }}
                          />
                        </div>
                      )}
                    </div>

                    {/* Sessions list for active/completed contracts */}
                    {(c.status === "ACTIVE" || c.status === "COMPLETED") &&
                      (expandedSessions as Session[]).length > 0 && (
                        <div>
                          <div className="text-xs text-zinc-500 font-semibold mb-2 flex items-center gap-1.5">
                            <Calendar className="w-3 h-3" /> Buổi tập (
                            {(expandedSessions as Session[]).length})
                          </div>
                          <div className="space-y-2">
                            {(expandedSessions as Session[]).map((s) => {
                              const scfg = withRefundLabel(SESSION_STATUS[s.status], s, "PT");
                              return (
                                <div
                                  key={s.id}
                                  className="bg-zinc-800/40 rounded-lg p-3 flex items-center justify-between"
                                >
                                  <div>
                                    <div className="flex items-center gap-2 mb-0.5">
                                      <span
                                        className={`text-[10px] font-bold px-1.5 py-0.5 rounded-full border ${scfg.bg} ${scfg.color}`}
                                      >
                                        {scfg.label}
                                      </span>
                                      <span className="text-xs text-zinc-600">
                                        {s.sessionMode === "ONLINE"
                                          ? "Trực tuyến"
                                          : "Trực tiếp"}
                                      </span>
                                    </div>
                                    <div className="text-sm text-zinc-300 font-medium">
                                      {formatSessionTime(s.scheduledStartAt)}
                                    </div>
                                    {s.notes && (
                                      <p className="text-xs text-zinc-600 mt-0.5">
                                        {s.notes}
                                      </p>
                                    )}
                                  </div>
                                  <div className="flex gap-1.5">
                                    {s.status === "REQUESTED" && (
                                      <>
                                        <button
                                          onClick={() =>
                                            confirmSessionMut.mutate(s.id)
                                          }
                                          disabled={confirmSessionMut.isPending}
                                          className="flex items-center gap-1 bg-green-500 hover:bg-green-400 text-black px-2.5 py-1.5 rounded-lg text-[10px] font-bold transition-all"
                                        >
                                          <Check className="w-3 h-3" /> Xác nhận
                                        </button>
                                        <button
                                          onClick={() =>
                                            setSessionCancel({ id: s.id, status: s.status, reason: "PT từ chối buổi tập", name: partyName(c) })
                                          }
                                          disabled={cancelSessionMut.isPending}
                                          className="flex items-center gap-1 border border-red-500/30 text-red-400 hover:bg-red-500/10 px-2.5 py-1.5 rounded-lg text-[10px] font-medium transition-colors"
                                        >
                                          <X className="w-3 h-3" /> Từ chối
                                        </button>
                                      </>
                                    )}
                                    {s.status === "CONFIRMED" && (
                                      <>
                                        {/* Open-room redesign: an ONLINE session's outcome
                                            is now decided automatically by the room-close
                                            sweep once its window passes — Complete/No-Show
                                            would just race that same decision by hand. Cancel
                                            stays for both modes (a different, earlier moment
                                            in the session's life). */}
                                        {s.sessionMode !== "ONLINE" && (
                                          <>
                                            <button
                                              onClick={() =>
                                                completeSessionMut.mutate(s.id)
                                              }
                                              disabled={
                                                completeSessionMut.isPending
                                              }
                                              className="flex items-center gap-1 bg-blue-500 hover:bg-blue-400 text-white px-2.5 py-1.5 rounded-lg text-[10px] font-bold transition-all"
                                            >
                                              <CheckCircle className="w-3 h-3" />{" "}
                                                Hoàn thành
                                            </button>
                                            <button
                                              onClick={() =>
                                                noShowMut.mutate({
                                                  id: s.id,
                                                  noShowBy: "CLIENT",
                                                })
                                              }
                                              disabled={noShowMut.isPending}
                                              className="flex items-center gap-1 border border-amber-500/30 text-amber-400 hover:bg-amber-500/10 px-2.5 py-1.5 rounded-lg text-[10px] font-medium transition-colors"
                                            >
                                              <AlertOctagon className="w-3 h-3" />{" "}
                                                Vắng mặt
                                            </button>
                                          </>
                                        )}
                                        <button
                                          onClick={() =>
                                            setSessionCancel({ id: s.id, status: s.status, reason: "PT hủy buổi tập", name: partyName(c) })
                                          }
                                          disabled={cancelSessionMut.isPending}
                                          title="Huỷ buổi đã xác nhận (kể cả chặn ngày nghỉ) sẽ bồi thường cho học viên 1 buổi bằng tiền, trừ vào thu nhập của bạn. Nên đề xuất dời lịch nếu học viên đồng ý."
                                          className="flex items-center gap-1 border border-red-500/30 text-red-400 hover:bg-red-500/10 px-2.5 py-1.5 rounded-lg text-[10px] font-medium transition-colors"
                                        >
                                          <X className="w-3 h-3" /> Hủy buổi
                                        </button>
                                      </>
                                    )}
                                    {/* Mirror-image of the client's own post-session review
                                        (BookingPage.tsx) — PT rates the client's conduct. */}
                                    {s.status === "COMPLETED" &&
                                      !s.clientReview && (
                                        <button
                                          onClick={() =>
                                            setReviewClientId(s.id)
                                          }
                                          className="flex items-center gap-1 bg-green-500/10 border border-green-500/20 text-green-400 px-2.5 py-1.5 rounded-lg text-[10px] font-semibold hover:bg-green-500/20 transition-colors"
                                        >
                                          <Star className="w-3 h-3" /> Đánh
                                          giá khách
                                        </button>
                                      )}
                                    {s.clientReview && (
                                      <div className="flex items-center gap-0.5">
                                        {Array.from({ length: 5 }).map(
                                          (_, i) => (
                                            <Star
                                              key={i}
                                              className={`w-3 h-3 ${i < s.clientReview!.rating ? "text-amber-400 fill-amber-400" : "text-zinc-700"}`}
                                            />
                                          ),
                                        )}
                                      </div>
                                    )}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      )}

                    {c.clientMessage && (
                      <div className="bg-zinc-800/30 rounded-lg p-3">
                        <div className="text-xs text-zinc-500 mb-1 flex items-center gap-1">
                          <MessageSquare className="w-3 h-3" /> Lời nhắn của khách
                        </div>
                        <p className="text-sm text-zinc-400">
                          {c.clientMessage}
                        </p>
                      </div>
                    )}

                    {c.rejectionReason && (
                      <div className="bg-red-500/5 border border-red-500/20 rounded-lg p-3">
                        <div className="text-xs text-red-400 mb-1">
                          Lý do từ chối
                        </div>
                        <p className="text-sm text-zinc-400">
                          {c.rejectionReason}
                        </p>
                      </div>
                    )}

                    {c.cancellationReason && (
                      <div className="bg-red-500/5 border border-red-500/20 rounded-lg p-3">
                        <div className="text-xs text-red-400 mb-1">
                          Lý do hủy
                        </div>
                        <p className="text-sm text-zinc-400">
                          {c.cancellationReason}
                        </p>
                      </div>
                    )}

                    {/* Actions */}
                    <div className="flex flex-wrap gap-2 pt-2 border-t border-zinc-800/40">
                      {c.status === "PENDING_REVIEW" && (
                        <>
                          <button
                            onClick={() => acceptMutation.mutate(c.id)}
                            disabled={acceptMutation.isPending}
                            className="flex items-center gap-1.5 bg-green-500 hover:bg-green-400 text-black px-3 py-2 rounded-lg text-xs font-bold transition-all"
                          >
                            <Check className="w-3.5 h-3.5" /> Chấp nhận
                          </button>
                          <button
                            onClick={() => setRejectId(c.id)}
                            className="flex items-center gap-1.5 border border-red-500/30 text-red-400 hover:bg-red-500/10 px-3 py-2 rounded-lg text-xs font-medium transition-colors"
                          >
                            <X className="w-3.5 h-3.5" /> Từ chối
                          </button>
                        </>
                      )}
                      {c.status === "ACTIVE" && (
                        <>
                          <button
                            data-testid={`send-feedback-${c.id}`}
                            onClick={() => setFeedbackId(c.id)}
                            className="flex items-center gap-1.5 border border-sky-500/30 text-sky-400 hover:bg-sky-500/10 px-3 py-2 rounded-lg text-xs font-medium transition-colors"
                          >
                            <MessageSquare className="w-3.5 h-3.5" /> Gửi phản hồi
                          </button>
                          <button
                            onClick={() => setCancelId(c.id)}
                            className="flex items-center gap-1.5 border border-red-500/30 text-red-400 hover:bg-red-500/10 px-3 py-2 rounded-lg text-xs font-medium transition-colors"
                          >
                            <Ban className="w-3.5 h-3.5" /> Hủy hợp đồng
                          </button>
                        </>
                      )}
                      <div className="ml-auto text-xs text-zinc-600 self-center">
                        Tạo ngày {formatDate(c.createdAt)}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Roadmap P4.1 "Notifications/reminders" — Send Feedback Dialog */}
      <Modal
        open={!!(feedbackId)}
        onClose={() => setFeedbackId(null)}
        closeOnBackdrop={false}
        data-testid="pt-contract-feedback-modal"
      >
        {feedbackId && (
          <div className="bg-zinc-900 border border-zinc-700/60 rounded-2xl w-full max-w-md shadow-2xl">
            <div className="p-5 border-b border-zinc-800/60">
              <ModalTitle className="text-zinc-100 font-bold">Gửi phản hồi cho khách hàng</ModalTitle>
            </div>
            <div className="p-5 space-y-4">
              <p className="text-sm text-zinc-400">
                Tin nhắn này sẽ xuất hiện trong danh sách thông báo của khách hàng.
              </p>
              <textarea
                value={feedbackText}
                onChange={(e) => setFeedbackText(e.target.value)}
                rows={4}
                maxLength={1000}
                placeholder="Ví dụ: Tuần này bạn tiến bộ rõ rệt, tiếp tục duy trì nhé!"
                className="w-full px-3 py-2 bg-zinc-800 border border-zinc-700/60 rounded-lg text-sm text-zinc-200 placeholder-zinc-600 outline-none focus:border-sky-500/50 resize-none"
              />
            </div>
            <div className="p-5 border-t border-zinc-800/60 flex gap-3">
              <button
                type="button"
                onClick={() => {
                  setFeedbackId(null);
                  setFeedbackText("");
                }}
                className="min-h-10 flex-1 py-2.5 border border-zinc-700/60 text-zinc-300 text-sm font-semibold rounded-lg hover:bg-zinc-800 transition-colors"
              >
                Hủy
              </button>
              <button
                type="button"
                data-testid="send-feedback-submit"
                onClick={() => feedbackMutation.mutate({ id: feedbackId, text: feedbackText })}
                disabled={!feedbackText.trim() || feedbackMutation.isPending}
                className="min-h-10 flex-1 py-2.5 bg-sky-500 text-black text-sm font-semibold rounded-lg hover:bg-sky-400 transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
              >
                {feedbackMutation.isPending && <Loader2 className="w-4 h-4 animate-spin" />} Gửi
              </button>
            </div>
          </div>
        )}
      </Modal>

      {/* Reject Dialog */}
      <Modal
        open={!!(rejectId)}
        onClose={() => setRejectId(null)}
        closeOnBackdrop={false}
        data-testid="pt-contract-reject-modal"
      >
        {rejectId && (
          <div className="bg-zinc-900 border border-zinc-700/60 rounded-2xl w-full max-w-md shadow-2xl">
            <div className="p-5 border-b border-zinc-800/60">
              <ModalTitle className="text-zinc-100 font-bold">
                Từ chối yêu cầu huấn luyện
              </ModalTitle>
            </div>
            <div className="p-5 space-y-4">
              <p className="text-sm text-zinc-400">
                Vui lòng nhập lý do từ chối yêu cầu này. Khách hàng sẽ nhìn thấy lý do.
              </p>
              <textarea
                value={rejectReason}
                onChange={(e) => setRejectReason(e.target.value)}
                rows={3}
                placeholder="Lý do từ chối..."
                className="w-full px-3 py-2 bg-zinc-800 border border-zinc-700/60 rounded-lg text-sm text-zinc-200 placeholder-zinc-600 outline-none focus:border-red-500/50 resize-none"
              />
            </div>
            <div className="p-5 border-t border-zinc-800/60 flex gap-3">
              <button
                type="button"
                onClick={() => {
                  setRejectId(null);
                  setRejectReason("");
                }}
                className="min-h-10 flex-1 py-2.5 border border-zinc-700/60 text-zinc-300 text-sm font-semibold rounded-lg hover:bg-zinc-800 transition-colors"
              >
                Hủy
              </button>
              <button
                type="button"
                onClick={() =>
                  rejectMutation.mutate({ id: rejectId, reason: rejectReason })
                }
                disabled={!rejectReason.trim() || rejectMutation.isPending}
                className="min-h-10 flex-1 py-2.5 bg-red-500 hover:bg-red-400 disabled:bg-zinc-700 disabled:text-zinc-500 text-white text-sm font-bold rounded-lg transition-all flex items-center justify-center gap-2"
              >
                {rejectMutation.isPending && (
                  <Loader2 className="w-4 h-4 animate-spin" />
                )}
                Từ chối
              </button>
            </div>
          </div>
        )}
      </Modal>

      {/* Review Client Dialog — mirror-image of BookingPage.tsx's client review modal */}
      <Modal
        open={!!(reviewClientId)}
        onClose={() => setReviewClientId(null)}
        closeOnBackdrop={false}
        data-testid="pt-contract-review-modal"
      >
        {reviewClientId && (
          <div className="bg-zinc-900 border border-zinc-700/60 rounded-2xl w-full max-w-md shadow-2xl">
            <div className="p-5 border-b border-zinc-800/60">
              <ModalTitle className="text-zinc-100 font-bold">Đánh giá khách hàng</ModalTitle>
            </div>
            <div className="p-5 space-y-4">
              <div className="flex items-center justify-center gap-1">
                {Array.from({ length: 5 }).map((_, i) => (
                  <button
                    type="button"
                    key={i}
                    onClick={() => setReviewClientRating(i + 1)}
                  >
                    <Star
                      className={`w-8 h-8 transition-colors ${i < reviewClientRating ? "text-amber-400 fill-amber-400" : "text-zinc-700 hover:text-zinc-500"}`}
                    />
                  </button>
                ))}
              </div>
              <textarea
                value={reviewClientComment}
                onChange={(e) => setReviewClientComment(e.target.value)}
                rows={3}
                placeholder="Khách hàng này thế nào? (đúng giờ, hợp tác...) — không bắt buộc"
                className="w-full px-3 py-2 bg-zinc-800 border border-zinc-700/60 rounded-lg text-sm text-zinc-200 placeholder-zinc-600 outline-none focus:border-green-500/50 resize-none"
              />
            </div>
            <div className="p-5 border-t border-zinc-800/60 flex gap-3">
              <button
                type="button"
                onClick={() => {
                  setReviewClientId(null);
                  setReviewClientRating(5);
                  setReviewClientComment("");
                }}
                className="min-h-10 flex-1 py-2.5 border border-zinc-700/60 text-zinc-300 text-sm font-semibold rounded-lg hover:bg-zinc-800 transition-colors"
              >
                Bỏ qua
              </button>
              <button
                type="button"
                onClick={() => reviewClientMut.mutate()}
                disabled={reviewClientMut.isPending}
                className="min-h-10 flex-1 py-2.5 bg-green-500 hover:bg-green-400 disabled:bg-zinc-700 disabled:text-zinc-500 text-black text-sm font-bold rounded-lg transition-all flex items-center justify-center gap-2"
              >
                {reviewClientMut.isPending && (
                  <Loader2 className="w-4 h-4 animate-spin" />
                )}
                Gửi đánh giá
              </button>
            </div>
          </div>
        )}
      </Modal>

      {/* Cancel Dialog */}
      <Modal
        open={!!(cancelId)}
        onClose={() => setCancelId(null)}
        closeOnBackdrop={false}
        data-testid="pt-contract-cancel-modal"
      >
        {cancelId && (
          <div className="bg-zinc-900 border border-zinc-700/60 rounded-2xl w-full max-w-md shadow-2xl">
            <div className="p-5 border-b border-zinc-800/60">
              <ModalTitle className="text-zinc-100 font-bold">Hủy hợp đồng</ModalTitle>
            </div>
            <div className="p-5 space-y-4">
              <p className="text-sm text-zinc-400">
                Thao tác này không thể hoàn tác. Khách hàng được hoàn 100% giá trị chưa dùng.
              </p>
            </div>
            <div className="p-5 border-t border-zinc-800/60 flex gap-3">
              <button
                type="button"
                onClick={() => setCancelId(null)}
                className="min-h-10 flex-1 py-2.5 border border-zinc-700/60 text-zinc-300 text-sm font-semibold rounded-lg hover:bg-zinc-800 transition-colors"
              >
                Giữ lại
              </button>
              <button
                type="button"
                onClick={() => cancelMutation.mutate(cancelId)}
                disabled={cancelMutation.isPending}
                className="min-h-10 flex-1 py-2.5 bg-red-500 hover:bg-red-400 disabled:bg-zinc-700 disabled:text-zinc-500 text-white text-sm font-bold rounded-lg transition-all flex items-center justify-center gap-2"
              >
                {cancelMutation.isPending && (
                  <Loader2 className="w-4 h-4 animate-spin" />
                )}
                Hủy hợp đồng
              </button>
            </div>
          </div>
        )}
      </Modal>

      <ConfirmDialog
        open={!!sessionCancel}
        onOpenChange={(o) => !o && setSessionCancel(null)}
        title="Huỷ buổi tập?"
        description={sessionCancel ? ptCancelNotice(sessionCancel.status, sessionCancel.name) : undefined}
        confirmLabel="Huỷ buổi"
        cancelLabel="Không"
        onConfirm={() => {
          if (sessionCancel) cancelSessionMut.mutate({ id: sessionCancel.id, reason: sessionCancel.reason, status: sessionCancel.status });
          setSessionCancel(null);
        }}
      />
    </div>
  );
}
