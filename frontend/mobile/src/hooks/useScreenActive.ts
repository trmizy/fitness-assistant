import { useEffect, useState } from "react";
import { AppState } from "react-native";
import { useIsFocused } from "expo-router";

/**
 * True chỉ khi màn này đang ở phía trước (focused) VÀ app đang ở foreground.
 * Dùng để chặn polling: refetch interval vẫn chạy trên màn chỉ bị chôn trong stack hoặc khi app ở nền,
 * nên phải tắt nó một cách tường minh.
 */
export function useScreenActive(): boolean {
  const focused = useIsFocused();
  const [appActive, setAppActive] = useState(AppState.currentState === "active");
  useEffect(() => {
    const sub = AppState.addEventListener("change", (state) => setAppActive(state === "active"));
    return () => sub.remove();
  }, []);
  return focused && appActive;
}
