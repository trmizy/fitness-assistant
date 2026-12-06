// Client gọi gym-service (bảng tỷ lệ PT-gym, các gym PT được đặt, gói thành viên của client). Lỗi mạng là GymServiceUnavailableError, không bao giờ bị gộp thành "không có": đoán sai ở đây sẽ làm sai tiền hoặc điều kiện đặt lịch.
import axios from 'axios';
import { installLambdaAdapter, serviceBaseUrl } from "./lambda-http.client";

installLambdaAdapter();
// AWS: GYM_LAMBDA_NAME -> lambda://<fn> (gọi Lambda trực tiếp); dev/compose/test: GYM_SERVICE_URL như trước.
const GYM_SERVICE_URL = serviceBaseUrl('GYM', 'http://localhost:3006');
const INTERNAL_SERVICE_SECRET =
  process.env.INTERNAL_SERVICE_SECRET || 'dev_internal_service_secret_change_in_production';

const headers = { 'x-service-secret': INTERNAL_SERVICE_SECRET };

/** Loại thoả thuận PT-gym nào sinh ra một bảng tỷ lệ. Từ vựng do gym-service sở hữu. */
export type GymAgreementScope = 'BRAND' | 'BRANCH';

export interface ActiveCollaborationRates {
  /** Id thoả thuận sinh ra các tỷ lệ này (id thoả thuận thương hiệu, hoặc id dòng cũ theo chi nhánh). */
  collaborationId: string;
  platformRate: string;
  ptRate: string;
  gymRate: string;
  /**
   * TUỲ CHỌN: gym-service có thể không gửi (bản cũ, hoặc bản chưa có brandId). Vắng / không nhận ra -> null, không bao giờ đoán. Bên gọi phải coi null là "gym-service không nói", không phải "gym này không có thương hiệu".
   */
  brandId?: string | null;
  agreementScope?: GymAgreementScope | null;
}

/** Một dòng của gym-service `GET /pt/:ptUserId/gyms` (các trường user-service đọc). */
export interface AcceptedGymForPt {
  collaborationId: string;
  gym: { id: string; name: string; city?: string | null; latitude?: number | null; longitude?: number | null };
  rates?: { ptRate: string; gymRate: string; platformRate: string };
}

/** Phần của gym-service `GET /internal/clients/:clientId/active-memberships?gymId=` mà user-service đọc. */
export interface ClientMembershipSummary {
  membershipId: string;
  planName: string;
  purchaseGymId: string;
  startDate: string | null;
  endDate: string | null;
}

export interface ClientMembershipLookup {
  hasActiveMembership: boolean;
  brandId: string | null;
  /** Gói thành viên đang hiệu lực mới nhất của thương hiệu. */
  membership: ClientMembershipSummary | null;
  /**
   * Mọi gói thành viên đang hiệu lực của thương hiệu, mới nhất trước (tối đa một mỗi chi nhánh). Tuỳ chọn: gym-service cũ chỉ trả `membership`.
   */
  memberships?: ClientMembershipSummary[];
  /**
   * Gia hạn xếp hàng: các gói của thương hiệu đã trả mà kỳ chưa bắt đầu, sớm nhất trước. Không bao giờ "đang hiệu lực": chúng chỉ kéo dài phạm vi bao phủ. Tuỳ chọn: gym-service cũ không gửi.
   */
  upcoming?: ClientMembershipSummary[];
}

/** Chỉ các giá trị gym-service được biết là dùng; giá trị khác bị bỏ thay vì lưu thành chuỗi không đọc được. */
function readAgreementScope(raw: unknown): GymAgreementScope | null {
  return raw === 'BRAND' || raw === 'BRANCH' ? raw : null;
}

function readOptionalId(raw: unknown): string | null {
  return typeof raw === 'string' && raw.trim() !== '' ? raw : null;
}

/**
 * Ném khi hoàn toàn không tới được gym-service, khác với việc nó trả lời "không có hợp tác" (404 bình thường mà bên gọi tự xử lý).
 *
 * Điều này quan trọng: gộp lỗi mạng thành "không có hợp tác" sẽ lặng lẽ làm gym mất phần chia doanh thu của mọi hợp đồng ký trong lúc sự cố, nền tảng vẫn chạy, con số chỉ sai, loại lỗi khó nhận ra nhất.
 */
export class GymServiceUnavailableError extends Error {
  constructor(cause: unknown) {
    super(`gym-service unreachable: ${(cause as Error)?.message ?? cause}`);
    this.name = 'GymServiceUnavailableError';
  }
}

export const gymClient = {
  /**
   * Bảng tỷ lệ đã đóng băng của một thoả thuận PT-gym đang hiệu lực, hoặc null nếu cặp đó không có hợp tác còn hiệu lực. Timeout ngắn: không có circuit breaker phía trước lời gọi này, nên gym-service chậm không được làm đứng việc tạo hợp đồng.
   */
  async getActiveCollaboration(gymId: string, ptUserId: string): Promise<ActiveCollaborationRates | null> {
    try {
      const { data } = await axios.get(`${GYM_SERVICE_URL}/internal/collaborations/active`, {
        params: { gymId, ptUserId },
        headers,
        timeout: 3_000,
      });
      const row = data.data as ActiveCollaborationRates;
      // Chuẩn hoá các trường tuỳ chọn thành null tường minh để code phía sau không bao giờ thấy undefined.
      return { ...row, brandId: readOptionalId(row.brandId), agreementScope: readAgreementScope(row.agreementScope) };
    } catch (e: any) {
      if (e?.response?.status === 404) return null; // no accepted collaboration — not an error
      throw new GymServiceUnavailableError(e);
    }
  },

  /**
   * Các chi nhánh một trainer có thể được đặt qua, đúng như danh sách chọn gym của client ở gym-service (`GET /pt/:ptUserId/gyms` công khai: chi nhánh APPROVED + OPEN, đối tác không bị khoá, thoả thuận dùng được và không đang chấm dứt;
   * cùng một cách xác định với getActiveCollaboration). Mọi lỗi -> GymServiceUnavailableError: gym-service không tới được không bao giờ được đọc là "trainer không có gym".
   */
  async listAcceptedGymsForPt(ptUserId: string): Promise<AcceptedGymForPt[]> {
    try {
      const { data } = await axios.get(`${GYM_SERVICE_URL}/pt/${encodeURIComponent(ptUserId)}/gyms`, {
        timeout: 3_000,
      });
      const rows = data?.data;
      if (!Array.isArray(rows)) throw new Error('unexpected gym-service answer');
      return rows as AcceptedGymForPt[];
    } catch (e: any) {
      throw new GymServiceUnavailableError(e);
    }
  },

  /**
   * Gói thành viên đang hiệu lực của client tại thương hiệu của `gymId` (chỉ đọc). Null khi gym-service nói chi nhánh không tồn tại (404). Mọi lỗi khác -> GymServiceUnavailableError (không bao giờ "không có gói").
   */
  async getClientMembershipAtGym(clientUserId: string, gymId: string): Promise<ClientMembershipLookup | null> {
    try {
      const { data } = await axios.get(
        `${GYM_SERVICE_URL}/internal/clients/${encodeURIComponent(clientUserId)}/active-memberships`,
        { params: { gymId }, headers, timeout: 3_000 },
      );
      const row = data?.data;
      if (!row || typeof row.hasActiveMembership !== 'boolean') throw new Error('unexpected gym-service answer');
      return row as ClientMembershipLookup;
    } catch (e: any) {
      if (e?.response?.status === 404) return null;
      throw new GymServiceUnavailableError(e);
    }
  },

  /**
   * Danh sách user của admin, bộ lọc vai trò đối tác: vai trò THẬT trong một đối tác gym (OWNER / MANAGER / RECEPTIONIST / ACCOUNTANT) nằm ở gym-service, không ở tài khoản auth. Ở đó cần admin nên header Authorization của chính admin đang gọi
   * được chuyển nguyên (không tin gì từ service này). Đăng nhập GYM_OWNER mà không có tài khoản đối tác là chủ cũ: gym-service trả null.
   */
  async listPartnerRoles(userIds: string[], authorization: string): Promise<Array<{ userId: string; partnerRole: string | null }>> {
    if (userIds.length === 0) return [];
    const { data } = await axios.get(`${GYM_SERVICE_URL}/admin/partner-accounts/roles`, {
      headers: { Authorization: authorization },
      params: { userIds: userIds.join(',') },
      timeout: 8_000,
    });
    return (data?.data ?? []) as Array<{ userId: string; partnerRole: string | null }>;
  },

  /**
   * Danh sách user của admin, bộ lọc vai trò đối tác: mọi vai trò NHÂN VIÊN (MANAGER / RECEPTIONIST / ACCOUNTANT) kèm user id, trong MỘT lời gọi (tra theo từng id ở trên cần 5+ lời gọi tuần tự cho ~900 chủ). Đăng nhập GYM_OWNER không nằm trong danh sách nào là OWNER.
   * Header Authorization của admin được chuyển; gym-service tự kiểm lại vai trò admin.
   */
  async listPartnerRoleIndex(authorization: string): Promise<Record<string, string[]>> {
    const { data } = await axios.get(`${GYM_SERVICE_URL}/admin/partner-accounts/role-index`, {
      headers: { Authorization: authorization },
      timeout: 8_000,
    });
    const index = data?.data;
    if (!index || typeof index !== 'object') throw new Error('unexpected gym-service answer');
    return index as Record<string, string[]>;
  },
};
