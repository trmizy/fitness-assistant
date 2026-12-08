import { logger } from "@gym-coach/shared";
import {
  ensureDatabaseUrlConfigured,
  validateRequiredRuntimeConfig,
} from "./config/lambda-runtime";
import { assertPartnerS3ProductionSafe } from "./services/partner-s3.guard";

export type GymServiceJobName =
  | "membership-payout-sweep"
  | "referral-settlement-sweep"
  | "partner-upload-sweep"
  | "gym-listing-sweep"
  | "compat-writer-heartbeat"
  | "gym-case-sweeps";

export interface GymServiceJobEvent {
  job?: GymServiceJobName | string;
}

export async function runGymServiceJob(event: GymServiceJobEvent) {
  switch (event.job) {
    case "membership-payout-sweep": {
      const { runSweep } = await import("./services/membershipPayout.sweep");
      return runSweep();
    }
    case "referral-settlement-sweep": {
      const { runReferralSettlementSweep } = await import("./services/referral-settlement-sweep.service");
      return runReferralSettlementSweep();
    }
    case "partner-upload-sweep": {
      const { runPartnerUploadSweep } = await import("./services/partner-upload-sweep.service");
      return runPartnerUploadSweep();
    }
    case "gym-listing-sweep": {
      const { runGymListingSweep } = await import("./services/gym-listing-sweep.service");
      return runGymListingSweep();
    }
    case "compat-writer-heartbeat": {
      const { recordCompatWriterHeartbeat } = await import("./services/compat-writer-heartbeat.service");
      return { recorded: await recordCompatWriterHeartbeat() };
    }
    case "gym-case-sweeps": {
      // Hồ sơ khiếu nại gym V2.1: hạn phản hồi + SLA ngày 10/14 (server.ts chạy hai sweep này bằng setInterval 10 phút qua startCaseSweeps, Lambda thì không). Mỗi sweep là no-op khi cờ GYM_COMPLAINT_CASE_ENABLED không có hiệu lực.
      const { runCaseDeadlineSweep, runCaseSlaSweep } = await import("./services/complaint-case/deadlines.service");
      const deadlines = await runCaseDeadlineSweep();
      const sla = await runCaseSlaSweep();
      return { deadlines, sla };
    }
    default:
      throw Object.assign(new Error(`Unknown gym-service job: ${event.job ?? ""}`), {
        statusCode: 400,
      });
  }
}

export async function handler(event: GymServiceJobEvent = {}) {
  try {
    await ensureDatabaseUrlConfigured();
    validateRequiredRuntimeConfig();
    // partner-upload-sweep xoá đối tượng trên S3, nên hàm này cũng phải chịu chung chốt chặn cấu hình.
    assertPartnerS3ProductionSafe();
    const result = await runGymServiceJob(event);
    return {
      statusCode: 200,
      body: JSON.stringify({
        status: "ok",
        service: "gym-service",
        job: event.job,
        result,
      }),
    };
  } catch (error: any) {
    const statusCode = error?.statusCode || 500;
    logger.error(
      { job: event.job, statusCode, message: error?.message },
      "Gym Service jobs Lambda failed",
    );
    return {
      statusCode,
      body: JSON.stringify({
        status: "error",
        service: "gym-service",
        job: event.job,
        error: statusCode === 400 ? error.message : "Internal server error",
      }),
    };
  }
}

