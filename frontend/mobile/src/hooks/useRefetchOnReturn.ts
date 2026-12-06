import { useCallback, useEffect } from "react";
import { AppState } from "react-native";
import { useFocusEffect } from "expo-router";
import { useQueryClient, type QueryKey } from "@tanstack/react-query";

/**
 * Đọc lại một query đang active mỗi khi màn hình hiện lại hoặc app quay về foreground.
 *
 * Màn của tab giữ mount suốt vòng đời process và QueryClient dùng chung có `refetchOnWindowFocus: false`
 * (xem lib/queryClient.ts), nên dữ liệu mà SERVER tự đổi được (vd phiên bản điều khoản PT) nếu không sẽ đứng
 * yên cho tới khi một thao tác bị từ chối hoặc đăng nhập lại.
 *
 * `cancelRefetch: false` giữ cho nó rẻ: request đang bay được tái sử dụng, nên lần focus đầu tiên sau khi
 * mount không nhân đôi lần fetch ban đầu. Truyền key gắn với danh tính (nên có id người dùng).
 */
export function useRefetchOnReturn(queryKey: QueryKey, enabled = true) {
  const queryClient = useQueryClient();
  const keyHash = JSON.stringify(queryKey);

  const refresh = useCallback(() => {
    if (!enabled) return;
    void queryClient.refetchQueries({ queryKey: JSON.parse(keyHash) as QueryKey, type: "active" }, { cancelRefetch: false });
  }, [queryClient, keyHash, enabled]);

  useFocusEffect(refresh);
  useEffect(() => {
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") refresh();
    });
    return () => sub.remove();
  }, [refresh]);
}
