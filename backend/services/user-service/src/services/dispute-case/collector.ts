import { Prisma } from "../../generated/prisma";
import { contentHashOf } from "./canonical";
import { defaultExternalSources, externalEvidenceDrafts, legacyUnavailableDrafts, type ExternalSources } from "./external-evidence";

/**
 * Thu thập bằng chứng CHỈ ĐỌC từ DB của user-service (giai đoạn tiếp nhận hồ sơ). Không ghi gì, không gọi service khác. Các nguồn liên service (chat call_sessions, check-in PT ở gym, check-in gym)
 * được ghi là các dòng UNAVAILABLE nói nguồn chưa được tích hợp: không bao giờ đọc và không bao giờ đoán.
 *
 * Dữ liệu cá nhân KHÔNG đưa vào payload: audit_logs.ip_address / user_agent và pt_terms_acceptances.ip_address / user_agent (lưu 12 tháng, chỉ cho công cụ admin).
 */
export type Db = Prisma.TransactionClient;

export interface EvidenceDraft {
  provenanceType: "SERVER_OBSERVED" | "TECH_GAP" | "NOT_APPLICABLE" | "USER_REPORTED_STORED" | "DERIVED" | "SELF_REPORTED_SERVER_RECORDED" | "STAFF_ATTESTED_SERVER_RECORDED";
  /** where it was read from, e.g. "user-service.sessions" */
  source: string;
  /** the slot inside that source; (source, subject) is what recollect matches on */
  subject: string;
  eventAt: Date | null;
  captureStatus: "OK" | "UNAVAILABLE" | "NOT_APPLICABLE";
  sensitivity: "NORMAL" | "SENSITIVE" | "RESTRICTED";
  /** các dòng hệ thống thu thập là NOT_APPLICABLE; bài nộp của Client/PT là CLIENT_CLAIMED_UNVERIFIED (đặt bởi submitEvidence) */
  verificationStatus?: "CLIENT_CLAIMED_UNVERIFIED" | "SERVER_VERIFIED" | "NOT_APPLICABLE";
  payload: Record<string, unknown>;
}

export interface StatementDraft {
  partyRole: "CLIENT" | "PT";
  authorUserId: string;
  text: string;
}

export interface CollectedSession {
  session: {
    id: string;
    contractId: string;
    clientUserId: string;
    ptUserId: string;
    status: string;
    disputeType: string | null;
  };
  evidence: EvidenceDraft[];
  statements: StatementDraft[];
}

const NULL_NOT_ABSENCE = "NULL không phải bằng chứng vắng mặt";

/**
 * Các lời gọi sang service KHÁC (chat, gym) thực hiện KHÔNG trong transaction, để không giữ khoá dòng hồ sơ trong lúc chờ mạng. Kết quả được đưa cho {@link collectSources} làm `prefetched`.
 * Trả null khi buổi không tồn tại. Mọi lỗi là một bản nháp UNAVAILABLE (externalEvidenceDrafts không bao giờ ném lỗi); khi không cấu hình nguồn ngoài thì là các chỗ giữ chỗ của giai đoạn 1.
 */
export async function collectExternal(db: Db, sessionId: string, external: ExternalSources | null | undefined = defaultExternalSources()): Promise<EvidenceDraft[] | null> {
  const session = await db.session.findUnique({ where: { id: sessionId }, include: { contract: true } });
  if (!session) return null;
  return externalDraftsFor(session, external);
}

function externalDraftsFor(session: any, external: ExternalSources | null | undefined): Promise<EvidenceDraft[]> | EvidenceDraft[] {
  return external
    ? externalEvidenceDrafts(
        {
          id: session.id,
          sessionMode: session.sessionMode,
          ptUserId: session.ptUserId,
          scheduledStartAt: session.scheduledStartAt,
          scheduledEndAt: session.scheduledEndAt,
          contractGymId: session.contract.gymId ?? null,
          contractGymMembershipId: session.contract.gymMembershipId ?? null,
        },
        external,
      )
    : legacyUnavailableDrafts();
}

/**
 * Đọc mọi nguồn cho một buổi. Trả null khi buổi không tồn tại. `prefetched` = các bản nháp liên service đã được {@link collectExternal} đọc (khi đó không gọi mạng ở đây; dùng trong transaction).
 */
export async function collectSources(
  db: Db,
  sessionId: string,
  external: ExternalSources | null | undefined = defaultExternalSources(),
  prefetched?: EvidenceDraft[] | null,
): Promise<CollectedSession | null> {
  const session = await db.session.findUnique({ where: { id: sessionId }, include: { contract: true } });
  if (!session) return null;
  const contract = session.contract;
  const src = (table: string) => `user-service.${table}`;
  const evidence: EvidenceDraft[] = [];

  evidence.push({
    provenanceType: "SERVER_OBSERVED",
    source: src("sessions"),
    subject: "SESSION_ROW",
    eventAt: session.disputedAt,
    captureStatus: "OK",
    sensitivity: "NORMAL",
    payload: {
      id: session.id,
      contractId: session.contractId,
      status: session.status,
      sessionMode: session.sessionMode,
      scheduledStartAt: session.scheduledStartAt,
      scheduledEndAt: session.scheduledEndAt,
      disputeType: session.disputeType,
      disputedAt: session.disputedAt,
      completedAt: session.completedAt,
      sessionDeducted: session.sessionDeducted,
      ptAtFault: session.ptAtFault,
      clientConfirmDeadline: session.clientConfirmDeadline,
      autoConfirmed: session.autoConfirmed,
      cancelledBy: session.cancelledBy,
      resolvedBy: session.resolvedBy,
      resolvedAt: session.resolvedAt,
    },
  });

  // Mốc giờ vào phòng: NULL nghĩa là "không ghi nhận", KHÔNG BAO GIỜ là "vắng mặt". Buổi OFFLINE không có phòng.
  const offline = session.sessionMode === "OFFLINE";
  for (const [subject, value] of [
    ["ROOM_PT_JOINED_AT", session.roomPtJoinedAt],
    ["ROOM_CLIENT_JOINED_AT", session.roomClientJoinedAt],
  ] as const) {
    if (offline) {
      evidence.push({
        provenanceType: "NOT_APPLICABLE",
        source: src("sessions"),
        subject,
        eventAt: null,
        captureStatus: "NOT_APPLICABLE",
        sensitivity: "NORMAL",
        payload: { value: null, note: "Buổi tập trực tiếp (OFFLINE) không có phòng trực tuyến" },
      });
    } else {
      evidence.push({
        provenanceType: "SERVER_OBSERVED",
        source: src("sessions"),
        subject,
        eventAt: value,
        captureStatus: "OK",
        sensitivity: "NORMAL",
        payload: value ? { value } : { value: null, note: NULL_NOT_ABSENCE },
      });
    }
  }

  evidence.push({
    provenanceType: "SERVER_OBSERVED",
    source: src("contracts"),
    subject: "CONTRACT_SNAPSHOT",
    eventAt: null,
    captureStatus: "OK",
    sensitivity: "NORMAL",
    payload: {
      id: contract.id,
      status: contract.status,
      packageType: contract.packageType,
      packageName: contract.packageName,
      sessionMode: contract.sessionMode,
      price: contract.price,
      totalSessions: contract.totalSessions,
      usedSessions: contract.usedSessions,
      compensatedSessions: contract.compensatedSessions,
      extraSessions: contract.extraSessions,
      sessionDurationMinutes: contract.sessionDurationMinutes,
      startDate: contract.startDate,
      endDate: contract.endDate,
      terminationReason: contract.terminationReason,
      terminatedAt: contract.terminatedAt,
    },
  });
  // Phần chia doanh thu và holdback là phần tài chính của snapshot: dành cho điều tra viên, không bao giờ cho một bên.
  evidence.push({
    provenanceType: "SERVER_OBSERVED",
    source: src("contracts"),
    subject: "CONTRACT_FINANCIAL_SNAPSHOT",
    eventAt: null,
    captureStatus: "OK",
    sensitivity: "SENSITIVE",
    payload: {
      id: contract.id,
      pricePerSession: contract.pricePerSession,
      platformRate: contract.platformRate,
      ptRate: contract.ptRate,
      gymRate: contract.gymRate,
      ptHoldbackRate: contract.ptHoldbackRate,
      ptHoldbackPolicyVersion: contract.ptHoldbackPolicyVersion,
      holdbackReleasedAt: contract.holdbackReleasedAt,
      releasedToPt: contract.releasedToPt,
      releasedToGym: contract.releasedToGym,
      releasedToPlatform: contract.releasedToPlatform,
    },
  });

  const acceptances = await db.ptTermsAcceptance.findMany({ where: { userId: session.ptUserId }, orderBy: [{ version: "asc" }] });
  evidence.push({
    provenanceType: "SERVER_OBSERVED",
    source: src("pt_terms_acceptances"),
    subject: "PT_TERMS_ACCEPTANCES",
    eventAt: null,
    captureStatus: "OK",
    sensitivity: "NORMAL",
    payload: { ptUserId: session.ptUserId, rows: acceptances.map((a) => ({ id: a.id, version: a.version, source: a.source, acceptedAt: a.acceptedAt })) },
  });

  const reschedules = await db.sessionRescheduleRequest.findMany({ where: { sessionId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  evidence.push({
    provenanceType: "SERVER_OBSERVED",
    source: src("session_reschedule_requests"),
    subject: "RESCHEDULE_REQUESTS",
    eventAt: null,
    captureStatus: "OK",
    sensitivity: "NORMAL",
    payload: {
      rows: reschedules.map((r) => ({
        id: r.id,
        requestedBy: r.requestedBy,
        originalStartAt: r.originalStartAt,
        originalEndAt: r.originalEndAt,
        proposedStartAt: r.proposedStartAt,
        proposedEndAt: r.proposedEndAt,
        reason: r.reason,
        status: r.status,
        respondedAt: r.respondedAt,
        createdAt: r.createdAt,
      })),
    },
  });

  for (const [entityType, entityId] of [
    ["SESSION", session.id],
    ["CONTRACT", session.contractId],
  ] as const) {
    const rows = await db.auditLog.findMany({ where: { entityType, entityId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: 500 });
    evidence.push({
      provenanceType: "SERVER_OBSERVED",
      source: src("audit_logs"),
      subject: `AUDIT_LOG:${entityType}`,
      eventAt: null,
      captureStatus: "OK",
      sensitivity: "SENSITIVE",
      payload: {
        entityType,
        entityId,
        // ip_address / user_agent are deliberately NOT copied (personal data on a retention clock)
        rows: rows.map((a) => ({ id: a.id, actorUserId: a.actorUserId, action: a.action, metadata: a.metadata, createdAt: a.createdAt })),
      },
    });
  }

  // Chỉ các trường ổn định: attempts / next_attempt_at / last_error đổi ở mỗi lần thử lại và sẽ làm mọi lần thu thập lại bị coi là "có thay đổi".
  const settlements = await db.sessionSettlement.findMany({ where: { sessionId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  evidence.push({
    provenanceType: "SERVER_OBSERVED",
    source: src("session_settlements"),
    subject: "SETTLEMENTS",
    eventAt: null,
    captureStatus: "OK",
    sensitivity: "SENSITIVE",
    payload: {
      rows: settlements.map((s) => ({
        id: s.id,
        kind: s.kind,
        idempotencyKey: s.idempotencyKey,
        reason: s.reason,
        status: s.status,
        createdAt: s.createdAt,
        settledAt: s.settledAt,
      })),
    },
  });

  // Các nguồn nằm ở service khác. Chỉ đọc, mỗi nguồn một lời gọi có giới hạn, mọi lỗi là UNAVAILABLE (không bao giờ 0 / false); khi không cấu hình nguồn ngoài (null) thì giữ chỗ giữ chỗ của giai đoạn 1.
  evidence.push(...(prefetched ?? (await externalDraftsFor(session, external))));

  // Hai trường văn bản tự do cũ trở thành lời khai v1 (tác giả biết từ buổi, lời lẽ là của chính bên đó).
  const statements: StatementDraft[] = [];
  if (session.disputeReason && session.disputeReason.trim()) {
    statements.push({ partyRole: "CLIENT", authorUserId: session.clientUserId, text: session.disputeReason.trim() });
  }
  if (session.ptNotes && session.ptNotes.trim()) {
    statements.push({ partyRole: "PT", authorUserId: session.ptUserId, text: session.ptNotes.trim() });
  }

  return {
    session: {
      id: session.id,
      contractId: session.contractId,
      clientUserId: session.clientUserId,
      ptUserId: session.ptUserId,
      status: session.status,
      disputeType: session.disputeType,
    },
    evidence,
    statements,
  };
}

/** Dạng lưu của một bản nháp (thứ được băm): payload sau một vòng JSON, đúng như jsonb trả về. */
export function draftHash(d: EvidenceDraft): string {
  return contentHashOf(d.payload);
}

/**
 * Các trường của một slot hợp đồng đang sống mà đổi bất cứ khi nào một buổi KHÁC của cùng hợp đồng được tất toán (bộ đếm hạn mức, tiền đã giải ngân). Chúng không phải thứ một quyết định về buổi NÀY dựa vào
 * (tỷ lệ, giá, hình thức, trạng thái và ngày mới là), và việc sửa hạn mức kiểm lại bộ đếm sống dưới khoá khi áp dụng. Nếu để trong phép so sánh "cũ", mọi hồ sơ trên hợp đồng có hồ sơ khác đã thực thi trong lúc đó
 * đều dính EVIDENCE_CHANGED với danh sách changedIds rỗng. Các dòng đã lưu KHÔNG bị đổi: chỉ phép so sánh "nguồn sống còn giống thứ đã lưu không?" bỏ qua chúng.
 */
export const VOLATILE_LIVE_FIELDS: Readonly<Record<string, readonly string[]>> = {
  "user-service.contracts#CONTRACT_SNAPSHOT": ["usedSessions", "compensatedSessions", "extraSessions"],
  "user-service.contracts#CONTRACT_FINANCIAL_SNAPSHOT": ["releasedToPt", "releasedToGym", "releasedToPlatform", "holdbackReleasedAt"],
};

/** Hash payload của một slot để so sánh độ cũ: các trường hay đổi của slot đó (nếu có) bị bỏ trước. */
export function stableSlotHash(source: string, subject: string, payload: unknown): string {
  const volatile = VOLATILE_LIVE_FIELDS[`${source}#${subject}`];
  if (!volatile || payload === null || typeof payload !== "object" || Array.isArray(payload)) return contentHashOf(payload);
  const copy: Record<string, unknown> = { ...(payload as Record<string, unknown>) };
  for (const k of volatile) delete copy[k];
  return contentHashOf(copy);
}
