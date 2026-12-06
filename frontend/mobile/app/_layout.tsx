import "../src/theme/global.css";

import { useEffect } from "react";
import { KeyboardAvoidingView, Platform, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { Slot } from "expo-router";
import * as SplashScreen from "expo-splash-screen";
import { StatusBar } from "expo-status-bar";
import { QueryClientProvider } from "@tanstack/react-query";
import { useFonts as useBarlowFonts, Barlow_400Regular, Barlow_500Medium, Barlow_600SemiBold, Barlow_700Bold, Barlow_800ExtraBold, Barlow_900Black } from "@expo-google-fonts/barlow";
import { useFonts as useInterFonts, Inter_300Light, Inter_400Regular, Inter_500Medium, Inter_600SemiBold, Inter_700Bold, Inter_800ExtraBold } from "@expo-google-fonts/inter";

import { darkColors } from "../src/theme/colors";
import { queryClient } from "../src/lib/queryClient";
import { AppProvider } from "../src/context/AppContext";
import { SocketProvider } from "../src/context/SocketContext";
import { ToastProvider } from "../src/components/ui";
import { PushManager } from "../src/features/push/PushManager";
import { RealtimeRefresh } from "../src/features/notifications/RealtimeRefresh";
import { CallProvider } from "../src/features/call/CallProvider";
import { CallOverlay } from "../src/features/call/CallOverlay";

// GestureHandlerRootView phải bọc toàn app (yêu cầu của react-native-gesture-handler), và SafeAreaProvider
// phải nằm trên mọi màn có đọc insets.
//
// Cả hai từng không dùng được gần hết Phase 1, xem MOBILE_PLATFORM_ADAPTERS.md §16 (đã xử lý): nguyên nhân là
// bundle có hai bản react-native (một qua junction đường dẫn ngắn, một qua đường dẫn store của pnpm), nghĩa là
// mọi singleton cấp module bên trong nó bị nhân đôi. metro.config.js hiện ép chỉ còn một bản.

// Giữ splash screen native cho tới khi font tải xong. Cùng mục đích tránh chớp đổi font như web, nhưng RN
// không có FOUT dự phòng nên việc giữ này là bắt buộc chứ không chỉ là trang trí (Phase 1 "Xong khi": tiêu đề
// phải render bằng Barlow, nội dung bằng Inter từ khung hình đầu tiên, không được chớp font hệ thống trước).
SplashScreen.preventAutoHideAsync();

export default function RootLayout() {
  const [barlowLoaded] = useBarlowFonts({
    Barlow_400Regular,
    Barlow_500Medium,
    Barlow_600SemiBold,
    Barlow_700Bold,
    Barlow_800ExtraBold,
    Barlow_900Black,
  });
  const [interLoaded] = useInterFonts({
    Inter_300Light,
    Inter_400Regular,
    Inter_500Medium,
    Inter_600SemiBold,
    Inter_700Bold,
    Inter_800ExtraBold,
  });

  const fontsReady = barlowLoaded && interLoaded;

  useEffect(() => {
    if (fontsReady) {
      SplashScreen.hideAsync();
    }
  }, [fontsReady]);

  if (!fontsReady) {
    return null;
  }

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <QueryClientProvider client={queryClient}>
          <View style={{ flex: 1, backgroundColor: darkColors.background }}>
            <StatusBar style="light" />
            {/* AppProvider khôi phục phiên trước khi render bất cứ thứ gì bên dưới, nên không màn nào thấy
                trạng thái auth nửa vời (xem src/services/session.ts). ToastProvider nằm trong nó nhưng trên
                mọi màn, để toast không bị stacking context của màn nào đó cắt mất. */}
            <AppProvider>
              {/* SocketProvider đọc phiên từ AppProvider nên phải nằm bên trong nó. */}
              <SocketProvider>
                <ToastProvider>
                  {/* WB-01 — mật khẩu tạm phải đổi trước khi dùng bất cứ thứ gì. Đặt TRONG
                      ToastProvider để chính màn chặn cũng hiện được thông báo, và bọc ngoài
                      `Slot` để không một route nào lọt qua. */}
                  {/* Phase 14.4, cuộc gọi: provider lắng nghe call:* trên socket của chat-service suốt phiên;
                      overlay là Modal toàn màn hình phủ lên mọi màn. */}
                  <CallProvider>
                    {/* Một bộ xử lý bàn phím cho mọi màn. App chạy edge-to-edge (Android 15+ bắt buộc), nên
                        adjustResize không còn thu nhỏ cửa sổ khi bàn phím mở và các ô nhập nằm thấp trên màn
                        hình (ô soạn chat, bước của wizard) bị bàn phím che (máy thật, 6/10). Padding ở đây
                        trả lại hành vi resize; ô đang focus trong ScrollView sẽ được chính Android cuộn vào
                        tầm nhìn. Các sheet là Modal (cửa sổ riêng) và tự xử lý bàn phím. */}
                    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "android" ? "padding" : undefined}>
                      <Slot />
                    </KeyboardAvoidingView>
                    <CallOverlay />
                  </CallProvider>
                  {/* Phase 14.2, push trên điện thoại: đăng ký thiết bị này, điều hướng khi bấm thông báo. Không render gì. */}
                  <PushManager />
                  {/* Sự kiện từ server (socket hoặc push khi app đang mở) làm mới các danh sách liên quan. */}
                  <RealtimeRefresh />
                </ToastProvider>
              </SocketProvider>
            </AppProvider>
          </View>
        </QueryClientProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}
