import { QueryClient } from "@tanstack/react-query";

/**
 * Port từ routes.tsx của web, cùng tuỳ chọn. `refetchOnWindowFocus` tắt vì cùng lý do như web, cộng thêm
 * một lý do riêng của mobile: AppContext đã refresh access token mỗi lần quay lại foreground, nếu còn refetch
 * mọi query nữa thì mỗi lần chuyển app sẽ thành một loạt request dồn dập.
 * Cache này gắn với người dùng hiện tại; AppContext gọi `queryClient.clear()` khi đăng nhập/đăng xuất/hết phiên.
 */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // Không retry với lỗi auth/phía client (HTTP < 500) vì chỉ làm chậm lần render đầu; lỗi khác retry tối đa 1 lần.
      retry: (failureCount, error: any) => {
        const status = error?.response?.status;
        if (typeof status === "number" && status < 500) return false;
        return failureCount < 1;
      },
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      staleTime: 30_000,
      gcTime: 5 * 60_000,
    },
  },
});
