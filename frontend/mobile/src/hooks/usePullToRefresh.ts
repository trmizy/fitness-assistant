import { useCallback, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";

/**
 * Kéo để làm mới cho màn dùng react-query.
 *
 * Cố ý dùng `refetchQueries` thay vì `invalidateQueries`: invalidate chỉ đánh dấu dữ liệu cũ rồi trả về ngay,
 * spinner sẽ tắt trước khi có gì về, cử chỉ trông như không làm gì khi mạng chậm. Refetch chỉ resolve khi
 * việc mạng thực sự xong, đúng thứ người dùng đang chờ.
 *
 * Lỗi bị nuốt có chủ đích: mỗi query đã tự hiện trạng thái lỗi của nó, và refetch bị từ chối vẫn phải tắt
 * spinner, nếu không màn hình trông như bị treo.
 */
export function usePullToRefresh(queryKeys: readonly unknown[][]) {
  const queryClient = useQueryClient();
  const [refreshing, setRefreshing] = useState(false);

  // Mảng key được viết trực tiếp ở nơi gọi nên identity đổi mỗi lần render. Serialize cho ra dependency ổn
  // định (vài key ngắn), và callback đọc lại key từ chính chuỗi đó nên không bao giờ refetch một tập cũ.
  // react-query cũng hash key bằng JSON, nên `undefined` serialize thành `null` vẫn khớp đúng query đó.
  const keysSignature = JSON.stringify(queryKeys);

  const onRefresh = useCallback(async () => {
    const keys = JSON.parse(keysSignature) as unknown[][];
    setRefreshing(true);
    try {
      await Promise.all(keys.map((queryKey) => queryClient.refetchQueries({ queryKey })));
    } catch {
      // Bỏ qua có chủ đích, xem comment đầu hàm.
    } finally {
      setRefreshing(false);
    }
  }, [queryClient, keysSignature]);

  return { refreshing, onRefresh };
}
