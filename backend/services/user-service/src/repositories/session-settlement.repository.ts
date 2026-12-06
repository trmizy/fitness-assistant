import { Prisma, SessionSettlementKind, SessionSettlementStatus } from "../generated/prisma";
import { prisma } from "./profile.repository";

type Db = typeof prisma | Prisma.TransactionClient;

/**
 * Các trạng thái chờ người xử lý nay là trạng thái THẬT (NEEDS_HUMAN, CONFLICT), không còn là tiền tố văn bản trong last_error mà mọi truy vấn phải `startsWith`. Tiền tố VẪN được ghi vào last_error
 * (người vận hành / scripts / log đọc nó, và nó mang thông điệp), nhưng không code nào quyết gì từ nó, trừ MỘT ngoại lệ có chủ đích: ENDED_UNSETTLED, nhãn orphan cuối, giữ nguyên
 * như cũ (status FAILED + tiền tố): orphan nghĩa là "không nợ gì", không phải một trạng thái của bước tiền, và scripts/orphan-settlement-rows.ts ghi nó bằng SQL thô.
 */

/** Tiền tố lastError của dòng đền bù không được thử lại: hợp đồng của nó kết thúc trước khi nó tất toán. */
export const ENDED_UNSETTLED_PREFIX = "ENDED_UNSETTLED:";
/**
 * Dòng không bao giờ tất toán được bằng cách thử lại (hợp đồng / buổi của nó đã mất, buổi không ở trạng thái hỗ trợ bước tiền này, đã chạm mức trần số lần thử): nó bị ĐẶT CHỜ cho người / báo cáo đối soát.
 * Dòng không bao giờ bị xoá và không bao giờ bị code đặt lại thành PENDING; lịch sử còn nguyên.
 */
export const NEEDS_RECONCILIATION_PREFIX = "NEEDS_RECONCILIATION:";
/** payment-service đã trả lời, nhưng không đúng điều ý định đã ghi yêu cầu (lý do khác / số buổi giữ khác). */
export const CONFLICT_PREFIX = "CONFLICT:";

/**
 * Các trạng thái mà code không bao giờ claim / thử lại: chờ người (NEEDS_HUMAN), payment-service không đồng ý (CONFLICT), và UNCONFIRMED (payment-service được hỏi và chưa từng thực hiện bước; việc kết thúc GIỮ giá trị buổi
 * và chỉ đường admin, resolveUnconfirmedSessionMoney, mới quyết). Chúng vẫn tính là "chưa SETTLED" nên vẫn làm một lần kết thúc bị từ chối đúng như các dòng FAILED + tiền tố cũ.
 */
export const PARKED_STATUSES: SessionSettlementStatus[] = [
  SessionSettlementStatus.NEEDS_HUMAN,
  SessionSettlementStatus.CONFLICT,
  SessionSettlementStatus.UNCONFIRMED,
];

/** Trạng thái mà một park() với tiền tố này đặt dòng vào. ENDED_UNSETTLED (nhãn orphan cuối) vẫn là FAILED + tiền tố. */
export function parkedStatusFor(prefix: string): SessionSettlementStatus {
  if (prefix === NEEDS_RECONCILIATION_PREFIX) return SessionSettlementStatus.NEEDS_HUMAN;
  if (prefix === CONFLICT_PREFIX) return SessionSettlementStatus.CONFLICT;
  return SessionSettlementStatus.FAILED;
}

/** Dấu orphan cuối (hợp đồng đã mất / chưa từng trả: không nợ gì). Do sweep và scripts/orphan-settlement-rows.ts ghi. */
export const ORPHAN_MARKER_PREFIXES = [
  `${ENDED_UNSETTLED_PREFIX}CONTRACT_MISSING`,
  `${ENDED_UNSETTLED_PREFIX}NO_PAYMENT`,
  // FH-3c (D65-B): the row's premise is void - see VOID_PREMISE_PREFIX.
  `${ENDED_UNSETTLED_PREFIX}PREMISE_VOID`,
];

/**
 * Nhãn cuối của dòng mà TIỀN ĐỀ VÔ HIỆU: buổi nó được ghi cho chưa từng được giao / tính phí / no-show (hoặc không còn tồn tại), nên không nợ gì. Như mọi dòng ENDED_UNSETTLED, nó bị loại khỏi các truy vấn thử lại,
 * khỏi phép thử "còn dở" của việc kết thúc và khỏi báo cáo cần chú ý, và khác các dòng kia, nó NHẢ khoá idempotency của mình (xem `sessionSettlementRepository.voidRow`), để một lần giao thật xảy ra sau này ghi và trả được dòng mới.
 */
export const VOID_PREMISE_PREFIX = `${ENDED_UNSETTLED_PREFIX}PREMISE_VOID:`;

/** How many parked / exhausted rows the attention report reads before it ranks them. */
const ATTENTION_CANDIDATES = 1000;

/** True khi dòng không được claim / thử lại: một trạng thái bị đặt chờ, hoặc nhãn orphan cuối ENDED_UNSETTLED. */
export function isParkedRow(row: { status?: string | null; lastError?: string | null }): boolean {
  if (row.status && (PARKED_STATUSES as string[]).includes(row.status)) return true;
  return !!row.lastError && row.lastError.startsWith(ENDED_UNSETTLED_PREFIX);
}

/** Các dòng KHÔNG bị đặt chờ: không ở trạng thái đặt chờ và không mang nhãn ENDED_UNSETTLED (lastError null tính là chưa đặt chờ). */
const NOT_PARKED: Prisma.SessionSettlementWhereInput = {
  status: { notIn: PARKED_STATUSES },
  OR: [{ lastError: null }, { NOT: { lastError: { startsWith: ENDED_UNSETTLED_PREFIX } } }],
};

/** Common fields of an intent row (what upsertPending takes). */
export interface SettlementIntentInput {
  kind: SessionSettlementKind;
  idempotencyKey: string;
  sessionId: string | null;
  contractId: string;
  reason: string | null;
}

/**
 * Request bất biến được ghi cùng ý định: bước tiền được quyết cho điều gì, theo thuật ngữ của chính hệ thống (không bao giờ là một con số do bên gọi đưa). `facts` là bất cứ điều gì bên gọi biết lúc quyết định
 * (trạng thái tiền của hợp đồng). Chỉ ghi lúc TẠO; thử lại hay phát lại không bao giờ ghi đè.
 */
function buildRequestSnapshot(input: SettlementIntentInput, facts?: Prisma.InputJsonObject, caseDecisionId?: string): Prisma.InputJsonObject {
  return {
    v: 1,
    kind: input.kind,
    idempotencyKey: input.idempotencyKey,
    sessionId: input.sessionId,
    contractId: input.contractId,
    reason: input.reason,
    recordedAt: new Date().toISOString(),
    ...(facts ? { facts } : {}),
    ...(caseDecisionId ? { caseDecisionId } : {}),
  };
}

/** Các bước tiền cấp buổi mà một lần kết thúc phải thấy đã xong trước khi chụp hợp đồng (mọi thứ trừ chính việc kết thúc). */
export const SESSION_MONEY_KINDS: SessionSettlementKind[] = [
  SessionSettlementKind.PT_NO_SHOW_COMPENSATION,
  SessionSettlementKind.PT_LATE_ARRIVAL_COMPENSATION,
  SessionSettlementKind.SESSION_RELEASE,
];

export const sessionSettlementRepository = {
  /**
   * Tìm dòng cho khoá idempotency này, tạo dòng PENDING mới nếu chưa có. Cố ý KHÔNG đặt lại trạng thái của dòng FAILED/PROCESSING có sẵn ở đây: bên gọi (session-settlement.service.ts#settleTracked) claim nó ngay sau.
   * Trả dòng có sẵn nguyên trạng để bên gọi kiểm `row.status === "SETTLED"` và bỏ qua việc chạy lại thao tác đã xong.
   *
   * `db` = transaction có khoá hợp đồng của quyết định mà ý định này thuộc về: dòng được ghi trong CÙNG transaction với việc claim buổi và các bộ đếm, nên "đã quyết" và "đã ghi ý định" là một sự thật.
   */
  upsertPending: (
    input: SettlementIntentInput & {
      /** Các dữ kiện tiền biết lúc quyết định, lưu trong `request_snapshot` (chỉ lúc tạo). */
      snapshotFacts?: Prisma.InputJsonObject;
      /** CaseDecision đã phán buổi này; lưu trong `request_snapshot.caseDecisionId` (chỉ lúc tạo). */
      caseDecisionId?: string;
    },
    db: Db = prisma,
  ) => {
    const { snapshotFacts, caseDecisionId, ...row } = input;
    return db.sessionSettlement.upsert({
      where: { idempotencyKey: row.idempotencyKey },
      create: { ...row, status: SessionSettlementStatus.PENDING, requestSnapshot: buildRequestSnapshot(row, snapshotFacts, caseDecisionId) },
      update: {}, // no-op write - just fetch the existing row
    });
  },

  findById: (id: string, db: Db = prisma) => db.sessionSettlement.findUnique({ where: { id } }),

  findByKey: (idempotencyKey: string, db: Db = prisma) => db.sessionSettlement.findUnique({ where: { idempotencyKey } }),

  /** Kiểu cũ "tôi đang xử lý" vô điều kiện (giữ cho unit test dùng DI); code thật dùng {@link claim}. */
  markProcessing: (id: string) =>
    prisma.sessionSettlement.update({
      where: { id },
      data: { status: SessionSettlementStatus.PROCESSING, attempts: { increment: 1 } },
    }),

  /**
   * Claim compare-and-set một dòng cho MỘT bên chạy: PENDING / FAILED / PROCESSING-nhưng-cũ -> PROCESSING + thêm một lần thử, quyết bằng số dòng bị ảnh hưởng nên hai instance không cùng bắt đầu một dòng.
   * `takeover` còn cho phép bên gọi SỐNG (request cần câu trả lời, hoặc một lần kết thúc phải thấy bước tiền xong) chạy dòng mà bên khác đang xử lý: payment-service idempotent theo khoá của dòng và kết quả được áp dụng một lần
   * bởi {@link settleOnce}, nên lời gọi trùng vô hại; chỉ sweep là bị từ chối. Dòng SETTLED và dòng đang bị đặt chờ (trạng thái NEEDS_HUMAN / CONFLICT / UNCONFIRMED, hoặc nhãn ENDED_UNSETTLED) không bao giờ được claim.
   * Trả dòng đã claim, hoặc null.
   */
  claim: async (id: string, opts: { staleBefore: Date; takeover?: boolean }, db: Db = prisma) => {
    const statusCondition: Prisma.SessionSettlementWhereInput = opts.takeover
      ? { status: { not: SessionSettlementStatus.SETTLED } }
      : {
          OR: [
            { status: { in: [SessionSettlementStatus.PENDING, SessionSettlementStatus.FAILED] } },
            { status: SessionSettlementStatus.PROCESSING, updatedAt: { lt: opts.staleBefore } },
          ],
        };
    const { count } = await db.sessionSettlement.updateMany({
      where: { id, AND: [statusCondition, NOT_PARKED] },
      data: { status: SessionSettlementStatus.PROCESSING, attempts: { increment: 1 } },
    });
    if (count !== 1) return null;
    return db.sessionSettlement.findUnique({ where: { id } });
  },

  /**
   * Cổng áp-dụng-một-lần: chuyển dòng sang SETTLED và nói lần gọi NÀY có làm không. Chạy trong CÙNG transaction với phần sổ phụ mà nó bảo vệ (releasedTo*, compensatedSessions, trạng thái hợp đồng), nên phần ghi sổ
   * được áp dụng đúng một lần bất kể bao nhiêu bên chạy / lần thử lại / lần sập: bên thua cuộc chuyển trạng thái không áp dụng gì.
   */
  settleOnce: async (id: string, db: Db): Promise<boolean> => {
    const { count } = await db.sessionSettlement.updateMany({
      where: { id, status: { not: SessionSettlementStatus.SETTLED } },
      data: { status: SessionSettlementStatus.SETTLED, settledAt: new Date(), lastError: null },
    });
    return count === 1;
  },

  /** Kiểu cũ "đã tất toán" một câu lệnh (unit test DI): không có cổng ghi sổ. Code thật dùng {@link settleOnce}. */
  markSettled: (id: string) =>
    prisma.sessionSettlement.update({
      where: { id },
      data: { status: SessionSettlementStatus.SETTLED, settledAt: new Date(), lastError: null },
    }),

  /** Một thất bại không bao giờ ghi đè dòng mà ai đó đã tất toán, cũng không ghi đè dòng đã giao cho người (NEEDS_HUMAN / CONFLICT). */
  markFailed: (id: string, error: string) =>
    prisma.sessionSettlement.updateMany({
      where: { id, status: { notIn: [SessionSettlementStatus.SETTLED, SessionSettlementStatus.NEEDS_HUMAN, SessionSettlementStatus.CONFLICT] } },
      data: { status: SessionSettlementStatus.FAILED, lastError: error.slice(0, 2000) },
    }),

  /**
   * Đặt chờ một dòng (không bao giờ xoá): NEEDS_HUMAN cho NEEDS_RECONCILIATION, CONFLICT cho CONFLICT (ghi chú của nó cũng nằm trong conflict_note), FAILED + nhãn ENDED_UNSETTLED cho orphan; và văn bản tiền tố được ghi vào last_error
   * trong mọi trường hợp. Các truy vấn thử lại loại dòng theo trạng thái (hoặc nhãn orphan). Không bao giờ đụng dòng SETTLED.
   */
  park: (id: string, prefix: string, message: string, db: Db = prisma) => {
    const lastError = `${prefix} ${message}`.slice(0, 2000);
    const status = parkedStatusFor(prefix);
    return db.sessionSettlement.updateMany({
      where: { id, status: { not: SessionSettlementStatus.SETTLED } },
      data: { status, lastError, ...(status === SessionSettlementStatus.CONFLICT ? { conflictNote: lastError } : {}) },
    });
  },

  /**
   * TIỀN ĐỀ của dòng VÔ HIỆU (buổi chưa từng được giao / tính phí / no-show, hoặc đã mất): không nợ gì. Dòng được GIỮ làm lịch sử ở trạng thái cuối `ENDED_UNSETTLED:PREMISE_VOID:` (bị loại khỏi mọi truy vấn thử lại / còn dở / cần chú ý)
   * và NHẢ khoá idempotency của mình bằng cách đổi tên, nên khoá lại tự do: một buổi được giao sau này ghi dòng mới và được trả, thay vì lặng lẽ bị đặt chờ sau dòng này. Khoá mới mang id dòng nên vẫn duy nhất.
   * Không bao giờ đụng dòng SETTLED. Trả về lần gọi này có vô hiệu hoá được hay không.
   */
  voidRow: async (id: string, message: string, db: Db = prisma): Promise<boolean> => {
    const row = await db.sessionSettlement.findUnique({ where: { id } });
    if (!row || row.status === SessionSettlementStatus.SETTLED || row.idempotencyKey.includes("#VOID:")) return false;
    const { count } = await db.sessionSettlement.updateMany({
      where: { id, idempotencyKey: row.idempotencyKey, status: { not: SessionSettlementStatus.SETTLED } },
      data: {
        status: SessionSettlementStatus.FAILED,
        idempotencyKey: `${row.idempotencyKey}#VOID:${row.id}`,
        lastError: `${VOID_PREMISE_PREFIX} ${message}`.slice(0, 2000),
      },
    });
    return count === 1;
  },

  /**
   * Quyết định GIỮ: UNCONFIRMED = "payment-service được hỏi và CHƯA thực hiện bước này; việc kết thúc giữ giá trị buổi thay vào đó". Compare-and-set trên trạng thái mà quyết định được đưa ra, không bao giờ PROCESSING
   * (một bên chạy đang giữ dòng và có thể đang thực thi nó), không bao giờ SETTLED / CONFLICT. Chạy trong cùng transaction ghi việc kết thúc, nên "có dòng UNCONFIRMED" kéo theo "đã có việc kết thúc được ghi". Trả dòng giờ có là UNCONFIRMED không.
   */
  holdUnconfirmed: async (id: string, note: string, db: Db): Promise<boolean> => {
    const { count } = await db.sessionSettlement.updateMany({
      where: {
        id,
        status: {
          in: [
            SessionSettlementStatus.PENDING,
            SessionSettlementStatus.FAILED,
            SessionSettlementStatus.NEEDS_HUMAN,
            SessionSettlementStatus.UNCONFIRMED,
          ],
        },
      },
      data: { status: SessionSettlementStatus.UNCONFIRMED, lastError: `UNCONFIRMED: ${note}`.slice(0, 2000) },
    });
    return count === 1;
  },

  /**
   * Mở lại MỘT dòng bị đặt chờ do người duyệt (NEEDS_HUMAN -> PENDING), compare-and-set trên trạng thái để hai lần thực thi không cùng mở lại. Bộ đếm lần thử được giữ (lịch sử); lần claim kế cộng một.
   * Chỉ service đối soát late-open gọi, và chỉ sau khi admin thứ hai duyệt một đề xuất đúng cho dòng này.
   */
  reopenParkedForReconciliation: async (id: string, db: Db = prisma): Promise<boolean> => {
    const { count } = await db.sessionSettlement.updateMany({
      where: { id, status: SessionSettlementStatus.NEEDS_HUMAN },
      data: { status: SessionSettlementStatus.PENDING, lastError: null, nextAttemptAt: null },
    });
    return count === 1;
  },

  /** FH-3c: the UNCONFIRMED (held) session rows of a contract, oldest first. */
  findHeldSessionRows: (contractId: string, db: Db = prisma) =>
    db.sessionSettlement.findMany({
      where: { contractId, kind: { in: SESSION_MONEY_KINDS }, status: SessionSettlementStatus.UNCONFIRMED },
      orderBy: { createdAt: "asc" },
    }),

  /**
   * Các dòng đến muộn mà một lần kết thúc trước đặt UNCONFIRMED (không giữ giá trị buổi, và trước khi có nghĩa vụ chỉ-ghi-nhận thì cứ để đó). Sweep tất toán biến mỗi dòng thành nghĩa vụ MỞ (hoặc áp dụng kết quả đã lưu).
   */
  findHeldLateArrivalRows: (limit = 20, db: Db = prisma) =>
    db.sessionSettlement.findMany({
      where: { kind: SessionSettlementKind.PT_LATE_ARRIVAL_COMPENSATION, status: SessionSettlementStatus.UNCONFIRMED },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: Math.max(1, Math.floor(limit)),
    }),

  /**
   * Các dòng đền bù mà bản build trước đặt ENDED_UNSETTLED ("contract X is COMPLETED; ... not paid - needs a human") vì hợp đồng của chúng kết thúc trước khi chúng tất toán. Chúng KHÔNG phải orphan (hợp đồng tồn tại và đã trả):
   * sweep biến mỗi dòng thành nghĩa vụ MỞ, hoặc áp dụng kết quả đã lưu. Các dấu orphan (CONTRACT_MISSING / NO_PAYMENT / PREMISE_VOID) không có khoảng trắng sau dấu hai chấm.
   */
  findEndedUnsettledCompensations: (limit = 20, db: Db = prisma) =>
    db.sessionSettlement.findMany({
      where: {
        kind: { in: [SessionSettlementKind.PT_NO_SHOW_COMPENSATION, SessionSettlementKind.PT_LATE_ARRIVAL_COMPENSATION] },
        status: SessionSettlementStatus.FAILED,
        lastError: { startsWith: `${ENDED_UNSETTLED_PREFIX} contract ` },
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: Math.max(1, Math.floor(limit)),
    }),

  /** Các dòng đền bù chưa tất toán của một hợp đồng (việc kết thúc phải tất toán trước), cũ nhất trước. */
  findUnsettledCompensations: (contractId: string, db: Pick<typeof prisma, "sessionSettlement"> = prisma) =>
    db.sessionSettlement.findMany({
      where: {
        contractId,
        kind: { in: [SessionSettlementKind.PT_NO_SHOW_COMPENSATION, SessionSettlementKind.PT_LATE_ARRIVAL_COMPENSATION] },
        status: { not: SessionSettlementStatus.SETTLED },
        OR: [{ lastError: null }, { NOT: { lastError: { startsWith: ENDED_UNSETTLED_PREFIX } } }],
      },
      orderBy: { createdAt: "asc" },
    }),

  /**
   * Mọi bước tiền cấp buổi chưa tất toán của một hợp đồng ĐANG CHẠY (giải ngân, đền no-show / đến muộn), cũ nhất trước, kể cả dòng đang chờ người (chúng vẫn chặn một lần kết thúc: tác động của chúng lên sổ cái chưa biết).
   * Chỉ dòng ENDED_UNSETTLED (hợp đồng đã kết thúc) bị loại.
   */
  findUnsettledSessionMoney: (contractId: string, db: Db = prisma, opts: { excludeHeld?: boolean } = {}) =>
    db.sessionSettlement.findMany({
      where: {
        contractId,
        kind: { in: SESSION_MONEY_KINDS },
        // Khi D65-B bật, dòng UNCONFIRMED là buổi mà việc kết thúc GIỮ giá trị (sổ cái được hỏi và chưa thực hiện): nó không còn làm việc kết thúc bị từ chối. Khi cờ tắt (hành vi cũ) nó chặn như mọi dòng bị đặt chờ.
        status: opts.excludeHeld
          ? { notIn: [SessionSettlementStatus.SETTLED, SessionSettlementStatus.UNCONFIRMED] }
          : { not: SessionSettlementStatus.SETTLED },
        OR: [{ lastError: null }, { NOT: { lastError: { startsWith: ENDED_UNSETTLED_PREFIX } } }],
      },
      orderBy: { createdAt: "asc" },
    }),

  /** Việc kết thúc đã ghi của một hợp đồng (khoá là `CONTRACT_TERMINATE:<id>`, một dòng mỗi hợp đồng), nếu có. */
  findTerminationRow: (contractId: string, db: Db = prisma) =>
    db.sessionSettlement.findUnique({ where: { idempotencyKey: `CONTRACT_TERMINATE:${contractId}` } }),

  /**
   * Truy vấn phát hiện cho báo cáo admin / đối soát sau này (chưa có route): mọi hợp đồng ĐÃ TRẢ mà đã KẾT THÚC (COMPLETED / EXPIRED / CANCELLED) và dòng CONTRACT_TERMINATION thiếu hoặc chưa SETTLED. Trạng thái hợp đồng COMPLETED
   * KHÔNG phải bằng chứng tiền đã di chuyển: chỉ dòng kết thúc SETTLED (ghi trong transaction áp dụng câu trả lời đã xác nhận của payment-service) mới là. `hasIntent` = false là khoảng hở sập cũ (đã ghi trạng thái, chưa từng ghi ý định);
   * true = sweep vẫn đang mang nó (xem `settlementStatus` / `attempts`). `minAgeMs` bỏ các lần kết thúc vừa ghi một lúc trước và đang chạy. Chỉ đọc; cũ nhất trước.
   */
  findEndedPaidWithoutSettledTermination: async (opts: { minAgeMs?: number; limit?: number } = {}, db: Db = prisma) => {
    const rows = await db.$queryRaw<
      Array<{
        contract_id: string;
        contract_status: string;
        termination_reason: string | null;
        ended_at: Date;
        settlement_id: string | null;
        settlement_status: string | null;
        attempts: number | null;
        last_error: string | null;
      }>
    >`
      SELECT c.id AS contract_id, c.status::text AS contract_status, c.termination_reason::text AS termination_reason,
             c.updated_at AS ended_at, s.id AS settlement_id, s.status::text AS settlement_status, s.attempts, s.last_error
        FROM contracts c
        LEFT JOIN session_settlements s ON s.idempotency_key = 'CONTRACT_TERMINATE:' || c.id
       WHERE c.status IN ('COMPLETED', 'EXPIRED', 'CANCELLED')
         AND c.data_origin = 'REAL'
         AND c.payment_transaction_id IS NOT NULL AND c.price IS NOT NULL AND c.total_sessions > 0
         AND (s.id IS NULL OR s.status <> 'SETTLED')
         AND c.updated_at <= now() - (${Math.max(0, Math.floor(opts.minAgeMs ?? 0))} * interval '1 millisecond')
       ORDER BY c.updated_at ASC, c.id ASC
       LIMIT ${Math.max(1, Math.floor(opts.limit ?? 200))}`;
    return rows.map((r) => ({
      contractId: r.contract_id,
      contractStatus: r.contract_status,
      terminationReason: r.termination_reason,
      endedAt: r.ended_at,
      hasIntent: r.settlement_id !== null,
      settlementStatus: r.settlement_status,
      attempts: r.attempts,
      lastError: r.last_error,
    }));
  },

  /**
   * (Báo cáo chỉ đọc) các dòng CONTRACT_TERMINATION được ghi ít nhất `minAgeMs` trước mà vẫn chưa SETTLED: việc kết thúc đã được chấp nhận nhưng câu trả lời của payment-service chưa bao giờ được áp dụng.
   * Dòng orphan cuối (không nợ gì) bị loại. Cũ nhất trước.
   */
  findUnconfirmedTerminations: (opts: { minAgeMs?: number; limit?: number } = {}, db: Db = prisma) =>
    db.sessionSettlement.findMany({
      where: {
        kind: SessionSettlementKind.CONTRACT_TERMINATION,
        status: { not: SessionSettlementStatus.SETTLED },
        createdAt: { lte: new Date(Date.now() - Math.max(0, Math.floor(opts.minAgeMs ?? 0))) },
        AND: [{ OR: [{ lastError: null }, { AND: ORPHAN_MARKER_PREFIXES.map((p) => ({ NOT: { lastError: { startsWith: p } } })) }] }],
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: Math.max(1, Math.floor(opts.limit ?? 200)),
    }),

  /** True khi việc kết thúc của một hợp đồng đã được chấp nhận (ghi nhận) mà payment-service chưa xác nhận. */
  hasUnconfirmedTermination: async (contractId: string, db: Db = prisma): Promise<boolean> => {
    const row = await db.sessionSettlement.findFirst({
      where: { contractId, kind: SessionSettlementKind.CONTRACT_TERMINATION, status: { not: SessionSettlementStatus.SETTLED } },
      select: { id: true },
    });
    return !!row;
  },

  /**
   * Dạng gộp của {@link hasUnconfirmedTermination} cho các endpoint đọc: một truy vấn, CÙNG điều kiện. Trả tập con của `contractIds` có việc kết thúc đã ghi nhưng chưa xác nhận. Chỉ đọc.
   */
  findContractIdsWithUnconfirmedTermination: async (contractIds: string[], db: Db = prisma): Promise<Set<string>> => {
    if (contractIds.length === 0) return new Set();
    const rows = await db.sessionSettlement.findMany({
      where: { contractId: { in: contractIds }, kind: SessionSettlementKind.CONTRACT_TERMINATION, status: { not: SessionSettlementStatus.SETTLED } },
      select: { contractId: true },
    });
    return new Set(rows.map((r) => r.contractId));
  },

  /**
   * Một trang các dòng mà sweep có thể thử lại, ít được chạm gần đây nhất trước (sắp theo lần thử gần nhất chứ không phải ngày tạo, và phân trang bằng `offset` để một đống dòng không xử lý được ở đầu không che các dòng xử lý được):
   *   - PENDING  - một tiến trình sập giữa lúc tạo dòng và claim nó.
   *   - FAILED   - lời gọi payment-service bên dưới ném lỗi.
   *   - PROCESSING nhưng kẹt quá `staleAfterMs` - tiến trình đã claim nó sập giữa lời gọi.
   * Các dòng bị đặt chờ (trạng thái NEEDS_HUMAN / CONFLICT / UNCONFIRMED, nhãn ENDED_UNSETTLED) bị loại NGAY TRONG truy vấn.
   */
  findRetryable: (limit: number, staleAfterMs: number, offset = 0) =>
    prisma.sessionSettlement.findMany({
      where: {
        AND: [
          {
            OR: [
              { status: { in: [SessionSettlementStatus.PENDING, SessionSettlementStatus.FAILED] } },
              { status: SessionSettlementStatus.PROCESSING, updatedAt: { lt: new Date(Date.now() - staleAfterMs) } },
            ],
          },
          NOT_PARKED,
        ],
      },
      orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
      skip: offset,
      take: limit,
    }),

  /**
   * Các dòng bị đặt chờ / cạn lần thử mà một người phải xem (báo cáo chỉ đọc), KHẨN NHẤT TRƯỚC:
   *   1. dòng CONFLICT (câu trả lời của payment-service không khớp điều đã ghi: tiền có thể đã đi sai hướng),
   *   2. số tiền liên quan lớn hơn (bước cấp buổi: giá hợp đồng / số buổi của nó; việc kết thúc: giá),
   *   3. nhiều lần thử thất bại hơn, 4. chờ lâu hơn.
   * Dòng orphan cuối (ENDED_UNSETTLED:CONTRACT_MISSING / :NO_PAYMENT, không nợ gì) không phải "cần chú ý", bất kể số lần thử. Ứng viên được đọc cũ nhất trước (có giới hạn) rồi xếp hạng trong bộ nhớ.
   */
  findNeedingAttention: async (minAttempts: number, limit = 200, opts: { stuckProcessingBefore?: Date } = {}) => {
    const candidates = await prisma.sessionSettlement.findMany({
      where: {
        status: { not: SessionSettlementStatus.SETTLED },
        AND: [{ OR: [{ lastError: null }, { AND: ORPHAN_MARKER_PREFIXES.map((p) => ({ NOT: { lastError: { startsWith: p } } })) }] }],
        OR: [
          { status: { in: [SessionSettlementStatus.NEEDS_HUMAN, SessionSettlementStatus.CONFLICT, SessionSettlementStatus.UNCONFIRMED] } },
          { attempts: { gte: minAttempts } },
          // Dòng mà một bên chạy đã claim và không bao giờ xong (chỉ báo cáo admin truyền cờ này; các đường thử lại thì không).
          ...(opts.stuckProcessingBefore
            ? [{ status: SessionSettlementStatus.PROCESSING, updatedAt: { lt: opts.stuckProcessingBefore } } as Prisma.SessionSettlementWhereInput]
            : []),
        ],
      },
      orderBy: { updatedAt: "asc" },
      take: Math.max(limit, ATTENTION_CANDIDATES),
    });
    if (candidates.length === 0) return [];
    const contracts = await prisma.contract.findMany({
      where: { id: { in: [...new Set(candidates.map((c) => c.contractId))] } },
      select: { id: true, price: true, totalSessions: true },
    });
    const byId = new Map(contracts.map((c) => [c.id, c]));
    const ranked = candidates.map((row) => {
      const c = byId.get(row.contractId);
      const price = c?.price != null ? Number(c.price) : 0;
      const amountAtStake =
        row.kind === SessionSettlementKind.CONTRACT_TERMINATION ? price : c && c.totalSessions > 0 ? Math.round(price / c.totalSessions) : 0;
      return { ...row, amountAtStake, isConflict: row.status === SessionSettlementStatus.CONFLICT };
    });
    ranked.sort(
      (a, b) =>
        Number(b.isConflict) - Number(a.isConflict) ||
        b.amountAtStake - a.amountAtStake ||
        b.attempts - a.attempts ||
        a.updatedAt.getTime() - b.updatedAt.getTime(),
    );
    return ranked.slice(0, limit);
  },
};
