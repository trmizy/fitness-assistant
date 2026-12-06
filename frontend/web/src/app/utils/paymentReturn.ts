/**
 * "Quay lại chỗ đang đứng" sau checkout của cổng thanh toán (vd. client mua gói gym ngay trong lúc yêu cầu hợp đồng PT,
 * trả ở VNPay, và phải quay về đúng bước yêu cầu của PT đó - không phải danh sách gói thành viên).
 *
 * Đích được nhớ trong sessionStorage theo mã giao dịch (sống sót qua chuyến đi tải trang đầy đủ tới cổng và quay lại
 * trong cùng tab), và chỉ chấp nhận đường dẫn tương đối trong app - cả lúc ghi vào LẪN lúc đọc ra - nên giá trị bị
 * chế sẵn không thể thành open redirect. Đây chỉ là điều hướng: thanh toán có thành công hay không vẫn do câu trả lời
 * sync của server ở trang kết quả quyết định.
 */

const KEY_PREFIX = "gymini.paymentReturn.";
const MAX_AGE_MS = 2 * 60 * 60 * 1000;
const MAX_PATH_LENGTH = 500;

export interface PaymentReturnTarget {
  path: string;
  label: string;
}

/** Đường dẫn client trong cùng app ("/client/..."), hoặc null. Từ chối URL tuyệt đối, "//host", "/\host", ký tự điều khiển. */
export function sanitizeReturnTo(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const path = raw.trim();
  if (path.length === 0 || path.length > MAX_PATH_LENGTH) return null;
  if (!path.startsWith("/client/")) return null;
  for (let i = 0; i < path.length; i++) {
    const code = path.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x5c) return null; // control chars and backslash
  }
  if (path.startsWith("//")) return null;
  // Không cho lén thêm scheme/origin trước phần query ("/client/x:..." vẫn ổn, "/client/..//evil" vẫn là path cùng origin).
  try {
    const url = new URL(path, "https://app.invalid");
    if (url.origin !== "https://app.invalid") return null;
  } catch {
    return null;
  }
  return path;
}

const keyOf = (txnId: string) => `${KEY_PREFIX}${txnId}`;

export function rememberPaymentReturn(txnId: string | null | undefined, path: unknown, label = "Quay lại đặt gói PT"): void {
  const safe = sanitizeReturnTo(path);
  if (!txnId || !safe) return;
  try {
    sessionStorage.setItem(keyOf(txnId), JSON.stringify({ path: safe, label, at: Date.now() }));
  } catch {
    /* storage bị chặn: các nút kết quả thông thường vẫn dùng được */
  }
}

/** Đích đã nhớ cho giao dịch này (kiểm tra lại hợp lệ), không xoá nó. Quá 2 giờ thì bỏ. */
export function peekPaymentReturn(txnId: string | null | undefined): PaymentReturnTarget | null {
  if (!txnId) return null;
  try {
    const raw = sessionStorage.getItem(keyOf(txnId));
    if (!raw) return null;
    const rec = JSON.parse(raw) as { path?: unknown; label?: unknown; at?: unknown };
    const path = sanitizeReturnTo(rec.path);
    if (!path || typeof rec.at !== "number" || Date.now() - rec.at > MAX_AGE_MS) return null;
    const label = typeof rec.label === "string" && rec.label.trim() ? rec.label.trim().slice(0, 60) : "Quay lại đặt gói PT";
    return { path, label };
  } catch {
    return null;
  }
}

export function clearPaymentReturn(txnId: string | null | undefined): void {
  if (!txnId) return;
  try {
    sessionStorage.removeItem(keyOf(txnId));
  } catch {
    /* ignore */
  }
}

/** Bước yêu cầu của trang PT, mở lại với cùng PT / gói / chi nhánh. */
export function buildPtRequestResumePath(args: { ptId: string; packageId: string; gymId?: string | null }): string {
  const q = new URLSearchParams({ ptId: args.ptId, packageId: args.packageId, resume: "request" });
  if (args.gymId) q.set("gymId", args.gymId);
  return `/client/services?${q.toString()}`;
}

export interface PtRequestResume {
  ptId: string;
  packageId: string;
  gymId: string | null;
}

/** Đọc các tham số do {@link buildPtRequestResumePath} ghi; null nếu không phải link resume đầy đủ. */
export function parsePtRequestResume(params: URLSearchParams): PtRequestResume | null {
  if (params.get("resume") !== "request") return null;
  const ptId = params.get("ptId");
  const packageId = params.get("packageId");
  if (!ptId || !packageId) return null;
  return { ptId, packageId, gymId: params.get("gymId") || null };
}
