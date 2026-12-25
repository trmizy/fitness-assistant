import axios from "axios";
// fetch toàn cục của React Native là polyfill dựa trên XMLHttpRequest: `response.body` luôn là null,
// nên đọc luồng SSE bằng `.getReader()` sẽ lặng lẽ không bao giờ nhận được token nào. expo/fetch là bản
// cài native mà Response CÓ ReadableStream thật; luồng AI Coach bên dưới là nơi duy nhất cần nó
// (mọi lệnh khác đều đi qua axios).
import { fetch as streamingFetch } from "expo/fetch";
import { File as FSFile, UploadType as FSUploadType } from "expo-file-system";
import Constants from "expo-constants";
import { listingFlowHeaders } from "./listingFlow";
import { currentClientHeaders } from "./clientHeader";
import { Preferences } from "./storage";
import { makeRefreshOnce } from "./refresh-once";
import { aiStreamUrl, apiBaseUrl, onServerUrlChange } from "../config/serverUrl";
import { hasUsableToken } from "./token";
import { emitSessionExpired, SESSION_REPLACED_CODE, SESSION_REPLACED_NOTICE, setSessionNotice } from "./sessionEvents";
import { readRefreshToken, writeRefreshToken, clearRefreshToken } from "./secureStorage";
import { tokenStore } from "./tokenStore";
import { sessionGuard, SessionChangedError } from "./sessionGuard";
import { downloadAuthenticatedFile, downloadPresignedFile, shareLocalFile, writeLocalFile } from "./files";

export interface PlanExplanationResponse {
  planId: string;
  explanation: string;
  source: "llm" | "fallback";
  warnings: string[];
}

// URL tuyệt đối trỏ thẳng vào gateway: app native không có origin để "/api" tương đối của web có thể cùng
// origin (xem config/serverUrl.ts về thứ tự ưu tiên đầy đủ, và vì sao tiền tố /api chỉ là quy ước proxy của
// trình duyệt, KHÔNG được gửi từ đây).
//
// Khác web, đây là `let`: lưu địa chỉ mới trong app không reload được app native như trình duyệt reload trang,
// nên các axios instance đang chạy được trỏ lại (xem onServerUrlChange bên dưới). Nơi nào đọc biến này lúc gọi
// (gymPhotoUrl, streaming fetch) sẽ thấy địa chỉ hiện tại chứ không phải địa chỉ lúc mở app.
export let API_URL = apiBaseUrl();

/**
 * Chỉ dùng cho request checkout (Phase 14.1). Sau khi thanh toán, payment-service quyết định đưa người trả tiền
 * về đâu dựa trên `platform` lưu trong transaction: deep link của app `fitnessassistant://client/payments/result`
 * cho mobile, trang kết quả web cho các trường hợp còn lại. Mọi service gọi sang (gym, user, ai) suy ra platform
 * từ `Origin: http://localhost` (`detectPlatform` trong từng controller), là origin cố định mà app Capacitor cũ
 * từng dùng. App Expo này giữ nguyên quy ước đó, tự nhận diện theo cùng cách thay vì để backend thêm quy ước thứ hai.
 * Không được gắn toàn cục: gateway còn dựng link gửi email từ Origin tin cậy, và các link đó phải vẫn là link web.
 */
export const MOBILE_CHECKOUT = { headers: { Origin: "http://localhost" } } as const;

// GYM_BRANCH_FORM_SPEC.md, Phase 3, bước 5 "Photos". Thư viện ảnh công khai, không cần auth. Web trả được
// đường dẫn tương đối vì trình duyệt tự ghép với origin của nó; <Image source> ở đây cần URL đầy đủ nên
// địa chỉ gateway được ghép vào tường minh.
export function gymPhotoUrl(fileName: string, url?: string | null): string {
  return absolutePhotoUrl(url) ?? `${API_URL}/uploads/gym-photos/${fileName}`;
}

/**
 * `url` mà gym-service gắn cho mỗi ảnh (`resolvePhotoUrl`) là link S3 đã ký với ảnh mới, nhưng là đường dẫn
 * trần `/uploads/gym-photos/<file>` với ảnh lưu trên đĩa. Trình duyệt ghép đường dẫn đó với trang hiện tại;
 * `<Image>` ở đây không làm được, nên đường dẫn tương đối được nối với URL server.
 */
export function absolutePhotoUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  return /^[a-z][a-z0-9+.-]*:/i.test(url) ? url : `${API_URL}${url.startsWith("/") ? "" : "/"}${url}`;
}

// Export để màn hình gọi tạm một request không cần method riêng, nhưng luôn phải qua instance NÀY. Request
// interceptor của nó mới là nơi gắn token; dùng `axios` trần thì bỏ qua và mọi request đi mà không xác thực,
// đúng là lỗi từng làm hai màn admin trên web kẹt vĩnh viễn ở trạng thái "failed to load".
// eslint-disable-next-line import/no-named-as-default-member -- axios.create() is axios's documented API
export const api = axios.create({
  baseURL: API_URL,
  headers: { "Content-Type": "application/json" },
  timeout: 10000,
});

/**
 * Thứ mọi hàm upload nhận thay cho `File` của web.
 *
 * RN không có `File`/`Blob` để đưa vào FormData; FormData của RN nhận thẳng object dạng này và tầng
 * mạng native đọc file từ đĩa để gửi. `uri` là giá trị picker trả về (`expo-image-picker`, `expo-camera`,
 * `expo-document-picker`, xem MOBILE_PLATFORM_ADAPTERS.md §1/§2); `name` và `type` là thứ multer của backend
 * nhìn thấy nên phải đúng thật (thiếu `type` thì server từ chối cả ảnh hợp lệ).
 */
export type UploadFile = {
  uri: string;
  name: string;
  type: string;
};

/** FormData của RN nhận chính object mô tả file; phép ép kiểu chỉ để thoả typing FormData kiểu DOM
 *  mà TypeScript đang dùng ở đây. */
function appendUpload(formData: FormData, field: string, file: UploadFile): void {
  formData.append(field, file as unknown as Blob);
}

// Các cờ nội bộ gắn vào config của request: `_sessionGeneration` là phiên đã gửi request (để huỷ kết quả nếu đã
// đổi phiên), `_retry` bảo đảm chỉ thử lại một lần sau khi refresh token.
type RetriableRequestConfig = {
  _sessionGeneration?: number;
  _retry?: boolean;
  /**
   * Do luồng khởi động/khôi phục phiên (services/session.ts) đặt, vì nó tự quyết định "bỏ cuộc và hiện màn
   * đăng nhập". Thiếu cờ này, một lỗi 401 lúc bootstrap sẽ kích hoạt redirect cứng của interceptor và làm app
   * chuyển màn giữa chừng khi đang khôi phục, đúng cái chớp màn đăng nhập mà luồng này sinh ra để tránh.
   */
  _skipAuthRedirect?: boolean;
  headers?: Record<string, string>;
  url?: string;
};

export interface CoachEvidenceItem {
  title: string;
  source_url: string;
  category: string;
  source_type: string;
  summary: string;
}

export interface CoachStreamDonePayload {
  structuredBlocks?: AgentChatBlock[];
  conversationId?: string;
  sessionId?: string;
  evidenceUsed?: CoachEvidenceItem[];
  adjustmentReasons?: unknown[];
  safetyNotes?: string[];
  timing?: unknown;
  fallbackReason?: string;
}

export interface AiChatSessionSummary {
  id: string;
  userId: string;
  title: string;
  lastMessageAt: string;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AiSessionMessage {
  structuredBlocks?: AgentChatBlock[] | null;
  id: string;
  question: string;
  answer: string;
  createdAt: string;
  evidenceUsed?: CoachEvidenceItem[];
}

export type TranslationLanguage = "en" | "vi";

export type TranslateRequest = {
  text: string;
  targetLang: TranslationLanguage;
  sourceLang?: TranslationLanguage;
};

// eslint-disable-next-line import/no-named-as-default-member -- axios.create() is axios's documented API
const refreshClient = axios.create({
  baseURL: API_URL,
  headers: { "Content-Type": "application/json", ...currentClientHeaders() },
  timeout: 10000,
});

// Web reload cả trang khi đổi địa chỉ server, nên module này chạy lại. App native không làm vậy được,
// nên trỏ lại mọi thứ đã giữ địa chỉ cũ. Đăng ký một lần lúc load module; chỉ chạy khi cài đặt
// server trong app thực sự được lưu.
onServerUrlChange((nextBaseUrl) => {
  API_URL = nextBaseUrl;
  api.defaults.baseURL = nextBaseUrl;
  refreshClient.defaults.baseURL = nextBaseUrl;
});

/** Dùng chung toàn app: các lỗi 401 đồng thời và luồng khởi động đều dồn vào một lần refresh đang chạy
 *  này, thay vì mỗi nơi tự gọi /auth/refresh. */
export const refreshOnce = makeRefreshOnce(refreshAccessToken, sessionGuard.current);

/** Chỉ xoá các khoá của phiên (token, user); theme, ngôn ngữ và các tuỳ chọn khác được giữ.
 *  Bắt đầu một generation mới để tác vụ của phiên cũ không ghi lại token sau khi đã xoá. */
export async function clearStoredSession(expected = sessionGuard.current()): Promise<void> {
  sessionGuard.assertCurrent(expected);
  const generation = sessionGuard.begin();
  tokenStore.set(null);
  await sessionGuard.run(generation, async () => {
    await Preferences.remove({ key: "accessToken" });
    await clearRefreshToken();
    await Preferences.remove({ key: "user" });
  });
}

async function clearSessionAndRedirectToLogin(expected: number) {
  await clearStoredSession(expected);
  // Phát sự kiện thay vì điều hướng tại đây vì module này nằm ngoài cây React. AppContext lắng nghe, xoá trạng
  // thái đăng nhập và cache; các guard RequireRole thấy `isAuthenticated` thành false sẽ redirect về /login
  // (xem services/sessionEvents.ts).
  emitSessionExpired();
}

/**
 * Ném ra khi không gọi được /auth/refresh hoặc server trả lỗi phía server, tức là ta KHÔNG biết phiên còn
 * hợp lệ hay không.
 *
 * Cố ý khác với việc `refreshAccessToken` trả null, nghĩa là server chủ động từ chối refresh token. Gộp hai
 * trường hợp (cách cũ: bắt mọi lỗi rồi trả null) khiến mất mạng hoặc backend trục trặc không phân biệt được
 * với phiên đã bị thu hồi, và người dùng bị đăng xuất vì mạng yếu.
 */
export class RefreshUnavailableError extends Error {
  constructor(cause?: unknown) {
    super("Token refresh could not be completed");
    this.name = "RefreshUnavailableError";
    this.cause = cause;
  }
}

export async function refreshAccessToken(): Promise<string | null> {
  const generation = sessionGuard.current();
  const refreshToken = await sessionGuard.run(generation, readRefreshToken);
  if (!hasUsableToken(refreshToken)) return null;

  try {
    const { data } = await refreshClient.post("/auth/refresh", {
      refreshToken,
    });
    sessionGuard.assertCurrent(generation);
    if (hasUsableToken(data?.accessToken)) {
      await sessionGuard.run(generation, async () => {
        if (await readRefreshToken() !== refreshToken) throw new SessionChangedError();
        await Preferences.set({ key: "accessToken", value: data.accessToken });
        if (hasUsableToken(data?.refreshToken)) await writeRefreshToken(data.refreshToken);
        sessionGuard.assertCurrent(generation);
        tokenStore.set(data.accessToken);
      });
      return data.accessToken;
    }
    throw new RefreshUnavailableError();
  } catch (err) {
    sessionGuard.assertCurrent(generation);
    if (err instanceof SessionChangedError) throw err;
    await sessionGuard.run(generation, async () => {
      if (await readRefreshToken() !== refreshToken) throw new SessionChangedError();
    });
    const status = (err as { response?: { status?: number } })?.response?.status;
    // Chỉ việc từ chối xác thực mới thu hồi phiên; 408/429 và response sai định dạng
    // không được xoá thông tin đăng nhập còn hợp lệ.
    if (status === 401 || status === 403) {
      // Một lần đăng nhập mới trên thiết bị khác đã đăng xuất phiên này: ghi lại lý do để màn đăng nhập báo cho người dùng.
      if ((err as { response?: { data?: { code?: string } } })?.response?.data?.code === SESSION_REPLACED_CODE) {
        setSessionNotice(SESSION_REPLACED_NOTICE);
      }
      return null;
    }
    // Không có response, hoặc server tự lỗi: không có cơ sở để kết luận phiên còn hay mất.
    throw new RefreshUnavailableError(err);
  }
}

api.interceptors.request.use(async (config) => {
  const request = config as typeof config & RetriableRequestConfig;
  if (request._sessionGeneration !== undefined) sessionGuard.assertCurrent(request._sessionGeneration);
  request._sessionGeneration = sessionGuard.current();
  // U2: gắn X-Gymini-Client vào mọi request tới gateway (chỉ để đo, xem services/clientHeader.ts).
  for (const [name, value] of Object.entries(currentClientHeaders())) config.headers[name] = value;
  // Đọc token từ tokenStore (đồng bộ) thay vì `await Preferences.get(...)`, vốn là một lượt qua native bridge
  // cho MỌI request. tokenStore được giữ khớp với storage ở mọi chỗ ghi (xem comment trong tokenStore.ts).
  const token = tokenStore.get();
  if (hasUsableToken(token)) {
    config.headers.Authorization = `Bearer ${token}`;
  } else if (config.headers?.Authorization) {
    delete config.headers.Authorization;
  }
  return config;
});

api.interceptors.response.use(
  (response) => {
    const generation = (response.config as RetriableRequestConfig)._sessionGeneration;
    if (generation !== undefined) sessionGuard.assertCurrent(generation);
    return response;
  },
  async (error) => {
    const originalRequest = (error?.config || {}) as RetriableRequestConfig;
    const generation = originalRequest._sessionGeneration ?? sessionGuard.current();
    sessionGuard.assertCurrent(generation);
    const status = error?.response?.status;
    const requestUrl = originalRequest.url || "";

    // Các endpoint auth không được refresh-và-thử-lại khi gặp 401. /auth/logout cũng nằm trong danh sách này:
    // nó được gọi cả khi phiên đã chết, và không bao giờ được kích hoạt vòng lặp refresh.
    const isAuthEndpoint =
      requestUrl.includes("/auth/login") ||
      requestUrl.includes("/auth/register") ||
      requestUrl.includes("/auth/refresh") ||
      requestUrl.includes("/auth/logout");

    // Mọi lỗi 401 từ endpoint không phải auth đều đáng được thử refresh MỘT lần. Trước đây còn đòi mã lỗi
    // "UNAUTHORIZED" hoặc message khớp /token|unauthorized/i, khiến cơ chế refresh bị vô hiệu lặng lẽ mỗi khi
    // một service diễn đạt 401 theo cách khác. Số lần thử đã bị chặn bởi _retry, và refresh không cần thiết
    // chỉ thành công và tốn thêm một request.
    if (status === 401 && !isAuthEndpoint && !originalRequest._retry) {
      originalRequest._retry = true;

      let newToken: string | null = null;
      try {
        newToken = await refreshOnce();
      } catch (refreshErr) {
        // RefreshUnavailableError: không gọi được /auth/refresh nên KHÔNG biết phiên đã chết hay chưa.
        // Chỉ cho request này thất bại và giữ nguyên phiên đã lưu; xoá ở đây sẽ đăng xuất người dùng
        // chỉ vì kết nối chập chờn.
        if (refreshErr instanceof RefreshUnavailableError || refreshErr instanceof SessionChangedError) {
          return Promise.reject(refreshErr);
        }
        throw refreshErr;
      }

      sessionGuard.assertCurrent(generation);
      if (hasUsableToken(newToken)) {
        originalRequest.headers = originalRequest.headers || {};
        originalRequest.headers.Authorization = `Bearer ${newToken}`;
        return api(originalRequest);
      }

      // Refresh thực sự thất bại: phiên đã hết. Luồng bootstrap tắt redirect này vì nó tự hiện
      // màn đăng nhập mà không phải reload app.
      if (!originalRequest._skipAuthRedirect) {
        await clearSessionAndRedirectToLogin(generation);
      }
    }

    return Promise.reject(error);
  },
);

export const authService = {
  login: async (email: string, password: string) => {
    let generation = sessionGuard.begin();
    const { data } = await api.post("/auth/login", { email, password });
    // Lưu token lấy thẳng từ response của auth service. begin() hai lần: lần đầu huỷ kết quả của phiên cũ
    // đang chạy dở, lần hai đánh dấu phiên mới trước khi ghi token.
    if (data.accessToken) {
      sessionGuard.assertCurrent(generation);
      generation = sessionGuard.begin();
      await sessionGuard.run(generation, async () => {
        await Preferences.set({ key: "accessToken", value: data.accessToken });
        await writeRefreshToken(data.refreshToken);
        await Preferences.set({ key: "user", value: JSON.stringify(data.user) });
        sessionGuard.assertCurrent(generation);
        tokenStore.set(data.accessToken);
      });
      return { success: true, user: data.user, sessionGeneration: generation };
    }
    return { success: false };
  },

  register: async (
    email: string,
    password: string,
    firstName: string,
    lastName: string,
  ) => {
    const { data } = await api.post("/auth/register", {
      email,
      password,
      firstName,
      lastName,
    });
    return data;
  },

  verifyRegistration: async (email: string, otp: string) => {
    let generation = sessionGuard.begin();
    const { data } = await api.post("/auth/register/verify", { email, otp });
    if (data.accessToken) {
      sessionGuard.assertCurrent(generation);
      generation = sessionGuard.begin();
      await sessionGuard.run(generation, async () => {
        await Preferences.set({ key: "accessToken", value: data.accessToken });
        await writeRefreshToken(data.refreshToken);
        await Preferences.set({ key: "user", value: JSON.stringify(data.user) });
        sessionGuard.assertCurrent(generation);
        tokenStore.set(data.accessToken);
      });
      return { success: true, user: data.user };
    }
    return { success: false };
  },

  logout: async () => {
    const generation = sessionGuard.begin();
    // Thu hồi refresh token ở server TRƯỚC. Chỉ xoá storage cục bộ thì refresh token vẫn còn hiệu lực trong
    // database, một bản sao của nó vẫn dùng được sau khi "đăng xuất". Cố ý làm theo kiểu best-effort: lỗi mạng
    // ở đây không được giữ người dùng kẹt trong phiên họ đã muốn kết thúc, nên luôn đi tiếp xoá cục bộ.
    try {
      const refreshToken = await sessionGuard.run(generation, readRefreshToken);
      if (hasUsableToken(refreshToken)) {
        await api.post("/auth/logout", { refreshToken });
      }
    } catch {
      // Bỏ qua có chủ đích, xem ở trên.
    }

    // Chỉ xoá khoá của phiên; giữ theme, ngôn ngữ và các tuỳ chọn khác.
    await clearStoredSession(generation);
    // Cùng lý do với clearSessionAndRedirectToLogin: chỉ phát sự kiện, việc về màn đăng nhập do guard làm, không reload.
    emitSessionExpired();
  },

  // Settings Center, mục Account. Backend (`PATCH /auth/me`) chỉ nhận firstName/lastName,
  // không có thao tác đổi email/số điện thoại (đã kiểm chứng, xem
  // docs/features/PRODUCT_COMPLETENESS_IMPACT_ANALYSIS.md §6/§11).
  updateMe: async (updates: { firstName?: string; lastName?: string }) => {
    const { data } = await api.patch("/auth/me", updates);
    return data;
  },

  changePassword: async (payload: {
    currentPassword: string;
    newPassword: string;
  }) => {
    const { data } = await api.patch("/auth/me/password", payload);
    return data;
  },

  /** GAP-5: gửi mã mới cho lượt đăng ký đang chờ xác minh email. */
  resendRegistrationOtp: async (email: string) => {
    const { data } = await api.post("/auth/register/resend", { email });
    return data as {
      message: string;
      email: string;
      expiresInMinutes: number;
      resendAfterSeconds: number;
    };
  },

  /**
   * GAP-4: tự đặt lại mật khẩu. Trả về cùng một thông báo dù email có tài khoản hay không (server không
   * tiết lộ điều đó); link trong email mở trang đặt lại mật khẩu trên web.
   */
  requestPasswordReset: async (email: string) => {
    const { data } = await api.post("/auth/password-reset/request", { email });
    return data as { message: string };
  },
};

// Bộ ngắt cho /translate (cùng cách web làm): route này không tồn tại trên AWS (API GW 404, không CORS) và provider có thể lỗi.
// Sau MỘT lần thất bại, mọi lời gọi trong TRANSLATE_COOLDOWN_MS bị từ chối ngay mà không gửi request — nơi gọi giữ nguyên văn
// và không hiện lỗi dịch cho người dùng. Cùng một chuỗi đang bay thì dùng chung một promise. Kết quả `fallback` (server trả
// nguyên văn khi provider chưa cấu hình) không phải bản dịch nên không được trả về để cache.
export const TRANSLATE_COOLDOWN_MS = 5 * 60 * 1000;
let translateBlockedUntil = 0;
const translateInFlight = new Map<string, Promise<string>>();

export function resetTranslationBreaker(): void {
  translateBlockedUntil = 0;
  translateInFlight.clear();
}

export const translationService = {
  translate: async ({
    text,
    targetLang,
    sourceLang = "en",
  }: TranslateRequest): Promise<string> => {
    if (Date.now() < translateBlockedUntil) {
      throw new Error("Translation is temporarily unavailable.");
    }
    const flightKey = `${sourceLang}:${targetLang}:${text}`;
    const existing = translateInFlight.get(flightKey);
    if (existing) return existing;
    const request = (async () => {
      try {
        const { data } = await api.post("/api/translate", {
          text,
          targetLang,
          sourceLang,
        });
        if (data?.fallback === true) {
          translateBlockedUntil = Date.now() + TRANSLATE_COOLDOWN_MS;
          throw new Error("Translation provider unavailable.");
        }
        return data?.translatedText ?? text;
      } catch (err) {
        translateBlockedUntil = Date.now() + TRANSLATE_COOLDOWN_MS;
        throw err;
      } finally {
        translateInFlight.delete(flightKey);
      }
    })();
    translateInFlight.set(flightKey, request);
    return request;
  },
};

export const profileService = {
  getProfile: async () => {
    const { data } = await api.get("/profile/me");
    return data;
  },

  updateProfile: async (profile: any) => {
    const { data } = await api.put("/profile/me", profile);
    return data;
  },

  // Cùng luồng presign -> confirm như web (bắt buộc trên AWS, nơi route multipart bị tắt),
  // và lùi về multipart khi backend không có upload bucket (môi trường dev local).
  uploadPhoto: async (file: UploadFile) =>
    (await uploadViaPresignOrLegacy(file, {
      presign: "/profile/me/photo/presign",
      confirm: "/profile/me/photo/confirm",
      legacy: "/profile/me/photo",
      legacyField: "photo",
    })) as { photoUrl: string },

  becomePT: async () => {
    const { data } = await api.patch("/profile/me/become-pt");
    return data;
  },

  // PT bật/tắt nhận khách mới. Danh tính lấy từ token; lý do chỉ có nghĩa khi tắt (server xoá lý do khi bật lại).
  setAcceptingClients: async (isAcceptingClients: boolean, notAcceptingReason?: string | null) => {
    const { data } = await api.patch("/profile/me/accepting-clients", {
      isAcceptingClients,
      ...(notAcceptingReason !== undefined ? { notAcceptingReason } : {}),
    });
    return data as { profile: any };
  },

  listPTs: async (params?: Record<string, any>) => {
    const { data } = await api.get("/profile/pts", { params });
    return data;
  },

  /**
   * Tìm PT theo vị trí, phân trang bằng cursor (D0b-2). GPS, nếu người dùng chọn dùng, chỉ đi trong body POST này
   * (làm tròn 3 chữ số thập phân bởi discoverySearch.buildPtSearchBody), không bao giờ nằm trên URL, và không bị log hay lưu.
   */
  searchPTs: async (body: Record<string, any>) => {
    const { data } = await api.post("/profile/pts/search", body);
    return data as {
      pts: any[];
      nextCursor: string | null;
      hasMore: boolean;
      appliedScope: "near" | "province" | "national";
    };
  },

  /** Hồ sơ công khai của một PT (D1): đủ các trường khám phá (ptApplication, availableSlotsNext28Days, trainingLocations,
   *  avgRating) cùng recentReviews và ratingDistribution. PT chưa có gói nào đang bán vẫn trả 200; PT bị ẩn trả 404. */
  getPTDetail: async (ptUserId: string, region?: { areaProvince?: number; areaWard?: number }) => {
    const { data } = await api.get(`/profile/pts/${ptUserId}`, region?.areaProvince ? { params: region } : undefined);
    return data;
  },

  // Settings Center, mục Privacy & Data. Chỉ xoá dòng UserProfile (kèm một cascade xoá hội thoại AI chạy nền,
  // không chờ kết quả); KHÔNG xoá tài khoản đăng nhập, bài tập/chương trình, hợp đồng, thanh toán hay lịch sử chat
  // (đã kiểm chứng, xem impact analysis §11). UI phải ghi đúng là "xoá dữ liệu hồ sơ", không phải "xoá tài khoản".
  deleteProfileData: async () => {
    const { data } = await api.delete("/profile/me");
    return data;
  },
};

// Gym-onboarding project — normalized equipment catalog + per-user
// equipment (fitness-service, proxied through the gateway at /equipment).
export interface EquipmentCatalogItem {
  id: string;
  slug: string;
  name: string;
  category: string;
  aliases: string[];
  description: string | null;
}

export const equipmentService = {
  getCatalog: async (): Promise<EquipmentCatalogItem[]> => {
    const { data } = await api.get("/equipment");
    return data.equipment;
  },

  getMyEquipment: async (): Promise<string[]> => {
    const { data } = await api.get("/equipment/me");
    return data.equipmentIds;
  },

  setMyEquipment: async (equipmentIds: string[]): Promise<string[]> => {
    const { data } = await api.put("/equipment/me", { equipmentIds });
    return data.equipmentIds;
  },
};

// Gym-onboarding project follow-up — "Swap exercise" (session-only, never
// rewrites the underlying plan). Ranked by movementPattern/muscle overlap/
// mechanics/equipment availability — see exercise-substitution.service.ts.
export interface ExerciseSubstitute {
  id: string;
  exerciseName: string;
  bodyPart: string;
  movementPattern: string | null;
  mechanics: string | null;
  muscleGroupsActivated: string[];
  score: number;
  reason: string;
}

export const exerciseService = {
  getSubstitutes: async (
    exerciseId: string,
    options?: { excludeExerciseIds?: string[]; limit?: number },
  ): Promise<ExerciseSubstitute[]> => {
    const params = new URLSearchParams();
    if (options?.excludeExerciseIds?.length) params.set("exclude", options.excludeExerciseIds.join(","));
    if (options?.limit) params.set("limit", String(options.limit));
    const { data } = await api.get(
      `/exercises/${exerciseId}/substitute${params.toString() ? `?${params.toString()}` : ""}`,
    );
    return data.substitutes ?? [];
  },
};

function inBodyDateKey(entry: any): string {
  const raw = entry?.dateOnly ?? entry?.date ?? entry?.createdAt;
  const s = raw ? String(raw) : "";
  const iso = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  if (iso) return iso[1];
  const dmy = /^(\d{2})\/(\d{2})\/(\d{4})/.exec(s);
  if (dmy) return `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
  const dmy2 = /^(\d{2})-(\d{2})-(\d{4})/.exec(s);
  if (dmy2) return `${dmy2[3]}-${dmy2[2]}-${dmy2[1]}`;
  return "9999-12-31";
}

function sortInBodyHistoryByMeasurementDate(history: any[]) {
  return [...history].sort((a, b) => {
    const cmp = inBodyDateKey(b).localeCompare(inBodyDateKey(a)); // descending
    if (cmp !== 0) return cmp;
    return (
      Date.parse(String(b?.createdAt ?? 0)) -
      Date.parse(String(a?.createdAt ?? 0))
    );
  });
}

export const inbodyService = {
  create: async (entry: any) => {
    // Lưu có thể gặp Lambda khởi động nguội + ghi DB: 10 giây mặc định cắt ngang trong khi server vẫn lưu xong (QA 2026-12-22).
    const { data } = await api.post("/inbody", entry, { timeout: 30000 });
    return data;
  },

  getLatest: async () => {
    const { data } = await api.get("/inbody/latest"); // TODO cũ: cần chắc backend có /latest, hoặc dùng history[0]
    return data;
  },

  /** "Giải thích thể trạng": cùng endpoint và hợp đồng dữ liệu với InBodyExplanationCard trên web. */
  interpret: async (entryId?: string) => {
    const { data } = await api.post("/ai/inbody/interpret", entryId ? { entryId } : {}, { timeout: 35000 });
    return (data?.data ?? data) as {
      entryId: string | null;
      explanation: string | null;
      source: "llm" | null;
      explanationError?: string;
      facts: {
        daysSincePrevious: number | null;
        metrics: Array<{ key: string; labelVi: string; value: number; unit: string; source: "MEASURED" | "COMPUTED"; status: "low" | "good" | "slightly_high" | "high" | "info"; statusVi: string; noteVi?: string }>;
        bodyType: { code: string; labelVi: string; explanationVi: string } | null;
        balance: Array<{ partVi: string; leftKg: number; rightKg: number; diffPct: number; status: "normal" | "mild" | "significant" }>;
        changes: Array<{ key: string; labelVi: string; from: number; to: number; delta: number; unit: string; meaningful: boolean }>;
        flags: Array<{ code: string; messageVi: string }>;
        dataQuality: string[];
      } | null;
    };
  },

  getHistory: async () => {
    const { data } = await api.get("/inbody");
    return Array.isArray(data)
      ? sortInBodyHistoryByMeasurementDate(data)
      : data;
  },

  upload: async (file: UploadFile) => {
    const formData = new FormData();
    appendUpload(formData, "image", file);
    const { data } = await api.post("/inbody/upload", formData, {
      headers: { "Content-Type": "multipart/form-data" },
      // Quét OCR có thể lâu hơn lệnh API thường với ảnh lớn hoặc chất lượng thấp.
      timeout: 180000,
    });
    return data;
  },
};

export interface WorkoutSessionPr {
  exerciseId: string;
  exerciseName: string;
  // "WEIGHT_E1RM": bài có tạ, phá kỷ lục khi e1RM ước tính cao hơn.
  // "REPS": bài bodyweight (không thêm tải), chỉ so số rep vì không có tạ để tính e1RM.
  // Response API cũ (trước migration) không có trường này; thiếu thì coi là "WEIGHT_E1RM" để tương thích ngược.
  prType?: "WEIGHT_E1RM" | "REPS";
  weightKg: number | null;
  reps: number | null;
  estimated1RmKg: number | null;
  previousBestWeightKg: number | null;
  previousBestEstimated1RmKg: number | null;
  previousBestReps?: number | null;
}

export interface WorkoutSessionSummary {
  workoutId: string;
  exerciseCount: number;
  totalSets: number;
  totalVolumeKg: number;
  prs: WorkoutSessionPr[];
}

export interface PreviousPerformanceSet {
  setNumber: number;
  weightKg: number | null;
  bodyWeightAtSetKg?: number | null;
  reps: number | null;
  rpe: number | null;
  rir: number | null;
  setType: string | null;
  tempo?: string | null;
  durationSeconds?: number | null;
  distanceMeters?: number | null;
}

export interface PreviousPerformance {
  exerciseId: string;
  hasHistory: boolean;
  date: string | null;
  sets: PreviousPerformanceSet[];
}

export type ExerciseProgressionStatus =
  | "KEEP"
  | "INCREASE_LOAD"
  | "INCREASE_REPS"
  | "INCREASE_SETS"
  | "DELOAD"
  | "REVIEW"
  | "INSUFFICIENT_DATA";

export interface ExerciseProgression {
  exerciseId: string;
  status: ExerciseProgressionStatus;
  policyUsed: string | null;
  currentPerformance: {
    weightKg: number | null;
    reps: number | null;
    durationSeconds: number | null;
    distanceMeters: number | null;
    setCount: number;
  } | null;
  nextTarget: { weightKg: number | null; reps: number | null; durationSeconds: number | null } | null;
  loadChangeKg: number | null;
  repChange: number | null;
  reasonCodes: string[];
  cycleContext: string;
  dataQuality: "SUFFICIENT" | "LOW_SAMPLE" | "NONE";
  amrapPerformance: {
    achievedReps: number;
    minimumReps: number;
    marginReps: number;
  } | null;
}

// Roadmap P3.6 "Exercise history detail page"
// (docs/features/EXERCISE_HISTORY_DETAIL_IMPACT_ANALYSIS.md).
export interface ExerciseHistoryPersonalRecord {
  metric: "e1rm" | "reps" | "duration" | "distance" | "pace";
  value: number;
  weightKg: number | null;
  reps: number | null;
  date: string;
}

export interface ExerciseHistorySessionSet {
  setNumber: number;
  weight: number | null;
  reps: number | null;
  rpe: number | null;
  rir: number | null;
  setType: string | null;
  tempo: string | null;
  durationSeconds: number | null;
  distanceMeters: number | null;
}

export interface ExerciseHistoryRecentSession {
  workoutId: string;
  workoutName: string;
  date: string;
  notes: string | null;
  sets: ExerciseHistorySessionSet[];
}

export interface ExerciseHistoryDetail {
  exercise: { id: string; name: string; loggingMode: ExerciseLoggingMode };
  personalRecord: ExerciseHistoryPersonalRecord | null;
  progression: ExerciseProgression | null;
  recentSessions: ExerciseHistoryRecentSession[];
  chart: { sessions: ExerciseProgressSessionPoint[] };
}

export type WorkoutSetPrescriptionInput = {
  setNumber: number;
  targetReps?: number | null;
  targetWeight?: number | null;
  targetRpe?: number | null;
  targetRir?: number | null;
  targetSetType?: string | null;
  targetTempo?: string | null;
  targetDurationSeconds?: number | null;
  targetDistanceMeters?: number | null;
  isAmrap?: boolean;
  minReps?: number | null;
  restSeconds?: number | null;
  notes?: string | null;
};

export const workoutService = {
  logWorkout: async (workout: any) => {
    const { data } = await api.post("/workouts", workout);
    return data;
  },

  getHistory: async (page: number = 1, limit: number = 50) => {
    const { data } = await api.get(`/workouts?page=${page}&limit=${limit}`);
    return data;
  },

  /** 14B.7 — `GET /workouts?startDate&endDate` (fitness-service filters by date, newest first). */
  getInRange: async (startDate: string, endDate: string, limit: number = 200) => {
    const { data } = await api.get("/workouts", { params: { startDate, endDate, limit } });
    return data;
  },

  getWorkout: async (id: string) => {
    const { data } = await api.get(`/workouts/${id}`);
    return data;
  },

  updateWorkout: async (id: string, workout: any) => {
    const { data } = await api.put(`/workouts/${id}`, workout);
    return data;
  },

  getExercises: async (params?: {
    search?: string;
    bodyPart?: string;
    muscleGroup?: string;
    equipment?: string;
    activityType?: string;
    // Product Completeness pass — Exercise Library difficulty/logging-mode
    // filters (spec §16).
    difficulty?: string;
    loggingMode?: string;
    hasVideo?: boolean;
    page?: number;
    limit?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params?.search) qs.set("search", params.search);
    if (params?.bodyPart) qs.set("bodyPart", params.bodyPart);
    if (params?.muscleGroup) qs.set("muscleGroup", params.muscleGroup);
    if (params?.equipment) qs.set("equipment", params.equipment);
    if (params?.activityType) qs.set("activityType", params.activityType);
    if (params?.difficulty) qs.set("difficulty", params.difficulty);
    if (params?.loggingMode) qs.set("loggingMode", params.loggingMode);
    if (params?.hasVideo !== undefined) qs.set("hasVideo", String(params.hasVideo));
    if (params?.page) qs.set("page", String(params.page));
    if (params?.limit) qs.set("limit", String(params.limit));
    const { data } = await api.get(
      `/exercises${qs.toString() ? `?${qs.toString()}` : ""}`,
    );
    // Backend returns { success: true, data: { exercises: [...], pagination, filters } }
    return data?.data?.exercises ?? (Array.isArray(data) ? data : []);
  },

  getExerciseFilterOptions: async () => {
    const { data } = await api.get("/exercises/filter-options");
    return data;
  },

  // Roadmap P1.5 "Custom exercises".
  createCustomExercise: async (input: {
    exerciseName: string;
    typeOfActivity: string;
    typeOfEquipment: string;
    bodyPart: string;
    type: string;
    muscleGroupsActivated: string[];
    instructions?: string;
    loggingMode: string;
    confirmCreateAnyway?: boolean;
  }) => {
    const { data } = await api.post("/exercises/custom", input);
    return data as
      | { blocked: false; exercise: any }
      | { blocked: true; candidates: Array<{ id: string; name: string; confidence: number; proposedAction: string }> };
  },

  listMyCustomExercises: async () => {
    const { data } = await api.get("/exercises/custom");
    return data?.exercises ?? [];
  },

  archiveCustomExercise: async (id: string) => {
    const { data } = await api.delete(`/exercises/custom/${id}`);
    return data;
  },

  // Batch lookup by id — used to resolve muscle/equipment metadata for
  // exercises referenced (by exerciseId) from AI-generated plan content,
  // which only ever stores {exerciseId, order, name, sets, reps,
  // restSeconds, note} and never the catalog's own descriptive fields.
  getExercisesByIds: async (ids: string[]) => {
    if (ids.length === 0) return [];
    const { data } = await api.get(`/exercises?ids=${ids.map(encodeURIComponent).join(",")}`);
    return data?.data?.exercises ?? (Array.isArray(data) ? data : []);
  },

  // Gate 6 (exercise/anatomy data-expansion roadmap) — canonical muscle
  // taxonomy (29 entries) for the muscle-map legend, and the real
  // per-exercise primary/secondary mapping. Both unwrapped, matching
  // getExercise's existing single-resource convention (list endpoints
  // wrap in {success,data}, single-resource ones don't — an existing,
  // real inconsistency in the backend, not introduced here).
  getMuscleTaxonomy: async (): Promise<
    Array<{ code: string; nameVi: string; nameEn: string | null; anatomyRegion: string | null }>
  > => {
    const { data } = await api.get("/exercises/muscles");
    return data?.muscles ?? [];
  },

  getExerciseMuscleMap: async (
    exerciseId: string,
  ): Promise<{
    exerciseId: string;
    exerciseName: string;
    mapped: boolean;
    primary: Array<{ code: string; nameVi: string; nameEn: string | null; anatomyRegion: string | null }>;
    secondary: Array<{ code: string; nameVi: string; nameEn: string | null; anatomyRegion: string | null }>;
  }> => {
    const { data } = await api.get(`/exercises/${exerciseId}/muscle-map`);
    return data;
  },

  // Product Completeness pass — Exercise Detail page. Bare single-exercise
  // row (aliases/equipment need their own calls — see impact analysis §6).
  getExercise: async (exerciseId: string) => {
    const { data } = await api.get(`/exercises/${exerciseId}`);
    return data;
  },

  // Product Completeness pass — Muscle Library detail page's "related
  // exercises", correctly sourced from the canonical ExerciseMuscle table
  // (never the legacy muscleGroup filter getExercises() above uses).
  getExercisesByMuscle: async (
    muscleIdOrCode: string,
    params?: { page?: number; limit?: number },
  ): Promise<{
    muscle: { id: string; code: string; nameVi: string; nameEn: string | null; anatomyRegion: string | null };
    exercises: Array<Record<string, any> & { muscleRole: "primary" | "secondary" | null }>;
    pagination: { page: number; limit: number; total: number };
  }> => {
    const qs = new URLSearchParams();
    if (params?.page) qs.set("page", String(params.page));
    if (params?.limit) qs.set("limit", String(params.limit));
    const { data } = await api.get(
      `/exercises/muscles/${encodeURIComponent(muscleIdOrCode)}/exercises${qs.toString() ? `?${qs.toString()}` : ""}`,
    );
    return data;
  },

  getStats: async () => {
    const { data } = await api.get("/stats/workouts");
    return data;
  },

  getSchedules: async (
    limit = 20,
    range?: { startDate?: string; endDate?: string },
  ) => {
    const qs = new URLSearchParams({ limit: String(limit) });
    if (range?.startDate) qs.set("startDate", range.startDate);
    if (range?.endDate) qs.set("endDate", range.endDate);
    const { data } = await api.get(`/workouts/schedules?${qs.toString()}`);
    return data;
  },

  getPRs: async (exerciseId?: string) => {
    const url = exerciseId
      ? `/workouts/prs?exerciseId=${exerciseId}`
      : "/workouts/prs";
    const { data } = await api.get(url);
    return data;
  },

  getSessionSummary: async (workoutId: string): Promise<WorkoutSessionSummary> => {
    const { data } = await api.get(`/workouts/${workoutId}/summary`);
    return data;
  },

  // "Previous performance" reference context (docs/TRAINING_PROGRESSION_ARCHITECTURE.md
  // §3, gap analysis P0 #1) — what the user actually logged last time for
  // this exercise, per set. Never a recommendation — display only.
  getPreviousPerformance: async (
    exerciseId: string,
    excludeWorkoutId?: string,
  ): Promise<PreviousPerformance> => {
    const qs = excludeWorkoutId ? `?excludeWorkoutId=${excludeWorkoutId}` : "";
    const { data } = await api.get(
      `/workouts/exercises/${exerciseId}/previous-performance${qs}`,
    );
    return data;
  },

  // Deterministic per-exercise progression (docs/TRAINING_PROGRESSION_ARCHITECTURE.md).
  // The engine's committed decision — never something the UI/AI may override.
  getExerciseProgression: async (
    exerciseId: string,
    excludeWorkoutId?: string,
  ): Promise<ExerciseProgression> => {
    const qs = excludeWorkoutId ? `?excludeWorkoutId=${excludeWorkoutId}` : "";
    const { data } = await api.get(
      `/workouts/exercises/${exerciseId}/progression${qs}`,
    );
    return data;
  },

  // Roadmap P3.6 "Exercise history detail page" — one aggregated call
  // powering the whole page (charts + PR + recent sessions + progression).
  getExerciseHistory: async (exerciseId: string): Promise<ExerciseHistoryDetail> => {
    const { data } = await api.get(`/workouts/exercises/${exerciseId}/history`);
    return data;
  },

  /**
   * Add one ad-hoc set to a live workout — the "Thêm set" action on the logging screen.
   *
   * NOT a port: `POST /workouts/:id/sets` (fitness-service `workoutController.addSet`) has
   * existed all along, but no client ever wrapped it — web's own service layer has no caller
   * either, which is why its logging screen cannot add a set outside the prescribed skeleton.
   * Mobile's design does ask for it, so the wrapper is written here against the endpoint's real
   * contract (see `workout.service.ts#addSet`: rpe 1-10, rir 0-5, setType from SET_TYPES).
   * Backend untouched.
   */
  addSet: async (
    workoutId: string,
    body: {
      exerciseId: string;
      setNumber?: number;
      weight?: number;
      reps?: number;
      rpe?: number;
      rir?: number;
      setType?: string | null;
      tempo?: string | null;
    },
  ) => {
    const { data } = await api.post(`/workouts/${workoutId}/sets`, body);
    return data;
  },

  updateSet: async (
    setId: string,
    patch: {
      reps?: number;
      weight?: number;
      rpe?: number;
      // Roadmap P1.1 "true set-by-set table UI" — the backend's
      // updateWorkoutSetSchema already accepted every one of these; this
      // type just never declared them for a caller to use.
      rir?: number;
      bodyWeightAtSetKg?: number | null;
      durationSeconds?: number | null;
      distanceMeters?: number | null;
      setType?: string | null;
      tempo?: string | null;
      segments?: Array<{
        segmentNumber: number;
        technique: "DROP_SET" | "REST_PAUSE";
        reps: number;
        weight?: number | null;
        rpe?: number | null;
        rir?: number | null;
        restBeforeSeconds?: number | null;
        notes?: string | null;
      }>;
      completed?: boolean;
    },
  ) => {
    const { data } = await api.patch(`/workouts/sets/${setId}`, patch);
    return data;
  },

  // Controller returns { success: true, data: { program: {...} | null } }
  getCurrentProgram: async () => {
    const { data } = await api.get("/workouts/programs/current");
    return data?.data?.program ?? null;
  },

  updateProgram: async (id: string, patch: any) => {
    const { data } = await api.patch(`/workouts/programs/${id}`, patch);
    return data;
  },

  deleteProgram: async (id: string) => {
    const { data } = await api.delete(`/workouts/programs/${id}`);
    return data;
  },

  updateProgramDay: async (id: string, patch: any) => {
    const { data } = await api.patch(`/workouts/program-days/${id}`, patch);
    return data;
  },

  updateProgramExercise: async (id: string, patch: any) => {
    const { data } = await api.patch(
      `/workouts/program-exercises/${id}`,
      patch,
    );
    return data;
  },

  deleteProgramExercise: async (id: string) => {
    const { data } = await api.delete(`/workouts/program-exercises/${id}`);
    return data;
  },

  // Roadmap P1.3 "Superset / exercise grouping".
  createExerciseGroup: async (
    programDayId: string,
    programExerciseIds: string[],
    type: "SUPERSET" | "TRISET" | "CIRCUIT",
    restBetweenExercisesSeconds?: number,
    restAfterRoundSeconds?: number,
  ) => {
    const { data } = await api.post(`/workouts/program-days/${programDayId}/exercise-groups`, {
      programExerciseIds,
      type,
      restBetweenExercisesSeconds,
      restAfterRoundSeconds,
    });
    return data;
  },

  updateExerciseGroup: async (
    id: string,
    patch: { type?: string; restBetweenExercisesSeconds?: number | null; restAfterRoundSeconds?: number | null },
  ) => {
    const { data } = await api.patch(`/workouts/exercise-groups/${id}`, patch);
    return data;
  },

  ungroupExercises: async (id: string) => {
    const { data } = await api.delete(`/workouts/exercise-groups/${id}`);
    return data;
  },

  deleteSchedule: async (id: string) => {
    const { data } = await api.delete(`/workouts/schedules/${id}`);
    return data;
  },

  skipSchedule: async (id: string, notes?: string) => {
    const { data } = await api.post(`/workouts/schedules/${id}/skip`, notes ? { notes } : {});
    return data?.data ?? data;
  },

  cancelSchedule: async (id: string, reason: string) => {
    const { data } = await api.post(`/workouts/schedules/${id}/cancel`, { reason });
    return data?.data ?? data;
  },

  // Roadmap P1.2 "Reschedule workout" — moves the same session to a new
  // date. newDate is a YYYY-MM-DD string.
  rescheduleSchedule: async (id: string, newDate: string, reason?: string) => {
    const { data } = await api.post(`/workouts/schedules/${id}/reschedule`, {
      newDate,
      reason,
    });
    return data?.data ?? data;
  },

  createSchedule: async (input: {
    date: string;
    programDayId: string;
    notes?: string;
  }) => {
    const { data } = await api.post("/workouts/schedules", input);
    // Controller returns { success: true, data: { alreadyExists, schedule } }
    return data?.data ?? data;
  },

  startSchedule: async (id: string, input?: { repeat?: boolean }) => {
    const { data } = await api.post(
      `/workouts/schedules/${id}/start`,
      input || {},
    );
    return data?.data ?? data;
  },

  completeScheduleExercise: async (
    scheduleId: string,
    programExerciseId: string,
    // Hardening pass §3 — what was ACTUALLY performed (weight/reps/RPE/RIR,
    // and a session-only exercise swap's replacement id + note). Optional
    // and backward compatible: omitting it falls back to the plan's
    // prescribed values, matching the old no-body behavior exactly.
    performed?: {
      exerciseId?: string;
      weight?: number;
      reps?: number;
      bodyWeightAtSetKg?: number;
      durationSeconds?: number;
      distanceMeters?: number;
      rpe?: number;
      rir?: number;
      notes?: string;
    },
  ): Promise<WorkoutExerciseCompletionResponse> => {
    const { data } = await api.post(
      `/workouts/schedules/${scheduleId}/exercises/${programExerciseId}/complete`,
      performed ?? {},
    );
    return data?.data ?? data;
  },

  // Roadmap P1.6 "undo last set" — sibling of completeScheduleExercise
  // above. No body: this only ever flips the named exercise's completion
  // flag back off.
  undoCompleteScheduleExercise: async (
    scheduleId: string,
    programExerciseId: string,
  ): Promise<WorkoutExerciseCompletionResponse> => {
    const { data } = await api.post(
      `/workouts/schedules/${scheduleId}/exercises/${programExerciseId}/undo-complete`,
      {},
    );
    return data?.data ?? data;
  },

  createManualProgram: async (input: {
    name: string;
    goal?: string | null;
    durationWeeks: number;
    daysPerWeek: number;
    startDate: string;
    repeatWeeks?: number;
    selectedWeekdays: number[];
    replaceExisting?: boolean;
    days: Array<{
      dayNumber: number;
      title: string;
      description?: string | null;
      exercises: Array<{
        exerciseId: string;
        order?: number;
        sets?: number;
        reps?: number;
        restSeconds?: number;
        notes?: string | null;
        setPrescriptions?: WorkoutSetPrescriptionInput[];
      }>;
    }>;
  }) => {
    const { data } = await api.post("/workouts/programs/manual", input);
    return data?.data ?? data;
  },

  addProgramExercise: async (
    programDayId: string,
    exercise: {
      exerciseId: string;
      order?: number;
      sets?: number;
      reps?: number;
      restSeconds?: number;
      notes?: string | null;
      setPrescriptions?: WorkoutSetPrescriptionInput[];
    },
  ) => {
    const { data } = await api.post(
      `/workouts/program-days/${programDayId}/exercises`,
      exercise,
    );
    return data;
  },

  // Archive (soft-delete) the current program
  archiveProgram: async (id: string) => {
    const { data } = await api.delete(`/workouts/programs/${id}`);
    return data;
  },
};

// Widened (Phase 7 unification) — completeCycle() now writes the same
// 6-state decision as evaluate() for any cycle with sufficient data (only
// the INSUFFICIENT_DATA / legacy NEW_PLAN values are exclusively-legacy
// today). PROGRESS/DELOAD/REBUILD/ADJUST/KEEP overlap with AdaptiveCycleDecision
// below by design — same underlying CycleDecision engine enum.
export type CycleDecision = "KEEP" | "ADJUST" | "NEW_PLAN" | "INSUFFICIENT_DATA" | "PROGRESS" | "DELOAD" | "REBUILD";
export type OverallTrend = "PROGRESSING" | "PLATEAU" | "DECLINING";

export interface CycleAlert {
  code: string;
  severity: "info" | "warning";
  message: string;
  createdAt: string;
}

export interface CycleAdherence {
  completed: number;
  total: number;
  /** null when there were no scheduled sessions to judge against — never a
   * substitute for 0% (no data mistaken for failure) or 100% (no data
   * mistaken for perfect adherence). */
  percent: number | null;
}

export interface CycleVolumeWeek {
  week: number;
  totalVolumeKg: number;
  byMuscleGroup: Record<string, number>;
}

export interface CycleProgressSignals {
  overallTrend: OverallTrend;
  deltaSMM: number | null;
  deltaPBF: number | null;
  volumeChangePct: number | null;
  newPRs: string[];
  adherencePct: number | null;
  rpeTrend: "stable" | "increasing" | "decreasing";
  laggingMuscleGroups: string[];
}

export interface CycleSummary {
  adherence: CycleAdherence;
  volumeByWeek: CycleVolumeWeek[];
  volumeChangePct: number | null;
  e1rmTrend: Array<{ exerciseName: string; weeklyTop: Array<{ week: number; e1rm: number }> }>;
  rpeTrend: { weeklyAvg: number[]; trend: "stable" | "increasing" | "decreasing" };
  newPRs: string[];
  inBodySeries: Array<{ id: string; date: string; weight: number; bodyFatPct?: number | null; muscleMass: number }>;
  alerts: CycleAlert[];
  computedAt: string;
  progressSignals?: CycleProgressSignals;
  closedAt?: string;
}

export interface CycleReportSessionDetail {
  date: string;
  completedExercises: number | null;
  totalExercises: number | null;
  readinessScore: number | null;
  sessionRpe: number | null;
  painScore: number | null;
  notes: string | null;
}

// Roadmap P3.4 "Training consistency and adherence"
// (docs/features/TRAINING_CONSISTENCY_ADHERENCE_IMPACT_ANALYSIS.md).
export interface CycleAdherenceBreakdown {
  completed: number;
  partial: number;
  missed: number;
  rescheduled: number;
  planned: number;
  adherencePct: number | null;
}

export interface CycleReport {
  cycle: TrainingCycle;
  window: { startDate: string; endDate: string };
  workouts: {
    totalScheduled: number;
    completed: number;
    missed: number;
    upcoming: number;
    completionRate: number;
    missedSessions: Array<{ date: string }>;
    sessionDetails: CycleReportSessionDetail[];
    highPainSessions: CycleReportSessionDetail[];
    breakdown: CycleAdherenceBreakdown;
    rescheduledSessions: Array<{ from: string; to: string; status: string }>;
  };
  trainingLoad: {
    hasData: boolean;
    weeklyLoad: Array<{ week: number; totalLoad: number; monotony: number | null; strain: number | null }>;
    monotonyThreshold: number;
  };
  nutrition: {
    daysLogged: number;
    totalDaysInWindow: number;
    avgProtein: number | null;
    targetProtein: number | null;
    proteinAdherencePct: number | null;
    proteinPerKgBodyWeight: number | null;
    proteinEvidenceRangeGPerKg: { min: number; max: number };
    avgCalories: number | null;
    targetCalories: number | null;
    caloriesAdherencePct: number | null;
    avgCarbs: number | null;
    targetCarbs: number | null;
    avgFat: number | null;
    targetFat: number | null;
    completedMeals: number;
    partialMeals: number;
    skippedMeals: number;
  };
  bodyComposition: CycleSummary["inBodySeries"];
  volumeWeekOverWeekPct: Array<{ week: number; changePct: number | null }>;
  progressSignals: CycleProgressSignals | null;
  alerts: CycleAlert[];
  newPRs: string[];
  flags: string[];
  plannedVsActual: {
    byExercise: Array<{
      exerciseId: string;
      exerciseName: string;
      loggingMode: string;
      sessionsPlanned: number;
      plannedVolumeKg: number | null;
      actualVolumeKg: number | null;
      plannedReps: number | null;
      actualReps: number | null;
      plannedDurationSeconds: number | null;
      actualDurationSeconds: number | null;
      actualDistanceMeters: number | null;
    }>;
    totals: {
      totalPlannedVolumeKg: number | null;
      totalActualVolumeKg: number | null;
      volumeAdherencePct: number | null;
      totalPlannedReps: number | null;
      totalActualReps: number | null;
      totalPlannedDurationSeconds: number | null;
      totalActualDurationSeconds: number | null;
      totalActualDistanceMeters: number | null;
    };
  };
}

export interface CycleAnalysisDetails {
  cycleReview: {
    bodyCompositionTrend: string;
    trainingNote: string;
    laggingMuscleGroups: string[];
    confidence: "high" | "low";
  };
  keepDetails: { overloadIncreasePct: number; calorieDelta: number; notes: string } | null;
  adjustDetails: {
    pumpSetTargets: string[];
    maxPumpSessionsPerWeek: number;
    exerciseSwaps: unknown[];
    calorieDeltaPct: number;
    notes: string;
  } | null;
  newPlanDraft: {
    goal: string;
    durationDays: number;
    daysPerWeek: number;
    splitSuggestion: string;
    deloadWeekFirst: boolean;
    notes: string;
  } | null;
  mealPlanDraft: {
    estimatedTDEE: number;
    calorieTarget: number;
    macros: { proteinG: number; carbG: number; fatG: number };
    notes: string;
  } | null;
  aiFallback?: boolean;
}

export interface TrainingCycle {
  id: string;
  userId: string;
  planId: string | null;
  cycleIndex: number;
  startDate: string;
  endDate: string;
  durationDays: number;
  goal: string | null;
  status: "DRAFT" | "ACTIVE" | "COMPLETED" | "ANALYZED" | "CANCELLED";
  startInbodyId: string | null;
  endInbodyId: string | null;
  summary: CycleSummary | null;
  lowConfidence: boolean;
  decision: CycleDecision | null;
  aiAnalysis: CycleAnalysisDetails | null;
  nextPlanId: string | null;
  name: string | null;
  actualEndDate: string | null;
  baselineMetrics: Record<string, unknown> | null;
  targetMetrics: Record<string, unknown> | null;
  configuration: Record<string, unknown> | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

// ── Adaptive Training Cycle Evaluation ────────────────────────────────────

export type AdaptiveCycleDecision = "KEEP" | "PROGRESS" | "ADJUST" | "DELOAD" | "REBUILD" | "INSUFFICIENT_DATA";

export interface CycleFieldTrend {
  direction: "up" | "flat" | "down";
  changePerWeek: number | null;
  dataPoints: number;
}

export interface CycleSafetyFlag {
  code: string;
  severity: "warning" | "critical";
  message: string;
}

export interface CycleProposedChange {
  type: "VOLUME" | "LOAD" | "REPS" | "EXERCISE" | "FREQUENCY" | "DELOAD";
  target: string;
  currentValue: string;
  proposedValue: string;
  reason: string;
}

export interface CycleMetrics {
  adherenceRate: number;
  completionRate: number;
  /** false when there were zero scheduled sessions at all — must render as
   * "no data" rather than "0%" (see CycleProgressSection). */
  hasScheduledSessions: boolean;
  workoutsPerWeek: number;
  weeklyVolumeByMuscleGroup: CycleVolumeWeek[];
  volumeTrendPercent: number | null;
  exerciseProgression: Array<{ exerciseName: string; firstWeekE1rm: number; lastWeekE1rm: number; changePct: number | null; isPriority: boolean }>;
  estimated1RmTrend: Array<{ exerciseName: string; weeklyTop: Array<{ week: number; e1rm: number }> }>;
  strengthProgressScore: number | null;
  performanceConsistencyScore: number | null;
  averageSessionRpe: number | null;
  rpeTrend: "stable" | "increasing" | "decreasing";
  averageRir: number | null;
  painTrend: CycleFieldTrend | null;
  averagePainScore: number | null;
  fatigueScore: number | null;
  recoveryScore: number | null;
  bodyWeightTrend: CycleFieldTrend | null;
  skeletalMuscleTrend: CycleFieldTrend | null;
  bodyFatTrend: CycleFieldTrend | null;
  goalProgressScore: number | null;
  dataCompletenessScore: number;
  dataQualityScore: number;
  newPRs: string[];
  inBodyQuality: {
    recordCount: number;
    comparableRecordCount: number;
    hasSufficientData: boolean;
    qualityFlags: string[];
  };
}

export interface CycleAssessment {
  id: string;
  cycleId: string;
  assessmentVersion: number;
  status: "PENDING" | "COMPLETED" | "FAILED";
  decision: AdaptiveCycleDecision | null;
  confidenceScore: number | null;
  dataQualityScore: number | null;
  computedMetrics: CycleMetrics | null;
  reasonCodes: string[] | null;
  conflictingSignals: string[] | null;
  safetyFlags: CycleSafetyFlag[] | null;
  recommendedActionScope: "none" | "minor_adjustment" | "deload" | "full_rebuild" | null;
  aiSummary: string | null;
  proposedChanges: CycleProposedChange[] | null;
  userDecision: "PENDING" | "ACCEPTED" | "REJECTED";
  reviewedAt: string | null;
  createdAt: string;
  // Phase 2 — Adaptive Nutrition Decision Engine, an independent decision
  // space/lifecycle evaluated at the same touchpoint (see
  // docs/body-state-and-adaptive-planning.md).
  nutritionDecision: "KEEP_PLAN" | "PROPOSE_ADJUSTMENT" | "PROPOSE_DIET_BREAK" | "REQUEST_MORE_DATA" | "EARLY_REVIEW" | "ESCALATE" | null;
  nutritionConfidence: "LOW" | "MEDIUM" | "HIGH" | null;
  nutritionSignals: Record<string, unknown> | null;
  nutritionProposedChanges: { calories?: number; protein?: number; carbs?: number; fat?: number } | null;
  nutritionReasonCodes: string[] | null;
  nutritionEvidenceIds: string[] | null;
  nutritionRequiresConfirmation: boolean;
  nutritionUserDecision: "PENDING" | "ACCEPTED" | "REJECTED";
  nutritionReviewedAt: string | null;
  appliedNutritionGoalId: string | null;
  nutritionAiHeadline: string | null;
  nutritionAiExplanation: string | null;
}

export const trainingCycleService = {
  start: async (params?: { planId?: string; startDate?: string; durationDays?: number }) => {
    const { data } = await api.post<TrainingCycle>(
      "/training-cycles",
      params ?? {},
    );
    return data;
  },

  getActive: async () => {
    const { data } = await api.get<{
      cycle: TrainingCycle;
      summary: CycleSummary;
    }>("/training-cycles/active");
    return data;
  },

  complete: async (id: string, endInbodyId?: string) => {
    // Closing a cycle now runs the same synchronous Adaptive Decision
    // Engine + LLM explanation call as evaluate() below (Phase 7
    // unification — completeCycle() no longer fires the old analysis
    // off in the background). Needs the same 120s override for the same
    // reason: the shared `api` instance's flat 10s default would abort
    // this call client-side before the server-side LLM round-trip finishes.
    const { data } = await api.post<TrainingCycle>(
      `/training-cycles/${id}/complete`,
      endInbodyId ? { endInbodyId } : {},
      { timeout: 120000 },
    );
    return data;
  },

  /** Explicit abandonment — distinct from complete(): never evaluated,
   * never calls the AI, regardless of how much data exists. */
  cancel: async (id: string) => {
    const { data } = await api.post<TrainingCycle>(`/training-cycles/${id}/cancel`, {});
    return data;
  },

  approve: async (id: string, nextPlanId: string) => {
    const { data } = await api.post<TrainingCycle>(
      `/training-cycles/${id}/approve`,
      { nextPlanId },
    );
    return data;
  },

  get: async (id: string) => {
    const { data } = await api.get<TrainingCycle>(`/training-cycles/${id}`);
    return data;
  },

  list: async (limit = 20) => {
    const { data } = await api.get<{ cycles: TrainingCycle[] }>(
      `/training-cycles?limit=${limit}`,
    );
    return data.cycles;
  },

  // ── Adaptive Training Cycle Evaluation additions ────────────────────────

  update: async (id: string, updates: { name?: string; targetMetrics?: Record<string, unknown>; configuration?: Record<string, unknown> }) => {
    const { data } = await api.patch<TrainingCycle>(`/training-cycles/${id}`, updates);
    return data;
  },

  startDraft: async (id: string) => {
    const { data } = await api.post<TrainingCycle>(`/training-cycles/${id}/start`, {});
    return data;
  },

  getProgress: async (id: string) => {
    const { data } = await api.get<{ cycle: TrainingCycle; metrics: CycleMetrics; computedAt: string }>(
      `/training-cycles/${id}/progress`,
    );
    return data;
  },

  evaluate: async (id: string) => {
    // The real LLM round-trip inside POST /evaluate is synchronous
    // server-side (not fire-and-forget like legacy /complete) and has taken
    // 5-90s in live testing — the shared `api` instance's flat 10s default
    // timeout previously aborted this call client-side well before the
    // server finished, surfacing a false "Không thể đánh giá chu kỳ" error
    // toast even though the assessment went on to complete successfully in
    // the DB moments later (the exact "button flips back with no clear
    // success/failure" symptom from the bug report). Matches the same
    // 120s override already used for other LLM-heavy calls (coachService.chat).
    const { data } = await api.post<CycleAssessment>(`/training-cycles/${id}/evaluate`, {}, { timeout: 120000 });
    return data;
  },

  listAssessments: async (id: string, page = 1, limit = 20) => {
    const { data } = await api.get<{ assessments: CycleAssessment[]; total: number; page: number; limit: number }>(
      `/training-cycles/${id}/assessments?page=${page}&limit=${limit}`,
    );
    return data;
  },

  getLatestAssessment: async (id: string) => {
    const { data } = await api.get<CycleAssessment>(`/training-cycles/${id}/assessments/latest`);
    return data;
  },

  // 14B.1 (web TrainingCyclePage) — "how close am I to the next diet-break proposal", shown while
  // nothing is proposed yet.
  getDietBreakStatus: async (id: string) => {
    const { data } = await api.get<{
      applicable: boolean;
      weeksSinceDeficitPhaseStarted: number | null;
      thresholdWeeks: number;
      weeksRemaining: number | null;
      eligible: boolean;
    }>(`/training-cycles/${id}/diet-break-status`);
    return data;
  },

  acceptRecommendation: async (id: string, assessmentId?: string) => {
    const { data } = await api.post<CycleAssessment>(
      `/training-cycles/${id}/recommendation/accept`,
      assessmentId ? { assessmentId } : {},
    );
    return data;
  },

  rejectRecommendation: async (id: string, assessmentId?: string) => {
    const { data } = await api.post<CycleAssessment>(
      `/training-cycles/${id}/recommendation/reject`,
      assessmentId ? { assessmentId } : {},
    );
    return data;
  },

  // Phase 2 — independent from the training accept/reject above.
  acceptNutritionRecommendation: async (id: string, assessmentId?: string) => {
    const { data } = await api.post<CycleAssessment>(
      `/training-cycles/${id}/nutrition-recommendation/accept`,
      assessmentId ? { assessmentId } : {},
    );
    return data;
  },

  rejectNutritionRecommendation: async (id: string, assessmentId?: string) => {
    const { data } = await api.post<CycleAssessment>(
      `/training-cycles/${id}/nutrition-recommendation/reject`,
      assessmentId ? { assessmentId } : {},
    );
    return data;
  },

  linkInBodyEntry: async (id: string, inbodyEntryId: string) => {
    const { data } = await api.post(`/training-cycles/${id}/inbody-links`, { inbodyEntryId });
    return data;
  },

  remove: async (id: string) => {
    const { data } = await api.delete<{ cycleId: string; archived: boolean; archivedAt: string }>(
      `/training-cycles/${id}`,
    );
    return data;
  },

  getReport: async (id: string) => {
    const { data } = await api.get<CycleReport>(`/training-cycles/${id}/report`);
    return data;
  },

  submitSessionFeedback: async (
    cycleId: string,
    scheduleId: string,
    input: { readinessScore?: number; sessionRpe?: number; painScore?: number; notes?: string },
  ) => {
    const { data } = await api.post(`/training-cycles/${cycleId}/sessions/${scheduleId}/feedback`, input);
    return data;
  },

  // Phase 3 of docs/SESSION_FEEDBACK_AND_PT_PLAN_AUDIT.md — deterministic
  // (no-AI) aggregate stats over every session-feedback row in the cycle.
  getSessionFeedbackSummary: async (id: string) => {
    const { data } = await api.get<CycleFeedbackSummary>(`/training-cycles/${id}/session-feedback-summary`);
    return data;
  },
};

// Ported verbatim from web's api.ts for Phase 8 / WB-11 (mobile FitnessRoadmap journey + guided
// wizard). Data layer only — the server owns every rule; see fitness-service's roadmap routes.
// ── FitnessRoadmap + RoadmapPhase (long-horizon journey orchestration on
// top of TrainingCycle — see docs/fitness-roadmap-phase-integration-plan.md
// and docs/FITNESS_ROADMAP_REBUILD_DESIGN.md /
// docs/FITNESS_ROADMAP_AI_DRAFT_DESIGN.md). Orchestration metadata only —
// calories/macros/workout content stay on NutritionGoal/WorkoutProgram,
// never duplicated here. ─────────────────────────────────────────────────

export type FitnessRoadmapStatus = "DRAFT" | "ACTIVE" | "COMPLETED" | "CANCELLED" | "ARCHIVED";
export type RoadmapCreatorRole = "CLIENT" | "PT" | "AI" | "SYSTEM";
export type RoadmapPhaseType =
  | "FAT_LOSS"
  | "DIET_BREAK"
  | "MAINTENANCE"
  | "LEAN_GAIN"
  | "MINI_CUT"
  | "RECOMPOSITION"
  | "PERFORMANCE"
  | "RECOVERY";
export type RoadmapPhaseStatus = "PLANNED" | "ACTIVE" | "COMPLETED" | "CANCELLED" | "SKIPPED";

export interface FitnessRoadmap {
  id: string;
  userId: string;
  name: string;
  goalType: string;
  status: FitnessRoadmapStatus;
  plannedStartAt: string;
  plannedEndAt: string | null;
  actualStartAt: string | null;
  actualEndAt: string | null;
  createdByUserId: string | null;
  createdByRole: RoadmapCreatorRole;
  sourceAssessmentId: string | null;
  targetMetrics: Record<string, unknown> | null;
  configuration: Record<string, unknown> | null;
  version: number;
  previousRoadmapId: string | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RoadmapPhaseObjective {
  maxCycles?: number;
  completed?: boolean;
}

export interface RoadmapPhaseWithCycles {
  id: string;
  roadmapId: string;
  phaseIndex: number;
  name: string;
  phaseType: RoadmapPhaseType;
  status: RoadmapPhaseStatus;
  plannedStartAt: string;
  plannedEndAt: string;
  actualStartAt: string | null;
  actualEndAt: string | null;
  objective: RoadmapPhaseObjective | null;
  constraints: Record<string, unknown> | null;
  transitionRules: { completeOnPlannedEndDate?: boolean; allowDeloadCycle?: boolean } | null;
  trainingCycles: Array<
    TrainingCycle & {
      latestAssessment: CycleAssessment | null;
      schedules: Array<{ id: string; status: string; date: string; programDay: { id: string; title: string; program: { id: string; name: string; status: string } } | null }>;
      nutritionGoals: Array<{ id: string; status: string; calories: number; protein: number; carbs: number; fat: number; validFrom: string }>;
      nutritionPrograms: Array<{ id: string; name: string; status: string }>;
    }
  >;
  progress: { plannedCycleCount: number; cycleCount: number; completedCycleCount: number };
}

// Gymini Adaptive Roadmap Production Closure (Gap C, design doc §8/§9) —
// only populated when roadmap.status === "COMPLETED". Every field is
// null when the underlying data doesn't exist (no original snapshot,
// no real final measurement) — never fabricated.
export interface RoadmapFinalSummary {
  startWeightKg: number | null;
  startBodyFatPct: number | null;
  originalProjectedEndWeightKg: number | null;
  originalProjectedEndBodyFatPct: number | null;
  actualFinalWeightKg: number | null;
  actualFinalBodyFatPct: number | null;
  actualMeasuredAt: string | null;
  totalWeeks: number | null;
  completedPhaseCount: number;
  totalPhaseCount: number;
  cycleCount: number;
  rebuildCount: number;
}

export interface RoadmapTrainingReadiness {
  status: "READY" | "NEEDS_GENERATION";
  lastAssessmentDecision: string | null;
  canReuseLastProgram: boolean;
}

export interface RoadmapNutritionReadiness {
  status: "READY" | "NEEDS_GENERATION";
}

export interface FitnessRoadmapProjection {
  roadmap: FitnessRoadmap;
  phases: RoadmapPhaseWithCycles[];
  activePhase: RoadmapPhaseWithCycles | null;
  activeCycle: RoadmapPhaseWithCycles["trainingCycles"][number] | null;
  pendingRebuild: { assessmentId: string; cycleId: string; phaseId: string } | null;
  finalSummary: RoadmapFinalSummary | null;
  trainingReadiness: RoadmapTrainingReadiness | null;
  nutritionReadiness: RoadmapNutritionReadiness | null;
}

export interface CreateRoadmapPhaseInput {
  phaseIndex: number;
  name: string;
  phaseType: RoadmapPhaseType;
  plannedStartAt: string;
  plannedEndAt: string;
  objective?: RoadmapPhaseObjective;
  constraints?: Record<string, unknown>;
  transitionRules?: { completeOnPlannedEndDate?: boolean; allowDeloadCycle?: boolean };
}

export interface RoadmapRebuildProposal {
  assessmentId: string;
  cycleId: string;
  currentPhaseId: string;
  proposedPhases: Array<{
    name: string;
    phaseType: RoadmapPhaseType;
    plannedStartAt: string;
    plannedEndAt: string;
    objective?: RoadmapPhaseObjective;
  }>;
}

export interface RoadmapAiDraft {
  goalType: string;
  plannedStartAt: string;
  summary: string;
  reasoningSummary: string;
  confidence: number;
  warnings: string[];
  assumptions: string[];
  phases: Array<{
    phaseIndex: number;
    name: string;
    phaseType: RoadmapPhaseType;
    plannedStartAt: string;
    plannedEndAt: string;
    objective?: RoadmapPhaseObjective;
  }>;
}

// Gymini Guided Roadmap Creation (design doc §15) — POST /fitness-roadmaps/diagnosis
// request/response shapes. Read-only: mirrors fitness-diagnosis.engine.ts's
// output exactly, never a second source of truth.
export interface FitnessDiagnosisInput {
  weightKg?: number;
  heightCm?: number;
  age?: number;
  gender?: "MALE" | "FEMALE" | "OTHER";
  bodyFatPct?: number;
  bodyFatMethod?: "manual" | "visual_reference" | "inbody";
  activityLevel?: "SEDENTARY" | "LIGHTLY_ACTIVE" | "MODERATELY_ACTIVE" | "VERY_ACTIVE" | "EXTREMELY_ACTIVE";
  trainingDaysPerWeek?: number;
  dailyGoalSteps?: number;
  goal?: "WEIGHT_LOSS" | "MUSCLE_GAIN" | "MAINTENANCE" | "ATHLETIC_PERFORMANCE";
  targetWeightKg?: number;
  targetBodyFatPercent?: number;
  timeframeWeeks?: number;
}

export interface FitnessDiagnosisResult {
  current: {
    weightKg: number | null;
    heightCm: number | null;
    age: number | null;
    gender: string | null;
    activityLevel: string | null;
    experienceLevel: string | null;
    bodyFatPct: number | null;
    bodyFatMethod: string | null;
    ffmi: { fatFreeMassKg: number; ffmi: number; normalizedFfmi: number } | null;
  };
  target: {
    weightKg: number | null;
    bodyFatPct: number | null;
    timeframeWeeks: number | null;
    ffmi: { fatFreeMassKg: number; ffmi: number; normalizedFfmi: number } | null;
  };
  energyBreakdown: {
    bmr: number;
    bmrFormula: "inbody_measured" | "mifflin_st_jeor";
    tdee: number;
    components: Array<{ label: string; kcal: number; estimated: boolean }>;
  } | null;
  dataCompleteness: {
    weight: boolean;
    height: boolean;
    age: boolean;
    gender: boolean;
    activityLevel: boolean;
    bodyFatPct: boolean;
  };
  safety: { safetyScreeningStatus: string; professionalReviewRequired: boolean };
  targetRealism: { warnings: string[]; suggestedMinTimeframeWeeks: number | null };
  reasoning: string;
}

// Gymini Roadmap Projection & Strategy Report Hardening (design doc §13)
// — POST /fitness-roadmaps/projection request/response shapes. Read-only:
// mirrors fitness-roadmap-forecast.engine.ts's output exactly, never a
// second source of truth. Every field is named `projected*`/`estimated*`
// so it can never be confused with a real TrainingCycle/NutritionGoal/
// InBody value.
export interface RoadmapPhaseForecastPhaseInput {
  phaseIndex: number;
  phaseType: RoadmapPhaseType;
  name: string;
  plannedStartAt: string;
  plannedEndAt: string;
}

export interface RoadmapPhaseForecastInput {
  weightKg?: number;
  heightCm?: number;
  age?: number;
  gender?: "MALE" | "FEMALE" | "OTHER";
  bodyFatPct?: number;
  bodyFatMethod?: "manual" | "visual_reference" | "inbody";
  activityLevel?: "SEDENTARY" | "LIGHTLY_ACTIVE" | "MODERATELY_ACTIVE" | "VERY_ACTIVE" | "EXTREMELY_ACTIVE";
  phases: RoadmapPhaseForecastPhaseInput[];
}

export type StrategyBucket = "CUT" | "BUILD" | "STABILIZE";

export interface StrategyGroupResult {
  key: string;
  bucket: StrategyBucket;
  phaseIndexes: number[];
}

// Gymini Adaptive Forecast Reconciliation additions (design doc §7/§8) —
// explicitly a categorical uncertainty band tied to confidence tier, NOT
// a statistical confidence interval (see fitness-roadmap-forecast.engine.ts's
// own computeForecastRange doc comment).
export interface ForecastRange {
  low: number;
  expected: number;
  high: number;
}

export type ForecastConfidenceTier = "HIGH" | "MEDIUM" | "LOW";

export interface ForecastConfidence {
  tier: ForecastConfidenceTier;
  score: number;
  reasonCodes: string[];
}

export interface PhaseForecastResult {
  phaseIndex: number;
  phaseType: RoadmapPhaseType;
  name: string;
  plannedStartAt: string;
  plannedEndAt: string;
  durationWeeks: number;
  projectedStartWeightKg: number;
  projectedEndWeightKg: number;
  projectedStartBodyFatPct: number | null;
  projectedEndBodyFatPct: number | null;
  projectedStartFfmi: { fatFreeMassKg: number; ffmi: number; normalizedFfmi: number } | null;
  projectedEndFfmi: { fatFreeMassKg: number; ffmi: number; normalizedFfmi: number } | null;
  projectedEndWeightRangeKg: ForecastRange;
  projectedEndBodyFatPctRange: ForecastRange | null;
  confidence: ForecastConfidence;
  estimatedStartBmr: number;
  estimatedStartTdee: number;
  estimatedEndBmr: number;
  estimatedEndTdee: number;
  bmrFormula: "inbody_measured" | "mifflin_st_jeor";
  projectedCalories: number;
  projectedDeficitOrSurplusKcal: number;
  projectedDeficitOrSurplusPercent: number | null;
  projectedMacros: { proteinGrams: number; carbGrams: number; fatGrams: number };
  dataCompleteness: { bodyComposition: boolean };
  assumptions: string[];
}

export interface RoadmapPhaseForecastResult {
  strategyGroups: StrategyGroupResult[];
  phaseForecasts: PhaseForecastResult[];
  dataCompleteness: { baseline: boolean; bodyComposition: boolean };
}

// Gymini Adaptive Forecast Reconciliation (design doc §15) —
// GET /fitness-roadmaps/current/forecast response shape. Read-only.
export type ReconciliationStatus = "ON_TRACK" | "AHEAD_OF_FORECAST" | "BEHIND_FORECAST" | "INSUFFICIENT_DATA";

export interface ReconciliationMetricComparison {
  expected: number;
  actual: number;
  delta: number;
}

export interface PhaseReconciliationResult {
  phaseIndex: number;
  weight: ReconciliationMetricComparison | null;
  bodyFat: ReconciliationMetricComparison | null;
  adherenceRate: number | null;
  strengthProgressScore: number | null;
  status: ReconciliationStatus;
  reasonCodes: string[];
}

export interface CurrentForecastResult {
  roadmapId: string;
  // The immutable, creation-time baseline — verbatim from
  // configuration.roadmapProjectionSnapshot, never overwritten.
  originalForecast: RoadmapPhaseForecastResult | null;
  // Freshly computed every request from the roadmap's remaining
  // (ACTIVE+PLANNED) phases + the user's LATEST real actual state —
  // never persisted (design doc §6). Null only when the roadmap has zero
  // remaining phases or insufficient baseline data.
  currentForecast: { strategyGroups: StrategyGroupResult[]; phaseForecasts: PhaseForecastResult[] } | null;
  reconciliations: PhaseReconciliationResult[];
  // Deterministic, template-based Vietnamese explanation (never raw AI
  // reasoning) for why the current forecast differs from the original.
  changeReasonCodes: string[];
  changeExplanation: string;
}

export const fitnessRoadmapService = {
  getCurrent: async () => {
    const { data } = await api.get<FitnessRoadmapProjection>("/fitness-roadmaps/current");
    return data;
  },

  // Self-service DRAFT lookup — surfaces a PT-created (or the user's own
  // not-yet-activated) draft that getCurrent (ACTIVE-only) cannot.
  getCurrentDraft: async () => {
    const { data } = await api.get<FitnessRoadmapProjection>("/fitness-roadmaps/draft/current");
    return data;
  },

  getById: async (roadmapId: string) => {
    const { data } = await api.get<FitnessRoadmapProjection>(`/fitness-roadmaps/${roadmapId}`);
    return data;
  },

  create: async (input: {
    name: string;
    goalType: string;
    plannedStartAt: string;
    plannedEndAt?: string;
    idempotencyKey?: string;
    phases?: CreateRoadmapPhaseInput[];
  }) => {
    const { data } = await api.post<FitnessRoadmapProjection>("/fitness-roadmaps", input);
    return data;
  },

  addPhase: async (roadmapId: string, input: CreateRoadmapPhaseInput) => {
    const { data } = await api.post(`/fitness-roadmaps/${roadmapId}/phases`, input);
    return data;
  },

  activate: async (roadmapId: string) => {
    const { data } = await api.post<FitnessRoadmapProjection>(`/fitness-roadmaps/${roadmapId}/activate`, {});
    return data;
  },

  activatePhase: async (roadmapId: string, phaseId: string) => {
    const { data } = await api.post<FitnessRoadmapProjection>(
      `/fitness-roadmaps/${roadmapId}/phases/${phaseId}/activate`,
      {},
    );
    return data;
  },

  advance: async (roadmapId: string) => {
    const { data } = await api.post<FitnessRoadmapProjection>(`/fitness-roadmaps/${roadmapId}/advance`, {});
    return data;
  },

  // Read-only computation, but exposed as POST server-side (no request
  // body needed) — matches the real route exactly.
  previewRebuild: async (roadmapId: string) => {
    const { data } = await api.post<RoadmapRebuildProposal>(`/fitness-roadmaps/${roadmapId}/rebuild/preview`, {});
    return data;
  },

  applyRebuild: async (roadmapId: string, input: { assessmentId: string; phases?: CreateRoadmapPhaseInput[] }) => {
    const { data } = await api.post<FitnessRoadmapProjection>(`/fitness-roadmaps/${roadmapId}/rebuild/apply`, input);
    return data;
  },

  archive: async (roadmapId: string) => {
    const { data } = await api.post<{ roadmapId: string; archived: boolean }>(
      `/fitness-roadmaps/${roadmapId}/archive`,
      {},
    );
    return data;
  },

  // Gymini Guided Roadmap Creation — read-only, zero DB write, zero AI call.
  // Powers Step 2's energy breakdown and Step 4's Fitness Diagnosis screen.
  getDiagnosis: async (input: FitnessDiagnosisInput) => {
    const { data } = await api.post<FitnessDiagnosisResult>("/fitness-roadmaps/diagnosis", input);
    return data;
  },

  // Gymini Roadmap Projection & Strategy Report Hardening — read-only,
  // zero DB write, zero AI call. Powers Step 4's collapsible strategy
  // timeline + per-phase forecast cards.
  getPhaseForecast: async (input: RoadmapPhaseForecastInput) => {
    const { data } = await api.post<RoadmapPhaseForecastResult>("/fitness-roadmaps/projection", input);
    return data;
  },

  // Gymini Adaptive Forecast Reconciliation — read-only, zero DB write.
  // Original forecast (immutable baseline) + freshly-computed current
  // forecast (chained from the user's latest real actual state) +
  // reconciliation for every completed phase.
  getCurrentForecast: async () => {
    const { data } = await api.get<CurrentForecastResult>("/fitness-roadmaps/current/forecast");
    return data;
  },

  generateAiDraft: async (input: {
    goalType: string;
    timeframeWeeks?: number;
    plannedStartAt?: string;
    constraints?: string[];
    goalVisualAttributes?: { muscularity: string | null; relativeLeanness: string | null; focusMuscles: string[] };
    targetWeightKg?: number;
    targetBodyFatPercent?: number;
    trainingDaysPerWeek?: number;
  }) => {
    // Real LLM round-trip (ai-service -> callLlmJson, up to 3 attempts) —
    // the shared `api` instance's flat 10s default timeout was aborting
    // this client-side before the server-side generation finished (found
    // via real browser E2E: request stuck pending, "Lưu bản nháp" never
    // appeared). Same 120s override already used for other LLM-heavy calls
    // (trainingCycleService.evaluate, coachService.chat).
    const { data } = await api.post<RoadmapAiDraft>("/fitness-roadmaps/ai-draft", input, { timeout: 120000 });
    return data;
  },

  acceptAiDraft: async (input: {
    name: string;
    goalType: string;
    plannedStartAt: string;
    sourceAssessmentId?: string;
    phases: CreateRoadmapPhaseInput[];
    configuration?: Record<string, unknown>;
  }) => {
    const { data } = await api.post<FitnessRoadmapProjection>("/fitness-roadmaps/ai-draft/accept", input);
    return data;
  },
};

// Web's services/fitnessAgent.ts — the AI Coach's action API (`ai-service: /ai/agent/*`). Every call
// answers `{ data: AgentReply }`: the session it landed in plus one structured block to render.
// Images go as base64 JSON (JPEG/PNG, max 4 MB — the same cap web checks before upload).
export type ImageChatResult =
  | { type: "EQUIPMENT"; equipmentName: string; targetMuscles: string[]; howToUse: string; safetyNote: string; answer: string }
  | { type: "WORKOUT_SCHEDULE"; summary: string; days: Array<{ label: string; exercises: string[] }>; answer: string }
  | { type: "GENERAL"; answer: string };

export interface AgentChatBlock {
  type:
    | "PT_RECOMMENDATIONS"
    | "PROGRAM_RECOMMENDATIONS"
    | "ACTION_CONFIRMATION"
    | "ACTION_RESULT"
    | "GOAL_ANALYSIS"
    | "IMAGE_CHAT"
    | "SUBSTITUTE_RESULT"
    | "CYCLE_EVALUATION_RESULT"
    | "WORKFLOW_MISSING_DATA"
    | "PROFILE_UPDATE_CONFIRMATION"
    // WB-19 (web eba5a74): draft-only plans the coach generates in chat, saved via the same
    // actionId/confirm() as ACTION_CONFIRMATION, or cancelled server-side via dismiss().
    | "WORKOUT_PLAN_PREVIEW"
    | "NUTRITION_PLAN_PREVIEW";
  recommendationId?: string;
  actionId?: string;
  kind?: string;
  title?: string;
  note?: string | null;
  expiresAt?: string;
  risk?: "LOW" | "MEDIUM" | "HIGH";
  candidates?: any[];
  evidence?: Array<{ id: string; title: string; sourceUrl: string; finding: string; evidenceLevel: string }>;
  warnings?: string[];
  summary?: Record<string, any>;
  attributes?: {
    muscularity?: string | null;
    relativeLeanness?: string | null;
    focusMuscles?: string[];
    confidence?: number;
    usable?: boolean;
    [key: string]: any;
  };
  result?: ImageChatResult;
  message?: string;
  steps?: string[];
  nextUrl?: string;
  goalConfirmed?: boolean;
  status?: string;
  decision?: string | null;
  aiSummary?: string | null;
  userDecision?: string;
  nutritionDecision?: string | null;
  nutritionAiHeadline?: string | null;
  nutritionAiExplanation?: string | null;
  nutritionUserDecision?: string;
  workflowId?: string;
  workflowType?: string;
  // Seen live: known items are { label, value } objects, not strings (see workflowItemText).
  known?: Array<string | { label?: string; value?: unknown }>;
  missing?: Array<string | { label?: string; value?: unknown }>;
  changes?: Array<{ field: string; oldValue: unknown; newValue: unknown }>;
  allowUseOnce?: boolean;
  // WORKOUT_PLAN_PREVIEW
  goal?: string | null;
  daysPerWeek?: number;
  sessionMinutes?: number;
  days?: Array<{
    day: string;
    goal: string;
    firstDate?: string | null;
    exercises: Array<{ name: string; sets: number; reps: string; restSeconds: number }>;
  }>;
  // NUTRITION_PLAN_PREVIEW
  targetNote?: string;
  excludedFoods?: string[];
  softPreferences?: string[];
  mealsPerDay?: number;
  dailyCaloriesTarget?: number;
  proteinTargetGrams?: number;
  carbTargetGrams?: number;
  fatTargetGrams?: number;
  nutritionDays?: Array<{
    dayNumber: number;
    title: string;
    totalCalories: number;
    meals: Array<{
      mealType: string;
      title: string;
      calories: number;
      protein: number;
      carbs: number;
      fat: number;
      items: Array<{ name: string; quantity: number; unit: string; calories: number }>;
    }>;
  }>;
}

export interface AgentReply {
  sessionId: string;
  conversationId: string;
  block: AgentChatBlock;
}

export type AgentImage = { mediaType: "image/jpeg" | "image/png"; base64: string };

async function agentPost(url: string, body: unknown): Promise<AgentReply> {
  const { data } = await api.post(url, body, { timeout: 60000 });
  return data?.data as AgentReply;
}

export const fitnessAgentService = {
  choose: (id: string, candidateId: string, packageId?: string) =>
    agentPost(`/ai/agent/recommendations/${id}/choose`, { candidateId, packageId }),
  confirm: (id: string) => agentPost(`/ai/agent/actions/${id}/confirm`, { confirmed: true }),
  // WB-19 — "Bỏ qua bản này": cancels a workout/nutrition DRAFT server-side (not the same as "Để sau").
  dismiss: (id: string) => agentPost(`/ai/agent/actions/${id}/dismiss`, {}),
  confirmGoal: (sessionId: string, goal: unknown) => agentPost("/ai/agent/goal/confirm", { sessionId, goal }),
  image: (image: AgentImage, sessionId?: string) => agentPost("/ai/agent/goal-image", { image, sessionId }),
  imageChat: (image: AgentImage, question: string, sessionId?: string) =>
    agentPost("/ai/agent/image-chat", { image, question: question.trim() || undefined, sessionId }),
};

// ── Phase 2/3 of docs/SESSION_FEEDBACK_AND_PT_PLAN_AUDIT.md ────────────────
// Richer session feedback addressed directly by workoutScheduleId (works for
// sessions outside a cycle too), plus the deterministic cycle-level summary.

export type SessionFeedbackDifficulty = "too_easy" | "just_right" | "too_hard";
export type SessionFeedbackEnjoyment = "low" | "medium" | "high";
export type SessionFeedbackWouldRepeat = "yes" | "no" | "unsure";
export type SessionFeedbackPerceivedProgress = "better_than_last_time" | "same" | "worse" | "unsure";
export type ExerciseFeedbackIssueType =
  | "too_heavy"
  | "too_light"
  | "too_many_sets"
  | "too_few_sets"
  | "uncomfortable"
  | "pain"
  | "boring"
  | "liked"
  | "confusing"
  | "equipment_unavailable";
export type SessionSkipReason =
  | "fatigue"
  | "pain"
  | "schedule_conflict"
  | "motivation"
  | "illness"
  | "equipment_unavailable"
  | "too_hard_previous_session"
  | "other";

export interface ExerciseFeedbackItemInput {
  exerciseId: string;
  rating?: number;
  issueType?: ExerciseFeedbackIssueType;
  note?: string;
}

export interface CompletionFeedbackInput {
  readinessScore?: number;
  sessionRpe?: number;
  painScore?: number;
  notes?: string;
  sessionRating?: number;
  difficulty?: SessionFeedbackDifficulty;
  enjoyment?: SessionFeedbackEnjoyment;
  fatigueAfterSession?: number;
  painLocation?: string;
  wouldRepeatSession?: SessionFeedbackWouldRepeat;
  perceivedProgress?: SessionFeedbackPerceivedProgress;
  exerciseFeedback?: ExerciseFeedbackItemInput[];
}

export interface SkipCancelFeedbackInput {
  skipReason: SessionSkipReason;
  notes?: string;
  shouldAdjustPlan?: boolean;
  userAvailableMakeupDay?: string;
}

export interface SessionFeedbackRecord {
  id: string;
  workoutScheduleId: string;
  cycleId: string | null;
  feedbackMissing: boolean;
  readinessScore: number | null;
  sessionRpe: number | null;
  painScore: number | null;
  notes: string | null;
  sessionRating: number | null;
  difficulty: SessionFeedbackDifficulty | null;
  enjoyment: SessionFeedbackEnjoyment | null;
  fatigueAfterSession: number | null;
  painLocation: string | null;
  wouldRepeatSession: SessionFeedbackWouldRepeat | null;
  perceivedProgress: SessionFeedbackPerceivedProgress | null;
  skipReason: SessionSkipReason | null;
  shouldAdjustPlan: boolean | null;
  userAvailableMakeupDay: string | null;
  exerciseFeedback: Array<{ exerciseId: string; rating: number | null; issueType: string | null; note: string | null }>;
  createdAt: string;
  updatedAt: string;
}

export interface CycleFeedbackSummary {
  cycleId: string;
  totalSessions: number;
  completedSessions: number;
  partialSessions: number;
  skippedSessions: number;
  cancelledSessions: number;
  feedbackSubmittedCount: number;
  feedbackMissingCount: number;
  feedbackCompletionRate: number;
  averageSessionRating: number | null;
  averageDifficultyScore: number | null;
  averageEnjoymentScore: number | null;
  averageFatigue: number | null;
  averagePain: number | null;
  mostCommonIssues: Array<{ issueType: string; count: number }>;
  mostLikedExercises: string[];
  mostDislikedExercises: string[];
  exercisesWithPainReports: string[];
  sessionsMarkedTooHard: number;
  sessionsMarkedTooEasy: number;
  sessionsUserWouldNotRepeat: number;
  positiveFeedbackCount: number;
  negativeFeedbackCount: number;
  neutralFeedbackCount: number;
  mixedFeedbackCount: number;
  feedbackSentimentByRules: "positive" | "negative" | "neutral" | "mixed" | "insufficient_feedback";
  dataQualityScore: number;
  safetyFlags: string[];
  equipmentMismatchFlags: string[];
  adherenceRelatedComplaintFlags: string[];
  motivationOrBoredomFlags: string[];
  computedAt: string;
  updatedAt: string;
}

export const sessionFeedbackService = {
  get: async (scheduleId: string) => {
    const { data } = await api.get<{ feedback: SessionFeedbackRecord | null; feedbackMissing: boolean; sessionStatus: string }>(
      `/workouts/schedules/${scheduleId}/feedback`,
    );
    return data;
  },
  submit: async (scheduleId: string, input: CompletionFeedbackInput | SkipCancelFeedbackInput) => {
    const { data } = await api.post<SessionFeedbackRecord>(`/workouts/schedules/${scheduleId}/feedback`, input);
    return data;
  },
  update: async (scheduleId: string, input: CompletionFeedbackInput | SkipCancelFeedbackInput) => {
    const { data } = await api.patch<SessionFeedbackRecord>(`/workouts/schedules/${scheduleId}/feedback`, input);
    return data;
  },
  dismiss: async (scheduleId: string) => {
    const { data } = await api.post<SessionFeedbackRecord>(`/workouts/schedules/${scheduleId}/feedback/dismiss`, {});
    return data;
  },
};

export interface PublishedPlanListing {
  id: string;
  sourcePlanId: string;
  publisherId: string;
  title: string;
  description: string | null;
  goal: string;
  moderationStatus: "DRAFT" | "SUBMITTED" | "APPROVED" | "REJECTED";
  moderationNote: string | null;
  avgRating: number;
  ratingCount: number;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
  // Phase 8 of docs/SESSION_FEEDBACK_AND_PT_PLAN_AUDIT.md — additive.
  version?: number;
  previousVersionId?: string | null;
  changelog?: string | null;
  improvementReason?: string | null;
  approvedBy?: string | null;
  qualityScore?: number | null;
  qualityScoreComputedAt?: string | null;
  // Phase 9 — publisher-qualification gate: true only when the publisher's
  // role (forwarded from the gateway's x-user-role header) was PT at the
  // time this version was published/republished.
  publisherIsVerifiedPt?: boolean;
  packages?: Array<{ id: string; name: string; price: number }>;
}

export interface PlanReview {
  id: string;
  publishedPlanId: string;
  reviewerId: string;
  rating: number;
  comment: string | null;
  createdAt: string;
  // Phase 8 of docs/SESSION_FEEDBACK_AND_PT_PLAN_AUDIT.md — additive.
  goalFit?: number | null;
  difficultyFit?: "too_easy" | "just_right" | "too_hard" | null;
  enjoyment?: number | null;
  clarity?: number | null;
  equipmentFit?: number | null;
  timeFit?: number | null;
  resultsPerception?: "better_than_expected" | "as_expected" | "worse_than_expected" | "too_early_to_tell" | null;
  wouldUseAgain?: boolean | null;
  complaintTags?: string[] | null;
  freeText?: string | null;
}

export const marketplaceService = {
  browse: async (params?: {
    goal?: string;
    sort?: "rating" | "recent" | "quality" | "recommended";
    daysPerWeek?: number;
    durationWeeksMax?: number;
    page?: number;
    limit?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params?.goal) qs.set("goal", params.goal);
    if (params?.sort) qs.set("sort", params.sort);
    if (params?.daysPerWeek) qs.set("daysPerWeek", String(params.daysPerWeek));
    if (params?.durationWeeksMax) qs.set("durationWeeksMax", String(params.durationWeeksMax));
    if (params?.page) qs.set("page", String(params.page));
    if (params?.limit) qs.set("limit", String(params.limit));
    const { data } = await api.get<{
      success: boolean;
      data: {
        items: PublishedPlanListing[];
        total: number;
        page: number;
        limit: number;
      };
    }>(`/marketplace/plans${qs.toString() ? `?${qs.toString()}` : ""}`);
    return data.data;
  },

  getDetail: async (id: string) => {
    const { data } = await api.get<{
      success: boolean;
      data: PublishedPlanListing & {
        reviews: PlanReview[];
        packages: Array<{ id: string; name: string; price: number }>;
        sourcePlan: {
          duration: number;
          daysPerWeek: number;
          plan: {
            weeklySchedule?: Array<{
              day: string;
              goal?: string;
              exercises: Array<{ exerciseId: string; name: string; sets: number; reps: string; restSeconds?: number; note?: string }>;
              cardio?: string;
            }>;
          };
        };
      };
    }>(`/marketplace/plans/${id}`);
    return data.data;
  },

  submitReview: async (
    id: string,
    rating: number,
    comment?: string,
    // Phase 8 of docs/SESSION_FEEDBACK_AND_PT_PLAN_AUDIT.md — all optional.
    dimensions?: {
      goalFit?: number;
      difficultyFit?: "too_easy" | "just_right" | "too_hard";
      enjoyment?: number;
      clarity?: number;
      equipmentFit?: number;
      timeFit?: number;
      resultsPerception?: "better_than_expected" | "as_expected" | "worse_than_expected" | "too_early_to_tell";
      wouldUseAgain?: boolean;
      complaintTags?: string[];
      freeText?: string;
    },
  ) => {
    const { data } = await api.post<{ success: boolean; data: PlanReview }>(
      `/marketplace/plans/${id}/reviews`,
      { rating, comment, ...dimensions },
    );
    return data.data;
  },

  // Phase 8 — versioning
  republish: async (id: string, input: { sourcePlanId?: string; title?: string; description?: string; changelog: string; improvementReason?: string }) => {
    const { data } = await api.post<{ success: boolean; data: PublishedPlanListing }>(`/marketplace/plans/${id}/republish`, input);
    return data.data;
  },
  getVersionHistory: async (id: string) => {
    const { data } = await api.get<{ success: boolean; data: Array<{ id: string; version: number; title: string; moderation_status: string; changelog: string | null; improvement_reason: string | null; created_at: string }> }>(
      `/marketplace/plans/${id}/versions`,
    );
    return data.data;
  },

  // Phase 8 — adopt (closes the "no adopt action" gap)
  adoptPlan: async (
    id: string,
    input: {
      startDate: string;
      repeatWeeks?: number;
      selectedWeekdays: number[];
      replaceExisting?: boolean;
      // Phase 9 — trim/adjust exercises before import instead of always
      // getting a rigid, unchangeable copy. Same day-count as the listing;
      // exerciseIds must already exist in it (trim/adjust only).
      customizedWeeklySchedule?: Array<{
        day: string;
        exercises: Array<{ exerciseId: string; name: string; sets: number; reps: string; restSeconds?: number }>;
      }>;
    },
  ) => {
    const { data } = await api.post(`/marketplace/plans/${id}/adopt`, input);
    return data;
  },

  // Phase 8 — AI improvement suggestions (advisory only, publisher-only)
  generateImprovementSuggestions: async (id: string) => {
    const { data } = await api.post<{
      success: boolean;
      data: { id: string; suggestions: string[]; commonComplaints: Array<{ tag: string; count: number }>; summary: string; basedOnReviewCount: number; qualityScoreSnapshot: number | null };
    }>(`/marketplace/plans/${id}/improvement-suggestions`, {}, { timeout: 90000 });
    return data.data;
  },
  listImprovementSuggestions: async (id: string) => {
    const { data } = await api.get<{
      success: boolean;
      data: Array<{ id: string; suggestions: string[]; commonComplaints: Array<{ tag: string; count: number }>; summary: string; generatedAt: string }>;
    }>(`/marketplace/plans/${id}/improvement-suggestions`);
    return data.data;
  },

  publish: async (sourcePlanId: string, title: string, description?: string) => {
    const { data } = await api.post<{
      success: boolean;
      data: PublishedPlanListing;
    }>("/marketplace/plans", { sourcePlanId, title, description });
    return data.data;
  },

  listMine: async () => {
    const { data } = await api.get<{
      success: boolean;
      data: PublishedPlanListing[];
    }>("/marketplace/plans/mine");
    return data.data;
  },

  withdraw: async (id: string) => {
    await api.delete(`/marketplace/plans/${id}`);
  },

  // ── Admin ──────────────────────────────────────────────────────────────
  adminListForModeration: async (status?: string) => {
    const { data } = await api.get<{
      success: boolean;
      data: Array<
        PublishedPlanListing & {
          sourcePlan: {
            duration: number;
            daysPerWeek: number;
            plan: {
              weeklySchedule?: Array<{
                day: string;
                goal?: string;
                exercises: Array<{ name: string; sets: number; reps: string }>;
                cardio?: string;
              }>;
            };
          };
          moderationAnalyses: Array<{
            id: string;
            computedStats: Record<string, unknown>;
            ruleFlags: string[];
            similarListings: Array<{ publishedPlanId: string; title: string; similarityScore: number }>;
            aiConcerns: string[];
            aiConfidenceScore: number;
            aiRecommendation: "likely_safe" | "needs_review" | "likely_unsafe";
            explanationForAdmin: string;
            usedFallback: boolean;
          }>;
        }
      >;
    }>(`/admin/ai/marketplace/plans${status ? `?status=${status}` : ""}`);
    return data.data;
  },

  adminReviewAction: async (
    id: string,
    action: "APPROVE" | "REJECT",
    note?: string,
  ) => {
    const { data } = await api.post<{
      success: boolean;
      data: PublishedPlanListing;
    }>(`/admin/ai/marketplace/plans/${id}/review/${action}`, { note });
    return data.data;
  },
};

export interface TrainingPackage {
  id: string;
  sellerId: string;
  publishedPlanId: string;
  name: string;
  description: string | null;
  price: number;
  durationWeeks: number | null;
  status: "ACTIVE" | "ARCHIVED";
  createdAt: string;
  updatedAt: string;
  publishedPlan?: {
    title: string;
    goal: string;
    avgRating?: number;
    ratingCount?: number;
    sourcePlanId?: string;
  };
}

export interface TrainingPackagePurchase {
  id: string;
  packageId: string;
  buyerId: string;
  priceAtPurchase: number;
  status: "PENDING" | "PAID" | "FAILED";
  purchasedAt: string | null;
  createdAt: string;
  package?: TrainingPackage;
}

export const trainingPackageService = {
  create: async (params: {
    publishedPlanId: string;
    name: string;
    description?: string;
    price: number;
    durationWeeks?: number;
  }) => {
    const { data } = await api.post<{ success: boolean; data: TrainingPackage }>(
      "/marketplace/packages",
      params,
    );
    return data.data;
  },

  listMine: async () => {
    const { data } = await api.get<{ success: boolean; data: TrainingPackage[] }>(
      "/marketplace/packages/mine",
    );
    return data.data;
  },

  archive: async (id: string) => {
    const { data } = await api.post<{ success: boolean; data: TrainingPackage }>(
      `/marketplace/packages/${id}/archive`,
    );
    return data.data;
  },

  browse: async (page = 1, limit = 20) => {
    const { data } = await api.get<{
      success: boolean;
      data: { items: TrainingPackage[]; total: number; page: number; limit: number };
    }>(`/marketplace/packages?page=${page}&limit=${limit}`);
    return data.data;
  },

  purchase: async (id: string) => {
    const { data } = await api.post<{
      success: boolean;
      data: TrainingPackagePurchase;
    }>(`/marketplace/packages/${id}/purchase`);
    return data.data;
  },

  listMyPurchases: async () => {
    const { data } = await api.get<{
      success: boolean;
      data: TrainingPackagePurchase[];
    }>("/marketplace/packages/purchases/mine");
    return data.data;
  },
};

// ── Marketplace rework — Personalized PT Service ─────────────────────────
// A different PRODUCT from TrainingPackage above (which sells a fixed plan
// unchanged to every buyer): the PT sells personalization capacity, and the
// actual plan is created per-buyer after Intake, via Draft/Revision/Accept.
export type PersonalizedServiceType =
  | "PERSONALIZED_WORKOUT"
  | "PERSONALIZED_NUTRITION"
  | "WORKOUT_AND_NUTRITION"
  | "ONLINE_COACHING";

export type PersonalizedServiceOrderStatus =
  // P0 cluster C2/C3: payment now goes through gateway checkout, same as PT-contract/gym
  // membership — an order exists in this status from the moment checkout starts until the
  // gateway's webhook confirms payment. "PURCHASED" itself is never actually observed by the
  // frontend anymore (activation moves PENDING_PAYMENT straight to INTAKE_PENDING), kept below
  // only because the backend enum still names it.
  | "PENDING_PAYMENT"
  | "PURCHASED"
  | "INTAKE_PENDING"
  | "INTAKE_SUBMITTED"
  | "PT_REVIEWING"
  | "IN_PROGRESS"
  | "DRAFT_DELIVERED"
  | "REVISION_REQUESTED"
  | "REVISION_IN_PROGRESS"
  | "ACCEPTED"
  | "ACTIVE"
  | "COMPLETED"
  | "CANCELLED"
  | "REFUND_REQUESTED"
  | "REFUNDED"
  | "DISPUTED";

export interface PersonalizedServiceSeller {
  userId: string;
  isApprovedPt: boolean;
  isPT: boolean;
  ptApplicationStatus: string | null;
  displayName?: string | null;
  mainSpecialties?: string[];
  yearsOfExperience?: string | null;
  professionalBio?: string | null;
}

export interface PersonalizedService {
  id: string;
  sellerId: string;
  serviceType: PersonalizedServiceType;
  title: string;
  description?: string | null;
  price: number;
  deliverables: string[];
  revisionLimit: number | null;
  initialDeliveryDays: number;
  supportWeeks: number | null;
  targetGoal?: string | null;
  targetLevel?: string | null;
  status: "ACTIVE" | "ARCHIVED";
  createdAt: string;
  updatedAt: string;
  seller?: PersonalizedServiceSeller | null;
}

export interface DraftDay {
  dayNumber: number;
  title: string;
  description?: string | null;
  exercises: Array<{ exerciseId: string; order?: number; sets: number; reps: number; restSeconds: number; notes?: string | null }>;
}
export interface DraftContent {
  name: string;
  goal?: string | null;
  durationWeeks: number;
  daysPerWeek: number;
  startDate: string;
  repeatWeeks?: number;
  selectedWeekdays: number[];
  replaceExisting?: boolean;
  days: DraftDay[];
}

// P0 cluster C2 — mirrors ai-service's clients/payment.client.ts CheckoutResult exactly.
export interface PersonalizedServicePayment {
  transactionId: string;
  status: string;
  redirectUrl: string | null;
  qrCodeUrl: string | null;
  provider: string;
}

export interface PersonalizedServiceOrder {
  id: string;
  serviceId: string;
  sellerId: string;
  buyerId: string;
  status: PersonalizedServiceOrderStatus;
  titleSnapshot: string;
  descriptionSnapshot?: string | null;
  serviceTypeSnapshot: PersonalizedServiceType;
  deliverablesSnapshot: string[];
  revisionLimitSnapshot: number | null;
  initialDeliveryDaysSnapshot: number;
  supportWeeksSnapshot: number | null;
  priceAtPurchase: number;
  purchasedAt: string;
  intakeData?: Record<string, unknown> | null;
  consentCategories?: string[] | null;
  intakeSubmittedAt?: string | null;
  contractId?: string | null;
  initialDeliveryDeadline?: string | null;
  draftContent?: DraftContent | null;
  draftVersion: number;
  revisionCount: number;
  acceptedAt?: string | null;
  committedProgramId?: string | null;
  cancelledAt?: string | null;
  cancelReason?: string | null;
  refundRequestedAt?: string | null;
  disputeReason?: string | null;
  cumulativeRefundedAmount?: number;
  refundDecision?: string | null;
  refundResolutionNote?: string | null;
  revisionRequests?: Array<{ id: string; category: string; comment: string; createdAt: string }>;
}

export interface PersonalizedServicePlanVersion {
  id: string;
  orderId: string;
  version: number;
  content: DraftContent;
  status: "DELIVERED" | "ACCEPTED" | "SUPERSEDED";
  createdBy: string;
  changeReason?: string | null;
  createdAt: string;
}

export interface PersonalizedServiceCheckIn {
  id: string;
  orderId: string;
  buyerId: string;
  weekNumber?: number | null;
  weight?: number | null;
  energyLevel?: number | null;
  sleepQuality?: number | null;
  stressLevel?: number | null;
  overallRpe?: number | null;
  workoutAdherence?: number | null;
  nutritionAdherence?: number | null;
  painOrDiscomfort?: number | null;
  notes?: string | null;
  requiresAttention: boolean;
  createdAt: string;
}

export interface PersonalizedServiceReview {
  id: string;
  orderId: string;
  buyerId: string;
  sellerId: string;
  overallRating: number;
  communicationRating?: number | null;
  personalizationRating?: number | null;
  planQualityRating?: number | null;
  comment?: string | null;
  createdAt: string;
}

export interface RefundCalculation {
  orderId: string;
  status: string;
  totalPaid: number;
  alreadyRefunded: number;
  refundableCeiling: number;
  milestones: { intakeSubmitted: boolean; draftDelivered: boolean; latestVersionStatus: string | null; accepted: boolean };
  disputeReason?: string | null;
}

export const CONSENT_CATEGORY_LABELS: Record<string, string> = {
  basic_info: "Thông tin cơ bản",
  training_goals: "Mục tiêu tập luyện",
  experience: "Trình độ",
  equipment: "Thiết bị",
  injuries_limitations: "Chấn thương/hạn chế",
  workout_history: "Lịch sử tập luyện",
  inbody: "InBody",
  training_cycle: "Chu kỳ tập luyện",
  session_feedback: "Phản hồi buổi tập",
  nutrition_preferences: "Sở thích dinh dưỡng",
};

export const personalizedServiceApi = {
  create: async (input: {
    serviceType: PersonalizedServiceType;
    title: string;
    description?: string;
    price: number;
    deliverables: string[];
    revisionLimit?: number | null;
    initialDeliveryDays: number;
    supportWeeks?: number | null;
    targetGoal?: string;
    targetLevel?: string;
  }) => {
    const { data } = await api.post<{ success: boolean; data: PersonalizedService }>("/marketplace/services", input);
    return data.data;
  },
  listMine: async () => {
    const { data } = await api.get<{ success: boolean; data: PersonalizedService[] }>("/marketplace/services/mine");
    return data.data;
  },
  archive: async (id: string) => {
    const { data } = await api.post<{ success: boolean; data: PersonalizedService }>(`/marketplace/services/${id}/archive`);
    return data.data;
  },
  browse: async (params?: { serviceType?: string; goal?: string; level?: string; page?: number; limit?: number }) => {
    const qs = new URLSearchParams();
    if (params?.serviceType) qs.set("serviceType", params.serviceType);
    if (params?.goal) qs.set("goal", params.goal);
    if (params?.level) qs.set("level", params.level);
    if (params?.page) qs.set("page", String(params.page));
    if (params?.limit) qs.set("limit", String(params.limit));
    const { data } = await api.get<{
      success: boolean;
      data: { items: PersonalizedService[]; total: number; page: number; limit: number };
    }>(`/marketplace/services?${qs.toString()}`);
    return data.data;
  },
  getDetail: async (id: string) => {
    const { data } = await api.get<{ success: boolean; data: PersonalizedService }>(`/marketplace/services/${id}`);
    return data.data;
  },
  // P0 cluster C2 — starts a gateway checkout; the response carries payment.redirectUrl (or
  // payment.qrCodeUrl), not a settled order. The order activates only once the gateway's
  // webhook confirms payment — the caller must send the buyer to payment.redirectUrl next,
  // same convention as gymService.payMembership / contract checkout.
  purchase: async (id: string, provider?: string) => {
    const { data } = await api.post<{
      success: boolean;
      data: { order: PersonalizedServiceOrder; payment: PersonalizedServicePayment };
    }>(`/marketplace/services/${id}/purchase`, provider ? { provider } : {}, MOBILE_CHECKOUT);
    return data.data;
  },
  listMyOrders: async () => {
    const { data } = await api.get<{ success: boolean; data: PersonalizedServiceOrder[] }>("/marketplace/orders/mine");
    return data.data;
  },
  listOrdersForSeller: async () => {
    const { data } = await api.get<{ success: boolean; data: PersonalizedServiceOrder[] }>("/marketplace/orders/selling");
    return data.data;
  },
  getOrder: async (id: string) => {
    const { data } = await api.get<{ success: boolean; data: PersonalizedServiceOrder }>(`/marketplace/orders/${id}`);
    return data.data;
  },
  submitIntake: async (id: string, input: { intakeData: Record<string, unknown>; consentCategories: string[] }) => {
    const { data } = await api.post<{ success: boolean; data: PersonalizedServiceOrder }>(`/marketplace/orders/${id}/intake`, input);
    return data.data;
  },
  startReview: async (id: string) => {
    const { data } = await api.post<{ success: boolean; data: PersonalizedServiceOrder }>(`/marketplace/orders/${id}/start-review`);
    return data.data;
  },
  deliverDraft: async (id: string, draft: DraftContent) => {
    const { data } = await api.post<{ success: boolean; data: PersonalizedServiceOrder }>(`/marketplace/orders/${id}/draft`, draft);
    return data.data;
  },
  requestRevision: async (id: string, input: { category: string; comment: string }) => {
    const { data } = await api.post<{ success: boolean; data: PersonalizedServiceOrder }>(`/marketplace/orders/${id}/revision`, input);
    return data.data;
  },
  startRevisionWork: async (id: string) => {
    const { data } = await api.post<{ success: boolean; data: PersonalizedServiceOrder }>(`/marketplace/orders/${id}/start-revision`);
    return data.data;
  },
  accept: async (id: string) => {
    const { data } = await api.post<{ success: boolean; data: PersonalizedServiceOrder }>(`/marketplace/orders/${id}/accept`);
    return data.data;
  },
  complete: async (id: string) => {
    const { data } = await api.post<{ success: boolean; data: PersonalizedServiceOrder }>(`/marketplace/orders/${id}/complete`);
    return data.data;
  },
  cancel: async (id: string, reason?: string) => {
    const { data } = await api.post<{ success: boolean; data: PersonalizedServiceOrder }>(`/marketplace/orders/${id}/cancel`, { reason });
    return data.data;
  },
  requestRefund: async (id: string, reason: string) => {
    const { data } = await api.post<{ success: boolean; data: PersonalizedServiceOrder }>(`/marketplace/orders/${id}/refund-request`, { reason });
    return data.data;
  },
  openDispute: async (id: string, reason: string) => {
    const { data } = await api.post<{ success: boolean; data: PersonalizedServiceOrder }>(`/marketplace/orders/${id}/dispute`, { reason });
    return data.data;
  },

  // ── Plan version history ─────────────────────────────────────────────────
  listVersions: async (id: string) => {
    const { data } = await api.get<{ success: boolean; data: PersonalizedServicePlanVersion[] }>(`/marketplace/orders/${id}/versions`);
    return data.data;
  },

  // ── Weekly check-in ───────────────────────────────────────────────────────
  submitCheckIn: async (id: string, input: {
    weekNumber?: number; weight?: number; energyLevel?: number; sleepQuality?: number; stressLevel?: number;
    overallRpe?: number; workoutAdherence?: number; nutritionAdherence?: number; painOrDiscomfort?: number; notes?: string;
  }) => {
    const { data } = await api.post<{ success: boolean; data: PersonalizedServiceCheckIn }>(`/marketplace/orders/${id}/checkin`, input);
    return data.data;
  },
  listCheckIns: async (id: string) => {
    const { data } = await api.get<{ success: boolean; data: PersonalizedServiceCheckIn[] }>(`/marketplace/orders/${id}/checkins`);
    return data.data;
  },

  // ── Review ────────────────────────────────────────────────────────────────
  submitReview: async (id: string, input: {
    overallRating: number; communicationRating?: number; personalizationRating?: number; planQualityRating?: number; comment?: string;
  }) => {
    const { data } = await api.post<{ success: boolean; data: PersonalizedServiceReview }>(`/marketplace/orders/${id}/review`, input);
    return data.data;
  },
  getSellerReviewSummary: async (sellerId: string) => {
    const { data } = await api.get<{ success: boolean; data: { averageRating: number; reviewCount: number; recentReviews: PersonalizedServiceReview[] } }>(
      `/marketplace/services/seller/${sellerId}/reviews`,
    );
    return data.data;
  },

  // ── Admin refund resolution ──────────────────────────────────────────────
  listRefundRequests: async () => {
    const { data } = await api.get<{ success: boolean; data: PersonalizedServiceOrder[] }>("/marketplace/orders/refund-requests");
    return data.data;
  },
  getRefundCalculation: async (id: string) => {
    const { data } = await api.get<{ success: boolean; data: RefundCalculation }>(`/marketplace/orders/${id}/refund-calculation`);
    return data.data;
  },
  adminResolveRefund: async (id: string, input: { decision: "APPROVE" | "DENY"; refundAmount?: number; note: string }) => {
    const { data } = await api.post<{ success: boolean; data: PersonalizedServiceOrder }>(`/marketplace/orders/${id}/refund-resolve`, input);
    return data.data;
  },
};

export type PlanStatusBackend =
  | "QUEUED"
  | "PROCESSING"
  | "COMPLETED"
  | "FAILED";

export interface ExerciseItem {
  exerciseId?: string;
  order?: number;
  name?: string;
  sets?: number | string;
  reps?: number | string;
  restSeconds?: number;
  note?: string;
  muscleGroup?: string;
  equipment?: string;
  intensity?: string;
}

export interface WeeklyScheduleItem {
  day?: string | number;
  focus?: string;
  goal?: string;
  exercises?: ExerciseItem[];
  notes?: string;
  cardio?: string;
}

export interface PlanContent {
  goal?: string;
  durationWeeks?: number;
  daysPerWeek?: number;
  exercisesPerDay?: number;
  weeklySchedule?: WeeklyScheduleItem[];
  progressionNotes?: string[];
  recoveryNotes?: string[];
  nutritionSummary?: string;
}

export interface WorkoutPlanRecord {
  id: string;
  userId?: string;
  name?: string;
  description?: string;
  goal?: string;
  duration?: number;
  daysPerWeek?: number;
  plan?: PlanContent | unknown;
  status: PlanStatusBackend;
  version?: number;
  jobId?: string | null;
  failReason?: string | null;
  createdAt?: string;
  updatedAt?: string;
  archivedAt?: string | null;
}

export interface WorkoutScheduleExerciseRecord {
  id: string;
  order: number;
  sets: number;
  reps: number | null;
  weight?: number | null;
  restSeconds?: number | null;
  notes?: string | null;
  setPrescriptions?: Array<WorkoutSetPrescriptionInput & {
    id: string;
    targetReps: number | null;
    targetWeight: number | null;
    targetRpe: number | null;
    targetRir: number | null;
    targetSetType: string | null;
    targetTempo: string | null;
    targetDurationSeconds: number | null;
    targetDistanceMeters: number | null;
    isAmrap: boolean;
    minReps: number | null;
    restSeconds: number | null;
    notes: string | null;
  }>;
  exercise?: {
    id: string;
    exerciseName: string;
    typeOfActivity?: string;
    typeOfEquipment?: string;
    type?: string;
    loggingMode?: string;
    muscleGroupsActivated?: string[];
    videoUrl?: string | null;
    instructions?: string | null;
  };
}

export interface WorkoutScheduleProgramDayRecord {
  id: string;
  dayNumber: number;
  title: string;
  description?: string | null;
  program?: {
    id: string;
    name: string;
    sourcePlanId?: string | null;
    sourceType?: string | null;
    aiPlanVersion?: number | null;
  };
  exercises?: WorkoutScheduleExerciseRecord[];
}

export interface WorkoutScheduleRecord {
  id: string;
  userId: string;
  date: string;
  scheduledDate?: string;
  sourcePlanId?: string | null;
  sourceType?: string | null;
  notes?: string | null;
  workoutId?: string | null;
  workoutLogId?: string | null;
  status?: "NOT_STARTED" | "IN_PROGRESS" | "PARTIALLY_COMPLETED" | "COMPLETED" | "SKIPPED" | "CANCELLED";
  progressPercent?: number;
  completedAt?: string | null;
  canStart?: boolean;
  canContinue?: boolean;
  canReview?: boolean;
  canRepeat?: boolean;
  totalExercises?: number | null;
  completedExercises?: number | null;
  totalSets?: number | null;
  completedSets?: number | null;
  durationSeconds?: number | null;
  durationMinutes?: number | null;
  exerciseCount?: number;
  programDay?: WorkoutScheduleProgramDayRecord | null;
  workout?: { id?: string } | null;
}

export interface WorkoutExerciseCompletionResponse {
  sessionId: string | null;
  workoutId: string | null;
  planId: string | null;
  dayId: string | null;
  exerciseId?: string | null;
  programExerciseId?: string | null;
  exerciseCompleted?: boolean;
  completedExercises: number;
  totalExercises: number;
  completedSets: number;
  totalSets: number;
  progressPercent: number;
  sessionStatus: "not_started" | "in_progress" | "completed";
  dayStatus: "not_started" | "in_progress" | "completed";
  completedAt: string | null;
  trainingCycleId?: string | null;
}

export interface PlanJobResponse {
  planId: string;
  jobId: string;
  status: PlanStatusBackend;
}

export interface PlanJobStatusResponse {
  jobId?: string;
  planId?: string | null;
  status: PlanStatusBackend;
  failReason?: string | null;
}

export interface LlmHealthStatus {
  llmAvailable: boolean;
  llmProvider: string;
  llmUrl: string;
  model: string;
  embeddingModel: string;
  checkedAt: string;
  error?: string;
}

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null;
}

function unwrapApiPayload<T = unknown>(payload: unknown): T {
  if (isRecord(payload) && "data" in payload) {
    return payload.data as T;
  }
  return payload as T;
}

function normalizePlanStatus(value: unknown): PlanStatusBackend {
  if (typeof value === "string") {
    const upper = value.toUpperCase();
    if (
      upper === "QUEUED" ||
      upper === "PROCESSING" ||
      upper === "COMPLETED" ||
      upper === "FAILED"
    ) {
      return upper;
    }
    if (upper === "WAITING" || upper === "DELAYED") return "QUEUED";
    if (upper === "ACTIVE") return "PROCESSING";
  }
  return "QUEUED";
}

function extractPlanJobResponse(payload: unknown): PlanJobResponse {
  const data = unwrapApiPayload<unknown>(payload);
  if (!isRecord(data)) {
    throw new Error("Invalid generate/adjust response payload");
  }

  const planId = typeof data.planId === "string" ? data.planId : "";
  const jobId = typeof data.jobId === "string" ? data.jobId : "";
  const status = normalizePlanStatus(data.status);

  if (!planId || !jobId) {
    throw new Error("Missing planId/jobId in generate/adjust response");
  }

  return { planId, jobId, status };
}

function extractCurrentPlans(payload: unknown): WorkoutPlanRecord[] {
  const unwrapped = unwrapApiPayload<unknown>(payload);

  if (Array.isArray(unwrapped)) {
    return unwrapped as WorkoutPlanRecord[];
  }

  if (isRecord(unwrapped)) {
    if (Array.isArray(unwrapped.plans)) {
      return unwrapped.plans as WorkoutPlanRecord[];
    }
    if (Array.isArray(unwrapped.data)) {
      return unwrapped.data as WorkoutPlanRecord[];
    }
  }

  return [];
}

function extractPlanRecord(payload: unknown): WorkoutPlanRecord {
  const unwrapped = unwrapApiPayload<unknown>(payload);

  // Ép kiểu hai bước vì isRecord chỉ chứng minh "là một object", TypeScript không thu hẹp thẳng về
  // WorkoutPlanRecord khi bật `strict`. Hình dạng dữ liệu do server bảo đảm ở đây.
  if (isRecord(unwrapped) && isRecord(unwrapped.plan)) {
    return unwrapped.plan as unknown as WorkoutPlanRecord;
  }
  if (isRecord(unwrapped)) {
    return unwrapped as unknown as WorkoutPlanRecord;
  }

  throw new Error("Invalid plan detail response");
}

function extractJobStatus(payload: unknown): PlanJobStatusResponse {
  const data = unwrapApiPayload<unknown>(payload);
  if (!isRecord(data)) {
    throw new Error("Invalid job status response payload");
  }

  return {
    jobId: typeof data.jobId === "string" ? data.jobId : undefined,
    planId: typeof data.planId === "string" ? data.planId : null,
    status: normalizePlanStatus(data.status),
    failReason: typeof data.failReason === "string" ? data.failReason : null,
  };
}

function extractExplanation(payload: unknown): PlanExplanationResponse {
  const unwrapped = unwrapApiPayload<unknown>(payload);
  if (typeof unwrapped === "string") {
    return { planId: "", explanation: unwrapped, source: "llm", warnings: [] };
  }

  if (isRecord(unwrapped)) {
    if (typeof unwrapped.explanation === "string") {
      return {
        planId: typeof unwrapped.planId === "string" ? unwrapped.planId : "",
        explanation: unwrapped.explanation,
        source: unwrapped.source === "fallback" ? "fallback" : "llm",
        warnings: Array.isArray(unwrapped.warnings)
          ? unwrapped.warnings.filter(
              (item): item is string => typeof item === "string",
            )
          : [],
      };
    }
    if (
      isRecord(unwrapped.data) &&
      typeof unwrapped.data.explanation === "string"
    ) {
      return {
        planId:
          typeof unwrapped.data.planId === "string"
            ? unwrapped.data.planId
            : "",
        explanation: unwrapped.data.explanation,
        source: unwrapped.data.source === "fallback" ? "fallback" : "llm",
        warnings: Array.isArray(unwrapped.data.warnings)
          ? unwrapped.data.warnings.filter(
              (item): item is string => typeof item === "string",
            )
          : [],
      };
    }
    return {
      planId: "",
      explanation: JSON.stringify(unwrapped, null, 2),
      source: "llm",
      warnings: [],
    };
  }

  return {
    planId: "",
    explanation: String(unwrapped ?? ""),
    source: "llm",
    warnings: [],
  };
}

function extractLlmHealth(payload: unknown): LlmHealthStatus {
  const unwrapped = unwrapApiPayload<unknown>(payload);
  if (isRecord(unwrapped) && typeof unwrapped.llmAvailable === "boolean") {
    return {
      llmAvailable: unwrapped.llmAvailable,
      llmProvider:
        typeof unwrapped.llmProvider === "string"
          ? unwrapped.llmProvider
          : "unknown",
      llmUrl: typeof unwrapped.llmUrl === "string" ? unwrapped.llmUrl : "",
      model: typeof unwrapped.model === "string" ? unwrapped.model : "",
      embeddingModel:
        typeof unwrapped.embeddingModel === "string"
          ? unwrapped.embeddingModel
          : "",
      checkedAt:
        typeof unwrapped.checkedAt === "string"
          ? unwrapped.checkedAt
          : new Date().toISOString(),
      error: typeof unwrapped.error === "string" ? unwrapped.error : undefined,
    };
  }

  return {
    llmAvailable: false,
    llmProvider: "unknown",
    llmUrl: "",
    model: "",
    embeddingModel: "",
    checkedAt: new Date().toISOString(),
    error: "Invalid LLM health response",
  };
}

/** Idempotency-Key mới (server nhận ký tự và độ dài: [A-Za-z0-9._:-]{8,128}). */
export const newIdempotencyKey = (): string => `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}${Math.random().toString(36).slice(2, 8)}`;

export const planService = {
  getLlmHealth: async (): Promise<LlmHealthStatus> => {
    const { data } = await api.get("/plans/llm-health", {
      timeout: 5000,
      validateStatus: () => true,
    });
    return extractLlmHealth(data);
  },

  generateWorkoutPlan: async (input: {
    goal: string;
    durationWeeks: number;
    daysPerWeek: number;
    exercisesPerDay?: number;
    contractId?: string;
    // ai-service nhận các trường này trong generateWorkoutPlanSchema (plan.schemas.ts); web cũng gửi chúng.
    trainingLocation?: "HOME" | "GYM";
    equipmentPreference?: "MACHINE_ONLY" | "MIXED_GYM";
  }): Promise<PlanJobResponse> => {
    const { data } = await api.post("/plans/workout/generate", input);
    return extractPlanJobResponse(data);
  },

  getCurrentPlans: async (
    includeArchived = false,
  ): Promise<WorkoutPlanRecord[]> => {
    const { data } = await api.get(
      `/plans/current${includeArchived ? "?includeArchived=true" : ""}`,
    );
    return extractCurrentPlans(data);
  },

  getPlanById: async (planId: string): Promise<WorkoutPlanRecord> => {
    const { data } = await api.get(`/plans/${planId}`);
    return extractPlanRecord(data);
  },

  getJobStatus: async (jobId: string): Promise<PlanJobStatusResponse> => {
    const { data } = await api.get(`/plans/job/${jobId}`);
    return extractJobStatus(data);
  },

  explainPlan: async (
    planId: string,
    lang = "vi",
  ): Promise<PlanExplanationResponse> => {
    const { data } = await api.post(
      `/plans/explain?lang=${encodeURIComponent(lang)}`,
      { planId },
      { timeout: 30000 },
    );
    return extractExplanation(data);
  },

  archivePlan: async (planId: string) => {
    const { data } = await api.delete(`/plans/${planId}`);
    return unwrapApiPayload<unknown>(data);
  },

  savePlanToWorkoutLog: async (
    planId: string,
    input: {
      startDate?: string;
      repeatWeeks?: number;
      selectedWeekdays?: number[];
      replaceExisting?: boolean;
    },
  ): Promise<{
    sourcePlanId: string;
    createdProgramId?: string;
    createdScheduleCount: number;
    cancelledScheduleCount?: number;
    skippedDuplicateCount: number;
    alreadyExists?: boolean;
    /** Only when an EXISTING program was re-saved: did the save change the program's content? (K9) */
    contentSynced?: boolean;
    previousAiPlanVersion?: number | null;
    programVersion?: number | null;
    mode?: string;
    message?: string;
    selectedWeekdays?: number[];
    schedulePreview?: unknown[];
  }> => {
    const { data } = await api.post(
      `/plans/${planId}/save-to-workout-log`,
      input,
    );
    const unwrapped = unwrapApiPayload<unknown>(data);

    if (isRecord(unwrapped)) {
      return {
        sourcePlanId:
          typeof unwrapped.sourcePlanId === "string"
            ? unwrapped.sourcePlanId
            : planId,
        createdProgramId:
          typeof unwrapped.createdProgramId === "string"
            ? unwrapped.createdProgramId
            : undefined,
        createdScheduleCount:
          typeof unwrapped.createdScheduleCount === "number"
            ? unwrapped.createdScheduleCount
            : 0,
        cancelledScheduleCount:
          typeof unwrapped.cancelledScheduleCount === "number"
            ? unwrapped.cancelledScheduleCount
            : undefined,
        skippedDuplicateCount:
          typeof unwrapped.skippedDuplicateCount === "number"
            ? unwrapped.skippedDuplicateCount
            : 0,
        alreadyExists:
          typeof unwrapped.alreadyExists === "boolean"
            ? unwrapped.alreadyExists
            : undefined,
        contentSynced:
          typeof unwrapped.contentSynced === "boolean"
            ? unwrapped.contentSynced
            : undefined,
        previousAiPlanVersion:
          typeof unwrapped.previousAiPlanVersion === "number"
            ? unwrapped.previousAiPlanVersion
            : unwrapped.previousAiPlanVersion === null
              ? null
              : undefined,
        programVersion:
          typeof unwrapped.programVersion === "number"
            ? unwrapped.programVersion
            : undefined,
        mode: typeof unwrapped.mode === "string" ? unwrapped.mode : undefined,
        message:
          typeof unwrapped.message === "string" ? unwrapped.message : undefined,
        selectedWeekdays: Array.isArray(unwrapped.selectedWeekdays)
          ? (unwrapped.selectedWeekdays as number[])
          : undefined,
        schedulePreview: Array.isArray(unwrapped.schedulePreview)
          ? unwrapped.schedulePreview
          : undefined,
      };
    }

    return {
      sourcePlanId: planId,
      createdScheduleCount: 0,
      skippedDuplicateCount: 0,
    };
  },

  adjustPlan: async (
    planId: string,
    adjustments: string,
    daysPerWeek?: number,
    exercisesPerDay?: number,
    options?: { idempotencyKey?: string; expectedVersion?: number },
  ): Promise<PlanJobResponse> => {
    const body: {
      planId: string;
      adjustments: string;
      daysPerWeek?: number;
      exercisesPerDay?: number;
      expectedVersion?: number;
    } = {
      planId,
      adjustments,
    };
    if (typeof daysPerWeek === "number") {
      body.daysPerWeek = daysPerWeek;
    }
    if (typeof exercisesPerDay === "number") {
      body.exercisesPerDay = exercisesPerDay;
    }
    if (typeof options?.expectedVersion === "number") {
      body.expectedVersion = options.expectedVersion;
    }
    // Mỗi thao tác nghiệp vụ một key: thử lại CÙNG thao tác sau khi timeout sẽ nhận kết quả của lần đầu thay vì chạy hai lần.
    const { data } = await api.post("/plans/adjust", body, options?.idempotencyKey ? { headers: { "Idempotency-Key": options.idempotencyKey } } : undefined);
    return extractPlanJobResponse(data);
  },

  /** Hoàn tác một lần AI điều chỉnh plan. Revision tại chỗ khôi phục nội dung cũ vào CHÍNH plan đó (version vẫn tăng); điều chỉnh kiểu cũ trả về id của plan được khôi phục. */
  revertPlanAdjustment: async (planId: string): Promise<{ planId: string; version?: number }> => {
    const { data } = await api.post(`/plans/${planId}/revert`);
    const unwrapped = unwrapApiPayload<unknown>(data);
    const rec = isRecord(unwrapped) ? unwrapped : {};
    return {
      planId: typeof rec.planId === "string" ? rec.planId : planId,
      version: typeof rec.version === "number" ? rec.version : undefined,
    };
  },

  getCurrentNutritionAiPlans: async (): Promise<any[]> => {
    const { data } = await api.get("/plans/nutrition/current");
    return unwrapApiPayload<any[]>(data) || [];
  },

  generateNutritionPlan: async (input: {
    goal: string;
    durationWeeks: number;
    mealsPerDay: number;
    dailyCaloriesTarget?: number;
    dietPreference?: string;
    budgetLevel?: string;
    restrictions?: string[];
    notes?: string;
    weightKg?: number;
    heightCm?: number;
    age?: number;
    gender?: string;
    bodyFatPct?: number;
    activityLevel?: string;
    trainingDaysPerWeek?: number;
    trainingDurationMin?: number;
    trainingType?: string;
    trainingPhase?: string;
    experienceLevel?: string;
    primaryPriority?: string;
    weightChangeRateKgPerWeek?: number;
    proteinTargetG?: number;
    carbTargetG?: number;
    fatTargetG?: number;
    carbsAroundWorkout?: boolean;
    preworkoutMeal?: boolean;
    postworkoutMeal?: boolean;
  }): Promise<PlanJobResponse> => {
    const { data } = await api.post("/plans/nutrition/generate", input);
    return extractPlanJobResponse(data);
  },

  saveNutritionPlanToNutrition: async (
    planId: string,
    // endDate/repeatEnabled are read by ai-service's SaveNutritionPlanToNutritionRequestSchema
    // (web sends them too); omitted = the 7-day menu applied once from startDate.
    input: { startDate?: string; endDate?: string; repeatEnabled?: boolean; forceArchive?: boolean },
  ): Promise<{
    sourcePlanId: string;
    createdNutritionPlanId?: string;
    createdProgramId?: string;
    existingNutritionPlanId?: string;
    createdDayCount?: number;
    createdMealCount?: number;
    createdItemCount?: number;
    alreadyExists?: boolean;
    message?: string;
  }> => {
    const { data } = await api.post(
      `/plans/nutrition/${planId}/save-to-nutrition`,
      input,
    );
    const unwrapped = unwrapApiPayload<unknown>(data);

    if (isRecord(unwrapped)) {
      return {
        sourcePlanId:
          typeof unwrapped.sourcePlanId === "string"
            ? unwrapped.sourcePlanId
            : planId,
        createdNutritionPlanId:
          typeof unwrapped.createdNutritionPlanId === "string"
            ? unwrapped.createdNutritionPlanId
            : undefined,
        createdProgramId:
          typeof unwrapped.createdProgramId === "string"
            ? unwrapped.createdProgramId
            : undefined,
        existingNutritionPlanId:
          typeof unwrapped.existingNutritionPlanId === "string"
            ? unwrapped.existingNutritionPlanId
            : undefined,
        createdDayCount:
          typeof unwrapped.createdDayCount === "number"
            ? unwrapped.createdDayCount
            : undefined,
        createdMealCount:
          typeof unwrapped.createdMealCount === "number"
            ? unwrapped.createdMealCount
            : undefined,
        createdItemCount:
          typeof unwrapped.createdItemCount === "number"
            ? unwrapped.createdItemCount
            : undefined,
        alreadyExists:
          typeof unwrapped.alreadyExists === "boolean"
            ? unwrapped.alreadyExists
            : undefined,
        message:
          typeof unwrapped.message === "string" ? unwrapped.message : undefined,
      };
    }

    return { sourcePlanId: planId };
  },

  explainNutritionPlan: async (
    planId: string,
  ): Promise<{ explanation: string; source: "llm" | "fallback" }> => {
    const { data } = await api.post(`/plans/nutrition/${planId}/explain`);
    const unwrapped = unwrapApiPayload<any>(data);
    return {
      explanation:
        typeof unwrapped?.explanation === "string" ? unwrapped.explanation : "",
      source: unwrapped?.source === "llm" ? "llm" : "fallback",
    };
  },

  adjustNutritionPlan: async (
    planId: string,
    adjustments: string,
    mealsPerDay?: number,
  ): Promise<PlanJobResponse> => {
    const { data } = await api.post(`/plans/nutrition/${planId}/adjust`, {
      adjustments,
      mealsPerDay,
    });
    return extractPlanJobResponse(data);
  },

  archiveNutritionPlan: async (planId: string): Promise<void> => {
    await api.delete(`/plans/nutrition/${planId}`);
  },
};

/** Gói AI của người dùng (FREE / VIP / PT_PRO), ai-service GET /ai/subscription/me. Mobile chỉ đọc gói, mua trên web. */
export type AiTier = "FREE" | "VIP" | "PT_PRO";
export type MyAiPlanSummary = { tier: AiTier };

export const aiSubscriptionService = {
  mine: async (): Promise<MyAiPlanSummary> => {
    const { data } = await api.get("/ai/subscription/me");
    return (data?.data ?? data) as MyAiPlanSummary;
  },
};

export const coachService = {
  chat: async (message: string, sessionId?: string) => {
    const { data } = await api.post(
      "/ai/ask",
      { question: message, ...(sessionId ? { sessionId } : {}) },
      {
        // Sinh câu trả lời AI có thể lâu hơn các lệnh API thường.
        timeout: 120000,
      },
    );
    // AI service bọc response trong {success, data}; bóc ra để lấy câu trả lời ở cấp trên cùng.
    return data?.data ?? data;
  },

  getConversations: async () => {
    const { data } = await api.get("/ai/conversations");
    return data?.data ?? data;
  },

  listSessions: async (): Promise<AiChatSessionSummary[]> => {
    const { data } = await api.get("/ai/sessions");
    return data?.data?.sessions ?? [];
  },

  getSessionMessages: async (
    sessionId: string,
  ): Promise<AiSessionMessage[]> => {
    const { data } = await api.get(`/ai/sessions/${sessionId}/messages`);
    return data?.data?.messages ?? [];
  },

  renameSession: async (sessionId: string, title: string) => {
    const { data } = await api.patch(`/ai/sessions/${sessionId}`, { title });
    return data?.data ?? data;
  },

  archiveSession: async (sessionId: string) => {
    const { data } = await api.delete(`/ai/sessions/${sessionId}`);
    return data?.data ?? data;
  },

  chatStream(
    message: string,
    callbacks: {
      onStatus: (status: string) => void;
      onToken: (token: string) => void;
      onDone: (payload: CoachStreamDonePayload) => void;
      /** `meta.quotaExceeded`: ai-service answered 402 AI_QUOTA_EXCEEDED (retrying will not help). */
      onError: (message: string, meta?: { quotaExceeded?: boolean }) => void;
    },
    sessionId?: string,
  ): () => void {
    // Luồng SSE của AI Coach, dùng expo/fetch (axios không đọc được stream). Trả về hàm huỷ. Mọi callback bị
    // bọc bằng isCurrent(): nếu người dùng đã đổi phiên (đăng xuất/đổi tài khoản) hoặc đã huỷ thì không còn
    // callback nào chạy, nên chữ trả lời của tài khoản cũ không hiện sang tài khoản mới.
    const generation = sessionGuard.current();
    let cancelled = false;
    const isCurrent = () => !cancelled && sessionGuard.current() === generation;
    const originalCallbacks = callbacks;
    callbacks = {
      onStatus: value => { if (isCurrent()) originalCallbacks.onStatus(value); },
      onToken: value => { if (isCurrent()) originalCallbacks.onToken(value); },
      onDone: value => { if (isCurrent()) originalCallbacks.onDone(value); },
      onError: (value, meta) => { if (isCurrent()) originalCallbacks.onError(value, meta); },
    };
    const controller = new AbortController();
    const slowNoticeTimer = setTimeout(() => {
      callbacks.onStatus(
        "Model local có thể đang khởi động, vui lòng chờ thêm...",
      );
    }, 10000);
    const timeoutTimer = setTimeout(() => {
      controller.abort();
    }, 180000);

    (async () => {
      try {
        const sendStreamRequest = (token: string | null) =>
          streamingFetch(aiStreamUrl(), {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...currentClientHeaders(),
              ...(hasUsableToken(token)
                ? { Authorization: `Bearer ${token}` }
                : {}),
            },
            body: JSON.stringify({
              question: message,
              ...(sessionId ? { sessionId } : {}),
            }),
            signal: controller.signal,
          });

        // fetch() thô không đi qua interceptor của axios (cần body dạng stream) nên token được gắn tay ở đây,
        // đọc đồng bộ từ tokenStore. Gặp 401 thì refresh một lần (dùng chung refreshOnce) rồi gửi lại.
        let response = await sendStreamRequest(tokenStore.get());
        sessionGuard.assertCurrent(generation);
        if (controller.signal.aborted) return;

        if (response.status === 401) {
          const newToken = await refreshOnce();
          sessionGuard.assertCurrent(generation);
          if (controller.signal.aborted) return;
          if (hasUsableToken(newToken) && !controller.signal.aborted) {
            response = await sendStreamRequest(newToken);
            sessionGuard.assertCurrent(generation);
          } else {
            await clearSessionAndRedirectToLogin(generation);
            callbacks.onError(
              "Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.",
            );
            return;
          }
        }

        if (response.status === 402) {
          // Hết lượt AI của gói: báo riêng để màn hình bỏ nút "Thử lại" và hiện lối xem gói AI.
          callbacks.onError("AI_QUOTA_EXCEEDED", { quotaExceeded: true });
          return;
        }

        if (!response.ok || !response.body) {
          callbacks.onError(
            response.status === 503
              ? "AI model chưa sẵn sàng. Vui lòng bật Ollama hoặc thử lại sau."
              : "Không thể kết nối AI Coach. Vui lòng thử lại.",
          );
          return;
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let receivedFinalEvent = false;

        for (;;) {
          const { done, value } = await reader.read();
          sessionGuard.assertCurrent(generation);
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";

          for (const line of lines) {
            if (!line.startsWith("data: ")) continue;
            try {
              const event = JSON.parse(line.slice(6)) as Record<
                string,
                unknown
              >;
              if (event["type"] === "status") {
                callbacks.onStatus(
                  typeof event["message"] === "string" ? event["message"] : "",
                );
              } else if (event["type"] === "token") {
                callbacks.onToken(
                  typeof event["content"] === "string" ? event["content"] : "",
                );
              } else if (event["type"] === "done") {
                receivedFinalEvent = true;
                callbacks.onDone(event as CoachStreamDonePayload);
              } else if (event["type"] === "error") {
                receivedFinalEvent = true;
                callbacks.onError(
                  typeof event["message"] === "string"
                    ? event["message"]
                    : "Unknown error",
                );
              }
            } catch {
              // Bỏ qua dòng SSE sai định dạng.
            }
          }
        }

        // Luồng kết thúc mà không có sự kiện cuối (done/error): kết nối bị đứt bất ngờ.
        if (!receivedFinalEvent) {
          callbacks.onError("Connection lost. Please try again.");
        }
      } catch (err: unknown) {
        if (!isCurrent()) {
          controller.abort();
          return;
        }
        if (err instanceof Error && err.name === "AbortError") {
          callbacks.onError(
            "AI phản hồi quá lâu. Vui lòng thử lại sau hoặc kiểm tra Ollama/Qdrant.",
          );
          return;
        }
        callbacks.onError("Không thể kết nối AI Coach. Vui lòng thử lại.");
      } finally {
        clearTimeout(slowNoticeTimer);
        clearTimeout(timeoutTimer);
      }
    })();

    return () => { cancelled = true; controller.abort(); };
  },
};

export const chatService = {
  createDirectConversation: async (targetUserId: string) => {
    const { data } = await api.post("/chat/conversations/direct", {
      targetUserId,
    });
    return data;
  },

  listConversations: async () => {
    const { data } = await api.get("/chat/conversations");
    return data;
  },

  getMessages: async (conversationId: string, page = 1, limit = 30, beforeId?: string) => {
    const { data } = await api.get(
      `/chat/conversations/${conversationId}/messages?page=${page}&limit=${limit}${beforeId ? `&before=${encodeURIComponent(beforeId)}` : ""}`,
    );
    return data;
  },

  sendMessage: async (conversationId: string, content: string) => {
    const { data } = await api.post(
      `/chat/conversations/${conversationId}/messages`,
      { content },
    );
    return data;
  },
};

export const adminService = {
  listUsers: async () => {
    const { data } = await api.get("/auth/users");
    return data;
  },

  getDashboard: async () => {
    const { data } = await api.get("/admin/dashboard");
    return data;
  },

  // Gateway aggregate (auth + user-service): name/email/role/status per account — the admin
  // "Người dùng" list, and the name lookup for withdrawal/dispute rows that only carry an id.
  // FIX5-ADMIN-PERF: the server answers ONE page (37k accounts) — filters and search run there.
  listUserDirectory: async (params: Record<string, string | number> = { page: 1, limit: 20 }) => {
    const { data } = await api.get("/admin/users", { params });
    return data;
  },
  // Names behind a list of account ids (withdrawal rows): one call for up to 200 ids, never the whole directory.
  lookupUsers: async (ids: string[]) => {
    const unique = [...new Set(ids.filter(Boolean))].slice(0, 200);
    if (unique.length === 0) return { data: { users: [] } };
    const { data } = await api.get("/admin/users", { params: { ids: unique.join(","), page: 1, limit: 200 } });
    return data;
  },
  // AD-05 — lock/unlock ANY account (auth-service setUserActive). For a PT this also relays a
  // DEACTIVATE to user-service, which cancels + refunds every open contract; re-enabling does
  // NOT restore them. The screen spells that out before calling this.
  setUserActive: async (userId: string, isActive: boolean) => {
    const { data } = await api.patch(`/admin/users/${userId}/${isActive ? "enable" : "disable"}`);
    return data?.data ?? data;
  },

  getSystemMonitoring: async () => {
    const { data } = await api.get("/admin/system-monitor");
    return data;
  },

  // Money-flow plan 4.2: sessions a client disputed (PT reported it, client objected) — the
  // backend has had list + resolve endpoints since VĐ2, but no admin UI ever called them, so
  // a disputed session's money stayed frozen indefinitely with nobody able to rule on it.
  listDisputedSessions: async () => {
    const { data } = await api.get("/admin/sessions/disputed");
    return data;
  },
  resolveSessionDispute: async (id: string, resolution: "COMPLETED" | "CANCELLED" | "PT_NO_SHOW_CONFIRMED", note: string) => {
    const { data } = await api.post(`/admin/sessions/${id}/resolve`, { resolution, note });
    return data;
  },

  // Whole-platform money invariant (docs/money-flow.md §1.3): ESCROW.available must equal
  // the sum of every claim on it (client refunds, PT/gym pending+available, platform
  // revenue). balanced:false means the ledger created or destroyed money somewhere. The
  // endpoint has existed since the money-flow redesign; nothing in the admin UI ever called
  // it, so a real drift would have gone unnoticed with no page to show it on.
  getReconciliation: async () => {
    const { data } = await api.get("/admin/payments/reconciliation");
    return data;
  },

  // "Tài chính" → tab Tổng quan: thu/chi/doanh thu ròng theo ngày/tuần/tháng/quý.
  getFinanceOverview: async (params: { groupBy: "day" | "week" | "month" | "quarter"; from?: string; to?: string }) => {
    const { data } = await api.get("/admin/payments/finance-overview", { params });
    return data;
  },

  // Money-flow plan 5.3 — the manual withdrawal flow's admin side. approve/reject are optional
  // review steps; markPaid is the only one that actually moves money, and only after the admin
  // has already made a real bank/e-wallet transfer outside this system.
  listPendingWithdrawals: async () => {
    const { data } = await api.get("/admin/payments/withdrawals");
    return data?.data ?? data;
  },
  approveWithdrawal: async (id: string) => {
    const { data } = await api.post(`/admin/payments/withdrawals/${id}/approve`);
    return data?.data ?? data;
  },
  rejectWithdrawal: async (id: string, reason: string) => {
    const { data } = await api.post(`/admin/payments/withdrawals/${id}/reject`, { reason });
    return data?.data ?? data;
  },
  markWithdrawalPaid: async (id: string, bankReference: string) => {
    const { data } = await api.post(`/admin/payments/withdrawals/${id}/mark-paid`, { bankReference });
    return data?.data ?? data;
  },

  // Vòng 4 / Phase C — gym/brand moderation. There was no admin-facing gym/brand list at all
  // before this phase.
  // NE: /admin/gym-owners (create + list) and /admin/workflows* were removed — the gateway has no such routes
  // (404 even for an admin, N-A-04) and no screen called them. Owner accounts come from partner applications.
  // Fixing a name goes through auth-service via the gateway's ADMIN-only /auth/users/:id/name (same as web's role route).
  setGymOwnerActive: async (userId: string, isActive: boolean) => {
    const { data } = await api.patch(`/admin/users/${userId}/${isActive ? 'enable' : 'disable'}`);
    return data?.data ?? data;
  },
  updateGymOwnerName: async (userId: string, payload: { firstName?: string; lastName?: string }) => {
    const { data } = await api.patch(`/auth/users/${userId}/name`, payload);
    return data?.data ?? data;
  },
  listGymsForAdmin: async (status?: 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED' | 'SUSPENDED') => {
    const { data } = await api.get('/admin/gyms', { params: status ? { status } : undefined });
    return data?.data ?? data;
  },
  setGymStatus: async (gymId: string, status: 'APPROVED' | 'REJECTED' | 'SUSPENDED') => {
    const { data } = await api.patch(`/admin/gyms/${gymId}/status`, { status });
    return data?.data ?? data;
  },
  // "Quản lý gym & owner" — admin editing a branch's details directly (name/address take
  // effect immediately, no owner-approval round-trip). Creating a NEW branch is still owner-
  // only (unchanged) — this only covers editing an existing one.
  updateGymDetails: async (
    gymId: string,
    payload: Partial<{ name: string; description: string; address: string; city: string; phone: string; email: string }>,
  ) => {
    const { data } = await api.patch(`/admin/gyms/${gymId}`, payload);
    return data?.data ?? data;
  },
  // C2 — approves a rename/address-change on a gym that was already approved before (the
  // gym's very FIRST approval happens automatically via setGymStatus('APPROVED') above).
  approveGymRename: async (gymId: string) => {
    const { data } = await api.patch(`/admin/gyms/${gymId}/approve-rename`);
    return data?.data ?? data;
  },
  // C3 — the actionable item for a permanently-closed gym: still-ACTIVE memberships there
  // need an admin to run the existing refundByAdmin(reason: 'GYM_CLOSED') on them.
  listPermanentlyClosedGyms: async () => {
    const { data } = await api.get('/admin/gyms/permanently-closed');
    return data?.data ?? data;
  },
  listBrandsForAdmin: async () => {
    const { data } = await api.get('/admin/brands');
    return data?.data ?? data;
  },
  // C1 — the dedicated "Duyệt đổi tên thương hiệu" action; a brand's FIRST-ever approval
  // happens automatically when its first branch is approved (setGymStatus above).
  approveBrandRename: async (brandId: string) => {
    const { data } = await api.patch(`/admin/brands/${brandId}/approve-rename`);
    return data?.data ?? data;
  },

  listPTProfiles: async () => {
    const { data } = await api.get("/profile/pts");
    return data;
  },

  updateUserRole: async (userId: string, role: "ADMIN" | "CUSTOMER" | "PT") => {
    const { data } = await api.patch(`/auth/users/${userId}/role`, { role });
    return data;
  },

  setPTStatus: async (userId: string, isPT: boolean) => {
    const { data } = await api.patch(
      `/profile/admin/users/${userId}/pt-status`,
      { isPT },
    );
    return data;
  },

  // Hoàn tiền ngoại lệ cho gói phòng gym (money-flow §2.4): chỉ khi gym vi phạm/đóng cửa/giao dịch lỗi.
  // Route có từ khi thiết kế lại money-flow nhưng trước đây chưa có UI admin nào gọi.
  refundGymMembership: async (
    membershipId: string,
    reason: "GYM_VIOLATION_SUSPENDED" | "GYM_CLOSED" | "TRANSACTION_ERROR",
  ) => {
    const { data } = await api.post(`/admin/gym-memberships/${membershipId}/refund`, { reason });
    return data;
  },

  // -- AI Observability --------------------------------------------------------

  getAIOverview: async () => {
    const { data } = await api.get("/admin/ai/overview");
    return data;
  },

  getAIRequests: async (params?: {
    filter?: "all" | "fallback" | "slow" | "warnings";
    intent?: string;
    page?: number;
    limit?: number;
  }) => {
    const query = new URLSearchParams();
    if (params?.filter && params.filter !== "all")
      query.set("filter", params.filter);
    if (params?.intent) query.set("intent", params.intent);
    if (params?.page) query.set("page", String(params.page));
    if (params?.limit) query.set("limit", String(params.limit));
    const qs = query.toString();
    const { data } = await api.get(`/admin/ai/requests${qs ? `?${qs}` : ""}`);
    return data;
  },

  getAIRequestDetail: async (id: string) => {
    const { data } = await api.get(`/admin/ai/requests/${id}`);
    return data;
  },

  getAIQueue: async () => {
    const { data } = await api.get("/admin/ai/queue");
    return data;
  },

  getAIErrors: async () => {
    const { data } = await api.get("/admin/ai/errors");
    return data;
  },

  getAIKnowledgePipeline: async () => {
    const { data } = await api.get("/admin/ai/knowledge");
    return data;
  },

  enqueueAIKnowledgeJob: async (
    kind: "local" | "pubmed" | "rss" | "web",
    params?: {
      embed?: boolean;
      force?: boolean;
      limit?: number;
      query?: string;
      sourceId?: string;
    },
  ) => {
    const { data } = await api.post(
      `/admin/ai/knowledge/jobs/${kind}`,
      params ?? {},
    );
    return data;
  },

  approveAIKnowledgeReview: async (
    reviewId: string,
    params?: { embed?: boolean },
  ) => {
    const { data } = await api.post(
      `/admin/ai/knowledge/review/${reviewId}/approve`,
      params ?? {},
    );
    return data;
  },

  rejectAIKnowledgeReview: async (
    reviewId: string,
    params?: { reason?: string },
  ) => {
    const { data } = await api.post(
      `/admin/ai/knowledge/review/${reviewId}/reject`,
      params ?? {},
    );
    return data;
  },

  scheduleAIKnowledgePipeline: async () => {
    const { data } = await api.post("/admin/ai/knowledge/schedule", {});
    return data;
  },

  clearAIKnowledgeSchedule: async () => {
    const { data } = await api.delete("/admin/ai/knowledge/schedule");
    return data;
  },

  // ── Quản lý đối tác phòng tập (Phase 2-5) ─────────────────────────────────────
  getGymManagementOverview: async () => {
    const { data } = await api.get("/admin/partners/overview-stats");
    return data?.data ?? data;
  },
  getPartnerQueue: async () => {
    const { data } = await api.get("/admin/partners/queue");
    return data?.data ?? data;
  },
  listPartners: async (status?: string) => {
    const { data } = await api.get("/admin/partners", { params: status ? { status } : undefined });
    return data?.data ?? data;
  },
  getPartner: async (id: string) => {
    const { data } = await api.get(`/admin/partners/${id}`);
    return data?.data ?? data;
  },
  createPartner: async (payload: {
    legalName: string; partnerKind?: "BUSINESS" | "INDIVIDUAL"; taxCode?: string; businessLicenseNo?: string;
    contactEmail: string; contactPhone?: string; commissionRateOverride?: number | null;
  }) => {
    const { data } = await api.post("/admin/partners", payload);
    return data?.data ?? data;
  },
  updatePartner: async (id: string, payload: Record<string, unknown>) => {
    const { data } = await api.patch(`/admin/partners/${id}`, payload);
    return data?.data ?? data;
  },
  getPartnerAuditLog: async (id: string) => {
    const { data } = await api.get(`/admin/partners/${id}/audit-log`);
    return data?.data ?? data;
  },
  provisionPartnerOwner: async (id: string) => {
    const { data } = await api.post(`/admin/partners/${id}/provision`, {});
    return data?.data ?? data;
  },
  resendPartnerInvitation: async (partnerId: string, invitationId: string) => {
    const { data } = await api.post(`/admin/partners/${partnerId}/invitations/${invitationId}/resend`, {});
    return data?.data ?? data;
  },
  revokePartnerInvitation: async (partnerId: string, invitationId: string) => {
    const { data } = await api.post(`/admin/partners/${partnerId}/invitations/${invitationId}/revoke`, {});
    return data?.data ?? data;
  },
  resetPartnerAccountPassword: async (accountId: string) => {
    const { data } = await api.post(`/admin/partner-accounts/${accountId}/reset-password`, {});
    return data?.data ?? data;
  },
  forceLogoutPartnerAccount: async (accountId: string) => {
    const { data } = await api.post(`/admin/partner-accounts/${accountId}/force-logout`, {});
    return data?.data ?? data;
  },
  revokePartnerAccountAsAdmin: async (accountId: string, reason?: string) => {
    const { data } = await api.delete(`/admin/partner-accounts/${accountId}`, { data: { reason } });
    return data?.data ?? data;
  },
  transferPartnerOwnership: async (partnerId: string, toAccountId: string, reason?: string) => {
    const { data } = await api.post(`/admin/partners/${partnerId}/transfer-ownership`, { toAccountId, reason });
    return data?.data ?? data;
  },
  viewAsPartner: async (id: string) => {
    const { data } = await api.get(`/admin/partners/${id}/view-as`);
    return data?.data ?? data;
  },

  // Phase 4 — hồ sơ thẩm định.
  listPartnerDocuments: async (id: string) => {
    const { data } = await api.get(`/admin/partners/${id}/documents`);
    return data?.data ?? data;
  },
  upsertPartnerDocument: async (id: string, docType: string, fileUrl: string) => {
    const { data } = await api.put(`/admin/partners/${id}/documents/${docType}`, { fileUrl });
    return data?.data ?? data;
  },
  verifyPartnerDocument: async (id: string, docType: string, decision: "VERIFIED" | "REJECTED", expiresAt?: string) => {
    const { data } = await api.post(`/admin/partners/${id}/documents/${docType}/verify`, { decision, expiresAt });
    return data?.data ?? data;
  },
  listPartnerContactLog: async (id: string) => {
    const { data } = await api.get(`/admin/partners/${id}/contact-log`);
    return data?.data ?? data;
  },
  addPartnerContactLog: async (id: string, payload: { channel: string; note: string; occurredAt?: string }) => {
    const { data } = await api.post(`/admin/partners/${id}/contact-log`, payload);
    return data?.data ?? data;
  },
  rejectPartner: async (id: string, reason: string) => {
    const { data } = await api.post(`/admin/partners/${id}/reject`, { reason });
    return data?.data ?? data;
  },
  reopenPartner: async (id: string) => {
    const { data } = await api.post(`/admin/partners/${id}/reopen`, {});
    return data?.data ?? data;
  },

  // Phase 5 — tạm khoá / chấm dứt / chiết khấu.
  suspendPartner: async (id: string, reason: string) => {
    const { data } = await api.post(`/admin/partners/${id}/suspend`, { reason });
    return data?.data ?? data;
  },
  unsuspendPartner: async (id: string) => {
    const { data } = await api.post(`/admin/partners/${id}/unsuspend`, {});
    return data?.data ?? data;
  },
  getTerminationImpact: async (id: string) => {
    const { data } = await api.get(`/admin/partners/${id}/termination-impact`);
    return data?.data ?? data;
  },
  terminatePartner: async (id: string, payload: { reason: string; memberPolicy: "SERVE_UNTIL_EXPIRY" | "PRORATED_REFUND" }) => {
    const { data } = await api.post(`/admin/partners/${id}/terminate`, payload);
    return data?.data ?? data;
  },
  getCommissionRate: async () => {
    const { data } = await api.get("/admin/commission-rate");
    return data?.data ?? data;
  },
  getCommissionRateHistory: async () => {
    const { data } = await api.get("/admin/commission-rate/history");
    return data?.data ?? data;
  },
  setCommissionRate: async (rate: number, effectiveFrom: string) => {
    const { data } = await api.post("/admin/commission-rate", { rate, effectiveFrom });
    return data?.data ?? data;
  },

  // GYM_MANAGEMENT master spec Phase 1 — verification axis, admin assignment, internal notes.
  setPartnerVerificationStatus: async (id: string, verificationStatus: string, notes?: string) => {
    const { data } = await api.patch(`/admin/partners/${id}/verification-status`, { verificationStatus, notes });
    return data?.data ?? data;
  },
  assignPartnerAdmin: async (id: string, assignedAdminId: string | null) => {
    const { data } = await api.patch(`/admin/partners/${id}/assigned-admin`, { assignedAdminId });
    return data?.data ?? data;
  },
  listPartnerInternalNotes: async (id: string) => {
    const { data } = await api.get(`/admin/partners/${id}/internal-notes`);
    return data?.data ?? data;
  },
  addPartnerInternalNote: async (id: string, text: string) => {
    const { data } = await api.post(`/admin/partners/${id}/internal-notes`, { text });
    return data?.data ?? data;
  },
  // Phase 1 — per-field "Request Changes" on a branch (does not change GymStatus).
  requestGymChanges: async (gymId: string, payload: { nameNote?: string; addressNote?: string }) => {
    const { data } = await api.post(`/admin/gyms/${gymId}/request-changes`, payload);
    return data?.data ?? data;
  },
  // GYM_BRANCH_FORM_SPEC.md, Phase 4: "Request Changes" RIÊNG theo hạng mục cho lần nộp wizard đầu tiên của chi
  // nhánh (PENDING_REVIEW), đưa nó về DRAFT. Khác requestGymChanges ở trên, chỉ sửa tên/địa chỉ và không đổi status.
  requestBranchChanges: async (gymId: string, issues: { category: import('../types').BranchReviewCategory; message: string }[]) => {
    const { data } = await api.post(`/admin/gyms/${gymId}/branch-review-issues`, { issues });
    return data?.data ?? data;
  },
  listBranchReviewIssues: async (gymId: string): Promise<import('../types').GymBranchReviewIssue[]> => {
    const { data } = await api.get(`/admin/gyms/${gymId}/branch-review-issues`);
    return data?.data ?? data;
  },

  // GYM_BRANCH_FORM_SPEC.md, Phase 6: workspace duyệt của admin. Wizard thu thập giờ mở cửa/tiện nghi/ảnh/giấy tờ
  // xác minh mà một dòng gym thô không mang (riêng facilities thì có, là cột thường trên các dòng của GET /admin/gyms).
  getGymHoursForAdmin: async (gymId: string): Promise<import('../types').GymOperatingHoursDay[]> => {
    const { data } = await api.get(`/admin/gyms/${gymId}/hours`);
    return data?.data ?? data;
  },
  listGymPhotosForAdmin: async (gymId: string): Promise<import('../types').GymPhoto[]> => {
    const { data } = await api.get(`/admin/gyms/${gymId}/photos`);
    return data?.data ?? data;
  },
  listBranchDocumentsForAdmin: async (
    gymId: string,
  ): Promise<{ documents: import('../types').GymBranchDocument[]; partnerContext: import('../types').PartnerDocumentContext[] }> => {
    const { data } = await api.get(`/admin/gyms/${gymId}/branch-documents`);
    return data?.data ?? data;
  },
  /** Returns a local `file://` URI, not a Blob — see the note above exportService. */
  fetchBranchDocumentFile: (token: string): Promise<string> => fetchPrivateEvidenceFile("/admin/branch-documents", token, "branch-document"),

  // GYM_MANAGEMENT master spec, Phase 5 — Khiếu nại/Vi phạm (một hàng đợi chung, mọi nguồn).
  listComplaints: async (status?: string) => {
    const { data } = await api.get("/admin/complaints", { params: status ? { status } : undefined });
    return data?.data ?? data;
  },
  getComplaint: async (id: string) => {
    const { data } = await api.get(`/admin/complaints/${id}`);
    return data?.data ?? data;
  },
  listPartnerComplaints: async (partnerId: string) => {
    const { data } = await api.get(`/admin/partners/${partnerId}/complaints`);
    return data?.data ?? data;
  },
  createComplaintAsAdmin: async (payload: {
    gymId: string;
    source: string;
    issueType: string;
    description: string;
    photoTokens?: string[];
    reporterUserId?: string | null;
  }) => {
    const { data } = await api.post("/admin/complaints", payload);
    return data?.data ?? data;
  },
  updateComplaintStatus: async (id: string, payload: { status: string; adminResponse?: string }) => {
    const { data } = await api.patch(`/admin/complaints/${id}/status`, payload);
    return data?.data ?? data;
  },
  assignComplaintAdmin: async (id: string, assignedAdminId: string | null) => {
    const { data } = await api.patch(`/admin/complaints/${id}/assigned-admin`, { assignedAdminId });
    return data?.data ?? data;
  },
  /** Returns a local `file://` URI, not a Blob — see the note above exportService. */
  fetchComplaintPhotoFile: (token: string): Promise<string> => fetchPrivateEvidenceFile("/admin/complaint-photos", token, "complaint-photo"),
};

export interface FoodCatalogItem {
  id: string;
  name: string;
  calories: number;
  protein: number;
  carbs: number;
  fats: number;
  imageUrl: string | null;
  source?: string;
  foodForm?: string | null;
  isSupplement?: boolean;
}

export const foodService = {
  search: async (q: string) => {
    const { data } = await api.get(`/food/search?q=${encodeURIComponent(q)}`);
    return data as FoodCatalogItem[];
  },

  // Product Completeness pass — Food Library browse page
  // (docs/features/PRODUCT_COMPLETENESS_IMPACT_ANALYSIS.md §7). Plain
  // paginated list off the same real USDA-backed `Food` table `search`
  // already reads — no parallel food data source.
  list: async (params?: {
    page?: number;
    limit?: number;
    // "protein-rich / carb-rich / fat-rich" sort (spec §18) — real,
    // computable from Food's own columns; not a fabricated food-group filter.
    sortBy?: "name" | "protein" | "carbs" | "fats";
    source?: string;
    foodForm?: string;
    isSupplement?: boolean;
    hasImage?: boolean;
  }) => {
    const qs = new URLSearchParams();
    if (params?.page) qs.set("page", String(params.page));
    if (params?.limit) qs.set("limit", String(params.limit));
    if (params?.sortBy) qs.set("sortBy", params.sortBy);
    if (params?.source) qs.set("source", params.source);
    if (params?.foodForm) qs.set("foodForm", params.foodForm);
    if (params?.isSupplement !== undefined) {
      qs.set("isSupplement", String(params.isSupplement));
    }
    if (params?.hasImage !== undefined) {
      qs.set("hasImage", String(params.hasImage));
    }
    const { data } = await api.get(
      `/food${qs.toString() ? `?${qs.toString()}` : ""}`,
    );
    return data as {
      foods: FoodCatalogItem[];
      pagination: { page: number; limit: number; total: number };
    };
  },

  getFilterOptions: async () => {
    const { data } = await api.get("/food/filter-options");
    return data as {
      sources: string[];
      foodForms: string[];
      supplementValues: boolean[];
    };
  },

  getById: async (id: string): Promise<FoodCatalogItem> => {
    const { data } = await api.get(`/food/${id}`);
    return data;
  },
};

// Goal <-> Plan sync gap (docs/audit/nutrition-ai-current-flow-audit.md,
// câu 6) — mirrors backend's GoalPlanConsistencyResult
// (nutrition-goal-plan-consistency.service.ts).
export interface NutritionGoalPlanConsistency {
  status:
    | "NO_ACTIVE_GOAL"
    | "NO_ACTIVE_PROGRAM"
    | "MATCHED"
    | "STALE_GOAL_CHANGED"
    | "MACRO_MISMATCH"
    | "LOW_CONFIDENCE";
  activeGoal: {
    id: string;
    calories: number;
    protein: number;
    carbs: number;
    fat: number;
    goalMode: string;
  } | null;
  activeProgram: {
    id: string;
    name: string;
    dailyCaloriesTarget: number | null;
    proteinTargetGrams: number | null;
    carbTargetGrams: number | null;
    fatTargetGrams: number | null;
  } | null;
  mismatches: Array<{
    field: "calories" | "protein" | "carbs" | "fat";
    planValue: number;
    goalValue: number;
    diff: number;
  }>;
  recommendedAction: string;
}

export interface NutritionDailySummary {
  targetCalories: number;
  targetProtein: number;
  targetCarbs: number;
  targetFat: number;
  consumedCalories: number;
  consumedProtein: number;
  consumedCarbs: number;
  consumedFat: number;
  remainingCalories: number;
  remainingProtein: number;
  remainingCarbs: number;
  remainingFat: number;
}

export interface FoodSuggestionItem {
  foodId: string;
  foodName: string;
  quantityG: number;
  calories: number;
  protein: number;
  carbs: number;
  fat: number;
}

export interface FoodSuggestionOption {
  label: string;
  items: FoodSuggestionItem[];
  sideNote: string;
  totalCalories: number;
  totalProtein: number;
  totalCarbs: number;
  totalFat: number;
}

export interface FoodSuggestionsResponse {
  date: string;
  remainingCalories: number;
  remainingProtein: number;
  budgetLevel: NutritionBudgetLevel;
  region?: NutritionRegion | null;
  options: FoodSuggestionOption[];
}

export type NutritionBudgetLevel = "LOW" | "NORMAL" | "FLEXIBLE";
export type NutritionRegion = "BAC" | "TRUNG" | "NAM";

export type SubstituteMode = "REPLACE" | "CHEAPER" | "HIGHER_PROTEIN" | "VEGETARIAN";

export interface FoodSubstituteResult {
  role: "PROTEIN" | "CARB";
  mode: SubstituteMode;
  candidates: FoodSuggestionItem[];
  note: string;
}

export const nutritionService = {
  getLogs: async (startDate?: string, endDate?: string, mealType?: string) => {
    const params = new URLSearchParams();
    if (startDate) params.append("startDate", startDate);
    if (endDate) params.append("endDate", endDate);
    if (mealType) params.append("mealType", mealType);
    const { data } = await api.get(`/nutrition?${params.toString()}`);
    return data;
  },
  createLog: async (log: any) => {
    const { data } = await api.post("/nutrition", log);
    return data;
  },
  // 14B.3: dùng PATCH, là method duy nhất fitness-service định tuyến cho `/nutrition/:id`. Web (và bản copy này
  // trước đó) gửi PUT, bị 404 ("Cannot PUT"), nên sửa log chưa từng hoạt động trên web.
  updateLog: async (id: string, log: any) => {
    const { data } = await api.patch(`/nutrition/${id}`, log);
    return data;
  },
  deleteLog: async (id: string) => {
    const { data } = await api.delete(`/nutrition/${id}`);
    return data;
  },
  getCurrentProgram: async () => {
    const { data } = await api.get("/nutrition/plans/current");
    return data?.data ?? null;
  },

  getMonthlySummary: async (
    startDate: string,
    endDate: string,
  ): Promise<
    Array<{
      date: string;
      status: "completed" | "partial" | "in_progress" | "skipped" | "pending";
      completedMeals: number;
      partialMeals: number;
      totalMeals: number;
      calories: number;
    }>
  > => {
    const { data } = await api.get(
      `/nutrition/monthly-summary?startDate=${startDate}&endDate=${endDate}`,
    );
    return data?.data ?? [];
  },

  getDailyTask: async (
    date?: string,
  ): Promise<{
    hasProgram: boolean;
    date: string;
    program: any | null;
    day: any | null;
    meals: any[];
    actualProgress: {
      calories: number;
      protein: number;
      carbs: number;
      fat: number;
    } | null;
    dailySummary: NutritionDailySummary | null;
    message?: string;
  }> => {
    const qs = date ? `?date=${date}` : "";
    const { data } = await api.get(`/nutrition/daily-task${qs}`);
    return (
      data?.data ?? {
        hasProgram: false,
        date: date ?? "",
        program: null,
        day: null,
        meals: [],
        actualProgress: null,
        dailySummary: null,
      }
    );
  },

  getFoodSuggestions: async (
    date?: string,
    budgetLevel?: NutritionBudgetLevel,
  ): Promise<FoodSuggestionsResponse> => {
    const params = new URLSearchParams();
    if (date) params.set("date", date);
    if (budgetLevel) params.set("budgetLevel", budgetLevel);
    const qs = params.toString() ? `?${params.toString()}` : "";
    const { data } = await api.get(`/nutrition/food-suggestions${qs}`);
    return (
      data?.data ?? {
        date: date ?? "",
        remainingCalories: 0,
        remainingProtein: 0,
        budgetLevel: budgetLevel ?? "NORMAL",
        options: [],
      }
    );
  },

  applyFoodSuggestion: async (
    date: string,
    items: FoodSuggestionItem[],
  ): Promise<{ created: number }> => {
    const { data } = await api.post("/nutrition/food-suggestions/apply", { date, items });
    return data?.data ?? { created: 0 };
  },

  getFoodSubstitute: async (
    item: Pick<FoodSuggestionItem, "foodId" | "foodName" | "quantityG" | "calories" | "protein">,
    mode: SubstituteMode,
  ): Promise<FoodSubstituteResult> => {
    const { data } = await api.post("/nutrition/food-suggestions/substitute", { ...item, mode });
    return data?.data ?? { role: "PROTEIN", mode, candidates: [], note: "" };
  },

  upsertMealCompletion: async (
    mealId: string,
    date: string,
    status: "COMPLETED" | "PARTIAL" | "SKIPPED" | "PENDING",
    opts?: {
      percentConsumed?: number;
      overrideCalories?: number;
      overrideProtein?: number;
      overrideCarbs?: number;
      overrideFat?: number;
    },
  ) => {
    const { data } = await api.post("/nutrition/meal-completions", {
      mealId,
      date,
      status,
      ...opts,
    });
    return data?.data ?? data;
  },

  deleteMealCompletion: async (mealId: string, date: string) => {
    const { data } = await api.delete(
      `/nutrition/meal-completions?mealId=${mealId}&date=${date}`,
    );
    return data?.data ?? data;
  },
  getGoal: async () => {
    const { data } = await api.get("/nutrition/goals");
    return data as {
      id?: string;
      calories: number;
      protein: number;
      carbs: number;
      fat: number;
      waterMl: number | null;
      goalMode?: "RECOMMENDED" | "CUSTOM";
    };
  },
  // Gợi ý mục tiêu do AI/hệ thống tính từ hồ sơ + InBody (cùng endpoint web dùng cho "AI đề xuất"). Chưa đủ dữ liệu thì
  // trả insufficient_data kèm các trường còn thiếu — không bao giờ trả số mặc định giả.
  getTargetPreview: async (fresh = false) => {
    const { data } = await api.get("/nutrition/target-preview", { params: fresh ? { fresh: "true" } : undefined });
    return data as
      | { status: "ACTIVE_GOAL"; goalId: string; calories: number; protein: number; carbs: number; fat: number }
      | {
          status: "COMPUTED";
          calories: number;
          protein: number;
          carbs: number;
          fat: number;
          waterMl?: number;
          professionalReviewRequired?: boolean;
          goalTargetConflict?: { goal: string; currentWeight: number; targetWeight: number };
        }
      | { status: "insufficient_data"; missingFields: string[] };
  },
  upsertGoal: async (goal: {
    calories: number;
    protein: number;
    carbs: number;
    fat: number;
    waterMl?: number;
    goalMode?: "RECOMMENDED" | "CUSTOM";
  }) => {
    // Response có dạng { goal, planConsistency }: planConsistency cho UI hiện ngay banner "kế hoạch có thể không còn
    // khớp" sau khi lưu, thay vì chỉ biết ở lần tải trang sau.
    const { data } = await api.put("/nutrition/goals", goal);
    return data as { goal: any; planConsistency: NutritionGoalPlanConsistency };
  },
  // Phase 2 — minimal version-history view (Current/Previous/Changed
  // date/Reason). newest-first; the ACTIVE row is history[0].
  getGoalHistory: async () => {
    const { data } = await api.get("/nutrition/goals/history");
    return (data?.history ?? []) as Array<{
      id: string;
      calories: number;
      protein: number;
      carbs: number;
      fat: number;
      status: "ACTIVE" | "SUPERSEDED";
      validFrom: string;
      triggeredBy: string | null;
      reason: string | null;
      goalMode?: "RECOMMENDED" | "CUSTOM";
    }>;
  },
  // Goal <-> Plan sync gap (docs/audit/nutrition-ai-current-flow-audit.md,
  // câu 6) — read-only, never archives/regenerates anything.
  getActiveState: async () => {
    const { data } = await api.get("/nutrition/active-state");
    return data as NutritionGoalPlanConsistency;
  },
  updateProgram: async (
    programId: string,
    patch: { name?: string; goal?: string; dailyCaloriesTarget?: number },
  ) => {
    const { data } = await api.patch(`/nutrition/programs/${programId}`, patch);
    return data?.data ?? data;
  },
  deleteProgram: async (programId: string) => {
    const { data } = await api.delete(`/nutrition/programs/${programId}`);
    return data;
  },
  addMealItem: async (
    mealId: string,
    item: {
      foodId?: string;
      customFoodName?: string;
      name?: string;
      quantity: number;
      unit?: string;
      calories: number;
      protein: number;
      carbs: number;
      fat: number;
    },
  ) => {
    const { data } = await api.post(
      `/nutrition/program-meals/${mealId}/items`,
      item,
    );
    return data?.data ?? data;
  },
  updateMealItem: async (
    itemId: string,
    patch: {
      quantity?: number;
      unit?: string;
      calories?: number;
      protein?: number;
      carbs?: number;
      fat?: number;
      notes?: string;
    },
  ) => {
    const { data } = await api.patch(
      `/nutrition/program-meal-items/${itemId}`,
      patch,
    );
    return data?.data ?? data;
  },
  deletePlanMeal: async (mealId: string) => {
    const { data } = await api.delete(`/nutrition/plan-meals/${mealId}`);
    return data?.data ?? data;
  },

  deactivateNutritionProgram: async (
    programId: string,
  ): Promise<{ archived: boolean; hadCompletedMeals: boolean }> => {
    const { data } = await api.post(
      `/nutrition/programs/${programId}/deactivate`,
    );
    return data?.data ?? data;
  },

  deleteMealItem: async (itemId: string) => {
    const { data } = await api.delete(
      `/nutrition/program-meal-items/${itemId}`,
    );
    return data;
  },
};

export interface PTServicePackage {
  id: string;
  ptUserId: string;
  name: string;
  description: string | null;
  sessionCount: number;
  price: string;
  sessionMode: "ONLINE" | "OFFLINE";
  sessionDurationMinutes: number;
  validityDays: number | null;
  isActive: boolean;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export const ptServicePackageService = {
  getPackagesForPT: async (ptUserId: string) => {
    // Backend trả { packages: [...] } nhưng nơi gọi (PTDiscoveryPage) luôn mong một mảng trần, nên danh sách gói của
    // mọi PT từng hiển thị rỗng ("Liên hệ huấn luyện viên để biết chi tiết giá.") dù có bao nhiêu gói thật. Lỗi thật,
    // phát hiện khi test luồng thuê PT; bóc ra ở đây cho khớp thứ nơi gọi dùng.
    const { data } = await api.get(`/profile/pts/${ptUserId}/service-packages`);
    return data.packages ?? [];
  },
  // Góc nhìn của chính PT: gồm cả gói đã lưu trữ. Route có ở backend (controller + service) nhưng chưa được khai báo
  // route nào trỏ tới, nên mọi lệnh gọi từng bị 404; UI khi đó hiện gói mẫu tĩnh không có thật.
  getMyPackages: async (): Promise<{ packages: PTServicePackage[] }> => {
    const { data } = await api.get("/profile/me/service-packages");
    return data;
  },
  createPackage: async (payload: {
    name: string;
    description?: string;
    sessionCount: number;
    price: number;
    sessionMode: "ONLINE" | "OFFLINE";
    sessionDurationMinutes?: number;
    validityDays?: number;
  }): Promise<{ package: PTServicePackage }> => {
    const { data } = await api.post("/profile/me/service-packages", payload);
    return data;
  },
  updatePackage: async (
    id: string,
    payload: Partial<{
      name: string;
      description: string;
      sessionCount: number;
      price: number;
      sessionMode: "ONLINE" | "OFFLINE";
      sessionDurationMinutes: number;
      validityDays: number | null;
      isActive: boolean;
    }>,
  ): Promise<{ package: PTServicePackage }> => {
    const { data } = await api.patch(`/profile/me/service-packages/${id}`, payload);
    return data;
  },
  // Lưu trữ mềm: backend không bao giờ xoá cứng gói (hợp đồng đã ký tham chiếu tới nó).
  archivePackage: async (id: string): Promise<{ archived: boolean; hasActiveContracts: boolean }> => {
    const { data } = await api.delete(`/profile/me/service-packages/${id}`);
    return data;
  },
};

export type TerminateContractReason = "CLIENT_CANCELLED" | "PT_CANCELLED" | "PT_REPEATED_NO_SHOW";

export type TerminateContractOptions = {
  /** Chỉ khi client huỷ: client đã được cho thấy lối thoát không phí; nếu luật đã đổi, server trả 409 thay vì tính phí. */
  expectNoPenalty?: boolean;
};

export type TerminateContractResult = {
  contractId?: string;
  reason?: string;
  /** True khi server kết thúc hợp đồng theo điều kiện không phí (PT đang bị hạn chế). */
  exitWithoutPenalty?: boolean;
  alreadyTerminated?: boolean;
  settlement?: { refund?: string | number | null } | null;
};

/** `GET /contracts/:id/money-breakdown`: bản xem trước do server tính; các số tiền về dạng chuỗi. */
export type ContractMoneyBreakdownResponse = {
  refundIfCancelledNow?: string | number | null;
  /** Chỉ đúng `true` khi PT đang bị hạn chế và client được rời đi không mất phí. */
  canExitWithoutPenalty?: boolean;
  exitReasonIfCancelledNow?: string | null;
  /** Các buổi PT đã báo hoàn thành nhưng còn chờ client xác nhận hoặc đánh giá. */
  unresolvedSessions?: number;
  unresolvedAmountHeld?: string | number | null;
  [key: string]: unknown;
};

export const contractService = {
  // New contract request flow
  requestContract: async (requestData: {
    ptUserId: string;
    packageId: string;
    clientMessage?: string;
    gymId?: string;
    acknowledgedLowAvailability?: boolean;
    /** `version` của gói đang hiện trên màn; gói đã đổi thì server trả 409 PACKAGE_CHANGED kèm bản hiện tại. */
    expectedPackageVersion?: number;
    /** N15M-14: client đã chấp nhận cảnh báo "địa điểm ngoài Gymini" (offline/hybrid mà không có phòng gym của Gymini). */
    acknowledgedIndependentVenue?: boolean;
  }) => {
    // N15M-14 (giai đoạn chuyển tiếp): bản build này biết bước đồng ý về địa điểm. Server chỉ chấp nhận request thiếu cờ
    // này từ app KHÔNG có header (bản cài cũ), nên client mới bỏ qua hộp thoại vẫn bị từ chối.
    const { data } = await api.post("/contracts/request", requestData, { headers: { "X-Gymini-Venue-Consent": "1" } });
    return data;
  },
  // Phase 3 / P3.6 — read-only. Branches the client could pick for this PT + package, with the
  // client's own membership facts per branch (and, once the backend sends it, `eligibility`).
  getGymOptions: async (ptUserId: string, packageId: string) => {
    const { data } = await api.get("/contracts/gym-options", { params: { ptUserId, packageId } });
    return data;
  },
  // Phase 3 / P3.6 — read-only summary of a PENDING_PAYMENT contract (amount, deadline, re-check).
  getCheckoutContext: async (id: string) => {
    const { data } = await api.get(`/contracts/${id}/checkout-context`);
    return data;
  },
  acceptContract: async (id: string) => {
    const { data } = await api.patch(`/contracts/${id}/accept`);
    return data;
  },
  rejectContract: async (id: string, reason: string) => {
    const { data } = await api.patch(`/contracts/${id}/reject`, { reason });
    return data;
  },
  // Rút/huỷ TRƯỚC khi có tiền nào được chốt (PENDING_REVIEW / PENDING_PAYMENT): chỉ đổi trạng thái,
  // không có gì để hoàn vì chưa từng thanh toán.
  cancelContract: async (id: string, reason: string) => {
    const { data } = await api.patch(`/contracts/${id}/cancel`, { reason });
    return data;
  },
  // Kết thúc hợp đồng ACTIVE (đã thanh toán) và chia tiền cho các bên theo công thức của lý do chấm dứt, xem
  // docs/money-flow.md §3.3–3.6. CLIENT_CANCELLED hoàn 90% giá trị chưa dùng (phạt 10%); PT_REPEATED_NO_SHOW
  // (Vòng 4 / Phase E2) hoàn 100%, backend tự đếm lại các lần PT vắng đã xác nhận trước khi cho phép, không tin lệnh gọi này.
  // `expectNoPenalty` (chỉ khi client huỷ): client đã được cho thấy lối thoát không phí. Nếu điều kiện đó không còn,
  // server trả 409 PT_RESTRICTION_LIFTED thay vì lặng lẽ tính phí.
  terminateContract: async (
    id: string,
    reason: TerminateContractReason,
    options?: TerminateContractOptions,
  ): Promise<TerminateContractResult> => {
    const { data } = await api.post(`/contracts/${id}/terminate`, {
      reason,
      ...(options?.expectNoPenalty ? { expectNoPenalty: true } : {}),
    });
    return data;
  },
  // Xem trước (chỉ đọc) số tiền một lần chấm dứt CLIENT_CANCELLED sẽ trả ngay lúc này; hiện trước khi client xác nhận
  // để họ thấy số hoàn thật chứ không phải ước đoán.
  getMoneyBreakdown: async (id: string): Promise<ContractMoneyBreakdownResponse> => {
    const { data } = await api.get(`/contracts/${id}/money-breakdown`);
    return data;
  },
  getEarnings: async () => {
    const { data } = await api.get("/contracts/pt/earnings");
    return data;
  },

  // Existing methods
  getByPT: async (status?: string) => {
    const params = status ? `?status=${status}` : "";
    const { data } = await api.get(`/contracts/pt${params}`);
    return data;
  },
  getByClient: async (status?: string) => {
    const params = status ? `?status=${status}` : "";
    const { data } = await api.get(`/contracts/client${params}`);
    return data;
  },
  getById: async (id: string) => {
    const { data } = await api.get(`/contracts/${id}`);
    return data;
  },
  create: async (contractData: any) => {
    const { data } = await api.post("/contracts", contractData);
    return data;
  },
  updateStatus: async (id: string, status: string) => {
    const { data } = await api.patch(`/contracts/${id}/status`, { status });
    return data;
  },
  update: async (id: string, contractData: any) => {
    const { data } = await api.put(`/contracts/${id}`, contractData);
    return data;
  },
  logSession: async (id: string) => {
    const { data } = await api.post(`/contracts/${id}/session`);
    return data;
  },

  getPdfUrl: (contractId: string) => `${API_URL}/contracts/${contractId}/pdf`,
  // Phase 4: thanh toán hợp đồng PENDING_PAYMENT (comment cũ ghi "qua ví", nhưng code bắt đầu checkout cổng thanh toán).
  // Response mang redirectUrl chứ không phải một khoản thanh toán đã chốt.
  pay: async (contractId: string, provider?: string) => {
    const { data } = await api.post(
      `/contracts/${contractId}/pay`,
      provider ? { provider } : {},
      MOBILE_CHECKOUT,
    );
    return data;
  },
  // Roadmap P4.1 "Notifications/reminders" (§27) — PT sends a feedback
  // message to their client on an active contract.
  sendFeedback: async (contractId: string, text: string) => {
    const { data } = await api.post(`/contracts/${contractId}/feedback`, { text });
    return data;
  },
};

// Phase 6 of docs/SESSION_FEEDBACK_AND_PT_PLAN_AUDIT.md — PT/coach access to
// a client's fitness data + plan assignment, built on the existing Contract
// relationship (routed through the gateway's /coach -> fitness-service).
// 14B.2 (PG-A5) — widened to web's shape: latest assessment, nutrition goal/plan/consistency and the
// pending AI nutrition decision a coach may act on, plus the InBody trend for the progress card.
export interface CoachClientSummary {
  activeCycle: TrainingCycle | null;
  cycleSummary: CycleSummary | null;
  feedbackSummary: CycleFeedbackSummary | null;
  priorDecisions: CycleDecision[];
  // PT Coaching Workspace phase §21 — the training-side CycleAssessment's
  // own reasoning (decision + AI-summary + reason codes), reusing exactly
  // the fields the client's own Journey UI already reads. Never a new
  // decision engine, never raw chain-of-thought.
  latestAssessment?: {
    decision: string | null;
    aiSummary: string | null;
    reasonCodes: string[] | null;
    confidenceScore: number | null;
  } | null;
  // AI Nutrition Cycle Engine (Gymini) — spec §XXIII PT nutrition workflow.
  nutrition?: {
    activeGoal: {
      calories: number;
      protein: number;
      carbs: number;
      fat: number;
      triggeredBy: string | null;
      goalMode: string;
      validFrom?: string;
    } | null;
    // PT Coaching Workspace phase §19 — the actual meal plan (distinct
    // from the goal) plus its live consistency status against the
    // current goal, reusing nutrition-goal-plan-consistency.service.ts
    // verbatim (never a second consistency check).
    activeProgram?: {
      id: string;
      name: string;
      dailyCaloriesTarget: number | null;
      proteinTargetGrams: number | null;
      carbTargetGrams: number | null;
      fatTargetGrams: number | null;
      sourceGoalId: string | null;
      createdAt: string;
    } | null;
    consistency?: NutritionGoalPlanConsistency | null;
    latestNutritionDecision: {
      assessmentId: string | null;
      decision: string | null;
      confidence: string | null;
      headline: string | null;
      explanation: string | null;
      userDecision: string;
      reviewedAt: string | null;
      reviewedByRole: string | null;
      ptNote: string | null;
      // Phase 2 — true only when there's a real, still-actionable proposal
      // (PENDING + proposedChanges present) for a PT to Approve/Modify/Reject.
      canPtAct: boolean;
    } | null;
  };
}

export interface CoachClientProgress {
  latest: { date: string; weight: number; bodyFatPct: number | null; muscleMass: number | null } | null;
  recent: { date: string; weight: number; bodyFatPct: number | null; muscleMass: number | null }[];
}

// Named ptCoachService (not coachService) — that name is already taken by
// the unrelated AI Coach chat service above.
export const ptCoachService = {
  getClientSummary: async (clientId: string) => {
    const { data } = await api.get<CoachClientSummary>(`/coach/clients/${clientId}/summary`);
    return data;
  },
  // §23/§32 — lazy-loaded only when the Progress tab is opened.
  getClientProgress: async (clientId: string) => {
    const { data } = await api.get<CoachClientProgress>(`/coach/clients/${clientId}/progress`);
    return data;
  },
  createAndAssignPlan: async (
    clientId: string,
    input: {
      name: string;
      goal?: string | null;
      durationWeeks: number;
      daysPerWeek: number;
      startDate: string;
      repeatWeeks?: number;
      selectedWeekdays: number[];
      replaceExisting?: boolean;
      days: Array<{
        dayNumber: number;
        title: string;
        description?: string | null;
        exercises: Array<{ exerciseId: string; order?: number; sets?: number; reps?: number; restSeconds?: number; notes?: string | null }>;
      }>;
    },
  ) => {
    const { data } = await api.post(`/coach/clients/${clientId}/plans`, input);
    return data;
  },
  // Phase 7 of docs/SESSION_FEEDBACK_AND_PT_PLAN_AUDIT.md — AI draft only;
  // never assigns anything. The PT reviews/edits the returned days before
  // (optionally) submitting them via createAndAssignPlan above.
  generatePlanDraft: async (
    clientId: string,
    input: { ptNotes?: string; daysPerWeek: number; durationWeeks: number },
  ) => {
    const { data } = await api.post<{
      days: Array<{
        dayNumber: number;
        title: string;
        exercises: Array<{ exerciseId: string; exerciseName: string; order: number; sets: number; reps: number; note?: string }>;
      }>;
      dataGaps: string[];
      warnings: string[];
      summaryForPt: string;
    }>(`/coach/clients/${clientId}/plan-draft`, input, { timeout: 90000 });
    return data;
  },

  // 14B.2 (PG-A5) — ported from web. Each is an audited, server-checked coach action; only the
  // diet-break trigger creates a new proposal, and that one still waits on the client.
  // AI Nutrition Cycle Engine (Gymini) — Phase 2 PT Approve/Modify/Reject
  // (spec §XXIII). `cycleId` is the client's cycle carrying the pending
  // recommendation — read it off getClientSummary().activeCycle.id.
  approveNutritionRecommendation: async (clientId: string, cycleId: string, assessmentId?: string) => {
    const { data } = await api.post(
      `/coach/clients/${clientId}/cycles/${cycleId}/nutrition-recommendation/approve`,
      { assessmentId },
    );
    return data;
  },
  rejectNutritionRecommendation: async (clientId: string, cycleId: string, assessmentId?: string, note?: string) => {
    const { data } = await api.post(
      `/coach/clients/${clientId}/cycles/${cycleId}/nutrition-recommendation/reject`,
      { assessmentId, note },
    );
    return data;
  },
  modifyNutritionRecommendation: async (
    clientId: string,
    cycleId: string,
    modifiedGoal: { calories: number; protein: number; carbs: number; fat: number },
    assessmentId?: string,
    note?: string,
  ) => {
    const { data } = await api.post(
      `/coach/clients/${clientId}/cycles/${cycleId}/nutrition-recommendation/modify`,
      { ...modifiedGoal, assessmentId, note },
    );
    return data;
  },
  // Diet break / maintenance-phase modeling — PT-initiated trigger
  // (2026-09-07). Creates a real new PENDING nutrition recommendation (the
  // client still accepts/rejects it through the normal review UI) proposing
  // the client's real, freshly-computed maintenance calories.
  triggerDietBreakRecommendation: async (clientId: string, cycleId: string, note?: string) => {
    const { data } = await api.post(
      `/coach/clients/${clientId}/cycles/${cycleId}/nutrition-recommendation/trigger-diet-break`,
      { note },
    );
    return data;
  },

  // WB-13 — a coach's read-only view of their client's roadmap, plus the one thing a coach may
  // write: a DRAFT the CLIENT then reviews. Returns the active roadmap and any pending draft
  // separately so the UI can tell "no roadmap at all" apart from "a draft is already waiting on
  // the client", and never offers to create a second redundant draft.
  getClientRoadmap: async (
    clientId: string,
  ): Promise<{ activeRoadmap: FitnessRoadmapProjection | null; pendingDraft: FitnessRoadmapProjection | null }> => {
    const { data } = await api.get(`/coach/clients/${clientId}/roadmap`);
    return data;
  },
  // Only the CLIENT can activate, advance, rebuild or archive a roadmap (Phase 0.3's boundary) —
  // a coach proposes, nothing more.
  createRoadmapDraft: async (
    clientId: string,
    input: { name: string; goalType: string; plannedStartAt: string; plannedEndAt?: string },
  ): Promise<FitnessRoadmapProjection> => {
    const { data } = await api.post<FitnessRoadmapProjection>(`/coach/clients/${clientId}/roadmap/draft`, input);
    return data;
  },
};

export const sessionService = {
  bookSession: async (
    contractId: string,
    sessionData: {
      scheduledDate: string;
      scheduledTime: string;
      durationMin?: number;
      sessionMode?: string;
      location?: string;
      notes?: string;
    },
  ) => {
    const { data } = await api.post("/sessions", {
      contractId,
      ...sessionData,
    });
    return data;
  },
  /** Several slots of one contract in one all-or-nothing request. Rejection: err.response.data.slotErrors = [{ index, error, code? }]. */
  bookSessionsBatch: async (
    contractId: string,
    batch: {
      slots: Array<{ scheduledDate: string; scheduledTime: string }>;
      sessionMode?: string;
      location?: string;
      notes?: string;
    },
  ) => {
    const { data } = await api.post("/sessions/batch", { contractId, ...batch });
    return data as { sessions: unknown[] };
  },
  getContractSessions: async (contractId: string) => {
    const { data } = await api.get(`/sessions/contract/${contractId}`);
    return data;
  },
  /** `as` splits the calendars of a PT who also trains as a client: "pt" = sessions I teach, "client" = sessions I attend. */
  getMyUpcoming: async (as?: "pt" | "client") => {
    const { data } = await api.get("/sessions/upcoming", as ? { params: { as } } : undefined);
    return data;
  },
  confirmSession: async (id: string) => {
    const { data } = await api.patch(`/sessions/${id}/confirm`);
    return data;
  },
  // Money-flow plan 4.1: the CLIENT's side of confirming/disputing what the PT reported —
  // distinct from confirmSession above (PT accepting a REQUESTED booking).
  listPendingConfirmation: async () => {
    const { data } = await api.get("/sessions/pending-confirmation");
    return data;
  },
  clientConfirmSession: async (id: string) => {
    const { data } = await api.post(`/sessions/${id}/confirm`);
    return data;
  },
  disputeSession: async (id: string, reason: string) => {
    const { data } = await api.post(`/sessions/${id}/dispute`, { reason });
    return data;
  },
  // Money-flow plan 4.3 — client reports the PT never showed up, and the PT's response.
  reportPtNoShow: async (id: string, reason: string) => {
    const { data } = await api.post(`/sessions/${id}/report-no-show`, { reason });
    return data;
  },
  respondToNoShowReport: async (id: string, response: "AGREE" | "DENY", note?: string) => {
    const { data } = await api.post(`/sessions/${id}/respond-no-show`, { response, note });
    return data;
  },
  listNoShowReports: async () => {
    const { data } = await api.get("/sessions/no-show-reports");
    return data;
  },
  completeSession: async (id: string, ptNotes?: string) => {
    const { data } = await api.patch(`/sessions/${id}/complete`, { ptNotes });
    return data;
  },
  cancelSession: async (id: string, reason: string) => {
    const { data } = await api.patch(`/sessions/${id}/cancel`, { reason });
    return data;
  },
  markNoShow: async (id: string, noShowBy: "CLIENT" | "PT") => {
    const { data } = await api.patch(`/sessions/${id}/no-show`, { noShowBy });
    return data;
  },
  reviewSession: async (id: string, rating: number, comment?: string) => {
    const { data } = await api.post(`/sessions/${id}/review`, {
      rating,
      comment,
    });
    return data;
  },
  // Mirror-image of reviewSession — PT rates the client instead of the client rating the PT.
  reviewClient: async (id: string, rating: number, comment?: string) => {
    const { data } = await api.post(`/sessions/${id}/review-client`, {
      rating,
      comment,
    });
    return data;
  },
  requestReschedule: async (id: string, proposedStartAt: string, proposedEndAt: string, reason: string) => {
    const { data } = await api.post(`/sessions/${id}/reschedule`, {
      proposedStartAt,
      proposedEndAt,
      reason,
    });
    return data;
  },
  /**
   * Full proposal history for a session — who moved it, when, and why.
   *
   * Needed because `/sessions/upcoming` attaches only the PENDING proposal: the count of moves a
   * session has already used (max 2, server-enforced) can only be read here.
   */
  getRescheduleHistory: async (sessionId: string) => {
    const { data } = await api.get(`/sessions/${sessionId}/reschedule-history`);
    return data;
  },
  respondToReschedule: async (requestId: string, action: "ACCEPT" | "REJECT", responseNote?: string) => {
    const { data } = await api.post(`/sessions/reschedules/${requestId}/respond`, {
      action,
      responseNote,
    });
    return data;
  },
  /** The proposer withdraws their own PENDING proposal (server: proposer only, 409 once it has been answered). */
  cancelReschedule: async (requestId: string) => {
    const { data } = await api.delete(`/sessions/reschedules/${requestId}`);
    return data;
  },
  joinSession: async (id: string) => {
    const { data } = await api.post(`/sessions/${id}/join`);
    return data as {
      sessionId: string;
      otherUserId: string;
      sessionMode: string;
      status: string;
      scheduledStartAt: string;
      scheduledEndAt: string;
      joinToken: string;
      // Open-room fields (booking.service.ts's joinSession) — let the room UI show a live
      // countdown / closing warning without hardcoding or re-deriving these itself.
      roomOpensAt: string;
      roomClosesAt: string;
      ptLateAfter: string;
    };
  },
};

export const availabilityService = {
  getAvailability: async (ptUserId: string) => {
    const { data } = await api.get(`/availability/${ptUserId}`);
    return data;
  },
  setAvailability: async (
    slots: Array<{
      dayOfWeek: string;
      startTime: string;
      endTime: string;
    }>,
  ) => {
    const { data } = await api.put("/availability/me", { slots });
    return data;
  },
  getExceptions: async () => {
    const { data } = await api.get("/availability/me/exceptions");
    return data;
  },
  addException: async (date: string, reason?: string) => {
    const { data } = await api.post("/availability/me/exceptions", {
      date,
      reason,
    });
    return data;
  },
  addPlanningException: async (date: string, reason?: string) => {
    const { data } = await api.post("/availability/me/planning-exceptions", { date, reason });
    return data;
  },
  removeException: async (id: string) => {
    const { data } = await api.delete(`/availability/me/exceptions/${id}`);
    return data;
  },
  getAvailableSlots: async (ptUserId: string, date: string) => {
    const { data } = await api.get(
      `/availability/${ptUserId}/slots?date=${date}`,
    );
    return data;
  },
  getBookableSlots: async (ptUserId: string, date: string) => {
    const { data } = await api.get(`/availability/${ptUserId}/slots?date=${date}&bookableOnly=true`);
    return data as string[];
  },
};

/**
 * WB-15/16: luồng đối tác phòng gym tự onboarding, port từ `services/partnerApplication.ts` của web.
 *
 * `accessState` là nguồn quyết định định tuyến cho cả không gian chủ gym: gym-service suy ra nó từ trạng thái đối tác
 * + xác minh + trạng thái tài khoản + onboardingCompletedAt (partner-application.state.ts `deriveAccessState`), và các
 * route vận hành cũng được chặn theo chính giá trị đó ở server. App không bao giờ tự quyết ai đó "đã đủ điều kiện".
 */
export type PartnerAccessState =
  | "LEGACY"
  | "SETUP_INCOMPLETE"
  | "RESTRICTED"
  | "ONBOARDING"
  | "UNDER_REVIEW"
  | "CHANGES_REQUESTED"
  | "REJECTED"
  | "APPROVED_PAYOUT_PENDING"
  | "ACTIVE"
  | "SUSPENDED"
  | "TERMINATED";

export interface PartnerAccessStatus {
  accessState: PartnerAccessState;
  editable: boolean;
  partnerId: string | null;
  role: string | null;
}

export type PartnerRepresentativeRole =
  | "GYM_OWNER"
  | "CO_FOUNDER"
  | "LEGAL_REPRESENTATIVE"
  | "AUTHORIZED_MANAGER";
export type PartnerBusinessScale = "ONE_BRANCH" | "MULTIPLE_BRANCHES";
export type PartnerDocType =
  | "BUSINESS_LICENSE"
  | "REPRESENTATIVE_ID"
  | "PREMISES_PROOF"
  | "TAX_CODE_CERTIFICATE"
  | "SITE_PHOTOS"
  | "FIRE_SAFETY_CERTIFICATE";
export type PartnerPhotoCategory =
  | "EXTERIOR"
  | "MAIN_TRAINING_AREA"
  | "EQUIPMENT"
  | "CARDIO"
  | "CHANGING_ROOM"
  | "AMENITIES"
  | "OTHER";

const unwrapPartner = <T,>(res: any): T => (res?.data?.data ?? res?.data) as T;

export const partnerApplicationService = {
  status: async () => unwrapPartner<PartnerAccessStatus>(await api.get("/owner/application/status")),
  // Idempotent — finishes creating the partner row for a user the sign-up saga left half-made.
  bootstrap: async () =>
    unwrapPartner<{ created: boolean; partnerId: string }>(await api.post("/owner/application/bootstrap")),
  get: async () => unwrapPartner<any>(await api.get("/owner/application")),
  timeline: async () => unwrapPartner<any>(await api.get("/owner/application/timeline")),

  saveRepresentative: async (v: { name: string; phone: string; role: PartnerRepresentativeRole }) =>
    unwrapPartner(await api.put("/owner/application/representative", v)),
  saveBusinessScale: async (scale: PartnerBusinessScale) =>
    unwrapPartner(await api.put("/owner/application/business-scale", { scale })),
  saveBrand: async (v: { name: string; description?: string }) =>
    unwrapPartner(await api.put("/owner/application/brand", v)),
  saveBranch: async (v: Record<string, unknown>) => unwrapPartner(await api.put("/owner/application/branch", v)),
  saveSocial: async (v: { facebookUrl: string; instagramUrl: string; tiktokUrl: string; youtubeUrl: string }) =>
    unwrapPartner(await api.put("/owner/application/social", v)),
  saveLegal: async (v: { legalName: string; taxCode?: string | null; businessLicenseNo?: string | null }) =>
    unwrapPartner(await api.put("/owner/application/legal", v)),

  presign: async (v: {
    kind: "PHOTO" | "DOCUMENT" | "LOGO";
    contentType: string;
    sizeBytes: number;
    docType?: PartnerDocType;
    photoCategory?: PartnerPhotoCategory;
  }) => unwrapPartner<PartnerPresignResult>(await api.post("/owner/application/uploads/presign", v)),
  confirm: async (uploadId: string) =>
    unwrapPartner<{ kind: string }>(await api.post("/owner/application/uploads/confirm", { uploadId })),
  reorderPhotos: async (ids: string[]) => unwrapPartner(await api.put("/owner/application/photos/reorder", { ids })),
  setCoverPhoto: async (photoId: string) => unwrapPartner(await api.patch(`/owner/application/photos/${photoId}/cover`)),
  deletePhoto: async (photoId: string) => unwrapPartner(await api.delete(`/owner/application/photos/${photoId}`)),
  documentFile: async (docType: PartnerDocType, fileId: string) =>
    unwrapPartner<{ url: string; mimeType: string; expiresInSec: number }>(
      await api.get(`/owner/application/documents/${docType}/files/${fileId}`),
    ),
  removeDocumentFile: async (docType: PartnerDocType, fileId: string) =>
    unwrapPartner(await api.delete(`/owner/application/documents/${docType}/files/${fileId}`)),

  submit: async (acceptTerms: boolean) =>
    unwrapPartner(await api.post("/owner/application/submit", { acceptTerms })),
  resubmit: async () => unwrapPartner(await api.post("/owner/application/resubmit")),
  markIssueUpdated: async (issueId: string, note?: string) =>
    unwrapPartner(await api.post(`/owner/application/issues/${issueId}/mark-updated`, note ? { note } : {})),
};

/**
 * WB-15 — đăng ký đối tác công khai (auth-service). Ba bước: xin liên kết → xác minh liên kết →
 * đặt mật khẩu. **Không** đi qua interceptor JWT của Gymini vì lúc này chưa có tài khoản nào.
 *
 * `devVerifyLink` chỉ có khi máy chủ bật cờ dev (`PARTNER_APPLICATION_DEV_ECHO`) — token gốc không
 * được lưu ở đâu cả, nên không có nó thì chỉ còn đường mở thư thật.
 */
export type PartnerApplyStartResult = {
  status: "SENT" | "DELIVERY_FAILED";
  email: string;
  expiresInHours: number;
  devVerifyLink?: string;
};

export type PartnerApplyVerifyResult =
  | { status: "VALID"; email: string; setupToken: string; setupExpiresAt: string }
  | { status: "INVALID" | "EXPIRED" | "USED" };

export const partnerApplyPublic = {
  start: async (email: string) => {
    const { data } = await api.post("/auth/partner-applications/start", { email });
    return data as PartnerApplyStartResult;
  },
  verify: async (token: string) => {
    const { data } = await api.post("/auth/partner-applications/verify", { token });
    return data as PartnerApplyVerifyResult;
  },
  setPassword: async (setupToken: string, password: string) => {
    const { data } = await api.post("/auth/partner-applications/set-password", { setupToken, password });
    return data as { accessToken?: string; refreshToken?: string; user?: unknown };
  },
};

export type PartnerPresignResult = {
  uploadId: string;
  url: string;
  fields: Record<string, string>;
  expiresAt: string;
  maxBytes: number;
};

/** Loại tệp đang tải lên cho hồ sơ đối tác (ảnh, giấy tờ hoặc logo); ánh xạ sang tham số xin uỷ quyền của máy chủ. */
export type ApplicationUploadTarget =
  | { kind: "PHOTO"; photoCategory?: PartnerPhotoCategory }
  | { kind: "DOCUMENT"; docType: PartnerDocType }
  | { kind: "LOGO" };

/** Số byte thật của một tệp cục bộ; ném lỗi nói được nếu không đọc nổi, chứ không gửi bừa số 0. */
async function fileSizeBytes(uri: string): Promise<number> {
  try {
    const size = new FSFile(uri).size;
    if (typeof size === "number" && Number.isFinite(size) && size > 0) return size;
  } catch {
    // rơi xuống lỗi bên dưới
  }
  throw new Error("Không đọc được kích thước tệp. Hãy chọn lại tệp.");
}

/**
 * File bằng chứng riêng tư (ảnh khiếu nại, giấy tờ chi nhánh). Trên AWS, API chạy trên Lambda, không ghi được ra đĩa,
 * nên file đi theo presign -> POST multipart thẳng tới storage -> confirm, và được đọc lại qua link ngắn hạn.
 * Cơ chế tải giống `uploadApplicationFile` (expo-file-system MULTIPART: field đã ký trước, file SAU CÙNG, không gửi JWT tới storage).
 */
export class EvidenceUploadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EvidenceUploadError";
  }
}

async function uploadPrivateEvidence<T>(presignPath: string, confirmPath: string, file: UploadFile): Promise<T> {
  const sizeBytes = await fileSizeBytes(file.uri);
  const contentType = file.type || "application/octet-stream";
  const { data: p } = await api.post(presignPath, { contentType, sizeBytes });
  const target = p?.data ?? p;
  let res: { status: number; body: string };
  try {
    res = await new FSFile(file.uri).upload(target.url, {
      httpMethod: "POST",
      uploadType: FSUploadType.MULTIPART,
      fieldName: "file",
      mimeType: contentType,
      parameters: target.fields,
    });
  } catch {
    throw new EvidenceUploadError("Không gửi được tệp lên — kiểm tra kết nối rồi thử lại.");
  }
  if (res.status < 200 || res.status >= 300) {
    throw new EvidenceUploadError(res.status === 403 ? "Lượt tải lên đã hết hạn hoặc không hợp lệ. Hãy thử lại." : `Tải tệp lên thất bại (${res.status}). Hãy thử lại.`);
  }
  const { data: c } = await api.post(confirmPath, { uploadId: target.uploadId }, { timeout: 45000 });
  return (c?.data ?? c) as T;
}

/** Xin một link ngắn hạn (server tự kiểm quyền) rồi tải về KHÔNG kèm JWT. Token của file lưu trên đĩa local trước khi có luồng này (dev local) vẫn đi qua route cũ có xác thực. */
async function fetchPrivateEvidenceFile(basePath: string, token: string, namePrefix: string): Promise<string> {
  let url: string;
  try {
    const { data } = await api.get(`${basePath}/${token}/url`);
    url = (data?.data ?? data).url;
  } catch (e: any) {
    if (e?.response?.status === 404) return downloadAuthenticatedFile(`${basePath}/${token}`, `${namePrefix}-${token}`);
    throw e;
  }
  return downloadPresignedFile(url, `${namePrefix}-${token}`);
}

/**
 * WB-17 — "Duyệt hồ sơ đối tác" (admin). Thay hẳn WB-03: đường admin tự tạo tài khoản chủ gym đã bị
 * gỡ (`POST /admin/partners` trả 410), nên đây giờ là **đường duy nhất** để một chủ gym tồn tại.
 *
 * Máy chủ tự tính `approve.canApprove` và `approve.blockers` kèm câu tiếng Việt — ứng dụng hiển thị
 * đúng những gì máy chủ nói, không dựng lại luật duyệt lần thứ hai.
 */
export type AdminApplicationRow = {
  id: string;
  contactEmail: string | null;
  applicantName: string | null;
  legalName: string | null;
  brandName: string | null;
  firstBranchName: string | null;
  businessScale: string | null;
  submittedAt: string | null;
  createdAt: string;
  status: string;
  verificationStatus: "NOT_VERIFIED" | "IN_REVIEW" | "NEEDS_INFO" | "REJECTED" | "VERIFIED";
};

export const adminPartnerApplications = {
  list: async (verificationStatus?: string) =>
    unwrapPartner<{ items: AdminApplicationRow[]; counts: Record<string, number> }>(
      await api.get("/admin/partners/applications", {
        params: verificationStatus ? { verificationStatus } : undefined,
      }),
    ),
  get: async (id: string) => unwrapPartner<any>(await api.get(`/admin/partners/${id}/application`)),
  /** Mỗi lần admin mở một giấy tờ đều được ghi nhật ký ở máy chủ — đó là chủ ý, không phải phụ phẩm. */
  documentFile: async (id: string, docType: PartnerDocType, fileId?: string) =>
    unwrapPartner<{ url: string; expiresInSec: number | null; mimeType: string | null }>(
      await api.get(`/admin/partners/${id}/application/documents/${docType}/file`, {
        params: fileId ? { fileId } : undefined,
      }),
    ),
  acceptDocument: async (id: string, docType: PartnerDocType) =>
    unwrapPartner(await api.post(`/admin/partners/${id}/application/documents/${docType}/accept`)),
  requestChanges: async (
    id: string,
    v: { issues: { category: string; message: string }[]; documents: { docType: PartnerDocType; note: string }[] },
  ) => unwrapPartner(await api.post(`/admin/partners/${id}/application/request-changes`, v)),
  resolveIssue: async (id: string, issueId: string) =>
    unwrapPartner(await api.post(`/admin/partners/${id}/application/issues/${issueId}/resolve`)),
  reopenIssue: async (id: string, issueId: string, message: string) =>
    unwrapPartner(await api.post(`/admin/partners/${id}/application/issues/${issueId}/reopen`, { message })),
  approve: async (id: string) => unwrapPartner(await api.post(`/admin/partners/${id}/application/approve`)),
  reject: async (id: string, reason: string, adminNote?: string) =>
    unwrapPartner(await api.post(`/admin/partners/${id}/application/reject`, { reason, adminNote })),
  reopen: async (id: string) => unwrapPartner(await api.post(`/admin/partners/${id}/application/reopen`)),
};

// AD-02: phía admin của hồ sơ PT (user-service /pt-applications/admin). Server KHÔNG kiểm tra trạng thái hiện tại
// trước một thao tác duyệt; màn hình tự chặn thao tác theo trạng thái (features/admin/adminModeration.ts#ptActions).
// FIX5-ADMIN-PERF: một trang mỗi lần; tổng số nằm ở header X-Total-Count (10k hồ sơ trên dữ liệu chính thức).
async function fetchPtApplicationsPage(params: Record<string, string | number> = {}): Promise<{ rows: any[]; total: number }> {
  const res = await api.get("/pt-applications/admin", { params: { page: 1, limit: 20, ...params } });
  const rows = Array.isArray(res.data) ? res.data : [];
  const total = Number((res.headers as any)?.["x-total-count"]);
  return { rows, total: Number.isFinite(total) && total >= 0 ? total : rows.length };
}

export const adminPtApplications = {
  list: fetchPtApplicationsPage,
  /** How many applications have this status (one row read, the count comes from the header). */
  count: async (status: string): Promise<number> => (await fetchPtApplicationsPage({ status, page: 1, limit: 1 })).total,
  get: async (id: string) => {
    const { data } = await api.get(`/pt-applications/admin/${id}`);
    return data;
  },
  review: async (id: string, action: "UNDER_REVIEW" | "APPROVE" | "REQUEST_INFO" | "REJECT", payload: Record<string, string> = {}) => {
    const { data } = await api.post(`/pt-applications/admin/${id}/review/${action}`, payload);
    return data;
  },
};

/**
 * Tải một tệp của hồ sơ lên: **xin uỷ quyền → POST multipart tới đúng đích máy chủ trả về → xác
 * nhận**. Ứng dụng không biết (và không được biết) đích là S3 hay kho tương thích nào — nó chỉ đẩy
 * tới `url` với đúng `fields` được cấp.
 *
 * Hai điều kiện của biểu mẫu presigned POST, sai là hỏng: mọi `fields` phải đi TRƯỚC, và phần `file`
 * phải là phần tử CUỐI.
 *
 * Không gửi JWT của Gymini tới đích tải lên: đó là bên thứ ba, gửi kèm token sang đó là rò rỉ vô cớ.
 */
export async function uploadApplicationFile(file: UploadFile, target: ApplicationUploadTarget): Promise<void> {
  // `sizeBytes` phải là số byte THẬT: máy chủ nhét nó vào điều kiện `content-length-range` của biểu
  // mẫu presigned, nên khai sai thì kho lưu trữ từ chối chính tệp vừa ký. Đọc từ hệ tệp, không đoán.
  const sizeBytes = await fileSizeBytes(file.uri);
  const auth = await partnerApplicationService.presign({
    kind: target.kind,
    contentType: file.type || "application/octet-stream",
    sizeBytes,
    ...(target.kind === "PHOTO" ? { photoCategory: target.photoCategory } : {}),
    ...(target.kind === "DOCUMENT" ? { docType: target.docType } : {}),
  });

  // Tải bằng API gốc của expo-file-system, KHÔNG bằng fetch/axios + FormData. Đã thử cả hai trên máy
  // thật 27/9: `fetch` của Expo không nhận phần tệp kiểu RN ("Unsupported FormDataPart
  // implementation"); còn XHR/axios gửi tệp từ URI với độ dài KHÔNG biết trước → `Transfer-Encoding:
  // chunked`, không có Content-Length — biểu mẫu POST presigned của S3/MinIO bắt buộc Content-Length
  // (MinIO qua proxy trả "EmptyRequestBody"). `File.upload` MULTIPART dựng thân với độ dài biết trước,
  // các trường ký trước rồi tệp SAU CÙNG — đúng thứ tự S3 yêu cầu. Không có JWT: biểu mẫu tự mang chữ ký.
  let res: { status: number; body: string };
  try {
    res = await new FSFile(file.uri).upload(auth.url, {
      httpMethod: "POST",
      uploadType: FSUploadType.MULTIPART,
      fieldName: "file",
      mimeType: file.type || "application/octet-stream",
      parameters: auth.fields,
    });
  } catch {
    throw new Error("Không gửi được tệp lên — kiểm tra kết nối rồi thử lại.");
  }
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`Tải tệp lên thất bại (${res.status}).`);
  }

  await partnerApplicationService.confirm(auth.uploadId);
}

export const notificationService = {
  list: async (page = 1, limit = 20) => {
    const { data } = await api.get(
      `/notifications?page=${page}&limit=${limit}`,
    );
    return data;
  },
  markRead: async (id: string) => {
    const { data } = await api.patch(`/notifications/${id}/read`);
    return data;
  },
  markAllRead: async () => {
    const { data } = await api.patch("/notifications/read-all");
    return data;
  },
  getUnreadCount: async () => {
    const { data } = await api.get("/notifications/unread-count");
    return data;
  },
  // Roadmap P4.1 "Notifications/reminders" (§27) — preference controls.
  getPreferences: async (): Promise<NotificationPreferences> => {
    const { data } = await api.get("/notifications/preferences");
    return data;
  },
  updatePreferences: async (patch: Partial<NotificationPreferences>): Promise<NotificationPreferences> => {
    const { data } = await api.put("/notifications/preferences", patch);
    return data;
  },
  // Phase 14.2 — this phone's FCM token. The owner is whoever is signed in (server-side).
  registerDevice: async (token: string) => {
    await api.post("/notifications/devices", { token, platform: "android" });
  },
  unregisterDevice: async (token: string) => {
    await api.delete(`/notifications/devices/${encodeURIComponent(token)}`, { timeout: 5000 });
  },
};

// Roadmap P4.1 "Notifications/reminders" (§27).
export interface NotificationPreferences {
  workoutUpcomingEnabled: boolean;
  workoutRescheduledEnabled: boolean;
  workoutUnfinishedEnabled: boolean;
  planUpdatedEnabled: boolean;
  ptFeedbackEnabled: boolean;
}

export const ptPlanReviewService = {
  getPendingReviews: async () => {
    const { data } = await api.get("/plans/pt/pending-review");
    return data?.data?.plans ?? [];
  },
  submitReview: async (
    planId: string,
    body: { action: "APPROVE" | "REJECT"; note?: string },
  ) => {
    const { data } = await api.post(`/plans/${planId}/pt-review`, body);
    return data;
  },
};

export const locationService = {
  getProvinces: async () => {
    const { data } = await api.get("/locations/provinces");
    return data as {
      code: number;
      name: string;
      codename?: string;
      divisionType?: string;
    }[];
  },
  getWards: async (provinceCode: number) => {
    const { data } = await api.get(
      `/locations/provinces/${provinceCode}/wards`,
    );
    return data as { code: number; name: string; codename?: string }[];
  },
};

export const trainingLocationService = {
  getMyLocations: async () => {
    const { data } = await api.get("/pt/training-locations/me");
    return data as {
      id: string;
      provinceCode: number;
      wardCode?: number;
      gymName?: string;
      addressLine?: string;
      legacyDistrictName?: string;
      isPrimary: boolean;
      isActive: boolean;
      note?: string;
      province: { name: string };
      ward?: { name: string };
    }[];
  },
  create: async (data: {
    provinceCode: number;
    wardCode?: number;
    gymName?: string;
    addressLine?: string;
    legacyDistrictName?: string;
    isPrimary?: boolean;
    note?: string;
  }) => {
    const { data: res } = await api.post("/pt/training-locations/me", data);
    return res;
  },
  update: async (id: string, data: Record<string, any>) => {
    const { data: res } = await api.patch(
      `/pt/training-locations/me/${id}`,
      data,
    );
    return res;
  },
  delete: async (id: string) => {
    const { data: res } = await api.delete(`/pt/training-locations/me/${id}`);
    return res;
  },
};

// ── Wallet (Phase 4) ─────────────────────────────────────────────────
export const paymentService = {
  /**
   * Những cổng thanh toán mà bản triển khai này thực sự nhận tiền được. Do server quyết định: tập cổng phụ thuộc
   * thông tin xác thực nào được cấu hình, nên UI không được tự giữ danh sách riêng.
   */
  getMethods: async () => {
    const { data } = await api.get('/me/payments/methods');
    return data?.data ?? data;
  },
  // Chủ động hỏi cổng thanh toán trạng thái giao dịch, dùng được cho mọi khoản mua (gói gym, hợp đồng PT), không
  // chỉ nạp ví kiểu cũ. Màn kết quả của cổng (PaymentResultPage) dùng cho mọi nhà cung cấp, vì không cổng nào gọi
  // tới được IPN URL của bản triển khai này.
  syncTransaction: async (transactionId: string) => {
    const { data } = await api.post(`/me/payments/${transactionId}/sync`);
    return data?.data ?? data;
  },
};

// ── CL-22 PT application (web's services/ptApplicationService.ts) ─────────────────────────
// Trạng thái: DRAFT -> SUBMITTED -> UNDER_REVIEW -> NEEDS_MORE_INFO <-> ... -> APPROVED | REJECTED.
// Chỉ lưu nháp được ở DRAFT / NEEDS_MORE_INFO; REJECTED là kết thúc (server từ chối).
export type PTApplicationStatus = "DRAFT" | "SUBMITTED" | "UNDER_REVIEW" | "NEEDS_MORE_INFO" | "APPROVED" | "REJECTED";

export interface PTApplicationCertificate {
  id?: string;
  certificateName: string;
  issuingOrganization: string;
  isCurrentlyValid: boolean;
  certificationStatus?: string;
  issueDate?: string;
  expirationDate?: string;
  certificateFileUrl?: string;
}

export interface PTAvailabilityBlock {
  dayOfWeek: string;
  startTime: string;
  endTime: string;
}

export interface PTApplicationTrainingLocation {
  provinceCode: number;
  wardCode?: number;
  gymName?: string;
  addressLine?: string;
  legacyDistrictName?: string;
  isPrimary?: boolean;
  note?: string;
}

export interface PTApplication {
  id?: string;
  status?: PTApplicationStatus;
  phoneNumber?: string;
  nationalIdNumber?: string;
  currentAddress?: string;
  idCardFrontUrl?: string;
  idCardBackUrl?: string;
  portraitPhotoUrl?: string;
  yearsOfExperience?: string;
  educationBackground?: string;
  previousWorkExperience?: string;
  professionalBio?: string;
  mainSpecialties: string[];
  targetClientGroups: string[];
  primaryTrainingGoals: string[];
  trainingMethodsApproach?: string;
  linkedinUrl?: string;
  websiteUrl?: string;
  socialLinks?: { instagram?: string; facebook?: string; youtube?: string; tiktok?: string } | null;
  serviceMode?: "ONLINE" | "OFFLINE" | "HYBRID";
  sessionDurationMinutes?: number;
  availabilityBlocks?: PTAvailabilityBlock[];
  availableDays?: string[];
  gymAffiliation?: string;
  desiredSessionPrice?: number | null;
  onlinePricePerSession?: number | null;
  offlinePricePerSession?: number | null;
  onlinePackagePrice?: number | null;
  offlinePackagePrice?: number | null;
  sessionsPerPackage?: number | null;
  additionalPricingNotes?: string;
  residenceProvinceCode?: number | null;
  residenceWardCode?: number | null;
  residenceAddressLine?: string;
  applicationTrainingLocations?: PTApplicationTrainingLocation[];
  otherReferences?: string;
  adminNote?: string | null;
  rejectionReason?: string | null;
  submittedAt?: string | null;
  reviewedAt?: string | null;
  certificates: PTApplicationCertificate[];
  media: Array<{ groupType: string; fileUrl: string; label?: string }>;
}

/** Đích presigned PUT (tương ứng PresignedUploadTarget của web). */
type PresignTarget = { uploadUrl: string; key: string; maxBytes?: number };

/**
 * Tải file đã chọn lên theo luồng presign -> PUT -> confirm (AWS/Lambda bắt buộc), hoặc, khi backend chưa cấu hình
 * upload bucket (stack dev local trả "USER_UPLOAD_BUCKET is not configured"), qua route multipart cũ, là route duy nhất
 * chạy được ở đó. Web chỉ làm kiểu thứ nhất nên trên stack dev upload của web lỗi.
 */
async function uploadViaPresignOrLegacy(
  file: UploadFile,
  routes: { presign: string; confirm: string; legacy: string; legacyField: string },
): Promise<any> {
  let target: PresignTarget | null = null;
  try {
    const { data } = await api.post<PresignTarget>(routes.presign, { contentType: file.type });
    target = data;
  } catch (e: any) {
    const msg = String(e?.response?.data?.error ?? "");
    if (!/not configured/i.test(msg)) throw e;
  }
  if (target?.uploadUrl) {
    const blob = await (await fetch(file.uri)).blob();
    if (typeof target.maxBytes === "number" && blob.size > target.maxBytes) {
      throw new Error(`File quá lớn. Giới hạn tối đa ${(target.maxBytes / 1024 / 1024).toFixed(0)} MB.`);
    }
    const put = await fetch(target.uploadUrl, { method: "PUT", headers: { "Content-Type": file.type }, body: blob });
    if (!put.ok) throw new Error("Không thể tải file lên kho lưu trữ. Vui lòng thử lại.");
    const { data } = await api.post(routes.confirm, { key: target.key });
    return data;
  }
  const form = new FormData();
  appendUpload(form, routes.legacyField, file);
  const { data } = await api.post(routes.legacy, form, { headers: { "Content-Type": "multipart/form-data" } });
  return data;
}

/** D25 - the PT terms exactly as the server serves them (one versioned source) plus this user's standing. */
export interface PtTerms {
  version: string;
  isDraft: boolean;
  title: string;
  intro: string;
  sections: { id: string; title: string; body: string[] }[];
  accepted: boolean;
  acceptedAt: string | null;
  previouslyAcceptedVersion: string | null;
  mustReconfirm: boolean;
}

export const ptApplicationService = {
  getTerms: async (): Promise<PtTerms> => {
    const { data } = await api.get("/pt-applications/terms");
    return data;
  },
  /** Confirm the version the user just read. A stale version is refused (409) - re-open the terms. */
  acceptTerms: async (version: string): Promise<{ version: string; acceptedAt: string; accepted: true }> => {
    const { data } = await api.post("/pt-applications/terms/accept", { version });
    return data;
  },
  /** null = never applied (the server answers `null`). */
  getMe: async (): Promise<PTApplication | null> => {
    const { data } = await api.get("/pt-applications/me");
    return data ?? null;
  },
  saveDraft: async (body: Partial<PTApplication>): Promise<PTApplication> => {
    const { data } = await api.post("/pt-applications/me/draft", body);
    return data;
  },
  /** `termsVersion`: the version of the terms whose box the applicant ticked (D25) - the server records it. */
  submit: async (termsVersion?: string): Promise<PTApplication> => {
    const { data } = await api.post("/pt-applications/me/submit", termsVersion ? { termsVersion } : {});
    return data;
  },
  /** `url` is the stable reference to store in the form; `previewUrl` a short-lived signed link. */
  uploadDocument: async (file: UploadFile): Promise<{ url: string; previewUrl?: string }> =>
    uploadViaPresignOrLegacy(file, {
      presign: "/pt-applications/me/upload/presign",
      confirm: "/pt-applications/me/upload/confirm",
      legacy: "/pt-applications/me/upload",
      legacyField: "document",
    }),
};

export const walletService = {
  // Luôn là ví CLIENT (người mua), bất kể các vai trò khác của người dùng.
  getWallet: async () => {
    const { data } = await api.get('/me/wallet');
    return data?.data ?? data;
  },
  getTransactions: async () => {
    const { data } = await api.get('/me/wallet/transactions');
    return data?.data ?? data;
  },
  topup: async (amount: number, clientRequestId: string, provider?: string) => {
    const { data } = await api.post('/me/wallet/topup', {
      amount,
      clientRequestId,
      ...(provider ? { provider } : {}),
    });
    return data?.data ?? data;
  },
  // Luôn là ví thu nhập của PT.
  getPtWallet: async () => {
    const { data } = await api.get('/me/pt-wallet');
    return data?.data ?? data;
  },
  getPtTransactions: async () => {
    const { data } = await api.get('/me/pt-wallet/transactions');
    return data?.data ?? data;
  },
  // Money-flow plan 5.3: yêu cầu rút tiền tự phục vụ. PT cũng là client nên nơi gọi chỉ rõ ví nào:
  // 'CLIENT' = ví hoàn tiền/bồi thường (trang ví client), 'PT' = ví thu nhập dạy (trang ví PT).
  // Bỏ trống thì dùng mặc định cũ của server (vai trò PT -> PT, còn lại CLIENT).
  requestWithdrawal: async (amount: string, payoutInfo: string, wallet?: 'CLIENT' | 'PT') => {
    const { data } = await api.post('/me/withdrawals', { amount, payoutInfo, ...(wallet ? { wallet } : {}) });
    return data?.data ?? data;
  },
  getMyWithdrawals: async (wallet?: 'CLIENT' | 'PT') => {
    const { data } = await api.get('/me/withdrawals', wallet ? { params: { wallet } } : undefined);
    return data?.data ?? data;
  },
};

// ── Gym marketplace (Phase 4) ────────────────────────────────────────
/**
 * Đối tác chia doanh thu giữa PT và phòng gym.
 *
 * Hai phía gọi hai đường dẫn khác nhau cho cùng một thao tác (gym-service gắn router của chủ gym dưới /owner)
 * vì bên thực hiện được suy ra từ route chứ không lấy từ body; lấy từ body thì người gọi có thể tự nhận là bên kia.
 */
export const collaborationService = {
  /** Gyms this PT has an accepted partnership with — the client's gym picker reads this. */
  listGymsForPt: async (ptUserId: string) => {
    const { data } = await api.get(`/pt/${ptUserId}/gyms`);
    return data?.data ?? data;
  },

  listMine: async () => {
    const { data } = await api.get('/me/collaborations');
    return data?.data ?? data;
  },

  listForOwner: async () => {
    const { data } = await api.get('/owner/collaborations');
    return data?.data ?? data;
  },

  proposeAsPt: async (gymId: string, body: { ptRate: string; gymRate: string; platformRate?: string; note?: string }) => {
    const { data } = await api.post(`/gyms/${gymId}/collaborations`, body);
    return data?.data ?? data;
  },

  proposeAsGym: async (gymId: string, body: { ptUserId: string; ptRate: string; gymRate: string; platformRate?: string; note?: string }) => {
    const { data } = await api.post(`/owner/gyms/${gymId}/collaborations`, body);
    return data?.data ?? data;
  },

  respond: async (
    id: string,
    as: 'PT' | 'GYM',
    body: { action: 'ACCEPT' | 'REJECT' | 'COUNTER'; ptRate?: string; gymRate?: string; platformRate?: string; note?: string },
  ) => {
    const path = as === 'GYM' ? `/owner/collaborations/${id}` : `/collaborations/${id}`;
    const { data } = await api.patch(path, body);
    return data?.data ?? data;
  },

  terminate: async (id: string, as: 'PT' | 'GYM') => {
    const path = as === 'GYM' ? `/owner/collaborations/${id}` : `/collaborations/${id}`;
    const { data } = await api.delete(path);
    return data?.data ?? data;
  },
};

export const gymService = {
  // Public
  listGyms: async () => {
    const { data } = await api.get('/gyms');
    return data?.data ?? data;
  },
  /** Region / distance / filter cursor search (D2). Coordinates only in the POST body, never in the URL. */
  searchGyms: async (body: Record<string, any>) => {
    const { data } = await api.post('/gyms/search', body);
    return (data?.data ?? data) as {
      gyms: any[];
      nextCursor: string | null;
      hasMore: boolean;
      appliedScope: 'near' | 'province' | 'national';
    };
  },
  /** Brand / standalone options for the PT's "Đề nghị hợp tác" picker (D2), cursor paged. */
  getBrandOptions: async (params?: { q?: string; cursor?: string | null; limit?: number }) => {
    const { data } = await api.get('/gyms/brand-options', {
      params: {
        ...(params?.q ? { q: params.q } : {}),
        ...(params?.cursor ? { cursor: params.cursor } : {}),
        ...(params?.limit ? { limit: params.limit } : {}),
      },
    });
    return (data?.data ?? data) as {
      options: Array<{
        scope: 'BRAND' | 'BRANCH';
        brandId: string;
        brandName: string;
        branches: { id: string; name: string; city: string | null; closed: boolean }[];
        proposeBranchId: string;
      }>;
      nextCursor: string | null;
      hasMore: boolean;
    };
  },
  getGym: async (gymId: string) => {
    const { data } = await api.get(`/gyms/${gymId}`);
    return data?.data ?? data;
  },
  listPlans: async (gymId: string) => {
    const { data } = await api.get(`/gyms/${gymId}/plans`);
    return data?.data ?? data;
  },
  listTrainers: async (gymId: string) => {
    const { data } = await api.get(`/gyms/${gymId}/trainers`);
    return data?.data ?? data;
  },
  // Client
  // A4: "các gym nơi tôi đã có gói còn hiệu lực ở chỗ khác", dùng cho cảnh báo trước khi xác nhận mua ở một gym
  // *khác*. Chỉ cảnh báo, không chặn (money-flow §2.6).
  getMembershipWarnings: async (gymId: string): Promise<Array<{ gymId: string; gymName: string; endDate: string }>> => {
    const { data } = await api.get(`/gyms/${gymId}/membership-warnings`);
    return data?.data ?? data;
  },
  buyMembership: async (
    gymId: string,
    planId: string,
    provider?: string,
    referralCode?: string,
    acknowledgedMultiGymWarning?: boolean,
  ) => {
    const { data } = await api.post(`/gyms/${gymId}/memberships`, {
      planId,
      ...(provider ? { provider } : {}),
      ...(referralCode ? { referralCode } : {}),
      ...(acknowledgedMultiGymWarning ? { acknowledgedMultiGymWarning: true } : {}),
    }, MOBILE_CHECKOUT);
    return data;
  },
  // Bắt đầu checkout cổng thanh toán; response mang redirectUrl chứ không phải khoản thanh toán đã chốt.
  payMembership: async (membershipId: string, provider?: string) => {
    const { data } = await api.post(
      `/me/gym-memberships/${membershipId}/pay`,
      provider ? { provider } : {},
      MOBILE_CHECKOUT,
    );
    return data?.data ?? data;
  },
  cancelMembership: async (membershipId: string) => {
    const { data } = await api.post(`/me/gym-memberships/${membershipId}/cancel`);
    return data?.data ?? data;
  },
  // Huỷ gói ACTIVE. Money-flow plan §2.4: client mất phần chưa dùng, đường này KHÔNG hoàn tiền (hoàn theo tỷ lệ nay
  // là thao tác ngoại lệ chỉ admin làm ở POST /admin/gym-memberships/:id/refund). Route .../refund phía client mà
  // hàm này từng gọi không còn ở backend.
  cancelActiveMembership: async (membershipId: string) => {
    const { data } = await api.post(`/me/gym-memberships/${membershipId}/cancel-membership`);
    return data?.data ?? data;
  },
  listMyMemberships: async () => {
    const { data } = await api.get('/me/gym-memberships');
    return data?.data ?? data;
  },
  // Gym owner
  listOwnedGyms: async () => {
    const { data } = await api.get('/owner/gyms');
    return data?.data ?? data;
  },
  // GYM_BRANCH_FORM_SPEC.md, Phase 1 — "Add Branch" wizard shell: draft/auto-save/resume.
  createGymDraft: async () => {
    const { data } = await api.post('/owner/gyms/draft', {});
    return data?.data ?? data;
  },
  updateGymDraft: async (
    gymId: string,
    payload: Partial<{
      name: string; description: string; address: string; city: string; phone: string; email: string;
      provinceCode: number | null; wardCode: number | null; latitude: number | null; longitude: number | null;
      locationNote: string; facilities: import('../types').GymFacility[]; wizardStep: number;
      // Listing Management B3: the wizard's amenity step (amenityIds wins over the older facilities labels).
      amenityIds: string[]; proposalIds: string[];
      proposals: { name: string; suggestedCategory: 'FACILITY' | 'TRAINING_ZONE' | 'SERVICE' | 'RECOVERY'; note?: string }[];
    }>,
  ) => {
    const { data } = await api.patch(`/owner/gyms/${gymId}/draft`, payload);
    return data?.data ?? data;
  },
  // Rejects with the usual axios error shape on 4xx — a failed submit's per-field issue list
  // lives at e.response.data.error.issues (see gym-draft.controller.ts's fail()), same
  // convention every other mutation in this file already relies on.
  submitGymDraft: async (gymId: string) => {
    const { data } = await api.post(`/owner/gyms/${gymId}/submit`, {});
    return data?.data ?? data;
  },
  // GYM_BRANCH_FORM_SPEC.md, Phase 2 — Step 3 "Opening Hours". §74: free edit whether DRAFT
  // or already APPROVED — one pair of endpoints serves both the wizard and the post-approval
  // branch workspace.
  getGymHours: async (gymId: string): Promise<import('../types').GymOperatingHoursDay[]> => {
    const { data } = await api.get(`/owner/gyms/${gymId}/hours`);
    return data?.data ?? data;
  },
  setGymHours: async (
    gymId: string,
    days: Pick<import('../types').GymOperatingHoursDay, 'day' | 'type' | 'openMinute' | 'closeMinute'>[],
  ): Promise<import('../types').GymOperatingHoursDay[]> => {
    const { data } = await api.put(`/owner/gyms/${gymId}/hours`, { days });
    return data?.data ?? data;
  },
  // GYM_BRANCH_FORM_SPEC.md, Phase 3 — Step 5 "Photos". Public gallery — fileName joins with
  // GYM_PHOTO_BASE_URL (below) to form a plain <img src>, no auth-gated blob fetch needed.
  listGymPhotos: async (gymId: string): Promise<import('../types').GymPhoto[]> => {
    const { data } = await api.get(`/owner/gyms/${gymId}/photos`);
    return data?.data ?? data;
  },
  uploadGymPhoto: async (gymId: string, file: UploadFile): Promise<import('../types').GymPhoto> => {
    const formData = new FormData();
    appendUpload(formData, 'photo', file);
    const { data } = await api.post(`/owner/gyms/${gymId}/photos`, formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    });
    return data?.data ?? data;
  },
  deleteGymPhoto: async (gymId: string, photoId: string) => {
    const { data } = await api.delete(`/owner/gyms/${gymId}/photos/${photoId}`);
    return data?.data ?? data;
  },
  setGymPhotoCover: async (gymId: string, photoId: string): Promise<import('../types').GymPhoto[]> => {
    const { data } = await api.patch(`/owner/gyms/${gymId}/photos/${photoId}/cover`);
    return data?.data ?? data;
  },
  reorderGymPhotos: async (gymId: string, photoIds: string[]): Promise<import('../types').GymPhoto[]> => {
    const { data } = await api.put(`/owner/gyms/${gymId}/photos/reorder`, { photoIds });
    return data?.data ?? data;
  },
  // GYM_BRANCH_FORM_SPEC.md, Phase 3 — Step 6 "Verification". Private — fileToken needs
  // AuthenticatedImage (blob fetch with auth), same convention as complaint photos.
  listBranchDocuments: async (
    gymId: string,
  ): Promise<{ documents: import('../types').GymBranchDocument[]; partnerContext: import('../types').PartnerDocumentContext[]; gymId: string }> => {
    const { data } = await api.get(`/owner/gyms/${gymId}/branch-documents`);
    return data?.data ?? data;
  },
  uploadBranchDocument: async (
    gymId: string,
    docType: import('../types').BranchDocumentType,
    file: UploadFile,
  ): Promise<import('../types').GymBranchDocument> => {
    // Máy chủ chỉ nhận PDF/JPEG/PNG cho giấy tờ (bộ chọn ảnh Android đôi khi trả WebP) — báo rõ ngay thay vì chờ 415.
    if (file.type && !["application/pdf", "image/jpeg", "image/png"].includes(file.type)) {
      throw new EvidenceUploadError("Giấy tờ chỉ nhận PDF, JPEG hoặc PNG. Hãy chọn tệp khác.");
    }
    const base = `/owner/gyms/${gymId}/branch-documents/${docType}`;
    return uploadPrivateEvidence<import('../types').GymBranchDocument>(`${base}/presign`, `${base}/confirm`, file);
  },
  /** Returns a local `file://` URI, not a Blob — see the note above exportService. */
  fetchBranchDocumentFile: (token: string): Promise<string> => fetchPrivateEvidenceFile('/owner/branch-documents', token, 'branch-document'),
  /** AWS-MOB-UI-05 — the short-lived presigned URL of a submitted document, to open in a viewer. Null when the server has no such URL (legacy local file). */
  getBranchDocumentUrl: async (token: string): Promise<string | null> => {
    try {
      const { data } = await api.get(`/owner/branch-documents/${token}/url`);
      const url = (data?.data ?? data)?.url;
      return typeof url === 'string' && url ? url : null;
    } catch (e: any) {
      if (e?.response?.status === 404) return null;
      throw e;
    }
  },
  // GYM_BRANCH_FORM_SPEC.md, Phase 4 — the wizard's "fix loop" banner: what admin flagged
  // last time this branch was sent back from PENDING_REVIEW to DRAFT.
  listOpenReviewIssues: async (gymId: string): Promise<import('../types').GymBranchReviewIssue[]> => {
    const { data } = await api.get(`/owner/gyms/${gymId}/review-issues`);
    return data?.data ?? data;
  },
  createGym: async (payload: {
    name: string; description?: string; address: string; city?: string; phone?: string; email?: string;
    provinceCode?: number | null; wardCode?: number | null; latitude?: number | null; longitude?: number | null;
    // Listing Management (M2): a new client sends >= 1 of amenityIds / proposals (else 422 AMENITIES_REQUIRED).
    amenityIds?: string[];
    proposals?: { name: string; suggestedCategory: 'FACILITY' | 'TRAINING_ZONE' | 'SERVICE' | 'RECOVERY'; note?: string }[];
    proposalIds?: string[];
  }) => {
    const { data } = await api.post('/owner/gyms', payload);
    return data?.data ?? data;
  },
  getOwnedGym: async (gymId: string) => {
    const { data } = await api.get(`/owner/gyms/${gymId}`);
    return data?.data ?? data;
  },
  // Vòng 4 / Phase C2 — name/address only ever move pendingName/pendingAddress (public
  // display waits for admin approval). GYM_BRANCH_FORM_SPEC.md §51/§79/§89 — no brandId here
  // any more; a branch permanently belongs to the owner's one brand (see gym.schemas.ts's
  // own doc comment for why the field was removed, not just left unused).
  updateGym: async (
    gymId: string,
    payload: Partial<{
      name: string; description: string; address: string; city: string; phone: string; email: string;
      provinceCode: number | null; wardCode: number | null; latitude: number | null; longitude: number | null;
      locationNote: string; facilities: import('../types').GymFacility[];
    }>,
  ) => {
    const { data } = await api.patch(`/owner/gyms/${gymId}`, payload);
    return data?.data ?? data;
  },
  // GYM_BRANCH_FORM_SPEC.md, Phase 5 — shown before confirming permanent closure.
  getClosureImpact: async (
    gymId: string,
  ): Promise<{
    activeMembers: number; unusedValueTotal: number; activeCollaborations: number; walletBalance: number;
    // Gói hội viên thuộc cấp thương hiệu: còn chi nhánh khác dùng được thì không ai thuộc diện hoàn tiền (activeMembers = 0).
    brandStillOperating?: boolean; otherUsableBranches?: number; membersKeepingAccess?: number;
  }> => {
    const { data } = await api.get(`/owner/gyms/${gymId}/closure-impact`);
    return data?.data ?? data;
  },
  // Vòng 4 / Phase C3 — owner's own open/close switch. `reason` required for
  // TEMPORARILY_CLOSED/PERMANENTLY_CLOSED, ignored for OPEN (reopen).
  setGymOperationalStatus: async (
    gymId: string,
    operationalStatus: 'OPEN' | 'TEMPORARILY_CLOSED' | 'PERMANENTLY_CLOSED',
    reason?: string,
    // GYM_MANAGEMENT master spec §61 (Phase 1 backend) — only meaningful for TEMPORARILY_CLOSED.
    expectedReopenAt?: string,
  ) => {
    const { data } = await api.patch(`/owner/gyms/${gymId}/operational-status`, {
      operationalStatus,
      ...(reason ? { reason } : {}),
      ...(expectedReopenAt ? { expectedReopenAt } : {}),
    });
    return data?.data ?? data;
  },
  getOwnedWallet: async (gymId: string) => {
    const { data } = await api.get(`/owner/gyms/${gymId}/wallet`);
    return data?.data ?? data;
  },
  // Money-flow plan 5.3: gym-service tự kiểm quyền sở hữu gym trước khi chuyển tiếp sang payment-service, cùng cách
  // với getOwnedWallet ở trên.
  // 22/11/2026: đích nhận tiền là tài khoản nhận tiền ĐÃ ĐĂNG KÝ của đối tác, do gym-service xác định (409
  // PAYOUT_ACCOUNT_REQUIRED nếu chưa đủ); client không còn gửi `payoutInfo`.
  requestGymWithdrawal: async (gymId: string, amount: string) => {
    const { data } = await api.post(`/owner/gyms/${gymId}/withdrawals`, { amount });
    return data?.data ?? data;
  },
  listGymWithdrawals: async (gymId: string) => {
    const { data } = await api.get(`/owner/gyms/${gymId}/withdrawals`);
    return data?.data ?? data;
  },
  // Gói tập nay gắn theo thương hiệu (một chủ, một thương hiệu: một gói dùng được ở mọi chi nhánh dưới nó), nên các
  // hàm này nằm dưới /owner/brands/:brandId chứ không theo id của một gym.
  createPlan: async (
    brandId: string,
    payload: { name: string; description?: string; price: number; durationDays: number; visitLimit?: number; saleStartAt?: string; saleEndAt?: string },
  ) => {
    const { data } = await api.post(`/owner/brands/${brandId}/plans`, payload);
    return data?.data ?? data;
  },
  updatePlan: async (
    brandId: string,
    planId: string,
    payload: Partial<{ name: string; description: string; price: number; durationDays: number; visitLimit: number; status: 'ACTIVE' | 'INACTIVE'; saleStartAt: string | null; saleEndAt: string | null }>,
  ) => {
    const { data } = await api.patch(`/owner/brands/${brandId}/plans/${planId}`, payload);
    return data?.data ?? data;
  },
  listOwnedPlans: async (brandId: string) => {
    const { data } = await api.get(`/owner/brands/${brandId}/plans`);
    return data?.data ?? data;
  },

  // ── Brands (chains) ──────────────────────────────────────────────────
  createBrand: async (payload: { name: string; description?: string }) => {
    const { data } = await api.post('/owner/brands', payload);
    return data?.data ?? data;
  },
  listOwnedBrands: async () => {
    const { data } = await api.get('/owner/brands');
    return data?.data ?? data;
  },
  getOwnedBrand: async (brandId: string) => {
    const { data } = await api.get(`/owner/brands/${brandId}`);
    return data?.data ?? data;
  },
  updateBrand: async (brandId: string, payload: Partial<{ name: string; description: string }>) => {
    const { data } = await api.patch(`/owner/brands/${brandId}`, payload);
    return data?.data ?? data;
  },
  listOwnedMemberships: async (gymId: string) => {
    const { data } = await api.get(`/owner/gyms/${gymId}/memberships`);
    return data?.data ?? data;
  },

  // ── Check-in (Phase 4) ──────────────────────────────────────────────
  // Gym owner: the QR to display at the front desk for members to scan.
  getGymCheckinQr: async (gymId: string) => {
    const { data } = await api.get(`/owner/gyms/${gymId}/checkin-qr`);
    return data?.data ?? data;
  },
  // Member: scanned the gym's QR — records the visit and returns what the desk verifies.
  checkInByScan: async (token: string) => {
    const { data } = await api.post(`/me/gym-checkins`, { token });
    return data?.data ?? data;
  },
  listCheckins: async (gymId: string) => {
    const { data } = await api.get(`/owner/gyms/${gymId}/checkins`);
    return data?.data ?? data;
  },
  // PT (Phase 2): scanned the branch's QR — records that the trainer is on site. Attendance only.
  ptCheckInByScan: async (token: string) => {
    const { data } = await api.post(`/me/pt-gym-checkins`, { token });
    return data?.data ?? data;
  },
  // Owner/manager: trainers who checked in at one branch (never member check-ins, never clients).
  listPtCheckins: async (gymId: string) => {
    const { data } = await api.get(`/owner/gyms/${gymId}/pt-checkins`);
    return data?.data ?? data;
  },
  // N15M-08 — receptionist front desk (D15b/D15c). Mirrors web's gymService; every route is permission-gated server-side.
  // Trainers who checked in TODAY at the branch (name + time only) — the receptionist's list; pt-checkins above is owner/manager.
  listPtCheckinsToday: async (gymId: string) => {
    const { data } = await api.get(`/owner/gyms/${gymId}/pt-checkins/today`);
    return data?.data ?? data;
  },
  // Guests with a booking or a check-in at the branch today (display name only).
  getFrontDeskToday: async (gymId: string) => {
    const { data } = await api.get(`/owner/gyms/${gymId}/front-desk/today`);
    return data?.data ?? data;
  },
  getAssistedConfig: async (gymId: string) => {
    const { data } = await api.get(`/owner/gyms/${gymId}/front-desk/assisted-checkin/config`);
    return data?.data ?? data;
  },
  searchFrontDeskMembers: async (gymId: string, params: { code?: string; name?: string; last4?: string }) => {
    const { data } = await api.get(`/owner/gyms/${gymId}/front-desk/members`, { params });
    return data?.data ?? data;
  },
  requestAssistedOtp: async (gymId: string, membershipId: string) => {
    const { data } = await api.post(`/owner/gyms/${gymId}/front-desk/assisted-checkin/otp`, { membershipId });
    return data?.data ?? data;
  },
  assistedCheckIn: async (gymId: string, payload: Record<string, unknown>) => {
    const { data } = await api.post(`/owner/gyms/${gymId}/front-desk/assisted-checkin`, payload);
    return data?.data ?? data;
  },
  requestCheckinException: async (gymId: string, payload: { membershipId: string; reason: string }) => {
    const { data } = await api.post(`/owner/gyms/${gymId}/front-desk/exceptions`, payload);
    return data?.data ?? data;
  },
  listCheckinExceptions: async (gymId: string) => {
    const { data } = await api.get(`/owner/gyms/${gymId}/front-desk/exceptions`);
    return data?.data ?? data;
  },
  // Owner / manager only (`checkin.exception.approve`); the server re-verifies role, branch scope and four-eyes. Reason 5-300 chars.
  decideCheckinException: async (gymId: string, exceptionId: string, decision: "approve" | "reject", reason: string) => {
    const { data } = await api.post(`/owner/gyms/${gymId}/front-desk/exceptions/${exceptionId}/${decision}`, { reason });
    return data?.data ?? data;
  },
  // N15M-10 — accountant/owner: TOTAL PT commission per period (never per PT, never rates).
  getPtCommissionSummary: async (brandId: string, params: { from?: string; to?: string; gymId?: string } = {}) => {
    const { data } = await api.get(`/owner/brands/${brandId}/pt-commission`, { params });
    return data?.data ?? data;
  },
  listMyCheckins: async () => {
    const { data } = await api.get(`/me/gym-checkins`);
    return data?.data ?? data;
  },

  // ── Reviews (Phase 4) ───────────────────────────────────────────────
  getGymReviews: async (gymId: string) => {
    const { data } = await api.get(`/gyms/${gymId}/reviews`);
    return data?.data ?? data;
  },
  submitGymReview: async (gymId: string, payload: { rating: number; comment?: string }) => {
    const { data } = await api.post(`/gyms/${gymId}/reviews`, payload);
    return data?.data ?? data;
  },
  deleteGymReview: async (gymId: string) => {
    const { data } = await api.delete(`/gyms/${gymId}/reviews`);
    return data?.data ?? data;
  },

  // ── GYM_MANAGEMENT master spec, Phase 5 — "Báo cáo vấn đề" (riêng tư, khác review công
  // khai ở trên — hai nút riêng, nhãn khác nhau, theo đúng yêu cầu đã chốt). ──
  uploadComplaintPhoto: (file: UploadFile): Promise<{ token: string }> =>
    uploadPrivateEvidence<{ token: string }>("/complaint-photos/presign", "/complaint-photos/confirm", file),
  submitGymComplaint: async (
    gymId: string,
    payload: { issueType: string; description: string; photoTokens?: string[] },
  ) => {
    const { data } = await api.post(`/gyms/${gymId}/complaints`, payload);
    return data?.data ?? data;
  },
  listMyComplaints: async () => {
    const { data } = await api.get("/me/complaints");
    return data?.data ?? data;
  },
  /** Ảnh minh chứng riêng tư — không có URL công khai nào để dùng thẳng trong `<Image source>`,
   * phải tải kèm header xác thực xuống file cục bộ rồi trỏ vào `file://` URI đó. Dùng chung cho
   * cả người báo cáo xem lại ảnh của chính mình (route `/complaint-photos/:token`, không phải
   * `/admin/...` — xem adminService.fetchComplaintPhotoFile cho phía admin). */
  fetchComplaintPhotoFile: (token: string): Promise<string> => fetchPrivateEvidenceFile("/complaint-photos", token, "complaint-photo"),

  // ── Quản lý đối tác — Phase 3: trình thiết lập lần đầu + tự quản lý người quản lý ──
  getOnboardingStatus: async () => {
    const { data } = await api.get('/owner/onboarding/status');
    return data?.data ?? data;
  },
  submitOnboardingContact: async (phone: string) => {
    const { data } = await api.patch('/owner/onboarding/contact', { phone });
    return data?.data ?? data;
  },
  submitOnboardingBrand: async (payload: { name: string; description?: string }) => {
    const { data } = await api.post('/owner/onboarding/brand', payload);
    return data?.data ?? data;
  },
  submitOnboardingPayout: async (payload: { bankName: string; accountNumber: string; accountHolder: string }) => {
    const { data } = await api.patch('/owner/onboarding/payout', payload);
    return data?.data ?? data;
  },
  submitOnboardingTerms: async (version?: string) => {
    const { data } = await api.post('/owner/onboarding/terms', { version });
    return data?.data ?? data;
  },

  listPartnerAccounts: async () => {
    const { data } = await api.get('/owner/partner-accounts');
    return data?.data ?? data;
  },
  revokePartnerAccount: async (accountId: string, reason?: string) => {
    const { data } = await api.delete(`/owner/partner-accounts/${accountId}`, { data: { reason } });
    return data?.data ?? data;
  },
  listPartnerInvitations: async () => {
    const { data } = await api.get('/owner/partner-invitations');
    return data?.data ?? data;
  },
  inviteManager: async (payload: { email: string; scopedGymIds: string[] }) => {
    const { data } = await api.post('/owner/partner-invitations', payload);
    return data?.data ?? data;
  },
  resendManagerInvitation: async (id: string) => {
    const { data } = await api.post(`/owner/partner-invitations/${id}/resend`);
    return data?.data ?? data;
  },
  revokeManagerInvitation: async (id: string) => {
    const { data } = await api.delete(`/owner/partner-invitations/${id}`);
    return data?.data ?? data;
  },

  // ── Thư mời đối tác — công khai, không cần đăng nhập ──────────────────────────
  previewPartnerInvitation: async (token: string) => {
    const { data } = await api.get(`/partner-invitations/${token}`);
    return data?.data ?? data;
  },
  acceptPartnerInvitation: async (token: string, payload: { password: string; firstName: string; lastName?: string }) => {
    const { data } = await api.post(`/partner-invitations/${token}/accept`, payload);
    return data?.data ?? data;
  },
};

// Gate 7 (exercise/anatomy data-expansion roadmap) — human review queue
// for LIKELY_DUPLICATE/MANUAL_REVIEW exercise candidates. Admin-only;
// mounted under /exercises (already publicly proxied at the gateway) —
// each route itself enforces the admin role server-side.
export interface ExerciseReviewCandidate {
  externalRef: string;
  nameEn: string;
  nameVi: string;
  movementPattern: string;
  equipment: string[];
  primaryMuscles: string[];
  duplicateDecision: "EXACT_SAME_SOURCE" | "EXACT_CROSS_SOURCE" | "LIKELY_DUPLICATE" | "POSSIBLE_VARIANT" | "DISTINCT" | "MANUAL_REVIEW";
  confidence: number;
  matchedFields: string[];
  conflictingFields: string[];
  proposedAction: string;
  bestMatchExercise: { id: string; name: string; referenceCount: number } | null;
  reviewStatus: string;
  reviewedAt: string | null;
  reviewNote: string | null;
}

export interface ExerciseReviewCandidateDetail extends ExerciseReviewCandidate {
  catalogRow: {
    externalId: string;
    nameVi: string;
    nameEn: string;
    category: string;
    movementPattern: string;
    primaryMuscles: string[];
    equipment: string[];
    difficulty: string;
    isCompound: boolean;
    isUnilateral: boolean;
    forceType: string;
    setup: string;
    executionSteps: string;
    commonErrors: string;
    contraindications: string;
  };
  bestMatchExerciseDetail: {
    id: string;
    exerciseName: string;
    typeOfEquipment: string;
    bodyPart: string;
    muscleGroupsActivated: string[];
    instructions: string;
    videoUrl: string | null;
    status: string;
  } | null;
  reviewHistory: Array<{ decision: string; note: string | null; createdAt: string; updatedAt: string }>;
}

export const exerciseReviewService = {
  getSummary: async (): Promise<{ summary: Record<string, number> }> => {
    const { data } = await api.get("/exercises/admin/review/summary");
    return data;
  },

  list: async (params?: {
    status?: "PENDING" | "REVIEWED" | "ALL";
    decisionTier?: string;
    search?: string;
  }): Promise<{ candidates: ExerciseReviewCandidate[]; summary: Record<string, number> }> => {
    const qs = new URLSearchParams();
    if (params?.status) qs.set("status", params.status);
    if (params?.decisionTier) qs.set("decisionTier", params.decisionTier);
    if (params?.search) qs.set("search", params.search);
    const { data } = await api.get(`/exercises/admin/review?${qs.toString()}`);
    return data;
  },

  getDetail: async (externalRef: string): Promise<ExerciseReviewCandidateDetail> => {
    const { data } = await api.get(`/exercises/admin/review/${encodeURIComponent(externalRef)}`);
    return data;
  },

  getHistory: async (externalRef: string): Promise<{ externalRef: string; history: Array<{ decision: string; note: string | null; reviewerId: string | null; createdAt: string }> }> => {
    const { data } = await api.get(`/exercises/admin/review/${encodeURIComponent(externalRef)}/history`);
    return data;
  },

  submitDecision: async (
    externalRef: string,
    input: {
      decision: "APPROVE_AS_NEW_STAGING" | "LINK_AS_ALIAS_OF_EXISTING" | "MARK_AS_DUPLICATE_SKIP" | "NEEDS_MORE_INFO" | "REJECT_RECORD";
      targetExerciseId?: string;
      note?: string;
    },
  ): Promise<{ externalRef: string; decision: string; createdExerciseId: string | null; targetExerciseId: string | null; alreadyDecided: boolean }> => {
    const { data } = await api.post(`/exercises/admin/review/${encodeURIComponent(externalRef)}/decision`, input);
    return data;
  },
};

// Roadmap P1.8 "Logging-mode catalog discoverability"
// (docs/features/CATALOG_QUALITY_MATRIX_IMPACT_ANALYSIS.md).
export interface CatalogQualityRow {
  id: string;
  exerciseName: string;
  loggingMode: string;
  publicationStatus: string;
  equipment: string;
  muscles: string[];
  hasVideo: boolean;
  dataLicense: string | null;
  mediaLicense: string | null;
  sourceName: string | null;
  reviewStatus: string;
}

export interface CatalogQualitySummary {
  total: number;
  byPublicationStatus: Record<string, number>;
  byLoggingMode: Record<string, number>;
  missingVideo: number;
  missingMediaLicense: number;
  noReviewRecord: number;
}

export const catalogQualityService = {
  getMatrix: async (params?: {
    loggingMode?: string;
    status?: string;
    search?: string;
    page?: number;
    limit?: number;
  }): Promise<{
    rows: CatalogQualityRow[];
    pagination: { page: number; limit: number; total: number };
    summary: CatalogQualitySummary;
  }> => {
    const qs = new URLSearchParams();
    if (params?.loggingMode) qs.set("loggingMode", params.loggingMode);
    if (params?.status) qs.set("status", params.status);
    if (params?.search) qs.set("search", params.search);
    if (params?.page) qs.set("page", String(params.page));
    if (params?.limit) qs.set("limit", String(params.limit));
    const { data } = await api.get(`/exercises/admin/catalog-quality-matrix?${qs.toString()}`);
    return data;
  },
};

// Roadmap P2 "Canonical import framework" + P2.1 "Hevy import"
// (docs/features/CANONICAL_IMPORT_FRAMEWORK_IMPACT_ANALYSIS.md).
export interface ImportMatchCandidate {
  id: string;
  name: string;
  confidence: number;
}

export interface ImportExerciseMatchSummary {
  exerciseTitle: string;
  candidates: ImportMatchCandidate[];
  isExactMatch: boolean;
}

export interface ImportPreviewResult {
  blocked: boolean;
  reason?: string;
  batchId?: string;
  workoutCount?: number;
  futureWorkoutCount?: number;
  dateRange?: { earliest: string | null; latest: string | null };
  alreadyImportedCount?: number;
  exerciseMatchSummary?: ImportExerciseMatchSummary[];
  rowErrors: Array<{ rowIndex: number; message: string }>;
}

export type ImportExerciseResolution =
  | { action: "USE_EXISTING"; exerciseId: string }
  | {
      action: "CREATE_CUSTOM";
      input: {
        exerciseName?: string;
        typeOfActivity: string;
        typeOfEquipment: string;
        bodyPart: string;
        type: string;
        loggingMode: string;
        muscleGroupsActivated?: string[];
        instructions?: string;
      };
    }
  | { action: "SKIP" };

export interface ImportCommitResult {
  committedWorkoutCount: number;
  alreadyImportedSkippedCount: number;
  skippedExerciseSetCount: number;
  createdWorkoutIds: string[];
}

export interface ImportBatchSummary {
  id: string;
  source: string;
  fileName: string;
  status: "PREVIEW" | "COMMITTED" | "CANCELLED";
  createdAt: string;
  committedAt: string | null;
  createdWorkoutIds: string[];
}

export const importService = {
  previewHevy: async (fileName: string, csvContent: string): Promise<ImportPreviewResult> => {
    const { data } = await api.post("/imports/hevy/preview", { fileName, csvContent });
    return data;
  },
  // Roadmap P2.2 "Strong import" — same request/response shape as Hevy.
  previewStrong: async (fileName: string, csvContent: string): Promise<ImportPreviewResult> => {
    const { data } = await api.post("/imports/strong/preview", { fileName, csvContent });
    return data;
  },
  // Roadmap P2.3 "FitNotes import" — same request/response shape again.
  previewFitNotes: async (fileName: string, csvContent: string): Promise<ImportPreviewResult> => {
    const { data } = await api.post("/imports/fitnotes/preview", { fileName, csvContent });
    return data;
  },
  commit: async (batchId: string, resolutions: Record<string, ImportExerciseResolution>): Promise<ImportCommitResult> => {
    const { data } = await api.post(`/imports/${encodeURIComponent(batchId)}/commit`, { resolutions });
    return data;
  },
  cancel: async (batchId: string): Promise<{ status: string }> => {
    const { data } = await api.post(`/imports/${encodeURIComponent(batchId)}/cancel`, {});
    return data;
  },
  list: async (): Promise<{ batches: ImportBatchSummary[] }> => {
    const { data } = await api.get("/imports");
    return data;
  },
};

// Roadmap P2.5 "Export / data portability"
// (docs/features/JSON_CSV_EXPORT_IMPACT_ANALYSIS.md).
//
// GHI CHÚ PORT: mọi hàm bên web trả `Blob` thì ở đây trả URI `file://` cục bộ, và đặt tên `...File` thay vì `...Blob`.
// Native không có Blob URL: ảnh riêng tư hiển thị bằng cách trỏ `<Image source>` vào một file thật, còn "tải xuống" là
// ghi file vào bộ nhớ app rồi đưa cho share sheet của hệ điều hành (MOBILE_PLATFORM_ADAPTERS.md §3/§4). Đổi tên là
// có chủ đích: giữ tên `Blob` cho thứ không còn trả Blob sẽ làm mọi màn port sau này hiểu nhầm.
//
// Hai hàm này vẫn đi qua axios thay vì downloader native trong services/files.ts vì cần header Content-Disposition
// của response để biết tên file do server đặt; dữ liệu là JSON/CSV nhỏ nên việc đi qua JS không đáng ngại.
export const exportService = {
  downloadJson: async (): Promise<{ uri: string; fileName: string }> => {
    const res = await api.get("/exports/json", { responseType: "text" });
    const fileName = extractFileName(res.headers["content-disposition"], "fitness-assistant-export.json");
    return { uri: writeLocalFile(fileName, res.data as string), fileName };
  },
  downloadCsv: async (): Promise<{ uri: string; fileName: string }> => {
    const res = await api.get("/exports/csv", { responseType: "text" });
    const fileName = extractFileName(res.headers["content-disposition"], "fitness-assistant-workouts.csv");
    return { uri: writeLocalFile(fileName, res.data as string), fileName };
  },
};

function extractFileName(contentDisposition: string | undefined, fallback: string): string {
  const match = contentDisposition?.match(/filename="([^"]+)"/);
  return match?.[1] ?? fallback;
}

/** Thay thế native cho thủ thuật `<a download>` ẩn của web: đưa file local đã ghi cho share sheet
 *  của hệ điều hành, là lối duy nhất đưa file ra khỏi sandbox của app. */
export async function shareDownloadedFile(uri: string, mimeType?: string): Promise<void> {
  return shareLocalFile(uri, mimeType);
}

// Roadmap P2.6 "Workout template sharing/import"
// (docs/features/WORKOUT_TEMPLATE_SHARING_IMPACT_ANALYSIS.md).
export interface WorkoutProgramTemplate {
  id: string;
  createdByUserId: string;
  name: string;
  description: string | null;
  goal: string | null;
  durationWeeks: number;
  daysPerWeek: number;
  daysJson: Array<{ dayNumber: number; title: string; exercises: Array<{ exerciseId: string; sets: number; reps: number; restSeconds: number }> }>;
  sharedWithUserIds: string[];
  createdAt: string;
}

export const templateService = {
  createFromProgram: async (input: { programId: string; name?: string; description?: string }): Promise<{ template: WorkoutProgramTemplate }> => {
    const { data } = await api.post("/templates", input);
    return data;
  },
  share: async (templateId: string, recipientUserId: string): Promise<{ template: WorkoutProgramTemplate }> => {
    const { data } = await api.post(`/templates/${templateId}/share`, { recipientUserId });
    return data;
  },
  listMine: async (): Promise<{ templates: WorkoutProgramTemplate[] }> => {
    const { data } = await api.get("/templates/mine");
    return data;
  },
  listSharedWithMe: async (): Promise<{ templates: WorkoutProgramTemplate[] }> => {
    const { data } = await api.get("/templates/shared-with-me");
    return data;
  },
  importTemplate: async (
    templateId: string,
    placement: { startDate: string; selectedWeekdays: number[]; repeatWeeks?: number; replaceExisting?: boolean },
  ): Promise<any> => {
    const { data } = await api.post(`/templates/${templateId}/import`, placement);
    return data;
  },
};

// Roadmap P3.1 "Muscle heatmap"
// (docs/features/MUSCLE_HEATMAP_IMPACT_ANALYSIS.md).
export interface MuscleHeatmapEntry {
  muscleId: string;
  code: string;
  nameVi: string;
  nameEn: string | null;
  anatomyRegion: string | null;
  score: number;
  intensity: number;
}

export interface MuscleHeatmapResult {
  range: "7d" | "30d" | "cycle" | "custom";
  from: string;
  to: string;
  noActiveCycle: boolean;
  muscles: MuscleHeatmapEntry[];
}

// Roadmap P3.2 "Activity heatmap"
// (docs/features/ACTIVITY_HEATMAP_IMPACT_ANALYSIS.md).
export type ActivityDayState = "completed" | "partial" | "missed" | "rescheduled" | "rest";

export interface ActivityHeatmapResult {
  from: string;
  to: string;
  days: Array<{ date: string; state: ActivityDayState | null }>;
}

export interface ActivityDayDetail {
  date: string;
  state: ActivityDayState | null;
  workout: { id: string; name: string; exerciseCount: number | null } | null;
  volumeKg: number | null;
  durationMinutes: number | null;
  prs: Array<{ exerciseId: string; exerciseName: string; prType: string; weightKg: number | null; reps: number | null; estimated1RmKg: number | null }>;
  rpeAverage: number | null;
  rirAverage: number | null;
  notes: string | null;
}

// Roadmap P3.3 "Exercise progress charts"
// (docs/features/EXERCISE_PROGRESS_CHARTS_IMPACT_ANALYSIS.md).
export type ExerciseLoggingMode = "REPS_LOAD" | "BODYWEIGHT_REPS" | "TIME" | "TIME_LOAD" | "DISTANCE_TIME";

export interface ExerciseProgressSessionPoint {
  date: string;
  workoutId: string;
  maxWeightKg: number | null;
  repsAtMaxWeight: number | null;
  maxReps: number | null;
  bestEstimated1RmKg: number | null;
  bestSetWeightKg: number | null;
  bestSetReps: number | null;
  maxDurationSeconds: number | null;
  maxDistanceMeters: number | null;
  bestPaceSecPerKm: number | null;
}

export interface ExerciseProgressResult {
  exerciseId: string;
  exerciseName: string;
  loggingMode: ExerciseLoggingMode;
  from: string | null;
  to: string | null;
  sessions: ExerciseProgressSessionPoint[];
}

export const statsService = {
  getMuscleHeatmap: async (params: { range: "7d" | "30d" | "cycle" | "custom"; from?: string; to?: string }): Promise<MuscleHeatmapResult> => {
    const qs = new URLSearchParams({ range: params.range });
    if (params.from) qs.set("from", params.from);
    if (params.to) qs.set("to", params.to);
    const { data } = await api.get(`/stats/muscle-heatmap?${qs.toString()}`);
    return data;
  },
  getActivityHeatmap: async (from: string, to: string): Promise<ActivityHeatmapResult> => {
    const { data } = await api.get(`/stats/activity-heatmap?from=${from}&to=${to}`);
    return data;
  },
  getActivityDayDetail: async (date: string): Promise<ActivityDayDetail> => {
    const { data } = await api.get(`/stats/activity-heatmap/day/${date}`);
    return data;
  },
  getExerciseProgress: async (exerciseId: string, params?: { from?: string; to?: string }): Promise<ExerciseProgressResult> => {
    const qs = new URLSearchParams();
    if (params?.from) qs.set("from", params.from);
    if (params?.to) qs.set("to", params.to);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const { data } = await api.get(`/stats/exercise-progress/${exerciseId}${suffix}`);
    return data;
  },
};

// ═══ #region ptListingService — Listing Management, Phase M1 (PT "Tin đăng") ══════════════════
// user-service /profile/me/listing/*. Identity is always the signed-in token; nothing here names a PT.
// A revision is the COMPLETE desired listing (profile fields, packages, photoIds, coverPhotoId); every
// write carries `expectedDraftVersion` (409 DRAFT_STALE / LISTING_STALE come back with the current
// `revision`). The shapes are normalized in features/ptListing/ptListing.ts, not here.

export type PtPhysiqueUploadStep = "presign" | "upload" | "confirm";

/**
 * A failed photo upload, tagged with the step that failed so the screen can say what to retry.
 * `original` is the axios error of a presign/confirm refusal (it carries the server's `error.code`).
 */
export class PtPhysiqueUploadError extends Error {
  readonly step: PtPhysiqueUploadStep;
  readonly original?: unknown;
  constructor(step: PtPhysiqueUploadStep, message: string, original?: unknown) {
    super(message);
    this.name = "PtPhysiqueUploadError";
    this.step = step;
    this.original = original;
  }
}

export const ptListingService = {
  /** Published listing + the open revision (DRAFT/PENDING) + every usable photo + history + limits. */
  get: async () => {
    const { data } = await api.get("/profile/me/listing");
    return data;
  },
  /** Starts a draft from the published listing, or (copyFromRevisionId) from a closed revision <= 30 days old. */
  createDraft: async (opts?: { copyFromRevisionId?: string }) => {
    const { data } = await api.post("/profile/me/listing/draft", opts ?? {});
    return data;
  },
  saveDraft: async (body: { expectedDraftVersion: number; payload: Record<string, unknown>; ownerNote?: string }) => {
    const { data } = await api.put("/profile/me/listing/draft", body);
    return data;
  },
  submit: async (body: { expectedDraftVersion: number; ownerNote?: string }) => {
    const { data } = await api.post("/profile/me/listing/submit", body);
    return data;
  },
  /** PENDING → withdrawn, and the server gives back a fresh DRAFT with the same content. */
  withdraw: async () => {
    const { data } = await api.post("/profile/me/listing/withdraw", {});
    return data;
  },
  /** DRAFT → discarded ("bỏ nháp"). */
  discard: async () => {
    const { data } = await api.post("/profile/me/listing/discard", {});
    return data;
  },
  /** Keeps the draft's content, moves its base to the current public listing. */
  rebase: async (body?: { expectedDraftVersion?: number }) => {
    const { data } = await api.post("/profile/me/listing/rebase", body ?? {});
    return data;
  },
  /** What clients would see if the open revision were approved. STAGED photo links expire after ~15 min. */
  preview: async () => {
    const { data } = await api.get("/profile/me/listing/preview");
    return data;
  },
  presign: async (contentType: string) => {
    const { data } = await api.post("/profile/me/listing/physique/presign", { contentType });
    return data as {
      uploadId: string;
      url: string;
      fields: Record<string, string>;
      method: "POST";
      maxBytes: number;
      contentType: string;
      expiresAt: string;
    };
  },
  /** Server reads the uploaded object, checks the real bytes, re-encodes to WebP and stages it. 201 `{ photo, deduplicated }`. */
  confirm: async (uploadId: string) => {
    const { data } = await api.post("/profile/me/listing/physique/confirm", { uploadId }, { timeout: 45000 });
    return data as {
      photo: { id: string; status: string; url: string; expiresAt: string | null; isCover: boolean; sortOrder: number };
      deduplicated: boolean;
    };
  },
  /** Deletes a photo that is not public yet (STAGED). A published photo leaves only through an approved revision. */
  deletePhoto: async (photoId: string) => {
    const { data } = await api.delete(`/profile/me/listing/physique/${photoId}`);
    return data as { deleted: boolean };
  },
};

/**
 * Tải một ảnh thể hình của PT: **presign -> POST multipart tới URL server trả về -> confirm**.
 * Cơ chế giống `uploadApplicationFile` (expo-file-system `File.upload` MULTIPART: field đã ký trước, file SAU CÙNG,
 * Content-Length biết trước, không gửi JWT của Gymini tới storage). Server, không phải điện thoại, đánh giá nội dung
 * ảnh: nó mã hoá lại sang WebP và xoá EXIF.
 */
export async function uploadPtPhysiquePhoto(file: UploadFile) {
  const contentType = file.type || "image/jpeg";
  let auth: Awaited<ReturnType<typeof ptListingService.presign>>;
  try {
    auth = await ptListingService.presign(contentType);
  } catch (e) {
    throw new PtPhysiqueUploadError("presign", "Chưa xin được quyền tải ảnh.", e);
  }
  let res: { status: number; body: string };
  try {
    res = await new FSFile(file.uri).upload(auth.url, {
      httpMethod: "POST",
      uploadType: FSUploadType.MULTIPART,
      fieldName: "file",
      mimeType: contentType,
      parameters: auth.fields,
    });
  } catch {
    throw new PtPhysiqueUploadError("upload", "Không gửi được ảnh lên — kiểm tra kết nối rồi thử lại.");
  }
  if (res.status < 200 || res.status >= 300) {
    throw new PtPhysiqueUploadError("upload", `Tải ảnh lên thất bại (${res.status}). Hãy thử lại.`);
  }
  try {
    return await ptListingService.confirm(auth.uploadId);
  } catch (e) {
    throw new PtPhysiqueUploadError("confirm", "Máy chủ chưa xác nhận được ảnh.", e);
  }
}
// #endregion

// ═══ #region gymListingService — Listing Management, Phase M2 (Gym Owner "Tin đăng & tiện ích") ═══
// gym-service /owner/gyms/:id/listing/* và /owner/amenities/*. Response thành công có dạng `{ success:true, data }`
// (được bóc ra ở đây); mọi lần từ chối có dạng `{ success:false, error:{ code, message }, message, ...extra }`.
// Payload của một revision là TOÀN BỘ trạng thái mong muốn { description, amenityIds, proposalIds, photoIds, coverPhotoId };
// mọi lệnh ghi đều mang `expectedDraftVersion`. Hình dạng dữ liệu được chuẩn hoá trong features/gymListing/gymListing.ts.
//
// Header: instance axios không đặt header nào toàn cục (chỉ Content-Type và token). Header "client mới"
// (services/listingFlow.ts) được interceptor bên dưới gắn CHỈ cho các route compat (wizard hồ sơ và route tạo/nháp
// chi nhánh), không gắn cho request nào khác.
api.interceptors.request.use((config) => {
  const headers = listingFlowHeaders(config.method, config.url, {
    version: Constants.expoConfig?.version,
    build: Constants.nativeBuildVersion,
  });
  if (headers) for (const [name, value] of Object.entries(headers)) config.headers[name] = value;
  return config;
});

const unwrapGym = <T,>(res: any): T => (res?.data?.data ?? res?.data) as T;
const listingBase = (gymId: string) => `/owner/gyms/${gymId}/listing`;

export const gymListingService = {
  /** Published listing + the open revision + every usable photo + the amenities/proposals the payloads mention + history + limits. */
  get: async (gymId: string) => unwrapGym<any>(await api.get(listingBase(gymId))),
  /** Starts a draft from the published listing, or (copyFromRevisionId) from a closed revision <= 30 days old. */
  createDraft: async (gymId: string, opts?: { copyFromRevisionId?: string }) =>
    unwrapGym<any>(await api.post(`${listingBase(gymId)}/draft`, opts ?? {})),
  saveDraft: async (gymId: string, body: { expectedDraftVersion: number; payload: Record<string, unknown>; ownerNote?: string }) =>
    unwrapGym<any>(await api.put(`${listingBase(gymId)}/draft`, body)),
  submit: async (gymId: string, body: { expectedDraftVersion: number; ownerNote?: string }) =>
    unwrapGym<any>(await api.post(`${listingBase(gymId)}/submit`, body)),
  /** PENDING → withdrawn, and the server gives back a fresh DRAFT with the same content. */
  withdraw: async (gymId: string) => unwrapGym<any>(await api.post(`${listingBase(gymId)}/withdraw`, {})),
  /** DRAFT → discarded ("bỏ nháp"). */
  discard: async (gymId: string) => unwrapGym<any>(await api.post(`${listingBase(gymId)}/discard`, {})),
  /** Keeps the draft's content, moves its base to the current public listing. */
  rebase: async (gymId: string, body?: { expectedDraftVersion?: number }) =>
    unwrapGym<any>(await api.post(`${listingBase(gymId)}/rebase`, body ?? {})),
  /** What clients would see if the open revision were approved. STAGED photo links expire after ~15 min. */
  preview: async (gymId: string) => unwrapGym<any>(await api.get(`${listingBase(gymId)}/preview`)),
  presign: async (gymId: string, contentType: string) =>
    unwrapGym<{
      uploadId: string;
      url: string;
      fields: Record<string, string>;
      method: "POST";
      maxBytes: number;
      contentType: string;
      expiresAt: string;
    }>(await api.post(`${listingBase(gymId)}/photos/presign`, { contentType })),
  /** The server reads the uploaded object, checks the real bytes, re-encodes to WebP and stages it. 201 `{ photo, deduplicated }`. */
  confirm: async (gymId: string, uploadId: string) =>
    unwrapGym<{
      photo: { id: string; status: string; url: string | null; expiresAt: string | null; isCover: boolean; sortOrder: number };
      deduplicated: boolean;
    }>(await api.post(`${listingBase(gymId)}/photos/confirm`, { uploadId }, { timeout: 45000 })),
  /** Deletes a photo that is not public yet (STAGED). A published photo leaves only through an approved revision. */
  deletePhoto: async (gymId: string, photoId: string) =>
    unwrapGym<{ deleted: boolean }>(await api.delete(`${listingBase(gymId)}/photos/${photoId}`)),
  /** DRAFT branch only (the wizard): order of its STAGED photos. Any other branch uses the revision payload (409 GYM_NOT_DRAFT). */
  reorderPhotos: async (gymId: string, photoIds: string[]) =>
    unwrapGym<{ photos: any[] }>(await api.put(`${listingBase(gymId)}/photos/reorder`, { photoIds })),
  /** DRAFT branch only: exactly one STAGED photo is the cover. */
  setCover: async (gymId: string, photoId: string) =>
    unwrapGym<{ photos: any[] }>(await api.patch(`${listingBase(gymId)}/photos/${photoId}/cover`, {})),
};

export type ProposalCategory = "FACILITY" | "TRAINING_ZONE" | "SERVICE" | "RECOVERY";

export const ownerAmenityService = {
  /** The ACTIVE catalogue and the caller's own proposals (newest first, <= 100). OWNER role only (a manager gets 403). */
  catalog: async () => unwrapGym<any>(await api.get("/owner/amenities")),
  /** 200 `{ matchedAmenity }` | 200/201 `{ proposal, kind: "NEW" | "REENABLE", created }`. */
  propose: async (body: { gymId: string; name: string; suggestedCategory: ProposalCategory; note?: string }) =>
    unwrapGym<any>(await api.post("/owner/amenities/proposals", body)),
  updateProposal: async (id: string, body: { name?: string; suggestedCategory?: ProposalCategory; note?: string | null }) =>
    unwrapGym<any>(await api.patch(`/owner/amenities/proposals/${id}`, body)),
  cancelProposal: async (id: string) => unwrapGym<any>(await api.delete(`/owner/amenities/proposals/${id}`)),
};

/** `PUT /owner/application/amenities` — the application wizard's amenity step (branch with no published listing). */
export const applicationAmenityService = {
  /** GET /owner/application/amenities/catalog: the ACTIVE catalogue + the caller's own proposals, readable by an applicant (/owner/amenities is behind the operational gate). Same shape. */
  catalog: async () => unwrapGym<any>(await api.get("/owner/application/amenities/catalog")),
  save: async (body: {
    amenityIds?: string[];
    proposalIds?: string[];
    proposals?: { name: string; suggestedCategory: ProposalCategory; note?: string }[];
  }) => unwrapGym<any>(await api.put("/owner/application/amenities", body)),
};

/**
 * Uploads one branch photo: **presign → multipart POST to the URL the server returned → confirm**. Same mechanics
 * as `uploadPtPhysiquePhoto` (expo-file-system `File.upload` MULTIPART, signed fields first, the file LAST, no Gymini
 * JWT sent to the storage host). Works for a DRAFT branch (the add-branch wizard) and for an approved one.
 * Failures are tagged with the step that failed (`PtPhysiqueUploadError`, a generic presign/upload/confirm error).
 */
export async function uploadGymListingPhoto(gymId: string, file: UploadFile) {
  const contentType = file.type || "image/jpeg";
  let auth: Awaited<ReturnType<typeof gymListingService.presign>>;
  try {
    auth = await gymListingService.presign(gymId, contentType);
  } catch (e) {
    throw new PtPhysiqueUploadError("presign", "Chưa xin được quyền tải ảnh.", e);
  }
  let res: { status: number; body: string };
  try {
    res = await new FSFile(file.uri).upload(auth.url, {
      httpMethod: "POST",
      uploadType: FSUploadType.MULTIPART,
      fieldName: "file",
      mimeType: contentType,
      parameters: auth.fields,
    });
  } catch {
    throw new PtPhysiqueUploadError("upload", "Không gửi được ảnh lên — kiểm tra kết nối rồi thử lại.");
  }
  if (res.status < 200 || res.status >= 300) {
    throw new PtPhysiqueUploadError("upload", `Tải ảnh lên thất bại (${res.status}). Hãy thử lại.`);
  }
  try {
    return await gymListingService.confirm(gymId, auth.uploadId);
  } catch (e) {
    throw new PtPhysiqueUploadError("confirm", "Máy chủ chưa xác nhận được ảnh.", e);
  }
}
// #endregion

export default api;
