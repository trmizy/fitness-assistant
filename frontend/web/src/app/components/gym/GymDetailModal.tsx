import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import {
  BarbellIcon as Dumbbell,
  MapPinIcon as MapPin,
  CircleNotchIcon as Loader2,
  CheckCircleIcon as CheckCircle,
  WarningIcon as AlertTriangle,
  XIcon as X,
  PhoneIcon as Phone,
  EnvelopeSimpleIcon as Mail,
  NavigationArrowIcon as Directions,
  SignpostIcon as Signpost,
  ShareNetworkIcon as Share,
} from "@phosphor-icons/react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { API_URL, gymService } from "../../services/api";
import { AmenityIcon } from "../listing/AmenityIcon";
import { AMENITY_CATEGORY_LABEL } from "../../utils/amenityIcons";
import { galleryPhotosOf, groupedPublicAmenities, isPublicGymGone } from "../../utils/gymPublic";
import { openPaymentGateway } from "../../services/paymentGateway";
import { rememberPaymentReturn } from "../../utils/paymentReturn";
import { toast } from "sonner";
import type { Gym, GymMembershipPlan } from "../../types";
import { formatVND } from "../../utils/currency";
import { Stars } from "./Stars";
import { GymReviewsSection } from "./GymReviewsSection";
import { GymPhotoGallery } from "./GymPhotoGallery";
import { BranchMap } from "./BranchMap";
import { SocialLinks } from "./SocialLinks";
import { useLocationNames } from "./addressAutoPin";
import { ABOUT_MAX } from "./AboutCounter";
import { PaymentMethodDialog } from "../payment/PaymentMethodDialog";
import { Modal, ModalTitle } from "../ui/Modal";
import { useApp } from "../../context/AppContext";
import { gymDiscoveryKeys } from "../../utils/discoverySearch";
import { GymOpeningHours } from "./GymOpeningHours";
import { apiErrorMessage } from "../../utils/apiErrorMessage";
import { publicGymUrl, shareOrCopyLink } from "../../utils/shareLink";
import {
  PLAN_COVERS_CONTRACT_LABEL,
  latestMembershipEnd,
  planCoversContract,
  projectRenewal,
  renewalCaption,
  renewalDate,
  sortPlansCoveringFirst,
} from "../../utils/membershipRenewal";

/**
 * Trang tìm PT đã dùng modal 3 tab (Chi tiết/Giá gói/Đánh giá) từ lâu — tìm phòng gym vẫn
 * điều hướng hẳn sang trang khác, phải mở lại danh sách mới xem được phòng khác. Chuyển
 * sang cùng khuôn mẫu: modal portal-to-body, responsive (dialog giữa màn hình trên desktop,
 * bottom-sheet trên mobile) y hệt PTDiscoveryPage's chi tiết PT.
 *
 * Toàn bộ logic mua gói/cảnh báo nhiều phòng gym/thanh toán giữ nguyên xi từ
 * GymDetailPage.tsx cũ (route /client/gyms/:id giờ chỉ còn redirect — xem routes.tsx).
 */
export function GymDetailModal({
  gymId,
  onClose,
  initialReferralCode,
  initialTab,
  coverUntil,
  returnTo,
  onOpenBranch,
}: {
  gymId: string;
  onClose: () => void;
  /** P3.6: mã giới thiệu của PT, chỉ TỰ ĐIỀN vào ô (không tự mua) khi mở từ luồng đăng ký PT. */
  initialReferralCode?: string;
  /** Mở thẳng tab này (vd. "pricing" để mua gói hội viên). */
  initialTab?: "detail" | "pricing" | "reviews";
  /**
   * Mở từ luồng đăng ký PT: ngày cuối của hợp đồng PT (ISO). Chỉ là GỢI Ý — gói nào giúp gói hội viên còn hiệu lực đến ngày đó
   * được xếp trước và gắn nhãn "Đủ cho hợp đồng PT"; không bắt buộc mua gói đó.
   */
  coverUntil?: string | null;
  /**
   * Mở từ luồng đăng ký PT: đường dẫn trong app (vd. "/client/services?ptId=...&resume=request") để quay lại sau khi thanh toán.
   * Chỉ nhận đường dẫn nội bộ (sanitizeReturnTo), lưu theo mã giao dịch qua lần chuyển sang cổng thanh toán.
   */
  returnTo?: string;
  /** Bản đồ chi nhánh: bấm "Xem chi nhánh" ở chi nhánh khác thì gọi hàm này (nơi gọi đổi gymId). Không truyền thì không có nút. */
  onOpenBranch?: (gymId: string) => void;
}) {
  const navigate = useNavigate();
  const { user } = useApp();
  const gymKeys = gymDiscoveryKeys(user?.id);

  const [isDesktopView, setIsDesktopView] = useState(() => typeof window !== "undefined" && window.innerWidth >= 1024);
  useEffect(() => {
    const mql = window.matchMedia("(min-width: 1024px)");
    const onChange = () => setIsDesktopView(mql.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);

  const [tab, setTab] = useState<"detail" | "pricing" | "reviews">(initialTab ?? "detail");
  useEffect(() => setTab(initialTab ?? "detail"), [gymId, initialTab]);

  // Chuyển sang chi nhánh khác (gymId đổi): đưa thân modal về đầu và bỏ trạng thái mua gói/cảnh báo của chi nhánh cũ.
  const scrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
    setBuyTarget(null);
    setWarningTarget(null);
  }, [gymId]);

  const [buyTarget, setBuyTarget] = useState<GymMembershipPlan | null>(null);
  const [warningTarget, setWarningTarget] = useState<GymMembershipPlan | null>(null);
  const [referralCode, setReferralCode] = useState(() => (initialReferralCode ?? "").trim().toUpperCase());

  // Esc / bấm nền / nút Back do <Modal> lo (Esc chỉ đóng lớp trên cùng, nên hộp xác nhận/thanh toán mở phía trên
  // sẽ đóng trước).

  const { data: gym, isLoading: gymLoading, error: gymError } = useQuery<Gym>({
    queryKey: gymKeys.detail(gymId),
    queryFn: () => gymService.getGym(gymId),
    // 404 = hidden / closed / no longer approved since the list was loaded: retrying cannot help.
    retry: (count, e) => !isPublicGymGone(e) && count < 2,
  });
  const { data: plans = [], isLoading: plansLoading, error: plansError } = useQuery<GymMembershipPlan[]>({
    queryKey: gymKeys.plans(gymId),
    queryFn: () => gymService.listPlans(gymId),
    retry: (count, e) => !isPublicGymGone(e) && count < 2,
  });
  // Gia hạn: khách đang có gói (đang chạy hoặc đã xếp hàng) ở thương hiệu này thì gói mới nối tiếp ngay khi gói cũ hết — máy chủ quyết
  // ngày thật lúc thanh toán; ở đây chỉ hiển thị dự kiến để khách thấy ngày hết hạn mới TRƯỚC khi trả tiền.
  const { data: myMemberships = [] } = useQuery<any[]>({
    queryKey: ["client-gym-memberships"],
    queryFn: () => gymService.listMyMemberships(),
  });
  const amenityGroups = groupedPublicAmenities(gym);
  const galleryPhotos = galleryPhotosOf(gym, API_URL);
  const { data: multiGymWarnings = [] } = useQuery({
    queryKey: gymKeys.warnings(gymId),
    queryFn: () => gymService.getMembershipWarnings(gymId),
  });

  // Địa chỉ đầy đủ: số nhà/đường + phường/xã + tỉnh/thành (tên tra từ mã — gym chỉ lưu mã).
  const names = useLocationNames(gym?.provinceCode ?? null, gym?.wardCode ?? null);
  const fullAddress = gym ? [gym.address, names.ward, names.province ?? gym.city].filter(Boolean).join(", ") : "";
  const hasPos = gym?.latitude != null && gym?.longitude != null;
  const branches = gym?.brandBranches?.length
    ? gym.brandBranches
    : gym
      ? [{ id: gym.id, name: gym.name, address: gym.address, latitude: gym.latitude ?? null, longitude: gym.longitude ?? null, isOpen: gym.isOpen, isTemporarilyClosed: gym.isTemporarilyClosed, operatingHours: gym.operatingHours }]
      : [];
  const otherBranches = branches.filter((b) => b.id !== gymId);
  const latestEnd = latestMembershipEnd(myMemberships, branches.map((b) => b.id).concat(gymId));
  const coverUntilDate = coverUntil && !Number.isNaN(new Date(coverUntil).getTime()) ? new Date(coverUntil) : null;
  const orderedPlans = sortPlansCoveringFirst(plans, latestEnd, coverUntilDate);
  // Giới thiệu chi nhánh, chưa có thì dùng giới thiệu thương hiệu. Tối đa ABOUT_MAX ký tự — dữ liệu cũ
  // dài hơn (trước khi có giới hạn) được cắt gọn khi hiển thị, không sửa dữ liệu.
  const aboutRaw = (gym?.description || gym?.brand?.description || "").trim();
  const cut = aboutRaw.slice(0, ABOUT_MAX);
  // Cắt ở khoảng trắng gần nhất để không đứt giữa chữ.
  const about = aboutRaw.length > ABOUT_MAX ? `${(cut.lastIndexOf(" ") > ABOUT_MAX - 40 ? cut.slice(0, cut.lastIndexOf(" ")) : cut).trimEnd()}…` : aboutRaw;

  const closedTemporarily = !!gym && (gym.isTemporarilyClosed === true || gym.operationalStatus === "TEMPORARILY_CLOSED" || gym.isOpen === false);

  const onShare = async () => {
    if (!gym) return;
    const result = await shareOrCopyLink({ title: gym.name, text: `${gym.name} — phòng gym trên Gymini`, url: publicGymUrl(gym.id) });
    if (result === "copied") toast.success("Đã sao chép liên kết phòng gym");
    else if (result === "failed") toast.error("Không sao chép được liên kết — hãy copy từ thanh địa chỉ.");
  };

  const startBuy = (plan: GymMembershipPlan) => {
    if (closedTemporarily) return;
    if (multiGymWarnings.length > 0) setWarningTarget(plan);
    else setBuyTarget(plan);
  };

  const buyMutation = useMutation({
    mutationFn: ({ planId, provider }: { planId: string; provider: string }) =>
      gymService.buyMembership(gymId, planId, provider, referralCode.trim() || undefined, multiGymWarnings.length > 0),
    onSuccess: (result: any) => {
      const payment = result?.data?.payment ?? result?.payment;
      if (payment?.status === "PAID") {
        toast.success("Đã mua gói — chúc bạn tập luyện vui vẻ!");
        onClose();
        // Opened from a PT request: stay on that page (it re-reads the memberships on close) instead of leaving for the list.
        if (!returnTo) navigate("/client/gym-memberships");
        return;
      }
      if (payment?.redirectUrl) {
        rememberPaymentReturn(payment.transactionId, returnTo);
        openPaymentGateway(payment.redirectUrl);
        return;
      }
      toast.error(payment?.failureReason || "Không tạo được giao dịch thanh toán — thử lại từ Hội viên gym của bạn");
      setBuyTarget(null);
      onClose();
      navigate("/client/gym-memberships");
    },
    onError: (err: any) => {
      setBuyTarget(null);
      const code = err?.response?.data?.error?.code;
      if (code === "ALREADY_HAS_PENDING_MEMBERSHIP") {
        toast.error("Bạn đang có gói chưa thanh toán ở phòng gym này — hoàn tất trước đã.");
        onClose();
        navigate("/client/gym-memberships");
        return;
      }
      const referralMessages: Record<string, string> = {
        REFERRAL_CODE_NOT_FOUND: "Mã giới thiệu không tồn tại",
        CANNOT_REFER_YOURSELF: "Bạn không thể tự giới thiệu chính mình",
        REFERRAL_NOT_APPLICABLE_AT_THIS_GYM: "Mã giới thiệu này không áp dụng cho phòng tập bạn đang chọn",
        REFERRAL_ONLY_FOR_FIRST_MEMBERSHIP: "Mã giới thiệu chỉ áp dụng cho lần mua gói đầu tiên tại phòng gym này",
      };
      toast.error(apiErrorMessage(err, "Không mua được gói", referralMessages));
    },
  });

  const content = gymLoading ? (
    <div className="flex h-64 items-center justify-center">
      <Loader2 className="w-8 h-8 text-green-500 animate-spin" />
    </div>
  ) : !gym ? (
    <div className="flex flex-col items-center justify-center gap-3 p-10 text-center" data-testid="gym-unavailable" role="status">
      <Dumbbell className="w-10 h-10 text-zinc-700" />
      <p className="text-sm font-semibold text-zinc-200">
        {isPublicGymGone(gymError) ? "Phòng gym này hiện không khả dụng" : "Không tải được thông tin phòng gym"}
      </p>
      <p className="max-w-xs text-xs text-zinc-500">
        {isPublicGymGone(gymError)
          ? "Chi nhánh này có thể đã tạm ngừng hoạt động trên Gymini hoặc không còn được công khai. Hãy quay lại danh sách để chọn phòng gym khác."
          : "Vui lòng kiểm tra kết nối rồi thử lại."}
      </p>
      <button type="button" onClick={onClose} className="min-h-10 rounded-lg border border-zinc-700 px-4 py-2 text-sm font-semibold text-zinc-200 hover:border-zinc-500">
        Quay lại danh sách
      </button>
    </div>
  ) : (
    <>
      {/* Header */}
      <div className="p-5 border-b border-zinc-800/60">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-3 min-w-0">
            {gym.brand?.logoUrl ? (
              <img src={gym.brand.logoUrl} alt={`Logo ${gym.brand.name}`} className="w-12 h-12 rounded-xl object-contain bg-zinc-950 border border-zinc-800 flex-shrink-0" />
            ) : (
              <div className="w-12 h-12 rounded-xl bg-green-500/10 flex items-center justify-center flex-shrink-0">
                <Dumbbell className="w-6 h-6 text-green-400" />
              </div>
            )}
            <div className="min-w-0">
              <h2 className="text-lg font-bold text-zinc-100 truncate">{gym.name}</h2>
              <div className="flex items-center gap-1 text-xs text-zinc-500 mt-0.5">
                <MapPin className="w-3 h-3 flex-shrink-0" /> <span className="truncate">{fullAddress}</span>
              </div>
              {typeof gym.reviewCount === "number" && gym.reviewCount > 0 ? (
                <div className="flex items-center gap-1.5 text-xs text-zinc-400 mt-1">
                  <Stars value={gym.averageRating ?? 0} /> {(gym.averageRating ?? 0).toFixed(1)}{" "}
                  <span className="text-zinc-600">({gym.reviewCount} đánh giá)</span>
                </div>
              ) : (
                <span className="text-xs text-zinc-600">Chưa có đánh giá</span>
              )}
            </div>
          </div>
          <div className="flex flex-shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => void onShare()}
              data-testid="gym-share"
              className="inline-flex h-10 w-10 items-center justify-center rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 transition-colors"
              aria-label="Chia sẻ phòng gym"
              title="Chia sẻ / sao chép liên kết"
            >
              <Share className="w-5 h-5" />
            </button>
            <button type="button" onClick={onClose} className="inline-flex h-10 w-10 items-center justify-center rounded-lg text-zinc-500 hover:text-zinc-200 hover:bg-zinc-800 transition-colors" aria-label="Đóng">
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>
      </div>

      {/* Tabs */}
      <div role="tablist" aria-label="Thông tin phòng gym" className="flex gap-1 bg-zinc-800/60 border-b border-zinc-700/40 p-1">
        {(
          [
            { key: "detail", label: "Chi tiết" },
            { key: "pricing", label: "Giá gói" },
            { key: "reviews", label: "Bình luận" },
          ] as const
        ).map((t) => (
          <button
            key={t.key}
            type="button"
            role="tab"
            aria-selected={tab === t.key}
            onClick={() => setTab(t.key)}
            className={`flex-1 min-h-10 px-3 py-2 rounded-lg text-sm font-semibold transition-all ${
              tab === t.key ? "bg-green-500 text-black shadow-sm" : "text-zinc-500 hover:text-zinc-300"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      <div className="p-5 space-y-5">
        {closedTemporarily && (
          <div role="status" data-testid="gym-temporarily-closed" className="flex items-start gap-2.5 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-3 text-sm text-amber-300">
            <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5" />
            <div className="min-w-0 break-words">
              <div className="font-semibold">Tạm đóng cửa</div>
              {gym?.closureReason && <div className="text-amber-300/90">Lý do: {gym.closureReason}</div>}
              {gym?.expectedReopenAt && <div className="text-amber-300/90">Dự kiến mở lại: {new Date(gym.expectedReopenAt).toLocaleDateString("vi-VN")}</div>}
              <div className="text-xs text-amber-300/70 mt-0.5">Hiện chưa thể mua gói hội viên tại chi nhánh này.</div>
            </div>
          </div>
        )}
        {tab === "detail" && (
          <>
            {about && (
              <section>
                <h3 className="text-sm font-bold text-zinc-200 mb-1.5">Thông tin giới thiệu</h3>
                <p className="text-sm text-zinc-400 leading-relaxed whitespace-pre-line">{about}</p>
              </section>
            )}
            {amenityGroups.length > 0 && (
              <section className="space-y-3" aria-label="Tiện ích">
                <h3 className="text-sm font-bold text-zinc-200">Tiện ích</h3>
                {amenityGroups.map((g) => (
                  <div key={g.category} className="space-y-1.5">
                    <p className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">{AMENITY_CATEGORY_LABEL[g.category]}</p>
                    <ul className="flex flex-wrap gap-2">
                      {g.items.map((a) => (
                        <li key={a.key} className="inline-flex items-center gap-1.5 rounded-full border border-zinc-700/60 bg-zinc-800/50 px-3 py-1.5 text-xs text-zinc-200">
                          <AmenityIcon iconKey={a.iconKey} className="size-4 text-green-400" />
                          {a.name}
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </section>
            )}
            <GymPhotoGallery photos={galleryPhotos} title={gym.name} />
            {galleryPhotos.length > 0 && (
              <p className="text-[11px] text-zinc-500 -mt-3">
                Ảnh minh hoạ ·{" "}
                <Link to="/attributions" onClick={onClose} className="text-green-400 hover:underline">
                  Nguồn ảnh &amp; giấy phép
                </Link>
              </p>
            )}

            <div className="space-y-2 text-sm">
              <div className="flex items-start gap-2 text-zinc-300">
                <MapPin className="w-4 h-4 text-zinc-500 flex-shrink-0 mt-0.5" /> <span>{fullAddress}</span>
              </div>
              {gym.locationNote && (
                <div className="flex items-start gap-2 text-zinc-400">
                  <Signpost className="w-4 h-4 text-zinc-500 flex-shrink-0 mt-0.5" /> <span>{gym.locationNote}</span>
                </div>
              )}
              {gym.phone && (
                <a href={`tel:${gym.phone.replace(/\s+/g, "")}`} className="flex items-center gap-2 text-zinc-400 hover:text-zinc-200">
                  <Phone className="w-4 h-4 text-zinc-500 flex-shrink-0" /> {gym.phone}
                </a>
              )}
              {gym.email && (
                <a href={`mailto:${gym.email}`} className="flex items-center gap-2 text-zinc-400 hover:text-zinc-200 break-all">
                  <Mail className="w-4 h-4 text-zinc-500 flex-shrink-0" /> {gym.email}
                </a>
              )}
            </div>

            <GymOpeningHours hours={gym.operatingHours} suppressNow={closedTemporarily} />

            <SocialLinks value={gym.brand} />

            <section className="space-y-2">
              <div className="flex items-center justify-between gap-3">
                <h3 className="text-sm font-bold text-zinc-200">
                  {otherBranches.length > 0 ? `Bản đồ ${branches.length} chi nhánh${gym.brand?.name ? ` ${gym.brand.name}` : ""}` : "Vị trí trên bản đồ"}
                </h3>
                {hasPos && (
                  <a
                    href={`https://www.google.com/maps/dir/?api=1&destination=${gym.latitude},${gym.longitude}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 rounded-lg border border-zinc-700/60 px-2.5 py-1 text-xs font-semibold text-zinc-200 hover:border-zinc-500"
                  >
                    <Directions className="w-3.5 h-3.5" /> Chỉ đường
                  </a>
                )}
              </div>
              <BranchMap branches={branches} currentId={gymId} onSelect={onOpenBranch} />
            </section>
          </>
        )}

        {tab === "pricing" && (
          <>
            {plans.length > 0 && (
              <div>
                <label htmlFor="referral-code" className="text-xs font-semibold text-zinc-500 mb-1 block">
                  Mã giới thiệu (không bắt buộc)
                </label>
                <input
                  id="referral-code"
                  type="text"
                  value={referralCode}
                  onChange={(e) => setReferralCode(e.target.value.toUpperCase())}
                  placeholder="VD: HUY2ABC"
                  maxLength={16}
                  className="w-full sm:w-64 px-3 py-2 bg-zinc-900 border border-zinc-700/60 rounded-lg text-sm text-zinc-200 placeholder-zinc-600 outline-none focus:border-green-500/50 font-mono tracking-wider"
                />
              </div>
            )}
            {plansLoading ? (
              <Loader2 className="w-5 h-5 text-green-500 animate-spin" />
            ) : plans.length === 0 ? (
              <div className="bg-zinc-900 rounded-xl border border-zinc-800/60 p-8 text-center text-sm text-zinc-500">
                {isPublicGymGone(plansError) ? "Các gói hội viên của phòng gym này hiện không còn hiển thị." : "Chưa có gói hội viên nào."}
              </div>
            ) : (
              <div className="space-y-3">
                {latestEnd && (
                  <p className="text-xs text-green-400 bg-green-500/10 border border-green-500/20 rounded-lg px-3 py-2" data-testid="renewal-banner">
                    Gia hạn gói hội viên: gói hiện tại hết hạn {renewalDate(latestEnd)}. Gói mới sẽ được cộng dồn, bắt đầu ngay sau ngày đó.
                  </p>
                )}
                {orderedPlans.map((p) => {
                  const projection = projectRenewal(latestEnd, p.durationDays);
                  const enough = planCoversContract(projection, coverUntilDate);
                  return (
                  <div key={p.id} className="bg-zinc-900 rounded-xl border border-zinc-800/60 p-4 flex items-center justify-between gap-4">
                    <div className="min-w-0">
                      <div className="text-sm font-bold text-zinc-200">{p.name}</div>
                      {p.description && <div className="text-xs text-zinc-500 mt-0.5">{p.description}</div>}
                      <div className="text-xs text-zinc-600 mt-1">
                        {p.durationDays} ngày{p.visitLimit ? ` · ${p.visitLimit} lượt` : " · không giới hạn lượt"}
                      </div>
                      {projection.isRenewal && <div className="text-xs text-zinc-400 mt-1">{renewalCaption(projection)}</div>}
                      {enough && (
                        <span className="inline-block mt-1.5 rounded-full border border-green-500/30 bg-green-500/10 px-2 py-0.5 text-[11px] font-semibold text-green-400" data-testid="plan-covers-contract">
                          {PLAN_COVERS_CONTRACT_LABEL}
                        </span>
                      )}
                    </div>
                    <div className="flex flex-shrink-0 flex-col items-end text-right">
                      <div className="text-sm font-bold text-green-400 mb-2 whitespace-nowrap">{formatVND(Number(p.price))}</div>
                      <button
                        type="button"
                        onClick={() => startBuy(p)}
                        disabled={buyMutation.isPending || closedTemporarily}
                        className="flex items-center gap-1.5 bg-green-500 hover:bg-green-400 disabled:opacity-60 disabled:cursor-not-allowed text-black px-3 py-2 rounded-lg text-xs font-bold transition-all"
                      >
                        {buyMutation.isPending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <CheckCircle className="w-3.5 h-3.5" />}
                        {projection.isRenewal ? "Gia hạn" : "Mua"}
                      </button>
                    </div>
                  </div>
                  );
                })}
              </div>
            )}
          </>
        )}

        {tab === "reviews" && <GymReviewsSection gymId={gymId} brandId={gym?.brandId} gymName={gym?.approvedName ?? gym?.name} />}
      </div>
    </>
  );

  return (
    <Modal
      open
      onClose={onClose}
      ariaLabel={gym ? `Chi tiết ${gym.name}` : "Chi tiết phòng gym"}
      placement={isDesktopView ? "center" : "sheet"}
      className={isDesktopView ? "z-[60]" : "z-[60] sm:items-end sm:p-0"}
      backdropClassName="bg-black/70 backdrop-blur-sm z-[60]"
      data-testid="gym-detail-modal"
    >
      <div
        ref={scrollRef}
        className={
          isDesktopView
            ? "relative w-full max-w-2xl max-h-[85vh] overflow-y-auto rounded-2xl border border-zinc-800/60 bg-zinc-900 shadow-2xl"
            : "relative w-full max-h-[85vh] overflow-y-auto rounded-t-2xl border-t border-zinc-800/60 bg-zinc-900"
        }
      >
        {content}
      </div>

      <Modal
        open={!!warningTarget}
        onClose={() => setWarningTarget(null)}
        className="z-[70]"
        backdropClassName="z-[70]"
        data-testid="gym-multi-warning-modal"
      >
        {warningTarget && (
          <div className="bg-zinc-900 border border-amber-500/30 rounded-2xl w-full max-w-sm shadow-2xl max-h-full overflow-y-auto">
            <div className="p-5 border-b border-zinc-800/60 flex items-start gap-3">
              <AlertTriangle className="w-5 h-5 text-amber-400 flex-shrink-0 mt-0.5" />
              <ModalTitle className="text-zinc-100 font-bold">Bạn đang có gói ở phòng gym khác</ModalTitle>
            </div>
            <div className="p-5 space-y-2 text-sm text-zinc-300">
              <p className="text-zinc-300">Bạn đang có gói hội viên còn hạn ở phòng gym khác. Vẫn mua thêm?</p>
              <ul className="space-y-1.5">
                {multiGymWarnings.map((w) => (
                  <li key={w.gymId} className="rounded-lg bg-zinc-800/60 px-3 py-2">
                    <span className="font-semibold text-zinc-200">{w.gymName}</span>
                    <span className="text-zinc-500"> — còn hạn đến {new Date(w.endDate).toLocaleDateString("vi-VN")}</span>
                  </li>
                ))}
              </ul>
            </div>
            <div className="p-5 border-t border-zinc-800/60 flex gap-3">
              <button type="button" onClick={() => setWarningTarget(null)} className="flex-1 min-h-10 py-2.5 border border-zinc-700/60 text-zinc-300 text-sm font-semibold rounded-lg hover:bg-zinc-800 transition-colors">
                Để sau
              </button>
              <button
                type="button"
                onClick={() => { setBuyTarget(warningTarget); setWarningTarget(null); }}
                className="flex-1 min-h-10 py-2.5 bg-green-500 hover:bg-green-400 text-black text-sm font-bold rounded-lg transition-all"
              >
                Vẫn tiếp tục mua
              </button>
            </div>
          </div>
        )}
      </Modal>

      {buyTarget && (
        <PaymentMethodDialog
          amount={Number(buyTarget.price)}
          title={
            projectRenewal(latestEnd, buyTarget.durationDays).isRenewal
              ? `Gia hạn gói tập — hết hạn mới ${renewalDate(projectRenewal(latestEnd, buyTarget.durationDays).endsAt)}`
              : "Chọn phương thức thanh toán gói tập"
          }
          note="Gói tập chỉ được kích hoạt sau khi cổng xác nhận giao dịch thành công."
          isSubmitting={buyMutation.isPending}
          onClose={() => setBuyTarget(null)}
          onConfirm={(provider) => buyMutation.mutate({ planId: buyTarget.id, provider })}
        />
      )}
    </Modal>
  );
}
