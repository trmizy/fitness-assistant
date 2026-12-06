import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { extractUser, requireAuth } from '../middleware/auth.middleware';
import { requireWalletHolderRole } from '../middleware/wallet-holder.middleware';
import { walletService } from '../services/wallet.service';
import { walletRepository } from '../repositories/wallet.repository';
import { withdrawalService } from '../services/withdrawal.service';
import type { WalletOwnerType } from '../generated/prisma';
import { classifyWalletEntry } from '../services/wallet-entry-category';
import { buildPtWalletContractsView } from '../services/pt-wallet-contracts.service';
import { logger } from '@gym-coach/shared';
import { withdrawalErrorResponse } from '../utils/safe-error';
import { INVALID_AMOUNT_BODY, isValidWithdrawalAmount } from '../utils/withdrawal-amount';

const router = Router();
router.use(extractUser, requireAuth);

/** Các dòng lịch sử như đã lưu cộng `category` suy ra, bổ sung (xem wallet-entry-category.ts). */
async function historyFor(walletId: string) {
  const entries = await walletRepository.findLedgerEntriesWithPurpose(walletId);
  return entries.map(({ transaction, ...entry }) => ({ ...entry, category: classifyWalletEntry(entry, transaction) }));
}

// GET /me/wallet: luôn là ví CLIENT (người mua), bất kể các vai trò khác của user.
// Chỉ CUSTOMER / PT được có ví: GYM_OWNER (hay vai trò khác) bị từ chối 403 và KHÔNG tạo ví (requireWalletHolderRole).
//
// Ví client giờ chỉ tồn tại để nhận hoàn tiền và bồi thường; mua hàng đi thẳng tới cổng thanh toán. Cả hai bucket được trả để UI nói được cái gì rút được và cái gì còn gắn với một hợp đồng đang chạy.
router.get('/wallet', requireWalletHolderRole, async (req: Request, res: Response) => {
  const wallet = await walletService.getOrCreateWallet('CLIENT', req.user!.userId);
  res.json({ success: true, data: wallet });
});

// GET /me/wallet/transactions
router.get('/wallet/transactions', requireWalletHolderRole, async (req: Request, res: Response) => {
  const wallet = await walletRepository.findByOwner('CLIENT', req.user!.userId);
  if (!wallet) return res.json({ success: true, data: [] });
  return res.json({ success: true, data: await historyFor(wallet.id) });
});

/**
 * Nạp ví đã bỏ.
 *
 * Client trả từng khoản mua thẳng ở cổng nên không có gì để nạp trước; ví client giờ chỉ nhận hoàn tiền và bồi thường no-show. Route vẫn giữ, trả 410, vì bundle cũ còn cache hay bộ test cũ
 * vẫn gọi nó xứng đáng nhận một lời giải thích thay vì 404 trông như lỗi triển khai.
 */
const topupGone = (_req: Request, res: Response) =>
  res.status(410).json({
    success: false,
    error: {
      code: 'TOPUP_REMOVED',
      message: 'Wallet top-up has been removed — pay for each purchase at the gateway. The wallet only receives refunds.',
    },
  });

router.post('/wallet/topup', topupGone);
router.post('/wallet/topup/:transactionId/sync', topupGone);

// GET /me/pt-wallet: luôn là ví thu nhập PT. Được chặn bằng việc giữ vai trò PT, không phải bằng việc ví có lịch sử giao dịch hay không: PT chưa có thu nhập vẫn nhận số dư 0.00 thật, không phải lỗi.
router.get('/pt-wallet', async (req: Request, res: Response) => {
  if (req.user!.role !== 'PT') {
    return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'PT role required' } });
  }
  const wallet = await walletService.getOrCreateWallet('PT', req.user!.userId);
  return res.json({ success: true, data: wallet });
});

// GET /me/pt-wallet/contracts: tiền của PT THEO TỪNG HỢP ĐỒNG, suy ra từ sổ cái (chỉ đọc): giá trị, thu nhập dự kiến, pending (chưa kiếm), đã kiếm, bị giữ (đã kiếm, không rút được) và khi nào về.
// Luôn là ví của chính người gọi.
router.get('/pt-wallet/contracts', async (req: Request, res: Response) => {
  if (req.user!.role !== 'PT') {
    return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'PT role required' } });
  }
  try {
    return res.json({ success: true, data: await buildPtWalletContractsView(req.user!.userId) });
  } catch (err) {
    logger.error({ err: (err as Error).message }, '[payment-service] pt wallet contracts view failed');
    return res.status(500).json({ success: false, error: { code: 'PT_WALLET_CONTRACTS_FAILED', message: 'Không tải được tiền theo từng hợp đồng.' } });
  }
});

// GET /me/pt-wallet/transactions
router.get('/pt-wallet/transactions', async (req: Request, res: Response) => {
  if (req.user!.role !== 'PT') {
    return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'PT role required' } });
  }
  const wallet = await walletRepository.findByOwner('PT', req.user!.userId);
  if (!wallet) return res.json({ success: true, data: [] });
  return res.json({ success: true, data: await historyFor(wallet.id) });
});

// Yêu cầu rút tự phục vụ cho hai loại chủ ví mà chính payment-service xác thực được: CLIENT (chỉ phần có nguồn hoàn tiền/bồi thường) và PT (ví thu nhập). GYM đi qua proxy đã xác minh chủ sở hữu của
// gym-service thay thế, xem /withdrawals/gym/:gymId trong internal.routes.ts.
const withdrawalRequestSchema = z.object({
  amount: z.string().min(1),
  payoutInfo: z.string().min(1),
});

/**
 * Lời gọi /me/withdrawals nói về ví nào trong các ví CỦA CHÍNH người gọi. PT cũng là client: hoàn tiền và bồi thường vào ví CLIENT (GET /me/wallet), thu nhập dạy học vào ví PT, nên caller gọi tên ví bằng
 * `wallet: "CLIENT" | "PT"` (body với POST, query với GET). Vắng -> mặc định lịch sử (vai trò PT -> PT, còn lại CLIENT), để bản app cũ chạy y như trước. Ví luôn khoá theo req.user.userId, không bao giờ theo
 * thứ client gửi. CUSTOMER chỉ được dùng CLIENT (403 nếu khác); giá trị khác là 400.
 */
export function resolveWithdrawalWallet(
  role: string | undefined,
  raw: unknown,
): { ok: true; ownerType: WalletOwnerType } | { ok: false; status: number; code: string; message: string } {
  if (raw === undefined || raw === null || raw === '') return { ok: true, ownerType: role === 'PT' ? 'PT' : 'CLIENT' };
  if (raw !== 'CLIENT' && raw !== 'PT') {
    return { ok: false, status: 400, code: 'INVALID_WALLET', message: 'Ví không hợp lệ (chỉ nhận CLIENT hoặc PT).' };
  }
  if (raw === 'PT' && role !== 'PT') {
    return { ok: false, status: 403, code: 'WALLET_NOT_ALLOWED', message: 'Tài khoản này không có ví huấn luyện viên.' };
  }
  return { ok: true, ownerType: raw };
}

router.post('/withdrawals', requireWalletHolderRole, async (req: Request, res: Response) => {
  const selected = resolveWithdrawalWallet(req.user!.role, (req.body as { wallet?: unknown } | undefined)?.wallet);
  if (!selected.ok) {
    return res.status(selected.status).json({ success: false, error: { code: selected.code, message: selected.message } });
  }
  const ownerType = selected.ownerType;
  const parsed = withdrawalRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten() } });
  }
  if (!isValidWithdrawalAmount(parsed.data.amount)) return res.status(400).json(INVALID_AMOUNT_BODY);
  try {
    const request = await withdrawalService.requestWithdrawal(ownerType, req.user!.userId, parsed.data.amount, parsed.data.payoutInfo);
    return res.status(201).json({ success: true, data: request });
  } catch (e) {
    const out = withdrawalErrorResponse(e, 'me withdrawal request');
    return res.status(out.status).json(out.body);
  }
});

router.get('/withdrawals', requireWalletHolderRole, async (req: Request, res: Response) => {
  const selected = resolveWithdrawalWallet(req.user!.role, req.query.wallet);
  if (!selected.ok) {
    return res.status(selected.status).json({ success: false, error: { code: selected.code, message: selected.message } });
  }
  const ownerType = selected.ownerType;
  const list = await withdrawalService.listMine(ownerType, req.user!.userId);
  return res.json({ success: true, data: list });
});

export default router;
