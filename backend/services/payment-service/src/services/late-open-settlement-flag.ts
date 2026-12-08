/**
 * Cờ RANH GIỚI CỨNG phía thanh toán cho nghĩa vụ đi trễ L còn MỞ, FAIL-CLOSED.
 *
 * `settleLateOpen` trong contract-ledger.service.ts là nơi DUY NHẤT mà một nghĩa vụ L còn MỞ di chuyển tiền (pending của các bên -> ví client, obligation.paid / unpaid, trạng thái được sổ cái đóng). Nó không thể tin
 * `settleLateOpen: true` trong body request: caller nào của route nội bộ cũng gửi được. Nên chính sổ cái hỏi module này xem việc settle L MỞ có được bật hay không.
 *
 * Cùng tên biến với cờ của user-service: DISPUTE_CASE_LATE_OPEN_RECONCILIATION_ENABLED. Nó chỉ CÓ HIỆU LỰC khi CẢ BA điều kiện đúng:
 *   1. giá trị đúng bằng chuỗi "true" ("TRUE", "1", "true ", "yes" ... là TẮT),
 *   2. NODE_ENV === "test",
 *   3. database trong DATABASE_URL có tên kết thúc "_test".
 * Mọi thứ khác là TẮT, kể cả khi biến đòi bật ở môi trường dev / production: lỗi được báo một lần (cảnh báo) và không bao giờ được thực thi.
 *
 * Nó KHÔNG ảnh hưởng: đi trễ đã trả bằng tiền mặt (SETTLED, không có dòng nghĩa vụ), WAIVED, đã trả bằng một dòng sổ cái, nghĩa vụ có unpaid <= 0; tất cả trả về trước bước kiểm tra này, và nó không đổi số tiền, công thức
 * hay nguồn tiền nào. env được đọc ở mọi lời gọi (test đổi nó giữa các case).
 */

import { databaseNameOfUrl as gateDatabaseNameOfUrl, evaluateRuntimeGate, type GateVerdict } from './dispute-runtime-gate';

/** Cổng của payment-service: chế độ test cần DB tên *_test (nó không có bước preload DB_ISOLATION). */
export const paymentGateVerdict = (env: NodeJS.ProcessEnv = process.env): GateVerdict =>
  evaluateRuntimeGate(env, /_test$/.test(gateDatabaseNameOfUrl(env.DATABASE_URL)));

export const LATE_OPEN_SETTLEMENT_FLAG = 'DISPUTE_CASE_LATE_OPEN_RECONCILIATION_ENABLED';

export type LateOpenFlagRefusal = 'NOT_TEST_ENV' | 'DATABASE_NOT_TEST' | 'E2E_FLAG_NOT_PERMITTED' | 'DEV_FLAG_NOT_PERMITTED';

export interface LateOpenFlagVerdict {
  effective: boolean;
  /** vì sao tắt dù biến đòi bật (undefined khi biến không đòi bật) */
  refusedBecause?: LateOpenFlagRefusal;
}

/** Tên database của một URL Postgres, hoặc "" khi URL thiếu hoặc không parse được. */
export const databaseNameOfUrl = gateDatabaseNameOfUrl;

const warned = new Set<string>();

export function lateOpenSettlementVerdict(env: NodeJS.ProcessEnv = process.env): LateOpenFlagVerdict {
  if (env[LATE_OPEN_SETTLEMENT_FLAG] !== 'true') return { effective: false };
  // Cổng runtime dùng chung: NODE_ENV=test VÀ tên DB kết thúc _test, HOẶC môi trường e2e cô lập. Việc settle L MỞ KHÔNG BAO GIỜ được phép trong môi trường e2e (quyết định của chủ dự án).
  const gate = paymentGateVerdict(env);
  if (!gate.open) return warn(gate.mode === 'test' ? 'DATABASE_NOT_TEST' : gate.refusedBecause === 'NOT_TEST_ENV' ? 'NOT_TEST_ENV' : 'E2E_FLAG_NOT_PERMITTED');
  // dev-shared (docker-compose.dispute-dev.yml) cũng không bao giờ được phép settle L MỞ (quyết định của chủ dự án 09/11/2026)
  // aws-dev (stack DEV trên AWS Lambda, 08/12/2026) cùng quy tắc như dev-shared: không bao giờ settle L MỞ
  if (gate.mode === 'dev-shared' || gate.mode === 'aws-dev') return warn('DEV_FLAG_NOT_PERMITTED');
  if (gate.mode !== 'test') return warn('E2E_FLAG_NOT_PERMITTED');
  return { effective: true };
}

function warn(why: LateOpenFlagRefusal): LateOpenFlagVerdict {
  if (!warned.has(why)) {
    warned.add(why);
    // eslint-disable-next-line no-console
    console.warn(
      `[payment-service] ${LATE_OPEN_SETTLEMENT_FLAG}=true IGNORED (settlement of an OPEN late-arrival obligation stays OFF): ${
        why === 'NOT_TEST_ENV' ? "NODE_ENV is not 'test'" : why === 'E2E_FLAG_NOT_PERMITTED' ? 'settling OPEN L is never permitted in the isolated e2e environment (or the e2e gate is closed)' : why === 'DEV_FLAG_NOT_PERMITTED' ? 'settling OPEN L is never permitted in the dev-shared / aws-dev stack' : 'DATABASE_URL does not name a database ending _test'
      }. This flag only works inside the isolated test environment.`,
    );
  }
  return { effective: false, refusedBecause: why };
}

export const lateOpenSettlementEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => lateOpenSettlementVerdict(env).effective;

/** Chỉ cho test: quên các cảnh báo đã in. */
export const __resetLateOpenFlagWarnings = () => warned.clear();
