import { useState } from "react";
import { ActivityIndicator, Switch, Text, View } from "react-native";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { UsersRound } from "lucide-react-native";

import { Button, Card, Input, useToast } from "../../components/ui";
import { profileService } from "../../services/api";
import { useApp } from "../../context/AppContext";
import { useWorkspaceAccent } from "../../theme/workspace";
import { designTokens } from "../../theme/colors";
import { ACCEPTING_REASON_MAX, applyAcceptingToProfileCache, readAcceptingState, reasonForRequest } from "./acceptingClients";

/**
 * Công tắc "Nhận khách mới" trên màn Hồ sơ của PT. Giá trị lấy từ GET /profile/me (cùng query ["my-profile", uid] của màn),
 * ghi qua PATCH /profile/me/accepting-clients; lỗi thì hoàn lại giá trị cũ. Khi tắt, khách không gửi được yêu cầu thuê mới
 * nhưng khách đang tập vẫn giữ nguyên hợp đồng.
 */
export function AcceptingClientsCard() {
  const toast = useToast();
  const accent = useWorkspaceAccent();
  const queryClient = useQueryClient();
  const { user } = useApp();
  const uid = user?.id ?? "guest";
  const profileKey = ["my-profile", uid];

  const { data, isLoading } = useQuery({ queryKey: profileKey, queryFn: () => profileService.getProfile() });
  const server = readAcceptingState(data);
  // null = chưa gõ gì, hiển thị lý do đang lưu trên server.
  const [draft, setDraft] = useState<string | null>(null);
  const reasonText = draft ?? server.reason;

  const mutation = useMutation({
    mutationFn: (v: { accepting: boolean; reason: string | null | undefined }) =>
      profileService.setAcceptingClients(v.accepting, v.reason),
    onMutate: async (v) => {
      await queryClient.cancelQueries({ queryKey: profileKey });
      const previous = queryClient.getQueryData(profileKey);
      queryClient.setQueryData(profileKey, (old: any) => applyAcceptingToProfileCache(old, v.accepting, v.reason));
      return { previous };
    },
    onError: (e: any, _v, ctx) => {
      queryClient.setQueryData(profileKey, ctx?.previous);
      const msg = e?.response?.data?.error?.message || e?.response?.data?.error;
      toast.show(typeof msg === "string" ? msg : "Không cập nhật được trạng thái nhận khách. Vui lòng thử lại.", "danger");
    },
    onSuccess: (_d, v) => {
      setDraft(null);
      toast.show(v.accepting ? "Bạn đang nhận khách mới" : "Đã tạm ngưng nhận khách mới", "success");
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: profileKey });
      void queryClient.invalidateQueries({ queryKey: ["pt-public-profile", uid] });
    },
  });

  const busy = mutation.isPending;
  const reasonDirty = !server.accepting && reasonText.trim() !== server.reason.trim();

  return (
    <Card className="gap-3 p-4">
      <View className="flex-row items-center gap-3">
        <View className="h-11 w-11 items-center justify-center rounded-xl bg-primary/15">
          <UsersRound size={20} color={accent.primary} />
        </View>
        <View className="min-w-0 flex-1">
          <Text className="font-body-semibold text-sm text-foreground">Nhận khách mới</Text>
          <Text className="mt-0.5 font-body text-xs text-muted-foreground">
            Khi tắt, khách hàng sẽ không gửi được yêu cầu thuê mới. Khách đang tập vẫn giữ nguyên.
          </Text>
        </View>
        {busy ? (
          <ActivityIndicator color={accent.primary} />
        ) : (
          <Switch
            accessibilityLabel="Nhận khách mới"
            value={server.accepting}
            disabled={isLoading}
            onValueChange={(next) => mutation.mutate({ accepting: next, reason: reasonForRequest(next, reasonText) })}
            trackColor={{ true: accent.primary, false: designTokens.mutedForeground }}
          />
        )}
      </View>

      {!server.accepting ? (
        <View className="gap-2">
          <Input
            label="Lý do (không bắt buộc) — khách hàng sẽ thấy lý do này"
            value={reasonText}
            onChangeText={setDraft}
            maxLength={ACCEPTING_REASON_MAX}
            multiline
            numberOfLines={3}
            editable={!busy}
            placeholder="Ví dụ: Lịch đã kín đến hết tháng, mình sẽ mở lại sớm."
          />
          <View className="flex-row items-center justify-between">
            <Text className="font-body text-xs text-muted-foreground">
              {reasonText.length}/{ACCEPTING_REASON_MAX}
            </Text>
            <Button
              size="sm"
              disabled={busy || !reasonDirty}
              onPress={() => mutation.mutate({ accepting: false, reason: reasonForRequest(false, reasonText) })}
            >
              Lưu lý do
            </Button>
          </View>
        </View>
      ) : null}
    </Card>
  );
}
