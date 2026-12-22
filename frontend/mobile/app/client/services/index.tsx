import { useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Alert, RefreshControl, ScrollView, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { router, useLocalSearchParams } from "expo-router";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Building2,
  CalendarClock,
  FileText,
  Globe,
  Info,
  MapPin,
  Navigation,
  QrCode,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Star,
  Ticket,
  UserSearch,
  X,
} from "lucide-react-native";
import { GymCard } from "../../../src/features/services/GymCard";
import { NewTrainerBadge } from "../../../src/features/services/NewTrainerBadge";

import {
  Avatar,
  Badge,
  BottomSheet,
  Button,
  Card,
  EmptyState,
  Input,
  Stagger,
  StaggerItem,
  Tappable,
  useToast,
} from "../../../src/components/ui";
import { Image } from "expo-image";
import { absolutePhotoUrl, contractService, gymService, profileService } from "../../../src/services/api";
import { designTokens } from "../../../src/theme/colors";
import { usePullToRefresh } from "../../../src/hooks/usePullToRefresh";
import { useWorkspaceAccent } from "../../../src/theme/workspace";
import { formatVND } from "../../../src/utils/currency";
import { QUICK_FILTERS } from "../../../src/constants/specialties";
import {
  canReportMembership,
  daysRemaining,
  membershipDisplayLabel,
  normalizeGym,
  normalizeMemberships,
  type MembershipRow,
} from "../../../src/features/services/gymDirectory";
import { Notice, PaymentMethodSheet } from "../../../src/components/payment/PaymentMethodSheet";
import { useGatewayCheckout } from "../../../src/features/payments/useGatewayCheckout";
import {
  CLIENT_TERMINATION_CHOICES,
  PAUSED_BY_ADMIN_NOTICE,
  END_TERMS_TEXT,
  applyLiftedPreview,
  contractStatusFor,
  endActionFor,
  endSheetView,
  isOpen,
  isPausedByAdmin,
  isPtRestrictionLifted,
  normalizeContracts,
  normalizeMoneyBreakdown,
  sessionProgress,
  sessionsConsumed,
  terminateSuccessMessage,
  type ContractRow,
  type TerminationChoice,
} from "../../../src/features/services/contracts";
import { normalizeCheckoutContext } from "../../../src/features/services/contractGymOptions";
import { ContractMembershipRenewal } from "../../../src/features/services/ContractMembershipRenewal";
import { renewalDate } from "../../../src/features/services/membershipRenewal";
import { ComplaintCard } from "../../../src/features/services/ComplaintCard";
import { normalizeComplaints } from "../../../src/features/services/complaints";
import { useApp } from "../../../src/context/AppContext";
import {
  EMPTY_PT_FILTERS,
  INDEPENDENT_VENUE_NOTE,
  SESSION_MODES,
  activeFilterCount,
  filterError,
  isIndependentVenue,
  normalizePt,
  type PtFilters,
  type PtRow,
} from "../../../src/features/services/ptDiscovery";
import { usePtArea } from "../../../src/features/services/usePtArea";
import {
  LIST_UPDATED_BANNER,
  buildGymSearchBody,
  buildPtSearchBody,
  emptyResultTitle,
  formatGymDistanceBadge,
  formatPtDistanceBadge,
  gymDiscoveryKeys,
  isCursorResetError,
  mergeUniquePages,
  nextCursorParam,
  nextRadiusStep,
  ptDiscoveryKeys,
  shouldResetCursor,
  withCursor,
  type DistanceBadgeView,
  type GymSortBy,
  type PtServiceMode,
  type PtSortBy,
} from "../../../src/features/services/discoverySearch";
import { useSearchArea, type SearchArea } from "../../../src/features/services/useSearchArea";
import { AreaPicker } from "../../../src/features/services/AreaPicker";

const TABS = ["Tìm PT", "Phòng gym", "Hội viên", "Hợp đồng"] as const;
const TAB_FROM_PARAM: Record<string, (typeof TABS)[number]> = {
  gyms: "Phòng gym",
  memberships: "Hội viên",
  contracts: "Hợp đồng",
};
type Tab = (typeof TABS)[number];

/**
 * CL-04 — the Dịch vụ tab's host.
 *
 * Four tabs, exactly the design's, and the tab bar is a scrolling pill row rather than a
 * `Segmented`: four Vietnamese labels do not fit four equal segments at phone width.
 *
 * Phase 7 builds these in order (Tìm PT → Phòng gym/Hội viên → Hợp đồng); a tab still being built
 * says so plainly instead of rendering an empty state that would read as "you have nothing here".
 */
export default function ClientServicesScreen() {
  const accent = useWorkspaceAccent();
  const insets = useSafeAreaInsets();
  // One "Khu vực tìm kiếm" for both discovery tabs (area codes saved on the profile; a GPS fix stays in memory only).
  const area = useSearchArea();

  // `?tab=memberships|contracts` — where the payment result screen sends a settled purchase.
  const { tab: tabParam, contractId: contractIdParam, reportId: reportIdParam } = useLocalSearchParams<{ tab?: string; contractId?: string; reportId?: string }>();
  const [tab, setTab] = useState<Tab>(TAB_FROM_PARAM[String(tabParam)] ?? "Tìm PT");
  // The tab is already mounted when the result screen navigates back here, so a new param must
  // still switch it — adjusted during render (React's "storing information from previous renders").
  // The contract id is part of the key: a second notification for another contract re-opens Hợp đồng.
  const paramKey = `${tabParam ?? ""}|${contractIdParam ?? ""}|${reportIdParam ?? ""}`;
  const [seenParam, setSeenParam] = useState(paramKey);
  if (paramKey !== seenParam) {
    setSeenParam(paramKey);
    const next = TAB_FROM_PARAM[String(tabParam)];
    if (next) setTab(next);
  }

  return (
    <View className="flex-1 bg-background">
      <View style={{ paddingTop: insets.top + 12 }} className="px-5 pb-1">
        <Text className="mb-3 font-display text-2xl text-foreground">Dịch vụ</Text>
        <View>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={{ gap: 8, paddingRight: 20 }}
          >
            {TABS.map((item) => {
              const active = item === tab;
              return (
                <Tappable
                  key={item}
                  className={`rounded-full border px-4 py-2 ${
                    active ? "border-primary" : "border-border bg-card"
                  }`}
                  style={active ? { backgroundColor: accent.primary } : undefined}
                  onPress={() => setTab(item)}
                >
                  <Text
                    className={`font-body-medium text-sm ${
                      active ? "text-background" : "text-muted-foreground"
                    }`}
                  >
                    {item}
                  </Text>
                </Tappable>
              );
            })}
          </ScrollView>
        </View>
      </View>

      {tab === "Tìm PT" ? (
        <FindPtTab area={area} />
      ) : tab === "Phòng gym" ? (
        <GymsTab area={area} />
      ) : tab === "Hội viên" ? (
        <MembershipsTab onBrowseGyms={() => setTab("Phòng gym")} focusReportId={reportIdParam ? String(reportIdParam) : null} />
      ) : (
        <ContractsTab onFindPt={() => setTab("Tìm PT")} highlightId={contractIdParam ?? null} />
      )}
    </View>
  );
}

/**
 * CL-10's list half — the search area, the search box, the chips and the trainer cards.
 *
 * U2: the list is `POST /profile/pts/search` (cursor paging, server-side specialty / mode / price / sort). The area comes
 * from the shared "Khu vực tìm kiếm" card; a GPS fix, when the client tapped for one, is sent in the POST body only.
 * A 409 CURSOR_EXPIRED / CURSOR_FILTER_MISMATCH reloads from page 1 with the notice "Danh sách đã cập nhật".
 */
const PT_SORT_OPTIONS: { value: PtSortBy; label: string }[] = [
  { value: "default", label: "Đề xuất cho bạn" },
  { value: "distance", label: "Gần nhất" },
  { value: "ratingDesc", label: "Đánh giá cao nhất" },
  { value: "priceAsc", label: "Giá thấp nhất" },
  { value: "priceDesc", label: "Giá cao nhất" },
  { value: "nameAsc", label: "Tên A–Z" },
];

function FindPtTab({ area }: { area: SearchArea }) {
  const accent = useWorkspaceAccent();

  const [query, setQuery] = useState("");
  const [debouncedQ, setDebouncedQ] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQ(query.trim()), 250);
    return () => clearTimeout(timer);
  }, [query]);
  const [chip, setChip] = useState("Tất cả");
  const [filters, setFilters] = useState<PtFilters>(EMPTY_PT_FILTERS);
  const [sortBy, setSortBy] = useState<PtSortBy>("default");
  const [sheetOpen, setSheetOpen] = useState(false);
  const [resetSeq, setResetSeq] = useState(0);
  // The search the "Danh sách đã cập nhật" notice belongs to — it disappears as soon as the search changes.
  const [noticeFor, setNoticeFor] = useState<string | null>(null);

  const mode = (filters.sessionMode || "ANY") as PtServiceMode;
  const searchBody = useMemo(
    () =>
      buildPtSearchBody({
        gpsCoords: area.gpsCoords,
        provinceCode: area.provinceCode,
        wardCode: area.wardCode,
        national: area.national,
        radiusKm: area.radiusKm,
        mode,
        sortBy,
        q: debouncedQ,
        specialties: chip === "Tất cả" ? [] : [chip],
        minPrice: filters.minPrice.trim() ? Number(filters.minPrice) : null,
        maxPrice: filters.maxPrice.trim() ? Number(filters.maxPrice) : null,
        limit: 20,
      }),
    [area.gpsCoords, area.provinceCode, area.wardCode, area.national, area.radiusKm, mode, sortBy, debouncedQ, chip, filters.minPrice, filters.maxPrice],
  );
  const bodyKey = JSON.stringify(searchBody);

  const keys = ptDiscoveryKeys(area.uid);
  const ptsQuery = useInfiniteQuery({
    queryKey: keys.search(searchBody, resetSeq),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => nextCursorParam(lastPage),
    queryFn: ({ pageParam }: { pageParam: string | null }) => profileService.searchPTs(withCursor(searchBody, pageParam)),
    enabled: area.ready,
  });

  // 409 CURSOR_EXPIRED / CURSOR_FILTER_MISMATCH → reload from page 1 (a new key restarts the query) and say so.
  const { error, isError, isFetchNextPageError } = ptsQuery;
  useEffect(() => {
    if (!shouldResetCursor(error, { isError, isFetchNextPageError })) return;
    setNoticeFor(bodyKey);
    setResetSeq((seq) => seq + 1);
  }, [error, isError, isFetchNextPageError, bodyKey]);

  const { refreshing, onRefresh } = usePullToRefresh([[...keys.all]]);

  const rows = useMemo(
    () => mergeUniquePages(ptsQuery.data?.pages, (page) => page?.pts, (pt: any) => String(pt?.userId ?? "")),
    [ptsQuery.data],
  );
  const appliedScope = ptsQuery.data?.pages?.[ptsQuery.data.pages.length - 1]?.appliedScope ?? area.scope;
  const trainers = useMemo(
    () =>
      rows.map((raw: any) => ({
        pt: normalizePt(raw),
        badge: formatPtDistanceBadge(raw, { selectedWardName: area.wardName, appliedScope, requestedMode: mode }),
      })),
    [rows, area.wardName, appliedScope, mode],
  );

  const expandToKm = area.scope === "near" ? nextRadiusStep(area.radiusKm) : null;
  const badge = activeFilterCount(filters) + (sortBy !== "default" ? 1 : 0);
  const hasSecondaryFilters = badge > 0 || chip !== "Tất cả";
  const clearFilters = () => {
    setFilters({ ...EMPTY_PT_FILTERS });
    setSortBy("default");
    setChip("Tất cả");
  };
  const loading = ptsQuery.isLoading || !area.ready;

  return (
    <>
      <ScrollView
        className="flex-1"
        contentContainerStyle={{ paddingBottom: 120, paddingTop: 12 }}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={accent.primary} />
        }
      >
        <View className="flex-row items-center gap-2 px-5">
          <View className="flex-1">
            <Input
              value={query}
              onChangeText={setQuery}
              placeholder="Tìm theo tên, chuyên môn, khu vực..."
              icon={Search}
              returnKeyType="search"
            />
          </View>
          <Tappable
            className={`h-12 w-12 items-center justify-center rounded-xl border ${
              badge > 0 ? "border-primary bg-primary/10" : "border-border bg-card"
            }`}
            onPress={() => setSheetOpen(true)}
            accessibilityLabel="Bộ lọc"
          >
            <SlidersHorizontal size={18} color={badge > 0 ? accent.primary : designTokens.mutedForeground} />
            {badge > 0 ? (
              <View
                className="absolute -right-1.5 -top-1.5 h-5 min-w-5 items-center justify-center rounded-full px-1"
                style={{ backgroundColor: accent.primary }}
              >
                <Text className="font-body-medium text-[10px] text-on-primary">{badge}</Text>
              </View>
            ) : null}
          </Tappable>
        </View>

        <AreaPicker area={area} />

        <View className="mt-3">
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={{ gap: 8, paddingHorizontal: 20 }}
          >
            {["Tất cả", ...QUICK_FILTERS].map((item) => {
              const active = item === chip;
              return (
                <Tappable
                  key={item}
                  className={`rounded-full border px-3.5 py-1.5 ${
                    active ? "border-primary" : "border-border bg-card"
                  }`}
                  style={active ? { backgroundColor: accent.primary } : undefined}
                  onPress={() => setChip(item)}
                >
                  <Text
                    className={`font-body-medium text-xs ${
                      active ? "text-on-primary" : "text-muted-foreground"
                    }`}
                  >
                    {item}
                  </Text>
                </Tappable>
              );
            })}
          </ScrollView>
        </View>

        {noticeFor === bodyKey ? <ListUpdatedBanner onClose={() => setNoticeFor(null)} /> : null}

        {loading ? (
          <View className="items-center py-16">
            <ActivityIndicator color={accent.primary} />
          </View>
        ) : ptsQuery.isError && trainers.length === 0 && !isCursorResetError(ptsQuery.error) ? (
          <EmptyState
            icon={UserSearch}
            title="Không tải được danh sách huấn luyện viên"
            description="Kiểm tra kết nối rồi kéo xuống để thử lại."
            actionLabel="Thử lại"
            onAction={() => setResetSeq((seq) => seq + 1)}
          />
        ) : trainers.length === 0 ? (
          <View>
            <EmptyState
              icon={UserSearch}
              title={emptyResultTitle("pt", area.scope, area.radiusKm)}
              description="Thử mở rộng phạm vi bán kính, chuyển sang Toàn quốc hoặc xoá bớt bộ lọc."
            />
            <View className="items-center gap-2 px-5">
              {expandToKm ? (
                <Button variant="primary" onPress={() => area.setRadiusKm(expandToKm)}>
                  {`Mở rộng bán kính lên ${expandToKm} km`}
                </Button>
              ) : null}
              {!area.national ? (
                <Button variant="secondary" onPress={area.selectNational}>
                  Tìm toàn quốc
                </Button>
              ) : null}
              {hasSecondaryFilters ? (
                <Button variant="ghost" onPress={clearFilters}>
                  Xoá bộ lọc
                </Button>
              ) : null}
            </View>
          </View>
        ) : (
          <Stagger className="mt-4 gap-3 px-5">
            {trainers.map(({ pt, badge: distance }) => (
              <StaggerItem key={pt.userId}>
                <TrainerCard pt={pt} distance={distance} onPress={() => router.push(`/client/services/pt/${pt.userId}`)} />
              </StaggerItem>
            ))}
          </Stagger>
        )}
        {ptsQuery.hasNextPage && !loading && !ptsQuery.isError ? (
          <View className="mt-4 px-5">
            <Button
              variant="secondary"
              full
              disabled={ptsQuery.isFetchingNextPage}
              onPress={() => void ptsQuery.fetchNextPage()}
            >
              {ptsQuery.isFetchingNextPage ? "Đang tải thêm…" : "Xem thêm"}
            </Button>
          </View>
        ) : null}
      </ScrollView>

      <FilterSheet
        key={sheetOpen ? "filters-open" : "filters-closed"}
        open={sheetOpen}
        initial={filters}
        initialSort={sortBy}
        onClose={() => setSheetOpen(false)}
        onApply={(next, nextSort) => {
          setFilters(next);
          setSortBy(nextSort);
          setSheetOpen(false);
        }}
      />
    </>
  );
}

/** "Danh sách đã cập nhật — đã tải lại từ đầu." — after a cursor 409 reloaded the list from page 1. */
function ListUpdatedBanner({ onClose }: { onClose: () => void }) {
  return (
    <View
      testID="list-updated-banner"
      className="mx-5 mt-3 flex-row items-center gap-2 rounded-xl border border-border bg-panel px-3 py-2.5"
    >
      <Info size={15} color={designTokens.warning} />
      <Text className="flex-1 font-body text-xs text-foreground">{LIST_UPDATED_BANNER}</Text>
      <Tappable onPress={onClose} accessibilityLabel="Đóng thông báo">
        <X size={14} color={designTokens.mutedForeground} />
      </Tappable>
    </View>
  );
}

/**
 * The trainer's public cover photo (Listing Management). Hidden again if it fails to load, so a dead link
 * never leaves a grey box above the card — the avatar row below is the card without it.
 */
function TrainerCover({ uri }: { uri: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return null;
  return (
    <View className="overflow-hidden bg-panel" style={{ aspectRatio: 16 / 7 }}>
      <Image
        source={{ uri }}
        contentFit="cover"
        style={{ flex: 1 }}
        onError={() => setFailed(true)}
        accessibilityLabel="Ảnh bìa huấn luyện viên"
      />
    </View>
  );
}

function TrainerCard({ pt, distance, onPress }: { pt: PtRow; distance?: DistanceBadgeView; onPress: () => void }) {
  const accent = useWorkspaceAccent();
  const cover = absolutePhotoUrl(pt.coverPhotoUrl);
  const area = usePtArea(pt);
  return (
    <Tappable onPress={onPress}>
      <Card className="overflow-hidden">
        {cover ? <TrainerCover uri={cover} /> : null}
        <View className="flex-row gap-3.5 p-4">
          <Avatar uri={pt.photoUrl} name={pt.name} size={60} />
          {/* N13I-03: min-w-0 lets the long location ellipsize instead of running under the "/buổi" price column */}
          <View className="min-w-0 flex-1">
            <View className="flex-row items-center gap-1.5">
              <Text className="font-display text-base text-foreground" numberOfLines={1}>
                {pt.name}
              </Text>
              <ShieldCheck size={15} color={accent.primary} />
            </View>
            <Text className="font-body text-xs text-muted-foreground" numberOfLines={1}>
              {pt.specialties.length ? pt.specialties.join(" · ") : "Chưa cập nhật chuyên môn"}
            </Text>
            <View className="mt-1.5 flex-row items-center gap-3">
              {pt.rating != null ? (
                <View className="flex-row items-center gap-1">
                  <Star size={13} color="#f59e0b" fill="#f59e0b" />
                  <Text className="font-body-medium text-xs text-foreground">
                    {pt.rating.toFixed(1)}
                  </Text>
                  <Text className="font-body text-xs text-muted-foreground">({pt.ratingCount})</Text>
                </View>
              ) : (
                <Text className="font-body text-xs text-muted-foreground">Chưa có đánh giá</Text>
              )}
              {area ? (
                <View className="min-w-0 shrink flex-row items-center gap-1">
                  <MapPin size={12} color="#8b9299" />
                  <Text className="shrink font-body text-xs text-muted-foreground" numberOfLines={1}>
                    {area}
                  </Text>
                </View>
              ) : null}
            </View>
            {pt.isNewTrainer ? <NewTrainerBadge className="mt-1.5" /> : null}
            {distance?.text ? (
              <View
                testID={`pt-badge-${distance.kind.toLowerCase()}`}
                className="mt-1.5 flex-row items-center gap-1 self-start rounded-full border border-border bg-panel px-2 py-0.5"
              >
                {distance.kind === "ONLINE" ? (
                  <Globe size={11} color={accent.primary} />
                ) : distance.kind === "GPS" ? (
                  <Navigation size={11} color={accent.primary} />
                ) : (
                  <MapPin size={11} color={accent.primary} />
                )}
                <Text className="shrink font-body-medium text-[11px] text-foreground" numberOfLines={1}>
                  {distance.text}
                </Text>
              </View>
            ) : null}
          </View>
          <View className="shrink-0 items-end">
            {pt.lowestPrice != null ? (
              <>
                <Text className="font-body text-[11px] text-muted-foreground">từ</Text>
                <Text className="font-display text-sm" style={{ color: accent.primary }}>
                  {formatVND(pt.lowestPrice)}
                </Text>
                <Text className="font-body text-[11px] text-muted-foreground">/buổi</Text>
              </>
            ) : (
              <Text className="font-body text-[11px] text-muted-foreground">Chưa báo giá</Text>
            )}
          </View>
        </View>
      </Card>
    </Tappable>
  );
}

/**
 * The filter sheet edits a DRAFT and only hands it back on "Áp dụng" — the list refetches on every
 * filter change, so editing the live filters would fire a request per keystroke in the price box.
 */
function FilterSheet({
  open,
  initial,
  initialSort,
  onClose,
  onApply,
}: {
  open: boolean;
  initial: PtFilters;
  initialSort: PtSortBy;
  onClose: () => void;
  onApply: (filters: PtFilters, sortBy: PtSortBy) => void;
}) {
  const accent = useWorkspaceAccent();
  // Mounted fresh every time the sheet opens (see the key on the call site), so the draft starts
  // from the live filters without an effect that writes state on open.
  const [draft, setDraft] = useState<PtFilters>(initial);
  const [draftSort, setDraftSort] = useState<PtSortBy>(initialSort);
  const error = filterError(draft);

  return (
    <BottomSheet open={open} onClose={onClose} title="Bộ lọc">
      <View className="gap-4 pb-2">
        <View className="gap-2">
          <Text className="font-body-medium text-xs text-muted-foreground">Hình thức</Text>
          <View className="flex-row gap-2">
            {SESSION_MODES.map((mode) => {
              const active = draft.sessionMode === mode.value;
              return (
                <Tappable
                  key={mode.value}
                  className={`flex-1 items-center rounded-xl border py-2.5 ${
                    active ? "border-primary bg-primary/10" : "border-border bg-card"
                  }`}
                  onPress={() =>
                    setDraft((prev) => ({
                      ...prev,
                      sessionMode: active ? "" : mode.value,
                    }))
                  }
                >
                  <Text
                    className="font-body-medium text-sm"
                    style={{ color: active ? accent.primary : "#8b9299" }}
                  >
                    {mode.label}
                  </Text>
                </Tappable>
              );
            })}
          </View>
        </View>

        <View className="gap-2">
          <Text className="font-body-medium text-xs text-muted-foreground">Sắp xếp</Text>
          <View className="flex-row flex-wrap gap-2">
            {PT_SORT_OPTIONS.map((option) => {
              const active = draftSort === option.value;
              return (
                <Tappable
                  key={option.value}
                  className={`rounded-full border px-3 py-1.5 ${active ? "border-primary bg-primary/10" : "border-border bg-card"}`}
                  onPress={() => setDraftSort(option.value)}
                >
                  <Text className="font-body-medium text-xs" style={{ color: active ? accent.primary : designTokens.mutedForeground }}>
                    {option.label}
                  </Text>
                </Tappable>
              );
            })}
          </View>
        </View>

        <View className="gap-2">
          <Text className="font-body-medium text-xs text-muted-foreground">Giá mỗi buổi (đ)</Text>
          <View className="flex-row gap-2">
            <View className="flex-1">
              <Input
                value={draft.minPrice}
                onChangeText={(value) => setDraft((prev) => ({ ...prev, minPrice: value }))}
                placeholder="Từ"
                keyboardType="number-pad"
              />
            </View>
            <View className="flex-1">
              <Input
                value={draft.maxPrice}
                onChangeText={(value) => setDraft((prev) => ({ ...prev, maxPrice: value }))}
                placeholder="Đến"
                keyboardType="number-pad"
              />
            </View>
          </View>
          {error ? <Text className="font-body text-xs text-destructive">{error}</Text> : null}
        </View>

        <View className="flex-row gap-2 pt-1">
          <Button
            variant="secondary"
            className="flex-1"
            onPress={() => {
              setDraft({ ...EMPTY_PT_FILTERS, q: draft.q });
              setDraftSort("default");
            }}
          >
            Xoá lọc
          </Button>
          <Button className="flex-1" disabled={!!error} onPress={() => onApply(draft, draftSort)}>
            Áp dụng
          </Button>
        </View>
      </View>
    </BottomSheet>
  );
}

const GYM_SORT_OPTIONS: { value: GymSortBy; label: string }[] = [
  { value: "relevance", label: "Phù hợp nhất" },
  { value: "distance", label: "Gần nhất" },
  { value: "rating", label: "Đánh giá cao nhất" },
  { value: "price", label: "Giá thấp nhất" },
];

const GYM_PRICE_OPTIONS = [
  { value: 299_999, label: "Dưới 300k" },
  { value: 500_000, label: "Dưới 500k" },
  { value: 1_000_000, label: "Dưới 1 triệu" },
] as const;

/**
 * CL-09's list half — `POST /gyms/search` (U2): the shared "Khu vực tìm kiếm" area, server-side search / price / sort, cursor
 * paging ("Xem thêm") and a distance on each branch. Opening the tab never asks for the location — only the GPS button
 * in the area card does. The result is one flat list in the server's order (nearest first when a point is known), so the
 * brand moves onto the card instead of grouping the list under brand headings.
 */
function GymsTab({ area }: { area: SearchArea }) {
  const accent = useWorkspaceAccent();
  const [query, setQuery] = useState("");
  const [debouncedQ, setDebouncedQ] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQ(query.trim()), 250);
    return () => clearTimeout(timer);
  }, [query]);
  const [sort, setSort] = useState<GymSortBy>("relevance");
  const [priceMax, setPriceMax] = useState<number | null>(null);
  const [resetSeq, setResetSeq] = useState(0);
  const [noticeFor, setNoticeFor] = useState<string | null>(null);

  const searchBody = useMemo(
    () =>
      buildGymSearchBody({
        gpsCoords: area.gpsCoords,
        provinceCode: area.provinceCode,
        wardCode: area.wardCode,
        national: area.national,
        radiusKm: area.radiusKm,
        q: debouncedQ,
        priceMax,
        sort,
        limit: 20,
      }),
    [area.gpsCoords, area.provinceCode, area.wardCode, area.national, area.radiusKm, debouncedQ, priceMax, sort],
  );
  const bodyKey = JSON.stringify(searchBody);

  const keys = gymDiscoveryKeys(area.uid);
  const gymsQuery = useInfiniteQuery({
    queryKey: keys.search(searchBody, resetSeq),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => nextCursorParam(lastPage),
    queryFn: ({ pageParam }: { pageParam: string | null }) => gymService.searchGyms(withCursor(searchBody, pageParam)),
    enabled: area.ready,
  });

  const { error, isError, isFetchNextPageError } = gymsQuery;
  useEffect(() => {
    if (!shouldResetCursor(error, { isError, isFetchNextPageError })) return;
    setNoticeFor(bodyKey);
    setResetSeq((seq) => seq + 1);
  }, [error, isError, isFetchNextPageError, bodyKey]);

  const { refreshing, onRefresh } = usePullToRefresh([[...keys.all]]);

  const appliedScope = gymsQuery.data?.pages?.[gymsQuery.data.pages.length - 1]?.appliedScope ?? area.scope;
  const gyms = useMemo(
    () =>
      mergeUniquePages(gymsQuery.data?.pages, (page) => page?.gyms, (g: any) => String(g?.id ?? "")).map((raw: any) => {
        const gym = normalizeGym(raw);
        const badge = formatGymDistanceBadge({
          distanceKm: gym.distanceKm,
          appliedScope,
          hasGps: !!area.gpsCoords,
          selectedWardName: area.wardName,
        });
        return { gym, distanceText: badge.text };
      }),
    [gymsQuery.data, appliedScope, area.gpsCoords, area.wardName],
  );

  const expandToKm = area.scope === "near" ? nextRadiusStep(area.radiusKm) : null;
  const hasSecondaryFilters = priceMax != null || sort !== "relevance";
  const loading = gymsQuery.isLoading || !area.ready;

  return (
    <ScrollView
      className="flex-1"
      contentContainerStyle={{ paddingBottom: 120, paddingTop: 12 }}
      refreshControl={
        <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={accent.primary} />
      }
    >
      <View className="px-5">
        <Input
          value={query}
          onChangeText={setQuery}
          placeholder="Tìm theo tên, thương hiệu hoặc thành phố..."
          icon={Search}
          returnKeyType="search"
        />
      </View>

      <AreaPicker area={area} />

      <View className="mt-3 gap-2">
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ gap: 8, paddingHorizontal: 20 }}
        >
          {GYM_SORT_OPTIONS.map((option) => {
            const active = option.value === sort;
            return (
              <Tappable
                key={option.value}
                className={`rounded-full border px-3.5 py-1.5 ${active ? "border-primary" : "border-border bg-card"}`}
                style={active ? { backgroundColor: accent.primary } : undefined}
                onPress={() => setSort(option.value)}
              >
                <Text className={`font-body-medium text-xs ${active ? "text-on-primary" : "text-muted-foreground"}`}>
                  {option.label}
                </Text>
              </Tappable>
            );
          })}
        </ScrollView>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ gap: 8, paddingHorizontal: 20 }}
        >
          {GYM_PRICE_OPTIONS.map((option) => {
            const active = option.value === priceMax;
            return (
              <Tappable
                key={option.value}
                className={`rounded-full border px-3.5 py-1.5 ${active ? "border-primary" : "border-border bg-card"}`}
                style={active ? { backgroundColor: accent.primary } : undefined}
                onPress={() => setPriceMax(active ? null : option.value)}
              >
                <Text className={`font-body-medium text-xs ${active ? "text-on-primary" : "text-muted-foreground"}`}>
                  {option.label}
                </Text>
              </Tappable>
            );
          })}
        </ScrollView>
      </View>

      {noticeFor === bodyKey ? <ListUpdatedBanner onClose={() => setNoticeFor(null)} /> : null}

      {loading ? (
        <View className="items-center py-16">
          <ActivityIndicator color={accent.primary} />
        </View>
      ) : gymsQuery.isError && gyms.length === 0 && !isCursorResetError(gymsQuery.error) ? (
        <EmptyState
          icon={Building2}
          title="Không tải được danh sách phòng gym"
          description="Kiểm tra kết nối rồi kéo xuống để thử lại."
          actionLabel="Thử lại"
          onAction={() => setResetSeq((seq) => seq + 1)}
        />
      ) : gyms.length === 0 ? (
        <View>
          <EmptyState
            icon={Building2}
            title={emptyResultTitle("gym", area.scope, area.radiusKm)}
            description="Thử mở rộng phạm vi bán kính, chuyển sang Toàn quốc, đổi từ khoá hoặc xoá bớt bộ lọc."
          />
          <View className="items-center gap-2 px-5">
            {expandToKm ? (
              <Button variant="primary" onPress={() => area.setRadiusKm(expandToKm)}>
                {`Mở rộng bán kính lên ${expandToKm} km`}
              </Button>
            ) : null}
            {!area.national ? (
              <Button variant="secondary" onPress={area.selectNational}>
                Tìm toàn quốc
              </Button>
            ) : null}
            {hasSecondaryFilters ? (
              <Button
                variant="ghost"
                onPress={() => {
                  setPriceMax(null);
                  setSort("relevance");
                }}
              >
                Xoá bộ lọc
              </Button>
            ) : null}
          </View>
        </View>
      ) : (
        <Stagger className="mt-4 gap-3 px-5">
          {gyms.map(({ gym, distanceText }) => (
            <StaggerItem key={gym.id}>
              <GymCard
                gym={gym}
                distanceText={distanceText}
                showBrand
                onPress={() => router.push({ pathname: "/client/services/gyms/[id]", params: { id: gym.id } })}
              />
            </StaggerItem>
          ))}
        </Stagger>
      )}
      {gymsQuery.hasNextPage && !loading && !gymsQuery.isError ? (
        <View className="mt-4 px-5">
          <Button
            variant="secondary"
            full
            disabled={gymsQuery.isFetchingNextPage}
            onPress={() => void gymsQuery.fetchNextPage()}
          >
            {gymsQuery.isFetchingNextPage ? "Đang tải thêm…" : "Xem thêm"}
          </Button>
        </View>
      ) : null}
    </ScrollView>
  );
}

/** What the client already holds — the ones waiting to be paid for included. */
function MembershipsTab({ onBrowseGyms, focusReportId }: { onBrowseGyms: () => void; focusReportId: string | null }) {
  const accent = useWorkspaceAccent();
  const toast = useToast();
  const queryClient = useQueryClient();
  const { user } = useApp();
  const scrollRef = useRef<ScrollView>(null);
  const reportsY = useRef<number | null>(null);
  // "Báo cáo của tôi": mọi báo cáo vấn đề của hội viên kèm trạng thái và phản hồi của Gymini (web: GymMembershipsPage). Thông báo
  // "báo cáo đã được xử lý" mở tab này với ?reportId=<id>; báo cáo đó được viền nổi bật và cuộn tới. Khoá theo user: đổi tài khoản không lộ báo cáo cũ.
  const complaintsKey = ["my-complaints", user?.id ?? "guest"];
  const complaintsQuery = useQuery({ queryKey: complaintsKey, queryFn: () => gymService.listMyComplaints() });
  const myReports = useMemo(() => normalizeComplaints(complaintsQuery.data), [complaintsQuery.data]);
  const scrollToReports = () => {
    if (focusReportId && reportsY.current != null) scrollRef.current?.scrollTo({ y: Math.max(0, reportsY.current - 12), animated: true });
  };
  useEffect(scrollToReports, [focusReportId, myReports.length]); // eslint-disable-line react-hooks/exhaustive-deps

  const membershipsQuery = useQuery({
    queryKey: ["my-memberships"],
    queryFn: () => gymService.listMyMemberships(),
  });
  // D2: the membership itself carries `gymName`, so the whole gym directory is no longer read to name it.
  const { refreshing, onRefresh } = usePullToRefresh([["my-memberships"], complaintsKey]);

  const memberships = useMemo(
    () => normalizeMemberships(membershipsQuery.data),
    [membershipsQuery.data],
  );

  // Phase 14.1 — a membership waiting for payment is paid from here (web: GymMembershipsPage).
  const checkout = useGatewayCheckout<MembershipRow>({
    start: (membership, provider) => gymService.payMembership(membership.id, provider),
    invalidate: [["my-memberships"]],
  });

  const cancelMutation = useMutation({
    mutationFn: (membershipId: string) => gymService.cancelMembership(membershipId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["my-memberships"] });
      toast.show("Đã huỷ yêu cầu chờ thanh toán.", "success");
    },
    onError: (error: any) => toast.show(gymError(error, "Không huỷ được yêu cầu"), "danger"),
  });

  // B47 — a client can no longer cancel an ACTIVE membership (the server answers 409
  // MEMBERSHIP_CANCEL_DISABLED), so there is no such button. Only a request still waiting for payment
  // can be withdrawn (below).

  // B23 — withdrawing a request waiting for payment used to fire on the first tap; ask first.
  const confirmCancelPending = (membership: MembershipRow) => {
    Alert.alert(
      "Huỷ yêu cầu hội viên?",
      "Yêu cầu chờ thanh toán sẽ bị huỷ. Bạn có thể chọn lại gói tại phòng gym này sau.",
      [
        { text: "Giữ lại", style: "cancel" },
        { text: "Huỷ yêu cầu", style: "destructive", onPress: () => cancelMutation.mutate(membership.id) },
      ],
    );
  };

  return (
    <>
    <ScrollView
      ref={scrollRef}
      className="flex-1"
      contentContainerStyle={{ paddingBottom: 120, paddingTop: 12 }}
      refreshControl={
        <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={accent.primary} />
      }
    >
      {membershipsQuery.isLoading ? (
        <View className="items-center py-16">
          <ActivityIndicator color={accent.primary} />
        </View>
      ) : memberships.length === 0 ? (
        <EmptyState
          icon={Ticket}
          title="Bạn chưa có gói hội viên nào"
          description="Chọn một phòng gym để xem các gói đang mở bán."
          actionLabel="Xem phòng gym"
          onAction={onBrowseGyms}
        />
      ) : (
        <Stagger className="gap-3 px-5">
          {memberships.map((membership) => {
            const status = membershipDisplayLabel(membership);
            const left = daysRemaining(membership);
            return (
              <StaggerItem key={membership.id}>
                <Card className="gap-2 p-4">
                  <View className="flex-row items-start justify-between gap-3">
                    <View className="flex-1">
                      <Text className="font-display text-base text-foreground" numberOfLines={1}>
                        {membership.gymName ?? "Phòng gym"}
                      </Text>
                    </View>
                    <Badge tone={status.tone}>{status.label}</Badge>
                  </View>

                  <Text className="font-body text-sm text-foreground">
                    {formatVND(membership.price)}
                    <Text className="font-body text-xs text-muted-foreground">
                      {` · ${membership.durationDays} ngày`}
                      {membership.totalVisits != null
                        ? ` · ${membership.usedVisits}/${membership.totalVisits} lượt`
                        : ""}
                    </Text>
                  </Text>

                  {membership.status === "ACTIVE" && membership.isUpcoming ? (
                    // Gói gia hạn đã thanh toán nhưng chưa bắt đầu: chưa dùng/quét QR được cho tới ngày bắt đầu.
                    <Text className="font-body text-xs text-muted-foreground">
                      {`Bắt đầu ${renewalDate(new Date(membership.startDate ?? ""))} · hết hạn ${renewalDate(new Date(membership.endDate ?? ""))}`}
                    </Text>
                  ) : membership.status === "ACTIVE" && left != null ? (
                    <Text className="font-body text-xs text-muted-foreground">{`Còn ${left} ngày`}</Text>
                  ) : null}
                  {/* Phase 14.3 — check in at the desk by scanning the gym's QR (web: GymMembershipsPage). */}
                  {membership.status === "ACTIVE" && !membership.isUpcoming ? (
                    <Button size="sm" icon={QrCode} onPress={() => router.push("/client/services/checkin" as never)}>
                      Quét mã check-in
                    </Button>
                  ) : null}
                  {canReportMembership(membership) ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      onPress={() => router.push({ pathname: "/client/services/report-issue", params: { gymId: membership.gymId, gymName: membership.gymName ?? "" } })}
                    >
                      Báo cáo vấn đề
                    </Button>
                  ) : null}

                  {membership.status === "PENDING_PAYMENT" ? (
                    <>
                      <Text className="font-body text-xs text-muted-foreground">
                        Gói chỉ kích hoạt sau khi cổng thanh toán xác nhận. Huỷ yêu cầu nếu bạn muốn
                        chọn gói khác tại phòng gym này.
                      </Text>
                      <View className="flex-row gap-2">
                        <Button
                          size="sm"
                          className="flex-1"
                          disabled={checkout.submitting || cancelMutation.isPending}
                          onPress={() => checkout.choose(membership)}
                        >
                          Thanh toán
                        </Button>
                        <Button
                          variant="secondary"
                          size="sm"
                          className="flex-1"
                          disabled={cancelMutation.isPending || checkout.submitting}
                          onPress={() => confirmCancelPending(membership)}
                        >
                          Huỷ yêu cầu
                        </Button>
                      </View>
                    </>
                  ) : null}
                </Card>
              </StaggerItem>
            );
          })}
        </Stagger>
      )}
      {myReports.length > 0 ? (
        <View
          className="mt-6 gap-3 px-5"
          onLayout={(e) => {
            reportsY.current = e.nativeEvent.layout.y;
            scrollToReports();
          }}
        >
          <Text className="font-display text-base text-foreground">Báo cáo của tôi</Text>
          {myReports.map((c) => (
            <ComplaintCard key={c.id} complaint={c} highlighted={c.id === focusReportId} showGymName />
          ))}
        </View>
      ) : null}
    </ScrollView>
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
    </>
  );
}

/**
 * CL-04's last tab — the client's PT contracts.
 *
 * Ending a contract is TWO different endpoints and the screen must not blur them: before money
 * settles the client withdraws the request, once ACTIVE they terminate it with a reason that
 * selects the refund formula. An active contract therefore also shows what ending it right now
 * would return, straight from the server's own breakdown rather than a number computed here.
 */
function ContractsTab({ onFindPt, highlightId }: { onFindPt: () => void; highlightId: string | null }) {
  const accent = useWorkspaceAccent();
  const toast = useToast();
  const queryClient = useQueryClient();

  const [ending, setEnding] = useState<ContractRow | null>(null);
  const [reason, setReason] = useState<TerminationChoice["reason"]>("CLIENT_CANCELLED");
  // Set when the server says the no-fee exit the client was shown no longer applies (409). The
  // sheet then shows the ordinary terms and needs a fresh, explicit confirmation.
  const [termsChanged, setTermsChanged] = useState(false);

  const contractsQuery = useQuery({
    queryKey: ["client-contracts"],
    queryFn: () => contractService.getByClient(),
  });
  const { refreshing, onRefresh } = usePullToRefresh([["client-contracts"]]);

  const contracts = useMemo(
    () => normalizeContracts(contractsQuery.data),
    [contractsQuery.data],
  );
  // N15M-11 — the contract a notification is about goes first in its group and is outlined.
  const firstHighlighted = (list: ContractRow[]) => [...list].sort((a, b) => Number(b.id === highlightId) - Number(a.id === highlightId));
  const open = firstHighlighted(contracts.filter(isOpen));
  const past = firstHighlighted(contracts.filter((contract) => !isOpen(contract)));

  // Phase 14.1 — an accepted contract waiting for payment is paid from its card (web: ContractPage).
  const checkout = useGatewayCheckout<ContractRow>({
    start: (contract, provider) => contractService.pay(contract.id, provider),
    invalidate: [["client-contracts"]],
  });

  // Opening the sheet always re-reads the server's figure (staleTime 0, and the cached copy is
  // dropped when the sheet opens); nothing about the refund is computed on the phone.
  const terminating = !!ending && endActionFor(ending) === "terminate";
  const breakdownQuery = useQuery({
    queryKey: ["contract-money-breakdown", ending?.id ?? null],
    queryFn: () => contractService.getMoneyBreakdown(ending!.id),
    enabled: terminating,
    staleTime: 0,
    retry: 1,
  });
  const sheet = useMemo(
    () =>
      endSheetView({
        breakdown: normalizeMoneyBreakdown(breakdownQuery.data),
        fetching: breakdownQuery.isFetching,
        failed: breakdownQuery.isError,
        reason,
        termsChanged,
      }),
    [breakdownQuery.data, breakdownQuery.isFetching, breakdownQuery.isError, reason, termsChanged],
  );

  const openEnding = (contract: ContractRow) => {
    queryClient.removeQueries({ queryKey: ["contract-money-breakdown", contract.id] });
    setReason("CLIENT_CANCELLED");
    setTermsChanged(false);
    setEnding(contract);
  };
  const closeEnding = () => {
    setEnding(null);
    setTermsChanged(false);
  };

  const endMutation = useMutation({
    mutationFn: async (input: {
      contract: ContractRow;
      reason: TerminationChoice["reason"];
      expectNoPenalty: boolean;
    }) =>
      endActionFor(input.contract) === "withdraw"
        ? contractService.cancelContract(input.contract.id, "Khách rút yêu cầu")
        : contractService.terminateContract(input.contract.id, input.reason, {
            expectNoPenalty: input.expectNoPenalty,
          }),
    onSuccess: (result, input) => {
      closeEnding();
      void queryClient.invalidateQueries({ queryKey: ["client-contracts"] });
      void queryClient.invalidateQueries({ queryKey: ["contract-money", input.contract.id] });
      toast.show(terminateSuccessMessage(result, formatVND), "success");
    },
    onError: (error: any, input) => {
      if (isPtRestrictionLifted(error)) {
        // Not a failure: the trainer is operating again, so the no-fee terms the client saw are
        // gone and nothing was cancelled. Keep the sheet open on the ordinary terms, using the
        // server's fresh preview when it sent one and re-reading the breakdown when it did not.
        const key = ["contract-money-breakdown", input.contract.id];
        const lifted = applyLiftedPreview(queryClient.getQueryData(key), error);
        if (lifted) queryClient.setQueryData(key, lifted);
        else void queryClient.invalidateQueries({ queryKey: key });
        void queryClient.invalidateQueries({ queryKey: ["contract-money", input.contract.id] });
        setReason("CLIENT_CANCELLED");
        setTermsChanged(true);
        return;
      }
      // The server re-counts PT_REPEATED_NO_SHOW itself and answers 403 with the real reason —
      // show that sentence rather than a generic failure.
      toast.show(
        error?.response?.data?.error ?? error?.response?.data?.message ?? "Không thực hiện được",
        "danger",
      );
    },
  });

  return (
    <>
      <ScrollView
        className="flex-1"
        contentContainerStyle={{ paddingBottom: 120, paddingTop: 12 }}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={accent.primary} />
        }
      >
        {contractsQuery.isLoading ? (
          <View className="items-center py-16">
            <ActivityIndicator color={accent.primary} />
          </View>
        ) : contracts.length === 0 ? (
          <EmptyState
            icon={FileText}
            title="Bạn chưa có hợp đồng nào"
            description="Tìm một huấn luyện viên và gửi yêu cầu huấn luyện để bắt đầu."
            actionLabel="Tìm PT"
            onAction={onFindPt}
          />
        ) : (
          <View className="gap-3 px-5">
            {contracts.some((c) => c.status === "ACTIVE") ? (
              <Button variant="secondary" icon={CalendarClock} onPress={() => router.push("/client/services/booking")}>
                Lịch tập với PT
              </Button>
            ) : null}
            {open.length > 0 ? (
              <Text className="font-body-medium text-xs text-muted-foreground">Đang diễn ra</Text>
            ) : null}
            {open.map((contract) => (
              <ContractCard
                key={contract.id}
                contract={contract}
                highlighted={contract.id === highlightId}
                paying={checkout.submitting}
                onPay={() => checkout.choose(contract)}
                onEnd={() => openEnding(contract)}
              />
            ))}

            {past.length > 0 ? (
              <Text className="mt-2 font-body-medium text-xs text-muted-foreground">Đã kết thúc</Text>
            ) : null}
            {past.map((contract) => (
              <ContractCard key={contract.id} contract={contract} highlighted={contract.id === highlightId} />
            ))}
          </View>
        )}
      </ScrollView>

      <BottomSheet
        open={!!ending}
        onClose={closeEnding}
        title={ending && endActionFor(ending) === "withdraw" ? "Rút yêu cầu" : "Chấm dứt hợp đồng"}
      >
        <View className="gap-4 pb-2">
          {/* Long text (no-fee terms, pending-session note) must stay reachable on a 360dp phone, so
              the body scrolls inside the sheet while the buttons stay in view. */}
          <ScrollView
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
            contentContainerStyle={{ gap: 16 }}
          >
            {ending && endActionFor(ending) === "withdraw" ? (
              <Text className="font-body text-sm leading-6 text-foreground">
                Yêu cầu này chưa phát sinh thanh toán, nên rút lại là xong — không có khoản nào phải
                hoàn.
              </Text>
            ) : sheet.phase === "loading" ? (
              <View className="items-center py-6">
                <ActivityIndicator color={accent.primary} />
              </View>
            ) : sheet.phase === "error" ? (
              <Notice tone="danger" text={sheet.intro ?? END_TERMS_TEXT.loadFailed} />
            ) : (
              <>
                {sheet.changedNote ? <Notice tone="warning" text={sheet.changedNote} /> : null}
                {sheet.intro ? (
                  <Text className="font-body text-sm leading-6 text-foreground">{sheet.intro}</Text>
                ) : null}
                {sheet.showReasons
                  ? CLIENT_TERMINATION_CHOICES.map((choice) => {
                      const active = choice.reason === reason;
                      return (
                        <Tappable
                          key={choice.reason}
                          className={`rounded-xl border p-3.5 ${
                            active ? "border-primary bg-primary/10" : "border-border bg-panel"
                          }`}
                          onPress={() => setReason(choice.reason)}
                        >
                          <Text className="font-body-medium text-sm text-foreground">{choice.label}</Text>
                          <Text className="mt-1 font-body text-xs text-muted-foreground">
                            {choice.description}
                          </Text>
                        </Tappable>
                      );
                    })
                  : null}
                {sheet.refund != null ? (
                  <View className="gap-1.5 rounded-xl bg-panel p-3.5">
                    {sheet.unresolvedAmount != null ? (
                      <View className="flex-row justify-between gap-3">
                        <Text className="flex-1 font-body text-xs text-muted-foreground">
                          {END_TERMS_TEXT.unresolvedAmountLabel}
                        </Text>
                        <Text className="font-body text-xs text-foreground">
                          {formatVND(sheet.unresolvedAmount)}
                        </Text>
                      </View>
                    ) : null}
                    <View className="flex-row justify-between gap-3">
                      <Text className="flex-1 font-body-medium text-sm text-foreground">
                        {sheet.refundLabel}
                      </Text>
                      <Text className="font-body-semibold text-sm" style={{ color: accent.primary }}>
                        {formatVND(sheet.refund)}
                      </Text>
                    </View>
                  </View>
                ) : null}
                {sheet.unresolvedNote ? (
                  <Text className="font-body text-xs leading-5 text-muted-foreground">
                    {sheet.unresolvedNote}
                  </Text>
                ) : null}
              </>
            )}
          </ScrollView>

          <View className="flex-row gap-2">
            <Button variant="secondary" className="flex-1" onPress={closeEnding}>
              Để sau
            </Button>
            <Button
              className="flex-1"
              disabled={endMutation.isPending || (terminating && !sheet.canConfirm)}
              onPress={() =>
                ending &&
                endMutation.mutate({
                  contract: ending,
                  reason,
                  expectNoPenalty: terminating && sheet.expectNoPenalty,
                })
              }
            >
              {terminating ? sheet.confirmLabel : "Xác nhận"}
            </Button>
          </View>
        </View>
      </BottomSheet>

      <PaymentMethodSheet
        open={checkout.target != null}
        amount={checkout.target?.price ?? 0}
        title="Thanh toán hợp đồng"
        note="Bạn sẽ được chuyển sang trang của cổng thanh toán. Hợp đồng chỉ được kích hoạt sau khi cổng xác nhận giao dịch thành công."
        submitting={checkout.submitting}
        blockedMessage={checkout.blockedMessage}
        onConfirm={checkout.pay}
        onClose={checkout.close}
      />
    </>
  );
}

function ContractCard({
  contract,
  onEnd,
  onPay,
  paying,
  highlighted,
}: {
  contract: ContractRow;
  highlighted?: boolean;
  onEnd?: () => void;
  onPay?: () => void;
  paying?: boolean;
}) {
  const accent = useWorkspaceAccent();
  const status = contractStatusFor(contract);
  const action = endActionFor(contract);

  // Only an ACTIVE contract has money in escrow worth previewing, and the server is the one that
  // says how much — this never computes a refund locally.
  const breakdownQuery = useQuery({
    queryKey: ["contract-money", contract.id],
    queryFn: () => contractService.getMoneyBreakdown(contract.id),
    enabled: contract.status === "ACTIVE",
  });
  const money = useMemo(
    () => normalizeMoneyBreakdown(breakdownQuery.data),
    [breakdownQuery.data],
  );

  return (
    <Card className={`gap-2 p-4 ${highlighted ? "border-primary bg-primary/5" : ""}`}>
      <View className="flex-row items-start justify-between gap-3">
        <View className="flex-1">
          <Text className="font-display text-base text-foreground" numberOfLines={1}>
            {contract.packageName}
          </Text>
          <Text className="font-body text-xs text-muted-foreground" numberOfLines={1}>
            {contract.ptName}
            {contract.source === "GYM" ? " · qua phòng gym" : ""}
          </Text>
        </View>
        <Badge tone={status.tone}>{status.label}</Badge>
      </View>

      {isIndependentVenue(contract.sessionMode, contract.gymId) ? (
        <Text className="font-body text-xs" style={{ color: designTokens.warning }}>
          {INDEPENDENT_VENUE_NOTE}
        </Text>
      ) : null}

      <Text className="font-body text-sm text-foreground">
        {formatVND(contract.price)}
        <Text className="font-body text-xs text-muted-foreground">
          {` · ${sessionsConsumed(contract)}/${contract.totalSessions} buổi`}
        </Text>
      </Text>

      {contract.status === "ACTIVE" && contract.totalSessions > 0 ? (
        <View className="h-1.5 overflow-hidden rounded-full bg-panel">
          <View
            className="h-full rounded-full"
            style={{
              width: `${Math.round(sessionProgress(contract) * 100)}%`,
              backgroundColor: accent.primary,
            }}
          />
        </View>
      ) : null}

      {status.note ? (
        <Text className="font-body text-xs text-muted-foreground">{status.note}</Text>
      ) : null}

      {isPausedByAdmin(contract) ? <Notice tone="warning" text={PAUSED_BY_ADMIN_NOTICE} /> : null}

      {contract.status === "PENDING_PAYMENT" ? <CheckoutSummary contractId={contract.id} /> : null}

      {/* Hợp đồng gắn chi nhánh gym: ngày hết hạn gói hội viên + "Gia hạn gói hội viên" (chỉ hợp đồng còn sống). */}
      {contract.gymId && ["ACTIVE", "PENDING_PAYMENT", "PENDING_REVIEW"].includes(contract.status) ? (
        <ContractMembershipRenewal gymId={contract.gymId} contractEndIso={contract.endDate} />
      ) : null}

      {contract.status === "PENDING_PAYMENT" ? (
        <Text className="font-body text-xs text-muted-foreground">
          Hợp đồng chỉ bắt đầu sau khi cổng thanh toán xác nhận giao dịch.
        </Text>
      ) : null}

      {contract.status === "REJECTED" && contract.rejectionReason ? (
        <Text className="font-body text-xs text-muted-foreground">
          {`Lý do: ${contract.rejectionReason}`}
        </Text>
      ) : null}

      {money?.refundIfCancelledNow != null ? (
        <Text className="font-body text-xs text-muted-foreground">
          {`Dừng bây giờ được hoàn khoảng ${formatVND(money.refundIfCancelledNow)}`}
        </Text>
      ) : null}

      <View className="flex-row flex-wrap gap-2">
        {contract.status === "PENDING_PAYMENT" && onPay ? (
          <Button size="sm" disabled={paying} onPress={onPay}>
            Thanh toán
          </Button>
        ) : null}
        {contract.status === "ACTIVE" ? (
          <Button
            variant="secondary"
            size="sm"
            icon={CalendarClock}
            onPress={() => router.push("/client/services/booking")}
          >
            Buổi tập
          </Button>
        ) : null}
        {action && onEnd ? (
          <Button variant="secondary" size="sm" onPress={onEnd}>
            {action === "withdraw" ? "Rút yêu cầu" : "Chấm dứt hợp đồng"}
          </Button>
        ) : null}
      </View>
    </Card>
  );
}

/**
 * P3.6 — what the client is about to pay for, read from `GET /contracts/:id/checkout-context`: the
 * amount the server will charge, the payment deadline and anything its re-check flagged. Display
 * only — nothing is computed here, and a failed read just hides the block (the pay button and the
 * server's own checks are unaffected).
 */
function CheckoutSummary({ contractId }: { contractId: string }) {
  const query = useQuery({
    queryKey: ["contract-checkout-context", contractId],
    queryFn: () => contractService.getCheckoutContext(contractId),
    staleTime: 0,
    retry: 1,
  });
  const summary = useMemo(() => normalizeCheckoutContext(query.data), [query.data]);
  const gymQuery = useQuery({
    queryKey: ["gym", summary?.gymId],
    queryFn: () => gymService.getGym(summary!.gymId!),
    enabled: !!summary?.gymId,
  });
  if (!summary) return null;
  const gymName = summary.gymId ? ((gymQuery.data as any)?.name ?? null) : null;
  const rows: [string, string][] = [];
  rows.push(["Gói", summary.packageName]);
  if (summary.amount != null) rows.push(["Số tiền thanh toán", formatVND(summary.amount)]);
  if (gymName) rows.push(["Phòng gym", String(gymName)]);
  if (summary.paymentDueLabel) rows.push(["Hạn thanh toán", summary.paymentDueLabel]);
  return (
    <View className="gap-2 rounded-xl border border-border bg-panel p-3">
      <Text className="font-body-semibold text-xs uppercase tracking-wider text-muted-foreground">
        Trước khi thanh toán
      </Text>
      {rows.map(([label, value]) => (
        <View key={label} className="flex-row items-start justify-between gap-3">
          <Text className="font-body text-xs text-muted-foreground">{label}</Text>
          <Text className="flex-1 text-right font-body-medium text-xs text-foreground">{value}</Text>
        </View>
      ))}
      {summary.warnings.map((warning) => (
        <Notice key={warning} tone="warning" text={warning} />
      ))}
    </View>
  );
}

/** gym-service answers `{ error: { code, message } }` (some older routes a bare string). */
function gymError(error: any, fallback: string): string {
  const e = error?.response?.data?.error;
  return (typeof e === "string" ? e : e?.message) || fallback;
}
