import { useState, useEffect } from "react";
import { FileTextIcon as FileText, CheckCircleIcon as CheckCircle, ClockIcon as Clock, XCircleIcon as XCircle, WarningCircleIcon as AlertCircle, CalendarIcon as Calendar, UserIcon as User, CircleNotchIcon as Loader2, CaretRightIcon as ChevronRight, XIcon as X, CopyIcon as Copy, CheckIcon as Check, ChatTextIcon as MessageSquare, HashIcon as Hash } from "@phosphor-icons/react";
import { useNavigate } from "react-router";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { contractService, gymService } from "../../services/api";
import { openPaymentGateway } from "../../services/paymentGateway";
import { toast } from "sonner";
import type {
  Contract,
  ContractPartyProfile,
  ContractStatus,
} from "../../types";
import { formatVND } from "../../utils/currency";
import { PaymentMethodDialog } from "../../components/payment/PaymentMethodDialog";
import { Modal, ModalTitle } from "../../components/ui/Modal";
import { normalizeCheckoutContext } from "../../utils/contractGymOptions";
import { INDEPENDENT_VENUE_NOTE, isIndependentVenue } from "../../utils/independentVenue";
import { ContractMembershipRenewal } from "../../components/gym/ContractMembershipRenewal";
import { apiErrorMessage } from "../../utils/apiErrorMessage";
import { fullName } from "../../utils/fullName";
import { contractDateRange, isSessionless, sessionsLabel, sessionsPercent } from "../../utils/contractSessions";

const statusConfig: Record<
  ContractStatus,
  { label: string; color: string; dot: string }
> = {
  PENDING_REVIEW: {
    label: "Chờ duyệt",
    color: "bg-amber-500/10 text-amber-400 border-amber-500/20",
    dot: "bg-amber-500",
  },
  PENDING_SIGNATURE: {
    label: "Chờ ký",
    color: "bg-purple-500/10 text-purple-400 border-purple-500/20",
    dot: "bg-purple-500",
  },
  PENDING_PAYMENT: {
    label: "Chờ thanh toán",
    color: "bg-orange-500/10 text-orange-400 border-orange-500/20",
    dot: "bg-orange-500",
  },
  ACTIVE: {
    label: "Đang hiệu lực",
    color: "bg-green-500/10 text-green-400 border-green-500/20",
    dot: "bg-green-500",
  },
  COMPLETED: {
    label: "Hoàn thành",
    color: "bg-blue-500/10 text-blue-400 border-blue-500/20",
    dot: "bg-blue-500",
  },
  EXPIRED: {
    label: "Đã hết hạn",
    color: "bg-zinc-700/50 text-zinc-400 border-zinc-700",
    dot: "bg-zinc-500",
  },
  CANCELLED: {
    label: "Đã hủy",
    color: "bg-red-500/10 text-red-400 border-red-500/20",
    dot: "bg-red-400",
  },
  REJECTED: {
    label: "Bị từ chối",
    color: "bg-red-500/10 text-red-400 border-red-500/20",
    dot: "bg-red-400",
  },
};

const tabs: { label: string; value: string }[] = [
  { label: "Tất cả", value: "" },
  { label: "Chờ duyệt", value: "PENDING_REVIEW" },
  { label: "Đang hiệu lực", value: "ACTIVE" },
  { label: "Hoàn thành", value: "COMPLETED" },
];

function formatDate(d?: string | null) {
  if (!d) return "—";
  return new Date(d).toLocaleDateString("vi-VN", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  });
}

function formatPrice(price?: number | null) {
  if (price == null) return "—";
  return formatVND(price);
}

function formatDateTime(d?: string | null) {
  if (!d) return "—";
  return new Date(d).toLocaleString("vi-VN", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * P3.6 - what the client is about to pay for, read from GET /contracts/:id/checkout-context before the
 * existing "Pay Now" action: the amount the server will charge, the payment deadline and anything its
 * re-check flagged. Display only - nothing is computed here, and if the read fails the block simply
 * does not show (the pay button and the server's own checks are unaffected).
 */
function CheckoutSummary({ contractId }: { contractId: string }) {
  const { data } = useQuery({
    queryKey: ["contract-checkout-context", contractId],
    queryFn: () => contractService.getCheckoutContext(contractId),
    staleTime: 0,
    retry: 1,
  });
  const summary = data ? normalizeCheckoutContext(data) : null;
  const { data: gym } = useQuery<any>({
    queryKey: ["gym", summary?.gymId],
    queryFn: () => gymService.getGym(summary!.gymId!),
    enabled: !!summary?.gymId,
  });
  if (!summary) return null;
  const rows: [string, string][] = [["Gói", summary.packageName]];
  if (summary.amount != null) rows.push(["Số tiền thanh toán", formatVND(summary.amount)]);
  if (summary.gymId && gym?.name) rows.push(["Phòng gym", String(gym.name)]);
  if (summary.paymentDueLabel) rows.push(["Hạn thanh toán", summary.paymentDueLabel]);
  return (
    <div className="bg-zinc-800/40 border border-zinc-700/40 rounded-xl p-4 space-y-2">
      <h4 className="text-sm font-semibold text-zinc-400">Trước khi thanh toán</h4>
      <dl className="space-y-1.5">
        {rows.map(([label, value]) => (
          <div key={label} className="flex items-start justify-between gap-3 text-xs">
            <dt className="text-zinc-500 shrink-0">{label}</dt>
            <dd className="text-zinc-200 font-medium text-right break-words min-w-0">{value}</dd>
          </div>
        ))}
      </dl>
      {summary.warnings.map((w) => (
        <p
          key={w}
          className="text-xs text-amber-500 bg-amber-500/10 border border-amber-500/20 rounded-lg px-3 py-2 leading-snug"
        >
          {w}
        </p>
      ))}
    </div>
  );
}

function partyName(p?: ContractPartyProfile | null, fallback?: string) {
  const name = fullName(p);
  return name || p?.email || fallback || "—";
}

function partyInitials(p?: ContractPartyProfile | null) {
  const letters = `${p?.firstName?.[0] ?? ""}${p?.lastName?.[0] ?? ""}`.trim();
  return (letters || p?.email?.[0] || "?").toUpperCase();
}

const SESSION_MODE_LABEL: Record<string, string> = {
  ONLINE: "Trực tuyến",
  OFFLINE: "Trực tiếp",
  HYBRID: "Kết hợp",
};

/** Contract-terminate 409 meaning "the no-fee exit you were shown no longer applies". */
function isPtRestrictionLifted(err: any): boolean {
  if (err?.response?.status !== 409) return false;
  const d = err?.response?.data;
  return [d?.code, d?.errorCode, d?.error, d?.error?.code].includes("PT_RESTRICTION_LIFTED");
}

export function ContractPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [activeTab, setActiveTab] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [cancelReason, setCancelReason] = useState("");
  const [showCancelDialog, setShowCancelDialog] = useState(false);
  // Set when the server says the no-fee exit the client was shown no longer applies (409). The
  // dialog then shows the ordinary terms and needs a fresh, explicit confirmation.
  const [termsChanged, setTermsChanged] = useState(false);
  useEffect(() => {
    if (!showCancelDialog) setTermsChanged(false);
  }, [showCancelDialog]);
  const [copiedId, setCopiedId] = useState(false);
  // The contract awaiting a gateway choice; null while the picker is closed.
  const [payTarget, setPayTarget] = useState<Contract | null>(null);

  // The contract id is the reference number a client has to quote when reporting a problem,
  // so it needs to leave the page intact — no hand-transcribing a UUID.
  const copyContractId = async (id: string) => {
    try {
      await navigator.clipboard.writeText(id);
      setCopiedId(true);
      toast.success("Đã sao chép mã hợp đồng");
      setTimeout(() => setCopiedId(false), 2000);
    } catch {
      toast.error("Không sao chép được — hãy tự chọn và sao chép mã");
    }
  };

  const { data: contracts = [], isLoading } = useQuery({
    queryKey: ["client-contracts", activeTab],
    queryFn: () => contractService.getByClient(activeTab || undefined),
  });

  const cancelMutation = useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string }) =>
      contractService.cancelContract(id, reason),
    onSuccess: () => {
      toast.success("Đã hủy hợp đồng");
      setShowCancelDialog(false);
      setCancelReason("");
      queryClient.invalidateQueries({ queryKey: ["client-contracts"] });
    },
    onError: (err: any) => {
      toast.error(err?.response?.data?.error || "Không hủy được hợp đồng");
    },
  });

  // ACTIVE contracts have real money already split into PT/gym/platform pending buckets —
  // cancelMutation above (a plain status flip) must never be used here. This settles
  // everyone per money-flow.md §3.3: client gets 90% of the unused value back, the rest is
  // the cancellation penalty.
  const terminateMutation = useMutation({
    mutationFn: ({ id, expectNoPenalty }: { id: string; expectNoPenalty: boolean }) =>
      contractService.terminateContract(id, "CLIENT_CANCELLED", { expectNoPenalty }),
    onSuccess: (result: any) => {
      const refund = Number(result?.settlement?.refund ?? 0);
      const noFee = result?.exitWithoutPenalty === true;
      toast.success(
        refund > 0
          ? noFee
            ? `Đã kết thúc hợp đồng — hoàn ${formatVND(refund)} vào ví của bạn, không mất phí`
            : `Đã hủy hợp đồng — hoàn ${formatVND(refund)} vào ví của bạn`
          : noFee
            ? "Đã kết thúc hợp đồng"
            : "Đã hủy hợp đồng",
      );
      setShowCancelDialog(false);
      queryClient.invalidateQueries({ queryKey: ["client-contracts"] });
    },
    onError: (err: any, vars) => {
      if (isPtRestrictionLifted(err)) {
        // Not a failure: the trainer is operating again, so the no-fee terms the client saw are
        // gone. Keep the dialog open on the new terms; nothing was cancelled.
        const body = err?.response?.data;
        const preview = body?.data?.preview ?? body?.preview ?? body?.data ?? null;
        const key = ["contract-money-breakdown", vars.id];
        if (preview && typeof preview === "object" && preview.refundIfCancelledNow !== undefined) {
          queryClient.setQueryData(key, (old: any) => ({
            ...(old ?? {}),
            ...preview,
            canExitWithoutPenalty: false,
          }));
        } else {
          queryClient.invalidateQueries({ queryKey: key });
        }
        setTermsChanged(true);
        return;
      }
      toast.error(err?.response?.data?.error || "Không hủy được hợp đồng");
    },
  });

  /**
   * Pay a PENDING_PAYMENT contract at the gateway the client picked.
   *
   * The response is a redirect, not a completed payment — the contract activates only once
   * the gateway's signed webhook reaches payment-service. Showing success here would be
   * taking the browser's word for whether money moved.
   */
  const payMutation = useMutation({
    mutationFn: ({ id, provider }: { id: string; provider: string }) =>
      contractService.pay(id, provider),
    onSuccess: (result: any) => {
      const url = result?.payment?.redirectUrl;
      if (url) {
        // The result is confirmed against the server, never inferred from the return URL.
        openPaymentGateway(url);
        return;
      }
      setPayTarget(null);
      toast.error(
        result?.payment?.failureReason ||
          "Cổng thanh toán không trả về liên kết — thử lại hoặc chọn cổng khác",
      );
      queryClient.invalidateQueries({ queryKey: ["client-contracts"] });
    },
    onError: (err: any) => {
      toast.error(apiErrorMessage(err, "Không tạo được giao dịch"));
    },
  });

  const selected = contracts.find((c: Contract) => c.id === selectedId);

  // staleTime 0: every time the dialog opens the figures are re-read from the server, and the
  // dialog hides whatever is cached until that fetch lands (see `breakdownReady`).
  const {
    data: breakdown,
    isFetching: breakdownFetching,
    isError: breakdownError,
  } = useQuery({
    queryKey: ["contract-money-breakdown", selectedId],
    queryFn: () => contractService.getMoneyBreakdown(selectedId!),
    enabled: showCancelDialog && !!selectedId && selected?.status === "ACTIVE",
    staleTime: 0,
  });
  // After a 409 the dialog may only show terms that really are the ordinary ones.
  const termsStillNoFee = termsChanged && breakdown?.canExitWithoutPenalty === true;
  const breakdownReady = !!breakdown && !breakdownFetching && !termsStillNoFee;
  // The no-fee exit is offered only while the server says so, and never again once a 409 told us
  // it is gone for this dialog.
  const noFeeExit = breakdownReady && breakdown.canExitWithoutPenalty === true && !termsChanged;
  const unresolvedSessions = Number(breakdown?.unresolvedSessions ?? 0) || 0;
  const unresolvedAmount =
    breakdown?.unresolvedAmountHeld != null && Number.isFinite(Number(breakdown.unresolvedAmountHeld))
      ? Number(breakdown.unresolvedAmountHeld)
      : 0;

  // Vòng 4 / Phase E2 — the client's own right to terminate after a 3rd confirmed PT no-show.
  // Never automatic: this only ever shows a banner with a choice, never terminates on its own.
  // The contract LIST (getByClient) has no per-session data — fetch the detail (which does)
  // only for the selected ACTIVE contract, same lazy-load shape as `breakdown` above.
  const { data: contractDetail } = useQuery({
    queryKey: ["contract-detail", selectedId],
    queryFn: () => contractService.getById(selectedId!),
    enabled: !!selectedId && selected?.status === "ACTIVE",
  });
  const ptNoShowCount = (contractDetail?.sessions ?? []).filter((s: any) => s.ptAtFault).length;
  const repeatedNoShowEligible = ptNoShowCount >= 3;
  const [continuedPastNoShowWarning, setContinuedPastNoShowWarning] = useState(false);

  // Re-show the banner every time a different contract is selected — "continue" only ever
  // dismisses it for THIS viewing, never records a permanent "stop asking".
  useEffect(() => {
    setContinuedPastNoShowWarning(false);
  }, [selectedId]);

  const terminateForRepeatedNoShowMutation = useMutation({
    mutationFn: (id: string) => contractService.terminateContract(id, "PT_REPEATED_NO_SHOW"),
    onSuccess: (result: any) => {
      const refund = Number(result?.settlement?.refund ?? 0);
      toast.success(
        refund > 0
          ? `Đã chấm dứt hợp đồng — hoàn ${formatVND(refund)} (100% giá trị chưa dùng) vào ví của bạn`
          : "Đã chấm dứt hợp đồng",
      );
      queryClient.invalidateQueries({ queryKey: ["client-contracts"] });
    },
    onError: (err: any) => {
      toast.error(err?.response?.data?.error || "Không thể chấm dứt hợp đồng");
    },
  });

  if (isLoading) {
    return (
      <div className="flex h-64 items-center justify-center">
        <Loader2 className="w-8 h-8 text-green-500 animate-spin" />
      </div>
    );
  }

  return (
    <div className="p-4 md:p-6 max-w-7xl mx-auto space-y-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-zinc-100 flex items-center gap-2 text-xl font-bold">
            <FileText className="w-5 h-5 text-green-400" /> Hợp đồng của tôi
          </h1>
          <p className="text-zinc-500 text-sm mt-0.5">
            Các hợp đồng huấn luyện và gói dịch vụ của bạn
          </p>
        </div>
        <button
          onClick={() => navigate("/client/coaches")}
          className="flex shrink-0 items-center gap-2 whitespace-nowrap bg-green-500 hover:bg-green-400 text-black px-4 py-2.5 rounded-xl text-sm font-bold transition-all shadow-lg shadow-green-500/25"
        >
          Tìm huấn luyện viên
        </button>
      </div>

      {/* Tabs */}
      <div className="flex gap-2 overflow-x-auto g-scroll-x pb-1">
        {tabs.map((t) => (
          <button
            key={t.value}
            onClick={() => {
              setActiveTab(t.value);
              setSelectedId(null);
            }}
            className={`px-3 py-1.5 rounded-full text-xs font-semibold whitespace-nowrap transition-all border ${activeTab === t.value ? "bg-green-500 text-black border-green-500" : "bg-zinc-900 border-zinc-700/60 text-zinc-400 hover:border-green-500/40"}`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {contracts.length === 0 ? (
        <div className="bg-zinc-900 rounded-2xl border border-zinc-800/60 p-20 text-center">
          <FileText className="w-12 h-12 text-zinc-800 mx-auto mb-4" />
          <h3 className="text-zinc-200 font-bold mb-1">Chưa có hợp đồng</h3>
          <p className="text-sm text-zinc-500 max-w-xs mx-auto mb-6">
            Hãy xem các huấn luyện viên để bắt đầu tập cùng HLV!
          </p>
          <button
            onClick={() => navigate("/client/coaches")}
            className="whitespace-nowrap px-6 py-2.5 bg-green-500 hover:bg-green-400 text-black text-sm font-bold rounded-xl transition-all shadow-lg shadow-green-500/20"
          >
            Tìm huấn luyện viên
          </button>
        </div>
      ) : (
        <div className="flex flex-col lg:flex-row gap-4">
          {/* Contract list */}
          <div
            className={`space-y-2 ${selectedId ? "lg:w-80 flex-shrink-0" : "flex-1"}`}
          >
            {contracts.map((c: Contract) => {
              const cfg = statusConfig[c.status];
              return (
                <button
                  key={c.id}
                  onClick={() =>
                    setSelectedId(selectedId === c.id ? null : c.id)
                  }
                  className={`w-full text-left p-4 rounded-xl border-2 transition-all ${selectedId === c.id ? "border-green-500 bg-green-500/8" : "border-zinc-800/60 bg-zinc-900 hover:border-zinc-700"}`}
                >
                  <div className="flex items-start justify-between mb-2">
                    <span className="text-sm font-bold text-zinc-200">
                      {c.packageName}
                    </span>
                    <span
                      className={`text-xs font-semibold px-2 py-0.5 rounded-full border ${cfg.color}`}
                    >
                      <span
                        className={`inline-block w-1.5 h-1.5 rounded-full mr-1 ${cfg.dot}`}
                      />
                      {cfg.label}
                    </span>
                  </div>
                  <div className="text-xs text-zinc-500">
                    {c.packageType === "PER_SESSION"
                      ? "Theo buổi"
                      : "Theo gói"}
                  </div>
                  <div className="flex justify-between items-center mt-2">
                    <span className="text-xs text-zinc-600">
                      {contractDateRange(c.startDate, c.endDate, formatDate)}
                    </span>
                    <span className="text-xs font-bold text-green-400">
                      {isSessionless(c) ? "Dịch vụ 1-1" : `${sessionsLabel(c)} buổi`}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>

          {/* Contract detail */}
          {selected && (
            <div className="flex-1 space-y-4">
              <div className="bg-zinc-900 rounded-xl border border-zinc-800/60 p-5">
                <div className="flex items-start justify-between mb-4">
                  <div>
                    <h2 className="text-zinc-100 text-lg font-bold">
                      {selected.packageName}
                    </h2>
                    <span
                      className={`inline-flex items-center gap-1.5 text-xs px-2.5 py-1 rounded-full font-semibold border mt-1 ${statusConfig[selected.status].color}`}
                    >
                      <span
                        className={`w-1.5 h-1.5 rounded-full ${statusConfig[selected.status].dot}`}
                      />
                      {statusConfig[selected.status].label}
                    </span>
                  </div>
                  <div className="flex items-start gap-3">
                    <div className="text-lg font-bold text-green-400">
                      {formatPrice(selected.price)}
                    </div>
                    <button
                      type="button"
                      onClick={() => setSelectedId(null)}
                      className="p-1.5 rounded-lg text-zinc-500 hover:text-zinc-200 hover:bg-zinc-800 transition-colors flex-shrink-0"
                      aria-label="Đóng"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                </div>

                {/* The trainer is temporarily restricted: one neutral line, nothing else changes. */}
                {selected.effectiveStatus === "PAUSED_BY_ADMIN" && (
                  <div
                    data-testid="contract-paused-notice"
                    className="bg-amber-500/10 border border-amber-500/30 rounded-xl p-3 mb-3 flex items-start gap-2"
                  >
                    <AlertCircle className="w-4 h-4 text-amber-400 flex-shrink-0 mt-0.5" />
                    <p className="text-sm text-amber-200">
                      Hợp đồng đang tạm dừng trong lúc huấn luyện viên tạm ngưng hoạt động. Buổi
                      tập và thời hạn của bạn được giữ nguyên.
                    </p>
                  </div>
                )}

                {/* Vòng 4 / Phase E2 — a RIGHT the client exercises, never an automatic
                    termination: shown as an explicit two-button choice every time this
                    contract is opened while eligible, until the client actually acts on it. */}
                {repeatedNoShowEligible && !continuedPastNoShowWarning && (
                  <div
                    data-testid="pt-repeated-no-show-banner"
                    data-pt-no-show-count={ptNoShowCount}
                    className="bg-amber-500/10 border border-amber-500/30 rounded-xl p-4 mb-3 space-y-2"
                  >
                    <div className="flex items-start gap-2">
                      <AlertCircle className="w-4 h-4 text-amber-400 flex-shrink-0 mt-0.5" />
                      <p className="text-sm text-amber-200">
                        Huấn luyện viên đã vắng mặt <strong>{ptNoShowCount} lần</strong> được xác
                        nhận ở hợp đồng này. Bạn có quyền chấm dứt hợp đồng ngay và nhận lại{" "}
                        <strong>100% giá trị chưa dùng</strong>, hoặc tiếp tục hợp đồng như bình
                        thường — tuỳ bạn chọn, hệ thống không tự động chấm dứt.
                      </p>
                    </div>
                    <div className="flex gap-2 justify-end">
                      <button
                        type="button"
                        data-testid="pt-repeated-no-show-continue-button"
                        onClick={() => setContinuedPastNoShowWarning(true)}
                        className="px-3 py-1.5 text-xs font-semibold text-zinc-300 hover:text-zinc-100 border border-zinc-700/60 rounded-lg hover:bg-zinc-800 transition-colors"
                      >
                        Tiếp tục
                      </button>
                      <button
                        type="button"
                        data-testid="pt-repeated-no-show-terminate-button"
                        onClick={() => terminateForRepeatedNoShowMutation.mutate(selected.id)}
                        disabled={terminateForRepeatedNoShowMutation.isPending}
                        className="px-3 py-1.5 text-xs font-bold text-white bg-red-500 hover:bg-red-400 disabled:bg-zinc-700 disabled:text-zinc-500 rounded-lg transition-colors flex items-center gap-1.5"
                      >
                        {terminateForRepeatedNoShowMutation.isPending && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                        Chấm dứt hợp đồng
                      </button>
                    </div>
                  </div>
                )}

                {/* Who + which contract — everything a support ticket or dispute has to
                    reference. Without this the client can only point at "my contract". */}
                <div className="grid gap-3 sm:grid-cols-2 mb-3">
                  <div className="bg-zinc-800/50 rounded-lg p-3">
                    <div className="text-xs text-zinc-500 mb-2 flex items-center gap-1.5">
                      <User className="w-3.5 h-3.5" /> Huấn luyện viên
                    </div>
                    <div className="flex items-center gap-3">
                      {selected.ptProfile?.photoUrl ? (
                        <img
                          src={selected.ptProfile.photoUrl}
                          alt=""
                          className="w-10 h-10 rounded-full object-cover flex-shrink-0"
                        />
                      ) : (
                        <div className="w-10 h-10 rounded-full bg-green-500/15 border border-green-500/25 text-green-400 text-sm font-bold flex items-center justify-center flex-shrink-0">
                          {partyInitials(selected.ptProfile)}
                        </div>
                      )}
                      <div className="min-w-0">
                        <div className="text-sm font-bold text-zinc-200 truncate">
                          {partyName(selected.ptProfile, "Huấn luyện viên")}
                        </div>
                        {/* LEAK-01: the trainer's e-mail and user id are not for the client to read; the name is. */}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => navigate("/client/chat")}
                      className="mt-3 w-full flex items-center justify-center gap-1.5 py-1.5 rounded-lg border border-zinc-700/60 text-zinc-300 text-xs font-semibold hover:bg-zinc-800 transition-colors"
                    >
                      <MessageSquare className="w-3.5 h-3.5" /> Nhắn tin cho HLV
                    </button>
                  </div>

                  <div className="bg-zinc-800/50 rounded-lg p-3 space-y-2">
                    <div>
                      <div className="text-xs text-zinc-500 mb-1 flex items-center gap-1.5">
                        <Hash className="w-3.5 h-3.5" /> Mã hợp đồng
                      </div>
                      <div className="flex items-center gap-2">
                        <code className="flex-1 min-w-0 text-[11px] font-mono text-zinc-300 break-all select-all">
                          {selected.id}
                        </code>
                        <button
                          type="button"
                          onClick={() => copyContractId(selected.id)}
                          className="p-1.5 rounded-lg text-zinc-500 hover:text-green-400 hover:bg-zinc-800 transition-colors flex-shrink-0"
                          aria-label="Sao chép mã hợp đồng"
                        >
                          {copiedId ? (
                            <Check className="w-3.5 h-3.5 text-green-400" />
                          ) : (
                            <Copy className="w-3.5 h-3.5" />
                          )}
                        </button>
                      </div>
                    </div>
                    <div className="grid grid-cols-2 gap-2 pt-1 border-t border-zinc-700/40">
                      <div>
                        <div className="text-[11px] text-zinc-500">Ngày tạo</div>
                        <div className="text-xs text-zinc-300">
                          {formatDateTime(selected.createdAt)}
                        </div>
                      </div>
                      <div>
                        <div className="text-[11px] text-zinc-500">Loại</div>
                        <div className="text-xs text-zinc-300">
                          {selected.packageType === "PER_SESSION"
                            ? "Theo buổi"
                            : "Theo gói"}
                          {selected.sessionMode
                            ? ` · ${SESSION_MODE_LABEL[selected.sessionMode] ?? selected.sessionMode}`
                            : ""}
                        </div>
                      </div>
                    </div>
                    {isIndependentVenue(selected.sessionMode, selected.gymId) && (
                      <p
                        className="rounded-lg border border-amber-500/20 bg-amber-500/10 px-2.5 py-2 text-xs leading-snug text-amber-500"
                        data-testid="contract-independent-venue-note"
                      >
                        {INDEPENDENT_VENUE_NOTE}
                      </p>
                    )}
                    <p className="text-[11px] text-zinc-600 leading-snug">
                      Hãy cung cấp mã hợp đồng này khi báo cáo sự cố — mã xác định hợp đồng, hai bên và mọi buổi tập thuộc hợp đồng.
                    </p>
                  </div>
                </div>

                {/* Key metrics */}
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                  <div className="bg-zinc-800/50 rounded-lg p-3">
                    <div className="text-xs text-zinc-500 mb-1">Ngày bắt đầu</div>
                    <div className="text-sm font-bold text-zinc-200">
                      {formatDate(selected.startDate)}
                    </div>
                  </div>
                  <div className="bg-zinc-800/50 rounded-lg p-3">
                    <div className="text-xs text-zinc-500 mb-1">Ngày kết thúc</div>
                    <div className="text-sm font-bold text-zinc-200">
                      {formatDate(selected.endDate)}
                    </div>
                  </div>
                  <div className="bg-zinc-800/50 rounded-lg p-3 col-span-2 sm:col-span-1">
                    <div className="text-xs text-zinc-500 mb-1">Số buổi</div>
                    <div className="flex items-end gap-1">
                      {isSessionless(selected) ? (
                        <span className="text-sm font-bold text-zinc-100">Không tính theo buổi</span>
                      ) : (
                        <>
                          <span className="text-lg font-bold text-zinc-100">
                            {selected.usedSessions + (selected.compensatedSessions ?? 0)}
                          </span>
                          <span className="text-sm text-zinc-500 mb-0.5">
                            / {selected.totalSessions}
                          </span>
                        </>
                      )}
                    </div>
                    {!isSessionless(selected) && (
                      <div className="h-1.5 bg-zinc-800 rounded-full mt-1 overflow-hidden">
                        <div
                          className="h-full bg-green-500 rounded-full transition-all"
                          style={{ width: `${sessionsPercent(selected)}%` }}
                        />
                      </div>
                    )}
                  </div>
                </div>

                {selected.clientMessage && (
                  <div className="mt-4 bg-zinc-800/30 rounded-lg p-3">
                    <div className="text-xs text-zinc-500 mb-1">
                      Lời nhắn của bạn
                    </div>
                    <p className="text-sm text-zinc-400">
                      {selected.clientMessage}
                    </p>
                  </div>
                )}

                {selected.rejectionReason && (
                  <div className="mt-4 bg-red-500/5 border border-red-500/20 rounded-lg p-3">
                    <div className="text-xs text-red-400 mb-1">
                      Lý do từ chối
                    </div>
                    <p className="text-sm text-zinc-400">
                      {selected.rejectionReason}
                    </p>
                  </div>
                )}

                {selected.cancellationReason && (
                  <div className="mt-4 bg-red-500/5 border border-red-500/20 rounded-lg p-3">
                    <div className="text-xs text-red-400 mb-1">
                      Lý do hủy
                    </div>
                    <p className="text-sm text-zinc-400">
                      {selected.cancellationReason}
                    </p>
                  </div>
                )}
              </div>

              {/* Terms */}
              <div className="bg-zinc-800/40 border border-zinc-700/40 rounded-xl p-4">
                <h4 className="text-sm font-semibold text-zinc-400 mb-2 flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 text-zinc-500" /> Điều khoản
                </h4>
                <ul className="space-y-1 text-xs text-zinc-600">
                  <li>
                    • Buổi tập phải được đặt trước ít nhất 24 giờ
                  </li>
                  <li>
                    • Hủy buổi đã xác nhận sẽ mất 1 buổi trong hợp đồng (PT vẫn được tính buổi). Nếu cần đổi giờ, hãy dùng Dời lịch — miễn phí khi PT đồng ý.
                  </li>
                  <li>
                    • Hợp đồng tự hết hạn vào ngày kết thúc. Các buổi chưa dùng sẽ không được bảo lưu.
                  </li>
                </ul>
              </div>

              {selected.status === "PENDING_PAYMENT" && <CheckoutSummary contractId={selected.id} />}

              {/* Hợp đồng gắn chi nhánh gym: ngày hết hạn gói hội viên + "Gia hạn gói hội viên" (chỉ hợp đồng còn sống). */}
              {(selected as any).gymId && ["ACTIVE", "PENDING_PAYMENT", "PENDING_REVIEW"].includes(selected.status) && (
                <ContractMembershipRenewal
                  gymId={(selected as any).gymId}
                  contractEndIso={selected.endDate ?? null}
                  validityDays={(selected as any).validityDays ?? null}
                />
              )}

              {/* Actions */}
              <div className="flex flex-wrap gap-2">
                {selected.status === "PENDING_PAYMENT" && (
                  <button
                    onClick={() => setPayTarget(selected)}
                    disabled={payMutation.isPending}
                    className="flex items-center gap-2 bg-orange-500 hover:bg-orange-400 disabled:opacity-60 text-black px-4 py-2.5 rounded-xl text-sm font-bold transition-all shadow-lg shadow-orange-500/20"
                  >
                    {payMutation.isPending ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : null}
                    Thanh toán ngay ({formatPrice(selected.price)})
                  </button>
                )}
                {selected.status === "ACTIVE" && (
                  <button
                    onClick={() => navigate("/client/booking")}
                    className="flex items-center gap-2 bg-green-500 hover:bg-green-400 text-black px-4 py-2.5 rounded-xl text-sm font-bold transition-all shadow-lg shadow-green-500/20"
                  >
                    <Calendar className="w-4 h-4" /> Đặt buổi tập
                  </button>
                )}
                {(selected.status === "ACTIVE" ||
                  selected.status === "PENDING_REVIEW" ||
                  selected.status === "PENDING_PAYMENT") && (
                  <button
                    onClick={() => setShowCancelDialog(true)}
                    className="flex items-center gap-2 border border-red-500/30 text-red-400 hover:bg-red-500/10 px-4 py-2.5 rounded-xl text-sm font-medium transition-colors"
                  >
                    <XCircle className="w-4 h-4" />
                    {selected.status === "PENDING_REVIEW"
                      ? "Rút yêu cầu"
                      : "Hủy hợp đồng"}
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {payTarget && (
        <PaymentMethodDialog
          amount={Number(payTarget.price ?? 0)}
          isSubmitting={payMutation.isPending}
          onClose={() => setPayTarget(null)}
          onConfirm={(provider) => payMutation.mutate({ id: payTarget.id, provider })}
        />
      )}

      {/* Cancel Dialog */}
      <Modal
        open={!!(showCancelDialog && selected)}
        onClose={() => setShowCancelDialog(false)}
        closeOnBackdrop={false}
        data-testid="contract-cancel-modal"
      >
        {showCancelDialog && selected && (
          <div className="bg-zinc-900 border border-zinc-700/60 rounded-2xl w-full max-w-md max-h-[90dvh] overflow-y-auto shadow-2xl">
            <div className="p-5 border-b border-zinc-800/60">
              <ModalTitle className="text-zinc-100 font-bold">
                {selected.status === "PENDING_REVIEW"
                  ? "Rút yêu cầu"
                  : "Hủy hợp đồng"}
              </ModalTitle>
            </div>
            <div className="p-5 space-y-4">
              {selected.status === "ACTIVE" ? (
                <>
                  {!breakdownReady ? (
                    (breakdownError || termsStillNoFee) && !breakdownFetching ? (
                      <p className="text-sm text-zinc-400">
                        Không tải được số tiền hoàn. Vui lòng đóng hộp thoại và thử lại.
                      </p>
                    ) : (
                      <div className="flex justify-center py-3">
                        <Loader2 className="w-4 h-4 text-zinc-500 animate-spin" />
                      </div>
                    )
                  ) : (
                    <>
                      {termsChanged && (
                        <div
                          data-testid="cancel-terms-changed"
                          className="bg-amber-500/10 border border-amber-500/30 rounded-xl p-3 flex items-start gap-2"
                        >
                          <AlertCircle className="w-4 h-4 text-amber-400 flex-shrink-0 mt-0.5" />
                          <p className="text-sm text-amber-200">
                            Huấn luyện viên đã hoạt động trở lại nên điều kiện kết thúc không mất
                            phí trước đó không còn áp dụng. Vui lòng xác nhận lại nếu bạn vẫn muốn
                            hủy.
                          </p>
                        </div>
                      )}
                      {noFeeExit ? (
                        <p data-testid="cancel-no-fee-intro" className="text-sm text-zinc-400">
                          Huấn luyện viên của bạn đang tạm ngưng hoạt động. Nếu kết thúc hợp đồng
                          bây giờ, bạn được hoàn toàn bộ giá trị các buổi chưa tập vào ví và không
                          mất phí.
                        </p>
                      ) : (
                        <p className="text-sm text-zinc-400">
                          Hợp đồng đã thanh toán và đang hoạt động. Hủy sẽ áp dụng phí hủy 10% trên
                          phần chưa dùng — bạn nhận lại phần còn lại vào ví.
                        </p>
                      )}
                      <div className="bg-zinc-800/50 rounded-lg p-3 space-y-1 text-xs">
                        <div className="flex justify-between gap-3">
                          <span className="text-zinc-500">Giá hợp đồng</span>
                          <span>{formatVND(Number(breakdown.price))}</span>
                        </div>
                        <div className="flex justify-between gap-3">
                          <span className="text-zinc-500">Đã dùng</span>
                          <span>{Number(breakdown.usedSessions) + Number(breakdown.compensatedSessions ?? 0)}/{breakdown.totalSessions} buổi</span>
                        </div>
                        {!noFeeExit && (
                          <div className="flex justify-between gap-3">
                            <span className="text-zinc-500">Giá trị chưa dùng</span>
                            <span>{formatVND(Number(breakdown.remaining))}</span>
                          </div>
                        )}
                        {noFeeExit && unresolvedSessions > 0 && unresolvedAmount > 0 && (
                          <div className="flex justify-between gap-3">
                            <span className="text-zinc-500">Đang chờ xác nhận hoặc xem xét</span>
                            <span>{formatVND(unresolvedAmount)}</span>
                          </div>
                        )}
                        <div className="flex justify-between gap-3 text-green-400 font-bold pt-1 border-t border-zinc-700/50">
                          <span>{noFeeExit ? "Hoàn về ví (không mất phí)" : "Hoàn về ví (90%)"}</span>
                          <span>{formatVND(Number(breakdown.refundIfCancelledNow))}</span>
                        </div>
                      </div>
                      {noFeeExit && unresolvedSessions > 0 && (
                        <p data-testid="cancel-unresolved-note" className="text-xs text-zinc-400">
                          Có {unresolvedSessions} buổi huấn luyện viên đã báo là đã dạy nhưng đang
                          chờ bạn xác nhận hoặc chờ xem xét. Giá trị các buổi này chưa nằm trong số
                          tiền hoàn ở trên; chúng sẽ được xử lý sau khi bạn xác nhận hoặc buổi đó
                          được xem xét xong.
                        </p>
                      )}
                    </>
                  )}
                </>
              ) : (
                <>
                  <p className="text-sm text-zinc-400">
                    {selected.status === "PENDING_REVIEW"
                      ? "Bạn có chắc muốn rút yêu cầu huấn luyện này không?"
                      : "Bạn có chắc muốn hủy hợp đồng này không? Thao tác này không thể hoàn tác."}
                  </p>
                  <div>
                    <label className="text-xs font-semibold text-zinc-400 mb-1.5 block">
                      Lý do
                    </label>
                    <textarea
                      value={cancelReason}
                      onChange={(e) => setCancelReason(e.target.value)}
                      rows={3}
                      placeholder="Vui lòng nhập lý do..."
                      className="w-full px-3 py-2 bg-zinc-800 border border-zinc-700/60 rounded-lg text-sm text-zinc-200 placeholder-zinc-600 outline-none focus:border-red-500/50 resize-none"
                    />
                  </div>
                </>
              )}
            </div>
            <div className="p-5 border-t border-zinc-800/60 flex gap-3">
              <button
                type="button"
                onClick={() => {
                  setShowCancelDialog(false);
                  setCancelReason("");
                }}
                className="min-h-10 flex-1 py-2.5 border border-zinc-700/60 text-zinc-300 text-sm font-semibold rounded-lg hover:bg-zinc-800 transition-colors"
              >
                Giữ lại
 </button>
              {selected.status === "ACTIVE" ? (
                <button
                  type="button"
                  onClick={() =>
                    terminateMutation.mutate({ id: selected.id, expectNoPenalty: noFeeExit })
                  }
                  disabled={terminateMutation.isPending || !breakdownReady}
                  className="min-h-10 flex-1 py-2.5 bg-red-500 hover:bg-red-400 disabled:bg-zinc-700 disabled:text-zinc-500 text-white text-sm font-bold rounded-lg transition-all flex items-center justify-center gap-2"
                >
                  {terminateMutation.isPending ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : null}
                  {termsChanged ? "Vẫn hủy hợp đồng" : noFeeExit ? "Xác nhận kết thúc" : "Xác nhận hủy"}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() =>
                    cancelMutation.mutate({
                      id: selected.id,
                      reason: cancelReason,
                    })
                  }
                  disabled={!cancelReason.trim() || cancelMutation.isPending}
                  className="min-h-10 flex-1 py-2.5 bg-red-500 hover:bg-red-400 disabled:bg-zinc-700 disabled:text-zinc-500 text-white text-sm font-bold rounded-lg transition-all flex items-center justify-center gap-2"
                >
                  {cancelMutation.isPending ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : null}
                  {selected.status === "PENDING_REVIEW" ? "Rút yêu cầu" : "Hủy hợp đồng"}
                </button>
              )}
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
