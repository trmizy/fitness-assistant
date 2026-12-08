/**
 * Feature flag của Dispute giai đoạn 2, FAIL-CLOSED.
 *
 * (Môi trường E2E cô lập: runtime-gate.ts cũng mở cổng cho DISPUTE_RUNTIME_MODE=e2e-isolated + marker compose + DB *_e2e nằm trong allowlist, chỉ cho một tập cờ cố định (E2E_PERMITTED_FLAGS) và, với cờ tiền,
 *  chỉ khi payment-service báo cùng kết luận của cổng: xem payment-peer.ts. Stack dev dùng chung mở theo cách tương tự CHỈ với file override docker-compose.dispute-dev.yml: DISPUTE_RUNTIME_MODE=dev-shared + marker riêng
 *  + allowlist DB đặt cứng, cho danh sách cố định DEV_SHARED_PERMITTED_FLAGS, cùng sự đồng thuận của payment-service cho cờ tiền.)
 *
 * Trong môi trường test một cờ chỉ HIỆU LỰC khi CẢ BA đúng:
 *   1. giá trị đúng bằng chuỗi "true",
 *   2. NODE_ENV === "test",
 *   3. bước preload cô lập DB (src/__tests__/setup/db-isolation.ts) đã chấp nhận một DB *_test cô lập: DB_ISOLATION === "accepted".
 * Bất cứ thứ gì khác (chưa đặt, "TRUE", "1", "true ") là TẮT, kể cả khi biến nói true ngoài môi trường test: một cờ bị chép nhầm vào môi trường dev / production không thể bật executor, chốt T0 hay lưu bằng chứng.
 * Sai sót đó được báo một lần (cảnh báo), không bao giờ được thực hiện.
 *
 * Các hàm đọc process.env ở mỗi lần gọi (test đổi giữa các ca); không gì được cache ngoài dấu "đã cảnh báo".
 */

import { evaluateRuntimeGate, type GateRefusal, type GateVerdict } from "./runtime-gate";
import { peerAgrees } from "./payment-peer";

export const DISPUTE_CASE_FLAGS = {
  /** Executor CaseDecision (cửa DUY NHẤT để một Case đổi buổi / hạn mức / tiền). */
  EXECUTION: "DISPUTE_CASE_EXECUTION_ENABLED",
  /** T0: `POST /admin/sessions/:id/resolve` cũ trả 409 CASE_REQUIRED và mọi lối vào lõi phán quyết đều cần một CaseDecision đã xác minh. */
  T0: "DISPUTE_CASE_T0",
  /** S2.8 - server-side storage + hashing of evidence files (dev / test, synthetic data only). */
  EVIDENCE_STORAGE: "DISPUTE_CASE_EVIDENCE_STORAGE_ENABLED",
  /**
   * Tất toán late-open (D77 OPEN): mọi route đối soát admin có ghi, executor, và cổng tất toán (lateOpenGate trong contract-payout) vốn KHÔNG cấp settleLateOpen cho buổi nào khi cờ này tắt, kể cả với lần duyệt đối soát đã lưu
   * hay review ELIGIBLE_CURRENT_POLICY đã duyệt. payment-service giữ bản sao quy tắc riêng (services/late-open-settlement-flag.ts) tại điểm duy nhất tiền L MỞ di chuyển, nên gọi thẳng route nội bộ của nó với settleLateOpen:true cũng bị từ chối.
   * TẮT = cả đường bị từ chối / bỏ qua. D77 đã SETTLED bằng tiền mặt, WAIVED hay PAID_VIA_LEDGER không bị ảnh hưởng.
   */
  LATE_OPEN_RECONCILIATION: "DISPUTE_CASE_LATE_OPEN_RECONCILIATION_ENABLED",
  /** D65-B: mọi route CÓ GHI của luồng admin bốn mắt giải quyết một buổi NO_SHOW bị giữ (POST propose / approve, kể cả thử lại và tiếp tục). Đọc vẫn mở. TẮT = 409 D65B_RESOLUTION_DISABLED. */
  D65B_RESOLUTION: "DISPUTE_CASE_D65B_RESOLUTION_ENABLED",
  /** V2.1: các đồng hồ phản hồi và mọi việc timer làm (hạn 48h / 72h, S2.4 PT im lặng -> DISPUTED, SLA ngày 10/14, sweep rà soát tiền đang giữ). Không di chuyển tiền. TẮT = sweep không làm gì và không đồng hồ nào bắt đầu. */
  TIMERS: "DISPUTE_CASE_TIMERS_ENABLED",
  /** V2.1: các route CÓ GHI của thoả thuận chung, kháng cáo (yêu cầu xét), hệ quả của nó và sửa hạn mức. TẮT = 409 DISPUTE_PROCESS_DISABLED. Đọc vẫn mở. */
  APPEALS: "DISPUTE_CASE_APPEALS_ENABLED",
  /** A4: mọi route CÓ GHI thay một quyết định Case đã duyệt mà chưa có tác động (đề xuất / duyệt / từ chối). TẮT = 409 DECISION_REPLACEMENT_DISABLED. Đọc vẫn mở. */
  DECISION_REPLACEMENT: "DISPUTE_CASE_DECISION_REPLACEMENT_ENABLED",
} as const;

export type DisputeCaseFlag = (typeof DISPUTE_CASE_FLAGS)[keyof typeof DISPUTE_CASE_FLAGS];

const warned = new Set<string>();

export type FlagRefusal =
  | GateRefusal
  | "E2E_FLAG_NOT_PERMITTED"
  | "DEV_FLAG_NOT_PERMITTED"
  | "PEER_UNCONFIRMED"
  | "PEER_UNREACHABLE"
  | "PEER_STALE"
  | "PEER_MISMATCH";

export interface FlagVerdict {
  effective: boolean;
  /** vì sao nó tắt dù biến yêu cầu bật (undefined khi biến không yêu cầu bật) */
  refusedBecause?: FlagRefusal;
}

/**
 * Các cờ duy nhất mà môi trường E2E cô lập được bật. T0 và tất toán OPEN-L của late-open KHÔNG nằm ở đây: chúng chỉ dành cho test (quyết định của chủ sản phẩm).
 */
export const E2E_PERMITTED_FLAGS: ReadonlySet<DisputeCaseFlag> = new Set<DisputeCaseFlag>([
  DISPUTE_CASE_FLAGS.EXECUTION,
  DISPUTE_CASE_FLAGS.EVIDENCE_STORAGE,
  DISPUTE_CASE_FLAGS.D65B_RESOLUTION,
  DISPUTE_CASE_FLAGS.TIMERS,
  // Quyết định A1 (kháng cáo) và A4 (thay một quyết định chưa có tác động): Admin Redesign test chúng trong môi trường E2E cô lập; không bao giờ production.
  DISPUTE_CASE_FLAGS.APPEALS,
  DISPUTE_CASE_FLAGS.DECISION_REPLACEMENT,
]);

/**
 * Các cờ duy nhất mà stack dev dùng chung (docker-compose.dispute-dev.yml, chế độ dev-shared) và stack DEV trên AWS Lambda (chế độ aws-dev) được bật. Cùng danh sách với E2E_PERMITTED_FLAGS nhưng viết riêng để đổi danh sách của môi trường này không bao giờ lặng lẽ đổi môi trường kia.
 * T0 và tất toán OPEN-L của late-open KHÔNG nằm ở đây (quyết định của chủ sản phẩm).
 */
export const DEV_SHARED_PERMITTED_FLAGS: ReadonlySet<DisputeCaseFlag> = new Set<DisputeCaseFlag>([
  DISPUTE_CASE_FLAGS.EXECUTION,
  DISPUTE_CASE_FLAGS.EVIDENCE_STORAGE,
  DISPUTE_CASE_FLAGS.D65B_RESOLUTION,
  DISPUTE_CASE_FLAGS.TIMERS,
  DISPUTE_CASE_FLAGS.APPEALS,
  DISPUTE_CASE_FLAGS.DECISION_REPLACEMENT,
]);

/** Các cờ di chuyển tiền / tất toán buổi: ở chế độ e2e, dev-shared và aws-dev còn cần payment-service đồng ý cùng kết luận của cổng. */
const NEEDS_PAYMENT_PEER: ReadonlySet<DisputeCaseFlag> = new Set<DisputeCaseFlag>([
  DISPUTE_CASE_FLAGS.EXECUTION,
  DISPUTE_CASE_FLAGS.LATE_OPEN_RECONCILIATION,
  DISPUTE_CASE_FLAGS.D65B_RESOLUTION,
]);

export function gateVerdict(env: NodeJS.ProcessEnv = process.env): GateVerdict {
  return evaluateRuntimeGate(env, env.DB_ISOLATION === "accepted");
}

export function flagVerdict(name: DisputeCaseFlag, env: NodeJS.ProcessEnv = process.env, now: number = Date.now()): FlagVerdict {
  if (env[name] !== "true") return { effective: false };
  const gate = gateVerdict(env);
  if (!gate.open) return warn(name, gate.refusedBecause!);
  if (gate.mode === "test") return { effective: true };
  // e2e-isolated, dev-shared or aws-dev: e2e has its own fixed list; dev-shared and aws-dev share DEV_SHARED_PERMITTED_FLAGS
  if (gate.mode === "dev-shared" || gate.mode === "aws-dev") {
    if (!DEV_SHARED_PERMITTED_FLAGS.has(name)) return warn(name, "DEV_FLAG_NOT_PERMITTED");
  } else if (!E2E_PERMITTED_FLAGS.has(name)) return warn(name, "E2E_FLAG_NOT_PERMITTED");
  if (NEEDS_PAYMENT_PEER.has(name)) {
    const peer = peerAgrees(gate, now);
    if (!peer.agrees) return warn(name, peer.why!);
  }
  return { effective: true };
}

function warn(name: string, why: FlagRefusal): FlagVerdict {
  const k = `${name}:${why}`;
  if (!warned.has(k)) {
    warned.add(k);
    // eslint-disable-next-line no-console
    console.warn(
      `[dispute-case] ${name}=true IGNORED (flag stays OFF): ${
        why === "NOT_TEST_ENV"
          ? "NODE_ENV is not 'test' and none of the e2e-isolated / dev-shared / aws-dev runtime modes is requested"
          : why === "DB_ISOLATION_NOT_ACCEPTED"
            ? "no isolated *_test database was accepted by the test preload (DB_ISOLATION !== 'accepted')"
            : why
      }. This flag only works inside the isolated test / e2e environment, the dev-shared stack started with docker-compose.dispute-dev.yml, or the AWS DEV Lambda stack (DISPUTE_RUNTIME_MODE=aws-dev).`,
    );
  }
  return { effective: false, refusedBecause: why };
}

/** Một dòng audit lúc khởi động: kết luận của cổng và của từng cờ (sự đồng thuận của payment được log riêng bởi payment-peer.ts khi nó đã trả lời). */
export function auditDisputeRuntimeGate(env: NodeJS.ProcessEnv = process.env): void {
  const g = gateVerdict(env);
  const flags = Object.values(DISPUTE_CASE_FLAGS).map((n) => `${n}=${env[n] === "true" ? (flagVerdict(n, env).refusedBecause ?? "ON") : "off"}`);
  // eslint-disable-next-line no-console
  console.log(`[dispute-runtime-gate] user-service mode=${g.mode} open=${g.open} db=${g.database || "?"}${g.refusedBecause ? ` refused=${g.refusedBecause}` : ""} ${flags.join(" ")}`);
}

export const isDisputeCaseFlagOn = (name: DisputeCaseFlag, env: NodeJS.ProcessEnv = process.env): boolean => flagVerdict(name, env).effective;

export const executionEnabled = () => isDisputeCaseFlagOn(DISPUTE_CASE_FLAGS.EXECUTION);
export const t0Enabled = () => isDisputeCaseFlagOn(DISPUTE_CASE_FLAGS.T0);
export const evidenceStorageEnabled = () => isDisputeCaseFlagOn(DISPUTE_CASE_FLAGS.EVIDENCE_STORAGE);
export const lateOpenReconciliationEnabled = () => isDisputeCaseFlagOn(DISPUTE_CASE_FLAGS.LATE_OPEN_RECONCILIATION);
export const d65bResolutionEnabled = () => isDisputeCaseFlagOn(DISPUTE_CASE_FLAGS.D65B_RESOLUTION);
export const timersEnabled = () => isDisputeCaseFlagOn(DISPUTE_CASE_FLAGS.TIMERS);
export const appealsEnabled = () => isDisputeCaseFlagOn(DISPUTE_CASE_FLAGS.APPEALS);
export const decisionReplacementEnabled = () => isDisputeCaseFlagOn(DISPUTE_CASE_FLAGS.DECISION_REPLACEMENT);

/** For tests only: forget which warnings were already printed. */
export const __resetFlagWarnings = () => warned.clear();
