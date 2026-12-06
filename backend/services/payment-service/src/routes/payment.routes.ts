import { Router, Request, Response } from 'express';
import { extractUser, requireAuth } from '../middleware/auth.middleware';
import { transactionRepository } from '../repositories/transaction.repository';
import { providerConfigStatus, DEFAULT_PROVIDER } from '../services/payment.service';
import { pollAndSettle } from '../services/webhook.service';
import { failureMessage } from '../utils/safe-error';
import { logger } from '@gym-coach/shared';

const router = Router();
router.use(extractUser, requireAuth);

// GET /me/payments: lịch sử thanh toán/giao dịch của chính người gọi. Trước đây là stub không xác thực, luôn trả mảng rỗng bất kể ai hỏi hay đã xảy ra gì; giờ lịch sử thật đến từ
// transactionRepository, khoanh theo người gọi đã xác thực.
router.get('/', async (req: Request, res: Response) => {
  const transactions = await transactionRepository.findByPayerId(req.user!.userId);
  res.json({ success: true, data: transactions });
});

/**
 * GET /me/payments/methods: các cổng mà người trả thực sự được chọn ngay lúc này.
 *
 * Server quyết định, không phải bundle. Cổng nào chạy được phụ thuộc deployment này đang giữ thông tin xác thực nào, và danh sách viết cứng trong UI sẽ lệch ngay khi vận hành thêm hoặc bớt một cổng; đưa ra một
 * phương thức không hoàn tất được còn tệ hơn không đưa, vì người dùng chỉ biết sau khi đã quyết định mua.
 *
 * Cổng không dùng được vẫn được liệt kê, kèm `configured: false` và lý do, để bộ chọn làm mờ chúng một cách trung thực thay vì giả vờ chúng không tồn tại.
 */
router.get('/methods', async (_req: Request, res: Response) => {
  const catalogue: { provider: string; label: string; description: string }[] = [
    { provider: 'VNPAY', label: 'VNPay', description: 'Thẻ ATM nội địa, Internet Banking, thẻ quốc tế' },
    { provider: 'ZALOPAY', label: 'ZaloPay', description: 'Quét mã QR bằng ứng dụng ZaloPay' },
  ];

  const methods = catalogue.map((m) => {
    const status = providerConfigStatus(m.provider);
    return {
      ...m,
      configured: status.configured,
      // Hiện cho khách dưới phương thức bị làm mờ. Tên biến env thiếu / "đặt X=true" là chi tiết vận hành (cùng luật với việc từ chối checkout), nên khách nhận một câu thường;
      // vận hành đọc nguyên nhân trong log từ chối checkout.
      unavailableReason: status.configured ? null : 'Phương thức này tạm thời chưa dùng được',
    };
  });

  // Mặc định chọn cái dùng được đầu tiên để bộ chọn không bao giờ mở ra với một cổng chết được chọn sẵn.
  const preferred = (process.env.PAYMENT_PROVIDER ?? DEFAULT_PROVIDER).toUpperCase();
  const defaultProvider =
    methods.find((m) => m.provider === preferred && m.configured)?.provider ??
    methods.find((m) => m.configured)?.provider ??
    null;

  return res.json({ success: true, data: { methods, defaultProvider } });
});

// GET /me/payments/:id: một giao dịch, chỉ chủ sở hữu. Trả 404 (không phải 403) với giao dịch có tồn tại nhưng thuộc người khác, để endpoint này không bao giờ xác nhận/phủ nhận
// id giao dịch của người dùng khác có tồn tại.
router.get('/:id', async (req: Request, res: Response) => {
  const txn = await transactionRepository.findById(req.params.id);
  if (!txn || txn.payerId !== req.user!.userId) {
    res.status(404).json({ success: false, error: { code: 'NOT_FOUND' } });
    return;
  }
  res.json({ success: true, data: txn });
});

// POST /me/payments/:id/sync: chủ động kiểm tra giao dịch này ở chính cổng của nó thay vì chờ sweep đối soát 5 phút hay một IPN không tới được deployment này (ZaloPay). Chỉ chủ sở hữu, cùng luật
// 404-không-403 như GET ở trên. Chính pollAndSettle là chốt no-op duy nhất cho thứ đã ở trạng thái cuối (PAID/FAILED/CANCELLED/REFUNDED): KHÔNG được lặp lại ở đây dưới dạng kiểm tra riêng PROCESSING,
// vì checkout được tạo PENDING và không bao giờ sang PROCESSING, nên kiểm tra đó từng bỏ qua mọi khoản mua thật mà không hỏi cổng.
router.post('/:id/sync', async (req: Request, res: Response) => {
  const txn = await transactionRepository.findById(req.params.id);
  if (!txn || txn.payerId !== req.user!.userId) {
    res.status(404).json({ success: false, error: { code: 'NOT_FOUND' } });
    return;
  }
  try {
    const result = await pollAndSettle(txn);
    const fresh = result === 'PAID' ? await transactionRepository.findById(txn.id) : txn;
    // purpose/relatedEntityType để trang kết quả nói đúng cái gì đã được kích hoạt (membership, hợp đồng PT, ...) thay vì câu chữ nạp ví chung chung, và dẫn tới đúng chỗ thay vì một ví mà
    // không khoản mua nào còn chạm tới.
    res.json({
      success: true,
      data: {
        status: fresh?.status ?? txn.status,
        gatewayResult: result,
        purpose: fresh?.purpose ?? txn.purpose,
        relatedEntityType: fresh?.relatedEntityType ?? txn.relatedEntityType,
        relatedEntityId: fresh?.relatedEntityId ?? txn.relatedEntityId,
      },
    });
  } catch (e: any) {
    logger.error({ err: e?.message, transactionId: txn.id }, '[payment-service] payment sync failed');
    res.status(e.status || 500).json({ success: false, error: { code: 'SYNC_FAILED', message: failureMessage('SYNC_FAILED') } });
  }
});

export default router;
