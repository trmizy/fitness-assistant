import { Router, Request, Response } from 'express';
import { logger } from '@gym-coach/shared';
import { buildSimulatedReturnQuery, isVnpaySimulateEnabled } from '../providers/vnpay.provider';
import { transactionRepository } from '../repositories/transaction.repository';
import { handleVnpayCallback } from '../services/vnpay-callback.service';
import { randomBytes } from 'crypto';
import {
  buildResultRedirect,
  uiStatusFromDbStatus,
  renderMobileReturnPage,
  MOBILE_DEEP_LINK_PREFIX,
  type ReturnUiStatus,
} from '../services/payment-return-redirect';

const router = Router();

// Nguồn duy nhất cho "checkout demo có bật không": VNPAY_SIMULATE=true VÀ không phải NODE_ENV=production
// (xem vnpay.provider.ts: ở production cờ này bị bỏ qua và log lỗi).
const SIMULATE = isVnpaySimulateEnabled();

// GET /payments/vnpay/sim?txnId=...: trang checkout DEMO (chỉ khi VNPAY_SIMULATE=true).
// Thay trang của VNPay cho buổi demo không có tiền thật / không có merchant thật.
// Hai nút trỏ tới handler return THẬT với query ký bằng HASH_SECRET của mình.
router.get('/vnpay/sim', async (req: Request, res: Response) => {
  if (!SIMULATE) return res.status(404).send('Not found');
  const txnId = typeof req.query.txnId === 'string' ? req.query.txnId : '';
  const txn = await transactionRepository.findById(txnId);
  if (!txn) return res.status(404).send('Transaction not found');

  const amount = Number(txn.amount);
  const amountVnd = amount.toLocaleString('vi-VN');
  const okUrl = `/payments/vnpay/return?${buildSimulatedReturnQuery({ txnRef: txnId, amount, success: true })}`;
  const failUrl = `/payments/vnpay/return?${buildSimulatedReturnQuery({ txnRef: txnId, amount, success: false })}`;

  return res.set('Content-Type', 'text/html; charset=utf-8').send(`<!doctype html>
<html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>VNPAY — Cổng thanh toán (DEMO)</title>
<style>
 body{font-family:Arial,Helvetica,sans-serif;background:#eef1f5;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center}
 .card{background:#fff;border-radius:14px;box-shadow:0 8px 30px rgba(0,0,0,.12);width:380px;overflow:hidden}
 .hd{background:#004a99;color:#fff;padding:16px 20px;font-weight:bold;font-size:20px;letter-spacing:1px;display:flex;justify-content:space-between;align-items:center}
 .hd small{font-weight:normal;font-size:11px;opacity:.85}
 .bd{padding:22px 20px}
 .row{display:flex;justify-content:space-between;padding:9px 0;border-bottom:1px dashed #e3e3e3;font-size:14px;color:#333}
 .row b{color:#111}
 .amt{font-size:26px;color:#c60000;font-weight:bold;text-align:right;margin:14px 0 6px}
 .note{background:#fff8e1;border:1px solid #ffe082;color:#8a6d00;font-size:12px;padding:8px 10px;border-radius:8px;margin:12px 0}
 a.btn{display:block;text-align:center;text-decoration:none;padding:13px;border-radius:9px;font-weight:bold;margin-top:10px}
 .pay{background:#0a7d28;color:#fff}
 .cancel{background:#f1f1f1;color:#555}
</style></head>
<body><div class="card">
 <div class="hd"><span>VNPAY<small> QR</small></span><small>MÔI TRƯỜNG DEMO</small></div>
 <div class="bd">
   <div class="row"><span>Nhà cung cấp</span><b>Gymini</b></div>
   <div class="row"><span>Nội dung</span><b>Nạp ví</b></div>
   <div class="row"><span>Mã giao dịch</span><b style="font-size:11px">${txnId.slice(0, 18)}…</b></div>
   <div class="amt">${amountVnd} ₫</div>
   <div class="note">🧪 Trang mô phỏng cho đồ án — không phát sinh tiền thật. Bấm nút bên dưới để giả lập kết quả từ VNPAY.</div>
   <a class="btn pay" href="${okUrl}">✔ Thanh toán thành công</a>
   <a class="btn cancel" href="${failUrl}">✖ Hủy / Thất bại</a>
 </div>
</div></body></html>`);
});

// GET /payments/vnpay/return: nơi VNPay redirect trình duyệt người trả sau checkout.
// Query string có chữ ký (vnp_SecureHash) nên kết quả PAID hợp lệ được phép cộng tiền ở đây, nhưng chỉ sau
// ĐÚNG các kiểm tra mà IPN phải qua (chữ ký, merchant, đơn tồn tại, số tiền CHÍNH XÁC, chưa xác nhận;
// xem handleVnpayCallback), và qua cùng handleEvent idempotent như IPN/sync, nên dù IPN / return / poll cái nào
// đến trước thì cũng chỉ cộng tiền một lần. Query do trình duyệt mang tới không bao giờ là cửa yếu hơn IPN
// server-to-server.
// UI vẫn phải xác nhận lại qua POST /me/payments/:id/sync; status trong redirect chỉ để hiển thị và
// frontend không tin nó.
router.get('/vnpay/return', async (req: Request, res: Response) => {
  const rawQuery = req.originalUrl.split('?')[1] ?? '';
  const txnRef = typeof req.query.vnp_TxnRef === 'string' ? req.query.vnp_TxnRef : '';

  let uiStatus: 'success' | 'failed' | 'invalid' = 'invalid';
  try {
    const result = await handleVnpayCallback(rawQuery, 'RETURN');
    uiStatus = result.uiStatus;
  } catch (err) {
    logger.error({ error: '[VNPayReturn] processing failed', txnRef, message: (err as Error).message });
  }

  // Đưa trình duyệt người trả về đúng nơi: deep link của app nếu checkout bắt đầu từ mobile (xem `platform`
  // trong checkoutSchema ở internal.routes.ts, được lưu trên giao dịch lúc tạo vì đến đây request gốc đã mất), còn
  // lại là trang kết quả web. Cả hai trường hợp đều không tin `uiStatus`: cả hai đích đều hỏi lại server qua
  // POST /me/payments/:id/sync trước khi hiển thị gì.
  // Base của web là origin thật của người trả đã lưu trên giao dịch ở `returnBaseUrl`, không phải FRONTEND_URL
  // tĩnh trong .env (xem payment-return-redirect.ts).
  return res.redirect(302, await buildResultRedirect(txnRef, uiStatus));
});

// GET /payments/zalopay/return: trang gateway của ZaloPay KHÔNG điều hướng sang scheme tuỳ biến
// (`fitnessassistant://`), nên checkout mobile từng kẹt mãi ở "THANH TOÁN THÀNH CÔNG". Giống VNPay, ZaloPay
// giờ quay về route https này, route 302 tiếp sang deep link của app (mobile) hoặc trang kết quả web.
// Ở đây KHÔNG đánh dấu gì là đã trả: query ZaloPay nối thêm (status, apptransid, checksum...) mình không
// kiểm chữ ký được, tiền chỉ được settle bằng callback server-to-server có chữ ký / sync. Status hiển thị suy
// từ giao dịch đã lưu của mình (pending cho đến khi callback đến) và màn kết quả vẫn hỏi lại
// POST /me/payments/:id/sync. txnId lạ/thiếu thì không báo lỗi.
router.get('/zalopay/return', async (req: Request, res: Response) => {
  const txnId = typeof req.query.txnId === 'string' ? req.query.txnId : '';
  let uiStatus: ReturnUiStatus = 'pending';
  try {
    const txn = txnId ? await transactionRepository.findById(txnId) : null;
    uiStatus = uiStatusFromDbStatus(txn?.status);
  } catch (err) {
    logger.error({ error: '[ZaloPayReturn] processing failed', txnId, message: (err as Error).message });
  }
  const target = await buildResultRedirect(txnId, uiStatus);
  if (target.startsWith(MOBILE_DEEP_LINK_PREFIX)) {
    // Mobile: 302 sang custom scheme bị Chrome Custom Tabs chặn khi không có thao tác người dùng ngay trước đó
    // (ZaloPay tự redirect), để lại tab trắng. Nên trả trang bấm-để-quay-lại (đã gặp trên thiết bị thật).
    const nonce = randomBytes(16).toString('base64');
    return res
      .status(200)
      .set({
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'`,
      })
      .send(renderMobileReturnPage(txnId, uiStatus, nonce));
  }
  return res.redirect(302, target);
});

export default router;
