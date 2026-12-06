/**
 * Bảo đảm hàm async bên dưới chỉ chạy tối đa một lần khi kết quả còn đang chờ. Các nơi gọi đồng thời dùng chung
 * một promise và cùng nhận giá trị khi nó hoàn tất (nhiều request cùng gặp 401 thì chỉ refresh token một lần).
 * Khi `sessionKey` đổi (đổi phiên đăng nhập) thì không dùng lại promise của phiên cũ.
 *
 * Không phụ thuộc trình duyệt, import được trong unit test Node.js.
 */
export function makeRefreshOnce<T>(fn: () => Promise<T>, sessionKey: () => unknown = () => 0): () => Promise<T> {
  let pending: Promise<T> | null = null;
  let key: unknown;
  return function refreshOnce(): Promise<T> {
    const nextKey = sessionKey();
    if (!pending || key !== nextKey) {
      key = nextKey;
      const request = fn().finally(() => {
        if (pending === request) pending = null;
      });
      pending = request;
    }
    return pending;
  };
}
