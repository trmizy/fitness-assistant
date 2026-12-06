import dotenv from 'dotenv';
dotenv.config();

import app from './app';
import { prisma } from './repositories/prisma';
import { logger } from '@gym-coach/shared';
import { startMembershipPayoutSweep } from './services/membershipPayout.sweep';
import { startCaseSweeps } from './services/complaint-case/deadlines.service';
import { startReferralSettlementSweepJob } from './services/referral-settlement-sweep.service';
import { assertFrontendUrlForProduction } from './config/frontend-url';
import { assertPartnerS3ProductionSafe } from './services/partner-s3.guard';
import { startCompatWriterHeartbeat, stopCompatWriterHeartbeat } from './services/compat-writer-heartbeat.service';
import { startGymListingSweepJob } from './services/gym-listing-sweep.service';

import { gateVerdict, flagVerdict } from './services/complaint-case/flags';
const PORT = process.env.PORT || 3006;
let stopGymListingSweep: (() => void) | null = null;

async function startServer() {
  try {
    assertPartnerS3ProductionSafe();
    // Link mời / đặt lại mật khẩu được dựng từ FRONTEND_URL — production từ chối khởi động nếu không có một địa chỉ
    // công khai (config/frontend-url.ts).
    assertFrontendUrlForProduction();
    app.listen(PORT, () => {
      logger.info(`Gym Service running on port ${PORT}`);
      const gate = gateVerdict();
      logger.info(`[dispute-runtime-gate] gym-service mode=${gate.mode} open=${gate.open} db=${gate.database || '?'}${gate.refusedBecause ? ` refused=${gate.refusedBecause}` : ''} GYM_COMPLAINT_CASE_ENABLED=${process.env.GYM_COMPLAINT_CASE_ENABLED === 'true' ? (flagVerdict().refusedBecause ?? 'ON') : 'off'}`);
      startMembershipPayoutSweep();
      startCaseSweeps(); // A1: SLA + response deadlines; every tick is a no-op while the fail-closed case flag is not effective
      // P0 cluster E4 — thử lại việc chốt hoa hồng giới thiệu đã lỗi ở lần đầu sau khi kích hoạt. Xem
      // referral-settlement-sweep.service.ts.
      startReferralSettlementSweepJob();
      // Listing Management B1 — chứng minh instance này ghi bằng giao thức compat-writer (lúc khởi động + mỗi 10 phút).
      startCompatWriterHeartbeat();
      // Listing Management B2 - dead upload intents, orphaned STAGED photos (7 days), RETIRED photos (90 days).
      stopGymListingSweep = startGymListingSweepJob();
    });
  } catch (error) {
    logger.error('Failed to start server:', error);
    process.exit(1);
  }
}

startServer();

process.on('SIGTERM', async () => {
  logger.info('SIGTERM received, shutting down gracefully');
  stopCompatWriterHeartbeat();
  stopGymListingSweep?.();
  await prisma.$disconnect();
  process.exit(0);
});
