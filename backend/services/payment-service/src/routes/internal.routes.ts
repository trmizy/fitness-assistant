import { Router, Request, Response } from 'express';
import { INVALID_AMOUNT_BODY, isValidWithdrawalAmount } from '../utils/withdrawal-amount';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import { logger } from '@gym-coach/shared';
import { serviceSecretMiddleware } from '../middleware/serviceSecret.middleware';
import { transactionRepository } from '../repositories/transaction.repository';
import { walletService, InsufficientBalanceError, WalletNotActiveError } from '../services/wallet.service';
import { gymDebtSummary } from '../services/gym-debt-recovery';
import { GYM_INCOME_MAX_RANGE_MS, gymMembershipIncomeService } from '../services/gym-membership-income.service';
import { prisma } from '../repositories/prisma';
import { getProvider, providerConfigStatus, DEFAULT_PROVIDER } from '../services/payment.service';
import { assertRatesValid, buildMoneyBreakdown, type RateTable, type TerminationReason } from '../services/contract-money';
import {
  compensateLateArrival,
  compensateNoShow,
  releasePtHoldback,
  releaseSession,
  recordLateArrivalObligation,
  recordNoShowObligation,
  loadLateArrivalDeductions,
  ledgerPrisma,
  resolveUnresolvedSession,
  terminateContract,
  UnresolvedSessionError,
} from '../services/contract-ledger.service';
import {
  settleMembershipReferral,
  clawbackMembershipReferral,
  releaseMembershipPending,
} from '../services/membership-ledger.service';
import { MembershipSupplementError, refundMembershipAppealSupplement } from '../services/membership-appeal-supplement.service';
import { releaseOrder, refundOrder } from '../services/personalized-service-ledger.service';
import { checkoutPurposeViolation } from '../services/checkout-purpose-guard';
import { computeFingerprint, checkIdempotency } from '../utils/idempotency';
import { IdempotencyKeyConflictError } from '../services/ledger-idempotency';
import { RequestDoesNotMatchTransactionError } from '../services/contract-request-guard';
import { ContractAlreadyTerminatedError, LateOpenReconciliationError, TerminateSnapshotStaleError, readLateOpenState } from '../services/contract-ledger.service';
import { paymentGateVerdict } from '../services/late-open-settlement-flag';
import ledgerOperationRoutes from './ledger-operations.routes';
import { AppealObligationError, createAppealAwardObligation, readAppealAwardObligation } from '../services/appeal-obligation.service';
import { withdrawalService } from '../services/withdrawal.service';
import { computeWithdrawable } from '../services/withdrawable-balance';
import { entityOriginSchema, rejectIfSyntheticOrigin } from '../services/synthetic-guard';
import { failureMessage, withdrawalErrorResponse, GENERIC_FAILURE_MESSAGE } from '../utils/safe-error';
import { ADMIN_INSUFFICIENT_BALANCE_MESSAGE, ADMIN_WALLET_NOT_ACTIVE_MESSAGE } from '../utils/admin-error';
import { WalletOwnerType, PartnerType, PaymentProviderType, Prisma } from '../generated/prisma';

const router = Router();
router.use(serviceSecretMiddleware);

// Dispute runtime gate: kết luận mà user-service so với của chính nó trước khi cho executor / D65-B / late-open chạy (môi trường E2E cô lập). Chỉ đọc.
router.get('/dispute-runtime-verdict', (_req: Request, res: Response) => {
  const v = paymentGateVerdict();
  res.json({ success: true, data: { service: 'payment-service', mode: v.mode, open: v.open, ...(v.refusedBecause ? { refusedBecause: v.refusedBecause } : {}) } });
});

// Tra cứu chỉ đọc các thao tác sổ cái theo khoá idempotency (không ghi).
router.use('/ledger-operations', ledgerOperationRoutes);

/**
 * Hai lý do từ chối mà route tiền hợp đồng nào cũng có thể gặp TRƯỚC khi ghi bất kỳ dòng sổ cái nào: cùng khoá idempotency
 * dùng cho một request khác (409) và request không khớp với giao dịch thanh toán mà nó nêu tên (422). Trả true khi đã trả lời.
 */
function respondLedgerRefusal(err: unknown, res: Response): boolean {
  if (err instanceof IdempotencyKeyConflictError) {
    logger.warn({ error: 'idempotency key conflict', key: err.key });
    res.status(409).json({ success: false, error: { code: 'IDEMPOTENCY_KEY_CONFLICT', message: err.message } });
    return true;
  }
  if (err instanceof RequestDoesNotMatchTransactionError) {
    logger.warn({ error: 'request does not match transaction', message: err.message });
    res.status(422).json({ success: false, error: { code: 'REQUEST_DOES_NOT_MATCH_TRANSACTION', message: err.message } });
    return true;
  }
  if (err instanceof ContractAlreadyTerminatedError) {
    logger.warn({ error: 'contract already terminated', details: err.details });
    res.status(409).json({ success: false, error: { code: err.code, message: err.message, details: err.details } });
    return true;
  }
  if (err instanceof TerminateSnapshotStaleError) {
    logger.warn({ error: 'terminate snapshot stale', details: err.details });
    res.status(409).json({ success: false, error: { code: err.code, message: err.message, details: err.details } });
    return true;
  }
  if (err instanceof LateOpenReconciliationError) {
    // Buổi không thể được sổ cái tự settle; KHÔNG ghi gì. 409 với mã ổn định và nghĩa vụ liên quan.
    logger.warn({ error: 'late-open settlement refused', code: err.code, details: err.details });
    res.status(409).json({ success: false, error: { code: err.code, message: err.message, details: err.details } });
    return true;
  }
  return false;
}

const DEFAULT_COMMISSION_RATE = Number(process.env.PLATFORM_COMMISSION_RATE ?? '0.10');

const walletTransferSchema = z.object({
  payerOwnerType: z.nativeEnum(WalletOwnerType),
  payerOwnerId: z.string().min(1),
  receiverOwnerType: z.nativeEnum(WalletOwnerType),
  receiverOwnerId: z.string().min(1),
  amount: z.number().positive(),
  commissionRate: z.number().min(0).max(1).optional(),
  purpose: z.enum(['GYM_MEMBERSHIP', 'PT_CONTRACT', 'TRAINING_PACKAGE_PURCHASE', 'PERSONALIZED_SERVICE_PURCHASE']),
  relatedEntityType: z.enum(['GYM_MEMBERSHIP', 'PT_CONTRACT', 'TRAINING_PACKAGE_PURCHASE', 'PERSONALIZED_SERVICE_PURCHASE']),
  relatedEntityId: z.string().min(1),
  idempotencyKey: z.string().min(1),
  initiatedBy: z.string().min(1),
  sourceService: z.string().min(1),
  gymId: z.string().optional(),
  ptId: z.string().optional(),
  membershipId: z.string().optional(),
  ptContractId: z.string().optional(),
  entityOrigin: entityOriginSchema,
});

function statusResponse(txn: { id: string; status: string; failedAt?: Date | null }) {
  return {
    status: txn.status === 'PAID' ? 'PAID' as const : 'FAILED' as const,
    transactionId: txn.id,
  };
}

// POST /internal/payments/wallet-transfer
router.post('/payments/wallet-transfer', async (req: Request, res: Response) => {
  const parsed = walletTransferSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten() } });
  }
  const data = parsed.data;
  if (rejectIfSyntheticOrigin(data.entityOrigin, res)) return;

  const fingerprint = computeFingerprint({
    amount: data.amount,
    currency: 'VND',
    purpose: data.purpose,
    payerOwnerType: data.payerOwnerType,
    payerOwnerId: data.payerOwnerId,
    receiverOwnerType: data.receiverOwnerType,
    receiverOwnerId: data.receiverOwnerId,
    relatedEntityType: data.relatedEntityType,
    relatedEntityId: data.relatedEntityId,
  });

  // Mọi thứ cho tới và gồm transactionRepository.create() trước đây chạy ngoài try/catch: lỗi cấp DB ở đó (ví dụ giá trị enum mà Prisma
  // client của process đang chạy chưa biết) trở thành unhandled rejection làm sập cả service thay vì trả 500. Bọc toàn bộ thân handler
  // đóng lỗ hổng này.
  let txn: Awaited<ReturnType<typeof transactionRepository.create>>;
  try {
    const check = await checkIdempotency(data.idempotencyKey, fingerprint);
    if (check.kind === 'CONFLICT') {
      return res.status(409).json({ success: false, error: { code: 'IDEMPOTENCY_KEY_CONFLICT' } });
    }
    if (check.kind === 'REPLAY') {
      return res.json({ success: true, data: statusResponse(check.transaction) });
    }

    const payerWallet = await walletService.getOrCreateWallet(data.payerOwnerType, data.payerOwnerId);
    const receiverWallet = await walletService.getOrCreateWallet(data.receiverOwnerType, data.receiverOwnerId);

    txn = await transactionRepository.create({
      payerId: data.payerOwnerId,
      purpose: data.purpose,
      gymId: data.gymId,
      ptId: data.ptId,
      membershipId: data.membershipId,
      ptContractId: data.ptContractId,
      amount: data.amount,
      currency: 'VND',
      status: 'PROCESSING',
      idempotencyKey: data.idempotencyKey,
      requestFingerprint: fingerprint,
      payerWalletId: payerWallet.id,
      receiverWalletId: receiverWallet.id,
      relatedEntityType: data.relatedEntityType,
      relatedEntityId: data.relatedEntityId,
      activationStatus: 'PENDING',
      initiatedBy: data.initiatedBy,
      sourceService: data.sourceService,
    });

    const commissionRate = new Prisma.Decimal(data.commissionRate ?? DEFAULT_COMMISSION_RATE);
    const partnerType: PartnerType =
      data.receiverOwnerType === 'GYM' ? 'GYM' : data.receiverOwnerType === 'PT' ? 'PT' : 'CLIENT';

    await walletService.transferInternal({
      payerWalletId: payerWallet.id,
      receiverWalletId: receiverWallet.id,
      amount: new Prisma.Decimal(data.amount),
      commissionRate,
      transactionId: txn.id,
      partnerType,
      partnerId: data.receiverOwnerId,
    });
    const updated = await transactionRepository.findById(txn.id);
    return res.json({ success: true, data: statusResponse(updated!) });
  } catch (err) {
    if (!txn!) {
      logger.error({ error: 'wallet-transfer failed before transaction row was created', message: (err as Error).message });
      return res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR' } });
    }
    const isBusinessError = err instanceof InsufficientBalanceError || err instanceof WalletNotActiveError;
    if (!isBusinessError) {
      logger.error({ error: 'wallet-transfer failed', message: (err as Error).message, transactionId: txn.id });
    } else {
      logger.warn({ error: 'wallet-transfer refused', message: (err as Error).message, transactionId: txn.id });
    }
    await transactionRepository.markFailed(txn.id);
    // Văn bản lỗi gốc chỉ nằm trong log; caller nhận một lý do tiếng Việt cố định.
    const failureReason =
      err instanceof InsufficientBalanceError ? ADMIN_INSUFFICIENT_BALANCE_MESSAGE
      : err instanceof WalletNotActiveError ? ADMIN_WALLET_NOT_ACTIVE_MESSAGE
      : GENERIC_FAILURE_MESSAGE;
    return res.json({
      success: true,
      data: { status: 'FAILED' as const, transactionId: txn.id, failureReason },
    });
  }
});

const round2 = (n: number) => Math.round(n * 100) / 100;

const refundSchema = z.object({
  refundAmount: z.number().positive(),
  initiatedBy: z.string().min(1),
  reason: z.string().min(1),
  idempotencyKey: z.string().min(1),
  entityOrigin: entityOriginSchema,
});

// POST /internal/payments/:id/refund: hoàn tiền một phần (theo tỷ lệ) do một service khởi tạo thay mặt người dùng (ví dụ gym-service khi client huỷ
// membership sớm). Dùng cùng bộ máy đảo sổ cái như hoàn tiền toàn bộ của admin, nhưng caller truyền đúng số tiền gộp cần trả; phần hoa hồng
// được tính theo tỷ lệ hoa hồng của giao dịch gốc. reverseTransfer chạy toàn bộ phép đảo (ghi có người trả, ghi nợ người nhận + nền tảng, chuyển
// giao dịch gốc sang REFUNDED) trong một DB transaction với các ví bị khoá FOR UPDATE.
router.post('/payments/:id/refund', async (req: Request, res: Response) => {
  const parsed = refundSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten() } });
  }
  const { refundAmount, initiatedBy, reason, idempotencyKey, entityOrigin } = parsed.data;
  if (rejectIfSyntheticOrigin(entityOrigin, res)) return;

  const original = await transactionRepository.findById(req.params.id);
  if (!original) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND' } });
  if (original.status !== 'PAID') {
    const code = original.status === 'REFUNDED' ? 'ALREADY_REFUNDED' : 'NOT_REFUNDABLE';
    return res.status(409).json({ success: false, error: { code } });
  }
  if (!original.payerWalletId || !original.receiverWalletId) {
    return res.status(400).json({ success: false, error: { code: 'NOT_REFUNDABLE', message: 'Original has no wallet references' } });
  }
  if (refundAmount > Number(original.amount) + 0.001) {
    return res.status(400).json({ success: false, error: { code: 'REFUND_EXCEEDS_ORIGINAL' } });
  }

  const commission = await transactionRepository.findCommissionByTransactionId(original.id);
  if (!commission) return res.status(500).json({ success: false, error: { code: 'MISSING_COMMISSION_RECORD' } });

  const rate = Number(commission.commissionRate);
  const commissionAmount = round2(refundAmount * rate);
  const netToReceiver = round2(refundAmount - commissionAmount);

  const fingerprint = computeFingerprint({ originalTransactionId: original.id, refundAmount, initiatedBy });
  const check = await checkIdempotency(idempotencyKey, fingerprint);
  if (check.kind === 'CONFLICT') return res.status(409).json({ success: false, error: { code: 'IDEMPOTENCY_KEY_CONFLICT' } });
  if (check.kind === 'REPLAY') {
    return res.json({ success: true, data: { transactionId: check.transaction.id, status: check.transaction.status, refundAmount } });
  }

  const affordable = await walletService.checkRefundAffordable(
    original.receiverWalletId,
    new Prisma.Decimal(netToReceiver),
    new Prisma.Decimal(commissionAmount),
  );

  const refundTxn = await transactionRepository.create({
    payerId: original.payerId,
    purpose: 'REFUND',
    gymId: original.gymId,
    ptId: original.ptId,
    membershipId: original.membershipId,
    ptContractId: original.ptContractId,
    amount: refundAmount,
    currency: original.currency,
    status: 'PROCESSING',
    idempotencyKey,
    requestFingerprint: fingerprint,
    payerWalletId: original.payerWalletId,
    receiverWalletId: original.receiverWalletId,
    relatedEntityType: original.relatedEntityType,
    relatedEntityId: original.relatedEntityId,
    activationStatus: 'PENDING',
    initiatedBy,
    sourceService: 'payment-service',
    refundOfTransactionId: original.id,
    metadata: { reason, partialRefund: true, originalAmount: Number(original.amount) },
  });

  if (!affordable) {
    await transactionRepository.markFailed(refundTxn.id);
    return res.status(409).json({ success: false, error: { code: 'INSUFFICIENT_REFUND_FUNDS' }, data: { transactionId: refundTxn.id, status: 'FAILED' } });
  }

  try {
    await walletService.reverseTransfer({
      payerWalletId: original.payerWalletId,
      receiverWalletId: original.receiverWalletId,
      amount: new Prisma.Decimal(refundAmount),
      commissionAmount: new Prisma.Decimal(commissionAmount),
      refundTransactionId: refundTxn.id,
      originalTransactionId: original.id,
      platformCommissionId: commission.id,
    });
  } catch (err) {
    logger.error({ error: 'Partial refund reversal failed', transactionId: refundTxn.id, message: (err as Error).message });
    await transactionRepository.markFailed(refundTxn.id);
    return res.status(500).json({ success: false, error: { code: 'REFUND_FAILED' }, data: { transactionId: refundTxn.id, status: 'FAILED' } });
  }

  // Service khởi tạo (gym-service) tự huỷ membership nên ở đây không cần callback huỷ-sau-hoàn-tiền.
  await transactionRepository.markActivated(refundTxn.id);
  return res.json({ success: true, data: { transactionId: refundTxn.id, status: 'PAID', refundAmount, commissionAmount, netToReceiver } });
});

// ── Tiền hợp đồng trả thẳng qua cổng ─────────────────────────────────────────

const rateSchema = z.object({
  platformRate: z.string().min(1),
  ptRate: z.string().min(1),
  gymRate: z.string().min(1),
});

const partiesSchema = z.object({
  ptUserId: z.string().min(1),
  gymId: z.string().nullish(),
  clientUserId: z.string().min(1),
});

function toRates(r: z.infer<typeof rateSchema>): RateTable {
  const rates = {
    platformRate: new Prisma.Decimal(r.platformRate),
    ptRate: new Prisma.Decimal(r.ptRate),
    gymRate: new Prisma.Decimal(r.gymRate),
  };
  assertRatesValid(rates);
  return rates;
}

function ratesFromMetadata(metadata: unknown): RateTable {
  const m = (metadata ?? {}) as Record<string, unknown>;
  const r = m.rates as Record<string, string> | undefined;
  if (!r) throw new Error('transaction carries no rate snapshot');
  return toRates(rateSchema.parse(r));
}

const checkoutSchema = z.object({
  // Mua Personalized Service từng dùng chuyển ví-sang-ví dù nạp ví đã tắt: client có ví thực sự rỗng (sau khi bỏ nạp ví) không bao giờ mua được.
  // Thêm vào đây để nó đi qua CÙNG đường checkout cổng mà PT_CONTRACT / GYM_MEMBERSHIP đã dùng: client trả thẳng cho cổng, không cần số dư
  // ví nạp sẵn.
  purpose: z.enum(['PT_CONTRACT', 'GYM_MEMBERSHIP', 'TRAINING_PACKAGE_PURCHASE', 'PERSONALIZED_SERVICE_PURCHASE', 'AI_SUBSCRIPTION']),
  relatedEntityType: z.enum(['PT_CONTRACT', 'GYM_MEMBERSHIP', 'TRAINING_PACKAGE_PURCHASE', 'PERSONALIZED_SERVICE_PURCHASE', 'AI_SUBSCRIPTION']),
  relatedEntityId: z.string().min(1),
  amount: z.number().positive(),
  rates: rateSchema,
  // ptUserId is optional here ONLY so a platform-only sale (AI_SUBSCRIPTION) can omit it; the refine below
  // still requires it for every purchase that has a PT.
  parties: partiesSchema.extend({ ptUserId: z.string().min(1).optional() }),
  idempotencyKey: z.string().min(1),
  initiatedBy: z.string().min(1),
  sourceService: z.string().min(1),
  provider: z.enum(['VNPAY', 'MOMO', 'ZALOPAY', 'PAYOS']).optional(),
  orderInfo: z.string().optional(),
  // Return-URL mà handler return của cổng nên đưa trình duyệt người trả tới sau khi đã settle giao dịch: 'mobile' → deep link `fitnessassistant://`
  // của app, 'web' (mặc định) → trang kết quả web ở FRONTEND_URL. Lưu trên giao dịch vì lúc cổng gọi lại, request gốc (và header Origin) đã mất từ lâu.
  platform: z.enum(['web', 'mobile']).optional(),
  // x-public-base-url của gateway, chuyển xuống tận đây (xem app.ts của gateway): host:port mà app/trình duyệt của người trả thực sự đã gọi để bắt đầu
  // checkout. Chỉ VNPay đọc nó (handler return của VNPay nằm ở service NÀY, sau cửa mà request đã đi vào: IP LAN, 10.0.2.2 hay tunnel cloudflared);
  // ZaloPay redirect thẳng tới đích theo `platform` mà không quay lại đây.
  returnBaseUrl: z.string().url().optional(),
  entityOrigin: entityOriginSchema,
}).superRefine((d, ctx) => {
  const platformOnly = d.purpose === 'AI_SUBSCRIPTION' || d.relatedEntityType === 'AI_SUBSCRIPTION';
  if (!platformOnly) {
    if (!d.parties.ptUserId) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['parties', 'ptUserId'], message: 'Required' });
    return;
  }
  // A Gymini AI plan is the platform's own product: the whole price is platform revenue. Anything else in the
  // request (a PT, a gym, a split) would book money to someone who sold nothing, so it is refused outright.
  if (d.purpose !== d.relatedEntityType) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['relatedEntityType'], message: 'AI_SUBSCRIPTION purpose and entity type must match' });
  }
  if (d.parties.ptUserId || d.parties.gymId) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['parties'], message: 'AI_SUBSCRIPTION has no PT or gym party' });
  }
  if (Number(d.rates.platformRate) !== 1 || Number(d.rates.ptRate) !== 0 || Number(d.rates.gymRate) !== 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['rates'], message: 'AI_SUBSCRIPTION is platform-only: rates must be 1/0/0' });
  }
});

/**
 * POST /internal/payments/checkout: bắt đầu một khoản mua ở cổng thanh toán.
 *
 * Thay cho chuyển ví-sang-ví cũ. Client trả thẳng cho cổng; không có gì di chuyển trong sổ cái cho đến khi webhook có chữ ký xác nhận
 * (xem handleContractSettlement).
 *
 * Bảng tỷ lệ và các bên được đóng băng vào metadata của giao dịch ngay tại đây thay vì tra lại lúc settle. Settle có thể đến sau vài phút, hoặc
 * được phát lại vài ngày sau lúc đối soát, và nó phải chia tiền theo điều khoản có hiệu lực khi client đồng ý trả, không phải theo thứ mà
 * collaboration ghi lúc đó.
 */
router.post('/payments/checkout', async (req: Request, res: Response) => {
  const parsed = checkoutSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten() } });
  }
  const d = parsed.data;
  if (rejectIfSyntheticOrigin(d.entityOrigin, res)) return;

  let rates: RateTable;
  try {
    rates = toRates(d.rates);
  } catch (e) {
    logger.warn({ error: 'checkout rate table invalid', message: (e as Error).message });
    return res.status(400).json({ success: false, error: { code: 'INVALID_RATE_TABLE', message: failureMessage('INVALID_RATE_TABLE') } });
  }
  if (rates.gymRate.greaterThan(0) && !d.parties.gymId) {
    return res.status(400).json({
      success: false,
      error: { code: 'INVALID_RATE_TABLE', message: 'gymRate > 0 but no gymId was supplied' },
    });
  }

  const purposeViolation = checkoutPurposeViolation({ purpose: d.purpose, relatedEntityType: d.relatedEntityType, rates, parties: d.parties });
  if (purposeViolation) {
    logger.warn({ error: 'checkout refused by purpose guard', purpose: d.purpose, code: purposeViolation.code });
    return res.status(400).json({ success: false, error: purposeViolation });
  }

  const providerName = (d.provider ?? process.env.PAYMENT_PROVIDER ?? DEFAULT_PROVIDER).toUpperCase();
  const providerConfig = providerConfigStatus(providerName);
  if (!providerConfig.configured) {
    // Tên các biến env thiếu (và văn bản của provider đã gỡ) là chi tiết vận hành: ghi log, không gửi ra ngoài.
    logger.warn({ error: 'checkout refused: provider not configured', provider: providerName, missing: providerConfig.missing });
    return res.status(400).json({
      success: false,
      error: { code: 'PROVIDER_NOT_CONFIGURED', message: failureMessage('PROVIDER_NOT_CONFIGURED') },
    });
  }

  const fingerprint = computeFingerprint({
    amount: d.amount, currency: 'VND', purpose: d.purpose,
    relatedEntityType: d.relatedEntityType, relatedEntityId: d.relatedEntityId,
    payerId: d.parties.clientUserId,
  });
  const check = await checkIdempotency(d.idempotencyKey, fingerprint);
  if (check.kind === 'CONFLICT') return res.status(409).json({ success: false, error: { code: 'IDEMPOTENCY_KEY_CONFLICT' } });
  if (check.kind === 'REPLAY') {
    const t = check.transaction as { id: string; status: string; metadata?: unknown };
    const meta = (t.metadata ?? {}) as Record<string, unknown>;
    return res.json({
      success: true,
      data: { transactionId: t.id, status: t.status, redirectUrl: meta.redirectUrl ?? null, qrCodeUrl: meta.qrCodeUrl ?? null },
    });
  }

  const txnId = randomUUID();
  try {
    const provider = getProvider(providerName);
    const intent = await provider.createPaymentIntent({
      transactionId: txnId,
      amount: Math.round(d.amount),
      orderInfo: d.orderInfo ?? `${d.purpose} ${d.relatedEntityId}`,
      platform: d.platform,
      returnBaseUrl: d.returnBaseUrl,
    });

    const txn = await transactionRepository.create({
      id: txnId,
      payerId: d.parties.clientUserId,
      purpose: d.purpose,
      gymId: d.parties.gymId ?? undefined,
      ptId: d.parties.ptUserId,
      ptContractId: d.purpose === 'PT_CONTRACT' ? d.relatedEntityId : undefined,
      membershipId: d.purpose === 'GYM_MEMBERSHIP' ? d.relatedEntityId : undefined,
      amount: d.amount,
      currency: 'VND',
      status: 'PENDING',
      provider: providerName as PaymentProviderType,
      providerTransactionId: intent.providerTransactionId,
      idempotencyKey: d.idempotencyKey,
      requestFingerprint: fingerprint,
      relatedEntityType: d.relatedEntityType,
      relatedEntityId: d.relatedEntityId,
      activationStatus: 'PENDING',
      initiatedBy: d.initiatedBy,
      sourceService: d.sourceService,
      metadata: {
        ...(intent.metadata ?? {}),
        rates: { platformRate: rates.platformRate.toString(), ptRate: rates.ptRate.toString(), gymRate: rates.gymRate.toString() },
        parties: { ptUserId: d.parties.ptUserId ?? null, gymId: d.parties.gymId ?? null, clientUserId: d.parties.clientUserId },
        redirectUrl: intent.redirectUrl,
        qrCodeUrl: intent.qrCodeUrl,
        platform: d.platform ?? 'web',
        // Chỉ được đọc tạm thời để dựng effectiveReturnUrl của chặng ĐẦU của VNPay (xem vnpay.provider.ts) rồi bỏ; handler return CỦA VNPay
        // (vnpay-return.routes.ts, ở service này) redirect lần THỨ HAI sau khi xác minh callback, và lần đó từng luôn dùng FRONTEND_URL tĩnh trong
        // .env vì lúc đó request gốc (và giá trị này) đã mất. Lưu ở đây để handler return đọc lại được origin THẬT của người trả, giống như đã
        // làm với `platform` ở trên.
        returnBaseUrl: d.returnBaseUrl ?? null,
      } as Prisma.InputJsonValue,
    });

    return res.status(201).json({
      success: true,
      data: { transactionId: txn.id, status: txn.status, redirectUrl: intent.redirectUrl, qrCodeUrl: intent.qrCodeUrl, provider: providerName },
    });
  } catch (err) {
    logger.error({ error: 'checkout failed', relatedEntityId: d.relatedEntityId, message: (err as Error).message });
    return res.status(502).json({ success: false, error: { code: 'GATEWAY_ERROR', message: failureMessage('GATEWAY_ERROR') } });
  }
});

const releaseSchema = z.object({
  transactionId: z.string().min(1),
  price: z.string().min(1),
  totalSessions: z.number().int().positive(),
  rates: rateSchema,
  parties: partiesSchema,
  label: z.string().min(1),
  // SESSION_RELEASE:<sessionId> cho /release-session, PT_NO_SHOW:<sessionId> cho /no-show: gọi lại cùng khoá thì phát lại thay vì di chuyển tiền hai lần.
  idempotencyKey: z.string().min(1),
  // Caller (user-service) xác nhận việc đi trễ của buổi NÀY đã được xác minh (settlement SETTLED, không có vụ tranh chấp). Thiếu nó thì buổi có nghĩa vụ
  // đi trễ còn MỞ bị từ chối (409 LATE_OPEN_FLAG_REQUIRED) vì sổ cái không tự biết điều đó. Không thuộc fingerprint của request.
  settleLateOpen: z.boolean().optional(),
  entityOrigin: entityOriginSchema,
});

// Tỷ lệ PT holdback đóng băng vào hợp đồng NÀY lúc tạo: chuỗi thập phân như bảng tỷ lệ, ví dụ "0.10". Tuỳ chọn, và vắng nghĩa là "hợp đồng này không
// giữ tiền": không giữ gì và settle y như trước khi có field này (hiện user-service không gửi gì cho mọi hợp đồng). payment-service không bao giờ
// tự thay một giá trị mặc định, vì con số toàn nền tảng sẽ áp điều khoản lên hợp đồng đã ký không có nó. Giá trị có mặt nhưng sai định dạng hoặc
// ngoài 0..1 là 400, không lặng lẽ rơi về "không holdback" vì caller đã định giữ tiền.
const ptHoldbackRateSchema = z
  .string()
  .refine((v) => /^\d+(\.\d+)?$/.test(v) && new Prisma.Decimal(v).lessThanOrEqualTo(1), {
    message: 'ptHoldbackRate must be a decimal string between 0 and 1',
  })
  .optional();

const releaseSessionSchema = releaseSchema.extend({ ptHoldbackRate: ptHoldbackRateSchema });

// POST /internal/contracts/release-session: tiền của một buổi đã xác nhận chuyển từ bucket pending sang available của mọi bên (trừ phần giữ
// của PT nếu hợp đồng có holdback).
router.post('/contracts/release-session', async (req: Request, res: Response) => {
  const parsed = releaseSessionSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten() } });
  }
  const d = parsed.data;
  if (rejectIfSyntheticOrigin(d.entityOrigin, res)) return;
  try {
    const result = await releaseSession({
      transactionId: d.transactionId,
      price: new Prisma.Decimal(d.price),
      totalSessions: d.totalSessions,
      rates: toRates(d.rates),
      parties: d.parties,
      label: d.label,
      idempotencyKey: d.idempotencyKey,
      ptHoldbackRate: d.ptHoldbackRate === undefined ? undefined : new Prisma.Decimal(d.ptHoldbackRate),
      settleLateOpen: d.settleLateOpen,
    });
    return res.json({ success: true, data: result });
  } catch (err) {
    if (respondLedgerRefusal(err, res)) return;
    logger.error({ error: 'release-session failed', message: (err as Error).message });
    return res.status(500).json({ success: false, error: { code: 'RELEASE_FAILED', message: failureMessage('RELEASE_FAILED') } });
  }
});

// POST /internal/contracts/no-show: PT bỏ một buổi; bồi thường client giá trị một buổi, tính cho ba bên theo tỷ lệ.
router.post('/contracts/no-show', async (req: Request, res: Response) => {
  const parsed = releaseSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten() } });
  }
  const d = parsed.data;
  if (rejectIfSyntheticOrigin(d.entityOrigin, res)) return;
  try {
    const result = await compensateNoShow({
      transactionId: d.transactionId,
      price: new Prisma.Decimal(d.price),
      totalSessions: d.totalSessions,
      rates: toRates(d.rates),
      parties: d.parties,
      label: d.label,
      idempotencyKey: d.idempotencyKey,
      settleLateOpen: d.settleLateOpen,
    });
    return res.json({ success: true, data: result });
  } catch (err) {
    if (respondLedgerRefusal(err, res)) return;
    logger.error({ error: 'no-show compensation failed', message: (err as Error).message });
    return res.status(500).json({ success: false, error: { code: 'COMPENSATION_FAILED', message: failureMessage('COMPENSATION_FAILED') } });
  }
});

// POST /internal/contracts/late-arrival: buổi online ở phòng mở, PT vào sau thời gian ân hạn: bồi thường bằng một nửa no-show, quyền lợi của client không đổi.
router.post('/contracts/late-arrival', async (req: Request, res: Response) => {
  const parsed = releaseSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten() } });
  }
  const d = parsed.data;
  if (rejectIfSyntheticOrigin(d.entityOrigin, res)) return;
  try {
    const result = await compensateLateArrival({
      transactionId: d.transactionId,
      price: new Prisma.Decimal(d.price),
      totalSessions: d.totalSessions,
      rates: toRates(d.rates),
      parties: d.parties,
      label: d.label,
      idempotencyKey: d.idempotencyKey,
    });
    return res.json({ success: true, data: result });
  } catch (err) {
    if (respondLedgerRefusal(err, res)) return;
    logger.error({ error: 'late-arrival compensation failed', message: (err as Error).message });
    return res.status(500).json({ success: false, error: { code: 'COMPENSATION_FAILED', message: failureMessage('COMPENSATION_FAILED') } });
  }
});

// POST /internal/contracts/late-arrival-obligation: CHỈ GHI NHẬN. Bồi thường đi trễ của một buổi chưa từng được sổ cái thực hiện và hợp đồng đang kết thúc;
// ghi thành nghĩa vụ chưa trả OPEN với client dưới khoá GỐC `PT_LATE_ARRIVAL:<sessionId>`. Không đụng ví nào. Idempotent theo khoá đó (retry hay lần kết
// thúc đồng thời phát lại kết quả đã lưu), nên không bao giờ có nghĩa vụ thứ hai hay khoản trả thứ hai.
const lateArrivalObligationSchema = releaseSchema.extend({
  reason: z.string().trim().min(5).max(300),
});
// POST /internal/contracts/no-show-obligation: tương tự, cho bước PT no-show (`PT_NO_SHOW:<sessionId>`) mà sổ cái chưa thực hiện trước khi hợp đồng kết thúc.
// Không có tiền di chuyển; một nghĩa vụ OPEN loại NO_SHOW, idempotent theo khoá gốc.
router.post('/contracts/no-show-obligation', async (req: Request, res: Response) => {
  const parsed = lateArrivalObligationSchema.safeParse(req.body);
  if (!parsed.success || !parsed.data.idempotencyKey.startsWith('PT_NO_SHOW:')) {
    return res.status(400).json({
      success: false,
      error: { code: 'VALIDATION_ERROR', details: parsed.success ? { idempotencyKey: ['must be PT_NO_SHOW:<sessionId>'] } : parsed.error.flatten() },
    });
  }
  const d = parsed.data;
  if (rejectIfSyntheticOrigin(d.entityOrigin, res)) return;
  try {
    const result = await recordNoShowObligation({
      transactionId: d.transactionId,
      price: new Prisma.Decimal(d.price),
      totalSessions: d.totalSessions,
      rates: toRates(d.rates),
      parties: d.parties,
      label: d.label,
      idempotencyKey: d.idempotencyKey,
      reason: d.reason,
    });
    return res.json({ success: true, data: result });
  } catch (err) {
    if (respondLedgerRefusal(err, res)) return;
    logger.error({ error: 'no-show obligation record failed', message: (err as Error).message });
    return res.status(500).json({ success: false, error: { code: 'OBLIGATION_RECORD_FAILED', message: failureMessage('OBLIGATION_RECORD_FAILED') } });
  }
});
// POST /internal/contracts/late-open-state: CHỈ ĐỌC (chốt an toàn cuối): sổ cái đang giữ gì cho MỘT nghĩa vụ đi trễ (`PT_LATE_ARRIVAL:<sessionId>`) của hợp đồng. Không ghi gì.
const lateOpenStateSchema = z.object({
  transactionId: z.string().min(1),
  lateKey: z.string().min(1).startsWith('PT_LATE_ARRIVAL:'),
  parties: partiesSchema,
  entityOrigin: entityOriginSchema,
});
router.post('/contracts/late-open-state', async (req: Request, res: Response) => {
  const parsed = lateOpenStateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten() } });
  if (rejectIfSyntheticOrigin(parsed.data.entityOrigin, res)) return;
  try {
    return res.json({ success: true, data: await readLateOpenState(parsed.data) });
  } catch (err) {
    logger.error({ error: 'late-open state read failed', message: (err as Error).message });
    return res.status(500).json({ success: false, error: { code: 'LATE_OPEN_STATE_FAILED', message: failureMessage('LATE_OPEN_STATE_FAILED') } });
  }
});
router.post('/contracts/late-arrival-obligation', async (req: Request, res: Response) => {
  const parsed = lateArrivalObligationSchema.safeParse(req.body);
  if (!parsed.success || !parsed.data.idempotencyKey.startsWith('PT_LATE_ARRIVAL:')) {
    return res.status(400).json({
      success: false,
      error: { code: 'VALIDATION_ERROR', details: parsed.success ? { idempotencyKey: ['must be PT_LATE_ARRIVAL:<sessionId>'] } : parsed.error.flatten() },
    });
  }
  const d = parsed.data;
  if (rejectIfSyntheticOrigin(d.entityOrigin, res)) return;
  try {
    const result = await recordLateArrivalObligation({
      transactionId: d.transactionId,
      price: new Prisma.Decimal(d.price),
      totalSessions: d.totalSessions,
      rates: toRates(d.rates),
      parties: d.parties,
      label: d.label,
      idempotencyKey: d.idempotencyKey,
      reason: d.reason,
    });
    return res.json({ success: true, data: result });
  } catch (err) {
    if (respondLedgerRefusal(err, res)) return;
    logger.error({ error: 'late-arrival obligation record failed', message: (err as Error).message });
    return res.status(500).json({ success: false, error: { code: 'OBLIGATION_RECORD_FAILED', message: failureMessage('OBLIGATION_RECORD_FAILED') } });
  }
});

// Mọi lý do mà computeTermination biết. Một danh sách cho cả endpoint terminate và bản xem trước, để hai nơi không bao giờ chấp nhận các lý do khác nhau.
const terminationReasonSchema = z.enum([
  'CLIENT_CANCELLED',
  'PT_BANNED',
  'PT_CANCELLED',
  'MUTUAL',
  'EXPIRED',
  'COMPLETED',
  'PT_REPEATED_NO_SHOW',
  'CLIENT_EXIT_DUE_TO_PT_RESTRICTION',
  'SERVICE_DISCONTINUED_BY_PLATFORM',
]) satisfies z.ZodType<TerminationReason>;

// Số buổi không phải đã dùng cũng không phải chưa dùng khi hợp đồng kết thúc (đã báo giao nhưng chưa xác nhận, hoặc đang tranh chấp). 0 / vắng = không có.
// Bị chặn bởi số thật sự còn để giữ: từ chối ở đây bằng 400 nghĩa là một con số sai không bao giờ tới được sổ cái.
const unresolvedSessionsSchema = z.number().int().min(0).optional();
// Id các buổi mà lần kết thúc đang giữ: khi có gửi thì khoản bồi thường đi trễ chỉ được quy cho buổi đang giữ nếu id của nó nằm trong danh sách.
const unresolvedSessionIdsSchema = z.array(z.string().min(1)).max(500).optional();
function refineUnresolvedBound(
  d: { totalSessions: number; usedSessions: number; compensatedSessions?: number; unresolvedSessions?: number },
  ctx: z.RefinementCtx,
): void {
  const n = d.unresolvedSessions ?? 0;
  const room = d.totalSessions - d.usedSessions - (d.compensatedSessions ?? 0);
  if (n > room) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['unresolvedSessions'],
      message: `unresolvedSessions (${n}) cannot exceed totalSessions − usedSessions − compensatedSessions (${room})`,
    });
  }
}

const terminateSchema = releaseSchema
  .extend({
    usedSessions: z.number().int().min(0),
    // Tuỳ chọn/có mặc định để caller có trước field này (lẽ ra không còn, nhưng phòng thủ) không bị 400.
    compensatedSessions: z.number().int().min(0).optional(),
    unresolvedSessions: unresolvedSessionsSchema,
    unresolvedSessionIds: unresolvedSessionIdsSchema,
    reason: terminationReasonSchema,
    alreadyReleased: z.object({ pt: z.string(), gym: z.string(), platform: z.string() }),
    // Xem ptHoldbackRateSchema ở trên: snapshot của chính hợp đồng, hoặc vắng nếu không có.
    ptHoldbackRate: ptHoldbackRateSchema,
  })
  .superRefine(refineUnresolvedBound);

// POST /internal/contracts/terminate: settle mọi bên về quyền lợi cuối cùng và hoàn tiền cho client theo công thức của lý do.
router.post('/contracts/terminate', async (req: Request, res: Response) => {
  const parsed = terminateSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten() } });
  }
  const d = parsed.data;
  if (rejectIfSyntheticOrigin(d.entityOrigin, res)) return;
  try {
    const result = await terminateContract({
      transactionId: d.transactionId,
      price: new Prisma.Decimal(d.price),
      totalSessions: d.totalSessions,
      usedSessions: d.usedSessions,
      compensatedSessions: d.compensatedSessions,
      unresolvedSessions: d.unresolvedSessions,
      unresolvedSessionIds: d.unresolvedSessionIds,
      rates: toRates(d.rates),
      reason: d.reason,
      alreadyReleased: {
        pt: new Prisma.Decimal(d.alreadyReleased.pt),
        gym: new Prisma.Decimal(d.alreadyReleased.gym),
        platform: new Prisma.Decimal(d.alreadyReleased.platform),
      },
      parties: d.parties,
      label: d.label,
      idempotencyKey: d.idempotencyKey,
      ptHoldbackRate: d.ptHoldbackRate === undefined ? undefined : new Prisma.Decimal(d.ptHoldbackRate),
    });
    return res.json({ success: true, data: result });
  } catch (err) {
    if (respondLedgerRefusal(err, res)) return;
    logger.error({ error: 'termination failed', message: (err as Error).message });
    return res.status(500).json({ success: false, error: { code: 'TERMINATION_FAILED', message: failureMessage('TERMINATION_FAILED') } });
  }
});

// POST /internal/contracts/appeal-obligation: NGHĨA VỤ CHÍNH THỨC sau một kháng cáo THẮNG mà phán quyết đã duyệt xác lập được số tiền và bên chịu trách nhiệm.
// Chỉ user-service gọi (service secret), chỉ khi CẢ HAI đã xác lập. Tiền KHÔNG di chuyển (xem services/appeal-obligation.service.ts); idempotent theo từng hệ quả; sự kiện chỉ thêm.
const appealObligationSchema = z
  .object({
    transactionId: z.string().min(1),
    contractId: z.string().min(1),
    consequenceId: z.string().uuid(),
    caseId: z.string().uuid(),
    appealId: z.string().uuid(),
    amount: z.string().regex(/^[1-9][0-9]{0,11}$/, 'amount must be a whole number of dong, greater than 0'),
    responsibleParty: z.enum(['PT', 'GYM', 'PLATFORM']),
    decidedBy: z.string().min(1),
    reason: z.string().min(10).max(2000),
    entityOrigin: entityOriginSchema,
  })
  .strict();
router.post('/contracts/appeal-obligation', async (req: Request, res: Response) => {
  const parsed = appealObligationSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten() } });
  if (rejectIfSyntheticOrigin(parsed.data.entityOrigin, res)) return;
  try {
    const out = await createAppealAwardObligation(parsed.data);
    return res.status(out.created ? 201 : 200).json({ success: true, data: out });
  } catch (err) {
    if (err instanceof AppealObligationError) return res.status(err.status).json({ success: false, error: { code: err.code, message: err.message } });
    logger.error({ error: 'appeal obligation failed', message: (err as Error).message });
    return res.status(500).json({ success: false, error: { code: 'APPEAL_OBLIGATION_FAILED', message: failureMessage('APPEAL_OBLIGATION_FAILED') } });
  }
});
// CHỈ ĐỌC: trạng thái hiện tại của nghĩa vụ tạo cho một hệ quả (user-service đọc để biết trục tiền có bao giờ được hiện "xong" hay chưa).
router.get('/contracts/appeal-obligation/:consequenceId', async (req: Request, res: Response) => {
  try {
    return res.json({ success: true, data: await readAppealAwardObligation(String(req.params.consequenceId)) });
  } catch (err) {
    logger.error({ error: 'appeal obligation read failed', message: (err as Error).message });
    return res.status(500).json({ success: false, error: { code: 'APPEAL_OBLIGATION_READ_FAILED', message: failureMessage('APPEAL_OBLIGATION_READ_FAILED') } });
  }
});

const resolveUnresolvedSchema = releaseSchema.extend({
  // UNRESOLVED_SESSION:<sessionId> (idempotencyKey của schema gốc): một buổi chỉ được quyết một lần; retry, hoặc kết quả ngược lại, phát lại kết quả đầu.
  outcome: z.enum(['DELIVERED', 'NOT_DELIVERED']),
  ptHoldbackRate: ptHoldbackRateSchema,
});

// POST /internal/contracts/resolve-unresolved-session: một buổi bị để lại chưa phân xử khi hợp đồng kết thúc đã được quyết: DELIVERED chuyển giá trị của nó vào
// số dư available của các bên (như release-session sẽ làm), NOT_DELIVERED hoàn cho client. Chỉ đụng pending của chính hợp đồng; phần nó không trả nổi trả về ở `shortfall`.
router.post('/contracts/resolve-unresolved-session', async (req: Request, res: Response) => {
  const parsed = resolveUnresolvedSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten() } });
  }
  const d = parsed.data;
  if (rejectIfSyntheticOrigin(d.entityOrigin, res)) return;
  try {
    const result = await resolveUnresolvedSession({
      transactionId: d.transactionId,
      price: new Prisma.Decimal(d.price),
      totalSessions: d.totalSessions,
      rates: toRates(d.rates),
      parties: d.parties,
      label: d.label,
      idempotencyKey: d.idempotencyKey,
      outcome: d.outcome,
      ptHoldbackRate: d.ptHoldbackRate === undefined ? undefined : new Prisma.Decimal(d.ptHoldbackRate),
      settleLateOpen: d.settleLateOpen,
    });
    return res.json({ success: true, data: result });
  } catch (err) {
    if (err instanceof UnresolvedSessionError) {
      return res.status(409).json({ success: false, error: { code: err.code, message: err.message } });
    }
    if (respondLedgerRefusal(err, res)) return;
    logger.error({ error: 'resolve-unresolved-session failed', message: (err as Error).message });
    return res.status(500).json({ success: false, error: { code: 'RESOLVE_UNRESOLVED_FAILED', message: failureMessage('RESOLVE_UNRESOLVED_FAILED') } });
  }
});

const releaseHoldbackSchema = z.object({
  transactionId: z.string().min(1),
  parties: partiesSchema,
  label: z.string().min(1),
  // HOLDBACK_RELEASE:<contractId>: retry phát lại kết quả đầu thay vì release hai lần.
  idempotencyKey: z.string().min(1),
  entityOrigin: entityOriginSchema,
});

// POST /internal/contracts/release-holdback: số còn giữ cho PT trên hợp đồng ĐÃ KẾT THÚC chuyển sang số dư available khi hợp đồng đã đối soát xong (không còn
// nghĩa vụ MỞ, không còn buổi chưa phân xử của chính nó). Không bao giờ trước khi lần kết thúc được ghi. Số tiền đọc từ sổ cái, không từ request.
router.post('/contracts/release-holdback', async (req: Request, res: Response) => {
  const parsed = releaseHoldbackSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten() } });
  }
  const d = parsed.data;
  if (rejectIfSyntheticOrigin(d.entityOrigin, res)) return;
  try {
    const result = await releasePtHoldback({
      transactionId: d.transactionId,
      parties: d.parties,
      label: d.label,
      idempotencyKey: d.idempotencyKey,
    });
    return res.json({ success: true, data: result });
  } catch (err) {
    if (respondLedgerRefusal(err, res)) return;
    logger.error({ error: 'holdback release failed', message: (err as Error).message });
    return res.status(500).json({ success: false, error: { code: 'HOLDBACK_RELEASE_FAILED', message: failureMessage('HOLDBACK_RELEASE_FAILED') } });
  }
});

// POST /internal/contracts/money-breakdown: chỉ tính toán, không tác dụng phụ. Cho caller xem trước việc huỷ tốn bao nhiêu trước khi quyết định.
router.post('/contracts/money-breakdown', async (req: Request, res: Response) => {
  const schema = z.object({
    price: z.string().min(1),
    totalSessions: z.number().int().positive(),
    usedSessions: z.number().int().min(0),
    // Thiếu field này thì bản xem trước trước khi huỷ/hoàn tiền không phản ánh các buổi đã trả như bồi thường no-show, lệch với số mà chấm dứt thật sự trả.
    compensatedSessions: z.number().int().min(0).optional(),
    // Bản xem trước trả lời "hoàn bao nhiêu nếu hợp đồng kết thúc ngay bây giờ vì lý do NÀY", bằng chính hàm mà terminateContract dùng. Vắng = CLIENT_CANCELLED,
    // con số duy nhất từng được cung cấp, nên caller không gửi cả hai field không thấy gì thay đổi.
    reason: terminationReasonSchema.optional(),
    unresolvedSessions: unresolvedSessionsSchema,
    unresolvedSessionIds: unresolvedSessionIdsSchema,
    rates: rateSchema,
    // Khi nêu giao dịch thanh toán của hợp đồng, bản xem trước tính đến các khoản bồi thường đi trễ mà sổ cái giữ cho nó (cùng dữ kiện mà terminate dùng) nên số báo bằng số ghi có.
    transactionId: z.string().min(1).optional(),
    entityOrigin: entityOriginSchema,
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten() } });
  }
  if (rejectIfSyntheticOrigin(parsed.data.entityOrigin, res)) return;
  try {
    const lateArrival = parsed.data.transactionId
      ? await loadLateArrivalDeductions(ledgerPrisma, parsed.data.transactionId, parsed.data.unresolvedSessions ?? 0, parsed.data.unresolvedSessionIds)
      : undefined;
    return res.json({
      success: true,
      data: buildMoneyBreakdown({
        price: new Prisma.Decimal(parsed.data.price),
        totalSessions: parsed.data.totalSessions,
        usedSessions: parsed.data.usedSessions,
        compensatedSessions: parsed.data.compensatedSessions,
        unresolvedSessions: parsed.data.unresolvedSessions,
        rates: toRates(parsed.data.rates),
        lateArrival,
      }, parsed.data.reason ?? 'CLIENT_CANCELLED'),
    });
  } catch (err) {
    logger.warn({ error: 'money-breakdown rejected', message: (err as Error).message });
    return res.status(400).json({ success: false, error: { code: 'INVALID_INPUT', message: failureMessage('INVALID_INPUT') } });
  }
});

export { ratesFromMetadata };

// ── Hoa hồng giới thiệu membership của gym ───────────────────────────────────

const referralSettleSchema = z.object({
  transactionId: z.string().min(1),
  gymId: z.string().min(1),
  ptUserId: z.string().min(1),
  amount: z.string().min(1),
  label: z.string().min(1),
  // MEMBERSHIP_REFERRAL:<membershipId> cho /referral, REFERRAL_CLAWBACK:<membershipId> cho /referral/clawback.
  idempotencyKey: z.string().min(1),
  entityOrigin: entityOriginSchema,
});

// POST /internal/contracts/referral: (1) chuyển hoa hồng giới thiệu từ bucket pending của gym sang pending của PT giới thiệu. Gọi một lần, lúc kích hoạt membership.
router.post('/contracts/referral', async (req: Request, res: Response) => {
  const parsed = referralSettleSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten() } });
  }
  const d = parsed.data;
  if (rejectIfSyntheticOrigin(d.entityOrigin, res)) return;
  try {
    const result = await settleMembershipReferral({
      transactionId: d.transactionId,
      gymId: d.gymId,
      ptUserId: d.ptUserId,
      amount: new Prisma.Decimal(d.amount),
      label: d.label,
      idempotencyKey: d.idempotencyKey,
    });
    return res.json({ success: true, data: result });
  } catch (err) {
    logger.error({ error: 'referral settlement failed', message: (err as Error).message });
    return res.status(500).json({ success: false, error: { code: 'REFERRAL_SETTLE_FAILED', message: failureMessage('REFERRAL_SETTLE_FAILED') } });
  }
});

// POST /internal/contracts/referral/clawback: (2) admin hoàn tiền đang đảo một phần membership; thu lại phần hoa hồng giới thiệu tương ứng từ PT.
router.post('/contracts/referral/clawback', async (req: Request, res: Response) => {
  const parsed = referralSettleSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten() } });
  }
  const d = parsed.data;
  if (rejectIfSyntheticOrigin(d.entityOrigin, res)) return;
  try {
    const result = await clawbackMembershipReferral({
      transactionId: d.transactionId,
      gymId: d.gymId,
      ptUserId: d.ptUserId,
      amount: new Prisma.Decimal(d.amount),
      label: d.label,
      idempotencyKey: d.idempotencyKey,
    });
    return res.json({ success: true, data: result });
  } catch (err) {
    logger.error({ error: 'referral clawback failed', message: (err as Error).message });
    return res.status(500).json({ success: false, error: { code: 'REFERRAL_CLAWBACK_FAILED', message: failureMessage('REFERRAL_CLAWBACK_FAILED') } });
  }
});

const membershipReleaseSchema = z.object({
  transactionId: z.string().min(1),
  gymId: z.string().min(1),
  clientId: z.string().min(1),
  ptUserId: z.string().nullish(),
  refundToClient: z.string().default('0'),
  // Caller phải nêu rõ trạng thái cuối nào biện minh cho lần release này. Hai endpoint bên dưới tự cố định giá trị literal của mình: bug ở gym-service gọi
  // khi membership còn ACTIVE sẽ phải khai man trạng thái mới qua được, là chốt dự phòng (payment-service không nhìn thấy DB riêng của gym-service).
  // PENDING_ISSUE: membership mà gym không còn APPROVED lúc kích hoạt thì không bao giờ kích hoạt; đó là trạng thái cuối thứ ba biện minh cho việc rút pending
  // của nó thẳng về client.
  membershipStatus: z.enum(['CANCELLED', 'EXPIRED', 'PENDING_ISSUE']),
  label: z.string().min(1),
  // MEMBERSHIP_RELEASE:<membershipId>: dùng chung cho /membership-release và /membership-cancel-forfeit, vì một membership chỉ đi qua đúng một trong hai
  // đường release cuối, không bao giờ cả hai.
  idempotencyKey: z.string().min(1),
  entityOrigin: entityOriginSchema,
});

async function handleMembershipRelease(req: Request, res: Response) {
  const parsed = membershipReleaseSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten() } });
  }
  const d = parsed.data;
  if (rejectIfSyntheticOrigin(d.entityOrigin, res)) return;
  try {
    const result = await releaseMembershipPending({
      transactionId: d.transactionId,
      gymId: d.gymId,
      clientId: d.clientId,
      ptUserId: d.ptUserId,
      refundToClient: new Prisma.Decimal(d.refundToClient),
      label: d.label,
      idempotencyKey: d.idempotencyKey,
    });
    return res.json({ success: true, data: result });
  } catch (err) {
    logger.error({ error: 'membership release failed', message: (err as Error).message });
    return res.status(500).json({ success: false, error: { code: 'MEMBERSHIP_RELEASE_FAILED', message: failureMessage('MEMBERSHIP_RELEASE_FAILED') } });
  }
}

// POST /internal/contracts/membership-release: (3) hết hạn tự nhiên (refundToClient=0) hoặc phần đuôi của hoàn tiền admin (gọi sau (2) clawback, refundToClient = phần
// tính theo tỷ lệ của admin). Chỉ membership CANCELLED/EXPIRED mới tới được đây.
router.post('/contracts/membership-release', handleMembershipRelease);

// POST /internal/contracts/membership-cancel-forfeit: (4) client tự huỷ membership. Cùng một lần release bên dưới, luôn refundToClient=0 (không có tiền nào về client
// khi tự huỷ) và không có clawback giới thiệu nào đi trước.
router.post('/contracts/membership-cancel-forfeit', handleMembershipRelease);

const membershipAppealSupplementSchema = z.object({
  transactionId: z.string().min(1),
  gymId: z.string().min(1),
  clientId: z.string().min(1),
  // đồng nguyên, > 0 (gym-service đã làm tròn phần chênh XUỐNG theo bội 1.000)
  amount: z.string().min(1),
  label: z.string().min(1),
  // GYM_CASE_APPEAL_SUPPLEMENT:<approvalId>: một quyết định chỉ trả tối đa một lần.
  idempotencyKey: z.string().min(1),
  entityOrigin: entityOriginSchema,
});

// POST /internal/contracts/membership-appeal-supplement: hội viên thắng kháng cáo khiếu nại gym SAU KHI khoản hoàn đã trả; trả phần chênh lệch.
// Lấy tiền như khoản hoàn gốc (tỷ lệ đã đóng băng): phần gym từ AVAILABLE của ví gym, phần nền tảng từ REVENUE; gym thiếu thì ghi thành nghĩa vụ GYM_DEBT và nền tảng
// ứng trước để hội viên được trả đủ. Xem services/membership-appeal-supplement.service.ts.
router.post('/contracts/membership-appeal-supplement', async (req: Request, res: Response) => {
  const parsed = membershipAppealSupplementSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten() } });
  }
  const d = parsed.data;
  if (rejectIfSyntheticOrigin(d.entityOrigin, res)) return;
  let amount: Prisma.Decimal;
  try {
    amount = new Prisma.Decimal(d.amount);
  } catch {
    return res.status(400).json({ success: false, error: { code: 'INVALID_AMOUNT', message: 'Số tiền hoàn thêm không hợp lệ' } });
  }
  try {
    const result = await refundMembershipAppealSupplement({
      transactionId: d.transactionId,
      gymId: d.gymId,
      clientId: d.clientId,
      amount,
      label: d.label,
      idempotencyKey: d.idempotencyKey,
    });
    return res.json({ success: true, data: result });
  } catch (err) {
    if (err instanceof MembershipSupplementError) {
      logger.warn({ error: 'membership appeal supplement refused', code: err.code });
      return res.status(err.status).json({ success: false, error: { code: err.code, message: err.message } });
    }
    if (respondLedgerRefusal(err, res)) return;
    if (err instanceof WalletNotActiveError) {
      return res.status(409).json({ success: false, error: { code: 'WALLET_NOT_ACTIVE', message: ADMIN_WALLET_NOT_ACTIVE_MESSAGE } });
    }
    logger.error({ error: 'membership appeal supplement failed', message: (err as Error).message });
    return res.status(500).json({ success: false, error: { code: 'MEMBERSHIP_SUPPLEMENT_FAILED', message: failureMessage('MEMBERSHIP_SUPPLEMENT_FAILED') } });
  }
});

// POST /internal/payments/:transactionId/mark-activated
router.post('/payments/:transactionId/mark-activated', async (req: Request, res: Response) => {
  const txn = await transactionRepository.findById(req.params.transactionId);
  if (!txn) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND' } });
  await transactionRepository.markActivated(txn.id);
  return res.json({ success: true });
});

// GET /internal/payments/:transactionId: tra cứu mà gym-service/user-service dùng để xác minh một giao dịch trước khi kích hoạt/huỷ (không bao giờ tin caller một cách mù quáng).
router.get('/payments/:transactionId', async (req: Request, res: Response) => {
  const txn = await transactionRepository.findById(req.params.transactionId);
  if (!txn) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND' } });
  return res.json({ success: true, data: txn });
});

// GET /internal/gyms/:gymId/membership-income?from=<ISO instant>&to=<ISO instant>: phân tích CHỈ ĐỌC cho chủ gym (gym-service /owner/gyms/:gymId/analytics).
// Sổ cái ví gym ghi nó kiếm được bao nhiêu từ bán membership mỗi ngày theo giờ Việt Nam; xem gym-membership-income.service.ts. Không ghi gì, không tạo ví.
router.get('/gyms/:gymId/membership-income', async (req: Request, res: Response) => {
  const parsed = z
    .object({
      from: z.string().datetime({ offset: true }),
      to: z.string().datetime({ offset: true }),
    })
    .safeParse(req.query);
  if (!parsed.success) return res.status(400).json({ success: false, error: { code: 'INVALID_QUERY', message: 'from và to phải là thời điểm ISO-8601' } });
  const start = new Date(parsed.data.from);
  const end = new Date(parsed.data.to);
  if (!(end.getTime() > start.getTime()) || end.getTime() - start.getTime() > GYM_INCOME_MAX_RANGE_MS) {
    return res.status(400).json({ success: false, error: { code: 'INVALID_RANGE', message: 'to phải sau from và khoảng tối đa 93 ngày' } });
  }
  try {
    return res.json({ success: true, data: await gymMembershipIncomeService.forGym(req.params.gymId, start, end) });
  } catch (e) {
    logger.error({ err: (e as Error).message, gymId: req.params.gymId }, 'gym membership income read failed');
    return res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: GENERIC_FAILURE_MESSAGE } });
  }
});

// GET /internal/wallets/:ownerType/:ownerId
router.get('/wallets/:ownerType/:ownerId', async (req: Request, res: Response) => {
  const ownerType = req.params.ownerType as WalletOwnerType;
  if (!Object.values(WalletOwnerType).includes(ownerType)) {
    return res.status(400).json({ success: false, error: { code: 'INVALID_OWNER_TYPE' } });
  }
  const wallet = await walletService.getOrCreateWallet(ownerType, req.params.ownerId);
  // Ví gym còn cho biết nền tảng đã thu hồi bao nhiêu từ thu nhập của nó và còn nợ bao nhiêu (field thêm; các loại chủ ví khác không đổi).
  // Cùng con số có thể rút mà requestWithdrawal kiểm tra (withdrawable-balance.ts), để nhãn "Có thể rút" bằng đúng số rút được.
  if (ownerType === 'GYM') {
    const w = await computeWithdrawable('GYM', req.params.ownerId, wallet);
    return res.json({
      success: true,
      data: {
        ...wallet,
        gymDebt: await gymDebtSummary(prisma, req.params.ownerId),
        withdrawable: w.withdrawable.toFixed(2),
        reservedPending: w.reservedPending.toFixed(2),
      },
    });
  }
  return res.json({ success: true, data: wallet });
});

// gym-service không có logic sổ cái riêng; nó tự xác minh quyền sở hữu gym (xem /owner/gyms/:gymId/withdrawals) rồi gọi thẳng vào đây, giống mẫu /internal/wallets/GYM/:ownerId ở trên.
// Quyết định của chủ dự án: rút tiền của GYM luôn trả vào tài khoản nhận tiền ĐÃ ĐĂNG KÝ của đối tác. gym-service đọc GymPartner.payoutBank*, truyền chuỗi đó làm payoutInfo
// với payoutSource REGISTERED_ACCOUNT, và truyền user đã xác thực làm requestedByUserId. Gọi thiếu một trong hai cũng bị từ chối ở đây, để không caller nào đưa lại được
// đích nhận tự do bằng cách quên chúng.
const internalWithdrawalRequestSchema = z.object({
  amount: z.string().min(1),
  payoutInfo: z.string().min(1),
  payoutSource: z.literal('REGISTERED_ACCOUNT'),
  requestedByUserId: z.string().min(1),
  entityOrigin: entityOriginSchema,
});

router.post('/withdrawals/gym/:gymId', async (req: Request, res: Response) => {
  const parsed = internalWithdrawalRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten() } });
  }
  if (rejectIfSyntheticOrigin(parsed.data.entityOrigin, res)) return;
  if (!isValidWithdrawalAmount(parsed.data.amount)) return res.status(400).json(INVALID_AMOUNT_BODY);
  try {
    const request = await withdrawalService.requestWithdrawal('GYM', req.params.gymId, parsed.data.amount, parsed.data.payoutInfo, {
      requestedByUserId: parsed.data.requestedByUserId,
      payoutSource: parsed.data.payoutSource,
    });
    return res.status(201).json({ success: true, data: request });
  } catch (e) {
    const out = withdrawalErrorResponse(e, 'internal gym withdrawal request');
    return res.status(out.status).json(out.body);
  }
});

router.get('/withdrawals/gym/:gymId', async (req: Request, res: Response) => {
  const list = await withdrawalService.listMine('GYM', req.params.gymId);
  return res.json({ success: true, data: list });
});

// ── Escrow cho Personalized PT Service ───────────────────────────────────────
//
// Không có endpoint /hold: "hold" chính là việc đường checkout + webhook chung đã làm cho mọi purpose (settleContractPayment, gọi từ settlePurchase của
// webhook.service.ts); xem comment đầu personalized-service-ledger.service.ts. Chỉ release (người mua chấp nhận) và refund (huỷ trước khi bắt đầu, hoặc
// admin duyệt hoàn ở bất kỳ lúc nào sau đó) cần logic riêng, vì không cái nào khớp công thức release-từng-buổi / theo-lý-do-chấm-dứt của contract-ledger.service.ts.

const orderRateSchema = z.object({
  platformRate: z.string().min(1),
  ptRate: z.string().min(1),
});
const orderPartiesSchema = z.object({
  ptUserId: z.string().min(1),
  clientUserId: z.string().min(1),
});
function toOrderRates(r: z.infer<typeof orderRateSchema>) {
  return { platformRate: new Prisma.Decimal(r.platformRate), ptRate: new Prisma.Decimal(r.ptRate) };
}

const personalizedReleaseSchema = z.object({
  transactionId: z.string().min(1),
  price: z.string().min(1),
  rates: orderRateSchema,
  parties: orderPartiesSchema,
  label: z.string().min(1),
  // Khoá nghiệp vụ `PERSONALIZED_RELEASE:<orderId>`: một đơn chỉ được chấp nhận một lần.
  idempotencyKey: z.string().min(1),
  entityOrigin: entityOriginSchema,
});

// POST /internal/personalized-service/release: người mua chấp nhận (hoặc tự chấp nhận): toàn bộ phần pending của PT và nền tảng cho đơn này thành rút được.
router.post('/personalized-service/release', async (req: Request, res: Response) => {
  const parsed = personalizedReleaseSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten() } });
  }
  const d = parsed.data;
  if (rejectIfSyntheticOrigin(d.entityOrigin, res)) return;
  try {
    const result = await releaseOrder({
      transactionId: d.transactionId,
      price: new Prisma.Decimal(d.price),
      rates: toOrderRates(d.rates),
      parties: d.parties,
      label: d.label,
      idempotencyKey: d.idempotencyKey,
    });
    return res.json({ success: true, data: result });
  } catch (err) {
    logger.error({ error: 'personalized-service release failed', message: (err as Error).message });
    return res.status(500).json({ success: false, error: { code: 'RELEASE_FAILED', message: failureMessage('RELEASE_FAILED') } });
  }
});

const personalizedRefundSchema = z.object({
  transactionId: z.string().min(1),
  refundAmount: z.string().min(1),
  rates: orderRateSchema,
  parties: orderPartiesSchema,
  label: z.string().min(1),
  // Khoá nghiệp vụ `PERSONALIZED_REFUND:<orderId>:<refundAmount>`: gắn theo số tiền vì một đơn có thể được hoàn nhiều lần hợp lệ (luồng admin có trần hoàn một phần).
  idempotencyKey: z.string().min(1),
  entityOrigin: entityOriginSchema,
});

// POST /internal/personalized-service/refund: trả lại client refundAmount, CHỈ từ pending riêng của đơn NÀY. Client được ghi có đúng `paid`; phần `unpaid` là nghĩa vụ
// REFUND_SHORT OPEN. Không rút AVAILABLE gộp, không nền tảng ứng trước, không PartnerReceivable.
router.post('/personalized-service/refund', async (req: Request, res: Response) => {
  const parsed = personalizedRefundSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten() } });
  }
  const d = parsed.data;
  if (rejectIfSyntheticOrigin(d.entityOrigin, res)) return;
  try {
    const result = await refundOrder({
      transactionId: d.transactionId,
      refundAmount: new Prisma.Decimal(d.refundAmount),
      rates: toOrderRates(d.rates),
      parties: d.parties,
      label: d.label,
      idempotencyKey: d.idempotencyKey,
    });
    return res.json({ success: true, data: result });
  } catch (err) {
    logger.error({ error: 'personalized-service refund failed', message: (err as Error).message });
    return res.status(500).json({ success: false, error: { code: 'REFUND_FAILED', message: failureMessage('REFUND_FAILED') } });
  }
});

export default router;
