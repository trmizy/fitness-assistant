-- Refresh token chỉ được lưu dưới dạng SHA-256 hex (64 ký tự) trong "refresh_tokens"."token".
-- Code mới (auth.repository.ts: hashRefreshToken) băm token gốc rồi mới ghi/tra cứu; client vẫn giữ token gốc.
--
-- Migration này đổi tại chỗ các dòng cũ đang lưu token gốc (JWT) sang cùng công thức băm
-- (SHA-256 của chuỗi UTF-8, hex chữ thường = Node `createHash("sha256").update(token, "utf8").digest("hex")`)
-- để người dùng đang đăng nhập KHÔNG bị đăng xuất. Không đổi cột, không đổi index/unique.
--
-- Idempotent: chỉ đụng dòng còn "giống JWT" (ba đoạn base64url ngăn bởi dấu chấm, bắt đầu bằng "eyJ").
-- Giá trị băm là hex thuần, không có dấu chấm nên không bao giờ khớp mẫu này -> chạy lại không băm lần hai.
--
-- MỘT CHIỀU: không thể khôi phục token gốc từ giá trị băm. Nếu rollback code về bản cũ (tra cứu bằng token gốc)
-- thì mọi refresh token đã băm sẽ không tìm thấy và người dùng phải đăng nhập lại (không mất dữ liệu nào khác).
--
-- sha256(bytea) là hàm dựng sẵn từ PostgreSQL 11; không cần extension pgcrypto.
UPDATE "refresh_tokens"
SET "token" = encode(sha256(convert_to("token", 'UTF8')), 'hex')
WHERE "token" ~ '^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$';
