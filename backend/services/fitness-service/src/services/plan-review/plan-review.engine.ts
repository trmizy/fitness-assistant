import { createHash } from "node:crypto";

/**
 * Workout Plan Review & Approval — logic miền thuần (không I/O).
 *
 * Mô hình định danh (xem schema.prisma, PlanReviewRequest):
 *  - id logic của plan là id WorkoutProgram, không đổi qua các lần sửa;
 *  - một quyết định gắn với (subjectId, contentHash), trong đó contentHash là SHA-256 của
 *    snapshot đơn thuốc (prescription) chuẩn hóa — KHÔNG phải bộ đếm mà ai đó có thể quên tăng;
 *  - phê duyệt không bao giờ được sao chép sang bản sau: việc một phê duyệt còn hiệu lực hay không được
 *    TÍNH lúc đọc bằng cách so hash đã duyệt với hash hiện tại của program.
 */

export const PLAN_REVIEW_STATUSES = [
  "PENDING_REVIEW",
  "IN_REVIEW",
  "APPROVED",
  "CHANGES_REQUESTED",
  "REJECTED",
  "CANCELLED",
  "SUPERSEDED",
  "ACCESS_REVOKED",
] as const;
export type PlanReviewStatusValue = (typeof PLAN_REVIEW_STATUSES)[number];

export const OPEN_STATUSES: readonly PlanReviewStatusValue[] = ["PENDING_REVIEW", "IN_REVIEW"];
export type PlanReviewActorRole = "CLIENT" | "PT" | "SYSTEM";
export type PlanReviewAction = "START" | "APPROVE" | "REQUEST_CHANGES" | "REJECT" | "CANCEL" | "SUPERSEDE" | "REVOKE_ACCESS";

interface Transition {
  to: PlanReviewStatusValue;
  event: string;
  actors: readonly PlanReviewActorRole[];
  from: readonly PlanReviewStatusValue[];
}

/** Các chuyển trạng thái HỢP LỆ DUY NHẤT. Mọi thứ không liệt kê đều bị từ chối (trạng thái cuối không có cạnh đi ra). */
export const TRANSITIONS: Record<PlanReviewAction, Transition> = {
  START: { to: "IN_REVIEW", event: "STARTED", actors: ["PT"], from: ["PENDING_REVIEW"] },
  APPROVE: { to: "APPROVED", event: "APPROVED", actors: ["PT"], from: OPEN_STATUSES },
  REQUEST_CHANGES: { to: "CHANGES_REQUESTED", event: "CHANGES_REQUESTED", actors: ["PT"], from: OPEN_STATUSES },
  REJECT: { to: "REJECTED", event: "REJECTED", actors: ["PT"], from: OPEN_STATUSES },
  CANCEL: { to: "CANCELLED", event: "CANCELLED", actors: ["CLIENT"], from: OPEN_STATUSES },
  SUPERSEDE: { to: "SUPERSEDED", event: "SUPERSEDED", actors: ["SYSTEM", "CLIENT"], from: OPEN_STATUSES },
  REVOKE_ACCESS: { to: "ACCESS_REVOKED", event: "ACCESS_REVOKED", actors: ["SYSTEM"], from: OPEN_STATUSES },
};

export class PlanReviewTransitionError extends Error {
  constructor(
    public readonly code: "ILLEGAL_TRANSITION" | "ACTOR_NOT_ALLOWED",
    message: string,
  ) {
    super(message);
  }
}

export function isOpenStatus(status: PlanReviewStatusValue): boolean {
  return OPEN_STATUSES.includes(status);
}

/** Trả định nghĩa chuyển trạng thái, hoặc throw. Hàm thuần — caller vẫn phải áp dụng bằng một lần ghi có điều kiện. */
export function resolveTransition(
  from: PlanReviewStatusValue,
  action: PlanReviewAction,
  actor: PlanReviewActorRole,
): Transition {
  const t = TRANSITIONS[action];
  if (!t.actors.includes(actor)) {
    throw new PlanReviewTransitionError("ACTOR_NOT_ALLOWED", `${actor} may not perform ${action}`);
  }
  if (!t.from.includes(from)) {
    throw new PlanReviewTransitionError("ILLEGAL_TRANSITION", `${action} is not allowed from ${from}`);
  }
  return t;
}

// ── Snapshot chuẩn hóa + hash ───────────────────────────────────────────────

/** JSON tất định: khóa object được sắp xếp đệ quy, bỏ undefined, nên nội dung bằng nhau ⇒ byte bằng nhau. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

export function hashSnapshot(snapshot: unknown): string {
  return createHash("sha256").update(canonicalJson(snapshot)).digest("hex");
}

export interface ProgramSnapshotSource {
  id: string;
  name: string;
  goal?: string | null;
  durationWeeks?: number | null;
  daysPerWeek?: number | null;
  version: number;
  sourcePlanId?: string | null;
  aiPlanVersion?: number | null;
  days: Array<{
    dayNumber: number;
    title: string;
    exercises: Array<{
      exerciseId: string;
      order: number;
      sets?: number | null;
      reps?: number | null;
      weight?: number | null;
      duration?: number | null;
      restSeconds?: number | null;
      notes?: string | null;
      exercise?: { exerciseName?: string | null } | null;
      setPrescriptions?: Array<{
        setNumber: number;
        targetReps?: number | null;
        targetWeight?: number | null;
        targetRpe?: number | null;
        targetRir?: number | null;
        targetSetType?: string | null;
        isAmrap?: boolean | null;
        restSeconds?: number | null;
      }>;
    }>;
  }>;
}

/**
 * CHỈ phần đơn thuốc có thể review. Cố ý loại: id/timestamp của dòng (hay đổi, làm hash không ổn định),
 * lịch tập, log buổi tập, và mọi thứ từ profile/InBody/lịch sử sức khỏe của người dùng — PT review một plan không
 * được nhận dữ liệu cơ thể qua kênh này (dữ liệu đó vẫn nằm sau đường đồng ý của coach workspace hiện có).
 */
export function buildProgramSnapshot(program: ProgramSnapshotSource) {
  return {
    programId: program.id,
    name: program.name,
    goal: program.goal ?? null,
    durationWeeks: program.durationWeeks ?? null,
    daysPerWeek: program.daysPerWeek ?? null,
    days: [...program.days]
      .sort((a, b) => a.dayNumber - b.dayNumber)
      .map((day) => ({
        dayNumber: day.dayNumber,
        title: day.title,
        exercises: [...day.exercises]
          .sort((a, b) => a.order - b.order)
          .map((ex) => ({
            exerciseId: ex.exerciseId,
            name: ex.exercise?.exerciseName ?? null,
            order: ex.order,
            sets: ex.sets ?? null,
            reps: ex.reps ?? null,
            weight: ex.weight ?? null,
            duration: ex.duration ?? null,
            restSeconds: ex.restSeconds ?? null,
            notes: ex.notes ?? null,
            setPrescriptions: [...(ex.setPrescriptions ?? [])]
              .sort((a, b) => a.setNumber - b.setNumber)
              .map((s) => ({
                setNumber: s.setNumber,
                targetReps: s.targetReps ?? null,
                targetWeight: s.targetWeight ?? null,
                targetRpe: s.targetRpe ?? null,
                targetRir: s.targetRir ?? null,
                targetSetType: s.targetSetType ?? null,
                isAmrap: s.isAmrap ?? false,
                restSeconds: s.restSeconds ?? null,
              })),
          })),
      })),
  };
}

// ── Phê duyệt hiệu lực (tính lúc đọc) ──────────────────────────────────────

export type EffectiveReviewState =
  | "APPROVED_CURRENT" //  approved AND the program still has exactly the approved content
  | "APPROVED_OUTDATED" // approved, but the program was edited since — approval does NOT carry over
  | "OPEN" //              waiting on / being reviewed by the PT
  | "CHANGES_REQUESTED"
  | "REJECTED"
  | "NONE"; //             cancelled / superseded / access revoked — no active review outcome

/** Plan HIỆN LÀ gì: phiên bản program tăng đơn điệu + hash nội dung. */
export interface CurrentFingerprint {
  hash: string;
  version: number;
}

/**
 * Một review chỉ áp dụng cho plan hiện tại KHI CẢ phiên bản đơn điệu lẫn hash nội dung đều khớp.
 * Chỉ hash thì chưa đủ: A -> B -> A cho cùng hash với plan đã duyệt nhưng phiên bản mới hơn, và plan đã
 * đi qua một trạng thái chưa được review ở giữa — phê duyệt cũ không được lặng lẽ sống lại.
 */
export function fingerprintMatches(request: { contentHash: string; subjectVersion: number }, current: CurrentFingerprint | null): boolean {
  return current !== null && current.version === request.subjectVersion && current.hash === request.contentHash;
}

export function computeEffectiveState(
  request: { status: PlanReviewStatusValue; contentHash: string; subjectVersion: number },
  current: CurrentFingerprint | null,
): EffectiveReviewState {
  switch (request.status) {
    case "APPROVED":
      return fingerprintMatches(request, current) ? "APPROVED_CURRENT" : "APPROVED_OUTDATED";
    case "PENDING_REVIEW":
    case "IN_REVIEW":
      return "OPEN";
    case "CHANGES_REQUESTED":
      return "CHANGES_REQUESTED";
    case "REJECTED":
      return "REJECTED";
    default:
      return "NONE";
  }
}

/**
 * Tương thích ngược với WorkoutPlan.ptReviewStatus cũ của ai-service. Ánh xạ CHỈ ĐỌC: service này không bao giờ
 * ghi dòng của ai-service (không có transaction xuyên DB), và API /plans/pt-review cũ được để nguyên.
 */
export function toLegacyPtReviewStatus(
  status: PlanReviewStatusValue,
): "PENDING_PT_REVIEW" | "PT_APPROVED" | "PT_REJECTED" | null {
  switch (status) {
    case "PENDING_REVIEW":
    case "IN_REVIEW":
      return "PENDING_PT_REVIEW";
    case "APPROVED":
      return "PT_APPROVED";
    case "REJECTED":
      return "PT_REJECTED";
    default:
      return null; // CHANGES_REQUESTED has no legacy equivalent; cancelled/superseded/revoked are not review outcomes
  }
}
