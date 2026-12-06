import { Redirect, Slot } from "expo-router";

/**
 * Các màn chỉ dùng khi dev (kitchen sink). Route vẫn tồn tại trong bundle release vì expo-router đăng ký mọi
 * file, nên thiếu guard này thì bản release mở được `fitnessassistant://kitchen-sink`
 * (phát hiện trên máy thật, 6/10; Phase 15 deliverable 8).
 */
export default function DevLayout() {
  if (!__DEV__) return <Redirect href="/" />;
  return <Slot />;
}
