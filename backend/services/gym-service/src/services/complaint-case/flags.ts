/**
 * HỒ SƠ KHIẾU NẠI GYM (Dispute V2.1 Slice 3) — cờ tính năng, FAIL-CLOSED, cùng quy tắc với dispute-case/flags.ts của
 * user-service.
 *
 * GYM_COMPLAINT_CASE_ENABLED chỉ CÓ HIỆU LỰC khi CẢ BA đều đúng:
 *   1. giá trị đúng bằng chuỗi "true",
 *   2. NODE_ENV === "test",
 *   3. bước preload cô lập database (src/__tests__/setup/db-isolation.ts) đã chấp nhận một database *_test cô lập: DB_ISOLATION === "accepted".
 * Mọi trường hợp khác — chưa đặt, "TRUE", "1", "true " — là TẮT, kể cả khi biến nói true ngoài môi trường test: một cờ
 * bị chép nhầm vào môi trường dev / production không bật được lớp mới hay việc thực thi tiền của nó. Lỗi cấu hình được
 * báo một lần (cảnh báo), không bao giờ được thực hiện theo.
 *
 * Cờ chặn gì: MỌI lần ghi của lớp case (mở, gán, claim, đánh giá, finding, đề xuất, quyết định, lời khai, bằng chứng,
 * chia sẻ, thực thi, đối soát) và trên hết là việc thực thi tiền. Đọc vẫn dùng được (chỉ ghi nhật ký truy cập) để người
 * vận hành thấy vì sao lớp đang tắt. Các route GymComplaint CŨ không nhìn cờ này.
 *
 * Hàm đọc process.env ở mỗi lần gọi (test đổi nó giữa các ca); không cache gì ngoài dấu "đã cảnh báo".
 */
import { evaluateRuntimeGate, type GateRefusal, type GateVerdict } from './runtime-gate';

export const GYM_COMPLAINT_CASE_FLAG = 'GYM_COMPLAINT_CASE_ENABLED';

const warned = new Set<string>();

export interface FlagVerdict {
  effective: boolean;
  refusedBecause?: GateRefusal;
}

/** Cổng runtime (xem runtime-gate.ts): NODE_ENV=test + database cô lập được chấp nhận, HOẶC môi trường e2e cô lập được gọi tên, HOẶC stack dev dùng chung (override dispute-dev), HOẶC stack DEV trên AWS Lambda (aws-dev). GYM_COMPLAINT_CASE được phép ở cả bốn. */
export const gateVerdict = (env: NodeJS.ProcessEnv = process.env): GateVerdict => evaluateRuntimeGate(env, env.DB_ISOLATION === 'accepted');

export function flagVerdict(env: NodeJS.ProcessEnv = process.env): FlagVerdict {
  if (env[GYM_COMPLAINT_CASE_FLAG] !== 'true') return { effective: false };
  const gate = gateVerdict(env);
  if (!gate.open) return warn(gate.refusedBecause!);
  return { effective: true };
}

function warn(why: GateRefusal): FlagVerdict {
  if (!warned.has(why)) {
    warned.add(why);
    // eslint-disable-next-line no-console
    console.warn(
      `[gym-complaint-case] ${GYM_COMPLAINT_CASE_FLAG}=true IGNORED (flag stays OFF): ${
        why === 'NOT_TEST_ENV'
          ? "NODE_ENV is not 'test' and none of the e2e-isolated / dev-shared / aws-dev runtime modes is requested"
          : why === 'DB_ISOLATION_NOT_ACCEPTED'
            ? "no isolated *_test database was accepted by the test preload (DB_ISOLATION !== 'accepted')"
            : why
      }. This flag only works inside the isolated test / e2e environment, the dev-shared stack started with docker-compose.dispute-dev.yml, or the AWS DEV Lambda stack (DISPUTE_RUNTIME_MODE=aws-dev).`,
    );
  }
  return { effective: false, refusedBecause: why };
}

/** E3: thay thế quyết định đã duyệt có cờ RIÊNG chồng lên cờ case; cả hai đi qua cùng cổng runtime và fail closed. */
export const GYM_DECISION_REPLACEMENT_FLAG = 'GYM_COMPLAINT_DECISION_REPLACEMENT_ENABLED';
export const replacementEnabled = (env: NodeJS.ProcessEnv = process.env): boolean =>
  gymCaseEnabled(env) && env[GYM_DECISION_REPLACEMENT_FLAG] === 'true' && gateVerdict(env).open;

export const gymCaseEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => flagVerdict(env).effective;

/** Chỉ cho test: quên các cảnh báo đã in. */
export const __resetFlagWarnings = () => warned.clear();
