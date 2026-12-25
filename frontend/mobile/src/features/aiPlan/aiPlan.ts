import type { AiTier } from "../../services/api";

/**
 * Nhãn gói AI cạnh ảnh đại diện (Free / VIP / PT Pro), cùng chữ với nhãn trên web
 * (frontend/web/src/app/components/layout/AiPlanBadge.tsx). Trang gói có tên đầy đủ, nhãn chỉ cần ngắn.
 */
export const AI_PLAN_BADGE_LABEL: Record<AiTier, string> = { FREE: "Free", VIP: "VIP", PT_PRO: "PT Pro" };

/** Server trả tier lạ (bản mới hơn app) thì không đoán, nhãn không hiện. */
export function isAiTier(value: unknown): value is AiTier {
  return value === "FREE" || value === "VIP" || value === "PT_PRO";
}

/**
 * Query key giống web: luôn mang user id, nên đổi tài khoản không bao giờ hiện gói của người trước
 * (AppContext cũng xoá cả cache khi đăng nhập/đăng xuất).
 */
export const aiPlanKeys = {
  mine: (userId: string | undefined) => ["ai-plan", userId ?? "anon", "mine"] as const,
};

/** Trang gói chỉ có trên web (thanh toán qua cổng của web): PT mở trang PT, còn lại mở trang khách hàng. */
export function aiPlanPageUrl(origin: string, role: string | undefined): string {
  const path = role === "pt" ? "/pt/ai-plan" : "/client/ai-plan";
  return `${origin.replace(/\/+$/, "")}${path}`;
}
