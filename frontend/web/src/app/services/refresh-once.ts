/**
 * Đảm bảo hàm async bên dưới chỉ chạy tối đa một lần khi kết quả còn đang chờ. Các nơi
 * gọi đồng thời dùng chung một promise và cùng nhận kết quả khi nó xong. Dùng để nhiều
 * request cùng dính 401 chỉ kích hoạt một lần refresh token.
 *
 * `sessionKey` đổi giá trị (vd. đổi tài khoản) thì không tái dùng promise đang chờ của
 * phiên cũ mà gọi `fn` mới.
 *
 * Không phụ thuộc browser — import được trong unit test Node.js.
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
