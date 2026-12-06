/**
 * Listing Management (Phase D2) — gắn các header "client mới" (xem listingFlow.ts) lên axios instance dùng chung.
 *
 * Đây là module có side-effect: import một lần là đăng ký MỘT request interceptor. Nó được import bởi các file thực hiện
 * những lời gọi bị ảnh hưởng (services/partnerApplication.ts cho wizard đăng ký đối tác, services/gymListingApi.ts, trang
 * wizard thêm chi nhánh), nên interceptor luôn có trước khi các request đó được gửi. Việc đăng ký chỉ chạy một lần cho mỗi
 * lần load module (ES module chỉ evaluate một lần); services/api.ts không bị sửa.
 */
import { api } from "./api";
import { listingFlowHeaders } from "./listingFlow";

api.interceptors.request.use((config) => {
  const headers = listingFlowHeaders(config.method, config.url);
  if (headers) for (const [name, value] of Object.entries(headers)) config.headers.set(name, value);
  return config;
});
