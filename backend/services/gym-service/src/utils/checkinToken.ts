import { createHmac, timingSafeEqual } from 'crypto';

// Ký mã QR check-in mà gym hiển thị ở quầy lễ tân. Hội viên quét bằng điện thoại; app gọi endpoint check-in với token
// này
// cùng bearer token của chính họ, nên gym không cần vận hành máy quét và danh tính hội viên lấy từ phiên đăng nhập,
// không phải từ thứ mã hóa trong ảnh QR.
//
// Cấu trúc giống join-token của phiên bên user-service: base64url(payload) + HMAC-SHA256. Chữ ký là thứ làm mã không
// thể
// giả — người lạ không tạo được mã cho gym không phải của họ. Mã sống rất lâu vì tấm poster treo tường không in lại mỗi
// ngày;
// quyền vào cổng được kiểm lại ở MỖI lần quét (membership ACTIVE, còn hạn, còn lượt, cooldown) — đó mới là thứ thật sự
// bảo vệ gym.
const SECRET =
  process.env.CHECKIN_TOKEN_SECRET ||
  process.env.INTERNAL_SERVICE_SECRET ||
  'dev_checkin_secret_change_in_production';

/** Thời hạn của mã QR đã in (mặc định 365 ngày, chỉnh bằng GYM_QR_TTL_DAYS); hết hạn thì chủ gym cần tạo mã mới. */
const GYM_QR_TTL_MS = Number(process.env.GYM_QR_TTL_DAYS ?? '365') * 24 * 60 * 60 * 1000;

export interface GymCheckinPayload {
  gymId: string;
  purpose: 'GYM_CHECKIN_QR';
  exp: number;
}

function tokenError(code: string): Error {
  return Object.assign(new Error(code), { status: 400 });
}

export function signGymCheckinToken(gymId: string): {
  token: string;
  expiresAt: number;
} {
  const payload: GymCheckinPayload = {
    gymId,
    purpose: 'GYM_CHECKIN_QR',
    exp: Date.now() + GYM_QR_TTL_MS,
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = createHmac('sha256', SECRET).update(encoded).digest('base64url');
  return { token: `${encoded}.${sig}`, expiresAt: payload.exp };
}

// Kiểm token: đúng 2 phần payload.chữ-ký, chữ ký khớp (so sánh hằng thời gian), payload đúng mục đích GYM_CHECKIN_QR và
// chưa hết hạn.
// Lỗi: INVALID_TOKEN / TOKEN_EXPIRED (HTTP 400).
export function verifyGymCheckinToken(token: string): GymCheckinPayload {
  const [encoded, sig] = String(token || '').split('.');
  if (!encoded || !sig) throw tokenError('INVALID_TOKEN');

  const expected = createHmac('sha256', SECRET).update(encoded).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
    throw tokenError('INVALID_TOKEN');
  }

  let payload: GymCheckinPayload;
  try {
    payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    throw tokenError('INVALID_TOKEN');
  }
  if (payload.purpose !== 'GYM_CHECKIN_QR') throw tokenError('INVALID_TOKEN');
  if (!payload.exp || Date.now() > payload.exp) throw tokenError('TOKEN_EXPIRED');
  return payload;
}
