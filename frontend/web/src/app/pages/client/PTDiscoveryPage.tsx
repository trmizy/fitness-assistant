import { useState, useEffect, useMemo, useRef, useCallback } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import {
  MagnifyingGlassIcon as Search,
  MedalIcon as Award,
  FunnelIcon as Filter,
  CheckIcon as Check,
  CircleNotchIcon as Loader2,
  UsersIcon as Users,
  ChatTextIcon as MessageSquare,
  ClockIcon as Clock,
  XIcon as X,
  GlobeIcon as Globe,
  MapPinIcon as MapPin,
  LinkedinLogoIcon as Linkedin,
  InstagramLogoIcon as Instagram,
  StarIcon as StarSolid,
  NavigationArrowIcon as Navigation,
  InfoIcon as Info,
} from "@phosphor-icons/react";
import { useQuery, useMutation, useQueryClient, useInfiniteQuery } from "@tanstack/react-query";
import { mergeUniquePages, nextCursorParam } from "../../utils/ptPaging";
import { isSafeHttpUrl } from "../../utils/safeUrl";
import { fullName } from "../../utils/fullName";
import { useApp } from "../../context/AppContext";
import { SearchRegionBar, type GpsStatus, type RegionItem } from "../../components/location/SearchRegionBar";
import {
  DEFAULT_RADIUS_KM,
  buildPtSearchBody,
  formatPtDistanceBadge,
  isCursorResetError,
  isSearchRegionReady,
  nextRadiusStep,
  normalizeVnCoords,
  ptDiscoveryKeys,
  resolveEffectiveScope,
  type Coords,
  type PtServiceMode,
  type PtSortBy,
} from "../../utils/discoverySearch";
import {
  profileService,
  chatService,
  contractService,
  locationService,
  ptServicePackageService,
} from "../../services/api";
import { toast } from "sonner";
import { formatVND } from "../../utils/currency";
import { ListingImage } from "../../components/listing/ListingImage";
import { PACKAGE_CHANGED_MESSAGE, PACKAGE_CHANGED_TITLE, isPtGone, readPackageChanged } from "../../utils/listingErrors";
import { QUICK_FILTERS } from "../../constants/specialties";
import { optionLabel, TARGET_GROUP_OPTIONS, TRAINING_GOAL_OPTIONS } from "../../utils/ptListing";
import { Stars } from "../../components/gym/Stars";
import { NewTrainerBadge } from "../../components/ui/NewTrainerBadge";
import { isNewTrainerPt } from "../../utils/ptNewTrainer";
import { GymDetailModal } from "../../components/gym/GymDetailModal";
import { buildPtRequestResumePath, parsePtRequestResume } from "../../utils/paymentReturn";
import { readPtDeepLinkId, stripPtDeepLinkParams } from "../../utils/ptDeepLink";
import {
  normalizeGymOptions,
  pickableGym,
  readEligibilityRefusal,
  type EligibilityReason,
} from "../../utils/contractGymOptions";
import { Modal, ModalTitle, ModalClose } from "../../components/ui/Modal";
import { IndependentVenueDialog } from "../../components/booking/IndependentVenueDialog";
import {
  INDEPENDENT_VENUE_NOTE,
  isIndependentVenue,
  readIndependentVenueRequired,
  venueAckField,
  venueGate,
} from "../../utils/independentVenue";
import { PtBookableSchedule } from "../../components/booking/PtBookableSchedule";
import { PtWeeklySchedule } from "../../components/booking/PtWeeklySchedule";
import { ActivePill } from "../../components/ui/ActivePill";
import { ContentTabs, PanelIf } from "../../components/ui/nav/ContentTabs";
import { isWebPresentation } from "../../utils/webPresentation";
import { FilterChips } from "../../components/ui/nav/FilterChips";

// WEB UI prototype: web gets the shared navigation patterns; the previous markup is only reachable via the DEV `?ui=legacy` preview.
const WEB_UI = isWebPresentation();

const isValidPrice = (p: unknown): p is number =>
  typeof p === "number" && p > 0;

const emptyPriceFilters = {
  q: "",
  minPrice: "",
  maxPrice: "",
};

const PT_SORT_OPTIONS: { value: PtSortBy; label: string }[] = [
  { value: "default", label: "Đề xuất cho bạn" },
  { value: "distance", label: "Gần nhất" },
  { value: "ratingDesc", label: "Đánh giá cao nhất" },
  { value: "priceAsc", label: "Giá thấp nhất" },
  { value: "priceDesc", label: "Giá cao nhất" },
  { value: "nameAsc", label: "Tên A–Z" },
];

function serviceModeLabel(mode?: string) {
  if (mode === "ONLINE") return "Online qua video call";
  if (mode === "OFFLINE") return "Offline tại phòng gym";
  if (mode === "HYBRID") return "Cả online và offline";
  return undefined;
}

function getLowestPerSessionPrice(app: any): number | null {
  // Listing Management: the public DTO derives this from the live packages (fromPricePerSession).
  if (isValidPrice(app?.fromPricePerSession)) return app.fromPricePerSession;
  const prices = [
    app?.onlinePricePerSession,
    app?.offlinePricePerSession,
    app?.desiredSessionPrice,
  ].filter(isValidPrice) as number[];
  return prices.length > 0 ? Math.min(...prices) : null;
}

function safeParseSocialLinks(raw: any): Record<string, string> {
  if (!raw) return {};
  if (typeof raw === "object" && !Array.isArray(raw))
    return raw as Record<string, string>;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw);
    } catch {
      return {};
    }
  }
  return {};
}

// Chips and their filter values are the same strings now — the two arrays used to be kept
// in step by hand, which is how "Strength" ended up in one and not the other.
const filters = ["Tất cả", ...QUICK_FILTERS];
const filterValues = ["All", ...QUICK_FILTERS];

export function PTDiscoveryPage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const { user, isAuthenticated } = useApp();
  const userId = isAuthenticated ? (user?.id ?? null) : null;
  const ptKeys = ptDiscoveryKeys(userId);

  const [activeFilter, setActiveFilter] = useState("All");
  const [mode, setMode] = useState<PtServiceMode>("ANY");
  const [sortBy, setSortBy] = useState<PtSortBy>("default");
  const [selectedId, setSelectedId] = useState<string | null>(searchParams.get("ptId"));
  // `?ptId=` is a deep link (AI Coach card "Xem hồ sơ & đặt lịch", notifications). This page is often already mounted when the
  // link is followed, so the initial value above is not enough: follow every change of the param. Closing a profile clears it from
  // the URL (see selectPt) so that opening the same trainer again is a real change, not a stale no-op.
  const urlPtId = readPtDeepLinkId(searchParams);
  useEffect(() => {
    if (urlPtId) setSelectedId(urlPtId);
  }, [urlPtId]);
  const selectPt = useCallback(
    (id: string | null) => {
      setSelectedId(id);
      if (id === null) setSearchParams((prev) => stripPtDeepLinkParams(prev), { replace: true });
    },
    [setSearchParams],
  );
  const [messagingPT, setMessagingPT] = useState(false);

  // Region & explicit GPS state (isolated per userId, GPS never stored on profile or URL)
  const [provinceCode, setProvinceCode] = useState<number | null>(null);
  const [wardCode, setWardCode] = useState<number | null>(null);
  const [national, setNational] = useState(true);
  const [radiusKm, setRadiusKm] = useState<number>(DEFAULT_RADIUS_KM);
  const [gpsCoords, setGpsCoords] = useState<Coords | null>(null);
  const [gpsStatus, setGpsStatus] = useState<GpsStatus>("idle");
  const [wards, setWards] = useState<RegionItem[]>([]);
  const [cursorResetSeq, setCursorResetSeq] = useState(0);
  const [listUpdatedNotice, setListUpdatedNotice] = useState(false);
  const hydratedUserRef = useRef<string | null>(null);
  // The user id whose saved region has been applied to the state above. The first search waits for it so a
  // stale scope:"national" request is never sent before the saved area resolves.
  const [regionHydratedFor, setRegionHydratedFor] = useState<string | null>(null);
  const userChangedRegionRef = useRef(false);
  // Mirrors this page's own `lg` (1024px) breakpoint exactly (the list/detail layout
  // switches from flex-col to flex-row there) — deliberately not the shared useIsMobile
  // hook, which is pinned to 768px and would disagree with this page's own CSS between
  // 768–1024px. Drives whether the detail panel below renders inline (desktop) or as a
  // portaled bottom-sheet modal (mobile) — see its own comment for why a portal at all.
  const [isDesktopView, setIsDesktopView] = useState(
    () => typeof window !== "undefined" && window.innerWidth >= 1024,
  );
  useEffect(() => {
    const mql = window.matchMedia("(min-width: 1024px)");
    const onChange = () => setIsDesktopView(mql.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);

  // Detail modal — 3 tabs instead of one long stacked scroll: profile info, pricing, and
  // reviews were competing for the same space, pushing pricing (the actual call to action)
  // an unpredictable distance down depending on how much bio/certs/reviews a given PT has.
  const [detailTab, setDetailTab] = useState<"detail" | "pricing" | "reviews">(
    "detail",
  );
  useEffect(() => setDetailTab("detail"), [selectedId]);

  // 409 PACKAGE_CHANGED: the package was edited (and approved) after this page loaded it. `current` is the package
  // as the server holds it now, when the body carried one.
  const [packageChanged, setPackageChanged] = useState<{ current: Record<string, any> | null } | null>(null);

  // Filter panel state (server-side filters via POST /profile/pts/search)
  const [filterOpen, setFilterOpen] = useState(false);
  const [activeFilters, setActiveFilters] = useState(emptyPriceFilters);
  const [pendingFilters, setPendingFilters] = useState(emptyPriceFilters);

  useEffect(() => {
    const q = pendingFilters.q;
    const t = window.setTimeout(() => {
      setActiveFilters((prev) => (prev.q === q ? prev : { ...prev, q }));
    }, 250);
    return () => window.clearTimeout(t);
  }, [pendingFilters.q]);

  // Clear local search region & GPS state immediately when logged-in account changes
  const selectionOwnerRef = useRef(userId);
  useEffect(() => {
    // Keep a PT opened by a deep link (`?ptId=` from the AI coach card or a notification) when the session
    // merely finishes loading (undefined -> id); drop it only on a real switch to ANOTHER account.
    const previousUser = selectionOwnerRef.current;
    selectionOwnerRef.current = userId;
    const switchedAccount = Boolean(previousUser) && previousUser !== userId;
    hydratedUserRef.current = null;
    userChangedRegionRef.current = false;
    setProvinceCode(null);
    setWardCode(null);
    setNational(true);
    setRadiusKm(DEFAULT_RADIUS_KM);
    setGpsCoords(null);
    setGpsStatus("idle");
    setWards([]);
    if (switchedAccount) setSelectedId(null);
    setActiveFilter("All");
    setActiveFilters(emptyPriceFilters);
    setPendingFilters(emptyPriceFilters);
    setCursorResetSeq(0);
    setListUpdatedNotice(false);
  }, [userId]);

  const { data: provinces = [] } = useQuery<RegionItem[]>({
    queryKey: ["locations", "provinces"],
    queryFn: () => locationService.getProvinces(),
    staleTime: 24 * 60 * 60_000,
  });

  const {
    data: profileRegion,
    isSuccess: profileRegionLoaded,
    isError: profileRegionFailed,
  } = useQuery<{ searchProvinceCode?: number | null; searchWardCode?: number | null } | null>({
    queryKey: ptKeys.profileRegion(),
    queryFn: async () => (await profileService.getProfile())?.profile ?? null,
    enabled: !!userId,
    staleTime: 60_000,
  });

  useEffect(() => {
    if (!userId || !profileRegionLoaded || hydratedUserRef.current === userId) return;
    hydratedUserRef.current = userId;
    setRegionHydratedFor(userId);
    if (userChangedRegionRef.current) return;
    const pCode = typeof profileRegion?.searchProvinceCode === "number" ? profileRegion.searchProvinceCode : null;
    const wCode = pCode && typeof profileRegion?.searchWardCode === "number" ? profileRegion.searchWardCode : null;
    setProvinceCode(pCode);
    setWardCode(wCode);
    setNational(!pCode);
    if (pCode) {
      locationService.getWards(pCode).then(setWards).catch(() => setWards([]));
    } else {
      setWards([]);
    }
  }, [userId, profileRegion, profileRegionLoaded]);

  const regionReady = isSearchRegionReady({ userId, hydratedForUserId: regionHydratedFor, profileRegionFailed });

  const saveRegionMutation = useMutation({
    mutationFn: (payload: { searchProvinceCode: number | null; searchWardCode: number | null }) =>
      profileService.updateProfile(payload),
    onSuccess: (res: any, payload) => {
      queryClient.setQueryData(ptKeys.profileRegion(), (prev: any) => ({
        ...(prev ?? {}),
        ...(res?.profile ?? {}),
        searchProvinceCode: payload.searchProvinceCode,
        searchWardCode: payload.searchWardCode,
      }));
    },
    onError: () => {
      toast.error("Không thể lưu khu vực tìm kiếm");
    },
  });

  // Request coaching modal state
  const [showRequestModal, setShowRequestModal] = useState(false);
  const [selectedPackage, setSelectedPackage] = useState<any>(null);
  const [requestMessage, setRequestMessage] = useState("");
  // Which partner gym the sessions run at. "" means independent — the PT keeps the gym's
  // share. This choice sets the contract's revenue split, so it is asked explicitly rather
  // than guessed from the trainer's listed locations.
  const [selectedGymId, setSelectedGymId] = useState("");
  // N15M-14: the venue is outside Gymini -> the client must press "Tôi đồng ý" before the request can be sent.
  const [venueDialog, setVenueDialog] = useState(false);
  const [venueAck, setVenueAck] = useState(false);
  // P3.6: the server's own 422 on the membership rule (wins over what was shown before sending),
  // and the branch whose membership plans are open on top of the request dialog.
  const [eligibilityRefusal, setEligibilityRefusal] = useState<{
    reason: EligibilityReason;
    message: string;
  } | null>(null);
  const [membershipGymId, setMembershipGymId] = useState<string | null>(null);
  const [lowAvailabilityData, setLowAvailabilityData] = useState<{
    availableSlots: number;
    packageSessions: number;
    nearestAvailableSlot: { date: string; startTime: string } | null;
  } | null>(null);

  const handleSelectNational = () => {
    userChangedRegionRef.current = true;
    setNational(true);
    setProvinceCode(null);
    setWardCode(null);
    setWards([]);
    setGpsCoords(null);
    setGpsStatus("idle");
    setListUpdatedNotice(false);
    if (userId) {
      saveRegionMutation.mutate({ searchProvinceCode: null, searchWardCode: null });
    }
  };

  const handleSelectProvince = async (code: number | null) => {
    if (!code) {
      handleSelectNational();
      return;
    }
    userChangedRegionRef.current = true;
    setNational(false);
    setProvinceCode(code);
    setWardCode(null);
    setGpsCoords(null);
    setGpsStatus("idle");
    setListUpdatedNotice(false);
    if (userId) {
      saveRegionMutation.mutate({ searchProvinceCode: code, searchWardCode: null });
    }
    const ws = await locationService.getWards(code).catch(() => []);
    setWards(ws);
  };

  const handleSelectWard = (code: number | null) => {
    userChangedRegionRef.current = true;
    setNational(false);
    setWardCode(code);
    setGpsCoords(null);
    setGpsStatus("idle");
    setListUpdatedNotice(false);
    if (userId && provinceCode) {
      saveRegionMutation.mutate({ searchProvinceCode: provinceCode, searchWardCode: code });
    }
  };

  const handleRequestGps = () => {
    if (typeof navigator === "undefined" || !navigator.geolocation) {
      setGpsStatus("unsupported");
      return;
    }
    userChangedRegionRef.current = true;
    setGpsStatus("locating");
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const rounded = normalizeVnCoords({ lat: pos.coords.latitude, lng: pos.coords.longitude });
        if (!rounded) {
          toast.error("Tọa độ hiện tại nằm ngoài phạm vi hỗ trợ tại Việt Nam");
          setGpsStatus("idle");
          return;
        }
        setGpsCoords(rounded);
        setGpsStatus("granted");
        setNational(false);
        setListUpdatedNotice(false);
      },
      () => setGpsStatus("denied"),
      { enableHighAccuracy: true, timeout: 10_000 },
    );
  };

  const handleClearGps = () => {
    setGpsCoords(null);
    setGpsStatus("idle");
    if (!provinceCode) setNational(true);
  };

  const applyFilters = () => {
    setActiveFilters(pendingFilters);
    setFilterOpen(false);
  };

  const clearFilters = () => {
    setPendingFilters(emptyPriceFilters);
    setActiveFilters(emptyPriceFilters);
    setActiveFilter("All");
    setMode("ANY");
    setSortBy("default");
  };

  const handleMessage = async (ptUserId: string) => {
    try {
      setMessagingPT(true);
      const data = await chatService.createDirectConversation(ptUserId);
      const conversationId = data?.id || data?.conversation?.id;
      if (conversationId) {
        navigate(`/client/chat?conversationId=${conversationId}`);
      } else {
        // 2xx but no id: previously this silently did nothing, leaving the button
        // looking broken with no clue why.
        toast.error("Máy chủ không trả về mã cuộc hội thoại");
      }
    } catch (err: any) {
      // Surface the real reason — a bare "không thể" gives nothing to act on, and on a
      // phone there is no console to check. Covers all three failure shapes: an HTTP
      // error from the server, a transport failure (offline/timeout/wrong server
      // address), and anything else.
      const status = err?.response?.status;
      const serverMsg =
        err?.response?.data?.error?.message ??
        err?.response?.data?.error ??
        err?.response?.data?.message;
      toast.error(
        status
          ? `Không thể bắt đầu cuộc hội thoại (${status}${serverMsg ? `: ${serverMsg}` : ""})`
          : `Không thể kết nối máy chủ: ${err?.message ?? "lỗi không rõ"}`,
      );
    } finally {
      setMessagingPT(false);
    }
  };

  const requestMutation = useMutation({
    mutationFn: (data: any) => contractService.requestContract(data),
    onSuccess: () => {
      toast.success(
        "Yêu cầu huấn luyện đã được gửi! Huấn luyện viên sẽ xem xét yêu cầu của bạn.",
      );
      setShowRequestModal(false);
      setRequestMessage("");
      setSelectedPackage(null);
      setSelectedGymId("");
      setVenueAck(false);
      setVenueDialog(false);
      setEligibilityRefusal(null);
      setLowAvailabilityData(null);
      queryClient.invalidateQueries({ queryKey: ["client-contracts"] });
    },
    onError: (err: any) => {
      if (readIndependentVenueRequired(err)) {
        // The server asks for the acknowledgement (e.g. the package switched to offline after this page loaded).
        setVenueAck(false);
        setVenueDialog(true);
        return;
      }
      const changed = readPackageChanged(err);
      if (changed) {
        setPackageChanged(changed);
        setLowAvailabilityData(null);
        setEligibilityRefusal(null);
        queryClient.invalidateQueries({ queryKey: ptKeys.packages(selectedId) });
        queryClient.invalidateQueries({ queryKey: ptKeys.all });
        queryClient.invalidateQueries({
          queryKey: ptKeys.detail(selectedId, {
            areaProvince: national ? null : provinceCode,
            areaWard: national ? null : wardCode,
          }),
        });
        return;
      }
      const refused = readEligibilityRefusal(err);
      if (refused) {
        // The server is the authority: show its verdict and re-read the branch list so the
        // per-branch status matches it.
        setEligibilityRefusal(refused);
        setLowAvailabilityData(null);
        refetchGymOptions();
        return;
      }
      if (
        err?.response?.status === 409 &&
        err?.response?.data?.code === "LOW_AVAILABILITY"
      ) {
        setLowAvailabilityData({
          availableSlots: err.response.data.availableSlots,
          packageSessions: err.response.data.packageSessions,
          nearestAvailableSlot: err.response.data.nearestAvailableSlot ?? null,
        });
      } else {
        toast.error(err?.response?.data?.error || "Không thể gửi yêu cầu");
      }
    },
  });

  const handleRequestCoaching = (pkg: any) => {
    setSelectedPackage(pkg);
    setLowAvailabilityData(null);
    setEligibilityRefusal(null);
    setSelectedGymId("");
    setVenueAck(false);
    setVenueDialog(false);
    setShowRequestModal(true);
  };

  const submitRequest = (acknowledgedLowAvailability = false, venueAcked = venueAck) => {
    if (!selectedPT || !selectedPackage) return;
    
    // Only an offline package can run at a gym; an online one never carries a gym share. A branch
    // the server flagged as not eligible is never sent (and a stale pick is dropped).
    const gymId =
      selectedPackage.sessionMode === "OFFLINE" && pickedGym ? pickedGym.gymId : undefined;

    // N15M-14: a venue outside Gymini -> show the warning first; nothing is sent until the client agrees.
    const venue = { sessionMode: selectedPackage.sessionMode, gymId, acknowledged: venueAcked };
    if (venueGate(venue) === "dialog") {
      setVenueDialog(true);
      return;
    }

    requestMutation.mutate({
      ptUserId: selectedPT.userId,
      packageId: selectedPackage.id,
      clientMessage: requestMessage || undefined,
      gymId,
      acknowledgedLowAvailability,
      ...venueAckField(venue),
      // The version of the package as this page showed it: a package edited since then answers 409 PACKAGE_CHANGED.
      ...(Number.isInteger(selectedPackage.version) ? { expectedPackageVersion: selectedPackage.version } : {}),
    });
  };

  /**
   * P3.6 - branches for this trainer + package, with the client's own membership facts per branch
   * (and the server's per-branch eligibility once it sends one). Facts only: nothing is computed
   * here. Keyed by trainer + package; the whole cache is cleared on account switch (AppContext).
   */
  const activeRegionParams = national
    ? undefined
    : provinceCode
      ? { areaProvince: provinceCode, ...(wardCode ? { areaWard: wardCode } : {}) }
      : undefined;

  const {
    data: gymOptionsRaw,
    isLoading: gymOptionsLoading,
    isError: gymOptionsError,
    refetch: refetchGymOptions,
  } = useQuery<any>({
    queryKey: ptKeys.gymOptions(selectedId, selectedPackage?.id ?? null),
    queryFn: () => contractService.getGymOptions(selectedId!, selectedPackage.id),
    enabled: !!selectedId && showRequestModal && !!selectedPackage,
    staleTime: 0,
  });
  const gymOptionsView = gymOptionsRaw ? normalizeGymOptions(gymOptionsRaw) : null;
  const pickedGym = pickableGym(gymOptionsView, selectedGymId || null);

  const { data: packagesData, isLoading: packagesLoading } = useQuery({
    queryKey: ptKeys.packages(selectedId),
    queryFn: () => ptServicePackageService.getPackagesForPT(selectedId!),
    enabled: !!selectedId,
  });

  // Back from buying a gym membership (see PaymentResultPage "Quay lại đặt gói PT"): reopen THIS trainer, THIS package's request step and the
  // same branch. Runs once; the server re-validates the branch (pickableGym drops it if it is still not selectable).
  const resumeRef = useRef(parsePtRequestResume(searchParams));
  const resumeSelectedRef = useRef(false);
  useEffect(() => {
    const r = resumeRef.current;
    if (!r || !userId || resumeSelectedRef.current) return;
    resumeSelectedRef.current = true;
    setSelectedId(r.ptId);
  }, [userId]);
  useEffect(() => {
    const r = resumeRef.current;
    if (!r || !userId || !resumeSelectedRef.current || selectedId !== r.ptId || !Array.isArray(packagesData)) return;
    resumeRef.current = null;
    const pkg = packagesData.find((p: any) => p.id === r.packageId);
    if (!pkg) return;
    handleRequestCoaching(pkg);
    if (r.gymId) setSelectedGymId(r.gymId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId, selectedId, packagesData]);

  // Only carries what the list row doesn't already have — recentReviews — but fetched
  // whenever a PT is opened since the list endpoint has no comments at all.
  const { data: ptDetail, isLoading: ptDetailLoading, error: ptDetailError } = useQuery({
    queryKey: ptKeys.detail(selectedId, activeRegionParams),
    queryFn: () => profileService.getPTDetail(selectedId!, activeRegionParams),
    enabled: !!selectedId,
  });

  // 404 on the detail: the trainer was hidden / suspended / is no longer approved (the id cannot be probed past the list).
  const ptGone = !!selectedId && !!ptDetailError && isPtGone(ptDetailError);

  const effectiveScope = resolveEffectiveScope({
    national,
    hasGps: !!gpsCoords,
    provinceCode,
    wardCode,
  });

  const searchBody = useMemo(
    () =>
      buildPtSearchBody({
        gpsCoords,
        provinceCode,
        wardCode,
        national,
        radiusKm,
        mode,
        sortBy,
        q: activeFilters.q,
        specialties: activeFilter === "All" ? [] : [activeFilter],
        minPrice: activeFilters.minPrice ? Number(activeFilters.minPrice) : null,
        maxPrice: activeFilters.maxPrice ? Number(activeFilters.maxPrice) : null,
        limit: 20,
      }),
    [gpsCoords, provinceCode, wardCode, national, radiusKm, mode, sortBy, activeFilters, activeFilter],
  );

  const {
    data: ptsData,
    isLoading: searchLoading,
    isError,
    error,
    hasNextPage,
    fetchNextPage,
    isFetchingNextPage,
    isFetchNextPageError,
  } = useInfiniteQuery({
    queryKey: ptKeys.search(searchBody, cursorResetSeq),
    enabled: regionReady,
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage: any) => nextCursorParam(lastPage),
    queryFn: ({ pageParam }) =>
      profileService.searchPTs({
        ...searchBody,
        ...(pageParam ? { cursor: pageParam } : {}),
      }),
  });

  // While the saved region is still resolving the query is disabled (not "loading"): show the skeleton, never "no results".
  const isLoading = searchLoading || !regionReady;

  // 409 CURSOR_EXPIRED / CURSOR_FILTER_MISMATCH: reload from page 1 cleanly + notify user
  useEffect(() => {
    const code = isCursorResetError(error);
    if (!code || (!isError && !isFetchNextPageError)) return;
    toast.info("Danh sách đã cập nhật");
    setListUpdatedNotice(true);
    setCursorResetSeq((s) => s + 1);
  }, [error, isError, isFetchNextPageError]);

  const ptsList = useMemo(
    () => mergeUniquePages(ptsData?.pages, (p: any) => p?.pts, (pt: any) => pt.userId),
    [ptsData?.pages],
  );

  const appliedScope = ptsData?.pages?.[ptsData.pages.length - 1]?.appliedScope ?? effectiveScope;
  const selectedWardName = wards.find((w) => w.code === wardCode)?.name ?? null;
  const expandToKm = effectiveScope === "near" ? nextRadiusStep(radiusKm) : null;
  const hasSecondaryFilters = !!(activeFilters.minPrice || activeFilters.maxPrice || mode !== "ANY" || sortBy !== "default" || activeFilter !== "All");

  const selectedPT = ptsList.find((pt: any) => pt.userId === selectedId)
    ?? (ptDetail?.userId === selectedId ? ptDetail : undefined);

  return (
    <div className="p-4 md:p-6 pb-20 md:pb-6 max-w-7xl mx-auto space-y-5">
      <div>
        <h1 className="text-zinc-100 flex items-center gap-2 text-xl font-bold">
          <Search className="w-5 h-5 text-green-400" /> Tìm PT
        </h1>
        <p className="text-zinc-500 text-sm mt-0.5">
          Khám phá các huấn luyện viên cá nhân được chứng nhận và bắt đầu hành
          trình huấn luyện của bạn
        </p>
      </div>

      {/* Search, mode, sort & price filter controls */}
      <div className="flex flex-col sm:flex-row gap-2.5">
        <div className="flex items-center gap-2 bg-zinc-900 border border-zinc-700/60 rounded-xl px-4 py-2.5 flex-1 min-w-0">
          <Search className="w-4 h-4 text-zinc-500 shrink-0" />
          <input
            aria-label="Tìm huấn luyện viên"
            value={pendingFilters.q}
            onChange={(e) =>
              setPendingFilters((prev) => ({ ...prev, q: e.target.value }))
            }
            onKeyDown={(e) => e.key === "Enter" && applyFilters()}
            placeholder="Tìm theo tên hoặc chuyên môn…"
            className="flex-1 min-w-0 text-sm outline-none text-zinc-300 placeholder-zinc-600 bg-transparent"
          />
          {pendingFilters.q && (
            <button
              type="button"
              aria-label="Xóa từ khóa tìm PT"
              onClick={() => {
                setPendingFilters((prev) => ({ ...prev, q: "" }));
                setActiveFilters((prev) => ({ ...prev, q: "" }));
              }}
              className="text-zinc-600 hover:text-zinc-400 shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        <div className="flex gap-2 flex-wrap sm:flex-nowrap">
          <select
            aria-label="Chế độ tập"
            value={mode}
            onChange={(e) => setMode(e.target.value as PtServiceMode)}
            className="flex-1 sm:flex-initial px-3 py-2.5 bg-zinc-900 border border-zinc-700/60 rounded-xl text-sm text-zinc-200 outline-none"
          >
            <option value="ANY">Mọi hình thức</option>
            <option value="OFFLINE">Tại phòng gym</option>
            <option value="ONLINE">Online</option>
            <option value="HYBRID">Cả hai</option>
          </select>

          <select
            aria-label="Sắp xếp PT"
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as PtSortBy)}
            className="flex-1 sm:flex-initial px-3 py-2.5 bg-zinc-900 border border-zinc-700/60 rounded-xl text-sm text-zinc-200 outline-none"
          >
            {PT_SORT_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={() => {
              setPendingFilters(activeFilters);
              setFilterOpen((v) => !v);
            }}
            className={`flex items-center gap-2 px-4 py-2.5 border rounded-xl text-sm transition-colors whitespace-nowrap shrink-0 ${
              activeFilters.minPrice || activeFilters.maxPrice
                ? "border-green-500/60 bg-green-500/10 text-green-400"
                : "border-zinc-700/60 bg-zinc-900 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
            }`}
          >
            <Filter className="w-4 h-4" /> Lọc giá
          </button>
        </div>
      </div>

      {/* Explicit region & opt-in GPS selector */}
      <SearchRegionBar
        scope={effectiveScope}
        national={national}
        provinceCode={provinceCode}
        wardCode={wardCode}
        radiusKm={radiusKm}
        provinces={provinces}
        wards={wards}
        gpsCoords={gpsCoords}
        gpsStatus={gpsStatus}
        savingRegion={saveRegionMutation.isPending}
        onSelectNational={handleSelectNational}
        onSelectProvince={handleSelectProvince}
        onSelectWard={handleSelectWard}
        onRequestGps={handleRequestGps}
        onClearGps={handleClearGps}
        onRadiusChange={(km) => {
          setRadiusKm(km);
          setListUpdatedNotice(false);
        }}
      />

      {/* Price filter panel */}
      {filterOpen && (
        <div className="bg-zinc-900 border border-zinc-800 rounded-xl p-4 space-y-4">
          <div className="flex items-center justify-between pb-2 border-b border-zinc-800">
            <span className="text-sm font-bold text-zinc-100">Khoảng giá mỗi buổi</span>
            <button
              type="button"
              onClick={() => setFilterOpen(false)}
              className="text-zinc-500 hover:text-zinc-300"
              aria-label="Đóng lọc giá"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="text-xs text-zinc-500 mb-1 block">
                Giá tối thiểu (VND)
              </label>
              <input
                type="number"
                min={0}
                placeholder="0"
                value={pendingFilters.minPrice}
                onChange={(e) =>
                  setPendingFilters((prev) => ({
                    ...prev,
                    minPrice: e.target.value,
                  }))
                }
                className="w-full px-3 py-2 bg-zinc-800 border border-zinc-700/60 rounded-lg text-sm text-zinc-200 outline-none"
              />
            </div>
            <div>
              <label className="text-xs text-zinc-500 mb-1 block">
                Giá tối đa (VND)
              </label>
              <input
                type="number"
                min={0}
                placeholder="Không giới hạn"
                value={pendingFilters.maxPrice}
                onChange={(e) =>
                  setPendingFilters((prev) => ({
                    ...prev,
                    maxPrice: e.target.value,
                  }))
                }
                className="w-full px-3 py-2 bg-zinc-800 border border-zinc-700/60 rounded-lg text-sm text-zinc-200 outline-none"
              />
            </div>
          </div>
          <div className="flex gap-2 pt-3 border-t border-zinc-800">
            <button
              type="button"
              onClick={clearFilters}
              className="flex-1 py-2 border border-zinc-700/60 text-zinc-300 text-sm font-semibold rounded-lg hover:bg-zinc-800 transition-colors"
            >
              Xóa bộ lọc
            </button>
            <button
              type="button"
              onClick={applyFilters}
              className="flex-1 py-2 bg-green-500 hover:bg-green-400 text-black text-sm font-bold rounded-lg transition-colors"
            >
              Áp dụng
            </button>
          </div>
        </div>
      )}

      {/* Server-side specialty chips */}
      {WEB_UI ? (
        <FilterChips label="Lọc theo chuyên môn" value={activeFilter} onChange={setActiveFilter} options={filters.map((f, i) => ({ value: filterValues[i], label: f }))} testId="pt-discovery-specialty" />
      ) : (
      <div className="flex gap-2 overflow-x-auto g-scroll-x pb-1">
        {filters.map((f, i) => (
          <button
            key={f}
            type="button"
            onClick={() => setActiveFilter(filterValues[i])}
            className={`px-3 py-1.5 rounded-full text-xs font-semibold whitespace-nowrap transition-all border ${
              activeFilter === filterValues[i]
                ? "bg-green-500 text-black border-green-500"
                : "bg-zinc-900 border-zinc-700/60 text-zinc-400 hover:border-green-500/40 hover:text-zinc-200"
            }`}
          >
            {f}
          </button>
        ))}
      </div>
      )}

      {listUpdatedNotice && (
        <div
          role="status"
          data-testid="pt-list-updated-banner"
          className="flex items-center justify-between gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-300"
        >
          <span className="flex items-center gap-2">
            <Info className="w-4 h-4 text-amber-400 shrink-0" />
            Danh sách đã cập nhật — đã tải lại từ đầu.
          </span>
          <button type="button" onClick={() => setListUpdatedNotice(false)} className="text-amber-300/80 hover:text-amber-200">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      <div>
        {/* PT cards */}
        <div className="space-y-3">
          {isLoading ? (
            <div className="space-y-3" aria-label="Đang tải danh sách PT">
              {[0, 1, 2].map((i) => (
                <div key={i} className="h-28 rounded-xl border border-zinc-800/60 bg-zinc-900 animate-pulse" />
              ))}
            </div>
          ) : isError && ptsList.length === 0 && !isCursorResetError(error) ? (
            <div className="py-10 text-center bg-zinc-900 rounded-2xl border border-red-500/20 space-y-2">
              <p className="text-sm text-red-400">Không tải được danh sách PT. Vui lòng thử lại.</p>
              <button
                type="button"
                onClick={() => setCursorResetSeq((s) => s + 1)}
                className="px-4 py-2 rounded-lg border border-zinc-700 text-xs font-semibold text-zinc-200 hover:bg-zinc-800"
              >
                Thử lại
              </button>
            </div>
          ) : ptsList.length > 0 ? (
            ptsList.map((pt: any) => {
              const lowestPrice = getLowestPerSessionPrice(pt.ptApplication);
              const primaryLoc =
                pt.trainingLocations?.find((l: any) => l.isPrimary) ??
                pt.trainingLocations?.[0];
              const otherLocCount = Math.max(
                0,
                (pt.trainingLocations?.length ?? 0) - 1,
              );
              const locationText = primaryLoc
                ? [
                    primaryLoc.gymName,
                    primaryLoc.ward?.name,
                    primaryLoc.province?.name,
                  ]
                    .filter(Boolean)
                    .join(", ")
                : pt.ptApplication?.serviceMode === "ONLINE"
                  ? "Coaching online"
                  : undefined;
              const badge = formatPtDistanceBadge(pt, {
                selectedWardName,
                appliedScope,
                requestedMode: mode,
              });
              return (
                <button
                  key={pt.userId}
                  type="button"
                  onClick={() =>
                    selectPt(selectedId === pt.userId ? null : pt.userId)
                  }
                  className={`w-full text-left bg-zinc-900 rounded-xl border-2 p-4 transition-all ${selectedId === pt.userId ? "border-green-500 bg-green-500/5" : "border-zinc-800/60 hover:border-zinc-700"}`}
                >
                  <div className="flex items-start gap-3">
                    {pt.coverPhotoUrl ? (
                      <ListingImage url={pt.coverPhotoUrl} alt={`${pt.firstName ?? ""} ${pt.lastName ?? ""}`.trim()} className="w-12 h-12 rounded-xl flex-shrink-0" />
                    ) : (
                      <div className="w-12 h-12 bg-emerald-500/15 border border-emerald-500/20 rounded-xl flex items-center justify-center text-emerald-400 font-bold text-sm flex-shrink-0">
                        {pt.firstName?.[0]}
                        {pt.lastName?.[0]}
                      </div>
                    )}
                    <div className="flex-1 min-w-0">
                      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-1.5 sm:gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-sm font-bold text-zinc-200 truncate">
                              {fullName(pt)}
                            </span>
                            <Award className="w-3.5 h-3.5 text-green-400 shrink-0" />
                            {isNewTrainerPt(pt) && <NewTrainerBadge />}
                          </div>
                          {/* A PT with no reviews shows "Chưa có đánh giá", never 0 stars —
                              an unrated trainer is unknown, not badly rated. */}
                          <div className="flex items-center gap-1.5 text-xs mt-1 flex-wrap">
                            {pt.avgRating != null ? (
                              <>
                                <Stars value={pt.avgRating} size={13} />
                                <span className="text-zinc-400 font-medium">
                                  {pt.avgRating.toFixed(1)}
                                </span>
                                <span className="text-zinc-600">
                                  ({pt.ratingCount})
                                </span>
                              </>
                            ) : (
                              <span className="text-zinc-600">Chưa có đánh giá</span>
                            )}
                            {badge.text && (
                              <span
                                data-testid={`pt-badge-${badge.kind.toLowerCase()}`}
                                className={`inline-flex items-center gap-1 text-[11px] font-semibold px-2 py-0.5 rounded-full border ${
                                  badge.kind === "ONLINE"
                                    ? "bg-emerald-500/10 border-emerald-500/25 text-emerald-400"
                                    : badge.kind === "GPS"
                                      ? "bg-blue-500/10 border-blue-500/25 text-blue-400"
                                      : "bg-zinc-800 border-zinc-700/60 text-zinc-300"
                                }`}
                              >
                                {badge.kind === "ONLINE" ? (
                                  <Globe className="w-3 h-3 shrink-0" />
                                ) : badge.kind === "GPS" ? (
                                  <Navigation className="w-3 h-3 shrink-0" />
                                ) : (
                                  <MapPin className="w-3 h-3 shrink-0" />
                                )}
                                <span className="truncate max-w-[210px] sm:max-w-none">{badge.text}</span>
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-1 text-xs text-zinc-500 mt-1 min-w-0 flex-wrap">
                            {locationText && (
                              <span className="inline-flex items-center gap-1 min-w-0 max-w-full">
                                <MapPin className="w-3 h-3 shrink-0" />
                                <span className="truncate">
                                  {locationText}
                                  {otherLocCount > 0 && ` +${otherLocCount} địa điểm khác`}
                                </span>
                              </span>
                            )}
                            {pt.ptApplication?.yearsOfExperience
                              ? ` · ${pt.ptApplication.yearsOfExperience} kinh nghiệm`
                              : ""}
                          </div>
                        </div>
                        {lowestPrice && (
                          <span className="text-xs font-bold text-green-400 whitespace-nowrap shrink-0">
                            từ {formatVND(lowestPrice)}/buổi
                          </span>
                        )}
                      </div>
                      {pt.ptApplication?.mainSpecialties?.length > 0 && (
                        <div className="flex gap-1.5 mt-2 flex-wrap">
                          {pt.ptApplication.mainSpecialties
                            .slice(0, 3)
                            .map((s: string) => (
                              <span
                                key={s}
                                className="text-[11px] px-2 py-0.5 bg-zinc-800 border border-zinc-700/60 rounded-full text-zinc-400"
                              >
                                {s}
                              </span>
                            ))}
                        </div>
                      )}
                    </div>
                  </div>
                </button>
              );
            })
          ) : (
            <div className="py-12 px-4 text-center bg-zinc-900/50 rounded-2xl border border-zinc-800/60 space-y-4">
              <Users className="w-12 h-12 text-zinc-700 mx-auto" />
              <div className="space-y-1">
                <p className="text-zinc-200 font-bold text-sm">
                  {effectiveScope === "near"
                    ? `Không tìm thấy huấn luyện viên trong bán kính ${radiusKm} km`
                    : "Không tìm thấy PT phù hợp với bộ lọc hiện tại."}
                </p>
                <p className="text-xs text-zinc-500">
                  Thử mở rộng phạm vi bán kính, chuyển sang Toàn quốc hoặc xóa bớt bộ lọc.
                </p>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-2">
                {expandToKm && (
                  <button
                    type="button"
                    data-testid="pt-expand-radius-btn"
                    onClick={() => setRadiusKm(expandToKm)}
                    className="px-4 py-2 rounded-xl bg-green-500 hover:bg-green-400 text-black text-xs font-bold transition-colors"
                  >
                    Mở rộng bán kính lên {expandToKm} km
                  </button>
                )}
                {!national && (
                  <button
                    type="button"
                    data-testid="pt-empty-national-btn"
                    onClick={handleSelectNational}
                    className="px-4 py-2 rounded-xl border border-zinc-700 text-zinc-200 text-xs font-semibold hover:bg-zinc-800 transition-colors"
                  >
                    Tìm toàn quốc
                  </button>
                )}
                {hasSecondaryFilters && (
                  <button
                    type="button"
                    onClick={clearFilters}
                    className="px-4 py-2 rounded-xl border border-zinc-700 text-zinc-300 text-xs font-semibold hover:bg-zinc-800 transition-colors"
                  >
                    Xóa bộ lọc
                  </button>
                )}
              </div>
            </div>
          )}
          {hasNextPage && (
            <button
              type="button"
              data-testid="pts-load-more"
              onClick={() => fetchNextPage()}
              disabled={isFetchingNextPage}
              className="w-full flex items-center justify-center gap-2 py-3 rounded-xl border border-zinc-700/60 bg-zinc-900 text-sm font-semibold text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100 transition-colors disabled:opacity-60"
            >
              {isFetchingNextPage && <Loader2 className="w-4 h-4 animate-spin" />}
              {isFetchingNextPage ? "Đang tải thêm…" : "Xem thêm"}
            </button>
          )}
        </div>

        {/* Detail panel */}
        {selectedPT && !ptGone &&
          (() => {
            const app = selectedPT.ptApplication;
            const ptMode = app?.serviceMode;
            const spk = app?.sessionsPerPackage || 10;
            const certs =
              app?.certificates?.filter((c: any) => c.isCurrentlyValid) || [];
            const socialLinks = safeParseSocialLinks(app?.socialLinks);


            // The page's own route content sits inside AppShell's animated
            // <motion.div> (Framer Motion applies a `transform` there for the page-switch
            // slide/fade — see AppShell.tsx). ANY transform on an ancestor gives
            // `position: fixed` descendants a new containing block, so a plain `fixed
            // inset-0` here would size itself against that div's own content box instead
            // of the real viewport — exactly the "modal pinned near the top, with a dead
            // gap before the bottom nav" bug fixed earlier for the mobile sheet. A portal
            // to document.body is the standard fix (same pattern already used by
            // PlanMarketplacePage's modal): it renders the sheet as a sibling of the
            // animated tree entirely, so `fixed` finally means the actual screen.
            //
            // Desktop used to render this inline, next to the PT list, as a side panel —
            // but that ties the panel's scroll position to the list's: click a PT near the
            // bottom of a long list and the panel (pricing included) opens above the
            // current scroll, invisible until you scroll back up. Now both breakpoints
            // portal to a centered/overlay modal instead — only the shell around `content`
            // (centered dialog vs. bottom sheet) differs.
            const content = (
              <>
                {/* Header */}
                <div className="p-5 border-b border-zinc-800/60">
                  <div className="flex items-start gap-4">
                    {selectedPT.coverPhotoUrl ? (
                      <ListingImage
                        url={selectedPT.coverPhotoUrl}
                        alt={`${selectedPT.firstName ?? ""} ${selectedPT.lastName ?? ""}`.trim() || "Huấn luyện viên"}
                        className="w-16 h-16 rounded-xl flex-shrink-0"
                      />
                    ) : (
                      <div className="w-16 h-16 bg-emerald-500/15 border border-emerald-500/20 rounded-xl flex items-center justify-center text-emerald-400 font-bold text-xl flex-shrink-0">
                        {selectedPT.firstName?.[0]}
                        {selectedPT.lastName?.[0]}
                      </div>
                    )}
                    <div className="flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 flex-wrap">
                          <ModalTitle className="text-zinc-100">
                            {fullName(selectedPT)}
                          </ModalTitle>
                          <span className="flex items-center gap-1 text-xs bg-green-500/10 text-green-400 px-2 py-0.5 rounded-full border border-green-500/20">
                            <Award className="w-3 h-3" /> Đã xác minh
                          </span>
                          {isNewTrainerPt(selectedPT) && <NewTrainerBadge />}
                          {selectedPT.avgRating != null ? (
                            <span className="flex items-center gap-1.5 text-xs text-zinc-400">
                              <Stars value={selectedPT.avgRating} size={13} />
                              {selectedPT.avgRating.toFixed(1)}
                              <span className="text-zinc-600">
                                ({selectedPT.ratingCount} đánh giá)
                              </span>
                            </span>
                          ) : (
                            <span className="text-xs text-zinc-600">
                              Chưa có đánh giá
                            </span>
                          )}
                        </div>
                        <ModalClose className="-mt-1 -mr-2 text-zinc-500 hover:text-zinc-200" />
                      </div>
                      <div className="flex items-center gap-3 text-xs text-zinc-500 mt-1 flex-wrap">
                        {(() => {
                          const pLoc =
                            selectedPT.trainingLocations?.find(
                              (l: any) => l.isPrimary,
                            ) ?? selectedPT.trainingLocations?.[0];
                          const locStr = pLoc
                            ? [
                                pLoc.gymName,
                                pLoc.ward?.name,
                                pLoc.province?.name,
                              ]
                                .filter(Boolean)
                                .join(", ")
                            : ptMode === "ONLINE"
                              ? "Coaching online"
                              : undefined;
                          return locStr ? (
                            <span className="flex items-center gap-1">
                              <MapPin className="w-3 h-3" /> {locStr}
                            </span>
                          ) : null;
                        })()}
                        {app?.yearsOfExperience && (
                          <span className="flex items-center gap-1">
                            <Clock className="w-3 h-3" />{" "}
                            {app.yearsOfExperience} kinh nghiệm
                          </span>
                        )}
                        {serviceModeLabel(ptMode) && (
                          <span className="text-blue-400">
                            {serviceModeLabel(ptMode)}
                          </span>
                        )}
                      </div>
                      {app?.mainSpecialties?.length > 0 && (
                        <div className="flex gap-1.5 mt-2 flex-wrap">
                          {app.mainSpecialties.map((s: string, i: number) => (
                            <span
                              key={`${s}-${i}`}
                              className="text-[11px] px-2 py-0.5 bg-zinc-800 border border-zinc-700/60 rounded-full text-zinc-400"
                            >
                              {s}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                </div>

                {/* Tabs */}
                {WEB_UI ? (
                <ContentTabs idBase="pt-discovery-detail" label="Thông tin huấn luyện viên" value={detailTab} tabs={[{ key: "detail", label: "Chi tiết" },
                      { key: "pricing", label: "Giá gói" },
                      { key: "reviews", label: "Đánh giá" },]} onChange={(k) => setDetailTab(k as typeof detailTab)} testId="pt-discovery-tabs">{null}</ContentTabs>
                ) : (
                <div role="tablist" aria-label="Thông tin huấn luyện viên" className="flex gap-1 bg-zinc-800/60 border-b border-zinc-700/40 p-1">
                  {(
                    [
                      { key: "detail", label: "Chi tiết" },
                      { key: "pricing", label: "Giá gói" },
                      { key: "reviews", label: "Đánh giá" },
                    ] as const
                  ).map((t) => (
                    <button
                      key={t.key}
                      type="button"
                      role="tab"
                      aria-selected={detailTab === t.key}
                      onClick={() => setDetailTab(t.key)}
                      className={`relative flex-1 min-h-10 px-3 py-2 rounded-lg text-sm font-semibold transition-colors ${
                        detailTab === t.key
                          ? "text-black"
                          : "text-zinc-500 hover:text-zinc-300"
                      }`}
                    >
                      {detailTab === t.key && <ActivePill group="pt-discovery-detail" className="rounded-lg bg-green-500 shadow-sm" />}
                      <span className="relative">{t.label}</span>
                    </button>
                  ))}
                </div>
                )}

                <div className="p-5 space-y-5">
                  <PanelIf web={WEB_UI} idBase="pt-discovery-detail" tabKey={detailTab} className="space-y-5">
                  {detailTab === "detail" && (
                    <>
                  <div>
                    <p className="text-sm text-zinc-400 leading-relaxed">
                      {app?.professionalBio ||
                        "Huấn luyện thể hình chuyên nghiệp. Kết nối với huấn luyện viên này để bắt đầu hành trình cá nhân hóa của bạn."}
                    </p>

                    {/* Certifications */}
                    {certs.length > 0 && (
                      <div className="mt-3 flex flex-wrap gap-2">
                        {certs.map((c: any, i: number) => (
                          <span
                            key={`${c.certificateName}-${i}`}
                            className="flex items-center gap-1 text-[10px] px-2 py-1 bg-green-500/5 border border-green-500/15 rounded-lg text-green-400"
                          >
                            <Award className="w-3 h-3" /> {c.certificateName}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Physique photos (Listing Management): published ones only, cover first as the server ordered them */}
                  {(() => {
                    const photos: { id: string; url: string }[] = (ptDetail?.physiquePhotos ?? selectedPT.physiquePhotos ?? []).filter((p: any) => p?.url);
                    if (photos.length === 0) return null;
                    return (
                      <div>
                        <h4 className="text-xs font-bold text-zinc-400 mb-2">Hình ảnh</h4>
                        <div className="grid grid-cols-3 gap-2">
                          {photos.map((p, i) => (
                            <ListingImage key={p.id} url={p.url} alt={`Ảnh ${i + 1} của huấn luyện viên`} className="aspect-square w-full rounded-lg" />
                          ))}
                        </div>
                        <p className="text-[11px] text-zinc-500 mt-1.5">
                          Ảnh minh hoạ ·{" "}
                          <Link
                            to="/attributions"
                            onClick={() => selectPt(null)}
                            className="text-green-400 hover:underline"
                          >
                            Nguồn ảnh &amp; giấy phép
                          </Link>
                        </p>
                      </div>
                    );
                  })()}

                  {/* Education & Work Experience */}
                  {(app?.educationBackground ||
                    app?.previousWorkExperience) && (
                    <div>
                      <h4 className="text-xs font-bold text-zinc-400 mb-2">
                        Kinh nghiệm & Học vấn
                      </h4>
                      <div className="space-y-2 text-sm text-zinc-400 leading-relaxed">
                        {app.educationBackground && (
                          <p>
                            <span className="text-zinc-500 text-xs">
                              Học vấn:{" "}
                            </span>
                            {app.educationBackground}
                          </p>
                        )}
                        {app.previousWorkExperience && (
                          <p>
                            <span className="text-zinc-500 text-xs">
                              Kinh nghiệm:{" "}
                            </span>
                            {app.previousWorkExperience}
                          </p>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Training Methods */}
                  {app?.trainingMethodsApproach && (
                    <div>
                      <h4 className="text-xs font-bold text-zinc-400 mb-2">
                        Phương pháp huấn luyện
                      </h4>
                      <p className="text-sm text-zinc-400 leading-relaxed">
                        {app.trainingMethodsApproach}
                      </p>
                    </div>
                  )}

                  {/* Target groups & Goals */}
                  {((app?.targetClientGroups?.length ?? 0) > 0 ||
                    (app?.primaryTrainingGoals?.length ?? 0) > 0) && (
                    <div>
                      <h4 className="text-xs font-bold text-zinc-400 mb-2">
                        Đối tượng & Mục tiêu
                      </h4>
                      {app.targetClientGroups?.length > 0 && (
                        <div className="flex flex-wrap gap-1.5 mb-1.5">
                          {app.targetClientGroups.map((g: string, i: number) => (
                            <span
                              key={`${g}-${i}`}
                              className="text-[10px] px-2 py-0.5 bg-blue-500/10 border border-blue-500/20 rounded-full text-blue-400"
                            >
                              {optionLabel(TARGET_GROUP_OPTIONS, g)}
                            </span>
                          ))}
                        </div>
                      )}
                      {app.primaryTrainingGoals?.length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {app.primaryTrainingGoals.map((g: string, i: number) => (
                            <span
                              key={`${g}-${i}`}
                              className="text-[11px] px-2 py-0.5 bg-zinc-800 border border-zinc-700/60 rounded-full text-zinc-400"
                            >
                              {optionLabel(TRAINING_GOAL_OPTIONS, g)}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  <PtWeeklySchedule ptUserId={selectedPT.userId} />
                  <PtBookableSchedule ptUserId={selectedPT.userId} />

                  {/* Gym affiliation */}
                  {app?.gymAffiliation && (
                    <div>
                      <h4 className="text-xs font-bold text-zinc-400 mb-1">
                        Phòng gym
                      </h4>
                      <p className="text-sm text-zinc-300">
                        {app.gymAffiliation}
                      </p>
                    </div>
                  )}

                  {/* Social links */}
                  {(app?.linkedinUrl ||
                    app?.websiteUrl ||
                    socialLinks.instagram ||
                    socialLinks.youtube ||
                    socialLinks.tiktok ||
                    socialLinks.facebook) && (
                    <div>
                      <h4 className="text-xs font-bold text-zinc-400 mb-2">
                        Links
                      </h4>
                      <div className="flex flex-wrap gap-2">
                        {app.linkedinUrl && isSafeHttpUrl(app.linkedinUrl) && (
                          <a
                            href={app.linkedinUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="flex items-center gap-1.5 text-xs text-blue-400 hover:text-blue-300 bg-blue-500/10 px-2 py-1 rounded-lg border border-blue-500/20 transition-colors"
                          >
                            <Linkedin className="w-3 h-3" /> LinkedIn
                          </a>
                        )}
                        {app.websiteUrl && isSafeHttpUrl(app.websiteUrl) && (
                          <a
                            href={app.websiteUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="flex items-center gap-1.5 text-xs text-zinc-400 hover:text-zinc-300 bg-zinc-800 px-2 py-1 rounded-lg border border-zinc-700/60 transition-colors"
                          >
                            <Globe className="w-3 h-3" /> Website
                          </a>
                        )}
                        {socialLinks.instagram && (
                          <span className="flex items-center gap-1.5 text-xs text-pink-400 bg-pink-500/10 px-2 py-1 rounded-lg border border-pink-500/20">
                            <Instagram className="w-3 h-3" />{" "}
                            {socialLinks.instagram}
                          </span>
                        )}
                        {socialLinks.youtube && (
                          <span className="flex items-center gap-1.5 text-xs text-red-400 bg-red-500/10 px-2 py-1 rounded-lg border border-red-500/20">
                            YT {socialLinks.youtube}
                          </span>
                        )}
                        {/* facebook/tiktok were already counted in the condition gating this
                            whole section but never actually rendered — a PT with only these
                            two filled in got a "Links" heading with nothing under it. */}
                        {socialLinks.facebook && (
                          <span className="flex items-center gap-1.5 text-xs text-blue-400 bg-blue-500/10 px-2 py-1 rounded-lg border border-blue-500/20">
                            FB {socialLinks.facebook}
                          </span>
                        )}
                        {socialLinks.tiktok && (
                          <span className="flex items-center gap-1.5 text-xs text-zinc-300 bg-zinc-800 px-2 py-1 rounded-lg border border-zinc-700/60">
                            TikTok {socialLinks.tiktok}
                          </span>
                        )}
                      </div>
                    </div>
                  )}
                    </>
                  )}

                  {/* Reviews — the list endpoint only ever sends the avgRating/ratingCount
                      aggregate; the star breakdown and comments themselves come from
                      getPTDetail, fetched only once this modal is open. */}
                  {detailTab === "reviews" && (
                  <div>
                    {ptDetailLoading ? (
                      <div className="flex justify-center py-6">
                        <Loader2 className="w-5 h-5 text-green-500 animate-spin" />
                      </div>
                    ) : (ptDetail?.ratingCount ?? 0) > 0 ? (
                      <>
                        {/* Summary: overall average on the left, 5★→1★ distribution bars on
                            the right — same shape as the familiar Play Store/Amazon rating
                            header, so the breakdown reads at a glance before scrolling into
                            individual comments. */}
                        <div className="flex items-center gap-5 pb-4 mb-4 border-b border-zinc-800/60">
                          <div className="flex flex-col items-center shrink-0 w-20">
                            <span className="text-3xl font-bold text-zinc-100">
                              {ptDetail.avgRating?.toFixed(1)}
                            </span>
                            <Stars value={ptDetail.avgRating ?? 0} size={13} />
                            <span className="text-[11px] text-zinc-500 mt-1 text-center">
                              {ptDetail.ratingCount} đánh giá
                            </span>
                          </div>
                          <div className="flex-1 space-y-1">
                            {[5, 4, 3, 2, 1].map((star) => {
                              const count = ptDetail.ratingDistribution?.[star] ?? 0;
                              const pct = Math.round(
                                (count / ptDetail.ratingCount) * 100,
                              );
                              return (
                                <div
                                  key={star}
                                  className="flex items-center gap-1.5 text-xs"
                                >
                                  <span className="text-zinc-500 w-2.5 text-right">
                                    {star}
                                  </span>
                                  <StarSolid className="w-3 h-3 text-amber-400 fill-amber-400 shrink-0" />
                                  <div className="flex-1 h-1.5 bg-zinc-800 rounded-full overflow-hidden">
                                    <div
                                      className="h-full bg-amber-400 rounded-full"
                                      style={{ width: `${pct}%` }}
                                    />
                                  </div>
                                  <span className="text-zinc-500 w-6 text-right">
                                    {count}
                                  </span>
                                </div>
                              );
                            })}
                          </div>
                        </div>

                        <h4 className="text-xs font-bold text-zinc-400 mb-2">
                          Bình luận
                        </h4>
                        {(ptDetail.recentReviews?.length ?? 0) > 0 ? (
                          <div className="space-y-2">
                            {ptDetail.recentReviews.map((r: any, i: number) => (
                              <div
                                key={i}
                                className="bg-zinc-800/40 border border-zinc-700/50 rounded-xl p-3"
                              >
                                <div className="flex items-center justify-between mb-1.5">
                                  <Stars value={r.rating} size={13} />
                                  <span className="text-[10px] text-zinc-600">
                                    {new Date(r.createdAt).toLocaleDateString(
                                      "vi-VN",
                                    )}
                                  </span>
                                </div>
                                <p className="text-sm text-zinc-400 leading-relaxed">
                                  {r.comment}
                                </p>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <p className="text-sm text-zinc-600">
                            Chưa có bình luận nào — phần lớn đánh giá của PT này không kèm
                            nhận xét.
                          </p>
                        )}
                      </>
                    ) : (
                      <p className="text-sm text-zinc-600">
                        Chưa có đánh giá nào.
                      </p>
                    )}
                  </div>
                  )}

                  {/* Pricing */}
                  {detailTab === "pricing" && (
                  <div>
                    <h4 className="text-sm font-bold text-zinc-200 mb-3">
                      Bảng giá
                      {isValidPrice(ptDetail?.fromPackagePrice ?? selectedPT.fromPackagePrice) && (
                        <span className="ml-2 text-xs font-semibold text-green-400">
                          Gói từ {formatVND(ptDetail?.fromPackagePrice ?? selectedPT.fromPackagePrice)}
                        </span>
                      )}
                    </h4>
                    <div className="space-y-3">
                      {packagesLoading ? (
                        <div className="flex justify-center p-4">
                          <Loader2 className="w-6 h-6 text-green-500 animate-spin" />
                        </div>
                      ) : packagesData?.length > 0 ? (
                        packagesData.map((pkg: any) => {
                          const isPerSession = pkg.sessionCount === 1;
                          return (
                            <div
                              key={pkg.id}
                              className={`border rounded-xl p-4 transition-all ${
                                isPerSession
                                  ? "border-green-500/50 bg-green-500/5"
                                  : "border-zinc-700/60"
                              }`}
                            >
                              <div className="flex items-start justify-between mb-2">
                                <div>
                                  <div className="flex items-center gap-2 flex-wrap">
                                    <span className="text-sm font-bold text-zinc-200">
                                      {pkg.name}
                                    </span>
                                    {isPerSession && (
                                      <span className="text-xs bg-green-500 text-black px-2 py-0.5 rounded-full font-bold">
                                        Phổ biến
                                      </span>
                                    )}
                                  </div>
                                  <div className="text-xs text-zinc-500">
                                    {isPerSession
                                      ? "Theo buổi"
                                      : `${pkg.sessionCount} buổi · ${formatVND(
                                          Number(pkg.price) / pkg.sessionCount,
                                        )}/buổi`}
                                    {" · "}
                                    {pkg.sessionMode === "ONLINE"
                                      ? "Online"
                                      : "Offline"}
                                  </div>
                                </div>
                                <span className="text-base font-bold text-green-400">
                                  {formatVND(Number(pkg.price))}
                                </span>
                              </div>
                              <ul className="space-y-1 mb-3 mt-2">
                                <li className="flex items-center gap-1.5 text-xs text-zinc-400">
                                  <Check className="w-3.5 h-3.5 text-green-500" />{" "}
                                  Kế hoạch tập luyện từ AI cá nhân hóa
                                </li>
                                <li className="flex items-center gap-1.5 text-xs text-zinc-400">
                                  <Check className="w-3.5 h-3.5 text-green-500" />{" "}
                                  Hỗ trợ chat trực tiếp
                                </li>
                                {pkg.description && (
                                  <li className="flex items-center gap-1.5 text-xs text-zinc-400 mt-2 italic">
                                    {pkg.description}
                                  </li>
                                )}
                              </ul>
                              <button
                                onClick={() => handleRequestCoaching(pkg)}
                                className={`w-full py-2.5 text-sm font-bold rounded-lg transition-all ${
                                  isPerSession
                                    ? "bg-green-500 hover:bg-green-400 text-black shadow-lg shadow-green-500/20"
                                    : "bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border border-zinc-700/60"
                                }`}
                              >
                                Yêu cầu huấn luyện
                              </button>
                            </div>
                          );
                        })
                      ) : (
                        <div className="border rounded-xl p-4 border-zinc-700/60 text-center">
                          <p className="text-sm text-zinc-500">
                            Liên hệ huấn luyện viên để biết chi tiết giá.
                          </p>
                        </div>
                      )}
                    </div>
                  </div>
                  )}
                  </PanelIf>

                  {/* Message button — persistent across all 3 tabs, not tied to any one
                      of them, since messaging the PT is a fine follow-up whichever tab
                      brought the client to that decision. */}
                  <button
                    onClick={() => handleMessage(selectedPT.userId)}
                    disabled={messagingPT}
                    className="w-full py-2.5 bg-green-500 hover:bg-green-400 disabled:bg-zinc-700 disabled:text-zinc-500 text-black text-sm font-bold rounded-lg transition-all flex items-center justify-center gap-2 shadow-lg shadow-green-500/20"
                  >
                    <MessageSquare className="w-4 h-4" />
                    {messagingPT ? "Đang mở chat…" : "Nhắn tin"}
                  </button>
                </div>
              </>
            );

            // <Modal> portals to <body> itself (see above) and adds role=dialog, Esc, focus trap/return, scroll lock.
            return (
              <Modal
                open
                onClose={() => selectPt(null)}
                placement={isDesktopView ? "center" : "sheet"}
                className={isDesktopView ? "z-[60]" : "z-[60] sm:items-end sm:p-0"}
                backdropClassName="bg-black/70 backdrop-blur-sm z-[60]"
                data-testid="pt-detail-modal"
              >
                <div
                  className={
                    isDesktopView
                      ? "w-full max-w-2xl max-h-[85vh] overflow-y-auto rounded-2xl border border-zinc-800/60 bg-zinc-900 shadow-2xl"
                      : "w-full max-h-[85vh] overflow-y-auto rounded-t-2xl border-t border-zinc-800/60 bg-zinc-900"
                  }
                >
                  {content}
                </div>
              </Modal>
            );
          })()}
      </div>

      {/* Trainer no longer visible (404 on the detail): a calm empty state, not a broken panel. */}
      <Modal
        open={!!selectedId && ptGone}
        onClose={() => selectPt(null)}
        className="z-[60]"
        backdropClassName="bg-black/70 backdrop-blur-sm z-[60]"
        data-testid="pt-gone-modal"
      >
          <div className="relative w-full max-w-sm rounded-2xl border border-zinc-800/60 bg-zinc-900 p-6 text-center shadow-2xl">
            <ModalClose className="absolute right-2 top-2 text-zinc-500 hover:text-zinc-200" />
            <Users className="w-10 h-10 text-zinc-700 mx-auto mb-3" />
            <ModalTitle className="text-zinc-100 font-bold">Huấn luyện viên này hiện không còn hiển thị</ModalTitle>
            <p className="text-sm text-zinc-500 mt-1">Hồ sơ có thể đã được ẩn hoặc tạm ngưng. Hãy chọn một huấn luyện viên khác trong danh sách.</p>
            <button
              onClick={() => {
                selectPt(null);
                queryClient.invalidateQueries({ queryKey: ptKeys.all });
              }}
              className="mt-4 w-full min-h-10 py-2.5 bg-green-500 hover:bg-green-400 text-black text-sm font-bold rounded-lg transition-all"
            >
              Quay lại danh sách
            </button>
          </div>
      </Modal>

      {/* 409 PACKAGE_CHANGED — shown above the request modal (z-[70]). "Xem giá mới" closes the request and opens the (re-fetched) price list. */}
      <Modal
        open={!!packageChanged}
        onClose={() => setPackageChanged(null)}
        closeOnBackdrop={false}
        className="z-[80]"
        backdropClassName="bg-black/70 backdrop-blur-sm z-[80]"
        data-testid="pt-package-changed-modal"
      >
        {packageChanged && (
          <div className="w-full max-w-sm rounded-2xl border border-zinc-800/60 bg-zinc-900 p-6 shadow-2xl">
            <ModalTitle className="text-zinc-100 font-bold">{PACKAGE_CHANGED_TITLE}</ModalTitle>
            <p className="text-sm text-zinc-400 mt-2">{PACKAGE_CHANGED_MESSAGE}</p>
            {packageChanged.current && (
              <div className="mt-3 rounded-xl border border-zinc-700/60 bg-zinc-800/40 p-3 text-sm">
                <div className="flex items-start justify-between gap-2">
                  <span className="font-semibold text-zinc-200">{packageChanged.current.name}</span>
                  <span className="font-bold text-green-400">{formatVND(Number(packageChanged.current.price))}</span>
                </div>
                <p className="text-xs text-zinc-500 mt-0.5">
                  {packageChanged.current.sessionCount} buổi · {packageChanged.current.sessionMode === "ONLINE" ? "Online" : "Trực tiếp"}
                  {packageChanged.current.isActive === false ? " · đang tạm ngưng bán" : ""}
                </p>
              </div>
            )}
            <button
              onClick={() => {
                setPackageChanged(null);
                setShowRequestModal(false);
                setSelectedPackage(null);
                setDetailTab("pricing");
              }}
              className="mt-4 w-full min-h-10 py-2.5 bg-green-500 hover:bg-green-400 text-black text-sm font-bold rounded-lg transition-all"
            >
              Xem giá mới
            </button>
          </div>
        )}
      </Modal>

      {/* Request Coaching Modal — portaled to <body> and above the mobile detail sheet's
          z-[60] (see the PT-detail bottom sheet above). Without the portal, this fixed
          overlay's containing block becomes AppShell's animated page-transition wrapper
          (it applies a `transform`, which per spec creates a new containing block for any
          `position: fixed` descendant) instead of the real viewport — same class of bug as
          the PT-detail panel fix, just left unfixed here originally. */}
      <Modal
        open={showRequestModal && !!selectedPT && !membershipGymId}
        onClose={() => setShowRequestModal(false)}
        closeOnBackdrop={false}
        className="z-[70]"
        backdropClassName="z-[70]"
        data-testid="pt-request-modal"
      >
        {selectedPT && (
          <div className="bg-zinc-900 border border-zinc-700/60 rounded-2xl w-full max-w-md max-h-full overflow-y-auto shadow-2xl">
            <div className="flex items-center justify-between p-5 border-b border-zinc-800/60">
              <ModalTitle className="text-zinc-100 font-bold">Yêu cầu huấn luyện</ModalTitle>
              <ModalClose className="-mr-2 text-zinc-500 hover:text-zinc-300" />
            </div>
            <div className="p-5 space-y-4">
              <div className="flex items-center gap-3 bg-zinc-800/50 rounded-xl p-3">
                <div className="w-10 h-10 bg-emerald-500/15 border border-emerald-500/20 rounded-xl flex items-center justify-center text-emerald-400 font-bold text-sm">
                  {selectedPT.firstName?.[0]}
                  {selectedPT.lastName?.[0]}
                </div>
                <div>
                  <div className="text-sm font-bold text-zinc-200">
                    {fullName(selectedPT)}
                  </div>
                  <div className="text-xs text-zinc-500">
                    {/* `requestType` was referenced here with no declaration anywhere in this
                        component — an orphaned leftover that threw "requestType is not defined"
                        and crashed this modal outright the instant it opened, for every package.
                        Real bug found live while testing the PT-hiring flow. Fixed to match the
                        same isPerSession check (`sessionCount === 1`) used elsewhere in this file. */}
                    {selectedPackage?.sessionCount === 1
                      ? "Theo buổi"
                      : "Gói dịch vụ"}
                    {" · "}
                    {selectedPackage?.sessionMode === "ONLINE" ? "Online" : "Offline"}
                  </div>
                </div>
              </div>

              {lowAvailabilityData && (
                <div className="bg-amber-500/10 border border-amber-500/20 rounded-xl p-4 text-amber-500">
                  <h4 className="font-bold text-sm mb-1">
                    Cảnh báo lịch trống
                  </h4>
                  <p className="text-xs mb-3">
                    Lịch của huấn luyện viên hiện tại có khá ít slot trống (
                    {lowAvailabilityData.availableSlots} slot) so với số buổi
                    của gói tập ({lowAvailabilityData.packageSessions} buổi).
                    Bạn có chắc chắn muốn mua gói này?
                  </p>
                  {lowAvailabilityData.nearestAvailableSlot ? (
                    <p className="text-xs mb-3">
                      Lịch trống gần nhất:{" "}
                      <span className="font-semibold">
                        {/* Built from the "YYYY-MM-DD"+"HH:MM" pair as local wall-clock values
                            (not parsed as a UTC instant) — the same reasoning as
                            localDateKey() server-side: this date already IS the local day the
                            slot falls on, so re-interpreting it through a UTC-then-shift-back
                            round trip risks landing on the wrong day for the reader. */}
                        {(() => {
                          const [y, m, d] = lowAvailabilityData.nearestAvailableSlot.date
                            .split("-")
                            .map(Number);
                          return new Date(y, m - 1, d).toLocaleDateString("vi-VN", {
                            weekday: "long",
                            day: "2-digit",
                            month: "2-digit",
                            year: "numeric",
                          });
                        })()}{" "}
                        lúc {lowAvailabilityData.nearestAvailableSlot.startTime}
                      </span>
                    </p>
                  ) : (
                    <p className="text-xs mb-3">
                      Không tìm thấy lịch trống nào trong 60 ngày tới.
                    </p>
                  )}
                  <button
                    onClick={() => submitRequest(true)}
                    disabled={requestMutation.isPending}
                    className="w-full py-2 bg-amber-500 hover:bg-amber-400 disabled:bg-zinc-700 disabled:text-zinc-500 text-black text-xs font-bold rounded-lg transition-all"
                  >
                    {requestMutation.isPending ? "Đang gửi…" : "Vẫn tiếp tục mua"}
                  </button>
                </div>
              )}

              {!lowAvailabilityData && (
                <div className="space-y-1 bg-zinc-800/50 rounded-lg px-3 py-3 border border-zinc-700/40">
                  <div className="flex justify-between text-xs text-zinc-500">
                    <span>Tổng buổi tập</span>
                    <span className="font-semibold text-zinc-300">
                      {selectedPackage?.sessionCount} buổi
                    </span>
                  </div>
                  <div className="flex justify-between text-sm pt-1 border-t border-zinc-700/30 mt-1">
                    <span className="text-zinc-400 font-medium">
                      Dự kiến tổng
                    </span>
                    <span className="font-bold text-green-400">
                      {formatVND(Number(selectedPackage?.price || 0))}
                    </span>
                  </div>
                </div>
              )}

              {gymOptionsView?.requestBlockedCopy && (
                <div className="flex items-start gap-2 bg-amber-500/10 border border-amber-500/20 rounded-xl p-3 text-amber-500">
                  <p className="text-xs leading-snug">{gymOptionsView.requestBlockedCopy}</p>
                </div>
              )}

              {selectedPackage?.sessionMode === "OFFLINE" && (
                <div>
                  <div
                    id="contract-gym-label"
                    className="text-xs font-semibold text-zinc-400 mb-1.5 block"
                  >
                    Tập tại phòng gym nào?
                  </div>
                  {gymOptionsLoading ? (
                    <Loader2 className="w-4 h-4 text-green-500 animate-spin" />
                  ) : gymOptionsError ? (
                    <div className="flex items-center gap-3">
                      <p className="text-[11px] text-zinc-500 leading-snug">
                        Chưa tải được danh sách phòng gym. Bạn có thể thử lại.
                      </p>
                      <button
                        type="button"
                        onClick={() => refetchGymOptions()}
                        className="shrink-0 px-3 py-1.5 border border-zinc-700/60 text-zinc-300 text-xs font-semibold rounded-lg hover:bg-zinc-800 transition-colors"
                      >
                        Tải lại
                      </button>
                    </div>
                  ) : gymOptionsView && gymOptionsView.gyms.length > 0 ? (
                    <div role="radiogroup" aria-labelledby="contract-gym-label" className="space-y-2">
                      <button
                        type="button"
                        role="radio"
                        aria-checked={!pickedGym}
                        onClick={() => {
                          setSelectedGymId("");
                          setVenueAck(false);
                          setEligibilityRefusal(null);
                        }}
                        className={`w-full text-left px-3 py-2.5 rounded-lg border text-sm transition-colors ${
                          !pickedGym
                            ? "border-green-500/50 bg-green-500/10 text-zinc-100"
                            : "border-zinc-700/60 bg-zinc-800/50 text-zinc-300 hover:bg-zinc-800"
                        }`}
                      >
                        Không qua phòng gym
                      </button>
                      {gymOptionsView.gyms.map((g) => {
                        const active = g.gymId === pickedGym?.gymId;
                        return (
                          <div
                            key={g.gymId}
                            className={`rounded-lg border px-3 py-2.5 ${
                              active
                                ? "border-green-500/50 bg-green-500/10"
                                : "border-zinc-700/60 bg-zinc-800/50"
                            }`}
                          >
                            <button
                              type="button"
                              role="radio"
                              aria-checked={active}
                              disabled={!g.selectable}
                              onClick={() => {
                                setEligibilityRefusal(null);
                                setVenueAck(false);
                                setSelectedGymId(g.gymId);
                              }}
                              className="w-full text-left disabled:cursor-not-allowed"
                            >
                              <span className="block text-sm font-semibold text-zinc-200 break-words">
                                {g.name}
                                {g.city ? ` — ${g.city}` : ""}
                              </span>
                              {g.distanceLabel && (
                                <span className="block text-[11px] font-semibold text-green-400 mt-0.5" data-testid="gym-option-distance">
                                  {g.distanceLabel}
                                </span>
                              )}
                              <span className="block text-[11px] text-zinc-500 mt-0.5">
                                {g.membershipLabel}
                              </span>
                            </button>
                            {g.coverageWarning && (
                              <div className="mt-2 space-y-2" data-testid="gym-coverage-warning">
                                <p className="text-[11px] text-amber-500 leading-snug">{g.coverageWarning}</p>
                                <button
                                  type="button"
                                  onClick={() => setMembershipGymId(g.gymId)}
                                  className="px-3 py-1.5 border border-green-500/40 text-green-400 text-xs font-semibold rounded-lg hover:bg-green-500/10 transition-colors"
                                >
                                  Gia hạn
                                </button>
                              </div>
                            )}
                            {g.blockedCopy && (
                              <div className="mt-2 space-y-2">
                                <p className="text-[11px] text-amber-500 leading-snug">{g.blockedCopy}</p>
                                {g.offersMembershipPurchase && (
                                  <button
                                    type="button"
                                    onClick={() => setMembershipGymId(g.gymId)}
                                    className="px-3 py-1.5 border border-green-500/40 text-green-400 text-xs font-semibold rounded-lg hover:bg-green-500/10 transition-colors"
                                  >
                                    Mua gói hội viên
                                  </button>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  ) : gymOptionsView?.requestBlockedCode ? (
                    // The reason is already shown in the amber box above; never claim "no gym" for a blocked request.
                    gymOptionsView.requestBlockedCode === "ACTIVE_CONTRACT_EXISTS" ? (
                      <Link
                        to="/client/contracts"
                        className="inline-flex min-h-10 items-center rounded-lg border border-green-500/40 px-3 py-1.5 text-xs font-semibold text-green-400 transition-colors hover:bg-green-500/10"
                      >
                        Xem hợp đồng
                      </Link>
                    ) : null
                  ) : (
                    <p className="text-[11px] text-zinc-600 leading-snug">
                      {gymOptionsView?.gymsReasonCopy ??
                        "Huấn luyện viên hiện chưa có phòng gym nào để bạn chọn."}
                    </p>
                  )}
                </div>
              )}

              {selectedPackage?.sessionMode !== "OFFLINE" && gymOptionsView?.gymsReasonCopy && (
                <p className="text-[11px] text-zinc-600 leading-snug">{gymOptionsView.gymsReasonCopy}</p>
              )}

              {isIndependentVenue(selectedPackage?.sessionMode, pickedGym?.gymId) && (
                <p
                  className="flex items-start gap-2 rounded-xl border border-amber-500/20 bg-amber-500/10 p-3 text-xs leading-snug text-amber-500"
                  data-testid="independent-venue-note"
                >
                  <Info className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>{INDEPENDENT_VENUE_NOTE}. Bạn sẽ được hỏi xác nhận trước khi gửi yêu cầu.</span>
                </p>
              )}

              {eligibilityRefusal && (
                <div className="bg-amber-500/10 border border-amber-500/20 rounded-xl p-3 text-amber-500 space-y-2">
                  <p className="text-xs leading-snug">{eligibilityRefusal.message}</p>
                  {eligibilityRefusal.reason === "MEMBERSHIP_REQUIRED" && pickedGym && (
                    <button
                      type="button"
                      onClick={() => setMembershipGymId(pickedGym.gymId)}
                      className="px-3 py-1.5 border border-green-500/40 text-green-400 text-xs font-semibold rounded-lg hover:bg-green-500/10 transition-colors"
                    >
                      Mua gói hội viên
                    </button>
                  )}
                </div>
              )}

              <div>
                <label className="text-xs font-semibold text-zinc-400 mb-1.5 block">
                  Gửi lời nhắn cho huấn luyện viên (không bắt buộc)
                </label>
                <textarea
                  value={requestMessage}
                  onChange={(e) => setRequestMessage(e.target.value)}
                  rows={2}
                  placeholder="Chia sẻ mục tiêu, lịch rảnh của bạn với huấn luyện viên..."
                  className="w-full px-3 py-2 bg-zinc-800 border border-zinc-700/60 rounded-lg text-sm text-zinc-200 placeholder-zinc-600 outline-none focus:border-green-500/50 resize-none"
                />
              </div>
            </div>
            <div className="p-5 border-t border-zinc-800/60 flex gap-3">
              <button
                type="button"
                onClick={() => setShowRequestModal(false)}
                className="flex-1 min-h-10 py-3 border border-zinc-700/60 text-zinc-300 text-sm font-semibold rounded-lg hover:bg-zinc-800 transition-colors"
              >
                Hủy
              </button>
              {!lowAvailabilityData && (
                <button
                  type="button"
                  onClick={() => submitRequest()}
                  disabled={requestMutation.isPending || !!gymOptionsView?.requestBlockedCode}
                  className="flex-1 min-h-10 py-3 bg-green-500 hover:bg-green-400 disabled:bg-zinc-700 disabled:text-zinc-500 text-black text-sm font-bold rounded-lg transition-all shadow-lg shadow-green-500/20 flex items-center justify-center gap-2"
                >
                  {requestMutation.isPending ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : null}
                  {requestMutation.isPending ? "Đang gửi…" : "Gửi yêu cầu"}
                </button>
              )}
            </div>
          </div>
        )}
      </Modal>

      {/* N15M-14 - venue outside the Gymini system: explicit consent before the request is sent. */}
      <IndependentVenueDialog
        open={venueDialog && showRequestModal}
        pending={requestMutation.isPending}
        onAgree={() => {
          setVenueAck(true);
          setVenueDialog(false);
          submitRequest(lowAvailabilityData != null, true);
        }}
        onDecline={() => {
          // Back to the price list: pick another package, or another trainer from there.
          setVenueDialog(false);
          setVenueAck(false);
          setShowRequestModal(false);
          setSelectedPackage(null);
          setDetailTab("pricing");
        }}
      />

      {/* P3.6 - buy a gym membership from inside the request flow. The trainer's referral code is
          only PRE-FILLED in the (optional) referral field; the client still presses buy. */}
      {membershipGymId && (
        <GymDetailModal
          gymId={membershipGymId}
          initialTab="pricing"
          initialReferralCode={gymOptionsView?.ptReferralCode ?? undefined}
          // After paying (gateway round trip) the result page offers a way back to this request step: same trainer, package and branch.
          returnTo={selectedId && selectedPackage?.id ? buildPtRequestResumePath({ ptId: selectedId, packageId: selectedPackage.id, gymId: membershipGymId }) : undefined}
          // Hint only: plans that keep the membership running through the end of this PT contract are marked "Đủ cho hợp đồng PT".
          coverUntil={
            gymOptionsView?.gyms.find((g) => g.gymId === membershipGymId)?.contractEndsAt ??
            (selectedPackage?.validityDays ? new Date(Date.now() + Number(selectedPackage.validityDays) * 86_400_000).toISOString() : null)
          }
          onClose={() => {
            setMembershipGymId(null);
            // Back from buying a plan: re-read memberships instead of trusting the earlier answer.
            queryClient.invalidateQueries({ queryKey: ptKeys.gymOptions(selectedId, selectedPackage?.id ?? null) });
            queryClient.invalidateQueries({ queryKey: ["my-memberships"] });
          }}
        />
      )}
    </div>
  );
}
