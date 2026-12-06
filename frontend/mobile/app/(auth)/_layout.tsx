import { Stack } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { View } from "react-native";

/**
 * Khu vực chưa đăng nhập. Stack thường không có header: mỗi màn tự vẽ header của nó, đúng thiết kế, cho
 * mọi màn auth bố cục tràn viền.
 *
 * Dùng route group `(auth)` thay vì thư mục thật để các màn nằm ở `/login`, `/register`, … giống hệt web.
 * Các workspace theo vai trò thì ngược lại (segment thật `client/`, `pt/`, …) vì URL của chúng có ý nghĩa,
 * xem src/config/landing.ts.
 */
export default function AuthLayout() {
  const insets = useSafeAreaInsets();

  return (
    // Các màn của stack tràn viền, nên inset phía trên được áp một lần ở đây thay vì lặp ở từng màn.
    <View className="flex-1 bg-background" style={{ paddingTop: insets.top }}>
      <Stack
        screenOptions={{
          headerShown: false,
          contentStyle: { backgroundColor: "transparent" },
          animation: "slide_from_right",
        }}
      />
    </View>
  );
}
