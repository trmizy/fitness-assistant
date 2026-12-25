import { Linking, Pressable, Text, View } from "react-native";
import { useQuery } from "@tanstack/react-query";

import { Avatar } from "../../components/ui";
import { apiBaseUrl } from "../../config/serverUrl";
import { useApp } from "../../context/AppContext";
import { aiSubscriptionService, type AiTier } from "../../services/api";
import { webOrigin } from "../services/gymHours";
import { AI_PLAN_BADGE_LABEL, aiPlanKeys, aiPlanPageUrl, isAiTier } from "./aiPlan";

/**
 * Tông màu giống web: Free xám, VIP vàng, PT Pro màu chính. Dùng token chứ không mã màu, nên theo cả giao
 * diện sáng/tối và màu nhấn của không gian làm việc.
 *  - inline: nền nhạt như Badge, đặt cạnh nhãn vai trò trên trang Cá nhân.
 *  - avatar: nền đặc (bg-card) + viền màu, vì nó đè lên ảnh đại diện; nền trong suốt sẽ khó đọc trên ảnh.
 */
const INLINE: Record<AiTier, { box: string; text: string }> = {
  FREE: { box: "bg-panel", text: "text-muted-foreground" },
  VIP: { box: "bg-warning/15", text: "text-warning" },
  PT_PRO: { box: "bg-primary/15", text: "text-primary" },
};
const ON_AVATAR: Record<AiTier, { box: string; text: string }> = {
  FREE: { box: "border-border", text: "text-muted-foreground" },
  VIP: { box: "border-warning", text: "text-warning" },
  PT_PRO: { box: "border-primary", text: "text-primary" },
};

/**
 * Gói AI của người dùng dưới dạng nhãn nhỏ ("Free" / "VIP" / "PT Pro"); chạm vào mở trang gói AI trên web.
 * Chỉ cho khách hàng và PT. Trong lúc tải hoặc khi lỗi thì không hiện gì, thay vì đoán là "Free".
 */
export function AiPlanBadge({ variant = "inline" }: { variant?: "inline" | "avatar" }) {
  const { user, role } = useApp();
  const eligible = role === "client" || role === "pt";
  const mine = useQuery({
    queryKey: aiPlanKeys.mine(user?.id),
    queryFn: aiSubscriptionService.mine,
    enabled: !!user?.id && eligible,
    staleTime: 60_000,
  });
  const tier = mine.data?.tier;
  if (!eligible || !isAiTier(tier)) return null;

  const label = AI_PLAN_BADGE_LABEL[tier];
  const tone = variant === "avatar" ? ON_AVATAR[tier] : INLINE[tier];
  const box =
    variant === "avatar"
      ? `rounded-full border bg-card px-1.5 py-px ${tone.box}`
      : `self-start rounded-full px-2.5 py-0.5 ${tone.box}`;
  const text = variant === "avatar" ? "text-[10px] leading-3" : "text-xs";

  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={`Gói AI: ${label}. Mở trang gói AI trên web`}
      testID="ai-plan-badge"
      hitSlop={variant === "avatar" ? { top: 8, bottom: 8, left: 8, right: 8 } : 6}
      className={box}
      onPress={() =>
        void Linking.openURL(aiPlanPageUrl(webOrigin({ webUrl: process.env.EXPO_PUBLIC_WEB_URL, apiUrl: apiBaseUrl() }), role))
      }
    >
      <Text numberOfLines={1} className={`font-body-semibold ${text} ${tone.text}`}>
        {label.replace(/ /g, "\u00A0")}
      </Text>
    </Pressable>
  );
}

/** Ảnh đại diện có nhãn gói AI gắn ở mép dưới, như nhãn "Pro" trên avatar. Không có gói thì chỉ là ảnh đại diện. */
export function AvatarWithAiPlan({ name, uri, size = 44 }: { name: string; uri?: string | null; size?: number }) {
  return (
    <View style={{ width: size, height: size }}>
      <Avatar uri={uri} name={name} size={size} />
      <View pointerEvents="box-none" className="absolute -bottom-2 left-0 right-0 items-center">
        <AiPlanBadge variant="avatar" />
      </View>
    </View>
  );
}
