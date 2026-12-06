/**
 * Seed này tạo một bộ tài khoản demo cố định dùng CHUNG một mật khẩu thô ai cũng biết ("password123", được
 * băm trong seed.ts). Chấp nhận được với database local/CI không ai khác truy cập, và cố ý idempotent
 * (`upsert` với `update: {}`) nên chạy lại không đặt lại mật khẩu đã đổi. KHÔNG được chạy vào database mà
 * DATABASE_URL của một môi trường triển khai thật có thể trỏ tới: guard này sinh ra sau sự cố tài khoản
 * seed admin@example.com/password123 truy cập được trên hạ tầng AWS DEV công khai.
 *
 * Ghi chú thiết kế (mỗi điểm bịt một lỗ hổng của bản đầu tiên):
 *  - Dùng parser `URL` thật (`node:url`), không kiểm chuỗi con/regex trên cả chuỗi kết nối. Kiểu
 *    `url.includes("_test")` sẽ coi `...rds.amazonaws.com/some_test_db` là "an toàn", trong khi TÊN database không
 *    bao giờ làm một host từ xa trở nên an toàn, nên chỉ kiểm HOSTNAME đã parse.
 *  - Allowlist là tập hostname khớp chính xác, không dựa vào NODE_ENV. NODE_ENV thường là "production" hoặc
 *    để trống ngay cả với script local trong repo này, và rất dễ để sót; hostname mới là thuộc tính có ý nghĩa của đích kết nối.
 *  - DATABASE_URL thiếu hoặc không parse được thì từ chối (fail closed), không cho qua.
 *  - Thông báo lỗi không bao giờ chứa URL hay credential, chỉ hostname (không bí mật) bị từ chối, đủ để gỡ lỗi
 *    cấu hình local mà không lộ mật khẩu.
 *
 * Giữ không phụ thuộc gì (không import Prisma) để test được không cần kết nối database.
 */

// Đã grep mọi .env và docker-compose*.yml được commit trong repo: chỉ có hai hostname thực sự được dùng là
// `localhost` (dev local, backend/services/auth-service/.env) và `postgres-test` (service database CI tạm
// riêng của docker-compose.test.yml, không dùng cho gì khác). `127.0.0.1` / `::1` / `host.docker.internal`
// hiện không cấu hình nào được commit dùng, nhưng là cách viết loopback cùng máy chuẩn của `localhost`,
// đưa vào để lời gọi tay local của dev không bị từ chối vì lý do hình thức, mà không mở rộng ra cho thứ gì
// chỉ trông giống tên local.
const ALLOWED_HOSTNAMES = new Set([
  "localhost",
  "127.0.0.1",
  "[::1]", // parser URL của Node giữ nguyên dấu ngoặc vuông trong .hostname với IPv6 (đã kiểm trực tiếp, không phỏng đoán).
  "host.docker.internal",
  "postgres-test",
]);

export function assertSeedAllowed(
  databaseUrl: string | undefined,
  allowOverride: string | undefined,
): void {
  if (allowOverride === "true") {
    // Ghi đè có đặc quyền, tường minh, cho từng lần chạy. Cố ý KHÔNG phải giá trị cấu hình được để trong môi
    // trường lưu lâu dài (cấu hình Lambda, task definition ECS, Secrets Manager, .env được commit): chỉ được
    // gõ tay, một lần, bởi người đã đọc comment này và chắc chắn đích là database dùng-xong-bỏ. (Hiện không
    // Lambda/ECS task nào đã triển khai chạy seed này, nên override này chỉ tới shell của một người, không
    // tới cấu hình lưu lại của máy nào.)
    return;
  }

  if (!databaseUrl) {
    throw new Error(
      "Refusing to run the auth-service demo seed: DATABASE_URL is not set. " +
        "Failing closed — an unset URL is never treated as safe.",
    );
  }

  let hostname: string;
  try {
    hostname = new URL(databaseUrl).hostname.toLowerCase();
  } catch {
    throw new Error(
      "Refusing to run the auth-service demo seed: DATABASE_URL could not be parsed as a " +
        "URL. Failing closed — an unparseable URL is never treated as safe.",
    );
  }

  if (!ALLOWED_HOSTNAMES.has(hostname)) {
    throw new Error(
      `Refusing to run the auth-service demo seed: host "${hostname}" is not one of this ` +
        `repo's known local/CI database hosts (${[...ALLOWED_HOSTNAMES].join(", ")}). This ` +
        'seed creates accounts (including an ADMIN account) sharing one well-known plaintext ' +
        'password ("password123") and must never run against a shared, staging, or cloud ' +
        "database — a database NAME (e.g. containing \"_test\") is never sufficient proof by " +
        "itself, only the host is checked. If this really is a throwaway database on a host " +
        "not yet in this list and you are certain, re-run with ALLOW_DEMO_SEED=true.",
    );
  }
}
