import { useEffect, useState } from "react";
import { useSearchParams } from "react-router";
import { BarbellIcon as Dumbbell, CircleNotchIcon as Loader2, CheckCircleIcon as CheckCircle, ClockIcon as Clock, XCircleIcon as XCircle, WarningIcon as AlertTriangle, QrCodeIcon as QrCode } from "@phosphor-icons/react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { gymService } from "../../services/api";
import { openPaymentGateway } from "../../services/paymentGateway";
import { toast } from "sonner";
import type { GymComplaint, GymMembershipContract, GymMembershipContractStatus } from "../../types";
import { formatVND } from "../../utils/currency";
import { CheckinScanModal } from "../../components/gym/CheckinScanModal";
import { PaymentMethodDialog } from "../../components/payment/PaymentMethodDialog";
import { ComplaintCard, ReportIssueDialog } from "../../components/gym/ReportIssueDialog";
import { apiErrorMessage } from "../../utils/apiErrorMessage";
import { ConfirmDialog } from "../../components/ui/ConfirmDialog";
import { WarningCircleIcon } from "@phosphor-icons/react";

/** GYM_MANAGEMENT master spec, Phase 5 — same 30-day window as the server-side guard
 * (complaintService.submitAsMember); purely a client-side hint so the button isn't shown
 * where it would just 403 — the server remains the real source of truth. */
function isWithinReportWindow(endDate?: string | null): boolean {
  if (!endDate) return false;
  const days = (Date.now() - new Date(endDate).getTime()) / 86_400_000;
  return days <= 30;
}

const STATUS_CONFIG: Record<GymMembershipContractStatus, { label: string; color: string; bg: string; icon: React.ElementType }> = {
  PENDING_PAYMENT: { label: "Chờ thanh toán", color: "text-orange-400", bg: "bg-orange-500/10 border-orange-500/20", icon: Clock },
  ACTIVE:          { label: "Đang hiệu lực", color: "text-green-400",  bg: "bg-green-500/10 border-green-500/20",   icon: CheckCircle },
  EXPIRED:         { label: "Đã hết hạn", color: "text-zinc-400",   bg: "bg-zinc-700/50 border-zinc-700",        icon: AlertTriangle },
  CANCELLED:       { label: "Đã hủy", color: "text-red-400",    bg: "bg-red-500/10 border-red-500/20",       icon: XCircle },
};

function formatDate(d?: string | null) {
  if (!d) return "—";
  return new Date(d).toLocaleDateString("vi-VN", { day: "2-digit", month: "2-digit", year: "numeric" });
}

export function GymMembershipsPage() {
  const queryClient = useQueryClient();
  // The gym shows the QR; the member scans it. One scanner sheet serves every membership.
  const [scanning, setScanning] = useState(false);
  // The membership awaiting a gateway choice; null while the picker is closed.
  const [payTarget, setPayTarget] = useState<GymMembershipContract | null>(null);
  const [reportTarget, setReportTarget] = useState<GymMembershipContract | null>(null);
  // The membership request awaiting a "yes, cancel it" confirmation.
  const [cancelTarget, setCancelTarget] = useState<GymMembershipContract | null>(null);

  const { data: memberships = [], isLoading } = useQuery<GymMembershipContract[]>({
    queryKey: ["client-gym-memberships"],
    queryFn: () => gymService.listMyMemberships(),
  });

  // "Báo cáo của tôi": mọi báo cáo vấn đề của hội viên kèm trạng thái và phản hồi của Gymini. Thông báo "báo cáo đã được xử lý"
  // dẫn tới đây bằng ?report=<id> và mục này cuộn tới đúng báo cáo đó. Server chỉ trả báo cáo của chính người gọi.
  const [searchParams] = useSearchParams();
  const focusReportId = searchParams.get("report");
  const { data: myReports = [] } = useQuery<Array<GymComplaint & { gymName?: string | null }>>({
    queryKey: ["my-complaints"],
    queryFn: () => gymService.listMyComplaints(),
  });
  useEffect(() => {
    if (!focusReportId || myReports.length === 0) return;
    document.getElementById(`complaint-${focusReportId}`)?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [focusReportId, myReports.length]);

  /**
   * Pay at the chosen gateway. The response is a redirect, not a completed payment — the
   * membership activates on the gateway's signed webhook, never on the browser's word.
   */
  const payMutation = useMutation({
    mutationFn: ({ id, provider }: { id: string; provider: string }) =>
      gymService.payMembership(id, provider),
    onSuccess: (result: any) => {
      const url = result?.payment?.redirectUrl;
      if (url) {
        // The membership still activates only on the gateway's signed webhook, never on the browser's word.
        openPaymentGateway(url);
        return;
      }
      setPayTarget(null);
      toast.error(
        result?.payment?.failureReason ||
          "Cổng thanh toán không trả về liên kết — thử lại hoặc chọn cổng khác",
      );
      queryClient.invalidateQueries({ queryKey: ["client-gym-memberships"] });
    },
    onError: (err: any) =>
      toast.error(apiErrorMessage(err, "Không tạo được giao dịch")),
  });

  const cancelMutation = useMutation({
    mutationFn: (id: string) => gymService.cancelMembership(id),
    onSuccess: () => {
      toast.success("Đã hủy gói hội viên");
      queryClient.invalidateQueries({ queryKey: ["client-gym-memberships"] });
    },
    onError: (err: any) => toast.error(apiErrorMessage(err, "Không hủy được gói hội viên")),
  });

  return (
    <div className="p-4 md:p-6 max-w-3xl mx-auto space-y-5">
      <div>
        <h1 className="text-zinc-100 flex items-center gap-2 text-xl font-bold">
          <Dumbbell className="w-5 h-5 text-green-400" /> Hội viên gym của tôi
        </h1>
        <p className="text-zinc-500 text-sm mt-0.5">Theo dõi và quản lý các gói hội viên phòng gym của bạn</p>
      </div>

      {isLoading && (
        <div className="flex items-center justify-center py-20">
          <Loader2 className="w-6 h-6 text-green-500 animate-spin" />
        </div>
      )}

      {!isLoading && memberships.length === 0 && (
        <div className="bg-zinc-900 rounded-2xl border border-zinc-800/60 p-16 text-center">
          <Dumbbell className="w-12 h-12 text-zinc-800 mx-auto mb-4" />
          <h3 className="text-zinc-200 font-bold mb-1">Chưa có gói hội viên</h3>
          <p className="text-sm text-zinc-500">Hãy xem các phòng gym để mua gói hội viên đầu tiên.</p>
        </div>
      )}

      {!isLoading && memberships.length > 0 && (
        <div className="space-y-3">
          {memberships.map((m) => {
            const cfg = STATUS_CONFIG[m.status];
            return (
              <div key={m.id} className="bg-zinc-900 rounded-xl border border-zinc-800/60 p-4">
                <div className="flex items-center justify-between mb-2">
                  <span className={`inline-flex items-center gap-1.5 text-xs px-2.5 py-1 rounded-full font-semibold border ${cfg.bg} ${cfg.color}`}>
                    <cfg.icon className="w-3.5 h-3.5" /> {cfg.label}
                  </span>
                  <span className="text-sm font-bold text-green-400">{formatVND(Number(m.priceAtPurchase))}</span>
                </div>
                {/* N15C-09: which gym this pass is for (several branches / brands can be held at once). */}
                <h3 data-testid="membership-gym-name" className="text-sm font-bold text-zinc-100 break-words">{m.gymName ?? "Phòng gym"}</h3>
                <div className="text-xs text-zinc-500 mt-0.5">
                  {m.startDate ? `${formatDate(m.startDate)} – ${formatDate(m.endDate)}` : `${m.durationDaysSnapshot} ngày`}
                  {m.totalVisits ? ` · ${m.usedVisits}/${m.totalVisits} lượt` : ""}
                </div>
                {m.status === "ACTIVE" && m.memberCode && (
                  <div className="mt-2 text-xs text-zinc-500" data-testid="member-code">
                    Mã hội viên: <span className="font-mono font-bold text-zinc-300 tracking-wider">{`${m.memberCode.slice(0, 4)}-${m.memberCode.slice(4)}`}</span>
                    <span className="text-zinc-600"> · đọc cho lễ tân khi cần check-in hộ</span>
                  </div>
                )}
                {m.status === "ACTIVE" && (
                  <div className="mt-3 flex gap-2">
                    <button
                      type="button"
                      onClick={() => setScanning(true)}
                      className="flex items-center gap-1.5 bg-green-500 hover:bg-green-400 text-black px-3 py-2 rounded-lg text-xs font-bold transition-all"
                    >
                      <QrCode className="w-3.5 h-3.5" /> Quét mã check-in
                    </button>
                    <button
                      type="button"
                      onClick={() => setReportTarget(m)}
                      className="flex items-center gap-1.5 border border-zinc-700 text-zinc-400 hover:text-amber-400 hover:border-amber-500/30 px-3 py-2 rounded-lg text-xs font-medium transition-colors"
                    >
                      <WarningCircleIcon className="w-3.5 h-3.5" /> Báo cáo vấn đề
                    </button>
                  </div>
                )}
                {/* GYM_MANAGEMENT master spec, Phase 5 — same 30-day window the server
                    enforces (complaintService.submitAsMember). */}
                {m.status === "EXPIRED" && isWithinReportWindow(m.endDate) && (
                  <div className="mt-3">
                    <button
                      type="button"
                      onClick={() => setReportTarget(m)}
                      className="flex items-center gap-1.5 border border-zinc-700 text-zinc-400 hover:text-amber-400 hover:border-amber-500/30 px-3 py-2 rounded-lg text-xs font-medium transition-colors"
                    >
                      <WarningCircleIcon className="w-3.5 h-3.5" /> Báo cáo vấn đề
                    </button>
                  </div>
                )}
                {m.status === "PENDING_PAYMENT" && (
                  <div className="flex gap-2 mt-3">
                    <button
                      type="button"
                      onClick={() => setPayTarget(m)}
                      disabled={payMutation.isPending}
                      className="flex items-center gap-1.5 bg-orange-500 hover:bg-orange-400 disabled:opacity-60 text-black px-3 py-2 rounded-lg text-xs font-bold transition-all"
                    >
                      {payMutation.isPending && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                      Thanh toán ngay
                    </button>
                    <button
                      type="button"
                      onClick={() => setCancelTarget(m)}
                      disabled={cancelMutation.isPending}
                      className="flex items-center gap-1.5 border border-red-500/30 text-red-400 hover:bg-red-500/10 px-3 py-2 rounded-lg text-xs font-medium transition-colors"
                    >
                      Hủy gói
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {myReports.length > 0 && (
        <section className="mt-6 space-y-2" aria-label="Báo cáo của tôi" data-testid="my-reports-section">
          <h2 className="text-sm font-bold text-zinc-200">Báo cáo của tôi</h2>
          {myReports.map((c) => (
            <ComplaintCard key={c.id} complaint={c} highlighted={c.id === focusReportId} showGymName />
          ))}
        </section>
      )}

      {scanning && <CheckinScanModal onClose={() => setScanning(false)} />}

      {reportTarget && <ReportIssueDialog gymId={reportTarget.gymId} gymName={reportTarget.gymName} onClose={() => setReportTarget(null)} />}

      <ConfirmDialog
        open={!!cancelTarget}
        onOpenChange={(o) => !o && setCancelTarget(null)}
        title="Hủy yêu cầu mua gói?"
        description="Gói hội viên này chưa thanh toán. Hủy xong bạn cần tạo lại yêu cầu nếu vẫn muốn mua."
        confirmLabel="Xác nhận hủy gói"
        onConfirm={async () => {
          if (cancelTarget) await cancelMutation.mutateAsync(cancelTarget.id).catch(() => undefined);
          setCancelTarget(null);
        }}
      />

      {payTarget && (
        <PaymentMethodDialog
          amount={Number(payTarget.priceAtPurchase)}
          title="Chọn phương thức thanh toán gói tập"
          note="Gói tập chỉ được kích hoạt sau khi cổng xác nhận giao dịch thành công."
          isSubmitting={payMutation.isPending}
          onClose={() => setPayTarget(null)}
          onConfirm={(provider) => payMutation.mutate({ id: payTarget.id, provider })}
        />
      )}

    </div>
  );
}
