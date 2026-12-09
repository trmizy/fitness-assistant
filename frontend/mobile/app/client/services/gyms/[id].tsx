import { useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Linking, Platform, ScrollView, Share, Text, View } from "react-native";
import * as Clipboard from "expo-clipboard";
import { Image } from "expo-image";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { router, useLocalSearchParams } from "expo-router";
import { useQuery } from "@tanstack/react-query";
import {
  Building2,
  Check,
  ChevronLeft,
  Dumbbell,
  ExternalLink,
  Mail,
  MapPin,
  Navigation,
  Link2,
  Phone,
  Share2,
  Signpost,
  Ticket,
  TriangleAlert,
} from "lucide-react-native";

import {
  Badge,
  BottomSheet,
  Button,
  Card,
  EmptyState,
  Input,
  Tappable,
  useToast,
} from "../../../../src/components/ui";
import { gymService, locationService } from "../../../../src/services/api";
import { useWorkspaceAccent } from "../../../../src/theme/workspace";
import { formatVND } from "../../../../src/utils/currency";
import { apiBaseUrl } from "../../../../src/config/serverUrl";
import { GymHoursCard } from "../../../../src/features/services/GymHoursCard";
import { gymShareContent, webOrigin } from "../../../../src/features/services/gymHours";
import { BranchMap } from "../../../../src/features/services/BranchMap";
import { isInVietnam } from "../../../../src/utils/geo";
import { Notice, PaymentMethodSheet } from "../../../../src/components/payment/PaymentMethodSheet";
import { useGatewayCheckout } from "../../../../src/features/payments/useGatewayCheckout";
import { sanitizeReturnTo } from "../../../../src/features/payments/paymentReturn";
import { AmenityBadgeGroups } from "../../../../src/features/gymListing/AmenityWidgets";
import { GymPhotoGallery } from "../../../../src/features/services/GymPhotoGallery";
import { PhotoAttribution } from "../../../../src/features/services/PhotoAttribution";
import { GymReviews } from "../../../../src/features/services/GymReviews";
import {
  aboutText,
  daysRemaining,
  directionsUrl,
  fullAddress,
  socialLinks,
  gymBlockedReason,
  isGymGone,
  isTemporarilyClosed,
  reopenLabel,
  membershipDisplayLabel,
  multiGymWarningText,
  normalizeGym,
  normalizeMemberships,
  normalizePlans,
  normalizeWarnings,
  planDurationLabel,
  planOnSale,
  planVisitsLabel,
  purchaseBlockedReason,
  type BranchPin,
  type PlanRow,
} from "../../../../src/features/services/gymDirectory";
import {
  PLAN_COVERS_CONTRACT_LABEL,
  latestMembershipEnd,
  planCoversContract,
  projectRenewal,
  renewalCaption,
  renewalDate,
  sortPlansCoveringFirst,
} from "../../../../src/features/services/membershipRenewal";

/**
 * CL-09 — a gym and its membership plans.
 *
 * Three server rules are mirrored here so the screen never offers what the server will refuse:
 * both status axes must be open, a plan must be ACTIVE and inside its sale window, and a client may
 * hold only ONE open membership per gym (the DB enforces it with a unique index).
 *
 * The multi-gym warning is a WARNING: holding a membership elsewhere never blocks a purchase, it
 * only has to be shown and acknowledged, and that acknowledgement rides along as `multiGymWarned` —
 * evidence that the client was told, not a permission gate.
 *
 * Phase 14.1: buying is one call with the chosen gateway (web: GymDetailModal) — the server creates
 * the membership (PENDING_PAYMENT) and the checkout together, the gateway opens in a browser tab,
 * and the membership activates only once the gateway confirms. Warning first, then the gateway
 * picker, same order as web.
 */
export default function GymDetailScreen() {
  const accent = useWorkspaceAccent();
  const insets = useSafeAreaInsets();
  const toast = useToast();
  const { id, referral: referralParam, coverUntil: coverUntilParam, returnTo: returnToParam } = useLocalSearchParams<{
    id: string;
    referral?: string;
    /** From a PT contract screen: ISO last day of the contract. A hint for sorting/marking plans, never a requirement. */
    coverUntil?: string;
    /** From a PT request: in-app path to come back to after paying (sanitised before use). */
    returnTo?: string;
  }>();
  const coverUntilRaw = String(Array.isArray(coverUntilParam) ? (coverUntilParam[0] ?? "") : (coverUntilParam ?? ""));
  const coverUntil = coverUntilRaw && !Number.isNaN(new Date(coverUntilRaw).getTime()) ? new Date(coverUntilRaw) : null;
  const gymId = String(id ?? "");

  const [planId, setPlanId] = useState<string | null>(null);
  // P3.6: arriving from a trainer's contract request carries the trainer's referral code. It only
  // PRE-FILLS the optional field — the client still reviews it and presses buy themselves.
  const [referral, setReferral] = useState(() =>
    String(Array.isArray(referralParam) ? (referralParam[0] ?? "") : (referralParam ?? "")).trim().toUpperCase(),
  );
  const [warningOpen, setWarningOpen] = useState(false);

  const gymQuery = useQuery({
    queryKey: ["gym", gymId],
    queryFn: () => gymService.getGym(gymId),
    enabled: !!gymId,
  });

  const plansQuery = useQuery({
    queryKey: ["gym-plans", gymId],
    queryFn: () => gymService.listPlans(gymId),
    enabled: !!gymId,
  });

  const warningsQuery = useQuery({
    queryKey: ["membership-warnings", gymId],
    queryFn: () => gymService.getMembershipWarnings(gymId),
    enabled: !!gymId,
  });

  const membershipsQuery = useQuery({
    queryKey: ["my-memberships"],
    queryFn: () => gymService.listMyMemberships(),
  });

  const gym = useMemo(() => (gymQuery.data ? normalizeGym(gymQuery.data) : null), [gymQuery.data]);
  // Tên phường/tỉnh tra từ mã (gym chỉ lưu mã) — cùng nguồn /locations/* với web; lỗi thì chỉ thiếu tên.
  const provincesQuery = useQuery({
    queryKey: ["locations", "provinces"],
    queryFn: () => locationService.getProvinces(),
    staleTime: 24 * 60 * 60 * 1000,
    enabled: gym?.provinceCode != null,
  });
  const wardsQuery = useQuery({
    queryKey: ["locations", "wards", gym?.provinceCode],
    queryFn: () => locationService.getWards(gym!.provinceCode!),
    staleTime: 24 * 60 * 60 * 1000,
    enabled: gym?.provinceCode != null,
  });
  const address = gym
    ? fullAddress(gym, {
        province: provincesQuery.data?.find((p) => p.code === gym.provinceCode)?.name ?? null,
        ward: wardsQuery.data?.find((w) => w.code === gym.wardCode)?.name ?? null,
      })
    : "";
  const about = gym ? aboutText(gym) : null;
  const socials = gym ? socialLinks(gym) : [];
  const directions = gym ? directionsUrl(gym) : null;
  const otherBranches = gym ? gym.brandBranches.filter((b) => b.id !== gym.id) : [];
  // Bản đồ: mọi chi nhánh cùng thương hiệu; API cũ chưa có brandBranches thì ít nhất là chính chi nhánh này.
  // Giờ mở cửa / tạm đóng của chính chi nhánh này đã có sẵn ở chi tiết, nên bù vào dòng của nó nếu API chưa trả kèm.
  const ownHours = (gymQuery.data as any)?.operatingHours;
  const mapBranches: BranchPin[] = gym
    ? gym.brandBranches.length > 0
      ? gym.brandBranches.map((b) =>
          b.id === gym.id
            ? { ...b, isTemporarilyClosed: b.isTemporarilyClosed ?? isTemporarilyClosed(gym), operatingHours: b.operatingHours ?? ownHours }
            : b,
        )
      : [
          {
            id: gym.id,
            name: gym.name,
            address: gym.address ?? "",
            latitude: gym.latitude,
            longitude: gym.longitude,
            isTemporarilyClosed: isTemporarilyClosed(gym),
            operatingHours: ownHours,
          },
        ]
    : [];
  const plans = useMemo(() => normalizePlans(plansQuery.data), [plansQuery.data]);
  const onSale = useMemo(() => plans.filter((plan) => planOnSale(plan)), [plans]);
  const warnings = useMemo(() => normalizeWarnings(warningsQuery.data), [warningsQuery.data]);
  const memberships = useMemo(
    () => normalizeMemberships(membershipsQuery.data),
    [membershipsQuery.data],
  );
  const selected = onSale.find((plan) => plan.id === planId) ?? null;
  // The membership to show: the one running now, else the queued one, else an unpaid order.
  const mine =
    memberships.find((m) => m.gymId === gymId && m.status === "ACTIVE" && !m.isUpcoming) ??
    memberships.find((m) => m.gymId === gymId && m.status === "ACTIVE") ??
    memberships.find((m) => m.gymId === gymId && m.status === "PENDING_PAYMENT");
  // Renewal (stacked): the new plan starts when the client's latest paid membership of the brand ends. Display only - the server decides.
  const latestEnd = useMemo(
    () => latestMembershipEnd(memberships, [gymId, ...(gym?.brandBranches ?? []).map((b) => b.id)]),
    [memberships, gymId, gym],
  );
  const orderedPlans = useMemo(() => sortPlansCoveringFirst(onSale, latestEnd, coverUntil), [onSale, latestEnd, coverUntilRaw]);
  const selectedProjection = selected ? projectRenewal(latestEnd, selected.durationDays) : null;
  const baseBlocked = gym ? purchaseBlockedReason(gym, selected, memberships) : "Đang tải phòng gym...";
  const gymClosed = gym ? gymBlockedReason(gym) : null;

  // `acknowledged` rides along as evidence the multi-gym warning was shown, never as a permission.
  const checkout = useGatewayCheckout<{ planId: string; price: number; acknowledged: boolean }>({
    start: (target, provider) =>
      gymService.buyMembership(
        gymId,
        target.planId,
        provider,
        referral.trim() || undefined,
        target.acknowledged,
      ),
    invalidate: [["my-memberships"], ["contract-gym-options"]],
    // Opened from a trainer's request: the result screen offers "Quay lại đặt gói PT" (only an in-app path is kept).
    returnTo: sanitizeReturnTo(Array.isArray(returnToParam) ? returnToParam[0] : returnToParam),
  });

  // The public gym payload carries no sample-data flag, so the only signal is the server's refusal
  // (SYNTHETIC_RECORD_NOT_TRANSACTABLE). Once seen, the buy button stays off with the reason for as
  // long as this screen is open — the sheet's own inline notice goes away when the sheet closes.
  const [sampleNotice, setSampleNotice] = useState<string | null>(null);
  useEffect(() => {
    if (checkout.blockedMessage) setSampleNotice(checkout.blockedMessage);
  }, [checkout.blockedMessage]);
  const blocked = sampleNotice ?? baseBlocked;

  // FIX5 / Q8 (theo web): chia sẻ / sao chép liên kết /gyms/:id — khách mở link sẽ đăng nhập rồi vào đúng gym.
  const shareContent = gym
    ? gymShareContent(gym, webOrigin({ webUrl: process.env.EXPO_PUBLIC_WEB_URL, apiUrl: apiBaseUrl() }))
    : null;
  const onShare = async () => {
    if (!shareContent) return;
    try {
      // Android chỉ đọc `message` (URL nằm trong đó); iOS nhận `url` riêng để không lặp.
      await Share.share(
        Platform.OS === "ios"
          ? { title: shareContent.title, message: shareContent.text, url: shareContent.url }
          : { title: shareContent.title, message: shareContent.messageWithUrl },
      );
    } catch {
      toast.show("Không mở được bảng chia sẻ — hãy dùng nút sao chép liên kết.", "danger");
    }
  };
  const onCopyLink = async () => {
    if (!shareContent) return;
    try {
      await Clipboard.setStringAsync(shareContent.url);
      toast.show("Đã sao chép liên kết phòng gym", "success");
    } catch {
      toast.show("Không sao chép được liên kết.", "danger");
    }
  };

  const startPurchase =(acknowledged: boolean) => {
    if (!selected) return;
    if (!acknowledged && warnings.length > 0) {
      setWarningOpen(true);
      return;
    }
    setWarningOpen(false);
    checkout.choose({ planId: selected.id, price: selected.price, acknowledged });
  };

  return (
    <View className="flex-1 bg-background">
      <ScrollView contentContainerStyle={{ paddingTop: insets.top + 12, paddingBottom: 40 }}>
        <View className="flex-row items-center gap-2 px-5">
          <Tappable
            className="h-10 w-10 items-center justify-center rounded-full border border-border bg-card"
            onPress={() => {
              if (router.canGoBack()) router.back();
              else router.replace("/client/services");
            }}
          >
            <ChevronLeft size={20} color="#8b9299" />
          </Tappable>
          <Text className="flex-1 font-display text-xl text-foreground" numberOfLines={1}>
            {gym?.name ?? "Phòng gym"}
          </Text>
          {gym ? (
            <>
              <Tappable
                className="h-10 w-10 items-center justify-center rounded-full border border-border bg-card"
                onPress={() => void onCopyLink()}
                accessibilityLabel="Sao chép liên kết phòng gym"
              >
                <Link2 size={18} color="#8b9299" />
              </Tappable>
              <Tappable
                className="h-10 w-10 items-center justify-center rounded-full border border-border bg-card"
                onPress={() => void onShare()}
                accessibilityLabel="Chia sẻ phòng gym"
              >
                <Share2 size={18} color="#8b9299" />
              </Tappable>
            </>
          ) : null}
        </View>

        {gymQuery.isLoading ? (
          <View className="items-center py-16">
            <ActivityIndicator color={accent.primary} />
          </View>
        ) : isGymGone(gymQuery.error) || (isGymGone(plansQuery.error) && !(gym && isTemporarilyClosed(gym))) ? (
          // 404 on the gym or its plans: the branch is no longer public (suspended, closed, or hidden) — a plain empty state, not a broken page.
          <EmptyState
            icon={Building2}
            title="Phòng gym này hiện không hiển thị"
            description="Chi nhánh có thể đã tạm ngưng hoặc đóng cửa. Hãy chọn một phòng gym khác."
            actionLabel="Xem phòng gym khác"
            onAction={() => router.replace("/client/services")}
          />
        ) : !gym ? (
          <EmptyState
            icon={Building2}
            title="Không đọc được thông tin phòng gym"
            description="Thử lại khi có kết nối, hoặc chọn phòng gym khác."
          />
        ) : (
          <View className="gap-4 px-5 pt-4">
            <Card className="gap-2.5 p-4">
              <View className="flex-row items-start justify-between gap-3">
                {gym.brandLogoUrl ? (
                  <Image
                    source={{ uri: gym.brandLogoUrl }}
                    contentFit="contain"
                    style={{ width: 44, height: 44, borderRadius: 12 }}
                    accessibilityLabel={`Logo ${gym.brandName}`}
                  />
                ) : null}
                <View className="flex-1">
                  <Text className="font-display text-lg text-foreground">{gym.name}</Text>
                  <View className="mt-0.5 flex-row items-center gap-1.5">
                    <Building2 size={13} color="#8b9299" />
                    <Text className="font-body text-xs text-muted-foreground" numberOfLines={1}>
                      {gym.brandName}
                    </Text>
                  </View>
                </View>
                {gym.rating != null ? (
                  <Badge tone="warning">{`★ ${gym.rating.toFixed(1)} (${gym.reviewCount})`}</Badge>
                ) : (
                  <Badge tone="neutral">Chưa có đánh giá</Badge>
                )}
              </View>

              {/* CL-09 vá 21/9 theo web: "Thông tin giới thiệu" (≤300, chưa có thì của thương hiệu) đứng ĐẦU, trước ảnh. */}
              {about ? (
                <View className="gap-1 pt-1">
                  <Text className="font-body-medium text-sm text-foreground">Thông tin giới thiệu</Text>
                  <Text className="font-body text-sm leading-6 text-muted-foreground">{about}</Text>
                </View>
              ) : null}
            </Card>

            <GymPhotoGallery photos={gym.photos} title={gym.name} />
            {gym.photos.length > 0 ? <PhotoAttribution /> : null}

            <Card className="gap-2.5 p-4">
              {address ? (
                <View className="flex-row items-start gap-2">
                  <MapPin size={15} color="#8b9299" />
                  <Text className="flex-1 font-body text-sm text-foreground">{address}</Text>
                </View>
              ) : null}
              {gym.locationNote ? (
                <View className="flex-row items-start gap-2">
                  <Signpost size={15} color="#8b9299" />
                  <Text className="flex-1 font-body text-sm text-muted-foreground">{gym.locationNote}</Text>
                </View>
              ) : null}
              {gym.phone ? (
                <Tappable
                  className="flex-row items-center gap-2"
                  onPress={() => void Linking.openURL(`tel:${gym.phone!.replace(/\s+/g, "")}`)}
                  accessibilityLabel={`Gọi ${gym.phone}`}
                >
                  <Phone size={15} color="#8b9299" />
                  <Text className="font-body text-sm text-foreground">{gym.phone}</Text>
                </Tappable>
              ) : null}
              {gym.email ? (
                <Tappable
                  className="flex-row items-center gap-2"
                  onPress={() => void Linking.openURL(`mailto:${gym.email}`)}
                  accessibilityLabel={`Gửi email ${gym.email}`}
                >
                  <Mail size={15} color="#8b9299" />
                  <Text className="font-body text-sm text-foreground">{gym.email}</Text>
                </Tappable>
              ) : null}

              {socials.length > 0 ? (
                <View className="flex-row flex-wrap gap-2 pt-1">
                  {socials.map((so) => (
                    <Tappable
                      key={so.key}
                      onPress={() => void Linking.openURL(so.url)}
                      accessibilityLabel={so.label}
                      className="flex-row items-center gap-1.5 rounded-lg border border-border bg-card px-3 py-1.5"
                    >
                      <ExternalLink size={13} color="#8b9299" />
                      <Text className="font-body-medium text-xs text-foreground">{so.label}</Text>
                    </Tappable>
                  ))}
                </View>
              ) : null}

              {gym.amenities.length > 0 ? (
                <View className="gap-2 pt-2">
                  <Text className="font-body-medium text-sm text-foreground">Tiện ích & dịch vụ</Text>
                  <AmenityBadgeGroups amenities={gym.amenities} />
                </View>
              ) : null}
            </Card>

            <GymHoursCard
              hours={(gymQuery.data as any)?.operatingHours}
              closedTemporarily={isTemporarilyClosed(gym)}
              reopenText={reopenLabel(gym)}
            />

            {directions || otherBranches.length > 0 || mapBranches.some((b) => isInVietnam(b.latitude, b.longitude)) ? (
              <Card className="gap-2.5 p-4">
                <View className="flex-row items-center justify-between gap-3">
                  <Text className="flex-1 font-body-medium text-sm text-foreground">
                    {otherBranches.length > 0
                      ? `${gym.brandBranches.length} chi nhánh ${gym.brandName}`
                      : "Vị trí chi nhánh"}
                  </Text>
                  {directions ? (
                    <Button size="sm" variant="secondary" onPress={() => void Linking.openURL(directions)}>
                      <View className="flex-row items-center gap-1.5">
                        <Navigation size={13} color={accent.primary} />
                        <Text className="font-body-medium text-xs text-foreground">Chỉ đường</Text>
                      </View>
                    </Button>
                  ) : null}
                </View>
                <BranchMap branches={mapBranches} currentId={gym.id} />
                {otherBranches.map((b) => (
                  <Tappable
                    key={b.id}
                    className="flex-row items-start gap-2 rounded-lg bg-muted/40 px-3 py-2"
                    onPress={() => router.push(`/client/services/gyms/${b.id}`)}
                    accessibilityLabel={`Xem ${b.name}`}
                  >
                    <MapPin size={13} color="#8b9299" />
                    <View className="flex-1">
                      <Text className="font-body-medium text-xs text-foreground">{b.name}</Text>
                      <Text className="font-body text-xs text-muted-foreground" numberOfLines={1}>
                        {b.address}
                      </Text>
                    </View>
                  </Tappable>
                ))}
              </Card>
            ) : null}

            {gym && isTemporarilyClosed(gym) ? (
              // B43 — a temporarily closed branch is still shown (without plans, reviews or photos) with this banner.
              <Card className="gap-1 border-destructive/50 p-4">
                <View className="flex-row items-center gap-2">
                  <TriangleAlert size={16} color="#ef4444" />
                  <Text className="font-display text-base text-foreground">Tạm đóng cửa</Text>
                </View>
                {gym.closureReason ? (
                  <Text className="font-body text-sm text-foreground">{`Lý do: ${gym.closureReason}`}</Text>
                ) : null}
                {reopenLabel(gym) ? (
                  <Text className="font-body text-sm text-muted-foreground">{reopenLabel(gym)}</Text>
                ) : null}
                <Text className="font-body text-xs text-muted-foreground">
                  Chi nhánh tạm thời không nhận hội viên mới. Bạn có thể xem các chi nhánh khác của thương hiệu.
                </Text>
              </Card>
            ) : gymClosed ? (
              <Card className="flex-row items-start gap-2 p-4">
                <TriangleAlert size={16} color="#ef4444" />
                <Text className="flex-1 font-body text-sm text-foreground">{gymClosed}</Text>
              </Card>
            ) : null}

            {mine ? (
              <Card className="gap-1.5 p-4">
                <View className="flex-row items-center justify-between">
                  <Text className="font-body-medium text-sm text-foreground">Gói của bạn tại đây</Text>
                  <Badge tone={membershipDisplayLabel(mine).tone}>
                    {membershipDisplayLabel(mine).label}
                  </Badge>
                </View>
                <Text className="font-body text-xs text-muted-foreground">
                  {formatVND(mine.price)}
                  {mine.status === "ACTIVE" && !mine.isUpcoming && daysRemaining(mine) != null
                    ? ` · còn ${daysRemaining(mine)} ngày`
                    : ""}
                  {mine.status === "ACTIVE" && mine.isUpcoming && mine.startDate
                    ? ` · bắt đầu ${renewalDate(new Date(mine.startDate))}`
                    : ""}
                </Text>
              </Card>
            ) : null}

            {isTemporarilyClosed(gym) ? null : (
            <>
            <View className="gap-1">
              <Text className="font-display text-base text-foreground">Gói hội viên</Text>
              <Text className="font-body text-xs text-muted-foreground">
                Gói thuộc thương hiệu {gym.brandName} — mua ở đây dùng được ở mọi chi nhánh cùng
                thương hiệu.
              </Text>
            </View>

            {plansQuery.isLoading ? (
              <View className="items-center py-8">
                <ActivityIndicator color={accent.primary} />
              </View>
            ) : onSale.length === 0 ? (
              <Card className="p-4">
                <Text className="font-body text-sm text-muted-foreground">
                  Thương hiệu này chưa mở bán gói hội viên nào.
                </Text>
              </Card>
            ) : (
              <View className="gap-3">
                {latestEnd ? (
                  <Notice
                    tone="warning"
                    text={`Gia hạn gói hội viên: gói hiện tại hết hạn ${renewalDate(latestEnd)}. Gói mới sẽ được cộng dồn, bắt đầu ngay sau ngày đó.`}
                  />
                ) : null}
                {orderedPlans.map((plan) => {
                  const projection = projectRenewal(latestEnd, plan.durationDays);
                  return (
                    <PlanCard
                      key={plan.id}
                      plan={plan}
                      selected={plan.id === planId}
                      onPress={() => setPlanId(plan.id)}
                      renewalLine={projection.isRenewal ? renewalCaption(projection) : null}
                      coversContract={planCoversContract(projection, coverUntil)}
                    />
                  );
                })}
              </View>
            )}

            {onSale.length > 0 ? (
              <>
                <Card className="gap-2 p-4">
                  <Text className="font-body-medium text-sm text-foreground">
                    Mã giới thiệu (tuỳ chọn)
                  </Text>
                  <Text className="font-body text-xs text-muted-foreground">
                    Nếu một huấn luyện viên giới thiệu bạn, nhập mã của họ. Mã sai không làm hỏng
                    giao dịch — chỉ là không ghi nhận giới thiệu.
                  </Text>
                  <Input
                    value={referral}
                    onChangeText={setReferral}
                    placeholder="VD: QGT7KPJW"
                    autoCapitalize="characters"
                    icon={Ticket}
                  />
                </Card>

                {sampleNotice ? <Notice tone="danger" text={sampleNotice} /> : null}
                <Button full disabled={!!blocked || checkout.submitting || warningsQuery.isLoading} onPress={() => startPurchase(false)}>
                  {checkout.submitting ? "Đang tạo giao dịch..." : latestEnd ? "Gia hạn gói hội viên" : "Mua gói hội viên"}
                </Button>
                {sampleNotice ? null : (
                  <Text className="text-center font-body text-xs text-muted-foreground">
                    {blocked ??
                      (selectedProjection?.isRenewal
                        ? `${renewalCaption(selectedProjection)}. Bạn chọn cổng thanh toán ở bước sau.`
                        : "Bạn chọn cổng thanh toán ở bước sau; gói chỉ kích hoạt khi cổng xác nhận đã thanh toán.")}
                  </Text>
                )}
              </>
            ) : null}
            {/* 14B.6 (PG-B2) — reviews, and the member's own one to write / edit / delete. */}
            {gymId ? <GymReviews gymId={gymId} brandId={gym?.brandId || null} gymName={gym?.name} /> : null}
            </>
            )}
          </View>
        )}
      </ScrollView>

      <BottomSheet
        open={warningOpen}
        onClose={() => setWarningOpen(false)}
        title="Vẫn mua thêm gói hội viên?"
      >
        <View className="gap-4 pb-2">
          <Text className="font-body text-sm leading-6 text-foreground">
            {multiGymWarningText(warnings)}
          </Text>
          <View className="flex-row gap-2">
            <Button variant="secondary" className="flex-1" onPress={() => setWarningOpen(false)}>
              Không mua
            </Button>
            <Button className="flex-1" onPress={() => startPurchase(true)}>
              Vẫn mua thêm
            </Button>
          </View>
        </View>
      </BottomSheet>

      <PaymentMethodSheet
        open={checkout.target != null}
        amount={checkout.target?.price ?? 0}
        title="Thanh toán gói hội viên"
        note="Bạn sẽ được chuyển sang trang của cổng thanh toán. Gói chỉ kích hoạt sau khi cổng xác nhận giao dịch thành công."
        submitting={checkout.submitting}
        blockedMessage={checkout.blockedMessage}
        onConfirm={checkout.pay}
        onClose={checkout.close}
      />
    </View>
  );
}

function PlanCard({
  plan,
  selected,
  onPress,
  renewalLine,
  coversContract,
}: {
  plan: PlanRow;
  selected: boolean;
  onPress: () => void;
  /** "Gia hạn: dùng tiếp từ ..., hết hạn ..." when the client already has a running membership at the brand. */
  renewalLine?: string | null;
  /** The plan keeps the membership running through the end of the PT contract this screen was opened for (a hint). */
  coversContract?: boolean;
}) {
  const accent = useWorkspaceAccent();
  return (
    <Tappable onPress={onPress}>
      <Card className={`p-4 ${selected ? "border-primary" : ""}`}>
        <View className="flex-row items-start justify-between gap-3">
          <View className="flex-1">
            <Text className="font-display text-base text-foreground">{plan.name}</Text>
            <View className="mt-0.5 flex-row items-center gap-1.5">
              <Dumbbell size={12} color="#8b9299" />
              <Text className="font-body text-xs text-muted-foreground">
                {planDurationLabel(plan)} · {planVisitsLabel(plan)}
              </Text>
            </View>
            {plan.description ? (
              <Text className="mt-1.5 font-body text-xs text-muted-foreground" numberOfLines={3}>
                {plan.description}
              </Text>
            ) : null}
            {renewalLine ? <Text className="mt-1 font-body text-xs text-muted-foreground">{renewalLine}</Text> : null}
            {coversContract ? (
              <View className="mt-1.5 self-start">
                <Badge tone="success">{PLAN_COVERS_CONTRACT_LABEL}</Badge>
              </View>
            ) : null}
          </View>
          <View className="items-end">
            <Text className="font-display text-base" style={{ color: accent.primary }}>
              {formatVND(plan.price)}
            </Text>
            {selected ? (
              <View
                className="mt-2 h-6 w-6 items-center justify-center rounded-full"
                style={{ backgroundColor: accent.primary }}
              >
                <Check size={14} color="#0b0f0d" />
              </View>
            ) : null}
          </View>
        </View>
      </Card>
    </Tappable>
  );
}
