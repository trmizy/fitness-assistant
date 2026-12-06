import axios from 'axios';
import { invokeHttpLambda, throwForLambdaHttpError } from './lambda-http.client';
import { syntheticNotTransactableError } from '../services/synthetic-guard';

const USER_SERVICE_URL = process.env.USER_SERVICE_URL || 'http://localhost:3004';
const INTERNAL_SERVICE_SECRET =
  process.env.INTERNAL_SERVICE_SECRET || 'dev_internal_service_secret_change_in_production';

const headers = { 'x-service-secret': INTERNAL_SERVICE_SECRET };

export const profileClient = {
  /** Đổi mã giới thiệu của PT (money-flow plan §2.1) ra userId, hoặc null nếu không biết —
   * mã sai là tình huống nhập liệu bình thường để caller báo lại, không phải lỗi. */
  async resolveReferralCode(code: string): Promise<string | null> {
    try {
      if (process.env.USER_LAMBDA_NAME) {
        const result = await invokeHttpLambda({
          functionName: process.env.USER_LAMBDA_NAME,
          method: 'GET',
          path: `/internal/profile/by-referral-code/${encodeURIComponent(code)}`,
          headers,
        });
        if (result.statusCode === 404) return null;
        throwForLambdaHttpError(result);
        if (result.body?.dataOrigin === 'SYNTHETIC') {
          throw syntheticNotTransactableError();
        }
        return result.body.userId as string;
      }

      const { data } = await axios.get(`${USER_SERVICE_URL}/internal/profile/by-referral-code/${encodeURIComponent(code)}`, {
        headers,
        timeout: 5_000,
      });
      if (data?.dataOrigin === 'SYNTHETIC') {
        throw syntheticNotTransactableError();
      }
      return data.userId as string;
    } catch (e: any) {
      if (e?.response?.status === 404) return null;
      throw e; // a real outage — the caller decides how to surface this
    }
  },

  /**
   * D15c — ảnh hồ sơ của hội viên (thứ duy nhất quầy lễ tân lấy từ profile), cho bước xác minh danh tính PHOTO_MATCH.
   * Đọc route profile nội bộ có sẵn của user-service nhưng CHỈ GIỮ `photoUrl`: phần còn lại của payload (chỉ số cơ thể,
   * mục tiêu, dữ liệu sức khỏe) bị bỏ ngay ở đây và không bao giờ vào response. Fail-closed: mọi lỗi hoặc ảnh rỗng đều
   * là `null` = "chưa có ảnh", khiến PHOTO_MATCH không dùng được thay vì lặng lẽ được phép.
   */
  async getProfilePhotoUrl(userId: string): Promise<string | null> {
    try {
      let body: any;
      const path = `/internal/profile/${encodeURIComponent(userId)}`;
      if (process.env.USER_LAMBDA_NAME) {
        const result = await invokeHttpLambda({ functionName: process.env.USER_LAMBDA_NAME, method: 'GET', path, headers });
        throwForLambdaHttpError(result);
        body = result.body;
      } else {
        body = (await axios.get(`${process.env.USER_SERVICE_URL || USER_SERVICE_URL}${path}`, { headers, timeout: 4_000 })).data;
      }
      const url = body?.profile?.photoUrl;
      return typeof url === 'string' && url.trim() ? url : null;
    } catch {
      return null;
    }
  },
};
