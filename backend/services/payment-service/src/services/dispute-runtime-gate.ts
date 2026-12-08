/**
 * DISPUTE RUNTIME GATE: quy tắc duy nhất quyết định bất kỳ feature flag Dispute V2.1 nào có được hiệu lực trong process này hay không.
 * Cùng một file (bản sao y hệt) nằm ở user-service, payment-service và gym-service, để ba service đánh giá một quy tắc.
 *
 * Cổng chỉ mở theo ba cách, không còn cách nào khác:
 *   1. TEST   NODE_ENV === "test" VÀ kiểm tra cô lập test riêng của service đã qua (user/gym: DB_ISOLATION === "accepted"; payment: tên DB kết thúc _test).
 *   2. E2E    môi trường cô lập có tên rõ ràng (infra/compose/docker-compose.e2e-dispute.yml). TẤT CẢ phải đúng, một điều kiện riêng lẻ là không đủ:
 *               a. DISPUTE_RUNTIME_MODE === "e2e-isolated"
 *               b. NODE_ENV có đặt và không phải "production" cũng không phải "test"
 *               c. DISPUTE_E2E_COMPOSE_MARKER === MARKER_VALUE (marker thứ hai mà chỉ file compose đó đặt)
 *               d. database trong DATABASE_URL kết thúc "_e2e" VÀ nằm trong DISPUTE_E2E_DB_ALLOWLIST (phân cách bằng dấu phẩy, tên chính xác)
 *         Cổng e2e cho những flag nào qua là một danh sách cố định (E2E_PERMITTED_FLAGS) ở caller: T0 và settle late-open OPEN-L KHÔNG BAO GIỜ được phép ở đó.
 *   3. DEV    stack dev dùng chung KÈM file override infra/compose/docker-compose.dispute-dev.yml (đã được chủ dự án duyệt 09/11/2026). TẤT CẢ phải đúng:
 *               a. DISPUTE_RUNTIME_MODE === "dev-shared"
 *               b. NODE_ENV có đặt và không phải "production" cũng không phải "test"
 *               c. DISPUTE_DEV_COMPOSE_MARKER === DEV_MARKER_VALUE (marker mà chỉ file override dev đặt; KHÔNG phải marker e2e)
 *               d. database trong DATABASE_URL là một trong DEV_DB_ALLOWLIST (tên chính xác): 3 DB dev dùng chung gymcoach_{user,payment,gym} và 3 DB chính thức dùng cho buổi
 *                  bảo vệ gymcoach_{user,payment,gym}_official (16/11/2026). Danh sách viết ngay trong FILE NÀY, không bao giờ đọc từ môi trường, để môi trường production cấu hình sai
 *                  không mở rộng được nó. Kết luận so với service kia chỉ so mode:open (không bao giờ so tên database), nên user + payment cùng official thì khớp; một cặp dev/official lẫn
 *                  nhau cổng không phân biệt được: việc xếp lớp compose (dev.yml + override official + dispute-dev.yml) mới giữ ba service trên cùng một họ database.
 *         Cổng dev cho những flag nào qua là một danh sách cố định (DEV_SHARED_PERMITTED_FLAGS) ở caller: T0 và settle late-open OPEN-L KHÔNG BAO GIỜ được phép ở đó.
 *         Flag liên quan tiền còn cần payment-service báo cùng kết luận (user-service/payment-peer.ts), đúng như ở e2e.
 *   4. AWS-DEV  stack DEV trên AWS Lambda (chủ dự án duyệt 08/12/2026): DISPUTE_RUNTIME_MODE=aws-dev + NODE_ENV=production + marker riêng + đang ở trong đúng Lambda fitness-assistant-dev-<svc> + DB Aurora của chính service đó. Chi tiết ở khối AWS_DEV bên dưới.
 * Mọi thứ khác (production, thiếu marker, tên DB ngoài allowlist, gõ sai mode) là KHOÁ. Fail closed; đọc ở mọi lời gọi (không cache).
 */

export const RUNTIME_MODE_VAR = "DISPUTE_RUNTIME_MODE";
export const E2E_MODE = "e2e-isolated";
export const MARKER_VAR = "DISPUTE_E2E_COMPOSE_MARKER";
export const MARKER_VALUE = "gymini-e2e-dispute-v1";
export const DB_ALLOWLIST_VAR = "DISPUTE_E2E_DB_ALLOWLIST";

export const DEV_MODE = "dev-shared";
export const DEV_MARKER_VAR = "DISPUTE_DEV_COMPOSE_MARKER";
export const DEV_MARKER_VALUE = "gymini-dev-dispute-v1";
/**
 * Các database dev dùng chung (infra/compose/docker-compose.dev.yml) VÀ các database CHÍNH THỨC cho buổi bảo vệ (gymcoach_<svc>_official, seed bởi scripts/seed-marketplace/official;
 * đã được chủ dự án duyệt 16/11/2026). CHỈ tên chính xác: không khớp tiền tố/hậu tố/regex, nên "gymcoach_user_official2", "gymcoach_user_prod"... vẫn bị khoá. Viết cứng có chủ ý:
 * KHÔNG cấu hình được bằng biến môi trường.
 */
export const DEV_DB_ALLOWLIST: readonly string[] = Object.freeze([
  "gymcoach_user",
  "gymcoach_payment",
  "gymcoach_gym",
  "gymcoach_user_official",
  "gymcoach_payment_official",
  "gymcoach_gym_official",
]);

/**
 * AWS-DEV (08/12/2026, chủ dự án duyệt): stack DEV chạy trên AWS Lambda (NODE_ENV=production, DB trên Aurora). Đây là DEV của khoá luận, KHÔNG có production thật. TẤT CẢ phải đúng:
 *   a. DISPUTE_RUNTIME_MODE === "aws-dev"
 *   b. NODE_ENV === "production" (hình dạng triển khai duy nhất của chế độ này; local / compose không bao giờ khớp)
 *   c. DISPUTE_AWS_DEV_MARKER === AWS_DEV_MARKER_VALUE (marker riêng, KHÁC marker e2e và marker dev-shared)
 *   d. đang chạy THẬT trong một Lambda của stack dev: AWS_EXECUTION_ENV bắt đầu "AWS_Lambda_" và AWS_LAMBDA_FUNCTION_NAME nằm trong AWS_DEV_FUNCTION_DB (cả hai biến do dịch vụ Lambda tự đặt, không ai đặt tay trong compose / .env được)
 *   e. DB trong DATABASE_URL đúng bằng DB của CHÍNH function đó (AWS_DEV_FUNCTION_DB) và nằm trong AWS_DEV_DB_ALLOWLIST: function user chỉ mở với fitness_assistant_user, payment với fitness_assistant_payment, gym với fitness_assistant_gym.
 * Cả hai bảng viết cứng trong FILE NÀY, không đọc từ môi trường. Cổng aws-dev cho cùng tập cờ như dev-shared (DEV_SHARED_PERMITTED_FLAGS): T0 và tất toán OPEN-L của late-open KHÔNG BAO GIỜ được phép. Cờ tiền còn cần payment-service báo cùng kết luận (aws-dev:open).
 */
export const AWS_DEV_MODE = "aws-dev";
export const AWS_DEV_MARKER_VAR = "DISPUTE_AWS_DEV_MARKER";
export const AWS_DEV_MARKER_VALUE = "gymini-aws-dev-dispute-v1";
/** Tên function Lambda của stack dev (Terraform / workflow: fitness-assistant-dev-<svc>[-jobs]) -> DB Aurora của đúng service đó. CHỈ tên chính xác. */
export const AWS_DEV_FUNCTION_DB: Readonly<Record<string, string>> = Object.freeze({
  "fitness-assistant-dev-user": "fitness_assistant_user",
  "fitness-assistant-dev-user-jobs": "fitness_assistant_user",
  "fitness-assistant-dev-payment": "fitness_assistant_payment",
  "fitness-assistant-dev-payment-jobs": "fitness_assistant_payment",
  "fitness-assistant-dev-gym": "fitness_assistant_gym",
  "fitness-assistant-dev-gym-jobs": "fitness_assistant_gym",
});
export const AWS_DEV_DB_ALLOWLIST: readonly string[] = Object.freeze(["fitness_assistant_user", "fitness_assistant_payment", "fitness_assistant_gym"]);

export type GateMode = "test" | "e2e-isolated" | "dev-shared" | "aws-dev" | "locked";
export type GateRefusal =
  | "NOT_TEST_ENV"
  | "DB_ISOLATION_NOT_ACCEPTED"
  | "E2E_NODE_ENV_NOT_ALLOWED"
  | "E2E_MARKER_MISSING"
  | "E2E_DB_NOT_ALLOWLISTED"
  | "DEV_NODE_ENV_NOT_ALLOWED"
  | "DEV_MARKER_MISSING"
  | "DEV_DB_NOT_ALLOWLISTED"
  | "AWS_DEV_NODE_ENV_NOT_ALLOWED"
  | "AWS_DEV_MARKER_MISSING"
  | "AWS_DEV_NOT_DEV_LAMBDA"
  | "AWS_DEV_DB_NOT_ALLOWLISTED";

export interface GateVerdict {
  mode: GateMode;
  open: boolean;
  /** vì sao cổng đóng (undefined khi mở) */
  refusedBecause?: GateRefusal;
  /** tên database mà kết luận được tính cho ("" khi không biết), chỉ để dòng audit */
  database: string;
}

/** Tên database của một URL Postgres, hoặc "" khi URL thiếu hoặc không parse được. */
export function databaseNameOfUrl(url: string | undefined): string {
  if (!url) return "";
  try {
    return decodeURIComponent(new URL(url).pathname.replace(/^\/+/, ""));
  } catch {
    return "";
  }
}

/** @param testIsolationAccepted kiểm tra database test riêng của service gọi (chỉ xét khi NODE_ENV === "test") */
export function evaluateRuntimeGate(env: NodeJS.ProcessEnv, testIsolationAccepted: boolean): GateVerdict {
  const database = databaseNameOfUrl(env.DATABASE_URL);
  if (env.NODE_ENV === "test") {
    return testIsolationAccepted
      ? { mode: "test", open: true, database }
      : { mode: "test", open: false, refusedBecause: "DB_ISOLATION_NOT_ACCEPTED", database };
  }
  if (env[RUNTIME_MODE_VAR] === AWS_DEV_MODE) {
    if (env.NODE_ENV !== "production") return { mode: "locked", open: false, refusedBecause: "AWS_DEV_NODE_ENV_NOT_ALLOWED", database };
    if (env[AWS_DEV_MARKER_VAR] !== AWS_DEV_MARKER_VALUE) return { mode: "locked", open: false, refusedBecause: "AWS_DEV_MARKER_MISSING", database };
    const fn = env.AWS_LAMBDA_FUNCTION_NAME ?? "";
    const expectedDb = Object.prototype.hasOwnProperty.call(AWS_DEV_FUNCTION_DB, fn) ? AWS_DEV_FUNCTION_DB[fn] : undefined;
    if (!(env.AWS_EXECUTION_ENV ?? "").startsWith("AWS_Lambda_") || expectedDb === undefined) return { mode: "locked", open: false, refusedBecause: "AWS_DEV_NOT_DEV_LAMBDA", database };
    if (database !== expectedDb || !AWS_DEV_DB_ALLOWLIST.includes(database)) return { mode: "locked", open: false, refusedBecause: "AWS_DEV_DB_NOT_ALLOWLISTED", database };
    return { mode: "aws-dev", open: true, database };
  }
  if (env[RUNTIME_MODE_VAR] === DEV_MODE) {
    const devNodeEnv = env.NODE_ENV;
    if (!devNodeEnv || devNodeEnv === "production") return { mode: "locked", open: false, refusedBecause: "DEV_NODE_ENV_NOT_ALLOWED", database };
    if (env[DEV_MARKER_VAR] !== DEV_MARKER_VALUE) return { mode: "locked", open: false, refusedBecause: "DEV_MARKER_MISSING", database };
    if (!DEV_DB_ALLOWLIST.includes(database)) return { mode: "locked", open: false, refusedBecause: "DEV_DB_NOT_ALLOWLISTED", database };
    return { mode: "dev-shared", open: true, database };
  }
  if (env[RUNTIME_MODE_VAR] !== E2E_MODE) return { mode: "locked", open: false, refusedBecause: "NOT_TEST_ENV", database };
  const nodeEnv = env.NODE_ENV;
  if (!nodeEnv || nodeEnv === "production") return { mode: "locked", open: false, refusedBecause: "E2E_NODE_ENV_NOT_ALLOWED", database };
  if (env[MARKER_VAR] !== MARKER_VALUE) return { mode: "locked", open: false, refusedBecause: "E2E_MARKER_MISSING", database };
  const allow = (env[DB_ALLOWLIST_VAR] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s.endsWith("_e2e"));
  if (!database.endsWith("_e2e") || !allow.includes(database)) {
    return { mode: "locked", open: false, refusedBecause: "E2E_DB_NOT_ALLOWLISTED", database };
  }
  return { mode: "e2e-isolated", open: true, database };
}

/** Phần của kết luận mà các service so với nhau (không bao giờ so tên database: mỗi service có DB riêng). */
export const verdictSignature = (v: Pick<GateVerdict, "mode" | "open">): string => `${v.mode}:${v.open ? "open" : "closed"}`;
