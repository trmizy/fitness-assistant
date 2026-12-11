/**
 * Lời giải thích cho lần tìm PT của AI Coach: người dùng phải biết đang lọc theo điều kiện nào, lấy từ đâu (họ nói / hồ sơ),
 * và sửa bằng cách nào. Xác định hoàn toàn, không gọi LLM, không lộ tên trường hay enum.
 */
import type { AgentPreferences, PTCandidate } from "@gym-coach/shared";

/**
 * Chỉ dùng cho lượt DÒ "bỏ giới hạn ngân sách": phải gửi một con số (trần của AgentPreferencesSchema), vì gửi thiếu thì
 * một user-service bản cũ (chưa triển khai quy tắc "không lấy ngân sách từ hồ sơ") vẫn tự lấy lại ngân sách trong hồ sơ. Lượt tìm thật không bao giờ gửi số này.
 */
export const NO_CAP_BUDGET_VND = 100_000_000;

export type PtSearchOrigins = {
  /** Các điều kiện người dùng đã tự nói trong cuộc trò chuyện này. */
  stated: ReadonlySet<string>;
  /** Giá trị đang có trong hồ sơ, để chỉ ghi "từ hồ sơ" khi đúng là nó. `budgetVnd` KHÔNG BAO GIỜ được dùng: ngân sách tìm PT không đến từ hồ sơ (quy tắc sản phẩm). */
  profile: { goal?: string | null; days?: number[]; sessionMinutes?: number | null; budgetVnd?: number | null };
  noBudgetCap: boolean;
};

export type PtSearchReference = { source?: string; label?: string | null } | null | undefined;

const GOAL_VI: Record<string, string> = {
  WEIGHT_LOSS: "giảm mỡ", MUSCLE_GAIN: "tăng cơ", MAINTENANCE: "duy trì vóc dáng", ATHLETIC_PERFORMANCE: "hiệu suất thể thao", RECOMPOSITION: "giảm mỡ + tăng cơ",
};
const DAY_VI: Record<number, string> = { 1: "T2", 2: "T3", 3: "T4", 4: "T5", 5: "T6", 6: "T7", 7: "CN" };
const money = (v: number) => `${new Intl.NumberFormat("vi-VN").format(v)}đ`;
const dayList = (days: number[]) => [...days].sort((a, b) => a - b).map((d) => DAY_VI[d] ?? String(d)).join(", ");

function fromProfile(key: "goal" | "days" | "sessionMinutes", preferences: AgentPreferences, origins: PtSearchOrigins): boolean {
  if (origins.stated.has(key)) return false;
  const used = preferences[key];
  const stored = origins.profile[key];
  if (used === undefined || stored === undefined || stored === null) return false;
  return Array.isArray(used) && Array.isArray(stored)
    ? used.length === stored.length && used.every((d) => stored.includes(d))
    : used === stored;
}

/** Một câu nhắc khi đang dùng giá trị trong hồ sơ; null khi mọi thứ do người dùng vừa nói. */
export function profileValuesNote(preferences: AgentPreferences, origins: PtSearchOrigins): string | null {
  const parts: string[] = [];
  if (preferences.goal && fromProfile("goal", preferences, origins)) parts.push(`mục tiêu ${GOAL_VI[preferences.goal]}`);
  if (preferences.days && fromProfile("days", preferences, origins)) parts.push(`lịch ${dayList(preferences.days)}`);
  if (!parts.length) return null;
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} và ${parts[parts.length - 1]}` : parts[0];
  return `Mình dùng ${list} trong hồ sơ của bạn — muốn đổi thì cứ nói.`;
}

function conditionLines(preferences: AgentPreferences, origins: PtSearchOrigins, reference: PtSearchReference): string[] {
  const from = (key: "goal" | "days" | "sessionMinutes") =>
    fromProfile(key, preferences, origins) ? " (lấy từ hồ sơ của bạn)" : origins.stated.has(key) ? " (bạn đã nói)" : "";
  const lines: string[] = [];
  if (preferences.goal) lines.push(`Mục tiêu: ${GOAL_VI[preferences.goal]}${from("goal")}`);
  if (origins.noBudgetCap) lines.push("Ngân sách: không giới hạn (bạn đã nói)");
  else if (preferences.budgetVnd) lines.push(`Ngân sách: tối đa ${money(preferences.budgetVnd)}/${preferences.budgetUnit === "SESSION" ? "buổi" : "gói"}${origins.stated.has("budgetVnd") ? " (bạn đã nói)" : ""}`);
  if (preferences.days) lines.push(`Ngày tập: ${dayList(preferences.days)}${from("days")}`);
  if (preferences.sessionMinutes) lines.push(`Mỗi buổi: tối đa ${preferences.sessionMinutes} phút${from("sessionMinutes")}`);
  if (preferences.mode) lines.push(`Hình thức: ${preferences.mode === "ONLINE" ? "online" : "tập trực tiếp"} (bạn đã nói)`);
  // ONLINE bỏ qua khoảng cách. Không nói tên khu vực khi user-service không xác định được.
  if (preferences.mode !== "ONLINE" && reference?.label) {
    lines.push(`Khu vực: ${reference.label}${reference.source === "PROFILE" ? " (lấy từ hồ sơ của bạn)" : " (bạn đã nói)"}`);
  }
  return lines;
}

/** Cách viết số tiền mà parseConstraintPhrase đọc lại được. */
function budgetPhrase(vnd: number): string {
  return vnd < 1_000_000 ? `${vnd / 1000}k` : `${String(vnd / 1_000_000).replace(".", ",")} triệu`;
}

type Relaxation = { name: string; count: number; finding: string; say: string };

/**
 * Trả lời khi không có PT nào. `search` được gọi lại tối đa 4 lần, mỗi lần nới đúng MỘT điều kiện, để biết cái nào đang
 * chặn; lần dò lỗi thì bỏ qua, không làm hỏng câu trả lời.
 */
export async function explainEmptyPtSearch(
  preferences: AgentPreferences,
  origins: PtSearchOrigins,
  reference: PtSearchReference,
  search: (preferences: AgentPreferences) => Promise<{ candidates: PTCandidate[] }>,
): Promise<string> {
  const probe = async (change: Partial<AgentPreferences>) =>
    search({ ...preferences, ...change }).then((r) => r.candidates, () => [] as PTCandidate[]);
  // Đơn vị của ngân sách quyết định "rẻ nhất" so theo giá mỗi buổi hay giá cả gói (cùng quy tắc với bộ lọc của user-service).
  const perSession = preferences.budgetUnit === "SESSION";
  const prices = (list: PTCandidate[]) => list.flatMap((c) => c.packages.map((p) => (perSession ? p.price / Math.max(1, p.sessions) : p.price)));

  const budget = !origins.noBudgetCap && preferences.budgetVnd
    ? probe({ budgetVnd: NO_CAP_BUDGET_VND }).then((list): Relaxation | null => {
        const cheapest = Math.min(...prices(list));
        if (!list.length || !Number.isFinite(cheapest)) return null;
        const suggested = Math.ceil(cheapest / 10_000) * 10_000;
        return { name: "ngân sách", count: list.length,
          finding: perSession
            ? `giá rẻ nhất mình thấy là ${money(Math.ceil(cheapest))}/buổi, cao hơn ngân sách ${money(preferences.budgetVnd!)}/buổi`
            : `gói phù hợp rẻ nhất mình thấy là ${money(cheapest)}, cao hơn ngân sách ${money(preferences.budgetVnd!)}`,
          say: `Tìm PT ngân sách ${budgetPhrase(suggested)}${perSession ? " một buổi" : ""}` };
      })
    : null;
  const days = preferences.days && preferences.days.length < 7
    ? probe({ days: [1, 2, 3, 4, 5, 6, 7] }).then((list): Relaxation | null => {
        const free = new Map<number, number>();
        for (const c of list) for (const d of c.availableDays) if (!preferences.days!.includes(d)) free.set(d, (free.get(d) ?? 0) + 1);
        const extra = [...free].sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, 2).map(([d]) => d);
        if (!extra.length) return null;
        return { name: "ngày tập", count: list.length, finding: `có PT phù hợp nhưng rảnh vào ngày khác (${dayList(extra)})`,
          say: `Tìm PT tập ${dayList([...preferences.days!, ...extra])}` };
      })
    : null;
  const online = preferences.mode !== "ONLINE"
    ? probe({ mode: "ONLINE", placeText: undefined, wardCode: undefined, provinceCode: undefined }).then((list): Relaxation | null =>
        list.length
          ? { name: "hình thức và khu vực", count: list.length, finding: `tập online thì có ${list.length} PT phù hợp`, say: "Tìm PT online" }
          : null)
    : null;
  const longer = preferences.sessionMinutes && preferences.sessionMinutes < 180
    ? probe({ sessionMinutes: 180 }).then((list): Relaxation | null => {
        const shortest = Math.min(...list.flatMap((c) => c.packages.map((p) => p.sessionMinutes)));
        if (!list.length || !Number.isFinite(shortest) || shortest <= preferences.sessionMinutes!) return null;
        return { name: "thời lượng buổi", count: list.length, finding: `các gói phù hợp có buổi từ ${shortest} phút`,
          say: `Tìm PT buổi ${shortest} phút` };
      })
    : null;

  // Điều kiện mà nới ra được nhiều PT nhất đứng trước; bằng nhau thì giữ thứ tự ngân sách, ngày, hình thức, thời lượng.
  const found = (await Promise.all([budget, days, online, longer]))
    .filter((r): r is Relaxation => !!r)
    .sort((a, b) => b.count - a.count)
    .slice(0, 2);

  const lines = ["Chưa có PT nào khớp. Mình đang lọc theo:", ...conditionLines(preferences, origins, reference).map((l) => `- ${l}`), ""];
  if (found.length) {
    lines.push(`Vướng nhất là **${found[0].name}**: ${found[0].finding}.`, "", "Bạn có thể nhắn:");
    lines.push(...found.map((r) => `- "${r.say}"`));
  } else {
    lines.push("Nới riêng từng điều kiện vẫn chưa có PT nào. Bạn thử đổi nhiều điều kiện cùng lúc, hoặc xem toàn bộ huấn luyện viên tại mục **Huấn luyện viên** của ứng dụng.");
  }
  return lines.join("\n");
}
