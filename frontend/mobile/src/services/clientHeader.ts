import Constants from "expo-constants";

import { clientIdentityHeaders } from "./listingFlow";

/**
 * Header `X-Gymini-Client: mobile/<expo version>/<build>`, gắn vào mọi request tới gateway (axios `api`, client refresh,
 * AI stream và tải file có xác thực). Giá trị chỉ là thông tin phiên bản app, không chứa dữ liệu người dùng.
 * Hàm dựng chuỗi thuần nằm ở `listingFlow.ts` để test được mà không cần Expo.
 */
export function currentClientHeaders(): Record<string, string> {
  return clientIdentityHeaders({
    version: Constants.expoConfig?.version,
    build: Constants.nativeBuildVersion,
  });
}
