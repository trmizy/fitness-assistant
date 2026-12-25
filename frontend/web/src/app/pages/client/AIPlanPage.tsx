import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  CheckIcon as Check,
  CircleNotchIcon as Loader2,
  WarningCircleIcon as AlertCircle,
  ArrowsClockwiseIcon as Refresh,
  ChatCircleDotsIcon as ChatDots,
  LightningIcon as Lightning,
  UsersThreeIcon as UsersThree,
  CalendarCheckIcon as CalendarCheck,
  InfoIcon as Info,
} from "@phosphor-icons/react";
import { useApp } from "../../context/AppContext";
import { PaymentMethodDialog } from "../../components/payment/PaymentMethodDialog";
import { openPaymentGateway } from "../../services/paymentGateway";
import {
  aiPlanKeys,
  aiSubscriptionService,
  type AiPlan,
  type AiPlanOrder,
  type AiTier,
  type MyAiPlan,
  type PaidAiTier,
} from "../../services/aiSubscription";
import { formatVND } from "../../utils/currency";
import { formatDateVi } from "../../utils/contractGymOptions";
import "./AIPlanPage.css";

/**
 * "Gói AI" — the one surface for the AI plans: what is in force, how much of it is used, the plans to
 * choose from, and past purchases. Reached from Settings → AI Coach, from the AI Coach when the allowance
 * runs out, and from the payment result page. Prices and allowances are the server's (ai-service
 * /ai/subscription/*); a purchase only redirects to the gateway — the plan activates when payment-service
 * confirms the money, never on this page's response.
 *
 * The usage meter, plan picker, buy button and FAQ are ported from Lucian UX/UI Prompt (MIT, see
 * AIPlanPage.css for the credit and the token mapping).
 */
export function AIPlanPage() {
  const { user, isPT } = useApp();
  const uid = user?.id;
  const [buying, setBuying] = useState<AiPlan | null>(null);
  const [purchaseError, setPurchaseError] = useState<string | null>(null);

  const mine = useQuery({ queryKey: aiPlanKeys.mine(uid), queryFn: aiSubscriptionService.mine, enabled: !!uid });
  const plans = useQuery({
    queryKey: aiPlanKeys.plans(uid),
    queryFn: aiSubscriptionService.plans,
    enabled: !!uid,
    staleTime: 5 * 60 * 1000,
  });
  const orders = useQuery({ queryKey: aiPlanKeys.orders(uid), queryFn: aiSubscriptionService.orders, enabled: !!uid });

  const purchase = useMutation({
    mutationFn: ({ tier, provider }: { tier: PaidAiTier; provider: string }) => aiSubscriptionService.purchase(tier, provider),
    onSuccess: (result) => {
      const url = result.payment?.redirectUrl;
      if (!url) {
        setPurchaseError("Cổng thanh toán không trả về đường dẫn. Vui lòng thử lại.");
        return;
      }
      openPaymentGateway(url);
    },
    onError: (error: any) => setPurchaseError(purchaseErrorMessage(error)),
  });

  const loading = mine.isLoading || plans.isLoading;
  const failed = mine.isError || plans.isError;

  return (
    <div className="aip p-4 md:p-6 max-w-3xl mx-auto space-y-10" data-testid="ai-plan-page">
      <header className="pt-2 md:pt-4">
        <h1 className="text-3xl md:text-4xl font-bold tracking-tight text-zinc-100 text-balance">Gói AI</h1>
        <p className="mt-3 text-[15px] leading-relaxed text-zinc-400 max-w-[52ch] text-pretty">
          Hỏi AI Coach, tạo giáo án và đọc chỉ số InBody bằng AI. Chọn mức dùng phù hợp với cách bạn tập.
        </p>
      </header>

      {loading && (
        <div className="flex items-center justify-center py-16" role="status" aria-label="Đang tải gói AI">
          <Loader2 className="w-6 h-6 text-green-500 animate-spin" />
        </div>
      )}

      {!loading && failed && (
        <div className="flex flex-col sm:flex-row sm:items-center gap-3 rounded-[20px] border border-red-500/20 bg-red-500/10 p-4">
          <p className="flex items-start gap-2 text-sm text-red-400 flex-1">
            <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
            Không tải được thông tin gói AI. Kiểm tra kết nối rồi thử lại.
          </p>
          <button
            type="button"
            onClick={() => {
              void mine.refetch();
              void plans.refetch();
            }}
            className="inline-flex items-center justify-center gap-1.5 min-h-10 px-4 rounded-full border border-zinc-700 text-sm font-semibold text-zinc-200 hover:bg-zinc-800"
          >
            <Refresh className="w-4 h-4" aria-hidden="true" /> Thử lại
          </button>
        </div>
      )}

      {!loading && !failed && mine.data && plans.data && (
        <>
          <CurrentPlan mine={mine.data} plans={plans.data} />

          <ChoosePlan
            plans={plans.data}
            currentTier={mine.data.tier}
            isPT={isPT}
            busy={purchase.isPending}
            error={purchaseError}
            onBuy={(plan) => {
              setPurchaseError(null);
              setBuying(plan);
            }}
          />

          <PlanFaq />

          <OrderHistory orders={orders.data ?? []} loading={orders.isLoading} />
        </>
      )}

      {buying && (
        <PaymentMethodDialog
          amount={buying.priceVnd}
          title={`Thanh toán ${buying.name}`}
          note="Gói AI chỉ được kích hoạt sau khi cổng xác nhận giao dịch thành công."
          onClose={() => setBuying(null)}
          onConfirm={(provider) => {
            const tier = buying.tier as PaidAiTier;
            setBuying(null);
            purchase.mutate({ tier, provider });
          }}
        />
      )}
    </div>
  );
}

function purchaseErrorMessage(error: any): string {
  const code = error?.response?.data?.error?.code;
  if (code === "AI_SUBSCRIPTION_NOT_ELIGIBLE") return "Gói PT Pro chỉ dành cho huấn luyện viên đã được duyệt.";
  if (code === "AI_SUBSCRIPTION_DOWNGRADE_NOT_ALLOWED")
    return "Bạn đang dùng một gói cao hơn. Có thể mua gói này sau khi gói hiện tại hết hạn.";
  if (code === "PAYMENT_FAILED") return "Không mở được cổng thanh toán. Vui lòng thử lại sau ít phút.";
  if (!error?.response) return "Không kết nối được máy chủ. Kiểm tra mạng rồi thử lại.";
  return "Chưa tạo được giao dịch. Vui lòng thử lại.";
}

const reducedMotion = () =>
  typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

// ── Current plan + usage (port of #472 Storage meter) ──────────────────────────────────────────────────

function CurrentPlan({ mine, plans }: { mine: MyAiPlan; plans: AiPlan[] }) {
  const plan = plans.find((p) => p.tier === mine.tier);
  const u = mine.usage;
  const status = mine.activeOrder?.periodEnd
    ? `Còn hiệu lực đến ${formatDateVi(mine.activeOrder.periodEnd)}`
    : `Lượt dùng làm mới vào ${formatDateVi(u.periodResetsAt)}`;

  const ref = useRef<HTMLDivElement>(null);
  const [inView, setInView] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || reducedMotion() || !("IntersectionObserver" in window)) {
      setInView(true);
      return;
    }
    const io = new IntersectionObserver((es) => {
      if (es.some((e) => e.isIntersecting)) {
        io.disconnect();
        setInView(true);
      }
    }, { threshold: 0.4 });
    io.observe(el);
    return () => io.disconnect();
  }, []);

  const rows = [
    ...(u.chat.perDay != null ? [{ label: "Hỏi AI Coach hôm nay", used: u.chat.usedToday, limit: u.chat.perDay }] : []),
    { label: "Hỏi AI Coach trong kỳ", used: u.chat.usedInPeriod, limit: u.chat.perPeriod },
    { label: "Tạo giáo án và phân tích", used: u.heavy.usedInPeriod, limit: u.heavy.perPeriod },
  ];

  return (
    <section
      aria-labelledby="ai-plan-current"
      className="aip-card px-4 pt-4 pb-2 md:px-5 md:pt-5"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 id="ai-plan-current" className="text-lg font-bold tracking-tight text-zinc-100">
          {plan?.name ?? "Miễn phí"}
        </h2>
        <p className="text-sm text-zinc-400">{status}</p>
      </div>

      <div ref={ref} className={`aip-meters mt-2 ${inView ? "is-in" : ""}`}>
        {rows.map((r, i) => (
          <UsageRow key={r.label} index={i} run={inView} {...r} />
        ))}
      </div>

      {u.mode === "off" && (
        <p className="flex items-start gap-2 border-t border-zinc-800 py-3 text-[13px] text-zinc-400 text-pretty">
          <Info className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          Gymini hiện chưa giới hạn số lượt dùng AI. Các hạn mức trên sẽ áp dụng khi chính sách gói được bật.
        </p>
      )}

      {mine.upcomingOrders.map((o) => (
        <p key={o.id} className="flex items-start gap-2 border-t border-zinc-800 py-3 text-sm text-zinc-400">
          <CalendarCheck className="w-4 h-4 mt-0.5 shrink-0 text-green-400" aria-hidden="true" />
          <span>
            Đã gia hạn <span className="text-zinc-100 font-semibold">{o.planName}</span> từ {formatDateVi(o.periodStart)} đến{" "}
            {formatDateVi(o.periodEnd)}
          </span>
        </p>
      ))}
    </section>
  );
}

function useCountUp(target: number, run: boolean, delay: number) {
  const [value, setValue] = useState(() => (reducedMotion() ? target : 0));
  useEffect(() => {
    if (!run) return;
    if (reducedMotion()) {
      setValue(target);
      return;
    }
    let raf = 0;
    const t0 = performance.now();
    const D = 1250;
    const step = (now: number) => {
      const k = Math.min(1, Math.max(0, (now - t0 - delay) / D));
      setValue(Math.round(target * (1 - Math.pow(1 - k, 3))));
      if (k < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [target, run, delay]);
  return value;
}

function UsageRow({ label, used, limit, index, run }: { label: string; used: number; limit: number; index: number; run: boolean }) {
  const ratio = limit > 0 ? Math.min(1, used / limit) : 1;
  const color = ratio >= 1 ? "var(--ux-danger)" : ratio >= 0.8 ? "var(--ux-warn)" : "var(--ux-accent)";
  const shown = useCountUp(used, run, index * 90 + 120);
  return (
    <div className="aip-meter">
      <div className="aip-meter-hd">
        <span>{label}</span>
        <b>
          {shown.toLocaleString("vi-VN")}
          <small> / {limit.toLocaleString("vi-VN")}</small>
        </b>
      </div>
      <div
        className="aip-bar"
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={limit}
        aria-valuenow={Math.min(used, limit)}
      >
        {ratio > 0 && (
          <span
            className="aip-seg"
            data-full={ratio >= 1 ? "" : undefined}
            style={{ "--i": index, "--w": ratio >= 1 ? "100%" : `calc(${(ratio * 100).toFixed(2)}% - 2px)`, "--c": color } as React.CSSProperties}
          />
        )}
        {ratio < 1 && <span className="aip-seg aip-seg-free" />}
      </div>
    </div>
  );
}

// ── Plan picker (port of #015 Plan radio cards) + buy button (port of #438) ─────────────────────────────

const TIER_ICON: Record<AiTier, typeof ChatDots> = { FREE: ChatDots, VIP: Lightning, PT_PRO: UsersThree };

function ChoosePlan({
  plans,
  currentTier,
  isPT,
  busy,
  error,
  onBuy,
}: {
  plans: AiPlan[];
  currentTier: AiTier;
  isPT: boolean;
  busy: boolean;
  error: string | null;
  onBuy: (plan: AiPlan) => void;
}) {
  const sorted = [...plans].sort((a, b) => a.rank - b.rank);
  const rankOfCurrent = plans.find((p) => p.tier === currentTier)?.rank ?? 0;
  const recommendedTier: AiTier = isPT ? "PT_PRO" : "VIP";
  const canBuy = (p: AiPlan) => p.tier !== "FREE" && (p.purchasable || (p.tier === "PT_PRO" && isPT));
  const initial = (() => {
    const rec = plans.find((p) => p.tier === recommendedTier);
    if (rec && canBuy(rec) && rec.rank >= rankOfCurrent) return rec.tier;
    return currentTier;
  })();
  const [selected, setSelected] = useState<AiTier>(initial);
  const plan = sorted.find((p) => p.tier === selected) ?? sorted[0];

  const grpRef = useRef<HTMLDivElement>(null);
  const optRefs = useRef<Partial<Record<AiTier, HTMLButtonElement | null>>>({});
  const frameRef = useRef<HTMLSpanElement>(null);
  const placedOnce = useRef(false);

  // Slide the frame onto the chosen option; the very first placement does not animate.
  useLayoutEffect(() => {
    const place = () => {
      const o = optRefs.current[selected];
      const f = frameRef.current;
      if (!o || !f) return;
      f.style.top = `${o.offsetTop}px`;
      f.style.height = `${o.offsetHeight}px`;
    };
    const f = frameRef.current;
    if (!placedOnce.current && f) {
      f.setAttribute("data-still", "");
      place();
      requestAnimationFrame(() => requestAnimationFrame(() => f.removeAttribute("data-still")));
      placedOnce.current = true;
    } else {
      place();
    }
    const ro = new ResizeObserver(place);
    if (grpRef.current) ro.observe(grpRef.current);
    return () => ro.disconnect();
  }, [selected]);

  const onKey = (e: KeyboardEvent<HTMLButtonElement>, i: number) => {
    const d = e.key === "ArrowDown" || e.key === "ArrowRight" ? 1 : e.key === "ArrowUp" || e.key === "ArrowLeft" ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const next = sorted[(i + d + sorted.length) % sorted.length];
    setSelected(next.tier);
    optRefs.current[next.tier]?.focus();
  };

  const isCurrent = plan.tier === currentTier;
  let note: string | null = null;
  if (plan.tier === "FREE") note = isCurrent ? "Bạn đang dùng gói này." : "Gói miễn phí luôn có sẵn, không cần mua.";
  else if (!canBuy(plan)) note = "Gói PT Pro dành cho huấn luyện viên đã được duyệt.";
  else if (plan.rank < rankOfCurrent) note = "Bạn đang dùng gói cao hơn. Có thể mua gói này sau khi gói hiện tại hết hạn.";

  return (
    <section aria-labelledby="ai-plan-choose" className="space-y-4">
      <div className="flex items-baseline justify-between gap-4">
        <h2 id="ai-plan-choose" className="text-xl font-bold tracking-tight text-zinc-100">
          Chọn gói
        </h2>
        <p className="text-[13px] text-zinc-500">Giá đã gồm VAT</p>
      </div>

      <div ref={grpRef} className="aip-grp" role="radiogroup" aria-labelledby="ai-plan-choose">
        <span ref={frameRef} className="aip-frame" aria-hidden="true" />
        {sorted.map((p, i) => {
          const Icon = TIER_ICON[p.tier];
          const on = p.tier === selected;
          return (
            <button
              key={p.tier}
              ref={(el) => {
                optRefs.current[p.tier] = el;
              }}
              type="button"
              role="radio"
              aria-checked={on}
              tabIndex={on ? 0 : -1}
              className="aip-opt"
              data-testid={`ai-plan-${p.tier}`}
              onClick={() => setSelected(p.tier)}
              onKeyDown={(e) => onKey(e, i)}
            >
              <span className="aip-dot" aria-hidden="true" />
              <span className="aip-ic" data-tier={p.tier} aria-hidden="true">
                <Icon className="w-5 h-5" weight="bold" />
              </span>
              <span className="aip-txt">
                <b>
                  {p.name}
                  {p.tier === currentTier ? (
                    <em data-kind="current">Đang dùng</em>
                  ) : p.tier === recommendedTier && canBuy(p) ? (
                    <em>Phù hợp với bạn</em>
                  ) : null}
                </b>
                <small>{p.audience}</small>
              </span>
              <span className="aip-price">
                <b>{formatVND(p.priceVnd)}</b>
                <small>{p.priceVnd > 0 ? `/ ${p.periodDays} ngày` : "mỗi tháng"}</small>
              </span>
            </button>
          );
        })}
      </div>

      <div className="aip-card p-4 md:p-5" aria-live="polite">
        <p className="text-sm font-semibold text-zinc-100">{plan.name} gồm</p>
        <ul className="mt-2 divide-y divide-zinc-800">
          {[
            `${plan.chatPerDay.toLocaleString("vi-VN")} câu hỏi AI Coach mỗi ngày`,
            `${plan.chatPerPeriod.toLocaleString("vi-VN")} câu hỏi mỗi ${plan.tier === "FREE" ? "tháng" : `${plan.periodDays} ngày`}`,
            `${plan.heavyPerPeriod.toLocaleString("vi-VN")} lượt tạo giáo án, đọc InBody, phân tích ảnh`,
          ].map((f) => (
            <li key={f} className="flex items-start gap-2.5 py-2.5 text-sm text-zinc-300">
              <Check className="w-4 h-4 text-green-400 mt-0.5 shrink-0" weight="bold" aria-hidden="true" />
              <span className="text-pretty">{f}</span>
            </li>
          ))}
        </ul>

        <div className="mt-3 flex flex-col gap-3 border-t border-zinc-800 pt-4 sm:flex-row sm:items-center sm:justify-between">
          {note ? (
            <p className="flex items-start gap-2 text-sm text-zinc-400 text-pretty">
              <Info className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" /> {note}
            </p>
          ) : (
            <>
              <p className="text-sm text-zinc-400">
                Thanh toán một lần <b className="text-zinc-100 font-bold tabular-nums">{formatVND(plan.priceVnd)}</b>
              </p>
              <div className="flex justify-center sm:justify-end">
                <BuyButton
                  label={isCurrent ? `Gia hạn thêm ${plan.periodDays} ngày` : `Mua ${plan.name}`}
                  busy={busy}
                  testId={`ai-plan-buy-${plan.tier}`}
                  onClick={() => onBuy(plan)}
                />
              </div>
            </>
          )}
        </div>
        <p className="sr-only" role="status">
          {busy ? "Đang mở cổng thanh toán" : ""}
        </p>
        {error && (
          <p role="alert" className="mt-3 flex items-start gap-2 text-sm text-red-400">
            <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" /> {error}
          </p>
        )}
      </div>
    </section>
  );
}

function BuyButton({ label, busy, testId, onClick }: { label: string; busy: boolean; testId: string; onClick: () => void }) {
  const ref = useRef<HTMLButtonElement>(null);
  const full = useRef(0);
  // Squeeze into a 48px spinner while busy, then grow back to the label's width and hand width back to CSS.
  useLayoutEffect(() => {
    const b = ref.current;
    if (!b) return;
    if (busy) {
      full.current = b.offsetWidth;
      b.style.setProperty("--w", `${full.current}px`);
      void b.offsetWidth;
      b.style.setProperty("--w", "48px");
      return;
    }
    if (!full.current) return;
    b.style.setProperty("--w", `${full.current}px`);
    const t = window.setTimeout(() => b.style.removeProperty("--w"), reducedMotion() ? 0 : 500);
    return () => window.clearTimeout(t);
  }, [busy]);

  return (
    <button
      ref={ref}
      type="button"
      className="aip-buy"
      data-s={busy ? "busy" : "idle"}
      data-testid={testId}
      aria-busy={busy || undefined}
      aria-disabled={busy || undefined}
      onClick={() => {
        if (!busy) onClick();
      }}
    >
      <span className="aip-buy-l">{label}</span>
      <i className="aip-buy-sp" aria-hidden="true" />
    </button>
  );
}

// ── FAQ (port of #424 FAQ accordion) ─────────────────────────────────────────────────────────────────

const FAQ: { q: string; a: string }[] = [
  { q: "Giá đã gồm VAT chưa?", a: "Đã gồm VAT. Bạn trả đúng số tiền hiển thị trên gói." },
  {
    q: "Gói có tự gia hạn không?",
    a: "Không. Mỗi lần mua là một lần thanh toán qua VNPay hoặc ZaloPay, kỳ sau không tự trừ tiền.",
  },
  {
    q: "Mua thêm khi gói còn hạn thì sao?",
    a: "Kỳ mới bắt đầu ngay sau ngày hết hạn của kỳ hiện tại, nên bạn không mất ngày nào.",
  },
  {
    q: "Lượt hỏi làm mới khi nào?",
    a: "Lượt hỏi trong ngày làm mới lúc 0 giờ (giờ Việt Nam). Lượt theo kỳ làm mới khi bắt đầu kỳ mới.",
  },
  {
    q: "Thanh toán xong mà gói không kích hoạt?",
    a: "Khi cổng đã báo trả tiền nhưng gói không kích hoạt được, Gymini tự hoàn số tiền đó vào ví của bạn và gửi thông báo.",
  },
];

function PlanFaq() {
  const [open, setOpen] = useState<number | null>(null);
  const qRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const aRefs = useRef<(HTMLDivElement | null)[]>([]);

  useEffect(() => {
    aRefs.current.forEach((a, i) => a?.toggleAttribute("inert", i !== open));
  }, [open]);

  const onKey = (e: KeyboardEvent<HTMLButtonElement>, i: number) => {
    const n = FAQ.length;
    const to = e.key === "ArrowDown" ? i + 1 : e.key === "ArrowUp" ? i - 1 : e.key === "Home" ? 0 : e.key === "End" ? n - 1 : null;
    if (to === null) return;
    e.preventDefault();
    qRefs.current[(to + n) % n]?.focus();
  };

  return (
    <section aria-labelledby="ai-plan-faq" className="space-y-4">
      <h2 id="ai-plan-faq" className="text-xl font-bold tracking-tight text-zinc-100">
        Câu hỏi thường gặp
      </h2>
      <ul className="aip-faq">
        {FAQ.map((item, i) => {
          const isOpen = open === i;
          return (
            <li key={item.q} className={`aip-faq-it ${isOpen ? "open" : ""}`}>
              <button
                ref={(el) => {
                  qRefs.current[i] = el;
                }}
                id={`ai-plan-faq-q${i}`}
                type="button"
                className="aip-faq-q"
                aria-expanded={isOpen}
                aria-controls={`ai-plan-faq-a${i}`}
                onClick={() => setOpen(isOpen ? null : i)}
                onKeyDown={(e) => onKey(e, i)}
              >
                <span>{item.q}</span>
                <i className="aip-pm" aria-hidden="true" />
              </button>
              <div
                ref={(el) => {
                  aRefs.current[i] = el;
                }}
                id={`ai-plan-faq-a${i}`}
                className="aip-faq-a"
                role="region"
                aria-labelledby={`ai-plan-faq-q${i}`}
              >
                <div>
                  <p>{item.a}</p>
                </div>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

// ── Purchase history ────────────────────────────────────────────────────────────────────────────────

function orderState(o: AiPlanOrder, now: number): { label: string; tone: string } {
  if (o.status === "CANCELLED") return { label: "Đã huỷ", tone: "text-zinc-500" };
  if (o.status === "PENDING_PAYMENT") return { label: "Chờ thanh toán", tone: "text-amber-400" };
  const start = o.periodStart ? Date.parse(o.periodStart) : NaN;
  const end = o.periodEnd ? Date.parse(o.periodEnd) : NaN;
  if (!Number.isNaN(start) && start > now) return { label: "Sắp tới", tone: "text-green-400" };
  if (!Number.isNaN(end) && end <= now) return { label: "Đã hết hạn", tone: "text-zinc-500" };
  return { label: "Đang dùng", tone: "text-green-400" };
}

function OrderHistory({ orders, loading }: { orders: AiPlanOrder[]; loading: boolean }) {
  const now = Date.now();
  return (
    <section aria-labelledby="ai-plan-history" className="space-y-4">
      <h2 id="ai-plan-history" className="text-xl font-bold tracking-tight text-zinc-100">
        Lịch sử mua
      </h2>
      {loading ? (
        <div className="h-16 rounded-[20px] bg-zinc-900 animate-pulse" aria-hidden="true" />
      ) : orders.length === 0 ? (
        <p className="text-sm text-zinc-500">Bạn chưa mua gói AI nào.</p>
      ) : (
        <ul className="border-y border-zinc-800 divide-y divide-zinc-800">
          {orders.map((o) => {
            const s = orderState(o, now);
            return (
              <li key={o.id} className="grid grid-cols-[1fr_auto] items-center gap-x-4 gap-y-0.5 py-3.5 sm:grid-cols-[7rem_1fr_auto]">
                <span className={`text-xs font-semibold ${s.tone} sm:row-auto`}>{s.label}</span>
                <span className="col-start-1 row-start-2 min-w-0 sm:col-start-2 sm:row-start-1">
                  <span className="block text-[15px] font-semibold text-zinc-100 truncate">{o.planName}</span>
                  <span className="block text-xs text-zinc-500 tabular-nums">
                    {o.periodStart ? `${formatDateVi(o.periodStart)} – ${formatDateVi(o.periodEnd)}` : formatDateVi(o.createdAt)}
                  </span>
                </span>
                <span className="col-start-2 row-span-2 row-start-1 self-center text-sm font-semibold text-zinc-200 tabular-nums sm:col-start-3 sm:row-span-1">
                  {formatVND(o.priceVnd)}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
