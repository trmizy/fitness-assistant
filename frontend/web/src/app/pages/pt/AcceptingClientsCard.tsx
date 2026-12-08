import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { UsersThreeIcon, CircleNotchIcon } from "@phosphor-icons/react";
import { profileService } from "../../services/api";
import { Switch } from "../../components/ui/switch";
import { Textarea } from "../../components/ui/textarea";
import { Button } from "../../components/ui/button";
import {
  ACCEPTING_REASON_MAX,
  applyAcceptingToProfileCache,
  readAcceptingState,
  reasonForRequest,
} from "./acceptingClients";

const PROFILE_KEY = ["my-profile"];

/**
 * Công tắc "Nhận khách mới" nằm trên trang Hồ sơ của chính PT. Giá trị lấy từ GET /profile/me (cùng query "my-profile" của trang),
 * ghi qua PATCH /profile/me/accepting-clients; lỗi thì hoàn lại giá trị cũ. Khi tắt, khách không gửi được yêu cầu thuê mới
 * nhưng khách đang tập vẫn giữ nguyên hợp đồng.
 */
export function AcceptingClientsCard() {
  const queryClient = useQueryClient();
  const { data, isLoading } = useQuery({ queryKey: PROFILE_KEY, queryFn: profileService.getProfile });
  const server = readAcceptingState(data);
  // null = chưa gõ gì, hiển thị lý do đang lưu trên server.
  const [draft, setDraft] = useState<string | null>(null);
  const reasonText = draft ?? server.reason;

  const mutation = useMutation({
    mutationFn: (v: { accepting: boolean; reason: string | null | undefined }) =>
      profileService.setAcceptingClients(v.accepting, v.reason),
    onMutate: async (v) => {
      await queryClient.cancelQueries({ queryKey: PROFILE_KEY });
      const previous = queryClient.getQueryData(PROFILE_KEY);
      queryClient.setQueryData(PROFILE_KEY, (old: any) => applyAcceptingToProfileCache(old, v.accepting, v.reason));
      return { previous };
    },
    onError: (e: any, _v, ctx) => {
      queryClient.setQueryData(PROFILE_KEY, ctx?.previous);
      toast.error(e?.response?.data?.error || "Không cập nhật được trạng thái nhận khách. Vui lòng thử lại.");
    },
    onSuccess: (_d, v) => {
      setDraft(null);
      toast.success(v.accepting ? "Bạn đang nhận khách mới" : "Đã tạm ngưng nhận khách mới");
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: PROFILE_KEY });
      void queryClient.invalidateQueries({ queryKey: ["pt-public-profile"] });
    },
  });

  const busy = mutation.isPending;
  const reasonDirty = !server.accepting && reasonText.trim() !== server.reason.trim();

  const onToggle = (next: boolean) =>
    mutation.mutate({ accepting: next, reason: reasonForRequest(next, reasonText) });

  return (
    <div className="bg-zinc-900 rounded-xl border border-zinc-800/60 p-4">
      <div className="flex items-start gap-3">
        <UsersThreeIcon className="w-5 h-5 mt-0.5 shrink-0 text-green-400" />
        <div className="min-w-0 flex-1">
          <label htmlFor="pt-accepting-clients" className="text-sm font-bold text-zinc-200">
            Nhận khách mới
          </label>
          <p className="text-xs text-zinc-500 mt-0.5">
            Khi tắt, khách hàng sẽ không gửi được yêu cầu thuê mới. Khách đang tập vẫn giữ nguyên.
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {busy && <CircleNotchIcon className="w-4 h-4 animate-spin text-zinc-500" />}
          <Switch
            id="pt-accepting-clients"
            checked={server.accepting}
            disabled={isLoading || busy}
            onCheckedChange={onToggle}
            aria-label="Nhận khách mới"
          />
        </div>
      </div>

      {!server.accepting && (
        <div className="mt-3 space-y-2">
          <label htmlFor="pt-not-accepting-reason" className="text-xs text-zinc-500 block">
            Lý do (không bắt buộc) — khách hàng sẽ thấy lý do này
          </label>
          <Textarea
            id="pt-not-accepting-reason"
            value={reasonText}
            maxLength={ACCEPTING_REASON_MAX}
            disabled={busy}
            placeholder="Ví dụ: Lịch đã kín đến hết tháng, mình sẽ mở lại sớm."
            onChange={(e) => setDraft(e.target.value)}
          />
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-zinc-600">
              {reasonText.length}/{ACCEPTING_REASON_MAX}
            </span>
            <Button
              size="sm"
              disabled={busy || !reasonDirty}
              onClick={() => mutation.mutate({ accepting: false, reason: reasonForRequest(false, reasonText) })}
            >
              Lưu lý do
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
