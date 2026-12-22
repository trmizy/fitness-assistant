import { useState } from "react";
import { useNavigate } from "react-router";
import { MedalIcon as Award, PencilSimpleIcon as Edit3, CheckIcon as Check, PlusIcon as Plus, StarIcon as Star, MapPinIcon as MapPin, PencilSimpleIcon as Pencil, TrashIcon as Trash2, XIcon as X, CircleNotchIcon as Loader2, CopyIcon as Copy, GiftIcon as Gift } from "@phosphor-icons/react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { formatVND } from "../../utils/currency";
import {
  trainingLocationService,
  locationService,
  ptServicePackageService,
  availabilityService,
  profileService,
  contractService,
  type PTServicePackage,
} from "../../services/api";
import { ptApplicationService } from "../../services/ptApplicationService";
import { CollaborationPanel } from "../../components/gym/CollaborationPanel";
import { fullName } from "../../utils/fullName";
import { AcceptingClientsCard } from "./AcceptingClientsCard";

type TrainingLoc = {
  id: string;
  provinceCode: number;
  wardCode?: number;
  gymName?: string;
  addressLine?: string;
  legacyDistrictName?: string;
  isPrimary: boolean;
  isActive: boolean;
  note?: string;
  province: { name: string };
  ward?: { name: string };
};

const emptyLocForm = {
  provinceCode: "",
  wardCode: "",
  gymName: "",
  addressLine: "",
  isPrimary: false,
  note: "",
};

const DAY_LABELS: Record<string, string> = {
  MONDAY: "Thứ 2",
  TUESDAY: "Thứ 3",
  WEDNESDAY: "Thứ 4",
  THURSDAY: "Thứ 5",
  FRIDAY: "Thứ 6",
  SATURDAY: "Thứ 7",
  SUNDAY: "Chủ nhật",
};
const DAY_ORDER = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY", "SUNDAY"];

export function PTProfilePage() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  // The public-profile card used to be four hardcoded literals behind an `editing` toggle whose
  // "Save" button called nothing, and `verificationStatus` was a useState frozen to "approved".
  // Every one of those values has a real home — the PT's own application (professionalBio,
  // yearsOfExperience, certificates, status) and their profile row (name, specialties) — so
  // they are read from there now. There is no PATCH for them on /profile/me (profileSchema has
  // no bio/specialties/experience keys at all), which is exactly why the old Save saved nothing;
  // editing therefore links to the PT application, which is where these fields really live.

  // Training location management
  const [locFormOpen, setLocFormOpen] = useState(false);
  const [editingLocId, setEditingLocId] = useState<string | null>(null);
  const [locForm, setLocForm] = useState({ ...emptyLocForm });
  const [provinces, setProvinces] = useState<{ code: number; name: string }[]>(
    [],
  );
  const [locWards, setLocWards] = useState<{ code: number; name: string }[]>(
    [],
  );

  const { data: locations = [], isLoading: locsLoading } = useQuery({
    queryKey: ["pt-training-locations"],
    queryFn: trainingLocationService.getMyLocations,
  });

  const createMutation = useMutation({
    mutationFn: trainingLocationService.create,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["pt-training-locations"] });
      setLocFormOpen(false);
      setLocForm({ ...emptyLocForm });
      setLocWards([]);
      toast.success("Đã thêm địa điểm");
    },
    onError: (e: any) =>
      toast.error(e?.response?.data?.error || "Lỗi thêm địa điểm"),
  });

  const updateMutation = useMutation({
    mutationFn: ({ id, data }: { id: string; data: any }) =>
      trainingLocationService.update(id, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["pt-training-locations"] });
      setEditingLocId(null);
      setLocFormOpen(false);
      setLocForm({ ...emptyLocForm });
      setLocWards([]);
      toast.success("Đã cập nhật địa điểm");
    },
    onError: (e: any) =>
      toast.error(e?.response?.data?.error || "Lỗi cập nhật địa điểm"),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => trainingLocationService.delete(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["pt-training-locations"] });
      toast.success("Đã ẩn địa điểm");
    },
    onError: (e: any) =>
      toast.error(e?.response?.data?.error || "Lỗi xóa địa điểm"),
  });

  const openAddForm = async () => {
    setEditingLocId(null);
    setLocForm({ ...emptyLocForm });
    setLocWards([]);
    if (!provinces.length) {
      const ps = await locationService.getProvinces().catch(() => []);
      setProvinces(ps);
    }
    setLocFormOpen(true);
  };

  const openEditForm = async (loc: TrainingLoc) => {
    setEditingLocId(loc.id);
    setLocForm({
      provinceCode: String(loc.provinceCode),
      wardCode: String(loc.wardCode ?? ""),
      gymName: loc.gymName ?? "",
      addressLine: loc.addressLine ?? "",
      isPrimary: loc.isPrimary,
      note: loc.note ?? "",
    });
    if (!provinces.length) {
      const ps = await locationService.getProvinces().catch(() => []);
      setProvinces(ps);
    }
    if (loc.provinceCode) {
      const ws = await locationService
        .getWards(loc.provinceCode)
        .catch(() => []);
      setLocWards(ws);
    }
    setLocFormOpen(true);
  };

  const handleLocProvinceChange = async (code: string) => {
    setLocForm((prev) => ({ ...prev, provinceCode: code, wardCode: "" }));
    setLocWards(
      code ? await locationService.getWards(Number(code)).catch(() => []) : [],
    );
  };

  const submitLocForm = () => {
    if (!locForm.provinceCode) {
      toast.error("Chọn tỉnh/thành");
      return;
    }
    const payload = {
      provinceCode: Number(locForm.provinceCode),
      wardCode: locForm.wardCode ? Number(locForm.wardCode) : undefined,
      gymName: locForm.gymName.trim() || undefined,
      addressLine: locForm.addressLine.trim() || undefined,
      isPrimary: locForm.isPrimary,
      note: locForm.note.trim() || undefined,
    };
    if (editingLocId)
      updateMutation.mutate({ id: editingLocId, data: payload });
    else createMutation.mutate(payload);
  };

  const { data: pkgData, isLoading: pkgsLoading } = useQuery({
    queryKey: ["pt-service-packages"],
    queryFn: ptServicePackageService.getMyPackages,
  });
  const packages: PTServicePackage[] = pkgData?.packages ?? [];

  // Assigned automatically when a PT is approved (assignReferralCodeIfMissing) — already
  // returned by GET /profile/me, just never rendered anywhere for the PT to find and share.
  const { data: myProfile } = useQuery({
    queryKey: ["my-profile"],
    queryFn: profileService.getProfile,
  });
  const referralCode: string | undefined = myProfile?.profile?.referralCode;
  const myUserId: string | undefined = myProfile?.profile?.userId;

  // The real sources for what the public-profile card shows.
  const { data: myApplication } = useQuery({
    queryKey: ["pt-application-me"],
    queryFn: ptApplicationService.getMe,
  });
  // Same aggregate the rating on the client-facing PT card is built from, so a trainer sees
  // exactly the number their clients see instead of a decorative one.
  const { data: publicProfile } = useQuery({
    queryKey: ["pt-public-profile", myUserId],
    queryFn: () => profileService.getPTDetail(myUserId!),
    enabled: !!myUserId,
  });
  const { data: earnings } = useQuery({
    queryKey: ["pt-earnings"],
    queryFn: () => contractService.getEarnings(),
  });

  const displayName = fullName(myProfile?.profile);
  // The application owns this list; `UserProfile.specialties` is a denormalized copy written by
  // pt_application.repository's "Sync search fields to UserProfile" step so discovery can filter
  // on it, and it goes stale whenever the application changed without a draft save (live example
  // 25/9: profile row held {Powerlifting, Tăng cơ} while the application held {Tăng cơ, Giảm mỡ,
  // Phục hồi chấn thương}). A trainer looking at their own profile should see what they entered.
  const specialties: string[] =
    (myApplication?.mainSpecialties?.length ? myApplication.mainSpecialties : myProfile?.profile?.specialties) ?? [];
  const certificates = (myApplication?.certificates ?? []).filter((c) => c.certificateName?.trim());
  const ratingCount = Number(publicProfile?.ratingCount ?? 0);
  const avgRating = Number(publicProfile?.avgRating ?? 0);
  // Mirrors the application's own lifecycle rather than asserting "approved" unconditionally.
  const applicationStatus = myApplication?.status ?? (myProfile?.profile?.isPT ? "APPROVED" : null);

  const copyReferralCode = async () => {
    if (!referralCode) return;
    try {
      await navigator.clipboard.writeText(referralCode);
      toast.success("Đã sao chép mã giới thiệu");
    } catch {
      toast.error("Không sao chép được — chọn thủ công");
    }
  };

  // Read-only summary — editing lives on the real Availability tab at /pt/schedule (which
  // this card used to duplicate with static placeholder days/hours that saved nowhere).
  const { data: availabilityRaw, isLoading: availLoading } = useQuery({
    queryKey: ["pt-availability"],
    queryFn: () => availabilityService.getAvailability("me"),
  });
  const availability = (
    Array.isArray(availabilityRaw) ? availabilityRaw : (availabilityRaw?.data ?? [])
  ) as { dayOfWeek: string; startTime: string; endTime: string; isActive: boolean }[];

  // Keyed by the real PTApplicationStatus values, not by a frozen local flag.
  const verificationConfig: Record<string, { label: string; color: string; approved?: boolean }> = {
    DRAFT: { label: "Hồ sơ nháp", color: "bg-zinc-700/50 text-zinc-400 border-zinc-700" },
    SUBMITTED: { label: "Đã nộp — chờ duyệt", color: "bg-amber-500/10 text-amber-400 border-amber-500/20" },
    UNDER_REVIEW: { label: "Đang xét duyệt", color: "bg-amber-500/10 text-amber-400 border-amber-500/20" },
    NEEDS_MORE_INFO: { label: "Cần bổ sung", color: "bg-amber-500/10 text-amber-400 border-amber-500/20" },
    APPROVED: { label: "Đã duyệt", color: "bg-green-500/10 text-green-400 border-green-500/20", approved: true },
    REJECTED: { label: "Đã từ chối", color: "bg-red-500/10 text-red-400 border-red-500/20" },
  };
  const verification = applicationStatus
    ? (verificationConfig[applicationStatus] ?? {
        label: applicationStatus,
        color: "bg-zinc-700/50 text-zinc-400 border-zinc-700",
      })
    : { label: "Chưa có hồ sơ", color: "bg-zinc-700/50 text-zinc-400 border-zinc-700" };

  return (
    <div className="p-4 md:p-6 max-w-4xl mx-auto space-y-5">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-zinc-100">Hồ sơ & dịch vụ PT</h1>
          <p className="text-zinc-500 text-sm mt-0.5">
            Quản lý hồ sơ công khai và các gói huấn luyện của bạn
          </p>
        </div>
        <button
          onClick={() => navigate("/pt/listing")}
          className="flex shrink-0 items-center gap-2 whitespace-nowrap px-4 py-2 rounded-xl text-sm font-bold transition-all shadow-lg bg-green-500 hover:bg-green-400 text-black shadow-green-500/20"
        >
          <Edit3 className="w-4 h-4" /> Sửa hồ sơ chuyên môn
        </button>
      </div>

      {/* Verification status */}
      <div
        className={`flex items-center gap-3 p-4 rounded-xl border ${verification.approved ? "bg-green-500/8 border-green-500/20" : "bg-amber-500/8 border-amber-500/20"}`}
      >
        <Award
          className={`w-5 h-5 ${verification.approved ? "text-green-400" : "text-amber-400"}`}
        />
        <div>
          <div className="text-sm font-bold text-zinc-200">
            Trạng thái hồ sơ huấn luyện viên
          </div>
          <span
            className={`text-xs font-semibold px-2 py-0.5 rounded-full border ${verification.color}`}
          >
            {verification.label}
          </span>
        </div>
        {verification.approved && (
          <div className="ml-auto flex items-center gap-1 text-green-400 text-sm font-bold">
            <Check className="w-4 h-4" /> Đã xác minh
          </div>
        )}
      </div>

      {/* Công tắc nhận khách mới */}
      <AcceptingClientsCard />

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        {/* Public profile */}
        <div className="lg:col-span-2 space-y-4">
          <div className="bg-zinc-900 rounded-xl border border-zinc-800/60 p-4">
            <div className="flex items-center justify-between mb-3">
              <h4 className="text-sm font-bold text-zinc-200">
                Hồ sơ công khai
              </h4>
              <span className="text-xs text-zinc-600">
                Lấy từ hồ sơ ứng tuyển của bạn
              </span>
            </div>
            <div className="space-y-3">
              <div>
                <label className="text-xs text-zinc-500 mb-1 block">
                  Tên hiển thị
                </label>
                <p className="text-sm font-semibold text-zinc-200 py-2">
                  {displayName || <span className="text-zinc-600">Chưa có tên</span>}
                </p>
                {/* The profile row's name is what clients see — auth's account name is only used
                    as a fallback when this is empty (profile.service.ts enrichProfilesWithAuthNames),
                    so the two can legitimately differ and it is worth saying which one this is. */}
                <p className="text-xs text-zinc-600">Tên học viên nhìn thấy khi tìm huấn luyện viên</p>
              </div>
              <div>
                <label className="text-xs text-zinc-500 mb-1 block">
                  Giới thiệu
                </label>
                {myApplication?.professionalBio?.trim() ? (
                  <p className="text-sm text-zinc-400 py-2 leading-relaxed whitespace-pre-line">
                    {myApplication.professionalBio}
                  </p>
                ) : (
                  <p className="text-sm text-zinc-600 py-2">
                    Chưa viết phần giới thiệu.
                  </p>
                )}
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-xs text-zinc-500 mb-1 block">
                    Chuyên môn
                  </label>
                  <div className="flex flex-wrap gap-1.5 py-1">
                    {specialties.length > 0 ? (
                      specialties.map((s) => (
                        <span
                          key={s}
                          className="px-2 py-0.5 bg-zinc-800 border border-zinc-700/40 text-zinc-400 text-xs rounded-full"
                        >
                          {s}
                        </span>
                      ))
                    ) : (
                      <span className="text-sm text-zinc-600 py-1">Chưa chọn</span>
                    )}
                  </div>
                </div>
                <div>
                  <label className="text-xs text-zinc-500 mb-1 block">
                    Kinh nghiệm
                  </label>
                  <p className="text-sm font-semibold text-zinc-200 py-2">
                    {myApplication?.yearsOfExperience ? (
                      `${myApplication.yearsOfExperience} năm`
                    ) : (
                      <span className="text-zinc-600 font-normal">Chưa khai</span>
                    )}
                  </p>
                </div>
              </div>
              <div>
                <label className="text-xs text-zinc-500 mb-1 block">
                  Chứng chỉ
                </label>
                <div className="flex flex-wrap gap-2 py-1">
                  {certificates.length > 0 ? (
                    certificates.map((c, i) => (
                      <span
                        key={c.id ?? `${c.certificateName}-${i}`}
                        title={c.issuingOrganization || undefined}
                        className="flex items-center gap-1 px-2 py-0.5 bg-blue-500/10 text-blue-400 border border-blue-500/20 text-xs rounded-full"
                      >
                        <Award className="w-3 h-3" /> {c.certificateName}
                      </span>
                    ))
                  ) : (
                    <span className="text-sm text-zinc-600">Chưa có chứng chỉ nào</span>
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* Packages — read-only here. Packages are edited and sent for review in "Tin đăng" (Listing Management D1). */}
          <div className="bg-zinc-900 rounded-xl border border-zinc-800/60 p-4">
            <div className="flex items-center justify-between mb-3 gap-2">
              <h4 className="text-sm font-bold text-zinc-200">Gói dịch vụ</h4>
              <button
                onClick={() => navigate("/pt/listing")}
                className="flex items-center gap-1 text-xs text-green-400 hover:text-green-300 transition-colors"
              >
                <Pencil className="w-3.5 h-3.5" /> Sửa trong Tin đăng
              </button>
            </div>

            {pkgsLoading ? (
              <div className="flex justify-center py-6">
                <Loader2 className="w-5 h-5 text-green-400 animate-spin" />
              </div>
            ) : packages.filter((p) => !p.archivedAt).length === 0 ? (
              <p className="text-xs text-zinc-600 text-center py-6">
                Chưa có gói dịch vụ nào. Vào mục Tin đăng để thêm gói và gửi duyệt.
              </p>
            ) : (
              <div className="space-y-3">
                {packages
                  .filter((p) => !p.archivedAt)
                  .map((pkg) => (
                    <div key={pkg.id} className="p-4 border-2 rounded-xl border-zinc-800/60">
                      <div className="flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <span className="text-sm font-bold text-zinc-200">{pkg.name}</span>
                          <span className="text-xs text-zinc-600 ml-2">
                            {pkg.sessionCount} buổi · {pkg.sessionMode === "ONLINE" ? "Online" : "Trực tiếp"} · {pkg.sessionDurationMinutes} phút/buổi
                          </span>
                          {!pkg.isActive && (
                            <span className="ml-2 text-[10px] px-1.5 py-0.5 bg-zinc-700/50 border border-zinc-600 text-zinc-500 rounded-full">Tạm ngưng</span>
                          )}
                        </div>
                        <span className="text-base font-bold text-green-400 flex-shrink-0">{formatVND(Number(pkg.price))}</span>
                      </div>
                      {pkg.description && <p className="text-xs text-zinc-400 mt-1">{pkg.description}</p>}
                      {pkg.validityDays != null && (
                        <p className="text-[11px] text-zinc-600 mt-1">Hiệu lực {pkg.validityDays} ngày kể từ khi mua</p>
                      )}
                    </div>
                  ))}
              </div>
            )}
            <p className="text-[11px] text-zinc-600 mt-3">Thay đổi gói cần gửi duyệt trong mục Tin đăng.</p>
          </div>
        </div>

        {/* Stats */}
        <div className="space-y-4">
          {referralCode && (
            <div className="bg-zinc-900 rounded-xl border border-zinc-800/60 p-4">
              <h4 className="text-sm font-bold text-zinc-200 mb-1 flex items-center gap-1.5">
                <Gift className="w-4 h-4 text-green-400" /> Mã giới thiệu
              </h4>
              <p className="text-xs text-zinc-500 mb-3">
                Khách dùng mã này khi mua gói hội viên tại phòng gym bạn cộng tác — bạn nhận
                hoa hồng.
              </p>
              <button
                onClick={copyReferralCode}
                className="w-full flex items-center justify-between px-3 py-2 bg-zinc-800 border border-zinc-700/60 rounded-lg hover:border-green-500/40 transition-colors"
              >
                <span className="text-sm font-mono font-bold text-green-400 tracking-wider">
                  {referralCode}
                </span>
                <Copy className="w-3.5 h-3.5 text-zinc-500" />
              </button>
            </div>
          )}
          <div className="bg-zinc-900 rounded-xl border border-zinc-800/60 p-4">
            <h4 className="text-sm font-bold text-zinc-200 mb-3">
              Số liệu hồ sơ
            </h4>
            <div className="space-y-3">
              {[
                {
                  label: "Đánh giá",
                  value: ratingCount > 0 ? avgRating.toFixed(1) : "—",
                  sub: ratingCount > 0 ? `${ratingCount} lượt đánh giá` : "chưa có đánh giá",
                  icon: ratingCount > 0 ? Star : null,
                  color: "text-amber-400",
                },
                {
                  label: "Hợp đồng đang chạy",
                  value: String(earnings?.activeContracts ?? 0),
                  sub: "đang hoạt động",
                  icon: null,
                  color: "text-green-400",
                },
                {
                  // "Sessions Done" had no endpoint behind it — completed CONTRACTS do, and
                  // that is what is shown rather than a session count nothing can produce.
                  label: "Hợp đồng đã hoàn thành",
                  value: String(earnings?.completedContracts ?? 0),
                  sub: "tổng cộng",
                  icon: null,
                  color: "text-blue-400",
                },
              ].map((stat) => (
                <div
                  key={stat.label}
                  className="flex items-center justify-between py-2 border-b border-zinc-800/40 last:border-0"
                >
                  <div className="text-sm text-zinc-500">{stat.label}</div>
                  <div className="text-right">
                    <div
                      className={`text-sm font-bold ${stat.color} flex items-center gap-1 justify-end`}
                    >
                      {stat.icon && (
                        <stat.icon className="w-3.5 h-3.5 fill-current" />
                      )}
                      {stat.value}
                    </div>
                    <div className="text-xs text-zinc-600">{stat.sub}</div>
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="bg-zinc-900 rounded-xl border border-zinc-800/60 p-4">
            <div className="flex items-center justify-between mb-3">
              <h4 className="text-sm font-bold text-zinc-200">
                Lịch rảnh
              </h4>
              <button
                onClick={() => navigate("/pt/schedule")}
                className="text-xs text-green-400 hover:text-green-300 transition-colors"
              >
                Chỉnh sửa
              </button>
            </div>
            {availLoading ? (
              <div className="flex justify-center py-4">
                <Loader2 className="w-5 h-5 text-green-400 animate-spin" />
              </div>
            ) : (
              <div className="space-y-2">
                {DAY_ORDER.map((day) => {
                  // Một ngày có thể có nhiều khung giờ: hiện đủ, theo thứ tự giờ bắt đầu.
                  const slots = availability
                    .filter((a) => a.dayOfWeek === day && a.isActive)
                    .sort((a, b) => a.startTime.localeCompare(b.startTime));
                  return (
                    <div key={day} className="flex items-start justify-between gap-3">
                      <span className={`text-sm ${slots.length > 0 ? "text-zinc-300" : "text-zinc-600"}`}>
                        {DAY_LABELS[day]}
                      </span>
                      {slots.length > 0 ? (
                        <div className="flex flex-wrap justify-end gap-1">
                          {slots.map((slot, i) => (
                            <span key={`${slot.startTime}-${slot.endTime}-${i}`} className="text-xs text-green-400 bg-green-500/10 border border-green-500/20 px-2 py-0.5 rounded-full">
                              {slot.startTime} – {slot.endTime}
                            </span>
                          ))}
                        </div>
                      ) : (
                        <span className="text-xs text-zinc-600 px-2 py-0.5">
                          Không nhận lịch
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* PT ↔ Gym collaboration — component existed, fully built, but was never mounted on
          any page: a PT had no way to reach it at all. */}
      <div className="bg-zinc-900 rounded-xl border border-zinc-800/60 p-4">
        <CollaborationPanel as="PT" />
      </div>

      {/* Training Locations */}
      <div className="bg-zinc-900 rounded-xl border border-zinc-800/60 p-4">
        <div className="flex items-center justify-between mb-3">
          <h4 className="text-sm font-bold text-zinc-200 flex items-center gap-2">
            <MapPin className="w-4 h-4 text-green-400" /> Nơi luyện tập
          </h4>
          <button
            onClick={openAddForm}
            className="flex items-center gap-1.5 px-3 py-1.5 bg-green-500/10 border border-green-500/30 text-green-400 text-xs font-semibold rounded-lg hover:bg-green-500/20 transition-all"
          >
            <Plus className="w-3.5 h-3.5" /> Thêm
          </button>
        </div>

        {locsLoading ? (
          <div className="flex justify-center py-6">
            <Loader2 className="w-5 h-5 text-green-400 animate-spin" />
          </div>
        ) : locations.length === 0 ? (
          <p className="text-xs text-zinc-600 text-center py-6">
            Chưa có địa điểm luyện tập. Thêm địa điểm để hiện trên trang tìm
            kiếm PT.
          </p>
        ) : (
          <div className="space-y-2">
            {locations.map((loc) => {
              const parts = [
                loc.gymName,
                loc.ward?.name,
                loc.province.name,
              ].filter(Boolean);
              return (
                <div
                  key={loc.id}
                  className="flex items-center justify-between p-3 bg-zinc-800/40 border border-zinc-700/40 rounded-xl"
                >
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-sm text-zinc-200">
                        {parts.join(", ")}
                      </span>
                      {loc.isPrimary && (
                        <span className="text-[10px] px-1.5 py-0.5 bg-green-500/10 border border-green-500/20 text-green-400 rounded-full font-semibold">
                          Chính
                        </span>
                      )}
                      {!loc.isActive && (
                        <span className="text-[10px] px-1.5 py-0.5 bg-zinc-700/50 border border-zinc-600 text-zinc-500 rounded-full">
                          Ngừng
                        </span>
                      )}
                    </div>
                    {loc.addressLine && (
                      <p className="text-xs text-zinc-500 mt-0.5">
                        {loc.addressLine}
                      </p>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 ml-3 flex-shrink-0">
                    <button
                      onClick={() => openEditForm(loc)}
                      className="p-1.5 text-zinc-500 hover:text-zinc-300 transition-colors"
                    >
                      <Pencil className="w-3.5 h-3.5" />
                    </button>
                    <button
                      onClick={() => deleteMutation.mutate(loc.id)}
                      disabled={deleteMutation.isPending}
                      className="p-1.5 text-zinc-600 hover:text-red-400 transition-colors"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Add/Edit form */}
        {locFormOpen && (
          <div className="mt-4 border-t border-zinc-800/60 pt-4 space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-zinc-400">
                {editingLocId ? "Sửa địa điểm" : "Thêm địa điểm"}
              </span>
              <button
                onClick={() => {
                  setLocFormOpen(false);
                  setLocForm({ ...emptyLocForm });
                  setLocWards([]);
                }}
                className="text-zinc-500 hover:text-zinc-300"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="text-xs text-zinc-500 mb-1 block">
                  Tỉnh/Thành *
                </label>
                <select
                  value={locForm.provinceCode}
                  onChange={(e) => handleLocProvinceChange(e.target.value)}
                  className="w-full px-3 py-2 bg-zinc-800 border border-zinc-700/60 rounded-lg text-sm text-zinc-200 outline-none"
                >
                  <option value="">-- Chọn --</option>
                  {provinces.map((p) => (
                    <option key={p.code} value={p.code}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </div>
              {locWards.length > 0 && (
                <div>
                  <label className="text-xs text-zinc-500 mb-1 block">
                    Phường/Xã
                  </label>
                  <select
                    value={locForm.wardCode}
                    onChange={(e) =>
                      setLocForm((prev) => ({
                        ...prev,
                        wardCode: e.target.value,
                      }))
                    }
                    className="w-full px-3 py-2 bg-zinc-800 border border-zinc-700/60 rounded-lg text-sm text-zinc-200 outline-none"
                  >
                    <option value="">-- Chọn --</option>
                    {locWards.map((w) => (
                      <option key={w.code} value={w.code}>
                        {w.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              <div>
                <label className="text-xs text-zinc-500 mb-1 block">
                  Tên phòng gym
                </label>
                <input
                  type="text"
                  maxLength={120}
                  value={locForm.gymName}
                  onChange={(e) =>
                    setLocForm((prev) => ({ ...prev, gymName: e.target.value }))
                  }
                  placeholder="VD: California Fitness"
                  className="w-full px-3 py-2 bg-zinc-800 border border-zinc-700/60 rounded-lg text-sm text-zinc-200 outline-none"
                />
              </div>
              <div>
                <label className="text-xs text-zinc-500 mb-1 block">
                  Địa chỉ chi tiết
                </label>
                <input
                  type="text"
                  maxLength={255}
                  value={locForm.addressLine}
                  onChange={(e) =>
                    setLocForm((prev) => ({
                      ...prev,
                      addressLine: e.target.value,
                    }))
                  }
                  placeholder="Số nhà, tên đường..."
                  className="w-full px-3 py-2 bg-zinc-800 border border-zinc-700/60 rounded-lg text-sm text-zinc-200 outline-none"
                />
              </div>
            </div>
            <label className="flex items-center gap-2 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={locForm.isPrimary}
                onChange={(e) =>
                  setLocForm((prev) => ({
                    ...prev,
                    isPrimary: e.target.checked,
                  }))
                }
                className="w-4 h-4 rounded border-zinc-600 bg-zinc-800 text-green-500"
              />
              <span className="text-sm text-zinc-400">
                Đặt làm địa điểm chính
              </span>
            </label>
            <div className="flex gap-2 pt-1">
              <button
                onClick={() => {
                  setLocFormOpen(false);
                  setLocForm({ ...emptyLocForm });
                  setLocWards([]);
                }}
                className="flex-1 py-2 border border-zinc-700/60 text-zinc-400 text-sm rounded-lg hover:bg-zinc-800 transition-colors"
              >
                Hủy
              </button>
              <button
                onClick={submitLocForm}
                disabled={createMutation.isPending || updateMutation.isPending}
                className="flex-1 py-2 bg-green-500 hover:bg-green-400 disabled:bg-zinc-700 disabled:text-zinc-500 text-black text-sm font-bold rounded-lg transition-all flex items-center justify-center gap-1.5"
              >
                {(createMutation.isPending || updateMutation.isPending) && (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                )}
                {editingLocId ? "Lưu" : "Thêm"}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
