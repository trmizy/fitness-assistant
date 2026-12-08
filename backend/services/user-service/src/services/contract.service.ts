// Vòng đời hợp đồng PT-client: yêu cầu, chấp nhận, thanh toán, huỷ, hoàn thành, hết hạn. Giá và số buổi luôn lấy từ gói dịch vụ của PT, không lấy từ request.
// Tiền thật nằm ở payment-service; file này chỉ chuyển trạng thái và gọi sang đó.
import fs from "fs";
import path from "path";
import { randomUUID } from "crypto";
import { logger } from "@gym-coach/shared";
import {
  AuditEntityType,
  ContractStatus,
  ContractSource,
  PackageType,
  SessionMode,
  Prisma,
} from "../generated/prisma";
import { contractRepository } from "../repositories/contract.repository";
import { sessionRepository } from "../repositories/session.repository";
import { paymentClient } from "../clients/payment.client";
import { gymClient, GymServiceUnavailableError } from "../clients/gym.client";
import { authServiceClient, AuthServiceUnavailableError } from "../clients/auth-service.client";
import { profileRepository, prisma } from "../repositories/profile.repository";
import { enrichProfilesWithAuthNames, signOtherUserPhotosInMap } from "./profile.service";
import { notificationService } from "./notification.service";
import { connectContractPartiesInChat } from "./chat-connect.service";
import { generateContractPdf, type ContractPdfData } from "./contractPdf.service";
import { isS3Ref, keyFromS3Ref, privateObjectExists } from "./s3-upload.service";
import { ptServicePackageRepository, type LockedPackageRow } from "../repositories/pt_service_package.repository";
import { clientReviewRepository } from "../repositories/clientReview.repository";
import { availabilityService } from "./availability.service";
import { auditService, SYSTEM_ACTOR } from "./audit.service";
import { completeContractRecordingEnding, recordTerminationAttemptFailed, releaseHoldbackMoney, terminateContractMoney } from "./contract-payout.service";
import { resolvePtHoldbackRate } from "./pt-holdback-rate";
import { ptTermsService } from "./pt-terms.service";
import { PT_TERMS_VERSION } from "./pt-terms";
import { assertClientMayRequestGymContract, assertGymContractStillCovered, hasFixedDuration, GYM_CONTRACT_REQUIRES_FIXED_DURATION } from "./contract-gym-membership.service";
import { toPublicPtPackageDto } from "./pt-public-dto";
import { fetchContractGymInfo } from "../clients/gym-summary.client";
import { clientAvatarOf, toPtVisibleClientProfile } from "./contract-dto";
import { recordClientCompatEvent } from "./client-compat.service";
import {
  INDEPENDENT_VENUE_ACK_REQUIRED,
  INDEPENDENT_VENUE_ACK_REQUIRED_MESSAGE,
  INDEPENDENT_VENUE_AUDIT_ACTION,
  INDEPENDENT_VENUE_CONSENT_VERSION,
  INDEPENDENT_VENUE_LEGACY_AUDIT_ACTION,
  hasVenueConsentCapability,
  independentVenueAuditMetadata,
  isIndependentVenue,
  legacyVenueGraceActive,
} from "./independent-venue-consent";
import { deriveForCompletedContract } from "./client-journey-derivation.service";
import { assertAllNotSynthetic, assertNotSynthetic, isSynthetic, originOf } from "./synthetic-guard.util";
import {
  activeRestrictedContractIds,
  activeRestrictedPtUserIds,
  assertPtAcceptsNewBusiness,
  assertPtMayAct,
  assertPtMayActOnContract,
  getActiveRestriction,
  getBlockingRestriction,
  getEffectiveContractStatuses,
  isContractRestricted,
} from "./pt-restriction.service";

function err(message: string, status: number) {
  return Object.assign(new Error(message), { status });
}

/** 422: PT đã tắt chế độ nhận khách mới. */
export const PT_NOT_ACCEPTING_CLIENTS = "PT_NOT_ACCEPTING_CLIENTS";
/** 400: yêu cầu hợp đồng gắn phòng gym nhưng PT không có thoả thuận còn hiệu lực với thương hiệu của gym (chưa có, hoặc đang bị chấm dứt). */
export const GYM_AGREEMENT_NOT_ACTIVE = "GYM_AGREEMENT_NOT_ACTIVE";
type VenueConsent = "NOT_REQUIRED" | "ACKNOWLEDGED" | "LEGACY_GRACE";

/**
 * Từ chối yêu cầu offline/hybrid không có gym Gymini nếu client chưa xác nhận cảnh báo về địa điểm tập bên ngoài.
 * Giai đoạn nới cho app cũ (xem independent-venue-consent.ts): request từ app chưa có bước xác nhận (không có header
 * X-Gymini-Venue-Consent, thiếu cờ) vẫn được nhận khi còn bật chế độ nới. Chỉ route HTTP truyền `ctx`;
 * đường của agent không bao giờ truyền nên không được nới.
 */
async function assertIndependentVenueAcknowledged(
  sessionMode: string,
  data: { gymId?: string; acknowledgedIndependentVenue?: boolean },
  clientUserId: string,
  ctx?: { clientHeader?: string | null; venueConsentHeader?: string | string[] | null },
): Promise<VenueConsent> {
  if (!isIndependentVenue(sessionMode, data.gymId)) return "NOT_REQUIRED";
  if (data.acknowledgedIndependentVenue === true) return "ACKNOWLEDGED";
  const clientHeader = ctx?.clientHeader ?? null;
  const flagMissing = data.acknowledgedIndependentVenue === undefined || data.acknowledgedIndependentVenue === null;
  if (ctx && flagMissing && !hasVenueConsentCapability(ctx.venueConsentHeader) && legacyVenueGraceActive()) return "LEGACY_GRACE";
  await recordClientCompatEvent({
    route: "POST /contracts/request",
    actorUserId: clientUserId,
    clientHeader,
    outcome: "INDEPENDENT_VENUE_ACK_MISSING",
  });
  throw codedError(INDEPENDENT_VENUE_ACK_REQUIRED_MESSAGE, 409, INDEPENDENT_VENUE_ACK_REQUIRED);
}

function codedError(message: string, status: number, code: string) {
  return Object.assign(new Error(message), { status, code });
}

/** Client chỉ được có tối đa chừng này PT KHÁC NHAU cùng lúc với hợp đồng gói buổi hoặc yêu cầu còn sống (chưa ở trạng thái cuối).
 *  Đang chờ duyệt / chờ ký / chờ thanh toán cũng tính như ACTIVE; đơn marketplace thì không. */
export const MAX_LIVE_PTS_PER_CLIENT = 2;
/** 409: client đã có hợp đồng/yêu cầu còn sống với MAX_LIVE_PTS_PER_CLIENT PT khác. */
export const CLIENT_PT_LIMIT_REACHED = "CLIENT_PT_LIMIT_REACHED";
function clientPtLimitError() {
  return codedError(
    `Bạn đang có hợp đồng hoặc yêu cầu hợp đồng với ${MAX_LIVE_PTS_PER_CLIENT} huấn luyện viên. Mỗi học viên chỉ tập cùng lúc tối đa ${MAX_LIVE_PTS_PER_CLIENT} huấn luyện viên — hãy kết thúc hoặc hủy một hợp đồng trước khi đăng ký thêm.`,
    409,
    CLIENT_PT_LIMIT_REACHED,
  );
}

/** Mã máy đọc được của câu trả lời 409 ở activate-after-payment khi hợp đồng không thể kích hoạt bằng khoản thanh toán vừa tới.
 * payment-service khớp theo mã này để hoàn tiền cho client; hai bên phải đồng bộ với nhau (payment-service reconciliation.service.ts). */
export const CONTRACT_NOT_ACTIVATABLE = "CONTRACT_NOT_ACTIVATABLE";

/** Số buổi PT vắng mặt đã xác nhận trên một hợp đồng thì client có quyền tự chấm dứt và được hoàn tiền đầy đủ
 * (lý do PT_REPEATED_NO_SHOW, được ép trong terminate() của contract.controller.ts). */
export const PT_REPEATED_NO_SHOW_THRESHOLD = 3;

/** Hạn thanh toán: một hợp đồng phải được trả trong vòng bao nhiêu giờ kể từ lúc nó VÀO
 * PENDING_PAYMENT. Quá hạn mà chưa trả thì contract-expiry-sweep tự huỷ (và `pay` từ chối từ
 * lúc quá hạn, không đợi sweep). Cấu hình qua env, mặc định 12 giờ. */
export const CONTRACT_PAYMENT_DEADLINE_HOURS = (() => {
  const n = Number(process.env.CONTRACT_PAYMENT_DEADLINE_HOURS ?? 12);
  return Number.isFinite(n) && n > 0 ? n : 12;
})();

/** Thời gian (phút) mà một checkout cổng thanh toán đã khởi tạo vẫn có thể được hoàn tất. `pay`
 * đẩy `paymentDueAt` tới ít nhất `now + giá trị này` để sweep không huỷ hợp đồng khi học viên còn
 * đang ở trang ngân hàng (tiền về sau khi hợp đồng đã CANCELLED = đã trả mà bị huỷ). Phải >= hạn
 * checkout dài nhất của các cổng trong payment-service + độ trễ webhook/polling (5 phút).
 * VNPay đặt vnp_ExpireDate = +15 phút; ZaloPay/PayOS/MoMo không truyền hạn nên dùng mặc định của
 * cổng (không đọc được từ code). Mặc định 60 phút, cấu hình qua env. */
export const CONTRACT_PAYMENT_CHECKOUT_GRACE_MINUTES = (() => {
  const n = Number(process.env.CONTRACT_PAYMENT_CHECKOUT_GRACE_MINUTES ?? 60);
  return Number.isFinite(n) && n > 0 ? n : 60;
})();

/** Hạn thanh toán của một hợp đồng chỉ được gia hạn TỐI ĐA MỘT LẦN bởi checkout (một lần +60 phút cho mỗi hợp đồng).
 * Mặc định BẬT. Chỉ khi đặt rõ `false` (CHECKOUT_EXTENSION_ONCE=false, bỏ khoảng trắng, không phân biệt hoa thường) mới tắt: đây là công tắc khẩn cấp
 * để quay về kiểu gia hạn không giới hạn cũ, và mỗi lần dùng đều có cảnh báo. Đọc lại ở mỗi lần gọi để test và vận hành đổi được. */
export function checkoutExtensionOnce(): boolean {
  return (process.env.CHECKOUT_EXTENSION_ONCE ?? "").trim().toLowerCase() !== "false";
}

/** Giá trị `paymentDueAt` cho một hợp đồng vừa vào PENDING_PAYMENT lúc `from`. Mọi đường đi vào
 * PENDING_PAYMENT (PT chấp nhận, admin chuyển thẳng sang chờ thanh toán) phải đặt cột này. */
export function computePaymentDueAt(from: Date = new Date()): Date {
  return new Date(from.getTime() + CONTRACT_PAYMENT_DEADLINE_HOURS * 60 * 60 * 1000);
}

/** Lỗi mang mã máy đọc được (`code`) — controller chuyển `code` ra response. */
function codedErr(message: string, status: number, code: string) {
  return Object.assign(err(message, status), { code });
}

/**
 * Cổng điều khoản DUY NHẤT khi nhận hợp đồng MỚI: PT của yêu cầu PENDING_REVIEW phải đã xác nhận điều khoản PT HIỆN HÀNH.
 * Dùng bởi acceptContract (PT) VÀ bởi đường admin "ép sang PENDING_PAYMENT" trong updateStatus: admin ép được hợp đồng đi tiếp nhưng không bao giờ
 * đồng ý điều khoản thay PT, nên đường đó hỏi cùng một câu về PT của hợp đồng (không phải về admin).
 * Hợp đồng đã qua PENDING_REVIEW là đã chấp nhận (theo điều khoản thời điểm đó) nên không hỏi lại.
 * Từ chối bằng 409 PT_TERMS_NOT_ACCEPTED và không ghi gì.
 */
async function assertPtTermsForNewContract(contract: { ptUserId: string; status: ContractStatus }): Promise<void> {
  if (contract.status !== ContractStatus.PENDING_REVIEW) return;
  await ptTermsService.assertAcceptedCurrent(contract.ptUserId);
}

export const GYM_NOT_ACCEPTING_CONTRACTS = "GYM_NOT_ACCEPTING_CONTRACTS";
export const GYM_TERMS_CHANGED = "GYM_TERMS_CHANGED";
export const PAYMENT_DEADLINE_PASSED = "PAYMENT_DEADLINE_PASSED";

/**
 * Hợp đồng gắn phòng gym: hỏi lại gym-service xem thoả thuận PT–gym còn dùng được cho hợp đồng
 * MỚI không. `requestContract` chỉ hỏi một lần lúc tạo yêu cầu; trong lúc chờ PT chấp nhận /
 * khách thanh toán, gym có thể bị đóng / ngừng hoạt động hoặc thoả thuận bắt đầu bị chấm dứt.
 * Chỉ hợp đồng ĐÃ TRẢ TIỀN mới là cam kết đã có — hợp đồng chưa trả vẫn là "mới".
 *
 *  - gym-service không với tới được → 503 (không bao giờ coi "không kiểm tra được" là hợp lệ
 *    hay không hợp lệ).
 *  - không còn thoả thuận → 409 GYM_NOT_ACCEPTING_CONTRACTS, hợp đồng giữ nguyên trạng thái.
 *  - còn thoả thuận nhưng 3 tỷ lệ khác bản đã chụp vào hợp đồng → 409 GYM_TERMS_CHANGED; không
 *    bao giờ ghi đè tỷ lệ của hợp đồng, không bao giờ đi tiếp với tỷ lệ lệch.
 * Hợp đồng không có gymId: không gọi gym-service.
 */
export async function assertGymStillAcceptsContract(contract: {
  gymId: string | null;
  ptUserId: string;
  platformRate: Prisma.Decimal | string;
  ptRate: Prisma.Decimal | string;
  gymRate: Prisma.Decimal | string;
}): Promise<void> {
  if (!contract.gymId) return;
  let collab;
  try {
    collab = await gymClient.getActiveCollaboration(contract.gymId, contract.ptUserId);
  } catch (e) {
    if (e instanceof GymServiceUnavailableError) {
      throw err(
        "Không thể xác nhận thoả thuận hợp tác với phòng gym lúc này, vui lòng thử lại",
        503,
      );
    }
    throw e;
  }
  if (!collab) {
    throw codedErr(
      "Phòng gym này hiện không còn nhận hợp đồng PT mới. Vui lòng chọn phòng gym khác hoặc hình thức tập khác.",
      409,
      GYM_NOT_ACCEPTING_CONTRACTS,
    );
  }
  // So sánh dạng số thập phân, không so chuỗi ("0.5" bằng "0.5000").
  const same =
    new Prisma.Decimal(collab.platformRate).equals(contract.platformRate) &&
    new Prisma.Decimal(collab.ptRate).equals(contract.ptRate) &&
    new Prisma.Decimal(collab.gymRate).equals(contract.gymRate);
  if (!same) {
    throw codedErr(
      "Điều khoản hợp tác giữa PT và phòng gym đã thay đổi kể từ lúc yêu cầu được tạo. Vui lòng huỷ yêu cầu này và tạo yêu cầu mới.",
      409,
      GYM_TERMS_CHANGED,
    );
  }
}

/**
 * Công thức chung DUY NHẤT cho "hợp đồng còn nợ bao nhiêu buổi". `totalSessions` (số buổi đã mua) không đổi sau khi chốt;
 * `usedSessions` là số buổi client thật sự tập (hoặc bị tính tiền vì huỷ muộn); `compensatedSessions` là số buổi PT vắng mặt mà client
 * đã được đền bằng tiền. Mọi nơi gọi (kiểm tra hoàn thành bên dưới, cổng hạn mức đặt lịch trong booking.service.ts) phải đi qua hàm này
 * thay vì tự tính lại, để khi mô hình dữ liệu đổi thì chỉ phải sửa phép tính ở một chỗ.
 */
export interface SessionAccounting {
  totalSessions: number;
  usedSessions: number;
  compensatedSessions: number;
}

export function getRemainingEntitlements(contract: SessionAccounting): number {
  const consumed = contract.usedSessions + contract.compensatedSessions;
  return Math.max(0, contract.totalSessions - consumed);
}

/** Các phụ thuộc của {@link contractService.checkAndCompleteContract}, cho phép tiêm vào để test việc hoàn thành tự nhiên
 * có tất toán tiền mà không cần DB hay HTTP (cùng mẫu `QuotaDeps` trong booking.service.ts). */
export interface CompleteContractDeps {
  findById: (id: string) => Promise<
    ({ id: string; status: ContractStatus } & SessionAccounting) | null
  >;
  updateStatus: (id: string, status: ContractStatus, extra: { completedAt: Date }) => Promise<unknown>;
  settleMoney: (id: string, reason: "COMPLETED") => Promise<unknown>;
  /** docs/adr-client-journey-attribution.md — best-effort, injectable the
   * same way settleMoney is so this function's own tests can stay DB-free
   * (see contract-natural-completion-settles-money.test.ts's own "no DB,
   * no HTTP" design note above). */
  deriveClientJourney: (id: string) => Promise<unknown>;
}

const defaultCompleteContractDeps: CompleteContractDeps = {
  findById: (id) => contractRepository.findById(id),
  // Chỉ hợp đồng ACTIVE mới được chuyển sang hoàn thành (ghi có điều kiện). Hợp đồng đã kết thúc bằng cách khác giữa lúc đọc và lúc ghi
  // (client huỷ, hết hạn, bị cấm) KHÔNG bị ghi đè thành COMPLETED (null = thua cuộc đua; checkAndCompleteContract dừng lại).
  // Ý định CONTRACT_TERMINATION được ghi trong CÙNG transaction với việc đổi trạng thái, nên sập ngay sau "COMPLETED" không còn để lại
  // hợp đồng đã hoàn thành mà sweep tất toán không biết tới. (`status` ở đây luôn là COMPLETED.)
  updateStatus: (id, _status, extra) => completeContractRecordingEnding(id, extra),
  deriveClientJourney: (id) => deriveForCompletedContract(id),
  // Phải theo dõi: tới lúc chạy đây updateStatus đã chốt hợp đồng thành COMPLETED, không còn endpoint nào theo trạng thái để thử lại
  // việc tất toán thất bại, nên sweep là đường duy nhất còn lại. Dòng ý định CONTRACT_TERMINATION đã được ghi cùng trạng thái;
  // bước kết thúc ở đây mang nó đi tiếp và tất toán khi payment-service xác nhận. recordTerminationAttemptFailed giữ lại như một lớp
  // upsert dự phòng cho hợp đồng chưa có dòng nào (với dòng đã có thì không làm gì) để sweep vẫn tìm thấy nếu bước kết thúc chết trước khi kịp đọc dòng đó.
  settleMoney: async (id, reason) => {
    try {
      return await terminateContractMoney(id, reason);
    } catch (e) {
      await recordTerminationAttemptFailed(id, reason, (e as Error).message).catch(() => undefined);
      throw e;
    }
  },
};

/**
 * 409 PACKAGE_CHANGED: gói client đang xem không phải gói mà server sẽ bán. Kèm gói HIỆN TẠI (dạng công khai, có version)
 * để UI hiện điều khoản mới và để người dùng quyết định lại.
 */
function packageChangedError(current: LockedPackageRow | NonNullable<Awaited<ReturnType<typeof ptServicePackageRepository.findById>>>) {
  return Object.assign(new Error("Gói dịch vụ đã thay đổi. Hãy xem lại giá và nội dung mới trước khi tiếp tục."), {
    status: 409,
    code: "PACKAGE_CHANGED",
    package: toPublicPtPackageDto(current),
  });
}

/** Phần của PTServicePackage mà hợp đồng sao chép. */
export interface SnapshotSource {
  id: string;
  name: string;
  sessionCount: number;
  price: Prisma.Decimal | number | string;
  sessionMode: SessionMode;
  sessionDurationMinutes: number;
  /** Hạn dùng của gói, tính theo ngày: null = không hết hạn, giống trường cùng tên của gói. */
  validityDays?: number | null;
}

export interface PackageSnapshot {
  packageId: string;
  packageName: string;
  packageSourceName: string;
  totalSessions: number;
  price: number;
  sessionMode: SessionMode;
  sessionDurationMinutes: number;
  validityDays: number | null;
}

/**
 * Sao chép điều khoản thương mại của gói vào hợp đồng.
 *
 * Chỉ nhận DUY NHẤT gói. Đó là thuộc tính bảo mật chứ không phải sở thích viết code: body request của client là nơi những giá trị này
 * tuyệt đối không được lấy, vì ai tự đặt được `price` thì mua gói mười buổi với giá một đồng. Để request ra khỏi chữ ký của hàm
 * này thì về sau không ai sửa code mà vô tình bắt đầu tin nó.
 *
 * Đây là bản SAO, không phải tham chiếu: PT có thể đổi giá hoặc lưu trữ gói ngày mai, hợp đồng đã chốt không bị ảnh hưởng
 * (cùng quy tắc với phần chia doanh thu, docs/money-flow.md §12).
 *
 * `price` được ép về number của JS vì repository hợp đồng nhận kiểu đó. An toàn có lý do chứ không phải may mắn: cột là Decimal(14,2) nên
 * giá trị lớn nhất là 10^12 với hai chữ số thập phân, tức 10^14 đơn vị nhỏ, nằm gọn trong số nguyên 2^53 mà double biểu diễn chính xác.
 * Tính toán tiền vẫn thuộc về payment-service, dùng Decimal; ở đây chỉ chép nguyên văn, không tính.
 */
export function buildPackageSnapshot(pkg: SnapshotSource): PackageSnapshot {
  return {
    packageId: pkg.id,
    packageName: pkg.name,
    packageSourceName: pkg.name,
    totalSessions: pkg.sessionCount,
    price: Number(pkg.price),
    sessionMode: pkg.sessionMode,
    sessionDurationMinutes: pkg.sessionDurationMinutes,
    validityDays: pkg.validityDays ?? null,
  };
}

/**
 * Ghi lại việc hợp đồng đổi trạng thái, kèm trạng thái cũ.
 *
 * Phần "từ trạng thái nào" mới làm dòng audit có ích: chỉ ghi "đã huỷ" thì không biết client bỏ một hợp đồng đã trả tiền
 * hay từ chối một hợp đồng còn chờ ký, hai tranh chấp rất khác nhau.
 */
async function auditContractStatus(
  actorUserId: string,
  contractId: string,
  from: ContractStatus,
  to: ContractStatus,
  extra?: Record<string, unknown>,
): Promise<void> {
  await auditService.record({
    actorUserId,
    action: `CONTRACT_${to}`,
    entityType: AuditEntityType.CONTRACT,
    entityId: contractId,
    metadata: { from, to, ...extra },
  });
}

/**
 * Thông tin bên còn lại của mỗi hợp đồng, theo userId, luôn có tên để hiển thị.
 *
 * Phải bịt hai lỗ hổng, nếu không UI sẽ hiện UUID thô ở chỗ lẽ ra là tên người: dòng UserProfile được tạo muộn (client chưa từng mở màn
 * profile thì chưa có dòng), và kể cả dòng đã có thường vẫn null firstName/lastName/email vì danh tính gốc nằm ở auth-service.
 * Nên tạo dòng giả cho các profile thiếu rồi bổ sung thông tin cho tất cả.
 */
async function counterpartyProfiles(
  userIds: string[],
): Promise<Map<string, any>> {
  const ids = [...new Set(userIds)];
  const rows = await profileRepository.findByUserIds(ids);
  const byId = new Map<string, any>(rows.map((p) => [p.userId, p as any]));
  for (const id of ids) {
    if (!byId.has(id)) {
      byId.set(id, {
        userId: id,
        firstName: null,
        lastName: null,
        email: null,
      });
    }
  }
  await enrichProfilesWithAuthNames([...byId.values()]);
  // Bên còn lại là user KHÁC: ref `s3://profile-photos/...` phải được ký thành URL trước khi trả ra.
  await signOtherUserPhotosInMap(byId);
  return byId;
}

/** Gửi và quên: email thông báo không bao giờ được làm hỏng luồng đã kích hoạt nó. */
async function sendConfirmationEmail(to: string, subject: string, text: string): Promise<void> {
  try {
    await authServiceClient.internalPost(
      "/auth/internal/send-email",
      { to, subject, text },
      { timeoutMs: 5000 },
    );
  } catch (e: any) {
    logger.error({ to, err: e?.message }, "Failed to send contract confirmation email");
  }
}

async function getUserInfo(userId: string): Promise<{
  email: string;
  firstName: string | null;
  lastName: string | null;
} | null> {
  try {
    const { data } = await authServiceClient.internalGet(
      `/auth/internal/users/${userId}`,
      { timeoutMs: 3000 },
    );
    const u = data?.user;
    if (!u?.email) return null;
    return {
      email: u.email,
      firstName: u.firstName ?? null,
      lastName: u.lastName ?? null,
    };
  } catch (e: any) {
    const status = e?.response?.status;
    if (status !== 404) {
      logger.warn(
        { status, code: e?.code },
        "getUserInfo: auth-service lookup failed",
      );
    }
    return null;
  }
}

function fullName(
  info: { firstName: string | null; lastName: string | null } | null,
  fallback: string,
): string {
  if (!info) return fallback;
  return [info.firstName, info.lastName].filter(Boolean).join(" ") || fallback;
}

/**
 * Tài khoản của user còn hoạt động không (auth.users.isActive), hỏi auth-service.
 *
 * FAIL-CLOSED. Nếu auth-service không trả lời được (không tới được, timeout, 5xx, secret dịch vụ bị từ chối) thì hàm NÉM
 * AuthServiceUnavailableError, không bao giờ đoán "đang hoạt động". Hai nơi gọi (điều kiện chat, quyền gọi) tồn tại đúng để chặn tài khoản
 * bị khoá/cấm, nên coi lúc sự cố là "hoạt động" từng cho user bị cấm chat hoặc gọi suốt thời gian auth-service sập. Controller đổi lỗi này thành 503
 * và chat-service từ chối khi kiểm tra thất bại. Chỉ "auth-service trả lời mà không có user này" (404) hoặc "trả lời nhưng chưa có cột isActive"
 * (trước migration) mới tính là hoạt động, vì khi đó không có gì cho thấy tài khoản bị chặn.
 */
async function isUserActive(userId: string): Promise<boolean> {
  try {
    const { data } = await authServiceClient.internalGet(
      `/auth/internal/users/${userId}`,
      { timeoutMs: 3000 },
    );
    const u = data?.user;
    if (!u) return true;
    if (typeof u.isActive === "boolean") return u.isActive;
    return true; // pre-migration: treat as active
  } catch (e: any) {
    if (e?.response?.status === 404) return true; // auth-service has no such account: nothing marks it blocked
    logger.warn({ status: e?.response?.status, code: e?.code }, "isUserActive: auth-service check failed - failing closed");
    throw e instanceof AuthServiceUnavailableError ? e : new AuthServiceUnavailableError(e);
  }
}

/** Mã trạng thái tài khoản trên các đường hợp đồng. */
export const ACCOUNT_STATUS_UNAVAILABLE = "ACCOUNT_STATUS_UNAVAILABLE";
export const ACCOUNT_INACTIVE = "ACCOUNT_INACTIVE";

function accountStatusUnavailable() {
  return codedErr(
    "Chưa xác minh được trạng thái tài khoản lúc này, vui lòng thử lại sau ít phút",
    503,
    ACCOUNT_STATUS_UNAVAILABLE,
  );
}
function accountInactive() {
  return codedErr(
    "Không thể tạo hoặc chấp nhận hợp đồng vì một trong hai tài khoản hiện không hoạt động",
    403,
    ACCOUNT_INACTIVE,
  );
}

/**
 * Cả hai bên của một hợp đồng MỚI phải là tài khoản đang hoạt động, hỏi auth-service, và câu trả lời phải là một câu trả lời thật:
 * không tới được / timeout / 5xx / secret dịch vụ bị từ chối -> 503 ACCOUNT_STATUS_UNAVAILABLE (không bao giờ "giả định hoạt động"); tài khoản bị
 * khoá (cấm) -> 403 ACCOUNT_INACTIVE. Gọi trước khi ghi bất cứ thứ gì. Cố ý KHÔNG dùng trong createMarketplaceContract: hàm đó chạy sau khi
 * đơn đã trả tiền, từ chối ở đó sẽ làm kẹt tiền.
 */
async function assertContractPartiesActive(userIds: string[]): Promise<void> {
  let results: boolean[];
  try {
    results = await Promise.all(userIds.map((id) => isUserActive(id)));
  } catch (e) {
    if (e instanceof AuthServiceUnavailableError) throw accountStatusUnavailable();
    throw e;
  }
  if (results.some((active) => active === false)) throw accountInactive();
}

/**
 * Bản ghi tài khoản (email, tên, isActive) từ auth-service cho acceptContract, vốn cần email: mỗi bên một lần tra cứu, nên việc kiểm hoạt động
 * và lấy email cùng đến từ một câu trả lời. NGHIÊM NGẶT, khác getUserInfo: sự cố là 503 (trước đây lần tra cứu bị gộp thành null và hiện ra
 * như lỗi 500 "không có tài khoản" gây hiểu nhầm); chỉ "auth-service không có user này" (404) mới trả null.
 */
async function getUserInfoStrict(userId: string): Promise<{
  email: string;
  firstName: string | null;
  lastName: string | null;
  isActive: boolean;
} | null> {
  try {
    const { data } = await authServiceClient.internalGet(`/auth/internal/users/${userId}`, { timeoutMs: 3000 });
    const u = data?.user;
    if (!u?.email) return null;
    return {
      email: u.email,
      firstName: u.firstName ?? null,
      lastName: u.lastName ?? null,
      isActive: typeof u.isActive === "boolean" ? u.isActive : true, // pre-migration: no column yet
    };
  } catch (e: any) {
    if (e?.response?.status === 404) return null;
    logger.warn({ status: e?.response?.status, code: e?.code }, "getUserInfoStrict: auth-service lookup failed - failing closed");
    throw accountStatusUnavailable();
  }
}


/** Dữ liệu in lên PDF hợp đồng: dùng chung cho lúc PT nhận hợp đồng và lúc sinh lại PDF theo yêu cầu (nội dung chỉ phụ thuộc DB + tên/email hiện tại). */
function buildContractPdfData(
  contract: any,
  pt: { name: string; email: string },
  client: { name: string; email: string },
): ContractPdfData {
  return {
    contractId: contract.id,
    packageName: contract.packageName,
    totalSessions: contract.totalSessions,
    // Bộ sinh PDF định dạng số; trong DB tiền là Decimal.
    price: contract.price != null ? Number(contract.price) : null,
    pricePerSession: contract.pricePerSession != null ? Number(contract.pricePerSession) : null,
    startDate: contract.startDate ?? null,
    endDate: contract.endDate ?? null,
    terms: contract.terms ?? null,
    notes: contract.notes ?? null,
    clientName: client.name,
    clientEmail: client.email,
    ptName: pt.name,
    ptEmail: pt.email,
    createdAt: contract.createdAt,
  };
}

/** Nơi phục vụ PDF hợp đồng: S3 (chuyển hướng presigned) hoặc file trên đĩa local. */
export type ContractPdfTarget = { kind: "s3"; key: string } | { kind: "file"; absPath: string };

function localPdfAbsPath(stored: string): string {
  return path.isAbsolute(stored) ? stored : path.join(process.cwd(), stored);
}

export const contractService = {
  // ── Client gửi yêu cầu hợp đồng cho một PT ─────────────────────────
  //
  // BẢO MẬT: price và totalSessions KHÔNG nhận từ client. Chúng được đọc từ PTServicePackage và chụp lại (snapshot) vào hợp đồng.
  // Nhận chúng từ client là lỗ hổng thao túng giá kinh điển.
  async requestContract(
    clientUserId: string,
    data: {
      ptUserId: string;
      /** ID of the PTServicePackage the client selected. Replaces the old price/totalSessions fields. */
      packageId: string;
      clientMessage?: string;
      /** The gym the client picked on the "where do you train?" step, if any. */
      gymId?: string;
      /**
       * When true, the client has seen and acknowledged the low-availability warning.
       * Required when availableSlotsNext28Days < package.sessionCount.
       */
      acknowledgedLowAvailability?: boolean;
      /**
       * The `version` of the package the client was showing when the person pressed buy. When it no longer matches
       * the package row the contract would snapshot, the request is refused 409 PACKAGE_CHANGED with the current
       * package. Absent (an old app) -> the request proceeds with the package as it is right now and is counted in
       * client_compat_events (PACKAGE_VERSION_MISSING).
       */
      expectedPackageVersion?: number;
      /**
       * N15M-14: the client saw the "venue outside Gymini" warning and chose "Tôi đồng ý". Required (and recorded in
       * the audit log) when the package is offline/hybrid and no Gymini gym is attached. A missing flag is REFUSED, old apps included.
       */
      acknowledgedIndependentVenue?: boolean;
    },
    agent?: { actionId: string; expectedPrice: number; expectedSessions: number; expectedMinutes: number; expectedMode: string },
    ctx?: {
      clientHeader?: string | null;
      /** Raw X-Gymini-Venue-Consent header (a NEW client sends it). Only the HTTP route passes it. */
      venueConsentHeader?: string | string[] | null;
      ipAddress?: string | null;
      userAgent?: string | null;
    },
  ) {
    if (agent) {
      const prior = await prisma.contract.findUnique({ where: { agentActionId: agent.actionId } });
      if (prior) {
        if (prior.clientUserId !== clientUserId) throw err("Không tìm thấy thao tác", 404);
        return prior;
      }
    }
    // Trainer không được mua gói của chính mình: hợp đồng sẽ trả tiền vào ví của chính PT và để một người là cả hai bên của quan hệ huấn luyện.
    // Danh tính người gọi (token) là nguồn đáng tin.
    if (data.ptUserId && data.ptUserId === clientUserId) {
      throw codedError("Bạn không thể gửi yêu cầu hợp đồng cho chính mình", 400, "SELF_CONTRACT_NOT_ALLOWED");
    }
    // 1. Đọc gói dịch vụ (nguồn chuẩn của giá / số buổi / hình thức)
    //
    // Kiểm id trước khi tới Prisma: findUnique({ where: { id: undefined } }) là lỗi validation chứ không phải "không thấy", nên request quên packageId
    // từng ra 500 kèm stack Prisma thô thay vì cho người gọi biết sai ở đâu.
    if (!data.packageId) throw err("Thiếu packageId — hãy chọn gói dịch vụ", 400);
    const pkg = await ptServicePackageRepository.findById(data.packageId);
    if (!pkg) throw err("Gói dịch vụ không tồn tại", 404);
    if (agent && (Number(pkg.price) !== agent.expectedPrice || pkg.sessionCount !== agent.expectedSessions ||
      pkg.sessionDurationMinutes !== agent.expectedMinutes || pkg.sessionMode !== agent.expectedMode)) {
      throw err("PACKAGE_CHANGED: hãy xem và xác nhận lại gói dịch vụ", 409);
    }
    if (!pkg.isActive || pkg.archivedAt) throw err("Gói dịch vụ này đã ngừng bán", 422);
    if (pkg.ptUserId !== data.ptUserId)
      throw err("Gói dịch vụ không thuộc PT này", 400);

    const [ptProfile, clientProfile] = await Promise.all([
      profileRepository.findByUserId(data.ptUserId),
      profileRepository.findByUserId(clientUserId),
    ]);
    if (!ptProfile || !ptProfile.isPT)
      throw err("PT không tồn tại hoặc chưa được duyệt", 404);
    assertAllNotSynthetic([ptProfile, clientProfile]);

    // expectedPackageVersion: từ chối sớm bằng lần đọc rẻ (người mua dùng bản cũ khỏi phải chờ các bước chậm bên dưới);
    // phép so sánh CÓ THẨM QUYỀN được lặp lại trong transaction trên dòng đã khoá (bước 6).
    const expectedPackageVersion = data.expectedPackageVersion;
    if (expectedPackageVersion !== undefined && expectedPackageVersion !== null) {
      if (!Number.isInteger(expectedPackageVersion) || expectedPackageVersion < 1)
        throw err("expectedPackageVersion phải là số nguyên >= 1", 400);
      if (expectedPackageVersion !== pkg.version) throw packageChangedError(pkg);
    } else if (!agent) {
      // App cũ (trước luồng listing) không gửi version: vẫn có hợp đồng (với giá của dòng ở thời điểm này, được chụp nguyên tử bên dưới),
      // nhưng mỗi request như vậy đều được đếm để về sau gỡ chế độ tương thích dựa trên bằng chứng chứ không đoán.
      await recordClientCompatEvent({
        route: "POST /contracts/request",
        actorUserId: clientUserId,
        clientHeader: ctx?.clientHeader ?? null,
        outcome: "PACKAGE_VERSION_MISSING",
      });
    }

    // 2. Kiểm tra trạng thái kinh doanh của PT
    // PT bị hạn chế (tạm đình chỉ HOẶC bị cấm) không nhận khách mới. Bản ghi hạn chế là nơi quyết định (pt-restriction.service.ts);
    // cờ trên profile chỉ là bản phản chiếu và ở đó fail-closed.
    await assertPtAcceptsNewBusiness(data.ptUserId, "REQUEST_CONTRACT");
    if (!(ptProfile as any).isAcceptingClients)
      throw codedError("PT hiện đang tạm ngưng nhận khách mới", 422, PT_NOT_ACCEPTING_CLIENTS);

    // 2b. Địa điểm tập ngoài Gymini cần client xác nhận rõ ràng. Từ chối trước mọi bước chậm và trước khi ghi gì;
    //     kiểm lại trên dòng gói đã khoá trong transaction bên dưới.
    await assertIndependentVenueAcknowledged(pkg.sessionMode, data, clientUserId, ctx);

    // 3. Cảnh báo ít lịch trống
    //    Đếm slot còn trống; ít hơn package.sessionCount thì bắt buộc client xác nhận đã biết.
    const availableSlots = await availabilityService.countAvailableSlotsForPT(
      data.ptUserId,
      pkg.sessionDurationMinutes,
    );
    if (availableSlots < pkg.sessionCount && !data.acknowledgedLowAvailability) {
      // Kèm slot trống gần nhất để cảnh báo có bước tiếp theo thay vì chỉ một con số. Chỉ tính ở nhánh vốn đã chậm này;
      // luồng bình thường ở trên không tốn phần này.
      const nearestAvailableSlot = await availabilityService.findEarliestAvailableSlot(
        data.ptUserId,
        pkg.sessionDurationMinutes,
      );
      // Trả 409 kèm mã máy đọc được, KHÔNG phải tạo hợp đồng thành công.
      // UI hiện hộp cảnh báo và gửi lại với acknowledgedLowAvailability=true.
      throw Object.assign(
        new Error("LOW_AVAILABILITY"),
        {
          status: 409,
          code: "LOW_AVAILABILITY",
          availableSlots,
          packageSessions: pkg.sessionCount,
          nearestAvailableSlot,
        },
      );
    }

    // 4. Xác định tỷ lệ chia doanh thu TRƯỚC mọi thao tác ghi DB.
    let rates: { platformRate: string; ptRate: string; gymRate: string };
    let source: ContractSource = ContractSource.INDEPENDENT;
    // Tỷ lệ lấy từ thoả thuận nào, được chụp cạnh các tỷ lệ. Toàn bộ null với hợp đồng độc lập, và với mọi trường gym-service không gửi (không bao giờ đoán).
    let gymSnapshot: {
      gymBrandId: string | null;
      gymAgreementId: string | null;
      gymAgreementScope: string | null;
      gymMembershipId: string | null;
    } = { gymBrandId: null, gymAgreementId: null, gymAgreementScope: null, gymMembershipId: null };
    if (data.gymId) {
      if (pkg.sessionMode === SessionMode.ONLINE) {
        throw err(
          "Buổi tập trực tuyến không thể gắn với phòng gym cụ thể — chọn hình thức Offline hoặc bỏ chọn phòng gym",
          400,
        );
      }
      let collab;
      try {
        collab = await gymClient.getActiveCollaboration(data.gymId, data.ptUserId);
      } catch (e) {
        if (e instanceof GymServiceUnavailableError) {
          throw err(
            "Không thể xác nhận thoả thuận hợp tác với phòng gym lúc này, vui lòng thử lại",
            503,
          );
        }
        throw e;
      }
      if (!collab) {
        // Cũng là câu trả lời khi thoả thuận PT-thương hiệu đang bị chấm dứt (gym-service báo không có hợp tác còn hiệu lực).
        throw codedError(
          "Huấn luyện viên hiện không có thoả thuận hợp tác còn hiệu lực với phòng gym này (chưa có hoặc đang được chấm dứt) nên chưa thể tạo hợp đồng qua phòng gym. Bạn có thể chọn hợp đồng không gắn phòng gym hoặc chọn phòng gym khác.",
          400,
          GYM_AGREEMENT_NOT_ACTIVE,
        );
      }
      rates = { platformRate: collab.platformRate, ptRate: collab.ptRate, gymRate: collab.gymRate };
      gymSnapshot = {
        gymBrandId: collab.brandId ?? null,
        gymAgreementId: collab.collaborationId ?? null,
        gymAgreementScope: collab.agreementScope ?? null,
        gymMembershipId: null, // set just below, once the membership check passes
      };
      // Client phải có gói thành viên còn hiệu lực ở thương hiệu của gym này, kéo dài ít nhất bằng hợp đồng. Chưa ghi gì: từ chối ở đây
      // (422 MEMBERSHIP_REQUIRED / MEMBERSHIP_DOES_NOT_COVER_CONTRACT, 503 nếu gym-service sập) không để lại dòng hợp đồng nào.
      // Hợp đồng không gắn gym (online / độc lập) không bao giờ vào đây.
      const membership = await assertClientMayRequestGymContract({
        clientUserId,
        gymId: data.gymId,
        brandId: collab.brandId,
        validityDays: pkg.validityDays,
      });
      gymSnapshot.gymMembershipId = membership.membershipId;
      source = ContractSource.GYM;
    } else {
      rates = { platformRate: "0.10", ptRate: "0.90", gymRate: "0" };
    }

    // 5. Không có hợp đồng đang chạy/chờ trùng với cùng PT (mỗi cặp PT-client chỉ một hợp đồng còn sống)
    const existing = await contractRepository.findActiveByPair(data.ptUserId, clientUserId);
    if (existing) {
      throw err("Bạn đang có hợp đồng hoặc yêu cầu hợp đồng còn hiệu lực với huấn luyện viên này", 409);
    }
    // 5b. Tối đa MAX_LIVE_PTS_PER_CLIENT PT khác nhau cùng lúc (từ chối nhanh; kiểm lại dưới khoá bên dưới).
    if ((await contractRepository.findOtherLivePtsForClient(clientUserId, data.ptUserId)).length >= MAX_LIVE_PTS_PER_CLIENT) {
      throw clientPtLimitError();
    }

    // 6. Tạo hợp đồng: price/số buổi/hình thức lấy từ BẢN CHỤP CỦA GÓI, không lấy từ request của client. Đây là bước then chốt về bảo mật.
    //
    //    NGUYÊN TỬ với gói: dòng gói được đọc, kiểm và chụp trong MỘT transaction giữ `SELECT ... FOR SHARE` trên nó. Transaction áp dụng
    //    listing lấy FOR UPDATE trên các dòng gói, nên hai bên tuần tự hoá: hợp đồng tạo trước khi áp dụng mang giá và version CŨ, tạo sau thì mang
    //    cái MỚI, không bao giờ điều khoản mới đi với version cũ (hoặc ngược lại). Các bước chậm ở trên (lịch trống, hợp tác gym, thành viên)
    //    cố ý nằm ngoài; chỉ phần kiểm version và chụp snapshot nằm trong này.
    // Cả hai tài khoản phải đang hoạt động, và auth-service phải thật sự xác nhận như vậy. Chưa ghi gì.
    await assertContractPartiesActive([clientUserId, data.ptUserId]);

    const ptHoldbackRate = await resolvePtHoldbackRate(data.ptUserId);
    const contract = await prisma.$transaction(async (tx) => {
      // Chặn cuộc đua theo quy tắc mỗi cặp một hợp đồng. Bước kiểm ở bước 5 chỉ là từ chối nhanh chứ không bảo đảm: hai request đồng thời cho cùng
      // cặp PT-client đều qua được. Tuần tự hoá theo cặp ở đây rồi kiểm lại: bên thua chờ bên thắng commit, thấy dòng của nó và bị từ chối
      // (partial unique index là lớp chặn cuối cùng).
      await contractRepository.lockPtClientPair(tx, data.ptUserId, clientUserId);
      if (await contractRepository.findActiveByPair(data.ptUserId, clientUserId, tx)) {
        throw err("Bạn đang có hợp đồng hoặc yêu cầu hợp đồng còn hiệu lực với huấn luyện viên này", 409);
      }
      // Chặn cuộc đua của giới hạn số PT mỗi client: hai request đồng thời tới hai PT KHÁC NHAU giữ hai khoá cặp khác nhau, nên tuần tự hoá
      // thêm theo client (luôn lấy SAU khoá cặp) rồi đếm lại.
      await contractRepository.lockClientPtSlots(tx, clientUserId);
      if ((await contractRepository.findOtherLivePtsForClient(clientUserId, data.ptUserId, tx)).length >= MAX_LIVE_PTS_PER_CLIENT) {
        throw clientPtLimitError();
      }
      const locked = await ptServicePackageRepository.findByIdForShare(data.packageId, tx);
      if (!locked) throw err("Gói dịch vụ không tồn tại", 404);
      if (!locked.isActive || locked.archivedAt) throw err("Gói dịch vụ này đã ngừng bán", 422);
      if (locked.ptUserId !== data.ptUserId) throw err("Gói dịch vụ không thuộc PT này", 400);
      if (expectedPackageVersion !== undefined && expectedPackageVersion !== null && expectedPackageVersion !== locked.version) {
        throw packageChangedError(locked);
      }
      if (data.gymId && locked.sessionMode === SessionMode.ONLINE) {
        // Gói có thể đã bị chuyển sang ONLINE sau lần kiểm trước ở trên.
        throw err(
          "Buổi tập trực tuyến không thể gắn với phòng gym cụ thể — chọn hình thức Offline hoặc bỏ chọn phòng gym",
          400,
        );
      }

      if (data.gymId) {
        // Kiểm trên dòng ĐÃ KHOÁ (lần kiểm trước đọc gói sớm hơn): gói bị sửa thành "không thời hạn" giữa chừng, hoặc dài hơn thời hạn mà gói thành viên
        // đã được kiểm, không được lọt vào hợp đồng gắn gym. Chưa ghi gì.
        if (!hasFixedDuration(locked.validityDays)) {
          throw Object.assign(
            new Error("Hợp đồng PT tại phòng gym phải có thời hạn cố định, nhưng gói PT này chưa có thời hạn. Hãy chọn gói PT có thời hạn cụ thể, hoặc tập không qua phòng gym."),
            { status: 409, code: GYM_CONTRACT_REQUIRES_FIXED_DURATION },
          );
        }
        if (pkg.validityDays != null && locked.validityDays > pkg.validityDays) throw packageChangedError(locked);
      }

      // Gói có thể đã chuyển sang offline kể từ lần kiểm trước: xét theo dòng ĐÃ KHOÁ.
      const venueConsent = await assertIndependentVenueAcknowledged(locked.sessionMode, data, clientUserId, ctx);

      const snapshot = buildPackageSnapshot(locked);
      const created = await contractRepository.create(
        {
          agentActionId: agent?.actionId,
          ptUserId: data.ptUserId,
          clientUserId,
          status: ContractStatus.PENDING_REVIEW,
          packageType: PackageType.PACKAGE,
          // Các trường snapshot, cùng nguyên tắc với phần chia doanh thu ở trên. Chú ý cái KHÔNG có ở đây:
          // bất cứ thứ gì lấy từ `data`. Giá và số buổi chỉ đến từ gói.
          packageName: snapshot.packageName,
          totalSessions: snapshot.totalSessions,
          price: snapshot.price,
          sessionMode: snapshot.sessionMode,
          clientMessage: data.clientMessage,
          gymId: data.gymId,
          source,
          platformRate: rates.platformRate,
          ptRate: rates.ptRate,
          gymRate: rates.gymRate,
          ...gymSnapshot,
          // Tỷ lệ giữ lại của PT (holdback): cũng là snapshot như các tỷ lệ trên, lấy từ nơi duy nhất quyết định (hiện luôn là "0": quy tắc đã dựng nhưng đang tắt).
          ptHoldbackRate,
          // Dấu vết của gói + bằng chứng về cảnh báo ít lịch trống
          ...({
            packageId: snapshot.packageId,
            packageSourceName: snapshot.packageSourceName,
            sessionDurationMinutes: snapshot.sessionDurationMinutes,
            validityDays: snapshot.validityDays,
            lowAvailabilityWarned: availableSlots < locked.sessionCount,
            slotsAtPurchase: availableSlots < locked.sessionCount ? availableSlots : undefined,
          } as any),
        },
        tx,
      );
      if (venueConsent === "LEGACY_GRACE") {
        // App cũ chưa có bước xác nhận: được nhận (quyết định của chủ sản phẩm) nhưng có audit, vì không có nội dung nào được hiển thị hay đồng ý.
        await tx.auditLog.create({
          data: {
            actorUserId: clientUserId,
            action: INDEPENDENT_VENUE_LEGACY_AUDIT_ACTION,
            entityType: AuditEntityType.CONTRACT,
            entityId: created.id,
            metadata: {
              graceReason: "CLIENT_PREDATES_VENUE_CONSENT",
              consentVersionNotAccepted: INDEPENDENT_VENUE_CONSENT_VERSION,
              clientVersion: ctx?.clientHeader ?? null,
              sessionMode: locked.sessionMode,
              packageId: locked.id,
              ptUserId: data.ptUserId,
            },
            ipAddress: ctx?.ipAddress ?? null,
            userAgent: ctx?.userAgent ?? null,
          },
        });
        await tx.clientCompatEvent.create({
          data: {
            route: "POST /contracts/request",
            actorUserId: clientUserId,
            clientHeader: ctx?.clientHeader ?? null,
            outcome: "INDEPENDENT_VENUE_LEGACY_ACCEPTED",
          },
        });
      }
      if (venueConsent === "ACKNOWLEDGED") {
        // Bằng chứng đồng ý, ghi trong CÙNG transaction với hợp đồng: ai (actor), khi nào (createdAt + acknowledgedAt), văn bản nào (version + sha256).
        // Logic sản phẩm không bao giờ đọc.
        await tx.auditLog.create({
          data: {
            actorUserId: clientUserId,
            action: INDEPENDENT_VENUE_AUDIT_ACTION,
            entityType: AuditEntityType.CONTRACT,
            entityId: created.id,
            metadata: independentVenueAuditMetadata({
              sessionMode: locked.sessionMode,
              packageId: locked.id,
              ptUserId: data.ptUserId,
              clientHeader: ctx?.clientHeader ?? null,
            }),
            ipAddress: ctx?.ipAddress ?? null,
            userAgent: ctx?.userAgent ?? null,
          },
        });
      }
      return created;
    });

    // 7. Báo cho PT
    await notificationService
      .create({
        userId: data.ptUserId,
        text: "Bạn có yêu cầu huấn luyện mới từ học viên",
        eventType: "CONTRACT_REQUESTED",
        entityType: "CONTRACT",
        entityId: contract.id,
        link: "/pt/contracts",
      })
      .catch(() => {});

    return contract;
  },

  /**
   * Chỉ dùng nội bộ: ai-service gọi ngay sau khi một đơn mua dịch vụ PT cá nhân hoá trên Marketplace đã thanh toán (chuyển ví đã thành công ở đó),
   * KHÔNG do route nào hướng tới người dùng cuối gọi. Khác requestContract ở trên, hàm này bỏ qua hẳn PENDING_REVIEW/PENDING_SIGNATURE/
   * PENDING_PAYMENT và tạo hợp đồng ở trạng thái ACTIVE ngay: tiền đã trả trước lời gọi này, và mua một listing marketplace không phải là
   * gói buổi do PT thương lượng cần PT duyệt. Đây là lý do DUY NHẤT để Contract.status===ACTIVE (điều kiện phân quyền mà mọi endpoint PT/coach
   * đã kiểm: coach.service.ts, computeChatEligibility, isActivePtClientRelationship) đúng cho một quan hệ sinh từ marketplace, không có bề mặt phân quyền
   * song song nào (xem chú thích schema của ContractSource.MARKETPLACE).
   */
  async createMarketplaceContract(data: {
    ptUserId: string;
    clientUserId: string;
    packageName: string;
    description?: string;
    price: number;
    paymentTransactionId?: string;
  }) {
    const [ptProfile, clientProfile] = await Promise.all([
      profileRepository.findByUserId(data.ptUserId),
      profileRepository.findByUserId(data.clientUserId),
    ]);
    assertAllNotSynthetic([ptProfile, clientProfile]);

    // Đơn ĐÃ THANH TOÁN khi hàm này chạy, nên không bao giờ từ chối vì xung đột hợp đồng PT ở đây (sẽ làm kẹt tiền): việc kiểm xung đột nằm trước
    // khi thanh toán (ai-service purchaseService -> hasStandingPtContract). Hàm này bảo đảm, dưới khoá của cặp: gọi lại cho cùng đơn đã trả tiền
    // trả về hợp đồng cũ thay vì tạo cái thứ hai.
    return prisma.$transaction(async (tx) => {
      await contractRepository.lockPtClientPair(tx, data.ptUserId, data.clientUserId);
      if (data.paymentTransactionId) {
        const prior = await contractRepository.findByPaymentTransactionId(data.paymentTransactionId, tx);
        if (prior && prior.ptUserId === data.ptUserId && prior.clientUserId === data.clientUserId) return prior;
      }
      return contractRepository.create(
        {
          ptUserId: data.ptUserId,
          clientUserId: data.clientUserId,
          status: ContractStatus.ACTIVE,
          source: ContractSource.MARKETPLACE,
          packageType: PackageType.PACKAGE,
          packageName: data.packageName,
          description: data.description,
          totalSessions: 0, // marketplace personalized services are not session-count-based
          price: data.price,
          startDate: new Date(),
          paymentTransactionId: data.paymentTransactionId,
        },
        tx,
      );
    });
  },

  /**
   * Chỉ dùng nội bộ: ai-service hỏi TRƯỚC khi bắt đầu checkout dịch vụ cá nhân hoá. True khi cặp này đã có hợp đồng PT còn sống
   * (mọi trạng thái chưa kết thúc, kể cả PENDING_PAYMENT) mà bản thân nó không phải hợp đồng marketplace.
   */
  async hasStandingPtContract(ptUserId: string, clientUserId: string): Promise<boolean> {
    return !!(await contractRepository.findNonMarketplaceActiveByPair(ptUserId, clientUserId));
  },

  // ── PT chấp nhận hợp đồng đang chờ ─────────────────────────────────
  async acceptContract(contractId: string, ptUserId: string) {
    const contract = await contractRepository.findById(contractId);
    if (!contract) throw err("Không tìm thấy hợp đồng", 404);
    if (contract.ptUserId !== ptUserId) throw err("Bạn không có quyền thực hiện thao tác này", 403);
    assertNotSynthetic(contract);
    // Chế độ hạn chế: PT đang bị tạm đình chỉ không nhận hợp đồng mới (yêu cầu cứ chờ, client có thể huỷ).
    await assertPtMayAct(ptUserId);
    if (contract.status !== ContractStatus.PENDING_REVIEW) {
      throw err("Không thể chấp nhận hợp đồng ở trạng thái hiện tại", 400);
    }

    // PT chỉ nhận hợp đồng MỚI sau khi xác nhận điều khoản PT HIỆN HÀNH. Từ chối ở đây, trước bước claim, PDF, mọi thông báo và mọi bước tiền:
    // không ghi gì. Hợp đồng đã nhận/đang chạy không bao giờ bị kiểm (đã qua PENDING_REVIEW) nên tiếp tục chạy theo điều khoản lúc chúng được nhận.
    await assertPtTermsForNewContract(contract);

    // Hợp đồng gắn gym: thoả thuận có thể đã đóng/chấm dứt kể từ lúc yêu cầu, và gói thành viên của client có thể đã hết hoặc bị huỷ
    //    (hợp đồng gym cần thời hạn cố định mà gói thành viên bao phủ).
    await assertGymStillAcceptsContract(contract);
    await assertGymContractStillCovered(contract, "PT");

    // 1. Lấy email + tên thật (fail-fast: cả hai bên cần tài khoản/email thật)
    //    Cùng lần tra cứu cho biết có bên nào bị khoá không; auth-service sập là 503 và chưa claim hay ghi gì.
    const [ptInfo, clientInfo] = await Promise.all([
      getUserInfoStrict(ptUserId),
      getUserInfoStrict(contract.clientUserId),
    ]);
    if (ptInfo?.isActive === false || clientInfo?.isActive === false) throw accountInactive();
    if (!ptInfo?.email)
      throw err("Không tìm thấy tài khoản huấn luyện viên hoặc tài khoản chưa có email", 500);
    if (!clientInfo?.email)
      throw err("Không tìm thấy tài khoản khách hoặc tài khoản chưa có email", 500);

    const ptName = fullName(ptInfo, "Personal Trainer");
    const clientName = fullName(clientInfo, "Client");

    // 2. Claim nguyên tử: PENDING_REVIEW -> PENDING_PAYMENT (TRƯỚC khi sinh PDF). Tránh sinh PDF hai lần khi có request đồng thời.
    // Chưa có startDate vì chưa ACTIVE.
    const claimTarget = ContractStatus.PENDING_PAYMENT;
    const affected = await contractRepository.updateWhereStatus(
      contractId,
      ContractStatus.PENDING_REVIEW,
      claimTarget,
      {
        paymentDueAt: computePaymentDueAt(),
      },
    );
    if (affected.count === 0) {
      throw err("Hợp đồng đang được xử lý bởi một yêu cầu khác. Vui lòng thử lại sau ít giây", 409);
    }

    // 3. Sinh PDF (sau claim: chỉ một request tới được đây)
    let relativePdfPath: string;
    try {
      relativePdfPath = await generateContractPdf(
        buildContractPdfData(contract, { name: ptName, email: ptInfo.email }, { name: clientName, email: clientInfo.email }),
      );
      await contractRepository.update(contractId, {
        contractPdfPath: relativePdfPath,
      });
    } catch (e: any) {
      const shortMsg = (e?.message || "PDF generation failed")
        .toString()
        .slice(0, 240);
      logger.error(
        { contractId, message: shortMsg },
        "PDF generation failed in acceptContract",
      );
      throw err("Không tạo được tệp PDF của hợp đồng", 500);
    }

    await auditContractStatus(ptUserId, contractId, contract.status, claimTarget, { ptTermsVersion: PT_TERMS_VERSION });

    // 5. Báo cho client
    await notificationService
      .create({
        userId: contract.clientUserId,
        text: "Huấn luyện viên đã chấp nhận yêu cầu của bạn. Bạn có thể thanh toán ngay.",
        eventType: "CONTRACT_ACCEPTED",
        entityType: "CONTRACT",
        entityId: contractId,
        // Nơi client trả tiền. "/client/schedule" chưa từng là route của web: chuông mở ra trang trắng (mobile thì tình cờ có ánh xạ).
        link: "/client/contracts",
      })
      .catch(() => {});

    return contractRepository.findById(contractId);
  },

  // ── Tìm (hoặc sinh lại) PDF của hợp đồng đã có contractPdfPath ───────────────────
  //
  // Trên Lambda đĩa /tmp là tạm thời, và dữ liệu cũ có thể mang đường dẫn local (uploads/contracts/<id>.pdf) hoặc ref S3 mà object đã mất.
  // Nếu tệp không còn thì sinh lại từ chính dữ liệu hợp đồng trong DB (ghi S3 khi có bucket/Lambda, ghi đĩa khi chạy local), cập nhật contractPdfPath
  // rồi phục vụ, thay vì 404. Người gọi phải kiểm quyền TRƯỚC; đường dẫn chỉ lấy từ DB.
  async resolveContractPdf(contract: { id: string; contractPdfPath: string | null; [k: string]: any }): Promise<ContractPdfTarget> {
    const stored = contract.contractPdfPath;
    if (!stored) throw err("Chưa có tệp PDF của hợp đồng", 404);

    if (isS3Ref(stored)) {
      const key = keyFromS3Ref(stored);
      if (await privateObjectExists(key)) return { kind: "s3", key };
    } else {
      const absPath = localPdfAbsPath(stored);
      if (fs.existsSync(absPath)) return { kind: "file", absPath };
    }

    logger.warn({ contractId: contract.id, stored }, "Contract PDF missing from storage - regenerating on demand");
    const [ptInfo, clientInfo] = await Promise.all([
      getUserInfoStrict(contract.ptUserId),
      getUserInfoStrict(contract.clientUserId),
    ]);
    const newPath = await generateContractPdf(
      buildContractPdfData(
        contract,
        { name: fullName(ptInfo, "Personal Trainer"), email: ptInfo?.email ?? "" },
        { name: fullName(clientInfo, "Client"), email: clientInfo?.email ?? "" },
      ),
    );
    const samePath = isS3Ref(newPath) || isS3Ref(stored) ? newPath === stored : path.normalize(newPath) === path.normalize(stored);
    if (!samePath) {
      await contractRepository.update(contract.id, { contractPdfPath: newPath });
    }
    return isS3Ref(newPath)
      ? { kind: "s3", key: keyFromS3Ref(newPath) }
      : { kind: "file", absPath: localPdfAbsPath(newPath) };
  },

  // ── PT từ chối hợp đồng đang chờ ─────────────────────────────────
  async rejectContract(contractId: string, ptUserId: string, reason: string) {
    if (!reason?.trim()) throw err("Cần nhập lý do từ chối", 400);

    const contract = await contractRepository.findById(contractId);
    if (!contract) throw err("Không tìm thấy hợp đồng", 404);
    if (contract.ptUserId !== ptUserId) throw err("Bạn không có quyền thực hiện thao tác này", 403);
    assertNotSynthetic(contract);
    await assertPtMayAct(ptUserId); // restricted mode
    if (contract.status !== ContractStatus.PENDING_REVIEW) {
      throw err("Không thể từ chối hợp đồng ở trạng thái hiện tại", 400);
    }

    const updated = await contractRepository.updateStatus(
      contractId,
      ContractStatus.REJECTED,
      {
        rejectionReason: reason.trim(),
      },
    );

    await auditContractStatus(ptUserId, contractId, contract.status, ContractStatus.REJECTED, {
      reason: reason.trim(),
    });

    await notificationService
      .create({
        userId: contract.clientUserId,
        text: "Huấn luyện viên đã từ chối yêu cầu huấn luyện của bạn",
        eventType: "CONTRACT_REJECTED",
        entityType: "CONTRACT",
        entityId: contractId,
        link: "/client/contracts",
      })
      .catch(() => {});

    return updated;
  },

  // ── Huỷ hợp đồng (một trong hai bên): CHỈ TRƯỚC KHI CÓ TIỀN ────────────────
  // Chỉ là đổi trạng thái, không gọi terminateContractMoney. Trước đây còn nhận cả ACTIVE, khiến hợp đồng đã trả tiền mà huỷ qua đường này
  // để tiền ký quỹ nằm ở PENDING mãi, không giải ngân cũng không hoàn. Hợp đồng ACTIVE có tiền ký quỹ và PHẢI đi qua
  // POST /:id/terminate, nơi tất toán theo công thức của lý do chấm dứt.
  async cancelContract(contractId: string, userId: string, reason: string) {
    if (!reason?.trim()) throw err("Cần nhập lý do huỷ", 400);

    const contract = await contractRepository.findById(contractId);
    if (!contract) throw err("Không tìm thấy hợp đồng", 404);
    if (contract.ptUserId !== userId && contract.clientUserId !== userId) {
      throw err("Bạn không có quyền thực hiện thao tác này", 403);
    }
    assertNotSynthetic(contract);
    // Chế độ hạn chế áp dụng khi PT tự hành động; CLIENT luôn được rút hợp đồng chưa thanh toán của chính mình.
    if (contract.ptUserId === userId) await assertPtMayAct(userId);
    // Không còn ký điện tử nên không gì ký được một dòng PENDING_SIGNATURE cũ (tạo trước khi bỏ tính năng): để yên thì kẹt mãi và, qua
    // ACTIVE_CONTRACT_EXISTS, chặn cả cặp client-PT. Vẫn là trước khi có tiền (thanh toán sau bước ký), nên huỷ là cùng một cách đổi trạng thái an toàn.
    const cancellableLegacyPendingSignature = contract.status === ContractStatus.PENDING_SIGNATURE;
    if (
      contract.status !== ContractStatus.PENDING_REVIEW &&
      contract.status !== ContractStatus.PENDING_PAYMENT &&
      !cancellableLegacyPendingSignature
    ) {
      throw err(
        contract.status === ContractStatus.ACTIVE
          ? "Hợp đồng đang hoạt động không huỷ bằng cách này được. Hãy dùng chức năng kết thúc hợp đồng để hệ thống tính hoàn tiền"
          : "Không thể huỷ hợp đồng ở trạng thái hiện tại",
        400,
      );
    }

    // Ghi có điều kiện theo đúng trạng thái vừa đọc: nếu trong lúc đó một khoản thanh toán đã kích
    // hoạt hợp đồng (PENDING_PAYMENT -> ACTIVE), lệnh huỷ này KHÔNG được đè lên — sẽ thành một
    // hợp đồng đã trả tiền mà bị huỷ không hoàn tiền. Hợp đồng ACTIVE phải đi qua terminate.
    const updated = await contractRepository.updateStatusIfCurrent(
      contractId,
      contract.status,
      ContractStatus.CANCELLED,
      {
        cancelledBy: userId,
        cancellationReason: reason.trim(),
      },
    );
    if (!updated) {
      throw err("Hợp đồng vừa thay đổi trong lúc bạn huỷ. Hãy tải lại và kiểm tra trạng thái trước khi thử lại", 409);
    }

    await auditContractStatus(userId, contractId, contract.status, ContractStatus.CANCELLED, {
      reason: reason.trim(),
      cancelledBy: userId === contract.ptUserId ? "PT" : "CLIENT",
    });

    // Báo cho bên còn lại
    const otherUserId =
      userId === contract.ptUserId ? contract.clientUserId : contract.ptUserId;
    const isClient = userId === contract.clientUserId;
    await notificationService
      .create({
        userId: otherUserId,
        text: isClient
          ? "Khách đã huỷ hợp đồng."
          : "Huấn luyện viên đã huỷ hợp đồng.",
        eventType: "CONTRACT_CANCELLED",
        entityType: "CONTRACT",
        entityId: contractId,
        link: isClient ? "/pt/contracts" : "/client/contracts",
      })
      .catch(() => {});

    return updated;
  },

  // ── Tự hoàn thành khi hết buổi ──────────────────────────
  /**
   * Hợp đồng chỉ đơn giản hết buổi (cách kết thúc bình thường, êm đẹp của hợp đồng PT) phải tất toán tiền y như gọi `terminate` tường minh.
   * Trước khi sửa, hàm này chỉ đổi `status`; không nơi nào gọi `terminateContractMoney`, nên tiền ký quỹ của hợp đồng kết thúc tự nhiên
   * nằm mãi trong các bucket pending.
   *
   * Phía tiền là best-effort: vòng đời buổi tập đã đi tiếp (`status` đổi sang COMPLETED trước, trong cùng transaction ghi ý định
   * CONTRACT_TERMINATION bền vững), nên payment-service sập ở đây không được để hợp đồng kẹt ACTIVE; sẽ thử lại an toàn sau, vì
   * `terminateContractMoney` mang khoá idempotency `CONTRACT_TERMINATE:<id>` và sweep đối soát nhặt mọi thứ lần đầu bỏ sót.
   */
  async checkAndCompleteContract(
    contractId: string,
    deps: CompleteContractDeps = defaultCompleteContractDeps,
  ) {
    const contract = await deps.findById(contractId);
    if (!contract || contract.status !== ContractStatus.ACTIVE) return null;
    if (getRemainingEntitlements(contract) <= 0) {
      const updated = await deps.updateStatus(contractId, ContractStatus.COMPLETED, {
        completedAt: new Date(),
      });
      if (updated === null) return null; // ended another way meanwhile - that ending owns the contract and its money
      try {
        await deps.settleMoney(contractId, "COMPLETED");
      } catch (e) {
        logger.error({
          error: "money settlement failed for a naturally completed contract",
          contractId,
          message: (e as Error).message,
        });
      }
      // Điền ClientJourney (best-effort, cùng nguyên tắc cô lập với phần tất toán tiền ở trên): đây chỉ là dữ liệu suy ra để phân tích,
      // không bao giờ được ảnh hưởng việc hoàn thành hợp đồng đã xảy ra. deriveForCompletedContract() tự không ném lỗi
      // (có try/catch bên trong); try/catch ngoài này chỉ là lớp dự phòng.
      try {
        await deps.deriveClientJourney(contractId);
      } catch (e) {
        logger.error({
          error: "client journey derivation failed for a naturally completed contract",
          contractId,
          message: (e as Error).message,
        });
      }
      return updated;
    }
    return null;
  },

  // ── Các hàm CRUD có sẵn (giữ để tương thích ngược) ───────────────

  async create(
    ptUserId: string,
    data: {
      clientUserId: string;
      packageName: string;
      description?: string;
      totalSessions: number;
      price?: number;
      startDate?: string;
      endDate?: string;
      terms?: string;
      notes?: string;
    },
  ) {
    const [ptProfile, clientProfile] = await Promise.all([
      profileRepository.findByUserId(ptUserId),
      profileRepository.findByUserId(data.clientUserId),
    ]);
    assertAllNotSynthetic([ptProfile, clientProfile]);

    return contractRepository.create({
      ...data,
      ptUserId,
      startDate: data.startDate ? new Date(data.startDate) : undefined,
      endDate: data.endDate ? new Date(data.endDate) : undefined,
    });
  },

  async getByPT(ptUserId: string, status?: string) {
    const s = status ? (status as ContractStatus) : undefined;
    const rawContracts = await contractRepository.findByPT(ptUserId, s);
    if (rawContracts.length === 0) return rawContracts;
    // `effectiveStatus` (ACTIVE hay PAUSED_BY_ADMIN) đi kèm; `status` giữ giá trị đã lưu.
    const contracts = await getEffectiveContractStatuses(rawContracts);

    const clientIds = contracts.map((c) => c.clientUserId);
    const [profileMap, ratingMap] = await Promise.all([
      counterpartyProfiles(clientIds),
      // Cho PT đang xét một yêu cầu PENDING_REVIEW biết client này đã cư xử thế nào với các PT KHÁC trước đây,
      // tương ứng với việc client đã thấy đánh giá của PT ngay từ đầu.
      clientReviewRepository.aggregateForClients(clientIds),
    ]);

    // Nơi các buổi diễn ra (chi nhánh client đã chọn): tên + địa chỉ từ gym-service, mỗi chi nhánh khác nhau tra một lần.
    const gymIds = [...new Set(contracts.map((c) => c.gymId).filter((g): g is string => !!g))];
    const gymInfoMap = new Map(await Promise.all(gymIds.map(async (g) => [g, await fetchContractGymInfo(g)] as const)));

    return contracts.map((c) => ({
      ...c,
      gymInfo: c.gymId ? (gymInfoMap.get(c.gymId) ?? null) : null,
      // PT thấy tên / ảnh / mục tiêu của client, không bao giờ thấy email.
      clientProfile: toPtVisibleClientProfile(profileMap.get(c.clientUserId) ?? null),
      clientAvatarUrl: clientAvatarOf(profileMap.get(c.clientUserId)),
      // Bản sao email của client dùng cho người ký trên các dòng hợp đồng cũ cũng không phải để PT thấy (undefined làm nó rơi khỏi JSON).
      clientSignerEmail: undefined,
      clientRating: ratingMap.get(c.clientUserId) ?? {
        avgRating: null,
        ratingCount: 0,
      },
    }));
  },

  async getByClient(clientUserId: string, status?: string) {
    const s = status ? (status as ContractStatus) : undefined;
    const rawContracts = await contractRepository.findByClient(clientUserId, s);
    if (rawContracts.length === 0) return rawContracts;
    const contracts = await getEffectiveContractStatuses(rawContracts);

    const profileMap = await counterpartyProfiles(
      contracts.map((c) => c.ptUserId),
    );

    return contracts.map((c) => ({
      ...c,
      ptProfile: profileMap.get(c.ptUserId) ?? null,
    }));
  },

  async getById(id: string) {
    const contract = await contractRepository.findByIdWithSessions(id);
    if (!contract) return contract;
    const [withEffective] = await getEffectiveContractStatuses([contract]);
    return withEffective;
  },

  /**
   * Hợp đồng còn cách bao xa tới quyền tự chấm dứt của client vì PT vắng mặt nhiều lần. Tách ra khỏi terminate() của
   * contract.controller.ts để phép đếm thực sự CHẶN hành động di chuyển tiền này test được riêng (phần còn lại của terminate() chỉ là
   * keo nối HTTP/phân quyền, giống năm lý do chấm dứt khác, không lý do nào có unit test riêng).
   */
  async repeatedNoShowEligibility(contractId: string) {
    const count = await sessionRepository.countPtAtFaultByContract(contractId);
    return { count, threshold: PT_REPEATED_NO_SHOW_THRESHOLD, eligible: count >= PT_REPEATED_NO_SHOW_THRESHOLD };
  },

  // PT gửi nhận xét: một dạng thông báo, nhưng trước đây không có cơ chế PT gửi nhận xét ở đâu trong codebase. Phạm vi cố ý hẹp: một tin nhắn
  // văn bản tự do PT gửi về một hợp đồng ACTIVE cụ thể, đi qua như một Notification thật, liệt kê được; không phải luồng hội thoại/trả lời mới
  // (việc đó đã có riêng qua chat). Neo vào Contract (không phải một bài tập cụ thể) vì đó là quan hệ duy nhất mà service này đã có ranh giới
  // tin cậy được xác minh, nên không cần gọi sang fitness-service.
  async sendFeedback(contractId: string, ptUserId: string, text: string) {
    const trimmed = text?.trim();
    if (!trimmed) throw err("Cần nhập nội dung nhận xét", 400);
    if (trimmed.length > 1000) throw err("Nội dung nhận xét tối đa 1000 ký tự", 400);

    const contract = await contractRepository.findById(contractId);
    if (!contract) throw err("Không tìm thấy hợp đồng", 404);
    if (contract.ptUserId !== ptUserId) throw err("Bạn không có quyền thực hiện thao tác này", 403);
    assertNotSynthetic(contract);
    await assertPtMayActOnContract(ptUserId, contractId); // restricted mode: no coaching messages while suspended (account or this contract)
    if (contract.status !== ContractStatus.ACTIVE) {
      throw err("Chỉ gửi được nhận xét khi hợp đồng đang hoạt động", 409);
    }

    const notification = await notificationService.create({
      userId: contract.clientUserId,
      text: `PT gửi phản hồi: ${trimmed}`,
      eventType: "PT_FEEDBACK_RECEIVED",
      entityType: "CONTRACT",
      entityId: contractId,
      link: `/client/services`,
    });

    return { notification };
  },

  async updateStatus(
    id: string,
    userId: string,
    newStatus: string,
    userRole?: string,
  ) {
    const contract = await contractRepository.findById(id);
    if (!contract) throw err("Không tìm thấy hợp đồng", 404);

    const isAdmin = userRole === "ADMIN";
    if (
      !isAdmin &&
      contract.ptUserId !== userId &&
      contract.clientUserId !== userId
    ) {
      throw err("Bạn không có quyền thực hiện thao tác này", 403);
    }
    assertNotSynthetic(contract);

    // Failsafe của admin: ép một dòng PENDING_SIGNATURE cũ (hoặc PENDING_REVIEW) sang PENDING_PAYMENT, KHÔNG phải ACTIVE: vẫn phải thanh toán.
    // Có ghi audit để việc ghi đè thủ công này truy vết được.
    if (
      isAdmin &&
      newStatus === "ACTIVE" &&
      (contract.status === ContractStatus.PENDING_SIGNATURE ||
        contract.status === ContractStatus.PENDING_REVIEW)
    ) {
      // Ép hợp đồng đi tiếp là quyền của admin; đồng ý điều khoản PT thay cho PT thì không. Cùng cổng với acceptContract.
      await assertPtTermsForNewContract(contract);
      logger.warn(
        {
          event: "CONTRACT_FORCE_PENDING_PAYMENT",
          contractId: id,
          adminUserId: userId,
          prevStatus: contract.status,
        },
        "Admin manually moved contract to PENDING_PAYMENT (still requires payment)",
      );
      return contractRepository.updateStatus(
        id,
        ContractStatus.PENDING_PAYMENT,
        { paymentDueAt: computePaymentDueAt() },
      );
    }

    // PT chấp nhận hợp đồng PENDING_REVIEW
    if (
      newStatus === "ACTIVE" &&
      contract.status === ContractStatus.PENDING_REVIEW &&
      contract.ptUserId === userId
    ) {
      return this.acceptContract(id, userId);
    }

    // Một trong hai bên huỷ được; admin cũng ép huỷ được.
    if (newStatus === "CANCELLED") {
      return this.cancelContract(id, userId, "Status changed to cancelled");
    }

    // Bỏ đặt EXPIRED thủ công (quyết định 11/11): hết hạn do hệ thống tự xử lý khi qua
    // ngày kết thúc (kèm quyết toán); kết thúc sớm phải đi qua luồng chấm dứt hợp đồng.
    if (typeof newStatus === "string" && newStatus.trim().toUpperCase() === "EXPIRED") {
      throw err(
        "Không thể đặt trạng thái hết hạn thủ công — hết hạn do hệ thống tự xử lý khi qua ngày kết thúc; muốn kết thúc sớm vui lòng dùng chức năng chấm dứt hợp đồng.",
        400,
      );
    }

    throw err(
      "Không thể chuyển hợp đồng sang trạng thái này",
      400,
    );
  },

  /**
   * Trước đây `data` đi thẳng vào repository không qua danh sách trường cho phép, nên một PT thật sự sở hữu hợp đồng có thể viết lại `price`,
   * `totalSessions` hay một trong ba tỷ lệ chia doanh thu của hợp đồng mà client đã chấp nhận (hoặc đã trả tiền). Giờ chỉ các trường mô tả
   * bên dưới mới sửa được, và chỉ khi hợp đồng còn PENDING_REVIEW: khi client đã chấp nhận/ký/trả tiền, họ dựa vào đúng thứ họ đã thấy
   * và nó không được đổi sau lưng họ.
   */
  async update(id: string, ptUserId: string, data: Record<string, unknown>) {
    const contract = await contractRepository.findById(id);
    if (!contract) throw err("Không tìm thấy hợp đồng", 404);
    if (contract.ptUserId !== ptUserId) {
      throw err("Chỉ huấn luyện viên mới sửa được hợp đồng này", 403);
    }
    assertNotSynthetic(contract);
    if (contract.status !== ContractStatus.PENDING_REVIEW) {
      throw err("Chỉ sửa được hợp đồng khi đang chờ huấn luyện viên xem xét", 400);
    }
    const EDITABLE_FIELDS = ["description", "notes", "terms"] as const;
    const patch: Record<string, unknown> = {};
    for (const field of EDITABLE_FIELDS) {
      if (field in data) patch[field] = data[field];
    }
    return contractRepository.update(id, patch);
  },

  async incrementSession(id: string, ptUserId: string) {
    const contract = await contractRepository.findById(id);
    if (!contract) throw err("Không tìm thấy hợp đồng", 404);
    if (contract.ptUserId !== ptUserId) {
      throw err("Chỉ huấn luyện viên mới ghi nhận được buổi tập", 403);
    }
    assertNotSynthetic(contract);
    if (contract.status !== "ACTIVE") {
      throw err("Hợp đồng chưa có hiệu lực hoặc đã kết thúc", 400);
    }
    const updated = await contractRepository.incrementSession(id);
    await this.checkAndCompleteContract(id);
    return updated;
  },

  // ── Hết hạn các hợp đồng quá hạn ───────────────────────────────────────
  /**
   * Hợp đồng quá endDate trước đây chỉ đổi sang EXPIRED mà không có dòng tiền nào: phần còn nằm trong ba bucket pending của các bên cho các
   * buổi chưa từng đặt cứ nằm đó mãi, và bất biến đối soát vẫn giữ (ký quỹ vẫn bằng tổng các quyền đòi) nhưng không ai rút được giá trị đó:
   * quyền đòi của PT/gym có thật nhưng không với tới được, vì không gì giải ngân nó ra khỏi pending.
   *
   * Quyết định chính sách (đã xác nhận với chủ sản phẩm, không tự nghĩ ra): hết hạn tự nhiên LUÔN tất toán kiểu 'EXPIRED' (không hoàn
   * tiền cho client): PT vắng mặt đã được đền bằng tiền ngay lúc xảy ra qua compensateNoShowMoney/compensatedSessions, không để tới khi hợp đồng
   * hết hạn, nên không còn trường hợp "hết hạn do lỗi PT" riêng nào phải phân biệt ở đây.
   *
   * Mỗi hợp đồng được tất toán độc lập, cùng kỷ luật với ptDeactivationService: một lỗi (payment-service không tới được, dữ liệu xấu) không được
   * chặn phần còn lại của sweep khỏi việc hết hạn những hợp đồng tất toán được.
   *
   * Cố ý KHÔNG bọc settleTracked (khác các tất toán cấp buổi do sweep thử lại): findExpiredContracts() truy vấn lại "vẫn ACTIVE, endDate đã qua"
   * ở mỗi tick, nên hợp đồng thất bại tick này sẽ được tìm lại và thử lại ở tick sau, không cần dòng theo dõi riêng, và khoá ổn định
   * `CONTRACT_TERMINATE:<contractId>` của terminateContractMoney đã khiến thử lại an toàn trước nguy cơ tất toán hai lần.
   */
  async expireContracts() {
    // Hợp đồng có PT bị hạn chế là PAUSED_BY_ADMIN (getEffectiveContractStatus): đồng hồ của nó dừng, nên không bao giờ được kết thúc thành EXPIRED,
    // vì sẽ tất toán với hoàn tiền bằng 0 và giao toàn bộ giá trị chưa dùng cho PT/gym/nền tảng, tức bắt client trả tiền cho thời gian bị tạm dừng.
    // Ngày kết thúc được dời về sau theo thời gian bị chặn khi hạn chế được gỡ.
    // Hợp đồng bị tạm dừng riêng (hạn chế phạm vi CONTRACT) cũng dừng đồng hồ như vậy, chỉ riêng hợp đồng đó.
    const restricted = await activeRestrictedPtUserIds();
    const expired = await contractRepository.findExpiredContracts(restricted, await activeRestrictedContractIds());
    let count = 0;
    for (const c of expired) {
      try {
        // Kiểm lại ngay trước lệnh tiền: một đợt đình chỉ có thể đã bắt đầu từ lúc danh sách được đọc.
        if (await isContractRestricted(c)) continue;
        await terminateContractMoney(c.id, "EXPIRED");
        count++;
      } catch (e) {
        logger.error({
          error: "Failed to settle an expired contract's money",
          contractId: c.id,
          message: (e as Error).message,
        });
      }
    }
    return count;
  },

  /**
   * Huỷ hợp đồng PENDING_PAYMENT quá hạn thanh toán (paymentDueAt đã qua). Chưa có đồng nào
   * được chuyển cho hợp đồng ở trạng thái này nên đây là huỷ thường — cùng dạng với
   * cancelContract (status CANCELLED + cancelledBy + cancellationReason + audit + thông báo),
   * không đi qua terminateContractMoney.
   *
   * Cập nhật có điều kiện (xem contractRepository.cancelIfPaymentOverdue): chỉ ăn nếu dòng vẫn
   * là PENDING_PAYMENT, chưa có paymentTransactionId và vẫn quá hạn ở thời điểm ghi — nên một
   * lần thanh toán vừa thành công không bao giờ bị biến thành "đã huỷ mà đã trả tiền".
   * Lỗi từng hợp đồng được bắt riêng để không chặn cả lượt.
   */
  async cancelOverduePaymentContracts(): Promise<number> {
    const overdue = await contractRepository.findOverduePendingPayment(new Date());
    let count = 0;
    for (const c of overdue) {
      try {
        const reason = `Quá hạn thanh toán ${CONTRACT_PAYMENT_DEADLINE_HOURS} giờ kể từ khi PT chấp nhận`;
        const { count: affected } = await contractRepository.cancelIfPaymentOverdue(
          c.id,
          new Date(),
          reason,
        );
        if (affected === 0) continue; // vừa được trả / huỷ ở nơi khác — không động vào
        count++;
        await auditContractStatus(
          SYSTEM_ACTOR,
          c.id,
          ContractStatus.PENDING_PAYMENT,
          ContractStatus.CANCELLED,
          { reason, cancelledBy: "SYSTEM", paymentDueAt: c.paymentDueAt?.toISOString() ?? null },
        );
        await Promise.all([
          notificationService
            .create({
              userId: c.clientUserId,
              text: "Hợp đồng PT của bạn đã bị huỷ vì quá hạn thanh toán. Bạn có thể gửi yêu cầu mới.",
              eventType: "CONTRACT_CANCELLED",
              entityType: "CONTRACT",
              entityId: c.id,
              link: "/client/contracts",
            })
            .catch(() => {}),
          notificationService
            .create({
              userId: c.ptUserId,
              text: "Hợp đồng đã bị huỷ vì học viên không thanh toán trong thời hạn.",
              eventType: "CONTRACT_CANCELLED",
              entityType: "CONTRACT",
              entityId: c.id,
              link: "/pt/contracts",
            })
            .catch(() => {}),
        ]);
      } catch (e) {
        logger.error({
          error: "Failed to cancel a payment-overdue contract",
          contractId: c.id,
          message: (e as Error).message,
        });
      }
    }
    return count;
  },

  /**
   * Sweep nhặt phần PT holdback của các hợp đồng ĐÃ KẾT THÚC. Holdback của hợp đồng đang chạy không bao giờ được giải phóng ở đây (không còn đồng hồ
   * nhàn rỗi): bản thân việc kết thúc trả lại mọi thứ không liên quan tới một mục chưa đối soát của hợp đồng, trong thao tác TERMINATE của
   * payment-service, và sweep này giải phóng phần còn giữ lại (một nghĩa vụ MỞ của hợp đồng, một buổi chưa quyết định) ngay khi hợp đồng đã
   * được đối soát, và tìm các hợp đồng mà việc kết thúc tới payment-service muộn hơn trạng thái (hoàn thành tự nhiên) để không cái nào kẹt.
   *
   * Với mỗi hợp đồng: hỏi payment-service giải phóng. Nó quyết định, dựa trên sổ cái của nó, việc giải phóng đã tới hạn chưa (đã ghi nhận việc kết thúc,
   * không còn gì của hợp đồng chưa đối soát), chuyển tiền trong cùng transaction làm rỗng HOLDBACK của hợp đồng (nên gọi lặp hay đồng thời đều không thấy gì),
   * và trả lời còn giữ bao nhiêu. Chỉ khi không còn gì bị giữ VÀ hợp đồng đã đối soát thì hợp đồng mới được đánh dấu (một cờ để sweep thôi hỏi; sổ cái vẫn
   * là nguồn quyết định số tiền). Z4: dấu đánh không phụ thuộc trạng thái hợp đồng, và không sao chép số tiền nào sang service này: không thể có
   * thứ được giải phóng mà không được ghi lại. Lỗi được bắt theo từng hợp đồng để một hợp đồng xấu không chặn cả lô. Trả về số hợp đồng lần chạy NÀY đã đóng.
   */
  async releaseDueHoldbacks(now: Date = new Date()): Promise<number> {
    const candidates = await contractRepository.findEndedHoldbackCandidates();
    let count = 0;
    for (const c of candidates) {
      try {
        const result = await releaseHoldbackMoney(c.id);
        if (!result) continue; // not payable (no transaction) - nothing to release
        if (!result.reconciled || Number(result.heldAfter) > 0) continue; // not due yet: asked again on the next tick
        const { count: marked } = await contractRepository.markHoldbackReleased(c.id, now);
        if (marked === 0) continue; // someone else recorded it first
        count++;
        logger.info(`[HoldbackSweep] Contract ${c.id} ended and reconciled - released ${result.released} to the PT, nothing is held any more`);
      } catch (e) {
        logger.error({
          error: "Failed to release an ended contract's PT holdback",
          contractId: c.id,
          message: (e as Error).message,
        });
      }
    }
    return count;
  },

  // ── Kiểm tra quan hệ (cho quyền gọi) ─────────────────────
  async checkRelationship(userAId: string, userBId: string) {
    // Gọi không còn cần hợp đồng, chỉ chặn nếu một trong hai tài khoản bị khoá.
    const [aActive, bActive] = await Promise.all([
      isUserActive(userAId),
      isUserActive(userBId),
    ]);
    const blocked = aActive === false || bActive === false;
    return { blocked };
  },

  // NỘI BỘ, fitness-service gọi để cấp quyền cho mọi yêu cầu PT/coach đọc dữ liệu client hoặc gán kế hoạch. Chặt chẽ: chỉ ACTIVE và chiều PT->client,
  // khác checkRelationship ở trên (không phân biệt chiều, gồm cả PENDING_SIGNATURE/COMPLETED: ổn cho điều kiện chat, không ổn cho
  // "PT này có được ghi dữ liệu tập luyện cho client này không").
  /** Danh sách học viên có thẩm quyền của một PT (chỉ hợp đồng ACTIVE). Nguồn duy nhất để fitness-service dựng cái nhìn xuyên nhiều client. */
  async listActiveClientIdsForPt(ptUserId: string) {
    return { clientUserIds: await contractRepository.findActiveClientIdsOfPt(ptUserId) };
  },

  async checkActivePtClientRelationship(ptUserId: string, clientUserId: string) {
    const contract = await contractRepository.findActivePtClientPair(ptUserId, clientUserId);
    // Hợp đồng PAUSED_BY_ADMIN không phải quan hệ huấn luyện đang hoạt động: fitness-service (hỏi trước mọi yêu cầu PT đọc dữ liệu / gán kế hoạch)
    // phải từ chối PT đang bị hạn chế.
    if (contract && (await getBlockingRestriction({ id: contract.id, ptUserId }))) {
      return { active: false, contractId: null, reason: "PT_RESTRICTED" as const };
    }
    return { active: !!contract, contractId: contract?.id ?? null };
  },

  /**
   * Một CUSTOMER được chat với PT đã APPROVED kể cả trước khi có hợp đồng (tìm hiểu / tư vấn trước khi mua). Trả một kết luận có cấu trúc
   * để bên gọi (chat-service) hiện được lý do rõ ràng nhưng không suy ra được trạng thái riêng tư khi bị từ chối.
   */
  async computeChatEligibility(
    fromUserId: string,
    toUserId: string,
  ): Promise<{
    allowed: boolean;
    reason:
      | "ACTIVE_CONTRACT"
      | "APPROVED_PT_DISCOVERY"
      | "INACTIVE_USER"
      | "NO_RELATIONSHIP_OR_NOT_APPROVED_PT";
  }> {
    // 1) Đã có quan hệ hợp đồng nào giữa hai bên thì luôn được phép.
    //    findRelationshipByPair khớp cả hai chiều và mọi trạng thái chưa kết thúc.
    const contract = await contractRepository.findRelationshipByPair(
      fromUserId,
      toUserId,
    );
    if (contract) {
      // Tôn trọng isActive của cả hai phía nếu biết. Import helper auth theo kiểu lazy để tránh vòng phụ thuộc module lúc khởi động.
      const [fromActive, toActive] = await Promise.all([
        isUserActive(fromUserId),
        isUserActive(toUserId),
      ]);
      if (fromActive === false || toActive === false) {
        return { allowed: false, reason: "INACTIVE_USER" };
      }
      return { allowed: true, reason: "ACTIVE_CONTRACT" };
    }

    // 2) Chưa có hợp đồng: chỉ cho phép nếu toUser là PT đã APPROVED và cả hai user đang hoạt động.
    const toApp = await profileRepository.findPTApplicationByUserId(toUserId);
    const toProfile = await profileRepository.findByUserId(toUserId);
    const isApprovedPT = !!toProfile?.isPT && toApp?.status === "APPROVED";
    if (!isApprovedPT) {
      return { allowed: false, reason: "NO_RELATIONSHIP_OR_NOT_APPROVED_PT" };
    }

    const [fromActive, toActive] = await Promise.all([
      isUserActive(fromUserId),
      isUserActive(toUserId),
    ]);
    if (fromActive === false || toActive === false) {
      return { allowed: false, reason: "INACTIVE_USER" };
    }
    return { allowed: true, reason: "APPROVED_PT_DISCOVERY" };
  },

  // ── Tổng hợp thu nhập của PT ──────────────────────────────────
  async getEarnings(ptUserId: string) {
    const contracts = (await contractRepository.findByPT(ptUserId)).filter((c) => !isSynthetic(c));
    const active = contracts.filter((c) => c.status === "ACTIVE");
    const completed = contracts.filter((c) => c.status === "COMPLETED");

    // Cộng bằng Decimal: đây là tổng tiền hiển thị cho PT, và số float bị trôi.
    const sumPrice = (list: typeof contracts) =>
      list.reduce((sum, c) => sum.plus(c.price ?? 0), new Prisma.Decimal(0));
    const totalEarned = Number(sumPrice(completed));
    const activeRevenue = Number(sumPrice(active));

    return {
      totalContracts: contracts.length,
      activeContracts: active.length,
      completedContracts: completed.length,
      totalEarned,
      activeRevenue,
    };
  },

  // ── Cổng thanh toán ──────────────────────────────────────────

  /** Client trả hợp đồng PENDING_PAYMENT bằng chuyển ví (client -> ví PT). */
  /**
   * Bắt đầu thanh toán cho một hợp đồng ở cổng người trả chọn.
   *
   * Trả về một URL chuyển hướng chứ không phải khoản thanh toán đã xong: client thanh toán với cổng, và hợp đồng chỉ thành ACTIVE khi payment-service
   * nhận webhook có chữ ký và đã chia giá vào ký quỹ và các bucket pending của các bên. Ở đây không đụng vào tiền: nếu đụng tức là
   * tin lời trình duyệt về chuyện tiền.
   */
  async pay(
    contractId: string, clientUserId: string, provider?: string, platform?: "web" | "mobile", returnBaseUrl?: string,
  ) {
    const contract = await contractRepository.findById(contractId);
    if (!contract) throw err("Không tìm thấy hợp đồng", 404);
    if (contract.clientUserId !== clientUserId)
      throw err("Bạn không có quyền thực hiện thao tác này", 403);
    assertNotSynthetic(contract);
    if (
      contract.status === ContractStatus.ACTIVE ||
      contract.paymentTransactionId
    ) {
      throw err("ALREADY_PAID", 409);
    }
    if (contract.status !== ContractStatus.PENDING_PAYMENT) {
      throw err("Hợp đồng ở trạng thái hiện tại không thể thanh toán", 400);
    }
    if (!contract.price) throw err("Hợp đồng chưa có giá", 400);

    // Không nhận khách mới với PT bị hạn chế: từ chối thanh toán TRƯỚC khi có checkout nào, nên client không bao giờ bị trừ tiền.
    // Hợp đồng giữ nguyên: hạn thanh toán vẫn chạy và sweep hạn có thể huỷ nó.
    await assertPtAcceptsNewBusiness(contract.ptUserId, "PAY_CONTRACT");

    // Quá hạn thanh toán thì từ chối ngay, không đợi sweep kịp huỷ.
    if (contract.paymentDueAt && contract.paymentDueAt.getTime() <= Date.now()) {
      throw codedErr(
        `Hợp đồng đã quá hạn thanh toán (${CONTRACT_PAYMENT_DEADLINE_HOURS} giờ kể từ khi PT chấp nhận) nên không thể thanh toán. Vui lòng tạo yêu cầu mới.`,
        409,
        PAYMENT_DEADLINE_PASSED,
      );
    }

    // Hợp đồng gắn gym: kiểm lại thoả thuận TRƯỚC khi tiền có thể di chuyển (checkout bên dưới là điểm đầu tiên chạm vào tiền của client).
    await assertGymStillAcceptsContract(contract);
    // Codex #6: và gói thành viên vẫn phải bao phủ cả hợp đồng có thời hạn cố định (từ chối thì không trừ gì).
    await assertGymContractStillCovered(contract, "CLIENT");

    // Mỗi lần thử có khoá riêng: một checkout bị bỏ dở không được chặn checkout mới, còn cổng tự chống bấm hai lần theo mã giao dịch.
    const attemptId = randomUUID();
    const idempotencyKey = `pt-contract:${contract.id}:attempt:${attemptId}`;

    const result = await paymentClient.checkout({
      relatedEntityId: contract.id,
      amount: Number(contract.price),
      rates: {
        platformRate: contract.platformRate.toString(),
        ptRate: contract.ptRate.toString(),
        gymRate: contract.gymRate.toString(),
      },
      parties: {
        ptUserId: contract.ptUserId,
        gymId: contract.gymId,
        clientUserId,
      },
      idempotencyKey,
      initiatedBy: clientUserId,
      provider,
      orderInfo: `Hop dong PT ${contract.packageName}`.slice(0, 100),
      platform,
      returnBaseUrl,
      entityOrigin: originOf(contract),
    });

    // Checkout đã khởi tạo thành công: từ giờ học viên có thể trả tiền thêm một lúc nữa, nên dời
    // hạn tới ít nhất now + grace (không bao giờ lùi hạn). Cập nhật có điều kiện — chỉ khi hợp
    // đồng còn PENDING_PAYMENT. Thất bại ở đây KHÔNG làm hỏng yêu cầu thanh toán (checkout đã
    // tạo, học viên cần link): chỉ log; hậu quả là hạn cũ giữ nguyên và sweep có thể huỷ hợp đồng
    // trong lúc checkout còn mở.
    if (contract.paymentDueAt) {
      try {
        const extendTo = new Date(Date.now() + CONTRACT_PAYMENT_CHECKOUT_GRACE_MINUTES * 60 * 1000);
        const once = checkoutExtensionOnce();
        if (!once) {
          logger.warn(
            { contractId: contract.id },
            "pay: CHECKOUT_EXTENSION_ONCE=false - the one-extension-per-contract rule (D13) is DISABLED, the payment deadline can be extended again and again",
          );
        }
        const { count } = await contractRepository.extendPaymentDueAt(contract.id, extendTo, { once });
        if (once && count === 0 && contract.paymentDueAt.getTime() < extendTo.getTime()) {
          logger.info({ contractId: contract.id }, "pay: payment deadline NOT extended again (CHECKOUT_EXTENSION_ONCE: one extension per contract)");
        }
      } catch (e) {
        logger.error(
          { contractId: contract.id, err: (e as Error)?.message },
          "pay: failed to extend paymentDueAt after checkout creation",
        );
      }
    }

    return {
      contract: await contractRepository.findById(contract.id),
      payment: result,
    };
  },

  /** Endpoint nội bộ /activate-after-payment gọi: kiểm giao dịch với payment-service trước khi làm gì. */
  async activateAfterPayment(contractId: string, transactionId: string) {
    const txn = await paymentClient.getTransaction(transactionId);
    if (
      !txn ||
      txn.status !== "PAID" ||
      txn.relatedEntityType !== "PT_CONTRACT" ||
      txn.relatedEntityId !== contractId
    ) {
      throw err("Không xác minh được giao dịch thanh toán", 400);
    }
    // A payment that was already in flight when the PT got restricted must not start a new contract:
    // answered with the definite 409 CONTRACT_NOT_ACTIVATABLE so payment-service refunds the client in
    // full (the existing path). A replay of a payment that ALREADY activated the contract (status
    // ACTIVE with this transaction) is not "new business" and falls through to the idempotent branch.
    // (prisma directly, like activateIfPendingGuarded below: this is a read of the row, not a repository seam)
    const beforeActivation = await prisma.contract.findUnique({ where: { id: contractId }, select: { status: true, ptUserId: true } });
    if (beforeActivation?.status === ContractStatus.PENDING_PAYMENT && (await getActiveRestriction(beforeActivation.ptUserId))) {
      logger.warn(
        { contractId, transactionId },
        "activate-after-payment: PT is restricted — refusing the activation, payment-service will refund the client",
      );
      throw Object.assign(
        err("Không thể kích hoạt hợp đồng bằng khoản thanh toán này (huấn luyện viên đang tạm thời không khả dụng)", 409),
        { code: CONTRACT_NOT_ACTIVATABLE, currentStatus: beforeActivation.status },
      );
    }
    // Một lần ghi có điều kiện (WHERE status = PENDING_PAYMENT) thay cho đọc-rồi-ghi: một lệnh huỷ
    // chen vào giữa không thể bị ghi đè thành ACTIVE. `flipped` chỉ đúng cho lần gọi thực sự
    // chuyển trạng thái — các lần webhook/sweep gọi lại không gửi lại email.
    const { contract: current, flipped } = await contractRepository.activateIfPendingGuarded(
      contractId,
      transactionId,
    );

    // Câu trả lời PHẢI phân biệt được cho payment-service (nó đã chuyển tiền vào escrow TRƯỚC khi
    // gọi tới đây): chỉ coi là kích hoạt khi hợp đồng đang ACTIVE bằng đúng giao dịch NÀY (vừa
    // chuyển, hoặc phát lại cùng giao dịch). Mọi trường hợp khác — đã huỷ/từ chối/hết hạn/hoàn
    // thành, chưa tới bước thanh toán, hoặc ACTIVE bằng một giao dịch KHÁC — là câu trả lời dứt
    // khoát "không kích hoạt được" (409), không phải lỗi 5xx, để payment-service hoàn tiền cho
    // học viên thay vì đánh dấu đã kích hoạt rồi để tiền kẹt.
    const activatedByThisPayment =
      current?.status === ContractStatus.ACTIVE && current.paymentTransactionId === transactionId;
    if (!activatedByThisPayment) {
      const currentStatus = current?.status ?? "NOT_FOUND";
      logger.warn(
        { contractId, transactionId, currentStatus, activePaymentTransactionId: current?.paymentTransactionId ?? null },
        "activate-after-payment: contract cannot be activated by this payment — payment-service will refund it",
      );
      throw Object.assign(
        err("Không thể kích hoạt hợp đồng bằng khoản thanh toán này vì hợp đồng không còn ở trạng thái chờ thanh toán", 409),
        { code: CONTRACT_NOT_ACTIVATABLE, currentStatus },
      );
    }
    const activated = current;

    // Connect the PT and the client in chat (conversation + one system line). Best-effort and idempotent: never throws,
    // never affects the activation, and runs on a webhook replay too so a chat-service that was OFF the first time is
    // caught up (the system line is keyed by contract id, so nothing is posted twice).
    await connectContractPartiesInChat(activated);

    // Payment confirmation is where the two parties currently have the least confirmation
    // they've actually got a deal — send the notice here. Only on the transition that
    // actually just happened: activateIfPending is called again on webhook retries, and a
    // retry must not re-email both parties.
    if (flipped) {
      const [ptInfo, clientInfo] = await Promise.all([
        getUserInfo(activated.ptUserId),
        getUserInfo(activated.clientUserId),
      ]);
      const subject = `Hợp đồng "${activated.packageName}" đã được kích hoạt`;
      const body = (name: string) =>
        [
          `Chào ${name},`,
          "",
          `Hợp đồng "${activated.packageName}" (${activated.totalSessions} buổi) đã thanh toán thành công và chính thức có hiệu lực.`,
          `Số tiền: ${Number(activated.price).toLocaleString("vi-VN")}đ.`,
          "",
          "Hai bên có thể bắt đầu đặt lịch buổi tập.",
        ].join("\n");
      if (clientInfo?.email) {
        await sendConfirmationEmail(clientInfo.email, subject, body(fullName(clientInfo, "bạn")));
      }
      if (ptInfo?.email) {
        await sendConfirmationEmail(ptInfo.email, subject, body(fullName(ptInfo, "bạn")));
      }
    }

    return activated;
  },

  /** Called by the internal /cancel-after-refund endpoint — verifies both transactions first. */
  async cancelAfterRefund(
    contractId: string,
    originalTransactionId: string,
    refundTransactionId: string,
  ) {
    const [original, refund] = await Promise.all([
      paymentClient.getTransaction(originalTransactionId),
      paymentClient.getTransaction(refundTransactionId),
    ]);
    if (
      !original ||
      original.status !== "REFUNDED" ||
      original.relatedEntityId !== contractId
    ) {
      throw err("Không xác minh được giao dịch gốc", 400);
    }
    if (
      !refund ||
      refund.status !== "PAID" ||
      refund.refundOfTransactionId !== originalTransactionId
    ) {
      throw err("Không xác minh được giao dịch hoàn tiền", 400);
    }
    return contractRepository.cancelAfterRefund(contractId);
  },
};
