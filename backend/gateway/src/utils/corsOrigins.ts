import { publicWebOrigin } from "./publicWebOrigin";

// Mọi http(s)://localhost:<port> hoặc 127.0.0.1:<port> đều được cho qua: gồm Vite (5173), chính gateway
// (3000) và web dev server của Expo (mặc định 8081 nhưng có thể đổi theo SDK/cấu hình), khỏi hardcode từng
// cổng. Request từ app native (Expo Go, iOS/Android) không gửi Origin; `cors`/`socket.io` gọi hàm này với
// `origin === undefined`, trường hợp đó cũng phải được cho qua (chủ đích cho mobile, không phải lỗi).
const LOCALHOST_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
// "localhost" trần, KHÔNG có cổng. Trình duyệt thật ở dev luôn có cổng (localhost:5173), nên mẫu này chỉ
// khớp `Origin: http://localhost` cố định mà app Expo tự đặt ở các request checkout
// (frontend/mobile/src/services/api.ts MOBILE_CHECKOUT), và cùng dạng với origin webview cũ
// capacitor:// / ionic:// mà một mục CORS_ORIGIN cũ vẫn có thể cho lọt.
const PORTLESS_LOCALHOST_ORIGIN_RE = /^(https?|capacitor|ionic):\/\/localhost\/?$/i;

// Điện thoại/máy tính bảng cùng WiFi, hoặc trình duyệt desktop mở bằng IP LAN thay vì "localhost", vào
// stack ở http://<ip-private>:5173, mà IP đó là DHCP tự đổi khi hết hạn. Ghi cứng một IP vào CORS_ORIGIN
// (cách cũ) sẽ hỏng ngay khi IP đổi, cùng kiểu lỗi đã sửa ở VNPAY_RETURN_URL/FRONTEND_URL. Đã gặp thật:
// đăng nhập từ http://192.168.1.2:5173 bị 500 "Not allowed by CORS" khi CORS_ORIGIN còn IP của hôm trước.
// Khớp theo dải IP private RFC1918 (cùng ranh giới tin cậy với localhost: chỉ máy trong mạng nội bộ mới
// có origin kiểu này) nên không phải đồng bộ giá trị đó bằng tay nữa.
const PRIVATE_LAN_ORIGIN_RE =
  /^https?:\/\/(192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})(:\d+)?$/;

// VS Code Dev Tunnels / port forwarding phục vụ frontend ở
// https://<tunnel-id>-<port>.<region>.devtunnels.ms; tunnel id và region đổi theo phiên/người dùng nên
// khớp theo đuôi domain cố định của Microsoft thay vì từng hostname.
//
// Lưu ý: kiểm tra này vẫn chạy (và vẫn có thể từ chối) kể cả khi frontend proxy cùng origin qua Vite
// (frontend/web/vite.config.ts). Khi đó trình duyệt không áp CORS (không thấy request khác origin), nhưng
// vẫn gửi header Origin thật, proxy Vite chuyển tiếp nguyên vẹn (`changeOrigin` chỉ đổi Host, không đổi
// Origin), và gateway kiểm tra Origin nào đến, bất kể request tới bằng đường nào. Đã gặp thật: đăng nhập
// qua proxy Vite từ http://192.168.1.2:5173 vẫn bị 500 "Not allowed by CORS" (lúc đó chưa có
// PRIVATE_LAN_ORIGIN_RE). Nên các mẫu ở đây áp dụng cả cho cách chạy dev chính, không chỉ khi bỏ qua proxy
// bằng VITE_API_URL tuyệt đối.
// Hostname thật có từ 2 nhãn trở lên trước domain, vd "abc123-5173.asse.devtunnels.ms"
// (tunnel id + region); cho phép số nhãn bất kỳ, không chỉ một.
const DEV_TUNNEL_ORIGIN_RE = /^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*\.devtunnels\.ms$/i;

// Danh sách origin cấu hình tay trong CORS_ORIGIN (ngăn cách bằng dấu phẩy)
function envOrigins(): string[] {
  return (process.env.CORS_ORIGIN || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

// Chính sách CORS chung cho cả Express và Socket.IO. Không có Origin (app native, curl, gọi giữa các service) thì cho qua.
export function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return true; // native mobile clients, curl, server-to-server
  // Tunnel web công khai hiện tại (utils/publicWebOrigin.ts) — khớp CHÍNH XÁC, không mở cả *.trycloudflare.com.
  const publicOrigin = publicWebOrigin();
  if (publicOrigin && origin.replace(/\/$/, "") === publicOrigin) return true;
  if (LOCALHOST_ORIGIN_RE.test(origin)) return true;
  if (PRIVATE_LAN_ORIGIN_RE.test(origin)) return true;
  if (DEV_TUNNEL_ORIGIN_RE.test(origin)) return true;
  return envOrigins().includes(origin);
}

/**
 * Host cho link trong email: địa chỉ web công khai (tunnel) nếu đang mở, nếu không thì Origin tin cậy
 * của trình duyệt. Gateway đặt kết quả vào `x-trusted-web-origin`; auth-service/gym-service dựng link
 * từ header đó, không có thì dùng FRONTEND_URL.
 */
export function emailLinkOrigin(origin: string | undefined, host?: string): string | null {
  return publicWebOrigin() ?? trustedWebOrigin(origin) ?? lanWebOriginFromHost(host);
}

/**
 * Web origin mà link trong email (đặt lại mật khẩu, lời mời đối tác) được phép trỏ tới, hoặc null.
 *
 * Chỉ Origin CÓ MẶT và qua cùng chính sách tin cậy với CORS mới được tính. `isAllowedOrigin` cố ý cho
 * qua Origin thiếu (app native, curl); ở đây không được, vì không có trang web nào để đưa người dùng
 * quay lại; nơi gọi sẽ dùng FRONTEND_URL.
 *
 * Vì sao không dùng x-public-base-url: host của header đó lấy từ X-Forwarded-Host mà ai cũng đặt được,
 * nên link dựng từ nó có thể bị lái về domain kẻ tấn công (password-reset poisoning). Origin cũng giả
 * được, nhưng chỉ qua đây nếu là origin stack đã tin sẵn, nên kẻ giả nhiều nhất chỉ tạo được link về
 * một host hợp lệ. Cách này vẫn theo kịp IP LAN hoặc tunnel hiện tại, thứ FRONTEND_URL cố định không làm được.
 */
export function trustedWebOrigin(origin: string | undefined): string | null {
  if (!origin || origin === "null") return null;
  // `Origin: http://localhost` KHÔNG cổng là dấu hiệu "app mobile" mà app Expo tự đặt khi gọi checkout
  // (frontend/mobile MOBILE_CHECKOUT; các service gym/user/ai đọc nó để chọn deep link trả về).
  // Đó không phải trang web nào mở được từ email — link sẽ trỏ vào chính chiếc điện thoại. Bỏ qua để
  // rơi về địa chỉ web công khai / FRONTEND_URL. (Web dev thật luôn có cổng: localhost:5173.)
  if (PORTLESS_LOCALHOST_ORIGIN_RE.test(origin)) return null;
  // *.devtunnels.ms vẫn được CORS cho qua (để duyệt web qua VS Code Dev Tunnels), nhưng KHÔNG được làm
  // host cho link email: ai cũng tạo được một tên miền devtunnels.ms, nên một Origin như vậy do người gọi
  // tự đặt có thể lái link đặt lại mật khẩu về máy họ (password-reset poisoning). Muốn link qua tunnel
  // thì dùng tệp địa chỉ công khai (utils/publicWebOrigin.ts) — do chính máy chạy stack ghi.
  if (DEV_TUNNEL_ORIGIN_RE.test(origin)) return null;
  return isAllowedOrigin(origin) ? origin.replace(/\/$/, "") : null;
}

/**
 * Dự phòng khi không có tunnel web và request không mang Origin tin cậy — điển hình là app Android gọi
 * thẳng gateway qua IP LAN (`http://192.168.x.x:3000`). Trang web trên cùng máy nằm ở cùng IP, cổng Vite.
 * Tin ngang mức Origin LAN ở trên (chỉ người trong mạng nội bộ mới đặt được một IP private); đọc Host gốc
 * (KHÔNG phải X-Forwarded-Host). Tắt ở production. Thay cho FRONTEND_URL cố định — thứ lỗi thời mỗi lần đổi mạng.
 */
export function lanWebOriginFromHost(host: string | undefined): string | null {
  if (!host || process.env.NODE_ENV === "production") return null;
  const ip = host.replace(/:\d+$/, "");
  if (!PRIVATE_LAN_ORIGIN_RE.test(`http://${ip}`)) return null;
  return `http://${ip}:${process.env.WEB_DEV_PORT || 5173}`;
}
