import { useEffect, useState } from "react";
import { Link } from "react-router";
import { fitnessAgentService, type AgentChatBlock, type AgentReply } from "../../services/fitnessAgent";
import { profileService } from "../../services/api";
import { isSafeHttpUrl } from "../../utils/safeUrl";
import { DayMacroEstimate } from "../nutrition/DayMacroEstimate";
import { PtCarousel339 } from "../lucian/PtCarousel339";
import { PtProfileCard054 } from "../lucian/PtProfileCard054";
import { buildPtCardModel } from "../lucian/ptCardModel";

/**
 * PT photo on a recommendation card. The URL in the saved chat block is a presigned S3 link that is only valid for 5 minutes, so an older
 * conversation shows a broken image. On a load error, ask the PT detail API for a freshly signed URL once; if that fails too, show the
 * initial instead of a broken-image icon.
 *
 * Disk storage (local dev, seed data) gives a same-origin path such as "/uploads/profile-photos/<id>.webp" instead of an absolute
 * link; the browser resolves it against the page (vite proxy / nginx `location /uploads/`), so it is accepted too. Protocol-relative
 * "//host/..." is still refused.
 */
const avatarSrc = (u: unknown): string | null =>
  typeof u === "string" && (isSafeHttpUrl(u) || /^\/(?!\/)/.test(u)) ? u : null;

function PtCandidateAvatar({ ptId, name, initialUrl, className = "h-10 w-10", fallbackClassName = "bg-zinc-800 text-sm text-zinc-300" }: { ptId: string; name: string; initialUrl?: string | null; className?: string; fallbackClassName?: string }) {
  const [src, setSrc] = useState<string | null>(avatarSrc(initialUrl));
  const [retried, setRetried] = useState(false);
  useEffect(() => { setSrc(avatarSrc(initialUrl)); setRetried(false); }, [initialUrl, ptId]);
  async function recover() {
    if (retried) return setSrc(null);
    setRetried(true);
    try {
      const detail = await profileService.getPTDetail(ptId);
      const fresh = detail?.photoUrl;
      const next = avatarSrc(fresh);
      setSrc(next && next !== src ? next : null);
    } catch {
      setSrc(null);
    }
  }
  if (!src) {
    return <span aria-hidden className={`flex ${className} flex-shrink-0 items-center justify-center rounded-full font-semibold ${fallbackClassName}`}>{(name?.trim()?.[0] ?? "?").toUpperCase()}</span>;
  }
  return <img src={src} alt="" onError={() => void recover()} className={`${className} flex-shrink-0 rounded-full object-cover`} />;
}

/** Backend action results name the destination by domain (ai-service / fitness-service contract). The web app's real routes differ
 * for training: the "Tập luyện" page lives at /client/workout, so "/client/training" would be a 404. Only listed targets get a link. */
const NEXT_URL_ROUTE: Record<string, string> = {
  "/client/contracts": "/client/contracts",
  "/client/training": "/client/workout",
  "/client/dashboard": "/client/dashboard",
  "/client/nutrition": "/client/nutrition",
};

const button = "min-h-11 rounded-lg border border-emerald-600 px-3 py-2 text-sm text-emerald-300 disabled:opacity-50";
const money = (n: number) => new Intl.NumberFormat("vi-VN", { style: "currency", currency: "VND" }).format(n);
const RISK_LABEL_VI: Record<string, string> = { LOW: "Rủi ro thấp", MEDIUM: "Rủi ro trung bình", HIGH: "Rủi ro cao" };
const RISK_CLASS: Record<string, string> = {
  LOW: "bg-zinc-700/60 text-zinc-300 border-zinc-600",
  MEDIUM: "bg-amber-500/10 text-amber-300 border-amber-500/40",
  HIGH: "bg-red-500/10 text-red-300 border-red-500/40",
};
function RiskBadge({ risk }: { risk?: "LOW" | "MEDIUM" | "HIGH" }) {
  if (!risk || !RISK_LABEL_VI[risk]) return null;
  return <span className={`inline-block shrink-0 rounded-full border px-2 py-0.5 text-xs font-medium ${RISK_CLASS[risk]}`}>{RISK_LABEL_VI[risk]}</span>;
}
// Same Vietnamese labels as backend's TRAINING_DECISION_LABEL_VI/NUTRITION_DECISION_LABEL_VI
// (ai-service/src/services/fitness-agent.service.ts) — kept in sync manually, no shared package export.
const TRAINING_DECISION_LABEL_VI: Record<string, string> = {
  KEEP: "Giữ nguyên", PROGRESS: "Tăng tải", ADJUST: "Điều chỉnh nhỏ", DELOAD: "Giảm tải (deload)",
  REBUILD: "Xây lại chương trình", INSUFFICIENT_DATA: "Chưa đủ dữ liệu",
};
const NUTRITION_DECISION_LABEL_VI: Record<string, string> = {
  KEEP_PLAN: "Giữ nguyên dinh dưỡng", PROPOSE_ADJUSTMENT: "Đề xuất điều chỉnh", PROPOSE_DIET_BREAK: "Đề xuất nghỉ diet break",
  REQUEST_MORE_DATA: "Cần thêm dữ liệu", EARLY_REVIEW: "Cần xem xét sớm", ESCALATE: "Cần chuyên gia xem xét",
};
// Exported so GuidedRoadmapWizard's own goal-image result card (Step 3) uses the exact same
// Vietnamese muscle-group labels as this chat block — one source of truth for the wording.
export const focusLabels: Record<string, string> = { SHOULDERS: "Vai", CHEST: "Ngực", BACK: "Lưng", ARMS: "Tay", LEGS: "Chân", GLUTES: "Mông", GENERAL: "Toàn thân" };
// Same field labels/value formatting as the backend's own SlotDefinition.label/format
// (agent-workflow/workflows/*.workflow.ts) — kept in sync manually, no shared package export.
const PROFILE_FIELD_LABEL_VI: Record<string, string> = {
  goal: "Mục tiêu", targetWeight: "Cân nặng mục tiêu", age: "Tuổi", gender: "Giới tính",
  heightCm: "Chiều cao", currentWeight: "Cân nặng hiện tại",
};
const GOAL_LABEL_VI: Record<string, string> = { WEIGHT_LOSS: "Giảm mỡ", MUSCLE_GAIN: "Tăng cơ", MAINTENANCE: "Duy trì", ATHLETIC_PERFORMANCE: "Hiệu suất thể thao", RECOMPOSITION: "Giảm mỡ + tăng cơ" };
const GENDER_LABEL_VI: Record<string, string> = { MALE: "Nam", FEMALE: "Nữ", OTHER: "Khác" };
function formatProfileFieldValue(field: string, value: unknown): string {
  if (value == null) return "Chưa thiết lập";
  if (field === "goal") return GOAL_LABEL_VI[String(value)] ?? String(value);
  if (field === "gender") return GENDER_LABEL_VI[String(value)] ?? String(value);
  if (field === "targetWeight" || field === "currentWeight") return `${value} kg`;
  if (field === "heightCm") return `${value} cm`;
  if (field === "age") return `${value} tuổi`;
  return String(value);
}
export function FitnessAgentBlock({ block, sessionId, onReply, onQuickReply }: { block: AgentChatBlock; sessionId?: string; onReply: (reply: AgentReply) => void; onQuickReply?: (text: string) => void }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [completed, setCompleted] = useState(false);
  // L1: "Để sau"/"Bỏ qua" is NOT "saved". For generic confirmation cards it is a
  // local-only postponement (backend action stays pending); for workout/
  // nutrition previews "Bỏ qua" really cancels the draft server-side.
  const [dismissed, setDismissed] = useState(false);
  const [goal, setGoal] = useState("MUSCLE_GAIN");
  const [focus, setFocus] = useState<string[]>(block.attributes?.focusMuscles ?? []);
  const [muscularity, setMuscularity] = useState(block.attributes?.muscularity ?? "MODERATE");
  const [leanness, setLeanness] = useState(block.attributes?.relativeLeanness ?? "MODERATE");
  async function dismissDraft() {
    if (busy || completed || dismissed || !block.actionId) return;
    setBusy(true); setError("");
    try { onReply(await fitnessAgentService.dismiss(block.actionId)); setDismissed(true); }
    catch (e: any) { setError(e.response?.data?.error?.message ?? e.message ?? "Thao tác thất bại. Hãy thử lại."); }
    finally { setBusy(false); }
  }
  async function run(fn: () => Promise<AgentReply>) {
    if (busy || completed) return;
    setBusy(true); setError("");
    try { onReply(await fn()); setCompleted(true); }
    catch (e: any) { setError(e.response?.data?.error?.message ?? e.message ?? "Thao tác thất bại. Hãy thử lại."); }
    finally { setBusy(false); }
  }
  return <section className="mt-3 min-w-0 space-y-3 break-words" onClick={e => e.stopPropagation()} aria-busy={busy}>
    {block.warnings?.map(w => <p key={w} className="text-amber-300">{w}</p>)}
    {block.type === "PT_RECOMMENDATIONS" && (block.candidates?.length ?? 0) > 0 && <PtCarousel339 label="Gợi ý PT, kéo ngang để xem thêm" items={block.candidates!.map((c: any, i: number) => {
      const model = buildPtCardModel(c, i);
      return {
        key: String(c.id),
        label: `Gợi ý ${i + 1}/${block.candidates!.length}: ${model.name}`,
        node: <PtProfileCard054
          model={model}
          avatar={<PtCandidateAvatar ptId={c.id} name={c.name} initialUrl={c.photoUrl} className="h-full w-full" fallbackClassName="bg-[var(--ux-surface-2)] text-xl text-[var(--ux-ink-2)]" />}
          action={model.action === "profile-link"
            ? <Link className="lx-ptc-cta" to={`/client/services?tab=coaches&ptId=${encodeURIComponent(c.id)}`}>Xem hồ sơ &amp; đặt lịch</Link>
            : model.action === "choose-plan"
              ? <button className="lx-ptc-cta" disabled={busy || completed} onClick={() => void run(() => fitnessAgentService.choose(block.recommendationId!, c.id, undefined))}>{completed ? "Đã chọn" : "Áp dụng plan"}</button>
              : null}
          hint={model.showProfileHint ? <p className="lx-ptc-hint">Đặt gói, chọn phòng gym và thanh toán trên trang PT.</p> : undefined}
        />,
      };
    })} />}
    {block.type === "PROGRAM_RECOMMENDATIONS" && block.candidates?.map((c, i) => <article key={c.id} className="rounded-xl border border-zinc-700 p-3 space-y-2">
      <div className="flex items-start gap-2">
        <PtCandidateAvatar ptId={c.id} name={c.name} initialUrl={c.photoUrl} />
        <div className="min-w-0"><h3 className="font-semibold text-zinc-100">{i + 1}. {c.name}</h3>
          <p className="text-emerald-300">Mức phù hợp: {c.compatibility?.total}/100</p></div>
      </div>
      {c.dataOrigin === "SYNTHETIC" && <p className="text-xs text-amber-300">Dữ liệu demo · Kết quả synthetic</p>}
      {c.specialties && <p>{c.specialties.join(" · ")}</p>}
      {c.yearsExperience && <p>Kinh nghiệm: {c.yearsExperience}</p>}
      {c.availableDays && <p>Lịch: {c.availableDays.map((d: number) => d === 7 ? "CN" : `T${d + 1}`).join(" · ")}</p>}
      {c.location?.label && <p className="break-words">📍 {c.location.label}{typeof c.location.distanceKm === "number" ? ` · ~${c.location.distanceKm} km` : ""}</p>}
      {c.daysPerWeek && <p>{c.daysPerWeek} buổi/tuần · {c.durationWeeks} tuần · khoảng {c.estimatedMinutes} phút/buổi</p>}
      {c.reviewCount > 0 && <p>Đánh giá {Number(c.averageRating).toFixed(1)}/5 ({c.reviewCount} lượt)</p>}
      <details><summary className="cursor-pointer min-h-11 py-2">Lý do và bằng chứng</summary>
        <ul className="list-disc pl-5">{c.why?.map((w: string) => <li key={w}>{w}</li>)}</ul>
        {c.narration?.uncertainty?.length > 0 && <div className="mt-2 rounded-lg bg-zinc-800/60 p-2 text-xs text-zinc-300 space-y-1">
          <p className="font-medium text-zinc-200">Lưu ý:</p>
          <ul className="list-disc pl-4">{c.narration.uncertainty.map((u: string) => <li key={u}>{u}</li>)}</ul>
        </div>}
        {c.history && <div className="mt-2 text-xs space-y-1">
          <p>{c.history.count > 0 ? `${c.history.count} hành trình tương đồng` : "Chưa đủ bằng chứng lịch sử."}</p>
          {c.history.medianTrainingAdherence != null && <p>Tuân thủ tập trung vị: {Math.round(c.history.medianTrainingAdherence * 100)}%</p>}
          {c.history.medianWeightChange != null && <p>Thay đổi cân nặng trung vị: {Number(c.history.medianWeightChange).toFixed(1)} kg / {c.history.medianDurationWeeks} tuần</p>}
          <p>{c.history.note}</p>
        </div>}
        {c.certificates?.map((cert: any, n: number) => <p className="text-xs" key={n}>{cert.name} · {cert.issuer} · {cert.verificationStatus}</p>)}
        {c.days?.map((day: any, n: number) => <div key={n} className="mt-2"><strong>Buổi {n + 1}</strong>{day.exercises?.map((e: any) => <p key={e.exerciseId}>{e.name}: {e.sets} × {e.reps}</p>)}</div>)}
      </details>
      {c.packages?.length > 0 && <div className="text-sm"><p className="text-zinc-400">Gói dịch vụ</p>
        <ul className="list-disc pl-5">{c.packages.map((p: any) => <li key={p.id} className="break-words">{p.name} · {p.sessions} buổi · {money(p.price)}{p.mode ? ` · ${p.mode === "ONLINE" ? "Online" : p.mode === "OFFLINE" ? "Trực tiếp" : "Kết hợp"}` : ""}</li>)}</ul></div>}
      <div className="flex flex-wrap gap-2">
        {c.packages
          ? c.dataOrigin !== "SYNTHETIC" && <Link className={button} to={`/client/services?tab=coaches&ptId=${encodeURIComponent(c.id)}`}>Xem hồ sơ &amp; đặt lịch</Link>
          : <button className={button} disabled={busy || completed}
            onClick={() => void run(() => fitnessAgentService.choose(block.recommendationId!, c.id, undefined))}>
            {completed ? "Đã chọn" : "Áp dụng plan"}</button>}
      </div>
      {c.packages && c.dataOrigin !== "SYNTHETIC" && <p className="text-xs text-zinc-400">Đặt gói, chọn phòng gym và thanh toán trên trang PT.</p>}
    </article>)}
    {block.evidence?.length ? <details><summary className="min-h-11 py-2 cursor-pointer">Nguồn khoa học ({block.evidence.length})</summary>
      {block.evidence.map(e => <div key={e.id} className="mb-3 text-xs"><a href={isSafeHttpUrl(e.sourceUrl) ? e.sourceUrl : undefined} target="_blank" rel="noreferrer" className="text-cyan-300 underline">{e.title}</a><p>{e.evidenceLevel}</p><p>{e.finding}</p></div>)}
    </details> : null}
    {block.type === "ACTION_CONFIRMATION" && <div className="rounded-xl border border-amber-600/60 p-3 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-semibold">{block.title}</h3>
        <RiskBadge risk={block.risk} />
      </div>
      {block.summary?.ptName && <p>PT: {block.summary.ptName}</p>}
      {block.summary?.name && <p>Gói: {block.summary.name}</p>}
      {block.summary?.price != null && <p>Tổng giá: {money(block.summary.price)}</p>}
      {block.summary?.sessions && <p>{block.summary.sessions} buổi · {block.summary.sessionMinutes} phút · {block.summary.mode === "ONLINE" ? "Online" : "Trực tiếp"}</p>}
      {block.summary?.preferences?.days && <p>Lịch mong muốn: {block.summary.preferences.days.map((d: number) => d === 7 ? "CN" : `T${d + 1}`).join(" · ")}</p>}
      {block.summary?.durationWeeks && <p>{block.summary.days} buổi/tuần · {block.summary.durationWeeks} tuần</p>}
      {block.kind === "CREATE_PLAN_BUNDLE" && <div className="space-y-1.5 rounded-lg border border-zinc-700 p-2.5 text-xs">
        {block.summary?.roadmapSummary && <p className="text-zinc-200">{block.summary.roadmapSummary}</p>}
        {block.summary?.phaseCount > 0 && <p>📅 Lộ trình: {block.summary.phaseCount} giai đoạn · {block.summary.totalWeeks} tuần</p>}
        {/* Phase-by-phase detail so the user knows what they confirm (user test 2026-11-08: only "4 giai đoạn · 20 tuần" was shown). */}
        {Array.isArray(block.summary?.phases) && block.summary.phases.length > 0 && <ol className="space-y-1.5">
          {block.summary.phases.map((p: { index: number; name: string; typeLabel: string | null; weeks: number | null; dateRange?: string | null; reason: string | null }) => <li key={p.index} className="rounded-md border border-zinc-800 bg-zinc-900/60 p-2">
            <p className="font-medium text-zinc-200 break-words">Giai đoạn {p.index}: {p.name}{p.typeLabel && p.typeLabel !== p.name ? ` · ${p.typeLabel}` : ""}{p.weeks ? ` · ${p.weeks} tuần` : ""}</p>
            {p.dateRange && <p className="text-zinc-400">{p.dateRange}</p>}
            {p.reason && <p className="text-zinc-400 break-words">{p.reason}</p>}
          </li>)}
        </ol>}
        {Array.isArray(block.summary?.assumptions) && block.summary.assumptions.length > 0 && <details>
          <summary className="min-h-11 py-2 cursor-pointer text-zinc-300">Giả định khi lập lộ trình ({block.summary.assumptions.length})</summary>
          <ul className="list-disc space-y-0.5 pl-4 text-zinc-400">{block.summary.assumptions.map((a: string, i: number) => <li key={i} className="break-words">{a}</li>)}</ul>
        </details>}
        {Array.isArray(block.summary?.warnings) && block.summary.warnings.length > 0 && <ul className="list-disc space-y-0.5 pl-4 text-amber-300">
          {block.summary.warnings.map((w: string, i: number) => <li key={i} className="break-words">{w}</li>)}
        </ul>}
        {/* an active cycle outside any roadmap blocks activation; confirming closes exactly this one (history kept) — 2026-11-09 */}
        {block.summary?.legacyCycle && <p className="text-amber-300 break-words">🔁 Chu kỳ tập đang chạy{block.summary.legacyCycle.name ? ` “${block.summary.legacyCycle.name}”` : ""}{block.summary.legacyCycle.startDate ? ` (từ ${block.summary.legacyCycle.startDate})` : ""} sẽ được kết thúc khi xác nhận — lịch sử buổi tập và kết quả đánh giá vẫn được giữ.</p>}
        {block.summary?.workoutName
          ? <p>🏋️ Chương trình tập: {block.summary.workoutName} · {block.summary.workoutDaysPerWeek} buổi/tuần</p>
          : <p className="text-amber-300">🏋️ Chưa có chương trình tập mẫu khớp với mục tiêu này — khi xác nhận, chỉ lộ trình và dinh dưỡng được áp dụng; sau đó bạn có thể nhờ mình tạo lịch tập riêng.</p>}
        {/* the numbers confirming will write (fitness /nutrition/target-preview — same engine as the confirm step), 2026-11-09 */}
        {block.summary?.nutritionPreview
          ? <p>🥗 Dinh dưỡng{block.summary.nutritionPreview.kept ? " (giữ mục tiêu đang dùng)" : " (ước tính từ hồ sơ/InBody)"}: <strong>{block.summary.nutritionPreview.calories} kcal/ngày</strong> · đạm {block.summary.nutritionPreview.protein} g · tinh bột {block.summary.nutritionPreview.carbs} g · chất béo {block.summary.nutritionPreview.fat} g</p>
          : <p>🥗 Dinh dưỡng: sẽ tính tự động từ hồ sơ/InBody hiện tại khi xác nhận.</p>}
        {block.risk === "HIGH" && <p className="text-zinc-400">“Rủi ro cao” ở đây nghĩa là thao tác thay đổi dữ liệu thật của bạn (lộ trình, lịch tập, mục tiêu dinh dưỡng) — không phải rủi ro sức khỏe. Bạn có thể nhắn để điều chỉnh trước khi xác nhận.</p>}
      </div>}
      {block.kind === "PT_CLIENT_ACTION_PROPOSAL" && <div className="space-y-2 rounded-lg border border-zinc-700 p-2.5 text-xs">
        <p className="break-words text-zinc-200">👤 {block.summary?.clientLabel}</p>
        {Array.isArray(block.summary?.basedOn) && block.summary.basedOn.length > 0 && <ul className="list-disc space-y-0.5 pl-4 text-zinc-400">
          {block.summary.basedOn.map((e: string, i: number) => <li key={i}>{e}</li>)}
        </ul>}
        {Array.isArray(block.summary?.proposals) && block.summary.proposals.map((p: { title: string; body: string }, i: number) => <div key={i} className="space-y-1 rounded-md border border-zinc-800 bg-zinc-900/60 p-2">
          <p className="font-medium text-zinc-200">{p.title}</p>
          <p className="whitespace-pre-wrap break-words text-zinc-300">{p.body}</p>
        </div>)}
        <p className="text-amber-300">Bản nháp để bạn duyệt — chưa gửi gì cho client và chưa thay đổi dữ liệu nào.</p>
      </div>}
      {block.kind === "SAVE_GENERATED_PLAN" && <div className="space-y-1.5 rounded-lg border border-zinc-700 p-2.5 text-xs">
        <p>🏋️ {block.summary?.planName} · {block.summary?.daysPerWeek} buổi/tuần · {block.summary?.durationWeeks} tuần</p>
        <p className="text-amber-300">Sẽ thay thế lịch tập chưa hoàn thành hiện tại của bạn.</p>
      </div>}
      {block.kind === "ROADMAP_ADVANCE" && <div className="space-y-1.5 rounded-lg border border-zinc-700 p-2.5 text-xs">
        <p>📍 Giai đoạn hiện tại: {block.summary?.currentPhase ?? "?"}</p>
        <p>➡️ Giai đoạn tiếp theo: {block.summary?.nextPhase ?? "?"}</p>
      </div>}
      {block.kind === "ROADMAP_REBUILD" && <div className="space-y-1.5 rounded-lg border border-zinc-700 p-2.5 text-xs">
        <p>🔁 Xây lại {block.summary?.phaseCount} giai đoạn còn lại</p>
        {Array.isArray(block.summary?.phases) && block.summary.phases.length > 0 && <ul className="list-disc pl-4 text-zinc-400">{block.summary.phases.map((p: string, i: number) => <li key={i}>{p}</li>)}</ul>}
        <p className="text-amber-300">Các giai đoạn chưa bắt đầu hiện tại sẽ bị thay thế.</p>
      </div>}
      {block.kind === "ROADMAP_ARCHIVE" && <div className="space-y-1.5 rounded-lg border border-zinc-700 p-2.5 text-xs">
        <p>🗄️ {block.summary?.isDraft ? "Bản nháp" : "Lộ trình đang hoạt động"} · mục tiêu {block.summary?.goalType ?? "?"}</p>
        <p className="text-amber-300">Lộ trình sẽ không còn hoạt động sau khi xác nhận.</p>
      </div>}
      {block.kind === "CYCLE_COMPLETE" && <div className="space-y-1.5 rounded-lg border border-zinc-700 p-2.5 text-xs">
        <p>✅ {block.summary?.cycleName ?? "Chu kỳ tập hiện tại"}{block.summary?.goal ? ` · ${block.summary.goal}` : ""}</p>
      </div>}
      {block.kind === "CYCLE_CANCEL" && <div className="space-y-1.5 rounded-lg border border-zinc-700 p-2.5 text-xs">
        <p>🚫 {block.summary?.cycleName ?? "Chu kỳ tập hiện tại"}</p>
        <p className="text-amber-300">Không thể hoàn tác sau khi xác nhận.</p>
      </div>}
      {block.kind === "NUTRITION_LOG_MEAL" && <div className="space-y-1.5 rounded-lg border border-zinc-700 p-2.5 text-xs">
        <p>🍽️ {block.summary?.foodName} · {block.summary?.mealTypeLabel}</p>
        <p>{block.summary?.calories} kcal · {block.summary?.protein}g đạm · {block.summary?.carbs}g carb · {block.summary?.fats}g béo</p>
      </div>}
      {(block.kind === "WORKOUT_START" || block.kind === "WORKOUT_SKIP" || block.kind === "WORKOUT_CANCEL") && <div className="space-y-1.5 rounded-lg border border-zinc-700 p-2.5 text-xs">
        <p>🏋️ {block.summary?.dayTitle ?? "Buổi tập hôm nay"}</p>
      </div>}
      <p>{block.note}</p>
      {/* A meal-log proposal is cancelled for real on "Bỏ qua" (the server refuses to save it afterwards); other generic
          cards keep the local-only "Để sau" postponement. */}
      <button className={button} disabled={busy || completed || (block.kind === "NUTRITION_LOG_MEAL" && dismissed) || (!!block.expiresAt && new Date(block.expiresAt) < new Date())} onClick={() => void run(() => fitnessAgentService.confirm(block.actionId!))}>{busy ? "Đang xử lý…" : completed ? "Đã xác nhận" : "Xác nhận"}</button>
      {block.kind === "NUTRITION_LOG_MEAL"
        ? !completed && <button className="min-h-11 px-3 text-sm text-zinc-400" disabled={busy || dismissed} onClick={() => void dismissDraft()}>{dismissed ? "Đã bỏ qua — không ghi bữa này" : "Bỏ qua"}</button>
        : dismissed
        ? <p className="text-xs text-zinc-400">Đã để sau — chưa thực hiện gì. Bạn vẫn có thể bấm Xác nhận khi sẵn sàng.</p>
        : !completed && <button className="min-h-11 px-3" disabled={busy} onClick={() => setDismissed(true)}>Để sau</button>}
    </div>}
    {block.type === "GOAL_ANALYSIS" && <div className="space-y-3">
      <p>{block.note}</p>
      {!block.attributes?.usable && <p className="text-amber-300">Ảnh chưa đủ rõ để gợi ý. Bạn có thể nhập mục tiêu thủ công bên dưới.</p>}
      <label className="block">Mục tiêu chính<select aria-label="Mục tiêu chính" value={goal} onChange={e => setGoal(e.target.value)} className="block min-h-11 w-full bg-zinc-800 rounded p-2"><option value="MUSCLE_GAIN">Tăng cơ</option><option value="WEIGHT_LOSS">Giảm mỡ</option><option value="RECOMPOSITION">Giảm mỡ + tăng cơ</option><option value="MAINTENANCE">Duy trì</option><option value="ATHLETIC_PERFORMANCE">Hiệu suất thể thao</option></select></label>
      <label className="block">Mức phát triển cơ mong muốn<select aria-label="Mức phát triển cơ" value={muscularity} onChange={e => setMuscularity(e.target.value)} className="block min-h-11 w-full bg-zinc-800 rounded p-2"><option value="LOW">Nhẹ</option><option value="MODERATE">Vừa</option><option value="HIGH">Rõ nét</option></select></label>
      <label className="block">Diện mạo mong muốn<select aria-label="Diện mạo mong muốn" value={leanness} onChange={e => setLeanness(e.target.value)} className="block min-h-11 w-full bg-zinc-800 rounded p-2"><option value="MODERATE">Cân đối</option><option value="LEAN_APPEARANCE">Gọn, rõ nét</option><option value="VERY_LEAN_APPEARANCE">Rất rõ nét (cần chuyên gia tư vấn)</option></select></label>
      <fieldset><legend>Nhóm cơ ưu tiên</legend><div className="flex flex-wrap gap-2">{Object.entries(focusLabels).map(([key, label]) => <label key={key} className="min-h-11 flex gap-2 items-center"><input type="checkbox" checked={focus.includes(key)} onChange={e => setFocus(v => e.target.checked ? [...v, key] : v.filter(k => k !== key))} />{label}</label>)}</div></fieldset>
      <button className={button} disabled={busy || completed || !sessionId} onClick={() => void run(() => fitnessAgentService.confirmGoal(sessionId!, { primaryGoal: goal, focusMuscles: focus, muscularity, relativeLeanness: leanness, source: block.attributes?.usable ? "REFERENCE_IMAGE" : "MANUAL", confirmedByUser: true }))}>Đúng, lưu mục tiêu này</button>
    </div>}
    {block.type === "IMAGE_CHAT" && block.result && <div className="space-y-2 rounded-xl border border-zinc-700/60 bg-zinc-900/60 p-3 text-sm">
      {block.result.type === "EQUIPMENT" && <>
        <p className="font-semibold text-zinc-100">{block.result.equipmentName}</p>
        {block.result.targetMuscles.length > 0 && <div className="flex flex-wrap gap-1.5">
          {block.result.targetMuscles.map(m => <span key={m} className="rounded-full bg-emerald-500/10 border border-emerald-500/20 px-2 py-0.5 text-xs text-emerald-300">{focusLabels[m] ?? m}</span>)}
        </div>}
        {block.result.howToUse && <p><span className="text-zinc-500">Cách dùng: </span>{block.result.howToUse}</p>}
        {block.result.safetyNote && <p className="text-amber-300">{block.result.safetyNote}</p>}
      </>}
      {block.result.type === "WORKOUT_SCHEDULE" && <>
        {block.result.summary && <p className="text-zinc-200">{block.result.summary}</p>}
        {block.result.days.map((d, i) => <div key={i} className="text-xs">
          <p className="font-semibold text-zinc-300">{d.label}</p>
          <ul className="list-disc pl-4 text-zinc-400">{d.exercises.map((ex, j) => <li key={j}>{ex}</li>)}</ul>
        </div>)}
        {block.result.days.length === 0 && <p className="text-xs text-amber-300">Không đọc rõ được lịch tập từ ảnh — bạn có thể mô tả bằng lời.</p>}
      </>}
      <p className="text-zinc-200">{block.result.answer}</p>
    </div>}
    {block.type === "ACTION_RESULT" && <div role="status" className="space-y-1.5">
      <p>{block.message ?? (block.goalConfirmed ? "Đã lưu mục tiêu. Bạn có thể yêu cầu gợi ý PT hoặc chương trình tập." : "Thao tác đã hoàn tất.")}</p>
      {Array.isArray(block.steps) && <ul className="space-y-0.5 text-xs">{block.steps.map((s: string, i: number) => <li key={i}>{s}</li>)}</ul>}
      {block.nextUrl && NEXT_URL_ROUTE[block.nextUrl] && <Link className="text-emerald-300 underline" to={NEXT_URL_ROUTE[block.nextUrl]}>Mở chi tiết</Link>}
    </div>}
    {block.type === "SUBSTITUTE_RESULT" && <div className="space-y-2 rounded-xl border border-zinc-700/60 bg-zinc-900/60 p-3 text-sm">
      <p className="text-zinc-200">{block.message}</p>
      {Array.isArray(block.candidates) && block.candidates.length > 0 && <ul className="space-y-1 text-xs text-zinc-400">
        {block.candidates.map((c: any, i: number) => <li key={c.mealId ?? c.itemId ?? i} className="rounded-lg border border-zinc-700 px-2 py-1.5">{c.label ?? c.itemName}{c.label && c.itemName ? ` — ${c.itemName}` : ""}</li>)}
      </ul>}
    </div>}
    {block.type === "CYCLE_EVALUATION_RESULT" && <div className="space-y-2 rounded-xl border border-zinc-700/60 bg-zinc-900/60 p-3 text-sm">
      <p className="font-semibold text-zinc-100">{block.decision ? (TRAINING_DECISION_LABEL_VI[block.decision] ?? block.decision) : "Chưa xác định"}</p>
      {block.aiSummary && <p className="text-zinc-300">{block.aiSummary}</p>}
      {block.nutritionDecision && <div className="mt-2 border-t border-zinc-800 pt-2">
        <p className="font-semibold text-zinc-100">{NUTRITION_DECISION_LABEL_VI[block.nutritionDecision] ?? block.nutritionDecision}</p>
        {block.nutritionAiHeadline && <p className="text-zinc-300">{block.nutritionAiHeadline}</p>}
        {block.nutritionAiExplanation && <p className="text-xs text-zinc-400">{block.nutritionAiExplanation}</p>}
      </div>}
      {((block.userDecision === "PENDING" && block.decision) || (block.nutritionUserDecision === "PENDING" && block.nutritionDecision)) &&
        <p className="text-xs text-amber-300">Bạn có thể nhắn "chấp nhận" hoặc "từ chối" để phản hồi đề xuất này.</p>}
    </div>}
    {block.type === "WORKFLOW_MISSING_DATA" && <div className="space-y-2 rounded-xl border border-zinc-700/60 bg-zinc-900/60 p-3 text-sm">
      {block.known?.length ? <ul className="space-y-0.5 text-xs text-zinc-400">{block.known.map((k, i) => <li key={i}>✓ {k.label}: {k.value}</li>)}</ul> : null}
      {block.missing?.length ? <ul className="space-y-0.5 text-xs text-amber-300">{block.missing.map((m, i) => <li key={i}>• {m}</li>)}</ul> : null}
    </div>}
    {block.type === "PROFILE_UPDATE_CONFIRMATION" && <div className="rounded-xl border border-amber-600/60 p-3 space-y-2">
      <h3 className="font-semibold">Cập nhật hồ sơ</h3>
      <ul className="space-y-1 text-sm">
        {block.changes?.map((c, i) => <li key={i} className="rounded-lg border border-zinc-700 px-2 py-1.5">
          <span className="text-zinc-400">{PROFILE_FIELD_LABEL_VI[c.field] ?? c.field}: </span>
          {formatProfileFieldValue(c.field, c.oldValue)} → <span className="text-emerald-300">{formatProfileFieldValue(c.field, c.newValue)}</span>
        </li>)}
      </ul>
      {/* Codex Conversational AI Coach Evaluation #1 — "Chỉ dùng cho lần
          này" is only ever offered when the backend says this batch
          genuinely allows it (server-owned policy, never hardcoded here).
          Every field shown above is required by real downstream generation
          (profile facts), so it is explained rather than made to look
          optional when use-once isn't available. */}
      {block.allowUseOnce === false && <p className="text-xs text-zinc-400">Gymini cần lưu thông tin này vào hồ sơ để sử dụng dữ liệu chính xác — bạn có thể xác nhận, hoặc nhắn một giá trị khác nếu muốn chỉnh lại.</p>}
      <div className="flex flex-wrap gap-2">
        <button className={button} disabled={busy || completed} onClick={() => { setCompleted(true); onQuickReply?.("Xác nhận cập nhật"); }}>Xác nhận cập nhật</button>
        {block.allowUseOnce !== false && <button className="min-h-11 rounded-lg border border-zinc-600 px-3 py-2 text-sm text-zinc-300" disabled={busy || completed} onClick={() => { setCompleted(true); onQuickReply?.("Chỉ dùng cho lần này"); }}>Chỉ dùng cho lần này</button>}
        <button className="min-h-11 px-3 text-sm text-zinc-400" disabled={busy || completed} onClick={() => { setCompleted(true); onQuickReply?.("Hủy"); }}>Hủy</button>
      </div>
    </div>}
    {block.type === "WORKOUT_PLAN_PREVIEW" && <div className="rounded-xl border border-amber-600/60 p-3 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-semibold">{block.title ?? "Lịch tập do AI Coach tạo"}</h3>
        <RiskBadge risk={block.risk} />
      </div>
      <p className="text-xs text-zinc-400">{block.daysPerWeek} buổi/tuần · khoảng {block.sessionMinutes} phút/buổi{block.goal ? ` · ${GOAL_LABEL_VI[block.goal] ?? block.goal}` : ""}</p>
      <div className="space-y-2">
        {block.days?.map((d, i) => <details key={i} className="rounded-lg border border-zinc-700 p-2">
          <summary className="cursor-pointer min-h-11 py-1 text-sm font-medium text-zinc-200">{d.day}{d.goal ? ` — ${d.goal}` : ""}{d.firstDate ? ` · từ ${d.firstDate.split("-").reverse().slice(0, 2).join("/")}` : ""}</summary>
          <ul className="mt-1 space-y-1 text-xs text-zinc-400">
            {d.exercises.map((e, j) => <li key={j}>{e.name} — {e.sets} × {e.reps}{e.restSeconds ? ` · nghỉ ${e.restSeconds}s` : ""}</li>)}
          </ul>
        </details>)}
      </div>
      <p className="text-xs text-zinc-400">{block.note}</p>
      <div className="flex flex-wrap gap-2">
        <button className={button} disabled={busy || completed || dismissed || (!!block.expiresAt && new Date(block.expiresAt) < new Date())} onClick={() => void run(() => fitnessAgentService.confirm(block.actionId!))}>{busy ? "Đang xử lý…" : completed ? "Đã lưu" : "Lưu lịch tập này"}</button>
        <button className="min-h-11 px-3 text-sm text-zinc-400" disabled={busy || completed || dismissed} onClick={() => void dismissDraft()}>{dismissed ? "Đã bỏ qua" : "Bỏ qua bản này"}</button>
      </div>
    </div>}
    {block.type === "SUBSTITUTE_SAVED_EXERCISE_PREVIEW" && <div className="rounded-xl border border-amber-600/60 p-3 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-semibold">Đổi bài tập trong lịch tập đang áp dụng</h3>
        <RiskBadge risk={block.risk} />
      </div>
      <p className="text-sm text-zinc-200">
        <span className="line-through text-zinc-500">{block.oldExerciseName}</span>
        {" → "}
        <span className="font-medium">{block.newExerciseName}</span>
      </p>
      <p className="text-xs text-zinc-400">Áp dụng cho: {block.substituteDays?.map((d, i) => <span key={i}>{i > 0 ? ", " : ""}Buổi {d.dayNumber}{d.title ? ` (${d.title})` : ""}</span>)}</p>
      <p className="text-xs text-zinc-500">Chỉ bài tập này đổi — các bài khác và sets/reps giữ nguyên. Muốn thu hẹp lại buổi áp dụng, hãy gõ ví dụ "chỉ buổi {block.substituteDays?.[0]?.dayNumber}" trước khi xác nhận.</p>
      <div className="flex flex-wrap gap-2">
        <button className={button} disabled={busy || completed || dismissed || (!!block.expiresAt && new Date(block.expiresAt) < new Date())} onClick={() => void run(() => fitnessAgentService.confirm(block.actionId!))}>{busy ? "Đang xử lý…" : completed ? "Đã gán" : "Gán vào lịch tập"}</button>
        <button className="min-h-11 px-3 text-sm text-zinc-400" disabled={busy || completed || dismissed} onClick={() => void dismissDraft()}>{dismissed ? "Đã bỏ qua" : "Bỏ qua"}</button>
      </div>
    </div>}
    {/* "Tính macro cả ngày" from chat — read-only until the user presses "Lưu vào nhật ký" */}
    {block.type === "NUTRITION_DAY_ESTIMATE" && block.estimate && <DayMacroEstimate estimate={block.estimate} />}
    {block.type === "NUTRITION_PLAN_PREVIEW" && <div className="rounded-xl border border-amber-600/60 p-3 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-semibold">{block.title ?? "Thực đơn do AI Coach tạo"}</h3>
        <RiskBadge risk={block.risk} />
      </div>
      {block.targetNote && <p className="text-xs text-emerald-300">{block.targetNote}</p>}
      {block.excludedFoods?.length ? <p className="text-xs text-zinc-300">Đã loại trừ: {block.excludedFoods.join(", ")}</p> : null}
      {block.softPreferences?.length ? <p className="text-xs text-zinc-400">Gợi ý cho AI (không đảm bảo): {block.softPreferences.join("; ")}</p> : null}
      <p className="text-xs text-zinc-400">
        ~{block.dailyCaloriesTarget} kcal/ngày · {block.mealsPerDay} bữa/ngày
        {block.proteinTargetGrams != null ? ` · P${Math.round(block.proteinTargetGrams)}g` : ""}
        {block.carbTargetGrams != null ? ` C${Math.round(block.carbTargetGrams)}g` : ""}
        {block.fatTargetGrams != null ? ` F${Math.round(block.fatTargetGrams)}g` : ""}
      </p>
      <div className="space-y-2">
        {block.nutritionDays?.map((d, i) => <details key={i} className="rounded-lg border border-zinc-700 p-2">
          <summary className="cursor-pointer min-h-11 py-1 text-sm font-medium text-zinc-200">{d.title} — {d.totalCalories} kcal</summary>
          <div className="mt-1 space-y-1.5 text-xs text-zinc-400">
            {d.meals.map((m, j) => <div key={j}>
              <p className="text-zinc-300">{m.title} ({m.calories} kcal)</p>
              <ul className="list-disc pl-4">{m.items.map((it, k) => <li key={k}>{it.name} — {it.quantity}{it.unit} ({it.calories} kcal)</li>)}</ul>
            </div>)}
          </div>
        </details>)}
      </div>
      <p className="text-xs text-zinc-400">{block.note}</p>
      <div className="flex flex-wrap gap-2">
        <button className={button} disabled={busy || completed || dismissed || (!!block.expiresAt && new Date(block.expiresAt) < new Date())} onClick={() => void run(() => fitnessAgentService.confirm(block.actionId!))}>{busy ? "Đang xử lý…" : completed ? "Đã lưu" : "Lưu thực đơn này"}</button>
        <button className="min-h-11 px-3 text-sm text-zinc-400" disabled={busy || completed || dismissed} onClick={() => void dismissDraft()}>{dismissed ? "Đã bỏ qua" : "Bỏ qua bản này"}</button>
      </div>
    </div>}
    {error && <p role="alert" className="text-red-300">{error}</p>}
  </section>;
}
