import { useState } from "react";
import { useNavigate } from "react-router";
import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import { ShieldWarningIcon as ShieldAlert, DownloadSimpleIcon as Download, UploadSimpleIcon as Upload, TrashIcon as Trash2, CircleNotchIcon as Loader2, XIcon as X } from "@phosphor-icons/react";
import { profileService } from "../../../services/api";
import { useApp } from "../../../context/AppContext";
import { SectionCard } from "./components/SectionCard";
import { LinkRow } from "./components/LinkRow";

/**
 * Settings → Privacy & Data. The delete action below calls the real
 * `DELETE /profile/me` — in one transaction (user-service
 * profileRepository.deleteProfileDataByUserId) it deletes every InBody
 * measurement of the caller and, for a normal user, the UserProfile row. For
 * a trainer or a PT applicant the row is KEPT (professional profile, packages,
 * registration documents, running contracts) and only the personal
 * client-side fields are reset (profile-personal-data.ts). Then it fires a
 * best-effort request to delete the AI conversations (a failure there is
 * only logged server-side). It does NOT delete the login account,
 * workouts, roadmap/nutrition data (including body figures already copied
 * into a roadmap cycle), contracts, payments, or chat messages. Per spec
 * §13 ("do not invent an action if the backend does not support safe
 * scoped deletion"), this is labeled for exactly what it does — never
 * "Delete Account" — and the confirmation dialog spells out the real scope
 * before the call fires. See impact analysis §11.
 */
export function PrivacyDataSection() {
  const navigate = useNavigate();
  const { logout } = useApp();
  const [confirming, setConfirming] = useState(false);

  const mutation = useMutation({
    mutationFn: () => profileService.deleteProfileData(),
    onSuccess: () => {
      toast.success("Đã xoá dữ liệu hồ sơ");
      logout();
      navigate("/login");
    },
    onError: () => toast.error("Không thể xoá dữ liệu — thử lại sau"),
  });

  return (
    <SectionCard
      id="privacy-data"
      icon={ShieldAlert}
      iconColor="text-rose-400"
      iconBg="bg-rose-500/10 border-rose-500/20"
      title="Quyền riêng tư & Dữ liệu"
      description="Xuất, nhập và quản lý dữ liệu của bạn"
    >
      <LinkRow
        icon={Download}
        label="Xuất dữ liệu"
        description="Tải hồ sơ, phiếu InBody, số đo cơ thể và lịch sử tập luyện về máy (JSON hoặc CSV)"
        to="/client/export-data"
        testId="settings-link-export"
      />
      <LinkRow
        icon={Upload}
        label="Nhập lịch sử tập luyện"
        description="Nhập dữ liệu từ file export của Hevy, Strong hoặc FitNotes"
        to="/client/import-workouts"
        testId="settings-link-import"
      />

      <div className="pt-2 border-t border-zinc-800/60">
        {!confirming ? (
          <button
            type="button"
            data-testid="settings-delete-profile-data"
            onClick={() => setConfirming(true)}
            className="flex items-center gap-2 text-sm text-rose-400 hover:text-rose-300 transition-colors"
          >
            <Trash2 className="w-4 h-4" /> Xoá dữ liệu hồ sơ
          </button>
        ) : (
          <div className="rounded-lg border border-rose-500/30 bg-rose-500/5 p-3 space-y-2.5">
            <p className="text-xs text-rose-200">
              Thao tác này xoá thông tin hồ sơ (chiều cao, cân nặng, mục tiêu, tuỳ
              chọn tập luyện...), toàn bộ số đo InBody đã lưu và yêu cầu xoá lịch
              sử trò chuyện AI.
              <strong className="block mt-1">
                Thao tác này KHÔNG xoá tài khoản đăng nhập, lịch sử tập luyện, lộ
                trình và dinh dưỡng (kể cả số đo đã được dùng để lập lộ trình),
                hợp đồng PT, giao dịch ví, hoặc tin nhắn chat — những dữ liệu đó
                vẫn còn nguyên.
              </strong>
              Với huấn luyện viên (kể cả người đã nộp hồ sơ huấn luyện viên), hồ sơ
              nghề nghiệp và giấy tờ đăng ký vẫn được giữ lại.
              Không thể hoàn tác.
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                data-testid="settings-delete-profile-data-confirm"
                disabled={mutation.isPending}
                onClick={() => mutation.mutate()}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold bg-rose-500 text-white hover:bg-rose-400 disabled:opacity-50"
              >
                {mutation.isPending && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                Xác nhận xoá
              </button>
              <button
                type="button"
                onClick={() => setConfirming(false)}
                disabled={mutation.isPending}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold text-zinc-400 hover:text-zinc-200"
              >
                <X className="w-3.5 h-3.5" /> Huỷ
              </button>
            </div>
          </div>
        )}
      </div>
    </SectionCard>
  );
}
