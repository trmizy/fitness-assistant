import { testAccountsBlocked } from '@gym-coach/shared';
import { fetchTestAccountIds } from '../clients/test-accounts.client';
import { randomUUID } from 'crypto';
import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { logger } from '@gym-coach/shared';
import { transactionRepository } from '../repositories/transaction.repository';
import { walletService } from '../services/wallet.service';
import { computeFingerprint, checkIdempotency } from '../utils/idempotency';
import { extractUser, requireAuth, requireRoles } from '../middleware/auth.middleware';
import { Prisma } from '../generated/prisma';
import { buildReconciliationReport, runAndRecordAdminReconciliation, ReconciliationTooSoonError, listReconciliationRuns, reconciliationRunsQuerySchema } from '../services/reconcile.service';
import { buildFinanceOverview, isFinanceGroupBy } from '../services/finance-report.service';
import { parseWithdrawalStatusFilter } from '../utils/withdrawal-status-filter';
import { withdrawalService } from '../services/withdrawal.service';
import { postServiceJson } from '../clients/service-lambda.client';
import adminObligationsRoutes from './admin-obligations.routes';
import { assertRefundNotBypassingCase, RefundGuardError } from '../services/refund-case-guard';
import { sendAdminWriteError } from '../utils/admin-error';
import { noWalletRefundRefusal } from '../utils/refund-refusal';
import { adminTransactionsQuerySchema, adminTransactionsService, isUuid } from '../services/admin-transactions.service';

const INTERNAL_SERVICE_SECRET =
  process.env.INTERNAL_SERVICE_SECRET || 'dev_internal_service_secret_change_in_production';

const router = Router();
// Router này trước đây KHÔNG có auth riêng, hoàn toàn dựa vào chốt requireRoles('ADMIN') của gateway cho /admin/payments/*. Vì cổng của payment-service được
// publish thẳng ra host trong docker-compose.dev.yml, nên caller nào chạm thẳng vào service này (bỏ qua gateway) đều gọi được /admin/payments/:id/refund (endpoint đảo
// tiền THẬT) mà không cần xác thực. Giờ mọi route trong file đều tự yêu cầu một token ADMIN đã xác minh.
router.use(extractUser, requireAuth, requireRoles('ADMIN'));

// Báo cáo nghĩa vụ chỉ đọc (phải đặt trên các route '/:id/...' bên dưới).
router.use('/obligations', adminObligationsRoutes);

// Danh sách + chi tiết giao dịch tài chính chỉ đọc (DTO whitelist, xem admin-transactions.service.ts). Đăng ký trước mọi route '/:id/...' bên dưới để các đường tĩnh này
// không bao giờ bị che. Body lỗi: { error, code }.
router.get('/transactions', async (req: Request, res: Response) => {
  const parsed = adminTransactionsQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Tham số truy vấn không hợp lệ.', code: 'INVALID_QUERY' });
  }
  try {
    return res.json(await adminTransactionsService.list(parsed.data));
  } catch (err) {
    logger.error({ err: (err as Error).message }, '[payment-service] admin transactions list failed');
    return res.status(500).json({ error: 'Không tải được danh sách giao dịch.', code: 'TRANSACTIONS_LIST_FAILED' });
  }
});

router.get('/transactions/:id', async (req: Request, res: Response) => {
  if (!isUuid(req.params.id)) {
    return res.status(400).json({ error: 'Mã giao dịch không hợp lệ.', code: 'INVALID_ID' });
  }
  try {
    const detail = await adminTransactionsService.detail(req.params.id);
    if (!detail) return res.status(404).json({ error: 'Không tìm thấy giao dịch.', code: 'TRANSACTION_NOT_FOUND' });
    return res.json(detail);
  } catch (err) {
    logger.error({ err: (err as Error).message }, '[payment-service] admin transaction detail failed');
    return res.status(500).json({ error: 'Không tải được chi tiết giao dịch.', code: 'TRANSACTION_DETAIL_FAILED' });
  }
});

// GET /admin/payments: danh sách giao dịch thật (trước đây là mảng rỗng cứng bất kể có dữ liệu gì).
router.get('/', async (_req: Request, res: Response) => {
  const transactions = await transactionRepository.findRecent(200);
  res.json({ success: true, data: transactions });
});

// GET /admin/payments/gateway-discrepancies: các callback của cổng có số tiền không khớp giá giao dịch. Với chúng không có gì được settle (không ghi có escrow, không kích hoạt);
// mỗi cái cần quyết định thủ công (hoàn tiền cho người trả ở cổng, hoặc đối soát). metadata.gatewayDiscrepancy chứa số tiền kỳ vọng so với số cổng báo, nguồn
// (IPN / RETURN / POLL), số giao dịch của VNPay và số lần xuất hiện.
router.get('/gateway-discrepancies', async (_req: Request, res: Response) => {
  const transactions = await transactionRepository.findWithGatewayDiscrepancy(200);
  res.json({ success: true, data: transactions });
});

// GET /admin/payments/commissions: danh sách hoa hồng thật (trước đây là mảng rỗng cứng).
/**
 * GET /admin/payments/reconciliation: tiền có cộng khớp không?
 *
 * Báo escrow so với tổng mọi quyền đòi trên nó. `balanced: false` nghĩa là sổ cái đã tạo ra hay làm mất tiền ở đâu đó và phải điều tra trước mọi thứ khác;
 * `negativeWallets` luôn phải rỗng.
 * CHỈ ĐỌC và hợp đồng ổn định (dashboard của gateway, mobile và bộ E2E đọc `body.data`): 200 khi cân, 409 khi không, body { success, data: report }. Không ghi gì;
 * việc ghi một lần chạy là POST /reconciliation/runs bên dưới.
 */
router.get('/reconciliation', async (_req: Request, res: Response) => {
  const report = await buildReconciliationReport();
  return res.status(report.balanced ? 200 : 409).json({ success: report.balanced, data: report });
});

/**
 * GET /admin/payments/reconciliation/runs?limit&offset&status: lịch sử các lần kiểm tra đã ghi (mới nhất trước). Đăng ký trước mọi route '/:id/...'. Chỉ đọc; số tiền là chuỗi thập phân.
 */
router.get('/reconciliation/runs', async (req: Request, res: Response) => {
  const parsed = reconciliationRunsQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Tham số truy vấn không hợp lệ.', code: 'INVALID_QUERY' });
  }
  try {
    return res.json(await listReconciliationRuns(parsed.data));
  } catch (err) {
    logger.error({ err: (err as Error).message }, '[payment-service] admin reconciliation runs failed');
    return res.status(500).json({ error: 'Không tải được lịch sử đối soát.', code: 'RECONCILIATION_RUNS_FAILED' });
  }
});

/**
 * POST /admin/payments/reconciliation/runs: "chạy kiểm tra và lưu" (thao tác ghi duy nhất của màn đối soát; không bao giờ đụng tiền). Không có body. Ghi MỘT lần chạy,
 * trigger ADMIN, triggeredBy = user của token đã xác minh.
 * 201 { run } | 400 INVALID_BODY | 429 RECONCILIATION_RUN_TOO_SOON (cùng admin, < 30 giây kể từ lần chạy trước của họ; không chạy gì)
 * | 500 RECONCILIATION_FAILED (ghi một lần chạy ERROR khi có thể).
 */
router.post('/reconciliation/runs', async (req: Request, res: Response) => {
  const body = req.body as unknown;
  const bodyKeys = body && typeof body === 'object' ? Object.keys(body as object).length : 0;
  const rawLen = Number(req.headers['content-length'] ?? 0);
  if (bodyKeys > 0 || (body !== undefined && body !== null && typeof body !== 'object') || rawLen > 2) {
    return res.status(400).json({ error: 'Yêu cầu này không nhận nội dung kèm theo.', code: 'INVALID_BODY' });
  }
  try {
    const run = await runAndRecordAdminReconciliation(req.user!.userId);
    return res.status(201).json({ run });
  } catch (err) {
    if (err instanceof ReconciliationTooSoonError) {
      return res.status(429).json({ error: 'Vừa chạy đối soát xong, thử lại sau ít giây.', code: 'RECONCILIATION_RUN_TOO_SOON' });
    }
    logger.error({ err: (err as Error).message }, '[payment-service] admin reconciliation run failed');
    return res.status(500).json({ error: 'Không chạy được đối soát sổ ví.', code: 'RECONCILIATION_FAILED' });
  }
});

/**
 * GET /admin/payments/finance-overview?groupBy=day|week|month|quarter|year&from=ISO&to=ISO
 *
 * Admin "Tài chính" → tab Tổng quan: thu/chi/doanh thu ròng theo khoảng thời gian, gộp theo ngày/tuần/tháng/quý. `from`/`to` mặc định 30 ngày gần nhất khi bỏ trống
 * để tab có biểu đồ hợp lý ngay lần tải đầu.
 */
router.get('/finance-overview', async (req: Request, res: Response) => {
  const rawGroupBy = req.query.groupBy;
  if (rawGroupBy !== undefined && !isFinanceGroupBy(rawGroupBy)) {
    return res.status(400).json({ success: false, error: { code: 'INVALID_GROUP_BY', message: 'groupBy không hợp lệ — chỉ nhận day, week, month, quarter hoặc year' } });
  }
  const groupBy = rawGroupBy === undefined ? 'day' : rawGroupBy;
  const to = req.query.to ? new Date(String(req.query.to)) : new Date();
  const from = req.query.from
    ? new Date(String(req.query.from))
    : new Date(to.getTime() - 30 * 24 * 60 * 60 * 1000);

  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from >= to) {
    return res.status(400).json({ success: false, error: { code: 'INVALID_RANGE', message: 'from phải trước to và cả hai phải là ngày hợp lệ' } });
  }

  // Tài khoản test/seed/eval bị loại ở server (null = tắt lọc hoặc không đọc được auth -> không lọc, có gắn cờ).
  const excludeUserIds = testAccountsBlocked() ? await fetchTestAccountIds() : null;
  const report = await buildFinanceOverview({ from, to, groupBy, excludeUserIds });
  return res.json({ success: true, data: report });
});

router.get('/commissions', async (_req: Request, res: Response) => {
  const commissions = await transactionRepository.findRecentCommissions(200);
  res.json({ success: true, data: commissions });
});

// PATCH /admin/payments/commissions/:id/settle: đã ngừng. Route này có từ trước luồng rút tiền bên dưới và chưa từng nối với logic settle thật nào (không có state machine,
// không tích hợp chuyển khoản chi, không có dấu vết kiểm toán); đã kiểm bằng grep không có caller nào còn POST/PATCH đường này. Tiền hoa hồng nằm sẵn trong bucket AVAILABLE
// của từng đối tác ngay khi kiếm được (xem wallet.service.ts); "settle" nó chỉ là yêu cầu rút qua GET/POST /admin/withdrawals bên dưới, là luồng thật và có test. Giữ lại ở
// dạng 410 thay vì xoá hẳn để bundle cũ còn cache nhận được lời giải thích thay vì 404 trơ trọi.
router.patch('/commissions/:id/settle', (_req, res) => {
  res.status(410).json({
    success: false,
    error: {
      code: 'ENDPOINT_RETIRED',
      message: 'Commission settlement now goes through the withdrawal flow — see /admin/withdrawals.',
    },
  });
});

// Phía admin của luồng rút tiền thủ công. approve/reject là các bước xem xét tuỳ chọn trước khi tiền thật sự di chuyển; markPaid là bước duy nhất chạm sổ cái, và chỉ sau khi admin
// xác nhận một lần chuyển khoản ngân hàng/ví điện tử thật đã xảy ra.
router.get('/withdrawals', async (req: Request, res: Response) => {
  const parsed = parseWithdrawalStatusFilter(req.query.status);
  if (!parsed.ok) {
    return res.status(400).json({ success: false, error: { code: 'INVALID_STATUS_FILTER', message: 'Trạng thái lọc không hợp lệ — chỉ nhận PENDING, APPROVED, PAID hoặc REJECTED' } });
  }
  // Không có tham số status thì giữ hàng đợi gốc (PENDING + APPROVED).
  const list = parsed.status ? await withdrawalService.listByStatus(parsed.status) : await withdrawalService.listPending();
  return res.json({ success: true, data: list });
});

const reviewSchema = z.object({ reason: z.string().min(1).optional() });
const markPaidSchema = z.object({ bankReference: z.string().min(1) });

router.post('/withdrawals/:id/approve', async (req: Request, res: Response) => {
  try {
    const updated = await withdrawalService.approve(req.params.id, req.user!.userId);
    res.json({ success: true, data: updated });
  } catch (e) {
    sendAdminWriteError(res, e, 'withdrawal.approve');
  }
});

router.post('/withdrawals/:id/reject', async (req: Request, res: Response) => {
  const parsed = reviewSchema.safeParse(req.body);
  if (!parsed.success || !parsed.data.reason) {
    return res.status(400).json({ success: false, error: { code: 'REASON_REQUIRED' } });
  }
  try {
    const updated = await withdrawalService.reject(req.params.id, req.user!.userId, parsed.data.reason);
    return res.json({ success: true, data: updated });
  } catch (e) {
    return sendAdminWriteError(res, e, 'withdrawal.reject');
  }
});

router.post('/withdrawals/:id/mark-paid', async (req: Request, res: Response) => {
  const parsed = markPaidSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten() } });
  }
  try {
    const updated = await withdrawalService.markPaid(req.params.id, req.user!.userId, parsed.data.bankReference);
    return res.json({ success: true, data: updated });
  } catch (e) {
    return sendAdminWriteError(res, e, 'withdrawal.mark-paid');
  }
});

// Admin thực hiện là user của TOKEN ĐÃ XÁC MINH (req.user.userId), không bao giờ là field trong body: body có `adminId` (hay field thừa nào khác) bị từ chối 400.
const refundSchema = z
  .object({
    reason: z.string().min(1),
  })
  .strict();

// POST /admin/payments/:id/refund: payment-service là nguồn sự thật duy nhất cho logic hoàn tiền/sổ cái/hoa hồng; gym-service và user-service không cài lại mà chỉ gọi endpoint này.
router.post('/:id/refund', async (req: Request, res: Response) => {
  const parsed = refundSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten() } });
  }
  const { reason } = parsed.data;
  const adminId = req.user!.userId; // requireAuth + requireRoles('ADMIN') ran above: this is the verified identity
  const originalTransactionId = req.params.id;

  const original = await transactionRepository.findById(originalTransactionId);
  if (!original) {
    return res.status(404).json({ success: false, error: { code: 'NOT_FOUND' } });
  }

  // Chỉ giao dịch gốc PAID mới hoàn được: chặn hoàn hai lần giao dịch đã REFUNDED, và chặn hoàn thứ chưa từng hoàn tất.
  if (original.status !== 'PAID') {
    const code = original.status === 'REFUNDED' ? 'ALREADY_REFUNDED' : 'NOT_REFUNDABLE';
    return res.status(409).json({ success: false, error: { code } });
  }

  // Hoàn tiền không được lách một Case tranh chấp. Service sở hữu được hỏi (chỉ đọc) TRƯỚC khi ghi bất cứ gì; 409 của nó được trả nguyên, và service sở hữu không trả lời thì TỪ CHỐI hoàn.
  try {
    await assertRefundNotBypassingCase(original);
  } catch (e) {
    if (e instanceof RefundGuardError) {
      return res.status(e.status).json({ success: false, error: { code: e.code, message: e.message, ...(e.details === undefined ? {} : { details: e.details }) } });
    }
    throw e;
  }

  if (!original.payerWalletId || !original.receiverWalletId) {
    // Cùng status (400) và cùng việc từ chối như trước, chỉ khác mã/thông điệp nay nói rõ LÝ DO bằng tiếng Việt. Khoản mua trả thẳng ở cổng (VNPay) chưa từng đụng ví nên
    // không có bút toán sổ cái nào để nút này đảo.
    return res.status(400).json({ success: false, error: noWalletRefundRefusal(original) });
  }

  const commission = await transactionRepository.findCommissionByTransactionId(original.id);
  if (!commission) {
    return res.status(500).json({ success: false, error: { code: 'MISSING_COMMISSION_RECORD' } });
  }

  const refundRequestId = randomUUID();
  const idempotencyKey = `refund:${refundRequestId}`;
  const fingerprint = computeFingerprint({
    originalTransactionId: original.id,
    amount: original.amount.toString(),
    adminId,
  });
  const check = await checkIdempotency(idempotencyKey, fingerprint);
  if (check.kind === 'CONFLICT') {
    return res.status(409).json({ success: false, error: { code: 'IDEMPOTENCY_KEY_CONFLICT' } });
  }

  // Kiểm tra số dư trước khi đụng gì: ví không bao giờ được âm, kể cả với hoàn tiền. Hệ thống này không có khái niệm nợ/số dư âm.
  const affordable = await walletService.checkRefundAffordable(
    original.receiverWalletId,
    commission.partnerPayoutAmount,
    commission.platformFeeAmount,
  );

  const refundTxn = await transactionRepository.create({
    payerId: original.payerId,
    purpose: 'REFUND',
    gymId: original.gymId,
    ptId: original.ptId,
    membershipId: original.membershipId,
    ptContractId: original.ptContractId,
    amount: original.amount,
    currency: original.currency,
    status: 'PROCESSING',
    idempotencyKey,
    requestFingerprint: fingerprint,
    payerWalletId: original.payerWalletId,
    receiverWalletId: original.receiverWalletId,
    relatedEntityType: original.relatedEntityType,
    relatedEntityId: original.relatedEntityId,
    activationStatus: 'PENDING',
    initiatedBy: adminId,
    sourceService: 'payment-service',
    refundOfTransactionId: original.id,
    metadata: { reason },
  });

  if (!affordable) {
    await transactionRepository.markFailed(refundTxn.id);
    return res.status(409).json({
      success: false,
      error: { code: 'INSUFFICIENT_REFUND_FUNDS' },
      data: { transactionId: refundTxn.id, status: 'FAILED' },
    });
  }

  try {
    await walletService.reverseTransfer({
      payerWalletId: original.payerWalletId,
      receiverWalletId: original.receiverWalletId,
      amount: new Prisma.Decimal(original.amount),
      commissionAmount: commission.platformFeeAmount,
      refundTransactionId: refundTxn.id,
      originalTransactionId: original.id,
      platformCommissionId: commission.id,
    });
  } catch (err) {
    logger.error({ error: 'Refund reversal failed', transactionId: refundTxn.id, message: (err as Error).message });
    await transactionRepository.markFailed(refundTxn.id);
    return res.status(500).json({ success: false, error: { code: 'REFUND_FAILED' }, data: { transactionId: refundTxn.id, status: 'FAILED' } });
  }

  // Đảo sổ cái thành công và cả hai giao dịch đã đổi trạng thái (PAID / REFUNDED); giờ gọi đồng bộ endpoint huỷ-sau-hoàn-tiền tương ứng. Nếu lời gọi này lỗi, phía tiền đã đúng và
  // cuối cùng; vòng poll đối soát huỷ-sau-hoàn-tiền sẽ retry cho đến khi entity thật sự bị huỷ.
  try {
    const body = { originalTransactionId: original.id, refundTransactionId: refundTxn.id };
    const headers = { 'x-service-secret': INTERNAL_SERVICE_SECRET };
    if (original.relatedEntityType === 'GYM_MEMBERSHIP') {
      await postServiceJson({
        service: 'gym',
        path: `/internal/gym-memberships/${original.relatedEntityId}/cancel-after-refund`,
        body,
        headers,
      });
    } else {
      await postServiceJson({
        service: 'user',
        path: `/internal/contracts/${original.relatedEntityId}/cancel-after-refund`,
        body,
        headers,
      });
    }
    await transactionRepository.markActivated(refundTxn.id);
  } catch (err) {
    logger.warn({ error: 'cancel-after-refund call failed, reconciliation will retry', transactionId: refundTxn.id, message: (err as Error).message });
  }

  return res.json({ success: true, data: { transactionId: refundTxn.id, status: 'PAID' } });
});

// POST /admin/payments/:transactionId/retry-activation: retry thủ công cho giao dịch đã vượt trần retry tự động của job đối soát. Dùng lại đúng các endpoint kích hoạt / huỷ-sau-hoàn-tiền
// idempotent mà chính job đối soát gọi.
router.post('/:transactionId/retry-activation', async (req: Request, res: Response) => {
  const txn = await transactionRepository.findById(req.params.transactionId);
  if (!txn) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND' } });
  if (txn.status !== 'PAID' || txn.activationStatus === 'ACTIVATED') {
    return res.status(400).json({ success: false, error: { code: 'NOTHING_TO_RETRY' } });
  }

  const headers = { 'x-service-secret': INTERNAL_SERVICE_SECRET };
  try {
    if (txn.purpose === 'REFUND') {
      const body = { originalTransactionId: txn.refundOfTransactionId, refundTransactionId: txn.id };
      if (txn.relatedEntityType === 'GYM_MEMBERSHIP') {
        await postServiceJson({
          service: 'gym',
          path: `/internal/gym-memberships/${txn.relatedEntityId}/cancel-after-refund`,
          body,
          headers,
        });
      } else {
        await postServiceJson({
          service: 'user',
          path: `/internal/contracts/${txn.relatedEntityId}/cancel-after-refund`,
          body,
          headers,
        });
      }
    } else {
      const body = { transactionId: txn.id };
      if (txn.relatedEntityType === 'GYM_MEMBERSHIP') {
        await postServiceJson({
          service: 'gym',
          path: `/internal/gym-memberships/${txn.relatedEntityId}/activate`,
          body,
          headers,
        });
      } else if (txn.relatedEntityType === 'PT_CONTRACT') {
        // Xử lý giống webhook và sweep đối soát: câu trả lời "không thể kích hoạt" dứt khoát của user-service thì hoàn tiền cho client thay vì đánh dấu đã kích hoạt
        // (activateOrRefund tự đánh dấu giao dịch ở cả hai kết quả).
        const { activateOrRefund } = await import('../services/reconciliation.service');
        const outcome = await activateOrRefund(txn);
        return res.json({ success: true, data: { outcome } });
      } else {
        await postServiceJson({
          service: 'user',
          path: `/internal/contracts/${txn.relatedEntityId}/activate-after-payment`,
          body,
          headers,
        });
      }
    }
    await transactionRepository.markActivated(txn.id);
    return res.json({ success: true });
  } catch (err) {
    logger.error({ error: 'Manual retry-activation failed', transactionId: txn.id, message: (err as Error).message });
    // Thông điệp gốc (lỗi tiếng Anh nội bộ từ service phía sau) chỉ nằm trong log ở trên; admin nhận một câu tiếng Việt cố định.
    return res.status(502).json({ success: false, error: { code: 'RETRY_FAILED', message: 'Chưa thử lại được khoản hoàn tiền. Hãy tải lại và kiểm tra trạng thái trước khi thử lại.' } });
  }
});

export default router;
