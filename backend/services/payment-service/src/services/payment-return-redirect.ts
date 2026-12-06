import { transactionRepository } from '../repositories/transaction.repository';

const FRONTEND_URL = process.env.FRONTEND_URL ?? 'http://localhost:5173';

export type ReturnUiStatus = 'success' | 'failed' | 'invalid' | 'pending';

/**
 * Trình duyệt người trả đi đâu sau checkout ở cổng, dùng chung cho cầu return của VNPay và ZaloPay: deep link của app nếu checkout bắt đầu từ mobile (platform được lưu trên giao dịch lúc tạo vì request gốc
 * đã mất), còn lại là trang kết quả web (ở origin thật của người trả, `returnBaseUrl`). `status` chỉ để hiển thị: cả hai đích đều hỏi lại server qua POST /me/payments/:id/sync trước khi hiện gì.
 */
export async function buildResultRedirect(txnId: string, uiStatus: ReturnUiStatus): Promise<string> {
  const txn = txnId ? await transactionRepository.findById(txnId).catch(() => null) : null;
  const meta = txn?.metadata as Record<string, unknown> | null;
  const platform = meta?.platform === 'mobile' ? 'mobile' : 'web';
  const webBase = typeof meta?.returnBaseUrl === 'string' ? meta.returnBaseUrl : FRONTEND_URL;
  const qs = `txnId=${encodeURIComponent(txnId)}&status=${uiStatus}`;
  return platform === 'mobile'
    ? `fitnessassistant://client/payments/result?${qs}`
    : `${webBase}/client/payments/result?${qs}`;
}

export const MOBILE_DEEP_LINK_PREFIX = 'fitnessassistant://';
/** applicationId Android của app Expo (frontend/mobile/app.json android.package). */
const ANDROID_PACKAGE = process.env.MOBILE_ANDROID_PACKAGE ?? 'vn.fitnessassistant.app';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const PAGE_TEXT: Record<ReturnUiStatus, { title: string; body: string }> = {
  success: { title: 'Thanh toán đã xong', body: 'Giao dịch của bạn đã được ghi nhận. Bấm nút dưới để quay lại ứng dụng Gymini.' },
  failed: { title: 'Thanh toán chưa thành công', body: 'Giao dịch chưa hoàn tất. Bấm nút dưới để quay lại ứng dụng Gymini.' },
  invalid: { title: 'Thanh toán đã xong', body: 'Bấm nút dưới để quay lại ứng dụng Gymini.' },
  pending: { title: 'Thanh toán đã xong', body: 'Hệ thống đang xác nhận giao dịch. Bấm nút dưới để quay lại ứng dụng Gymini.' },
};

/**
 * Chỉ mobile. Trang của ZaloPay tự redirect (không có thao tác người dùng), và Chrome Custom Tabs từ chối trao một chuỗi như vậy cho scheme của app ngoài (tab để trắng). Nên cầu trả 200 với một trang nhỏ này:
 * một lần chạm thật vào "Quay lại ứng dụng" (URL intent Android; deep link thường cho iOS/khác) là thao tác người dùng và luôn chạy được. `txnId` phải là UUID, nếu không bị bỏ (rỗng, pending): không có gì từ query
 * được phản chiếu thô. `status` chỉ để hiển thị và đến từ DB CỦA MÌNH; app sync lại trước khi hiện gì.
 */
export function renderMobileReturnPage(rawTxnId: string, uiStatus: ReturnUiStatus, nonce: string): string {
  const txnId = UUID_RE.test(rawTxnId) ? rawTxnId : '';
  const status: ReturnUiStatus = txnId ? uiStatus : 'pending';
  const qs = `txnId=${encodeURIComponent(txnId)}&status=${status}`;
  const deepLink = `${MOBILE_DEEP_LINK_PREFIX}client/payments/result?${qs}`;
  const intentUrl = `intent://client/payments/result?${qs}#Intent;scheme=fitnessassistant;package=${ANDROID_PACKAGE};end`;
  const text = PAGE_TEXT[status];
  return `<!doctype html>
<html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(text.title)}</title>
<style>
 body{font-family:Arial,Helvetica,sans-serif;background:#f5f6f8;color:#1b1f24;margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box}
 .card{background:#fff;border-radius:16px;box-shadow:0 6px 24px rgba(0,0,0,.1);max-width:380px;width:100%;padding:28px 22px;text-align:center}
 h1{font-size:22px;margin:0 0 10px}
 p{font-size:15px;line-height:1.5;margin:0 0 22px;color:#444}
 a.btn{display:block;background:#16a34a;color:#fff;text-decoration:none;font-weight:bold;font-size:17px;padding:16px;border-radius:12px}
 a.alt{display:inline-block;margin-top:16px;font-size:13px;color:#555}
</style></head>
<body><div class="card">
 <h1>${escapeHtml(text.title)}</h1>
 <p>${escapeHtml(text.body)}</p>
 <a class="btn" href="${escapeHtml(intentUrl)}">Quay lại ứng dụng</a>
 <a class="alt" href="${escapeHtml(deepLink)}">Mở bằng liên kết khác</a>
</div>
<script nonce="${nonce}">try{location.href=${JSON.stringify(deepLink).replace(/</g, '\\u003c')};}catch(e){}</script>
</body></html>`;
}

/** Trạng thái hiển thị suy từ trạng thái giao dịch ĐÃ LƯU của chính mình (không bao giờ từ thứ cổng đặt trong URL). */
export function uiStatusFromDbStatus(status: string | null | undefined): ReturnUiStatus {
  if (status === 'PAID' || status === 'REFUNDED') return 'success';
  if (status === 'FAILED' || status === 'CANCELLED') return 'failed';
  return 'pending';
}
