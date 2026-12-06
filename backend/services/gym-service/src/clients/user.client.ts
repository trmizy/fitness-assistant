import axios from 'axios';
import { logger } from '@gym-coach/shared';
import { invokeHttpLambda, throwForLambdaHttpError } from './lambda-http.client';

const USER_SERVICE_URL = process.env.USER_SERVICE_URL || 'http://localhost:3004';
const INTERNAL_SERVICE_SECRET =
  process.env.INTERNAL_SERVICE_SECRET || 'dev_internal_service_secret_change_in_production';

const headers = { 'x-service-secret': INTERNAL_SERVICE_SECRET };

/**
 * Gọi user-service. Trên AWS Lambda không có HTTP nội bộ: khi có USER_LAMBDA_NAME thì invoke thẳng Lambda user
 * (cùng mẫu với getPtGymSessions bên dưới); không có (dev/compose) thì axios tới USER_SERVICE_URL như cũ.
 * Lỗi từ Lambda ném với `err.response.status/data` giống axios.
 */
async function userCall<T = any>(
  method: 'GET' | 'POST',
  path: string,
  opts: { body?: unknown; timeout: number; withSecret?: boolean },
): Promise<T> {
  const reqHeaders = opts.withSecret === false ? {} : headers;
  const lambdaName = process.env.USER_LAMBDA_NAME;
  if (lambdaName) {
    const result = await withTimeout(
      invokeHttpLambda({ functionName: lambdaName, method, path, headers: reqHeaders, body: method === 'GET' ? undefined : opts.body }),
      opts.timeout,
    );
    throwForLambdaHttpError(result);
    return result.body as T;
  }
  const baseUrl = process.env.USER_SERVICE_URL || USER_SERVICE_URL;
  const { data } =
    method === 'GET'
      ? await axios.get(`${baseUrl}${path}`, { headers: reqHeaders, timeout: opts.timeout })
      : await axios.post(`${baseUrl}${path}`, opts.body, { headers: reqHeaders, timeout: opts.timeout });
  return data as T;
}

/** Trần cứng cho lần tra buổi tập của PT, dùng cho cả HTTP lẫn Lambda (Phase 2 / Q16). */
export const PT_GYM_SESSIONS_TIMEOUT_MS = 3000;

export type PtBlockedReason = 'PT_NOT_FOUND' | 'NOT_A_PT' | 'PT_ACCOUNT_RESTRICTED' | 'PT_BANNED';

/** Câu trả lời của user-service cho GET /internal/pt/:ptUserId/gym-sessions (hợp đồng Phase 2 / P2.1). */
export interface PtGymSessionsResponse {
  ptUserId: string;
  gymId: string;
  ptActive: boolean;
  ptBlockedReason: PtBlockedReason | null;
  sessions: Array<{
    sessionId: string;
    contractId: string;
    status: string;
    scheduledStartAt: string;
    scheduledEndAt: string;
  }>;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('user-service timeout'), { code: 'ETIMEDOUT' })), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

export const userClient = {
  /**
   * Phase 2 / P2.2 — các buổi trực tiếp đủ điều kiện của PT tại một chi nhánh trong [from, to). CHỈ ĐỌC.
   * Khác các helper cố-gắng-hết-sức bên dưới, hàm này NÉM lỗi ở mọi thất bại (timeout, mạng, non-2xx): caller không bao
   * giờ được hiểu "không hỏi được" thành
   * "hôm nay không có buổi" (Q16). user-service đã áp quy tắc nghiệp vụ (chi nhánh, OFFLINE, trạng thái Q14, chồng
   * ngày, hạn chế, hợp đồng sắp kết thúc); client này chỉ chuyển câu trả lời.
   */
  async getPtGymSessions(params: { ptUserId: string; gymId: string; from: Date; to: Date }): Promise<PtGymSessionsResponse> {
    const path = `/internal/pt/${encodeURIComponent(params.ptUserId)}/gym-sessions`;
    const query = { gymId: params.gymId, from: params.from.toISOString(), to: params.to.toISOString() };

    if (process.env.USER_LAMBDA_NAME) {
      const result = await withTimeout(
        invokeHttpLambda({
          functionName: process.env.USER_LAMBDA_NAME,
          method: 'GET',
          path,
          headers,
          queryStringParameters: query,
        }),
        PT_GYM_SESSIONS_TIMEOUT_MS,
      );
      throwForLambdaHttpError(result);
      return result.body as PtGymSessionsResponse;
    }

    const { data } = await axios.get(`${USER_SERVICE_URL}${path}`, {
      headers,
      params: query,
      timeout: PT_GYM_SESSIONS_TIMEOUT_MS,
    });
    return data as PtGymSessionsResponse;
  },

  /**
   * D15 (lễ tân) — id các client có buổi PT trực tiếp được đặt tại chi nhánh này trong [from, to). CHỈ ĐỌC và cố ý
   * cố-gắng-hết-sức: khác getPtGymSessions,
   * đây chỉ là danh sách tiện cho quầy lễ tân nên mọi thất bại được báo bằng `available: false` (caller vẫn hiện danh
   * sách check-in) thay vì ném lỗi. Chỉ trả id — tên do gym-service
   * lấy từ auth-service, không bao giờ lấy từ đây.
   */
  async getGymBookedClients(params: { gymId: string; from: Date; to: Date }): Promise<{ available: boolean; clients: Array<{ clientUserId: string; startAt: string }> }> {
    const path = `/internal/gyms/${encodeURIComponent(params.gymId)}/booked-clients`;
    const query = { from: params.from.toISOString(), to: params.to.toISOString() };
    try {
      let body: any;
      if (process.env.USER_LAMBDA_NAME) {
        const result = await withTimeout(
          invokeHttpLambda({ functionName: process.env.USER_LAMBDA_NAME, method: 'GET', path, headers, queryStringParameters: query }),
          PT_GYM_SESSIONS_TIMEOUT_MS,
        );
        throwForLambdaHttpError(result);
        body = result.body;
      } else {
        body = (await axios.get(`${USER_SERVICE_URL}${path}`, { headers, params: query, timeout: PT_GYM_SESSIONS_TIMEOUT_MS })).data;
      }
      if (!body || !Array.isArray(body.clients)) throw new Error('malformed booked-clients response');
      const clients = body.clients
        .filter((c: any) => c && typeof c.clientUserId === 'string' && c.clientUserId)
        .map((c: any) => ({ clientUserId: c.clientUserId as string, startAt: String(c.startAt) }));
      return { available: true, clients };
    } catch (e) {
      logger.warn({ err: (e as Error).message, gymId: params.gymId }, '[gym-service] booked-clients lookup unavailable');
      return { available: false, clients: [] };
    }
  },

  /**
   * Phase 5 — số hợp đồng PT đang ACTIVE tại các chi nhánh này, cho màn xác nhận chấm dứt
   * hợp tác. Không quan trọng bằng số hội viên (tiền chính nằm ở đó), nên lỗi mạng ở đây
   * không được chặn cả màn hình — trả 0 kèm cảnh báo log thay vì ném lỗi lên trên.
   */
  async countActivePtContractsByGyms(gymIds: string[]): Promise<number> {
    if (gymIds.length === 0) return 0;
    try {
      const data = await userCall('POST', '/internal/contracts/count-active-by-gyms', { body: { gymIds }, timeout: 5000 });
      return data.count as number;
    } catch (e) {
      logger.error({ err: (e as Error).message }, '[gym-service] đếm hợp đồng PT thất bại — trả 0');
      return 0;
    }
  },

  /**
   * GYM_MANAGEMENT master spec, Phase 5 (Khiếu nại) — "khách nhận thông báo khi xử lý xong". Dùng lại `POST
   * /internal/notifications` chung có sẵn của user-service
   * (làm cho các sự kiện WORKOUT_* của fitness-service) thay vì tạo thêm pipeline thông báo thứ hai — trước đây
   * gym-service chưa có đường ghi vào bảng đó.
   * Cố gắng hết sức: thông báo lỗi không bao giờ được làm hỏng việc xử lý khiếu nại.
   */
  async notifyUser(params: { userId: string; text: string; eventType: string; entityType: string; entityId: string; link?: string }) {
    try {
      await userCall('POST', '/internal/notifications', { body: params, timeout: 5000 });
    } catch (e) {
      logger.error({ err: (e as Error).message, userId: params.userId }, '[gym-service] gửi thông báo thất bại');
    }
  },

  /**
   * A1: như notifyUser, nhưng caller biết được user-service CÓ NHẬN thông báo hay không (dòng của nó đã tồn tại). Hạn
   * phản hồi hoặc cửa sổ kháng nghị chỉ bắt đầu từ một thông báo đã giao tới. Không bao giờ ném lỗi.
   */
  async notifyUserChecked(params: { userId: string; text: string; eventType: string; entityType: string; entityId: string; link?: string }): Promise<boolean> {
    try {
      await userCall('POST', '/internal/notifications', { body: params, timeout: 5000 });
      return true;
    } catch (e) {
      logger.error({ err: (e as Error).message, userId: params.userId }, '[gym-service] gửi thông báo thất bại (không bắt đầu hạn nào từ thông báo này)');
      return false;
    }
  },

  /**
   * Listing Management B22 — báo realtime tới các phiên đang mở của admin (user-service `/internal/admin-broadcast`,
   * chuyển tiếp sang chat-service). Không lưu gì. Cố gắng hết sức: lỗi chỉ được log và không bao giờ tới caller.
   */
  async notifyAdmins(params: { id: string; text: string; eventType: string; entityType: string; entityId: string; link?: string }) {
    try {
      await userCall('POST', '/internal/admin-broadcast', { body: params, timeout: 3000 });
    } catch (e) {
      logger.warn({ err: (e as Error).message, eventType: params.eventType }, '[gym-service] admin realtime broadcast failed');
    }
  },

  /**
   * D2.5: lấy tâm của một phường/xã Việt Nam từ user-service `GET /locations/wards/:code`. Fail-soft: trả null nếu
   * user-service không liên lạc được, timeout, hoặc không có dòng tâm, để caller hạ xuống tìm theo cấp tỉnh mà không
   * phải log tọa độ nào.
   */
  async getWardGeoFailSoft(
    wardCode: number,
  ): Promise<{ code: number; provinceCode: number; centroid: { lat: number; lng: number } | null } | null> {
    try {
      const data = await userCall('GET', `/locations/wards/${wardCode}`, { timeout: 1200, withSecret: false });
      if (!data || typeof data !== 'object') return null;
      const provinceCode = Number(data.provinceCode);
      const centroidRaw = data.centroid;
      const centroid =
        centroidRaw &&
        typeof centroidRaw === 'object' &&
        typeof centroidRaw.lat === 'number' &&
        Number.isFinite(centroidRaw.lat) &&
        typeof centroidRaw.lng === 'number' &&
        Number.isFinite(centroidRaw.lng)
          ? { lat: centroidRaw.lat, lng: centroidRaw.lng }
          : null;
      return { code: Number(data.code), provinceCode, centroid };
    } catch {
      return null;
    }
  },
};
