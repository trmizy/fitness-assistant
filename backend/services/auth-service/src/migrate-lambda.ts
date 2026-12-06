import { spawnSync } from "child_process";
import path from "path";
import { logger } from "@gym-coach/shared";
import { ensureDatabaseUrlConfigured } from "./config/lambda-runtime";

/**
 * Lambda migration TẠM THỜI, gọi tay một lần để chạy `prisma migrate deploy` vào Aurora từ bên trong VPC
 * (Aurora là private, từ máy local không có đường mạng nào khác tới nó). Đây KHÔNG phải handler xử lý request
 * của auth-service (xem lambda.ts) và không import Express/serverless-http/routes: một trình chạy migration
 * thuần không có lý do khởi động app HTTP.
 *
 * Cố ý dùng lại ensureDatabaseUrlConfigured() của ./config/lambda-runtime thay vì viết lại phần đọc Secrets
 * Manager: hàm đó đã được test các trường hợp lỗi (thiếu field, JSON sai, port sai, thiếu secret) trong bộ
 * test của Lambda auth, và handler này phụ thuộc vào nó theo cùng cách.
 *
 * `prisma migrate deploy` được chạy bằng TIẾN TRÌNH CON thay vì gọi trong cùng process. CLI `prisma` tự gọi
 * process.exit() khi xong; chạy cùng process sẽ giết chính process của Lambda này trước khi kịp trả response.
 * Chạy tiến trình con cũng cho phép lấy mã thoát + stdout/stderr gọn mà output của CLI không lẫn vào log có
 * cấu trúc của handler.
 */

const DIST_DIR = __dirname; // lúc chạy là thư mục dist/
const ARTIFACT_ROOT = path.join(DIST_DIR, "..");
const SCHEMA_PATH = path.join(ARTIFACT_ROOT, "prisma", "schema.prisma");
const PRISMA_CLI_ENTRY = path.join(ARTIFACT_ROOT, "node_modules", "prisma", "build", "index.js");
const SCHEMA_ENGINE_BINARY = path.join(
  ARTIFACT_ROOT,
  "prisma-engines",
  process.platform === "win32" ? "schema-engine-windows.exe" : "schema-engine-rhel-openssl-3.0.x",
);

// Chỉ giữ N ký tự cuối của mỗi luồng output, cả trong dòng log lẫn response body: `migrate deploy` lỗi có thể
// rất dài, và response body nói riêng phải nằm xa dưới giới hạn payload của Lambda. Ở đây không bao giờ đưa
// DATABASE_URL hay mật khẩu của secret vào; chỉ chuyển nguyên stdout/stderr của CLI, mà Prisma đã tự che
// (đã kiểm local: `prisma migrate status`/`deploy` chỉ in host/port/database, không in username/password).
const OUTPUT_TAIL_CHARS = 4000;
const tail = (s: string) => (s.length > OUTPUT_TAIL_CHARS ? s.slice(-OUTPUT_TAIL_CHARS) : s);

export async function handler(_event: unknown, _context: unknown) {
  try {
    await ensureDatabaseUrlConfigured();
  } catch (err) {
    const message = (err as Error).message;
    logger.error({ message }, "migrate-lambda: failed to configure DATABASE_URL");
    return {
      statusCode: 500,
      body: JSON.stringify({
        status: "error",
        operation: "prisma migrate deploy",
        stage: "configure-database-url",
        error: message,
      }),
    };
  }

  logger.info(
    { schema: SCHEMA_PATH, cliEntry: PRISMA_CLI_ENTRY, schemaEngineBinary: SCHEMA_ENGINE_BINARY },
    "migrate-lambda: running prisma migrate deploy",
  );

  const result = spawnSync(
    process.execPath,
    [PRISMA_CLI_ENTRY, "migrate", "deploy", "--schema", SCHEMA_PATH],
    {
      cwd: ARTIFACT_ROOT,
      env: {
        ...process.env,
        PRISMA_SCHEMA_ENGINE_BINARY: SCHEMA_ENGINE_BINARY,
      },
      encoding: "utf8",
      maxBuffer: 20 * 1024 * 1024,
      timeout: 4 * 60 * 1000, // để dư so với timeout đã cấu hình của chính function
    },
  );

  const stdout = tail(result.stdout ?? "");
  const stderr = tail(result.stderr ?? "");
  const success = result.status === 0 && !result.error;

  logger[success ? "info" : "error"](
    { exitCode: result.status, spawnError: result.error?.message, stdoutTail: stdout, stderrTail: stderr },
    "migrate-lambda: prisma migrate deploy finished",
  );

  return {
    statusCode: success ? 200 : 500,
    body: JSON.stringify({
      status: success ? "ok" : "error",
      operation: "prisma migrate deploy",
      exitCode: result.status,
      spawnError: result.error?.message,
      stdout,
      stderr,
    }),
  };
}
