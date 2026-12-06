/**
 * Marketplace rework: Personalized PT Service (spec mục VI-XXII).
 *
 * Nửa còn lại của marketplace, khác về cấu trúc với PublishedPlan/TrainingPackage của marketplace.service.ts
 * (bán CÙNG MỘT plan cố định cho mọi người mua): ở đây PT bán thời gian/chuyên môn/khả năng cá nhân hoá, và plan
 * được tạo riêng cho từng người mua sau bước Intake, qua chuỗi Draft -> Revision -> Accept.
 *
 * Cố ý dùng lại thay vì viết trùng:
 *  - kiểm tra tương đương assertApprovedPtSeller (fetchPtMarketplaceEligibility)
 *  - Contract (user-service) làm "khung phân quyền PT-client", qua createMarketplaceContract: khi Intake của đơn được
 *    gửi, TOÀN BỘ bề mặt PT-client hiện có (coach.service.ts, điều kiện chat) chạy được cho cặp buyer/seller này mà
 *    không cần thêm code phân quyền mới.
 *  - workoutService.createManualProgram (fitness-service), qua endpoint nội bộ /workouts/manual-program, để đưa bản
 *    draft đã ACCEPTED vào training cycle thật của buyer, cùng đường commit mà PT coaching theo Contract đang dùng.
 *  - Checkout cổng thanh toán thật + escrow (P0 cụm C2/C3), cùng pipeline PT_CONTRACT và GYM_MEMBERSHIP: paymentClient.checkout
 *    mở thanh toán qua cổng, tiền vào các bucket PENDING của PT/nền tảng khi webhook payment-service xác nhận
 *    (settleContractPayment, không phụ thuộc loại giao dịch nên không cần code riêng cho personalized-service), và
 *    releaseOrder/refundOrder của personalized-service-ledger.service.ts (payment-service) chuyển tiền sang AVAILABLE
 *    khi chấp nhận, hoặc trả lại client khi huỷ/admin hoàn tiền. Các bản cũ của file này dùng chuyển ví-sang-ví,
 *    trả ngay vào số dư AVAILABLE của seller: sai hai lần, vì cần ví người mua đã có số dư (đã tắt nạp ví) và trả
 *    seller đủ tiền trước khi người mua chấp nhận bất cứ gì.
 */
import { randomUUID } from "crypto";
import { logger } from "@gym-coach/shared";
import { prisma } from "../repositories/conversation.repository";
import { ApiError } from "../errors/api-error";
import { fetchPtMarketplaceEligibility } from "../clients/user.client";
import { createMarketplaceContract, hasStandingPtContract } from "../clients/user.client";
import { paymentClient, PaymentClientError } from "../clients/payment.client";
import { commitPersonalizedPlan } from "../clients/fitness.client";

/**
 * Câu trả lời "không" dứt khoát của activateAfterPayment (FH-5 / R2): đơn đã bị huỷ khi người mua còn ở cổng thanh toán,
 * nên khoản thanh toán này không thể kích hoạt nó. Route nội bộ trả 409 { error: { code: "NOT_ACTIVATABLE" } };
 * payment-service coi đúng mã này là "hoàn tiền cho client" (activateOrRefund trong reconciliation.service.ts).
 * Cố ý không phải ApiError: nó không bao giờ được lọt ra error handler công khai như một lỗi chung. Giữ mã này
 * đồng bộ với payment-service.
 */
export const NOT_ACTIVATABLE = "NOT_ACTIVATABLE";
export class PersonalizedOrderNotActivatableError extends Error {
  readonly code = NOT_ACTIVATABLE;
  constructor(readonly currentStatus: string) {
    super(`Order cannot be activated by this payment (status ${currentStatus})`);
    this.name = "PersonalizedOrderNotActivatableError";
  }
}

/**
 * Điểm chèn cho test, cùng lý do với marketplaceDeps (marketplace.service.ts). Gồm cả các hàm thanh toán (khác
 * marketplace.service.ts, nơi gọi paymentClient trực tiếp và không có test đường mua) để test không phụ thuộc cổng/ví thật.
 */
export const personalizedServiceDeps = {
  fetchPtMarketplaceEligibility,
  createMarketplaceContract,
  hasStandingPtContract,
  commitPersonalizedPlan,
  checkout: paymentClient.checkout,
  getTransaction: paymentClient.getTransaction,
  releaseOrder: paymentClient.releaseOrder,
  refundOrder: paymentClient.refundOrder,
};

/** Các trạng thái duy nhất được phép mở dispute, xem openDispute. */
export const DISPUTABLE_ORDER_STATUSES = [
  "INTAKE_SUBMITTED",
  "PT_REVIEWING",
  "IN_PROGRESS",
  "DRAFT_DELIVERED",
  "REVISION_REQUESTED",
  "REVISION_IN_PROGRESS",
  "ACCEPTED",
  "ACTIVE",
] as const;

/**
 * P0 cụm C3: phần nền tảng giữ lại của một đơn Personalized Service. Sàn 10%, cùng PT contract và gym membership
 * (đọc từ env PLATFORM_COMMISSION_RATE; giá trị không hợp lệ hoặc dưới 10% thì dùng 10%).
 */
const PLATFORM_RATE = (() => {
  const raw = Number(process.env.PLATFORM_COMMISSION_RATE ?? "0.10");
  return (Number.isFinite(raw) && raw >= 0.1 && raw <= 1 ? raw : 0.1).toFixed(4);
})();

/**
 * Người mua có bao lâu để chấp nhận hoặc yêu cầu sửa trước khi draft đã giao tự được chấp nhận thay họ. Tương ứng
 * SESSION_AUTO_CONFIRM_DAYS của user-service, cùng lý do: PT không được bị bỏ không được ghi nhận mãi vì người mua im lặng.
 */
export const AUTO_ACCEPT_DAYS = Number(process.env.PERSONALIZED_SERVICE_AUTO_ACCEPT_DAYS ?? "3");
const AUTO_ACCEPT_MS = AUTO_ACCEPT_DAYS * 24 * 60 * 60 * 1000;

// Chỉ PT đã được duyệt (kiểm qua user-service) mới tạo/bán được Personalized PT Service; không thì 403.
async function assertApprovedPt(sellerId: string) {
  const eligibility = await personalizedServiceDeps.fetchPtMarketplaceEligibility(sellerId);
  if (!eligibility?.isApprovedPt) {
    throw new ApiError(
      "PERSONALIZED_SERVICE_FORBIDDEN",
      "Only approved Personal Trainer accounts can create a Personalized PT Service",
      403,
    );
  }
  return eligibility;
}

// §XIV: tập danh mục đồng ý (consent) CỐ ĐỊNH, đóng kín mà người mua có thể chọn. Không bao giờ là chuỗi tự do: chuỗi
// tuỳ ý nghĩa là backend không ép được "PT chỉ thấy đúng phần đã đồng ý".
export const CONSENT_CATEGORIES = [
  "basic_info",
  "training_goals",
  "experience",
  "equipment",
  "injuries_limitations",
  "workout_history",
  "inbody",
  "training_cycle",
  "session_feedback",
  "nutrition_preferences",
] as const;
export type ConsentCategory = (typeof CONSENT_CATEGORIES)[number];

function assertValidConsentCategories(categories: unknown): asserts categories is ConsentCategory[] {
  if (!Array.isArray(categories) || categories.some((c) => !CONSENT_CATEGORIES.includes(c))) {
    throw new ApiError("VALIDATION_ERROR", "consentCategories must be a subset of the known categories", 400);
  }
}

// §XIV: "PT chỉ xem dữ liệu trong relationship/order hợp lệ" áp ở mức TRƯỜNG, không chỉ "đã đồng ý ít nhất một danh mục":
// intakeData là một blob JSON tự do (form intake gồm nhiều phần, xem doc của submitIntake vì sao không dùng dạng quan hệ
// cố định), nên trả cả blob cho PT bất kể danh mục nào được tick sẽ lộ những trường client chưa đồng ý chia sẻ. Bảng này
// ánh xạ mỗi trường intake đã biết sang danh mục consent bao phủ nó; trường KHÔNG có trong bảng coi là không được phép
// và bị cắt bỏ khi trả cho PT (fail closed, không bao giờ fail open).
const INTAKE_FIELD_TO_CONSENT_CATEGORY: Record<string, ConsentCategory> = {
  age: "basic_info",
  gender: "basic_info",
  heightCm: "basic_info",
  weight: "basic_info",
  targetWeight: "basic_info",
  notes: "basic_info",
  goal: "training_goals",
  experienceLevel: "experience",
  daysPerWeek: "training_goals",
  sessionDuration: "training_goals",
  trainingLocation: "equipment",
  equipment: "equipment",
  injuries: "injuries_limitations",
  currentPerformance: "experience",
  workoutHistory: "workout_history",
  inbody: "inbody",
  trainingCycle: "training_cycle",
  sessionFeedback: "session_feedback",
  nutritionPreferences: "nutrition_preferences",
  foodAllergies: "nutrition_preferences",
  dislikedFoods: "nutrition_preferences",
  mealsPerDay: "nutrition_preferences",
};

// Lọc intakeData cho PT: chỉ giữ trường thuộc danh mục buyer đã đồng ý; trường không có trong bảng ánh xạ bị bỏ.
function filterIntakeDataForPt(intakeData: unknown, consentCategories: unknown): Record<string, unknown> | null {
  if (!intakeData || typeof intakeData !== "object") return null;
  const consented = new Set(Array.isArray(consentCategories) ? consentCategories : []);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(intakeData as Record<string, unknown>)) {
    const category = INTAKE_FIELD_TO_CONSENT_CATEGORY[key];
    if (category && consented.has(category)) out[key] = value;
  }
  return out;
}

export const personalizedServiceService = {
  // PT: tạo / quản lý listing
  async createService(
    sellerId: string,
    input: {
      serviceType: string;
      title: string;
      description?: string;
      price: number;
      deliverables: string[];
      revisionLimit?: number | null;
      initialDeliveryDays: number;
      supportWeeks?: number | null;
      targetGoal?: string;
      targetLevel?: string;
    },
  ) {
    await assertApprovedPt(sellerId);
    return prisma.personalizedService.create({
      data: {
        sellerId,
        serviceType: input.serviceType as any,
        title: input.title,
        description: input.description,
        price: input.price,
        deliverables: input.deliverables as any,
        revisionLimit: input.revisionLimit ?? null,
        initialDeliveryDays: input.initialDeliveryDays,
        supportWeeks: input.supportWeeks ?? null,
        targetGoal: input.targetGoal,
        targetLevel: input.targetLevel,
      },
    });
  },

  async listMyServices(sellerId: string) {
    return prisma.personalizedService.findMany({
      where: { sellerId },
      orderBy: { createdAt: "desc" },
    });
  },

  async archiveService(id: string, sellerId: string) {
    const svc = await prisma.personalizedService.findUnique({ where: { id } });
    if (!svc) throw new ApiError("PERSONALIZED_SERVICE_NOT_FOUND", "Service not found", 404);
    if (svc.sellerId !== sellerId) throw new ApiError("PERSONALIZED_SERVICE_FORBIDDEN", "You do not own this service", 403);
    return prisma.personalizedService.update({ where: { id }, data: { status: "ARCHIVED" } });
  },

  // Duyệt + chi tiết (công khai, hướng tới người mua)
  async browseServices(params: { serviceType?: string; goal?: string; level?: string; page?: number; limit?: number }) {
    const page = Math.max(1, params.page ?? 1);
    const limit = Math.min(50, Math.max(1, params.limit ?? 20));
    const where = {
      status: "ACTIVE" as const,
      ...(params.serviceType ? { serviceType: params.serviceType as any } : {}),
      ...(params.goal ? { targetGoal: params.goal } : {}),
      ...(params.level ? { targetLevel: params.level } : {}),
    };
    const [items, total] = await Promise.all([
      prisma.personalizedService.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.personalizedService.count({ where }),
    ]);
    // §IX: người mua cần đánh giá độ tin cậy của PT ngay trên thẻ, không chỉ sau khi bấm vào. Lấy hàng loạt thông tin
    // eligibility/hiển thị cho các seller riêng biệt của trang này thôi (không phải cả catalog).
    const sellerIds = [...new Set(items.map((i) => i.sellerId))];
    const sellers = await Promise.all(sellerIds.map((id) => personalizedServiceDeps.fetchPtMarketplaceEligibility(id)));
    const sellerById = new Map(sellerIds.map((id, i) => [id, sellers[i]]));
    // Phòng thủ nhiều lớp, cùng lý do với bộ lọc lúc đọc của isWeeklyScheduleAdoptable ở marketplace.service.ts:
    // createService chỉ kiểm isApprovedPt lúc ĐĂNG. Sau đó seller có thể bị thu hồi duyệt, và cũng để chặn listing có
    // sellerId không còn là user thật (dòng mồ côi). Dù lý do nào, browse() không bao giờ hiện listing trả phí của
    // seller không còn là PT đã duyệt, dù lúc tạo thì hợp lệ.
    const eligibleItems = items.filter((i) => sellerById.get(i.sellerId)?.isApprovedPt);
    return {
      items: eligibleItems.map((i) => ({ ...i, seller: sellerById.get(i.sellerId) ?? null })),
      // `total` là số dòng ACTIVE thô qua mọi trang (khớp truy vấn COUNT ở trên), không phải số dòng đủ điều kiện: tính đúng
      // số đó nghĩa là phải xác định eligibility của seller cho mọi dòng khớp thay vì chỉ trang này. Dòng không đủ điều kiện
      // hiếm (thu hồi duyệt) và vẫn bị loại khỏi `items` ở mọi trang, đó mới là phần quan trọng với người mua; `total` vì thế
      // có thể hơi lớn hơn thực tế.
      total,
      page,
      limit,
    };
  },

  async getServiceDetail(id: string) {
    const service = await prisma.personalizedService.findFirst({ where: { id, status: "ACTIVE" } });
    if (!service) throw new ApiError("PERSONALIZED_SERVICE_NOT_FOUND", "Service not found", 404);
    const seller = await personalizedServiceDeps.fetchPtMarketplaceEligibility(service.sellerId);
    return { ...service, seller };
  },

  // Mua (P0 cụm C2/C3)
  /**
   * Mở checkout qua cổng thanh toán thay vì chuyển ví-sang-ví tức thì. Cách cũ cần ví CLIENT của người mua đã có đủ số dư,
   * mà nạp ví đã tắt (ví chỉ còn nhận hoàn tiền/bồi thường), nên người mua có ví trống không thể mua. Đơn được tạo ở
   * PENDING_PAYMENT và chỉ mở Intake khi webhook payment-service xác nhận thanh toán và gọi activateAfterPayment, giống hệt
   * cách mua PT-contract và gym-membership.
   *
   * Trả đơn kèm thông tin redirect/QR của cổng, không phải một giao dịch đã chốt: người gọi phải chuyển người mua tới
   * `payment.redirectUrl` (hoặc hiện `payment.qrCodeUrl`), cùng dạng với membershipService.purchase của gym-service.
   */
  async purchaseService(
    serviceId: string, buyerId: string, provider?: string, platform?: "web" | "mobile", returnBaseUrl?: string,
  ) {
    const service = await prisma.personalizedService.findFirst({ where: { id: serviceId, status: "ACTIVE" } });
    if (!service) throw new ApiError("PERSONALIZED_SERVICE_NOT_FOUND", "Service not found or no longer for sale", 404);
    if (service.sellerId === buyerId) {
      throw new ApiError("PERSONALIZED_SERVICE_FORBIDDEN", "You cannot purchase your own service", 403);
    }
    // Phòng thủ nhiều lớp: createService đã chặn rồi, nhưng PT có thể đã bị thu hồi duyệt kể từ lúc đăng.
    await assertApprovedPt(service.sellerId);

    // BR-27, trước khi có đơn hay thanh toán nào: người mua đã có PT contract còn hiệu lực với PT này (đã yêu cầu, chờ thanh
    // toán, hoặc đang chạy) thì không được có thêm contract thứ hai song song (và yêu cầu thanh toán thứ hai) bằng cách mua
    // personalized service của cùng PT. Fail closed: không kiểm được thì không bắt đầu mua. (Contract thật chỉ được tạo sau khi
    // thanh toán, lúc đó từ chối sẽ làm kẹt tiền.)
    let standingContract: boolean;
    try {
      standingContract = await personalizedServiceDeps.hasStandingPtContract({ ptUserId: service.sellerId, clientUserId: buyerId });
    } catch (err) {
      logger.warn({ err: (err as Error).message, serviceId }, "[personalized-service] standing-contract check unavailable");
      throw new ApiError("PERSONALIZED_SERVICE_CONTRACT_CHECK_UNAVAILABLE", "Cannot verify your existing coaching contracts right now - please try again shortly", 503);
    }
    if (standingContract) {
      throw new ApiError("PERSONALIZED_SERVICE_PT_CONTRACT_EXISTS", "You already have an active or pending contract with this PT", 409);
    }

    // §XXXVIII: chụp ảnh (snapshot) điều khoản của dịch vụ NGAY BÂY GIỜ, bất biến, vào đơn. Cả tỷ lệ chia
    // (platformRateSnapshot/ptRateSnapshot): đổi PLATFORM_COMMISSION_RATE sau này không bao giờ làm đổi cách chia của đơn
    // đang chạy hay đã chốt.
    const order = await prisma.personalizedServiceOrder.create({
      data: {
        serviceId: service.id,
        sellerId: service.sellerId,
        buyerId,
        status: "PENDING_PAYMENT",
        titleSnapshot: service.title,
        descriptionSnapshot: service.description,
        serviceTypeSnapshot: service.serviceType,
        deliverablesSnapshot: service.deliverables as any,
        revisionLimitSnapshot: service.revisionLimit,
        initialDeliveryDaysSnapshot: service.initialDeliveryDays,
        supportWeeksSnapshot: service.supportWeeks,
        priceAtPurchase: service.price,
        platformRateSnapshot: Number(PLATFORM_RATE),
        ptRateSnapshot: 1 - Number(PLATFORM_RATE),
      },
    });

    // Mỗi lần mua sinh idempotencyKey mới (có randomUUID); chống mua trùng dựa vào trạng thái đơn, không phải key này.
    const idempotencyKey = `personalized-service:${order.id}:checkout:${randomUUID()}`;
    const payment = await personalizedServiceDeps.checkout({
      orderId: order.id,
      sellerId: service.sellerId,
      buyerId,
      amount: service.price,
      platformRate: PLATFORM_RATE,
      idempotencyKey,
      provider,
      orderInfo: `Personalized service ${order.id}`.slice(0, 100),
      platform,
      returnBaseUrl,
    });

    const updated = await prisma.personalizedServiceOrder.update({
      where: { id: order.id },
      data: { paymentTransactionId: payment.transactionId },
    });

    return { order: updated, payment };
  },

  /**
   * payment-service gọi khi webhook đã ký của cổng thanh toán xác nhận thanh toán (xem settlePurchase trong
   * webhook.service.ts -> callActivateEndpoint trong reconciliation.service.ts). Tự xác minh giao dịch thay vì tin người gọi
   * mù quáng, đúng kỷ luật của contractService.activateAfterPayment. Idempotent: webhook gửi lại (hoặc quét đối soát) sau khi
   * đơn đã kích hoạt không còn gì PENDING_PAYMENT để chuyển, chỉ trả dòng hiện tại.
   */
  async activateAfterPayment(orderId: string, transactionId: string) {
    const txn = await personalizedServiceDeps.getTransaction(transactionId);
    if (
      !txn ||
      txn.status !== "PAID" ||
      txn.relatedEntityType !== "PERSONALIZED_SERVICE_PURCHASE" ||
      txn.relatedEntityId !== orderId
    ) {
      throw new ApiError("PERSONALIZED_SERVICE_ACTIVATION_FAILED", "Transaction verification failed", 400);
    }

    // §XIII: không bao giờ giao ngay một plan chung chung: mua chỉ mở Intake, chưa có gì về nội dung coaching thật.
    const flipped = await prisma.personalizedServiceOrder.updateMany({
      where: { id: orderId, status: "PENDING_PAYMENT" },
      data: { status: "INTAKE_PENDING" },
    });
    const current = await prisma.personalizedServiceOrder.findUnique({ where: { id: orderId } });
    if (!current) {
      // Chưa biết, không phải "không": payment-service sẽ thử lại (và không hoàn tiền vì lý do này).
      throw new ApiError("PERSONALIZED_SERVICE_ORDER_NOT_FOUND", "Order not found", 404);
    }
    if (flipped.count === 1) return current;

    // FH-5 / R2: không có gì được chuyển trạng thái. payment-service ĐÃ đưa tiền vào escrow trước khi gọi ta, nên trả "ok" cho
    // đơn mà khoản thanh toán này không kích hoạt sẽ làm tiền client kẹt. Đơn CANCELLED do người mua huỷ khi còn PENDING_PAYMENT
    // (cumulativeRefundedAmount === 0: cancelOrder chỉ ghi hoàn tiền với đơn đã trả) là "không" dứt khoát -> 409 NOT_ACTIVATABLE
    // -> payment-service hoàn đủ cho client. Mọi trường hợp khác (đã qua PENDING_PAYMENT = phát lại kích hoạt này, hoặc đơn đã
    // được trả tiền lại bởi một lần huỷ/hoàn tiền có thanh toán) vẫn là thành công idempotent như trước.
    if (current.status === "CANCELLED" && current.cumulativeRefundedAmount <= 0) {
      throw new PersonalizedOrderNotActivatableError(current.status);
    }
    return current;
  },

  async listMyOrders(buyerId: string) {
    return prisma.personalizedServiceOrder.findMany({ where: { buyerId }, orderBy: { purchasedAt: "desc" } });
  },

  async listOrdersForSeller(sellerId: string) {
    await assertApprovedPt(sellerId);
    return prisma.personalizedServiceOrder.findMany({ where: { sellerId }, orderBy: { purchasedAt: "desc" } });
  },

  async getOrder(orderId: string, requesterId: string) {
    const order = await prisma.personalizedServiceOrder.findUnique({
      where: { id: orderId },
      include: { revisionRequests: { orderBy: { createdAt: "desc" } } },
    });
    if (!order) throw new ApiError("PERSONALIZED_SERVICE_ORDER_NOT_FOUND", "Order not found", 404);
    if (order.buyerId !== requesterId && order.sellerId !== requesterId) {
      throw new ApiError("PERSONALIZED_SERVICE_ORDER_FORBIDDEN", "You are not part of this order", 403);
    }
    // Người mua luôn thấy intake đầy đủ như đã nhập. PT CHỈ thấy các trường thuộc danh mục buyer thực sự đồng ý; xem doc của
    // filterIntakeDataForPt.
    if (requesterId === order.sellerId) {
      return { ...order, intakeData: filterIntakeDataForPt(order.intakeData, order.consentCategories) as any };
    }
    return order;
  },

  // Intake + consent (§XIII/§XIV)
  async submitIntake(
    orderId: string,
    buyerId: string,
    input: { intakeData: Record<string, unknown>; consentCategories: string[] },
  ) {
    const order = await prisma.personalizedServiceOrder.findUnique({ where: { id: orderId } });
    if (!order) throw new ApiError("PERSONALIZED_SERVICE_ORDER_NOT_FOUND", "Order not found", 404);
    if (order.buyerId !== buyerId) throw new ApiError("PERSONALIZED_SERVICE_ORDER_FORBIDDEN", "You do not own this order", 403);
    if (order.status !== "INTAKE_PENDING") {
      throw new ApiError("PERSONALIZED_SERVICE_ORDER_INVALID_STATE", `Cannot submit intake in status ${order.status}`, 409);
    }
    assertValidConsentCategories(input.consentCategories);
    if (input.consentCategories.length === 0) {
      throw new ApiError("VALIDATION_ERROR", "At least one consent category must be selected to share data with the PT", 400);
    }

    // §XII: đây là lời gọi DUY NHẤT bật toàn bộ bề mặt phân quyền PT-client hiện có cho cặp này. Nếu lỗi thì cả lần gửi lỗi:
    // đơn không bao giờ được ở trạng thái "đã gửi intake" mà PT lại không có cách được phân quyền để đọc.
    const contractId = await personalizedServiceDeps.createMarketplaceContract({
      ptUserId: order.sellerId,
      clientUserId: order.buyerId,
      packageName: order.titleSnapshot,
      description: order.descriptionSnapshot ?? undefined,
      price: order.priceAtPurchase,
      paymentTransactionId: order.paymentTransactionId ?? undefined,
    });

    const now = new Date();
    const deadline = new Date(now.getTime() + order.initialDeliveryDaysSnapshot * 24 * 60 * 60 * 1000);

    return prisma.personalizedServiceOrder.update({
      where: { id: orderId },
      data: {
        status: "INTAKE_SUBMITTED",
        intakeData: input.intakeData as any,
        consentCategories: input.consentCategories as any,
        intakeSubmittedAt: now,
        contractId,
        initialDeliveryDeadline: deadline,
      },
    });
  },

  // PT workspace (§XV)
  async startReview(orderId: string, sellerId: string) {
    const order = await this.assertSellerOwnsOrder(orderId, sellerId);
    if (order.status !== "INTAKE_SUBMITTED") {
      throw new ApiError("PERSONALIZED_SERVICE_ORDER_INVALID_STATE", `Cannot start review in status ${order.status}`, 409);
    }
    return prisma.personalizedServiceOrder.update({ where: { id: orderId }, data: { status: "PT_REVIEWING" } });
  },

  async assertSellerOwnsOrder(orderId: string, sellerId: string) {
    const order = await prisma.personalizedServiceOrder.findUnique({ where: { id: orderId } });
    if (!order) throw new ApiError("PERSONALIZED_SERVICE_ORDER_NOT_FOUND", "Order not found", 404);
    if (order.sellerId !== sellerId) throw new ApiError("PERSONALIZED_SERVICE_ORDER_FORBIDDEN", "You are not the PT for this order", 403);
    return order;
  },

  async assertBuyerOwnsOrder(orderId: string, buyerId: string) {
    const order = await prisma.personalizedServiceOrder.findUnique({ where: { id: orderId } });
    if (!order) throw new ApiError("PERSONALIZED_SERVICE_ORDER_NOT_FOUND", "Order not found", 404);
    if (order.buyerId !== buyerId) throw new ApiError("PERSONALIZED_SERVICE_ORDER_FORBIDDEN", "You do not own this order", 403);
    return order;
  },

  // Giao draft (§XVII/§XIX)
  // Mỗi lần giao là một dòng version MỚI bất biến (personalized_service_plan_versions), không bao giờ ghi đè: bản giao lại sau
  // khi sửa không được xoá cái người mua đã xem và yêu cầu sửa. Order.draftContent/draftVersion giữ vai trò con trỏ "mới nhất"
  // rẻ cho UI của người mua/PT chỉ cần draft hiện tại.
  async deliverDraft(orderId: string, sellerId: string, draftContent: unknown) {
    const order = await this.assertSellerOwnsOrder(orderId, sellerId);
    if (!["PT_REVIEWING", "IN_PROGRESS", "REVISION_IN_PROGRESS"].includes(order.status)) {
      throw new ApiError("PERSONALIZED_SERVICE_ORDER_INVALID_STATE", `Cannot deliver a draft in status ${order.status}`, 409);
    }
    const nextVersion = order.draftVersion + 1;

    // Yêu cầu sửa chưa giải quyết gần nhất (nếu lần giao này là phản hồi cho nó) trở thành changeReason của version này và được
    // đánh dấu đã giải quyết: bằng chứng cụ thể vì sao v(n) khác v(n-1).
    const pendingRevision = await prisma.personalizedServiceRevisionRequest.findFirst({
      where: { orderId, resolvedAt: null },
      orderBy: { createdAt: "desc" },
    });

    const [, , updated] = await prisma.$transaction([
      prisma.personalizedServicePlanVersion.updateMany({
        where: { orderId, status: "DELIVERED" },
        data: { status: "SUPERSEDED" },
      }),
      prisma.personalizedServicePlanVersion.create({
        data: {
          orderId,
          version: nextVersion,
          content: draftContent as any,
          status: "DELIVERED",
          createdBy: sellerId,
          changeReason: pendingRevision?.comment,
        },
      }),
      prisma.personalizedServiceOrder.update({
        where: { id: orderId },
        data: {
          status: "DRAFT_DELIVERED",
          draftContent: draftContent as any,
          draftVersion: nextVersion,
          // P0 cụm C3: bắt đầu (hoặc bắt đầu lại, khi giao lại sau yêu cầu sửa) đồng hồ tự chấp nhận: PT không được chờ mãi một
          // người mua không bao giờ phản hồi.
          autoAcceptDeadline: new Date(Date.now() + AUTO_ACCEPT_MS),
        },
      }),
    ]);

    if (pendingRevision) {
      await prisma.personalizedServiceRevisionRequest.update({
        where: { id: pendingRevision.id },
        data: { resolvedAt: new Date() },
      });
    }

    return updated;
  },

  // §XVIII: toàn bộ lịch sử version, chỉ buyer hoặc seller của đơn xem được.
  async listPlanVersions(orderId: string, requesterId: string) {
    const order = await prisma.personalizedServiceOrder.findUnique({ where: { id: orderId } });
    if (!order) throw new ApiError("PERSONALIZED_SERVICE_ORDER_NOT_FOUND", "Order not found", 404);
    if (order.buyerId !== requesterId && order.sellerId !== requesterId) {
      throw new ApiError("PERSONALIZED_SERVICE_ORDER_FORBIDDEN", "You are not part of this order", 403);
    }
    return prisma.personalizedServicePlanVersion.findMany({
      where: { orderId },
      orderBy: { version: "desc" },
    });
  },

  // Yêu cầu sửa (§XX)
  async requestRevision(orderId: string, buyerId: string, input: { category: string; comment: string }) {
    const order = await this.assertBuyerOwnsOrder(orderId, buyerId);
    if (order.status !== "DRAFT_DELIVERED") {
      throw new ApiError("PERSONALIZED_SERVICE_ORDER_INVALID_STATE", "A revision can only be requested after a draft has been delivered", 409);
    }
    if (order.revisionLimitSnapshot != null && order.revisionCount >= order.revisionLimitSnapshot) {
      throw new ApiError(
        "PERSONALIZED_SERVICE_REVISION_LIMIT_REACHED",
        `This package includes ${order.revisionLimitSnapshot} revision(s), already used`,
        409,
      );
    }
    await prisma.personalizedServiceRevisionRequest.create({
      data: { orderId, category: input.category as any, comment: input.comment },
    });
    return prisma.personalizedServiceOrder.update({
      where: { id: orderId },
      // Rời DRAFT_DELIVERED bằng hành động của chính người mua: đồng hồ tự chấp nhận không còn áp dụng (nó khởi động lại từ đầu
      // ở lần deliverDraft tiếp theo).
      data: { status: "REVISION_REQUESTED", revisionCount: { increment: 1 }, autoAcceptDeadline: null },
    });
  },

  async startRevisionWork(orderId: string, sellerId: string) {
    const order = await this.assertSellerOwnsOrder(orderId, sellerId);
    if (order.status !== "REVISION_REQUESTED") {
      throw new ApiError("PERSONALIZED_SERVICE_ORDER_INVALID_STATE", `Cannot start revision work in status ${order.status}`, 409);
    }
    return prisma.personalizedServiceOrder.update({ where: { id: orderId }, data: { status: "REVISION_IN_PROGRESS" } });
  },

  // Chấp nhận (§XXI/§XXII): đây là NƠI DUY NHẤT một plan cá nhân hoá thực sự trở thành chương trình tập có lịch cho người mua.
  async acceptOrder(orderId: string, buyerId: string) {
    const order = await this.assertBuyerOwnsOrder(orderId, buyerId);
    if (order.status !== "DRAFT_DELIVERED") {
      throw new ApiError("PERSONALIZED_SERVICE_ORDER_INVALID_STATE", "Only a delivered draft can be accepted", 409);
    }
    if (!order.draftContent) {
      throw new ApiError("PERSONALIZED_SERVICE_ORDER_INVALID_STATE", "No draft content to accept", 422);
    }
    return this.commitAcceptance(order);
  },

  /**
   * Phần "chấp nhận" thật sự: đưa plan vào training cycle của buyer, giải ngân phần tiền PT/nền tảng đang giữ, chuyển trạng
   * thái. Dùng chung cho acceptOrder (người mua tự bấm) và job auto-accept (personalized-service-autoaccept-sweep.service.ts,
   * thay người mua đã im lặng quá AUTO_ACCEPT_DAYS): một cách cài đặt duy nhất để hai đường không lệch nhau như job auto-confirm
   * session của user-service từng lệch khỏi bản thủ công.
   */
  async commitAcceptance(order: {
    id: string;
    buyerId: string;
    sellerId: string;
    draftContent: unknown;
    draftVersion: number;
    serviceTypeSnapshot: string;
    supportWeeksSnapshot: number | null;
    paymentTransactionId: string | null;
    priceAtPurchase: number;
    platformRateSnapshot: number;
  }) {
    const committed = await personalizedServiceDeps.commitPersonalizedPlan(order.buyerId, order.draftContent);

    const isOngoingCoaching = order.serviceTypeSnapshot === "ONLINE_COACHING" && !!order.supportWeeksSnapshot;
    let [, updated] = await prisma.$transaction([
      prisma.personalizedServicePlanVersion.updateMany({
        where: { orderId: order.id, version: order.draftVersion },
        data: { status: "ACCEPTED" },
      }),
      prisma.personalizedServiceOrder.update({
        where: { id: order.id },
        data: {
          status: isOngoingCoaching ? "ACTIVE" : "ACCEPTED",
          acceptedAt: new Date(),
          committedProgramId: committed.createdProgramId,
          autoAcceptDeadline: null,
        },
      }),
    ]);

    // P0 cụm C3: giải ngân phần tiền PT/nền tảng đang giữ vì giao hàng đã được chấp nhận. Cố ý best-effort: payment-service lỗi ở
    // đây không được làm mất việc chấp nhận người mua đã có (plan đã được commit vào training cycle thật của họ), cùng lý do với
    // releaseSessionMoney của user-service. Xem comment của releaseOrderMoney về lần thử lại tự chữa lành.
    const released = await this.releaseOrderMoney(updated);
    return released ?? updated;
  },

  /**
   * Phần chuyển tiền thật sau "chấp nhận", tách khỏi commitAcceptance để pass thử lại của personalized-service-autoaccept-sweep
   * (mọi đơn ACCEPTED/ACTIVE mà releasedAt còn null) gọi đúng cùng logic, không phải một bản sao thứ hai. idempotencyKey của
   * releaseOrder ổn định theo đơn (`PERSONALIZED_RELEASE:<id>`) nên gọi hai lần cho cùng đơn luôn an toàn. Trả dòng đã cập nhật khi
   * thành công, null khi không có gì để giải ngân (không có paymentTransactionId) hoặc việc giải ngân lỗi (ghi log, không ném:
   * job quét đã cô lập lỗi theo từng dòng, và người gọi không được mất việc chấp nhận đã xảy ra vì một trục trặc phía tiền).
   */
  async releaseOrderMoney(order: {
    id: string;
    sellerId: string;
    buyerId: string;
    paymentTransactionId: string | null;
    priceAtPurchase: number;
    platformRateSnapshot: number;
  }) {
    if (!order.paymentTransactionId) return null;
    try {
      await personalizedServiceDeps.releaseOrder({
        transactionId: order.paymentTransactionId,
        price: order.priceAtPurchase,
        platformRate: order.platformRateSnapshot.toFixed(4),
        parties: { ptUserId: order.sellerId, clientUserId: order.buyerId },
        label: `Personalized service order ${order.id} accepted`,
        idempotencyKey: `PERSONALIZED_RELEASE:${order.id}`,
      });
      return await prisma.personalizedServiceOrder.update({ where: { id: order.id }, data: { releasedAt: new Date() } });
    } catch (err) {
      logger.error({
        error: "Failed to release personalized-service order money after acceptance — will retry",
        orderId: order.id,
        message: (err as Error).message,
      });
      return null;
    }
  },

  /** Chỉ pass thử lại của job auto-accept gọi hàm này, xem releaseOrderMoney. */
  async retryRelease(order: {
    id: string;
    sellerId: string;
    buyerId: string;
    paymentTransactionId: string | null;
    priceAtPurchase: number;
    platformRateSnapshot: number;
  }) {
    return this.releaseOrderMoney(order);
  },

  async completeOrder(orderId: string, requesterId: string) {
    const order = await prisma.personalizedServiceOrder.findUnique({ where: { id: orderId } });
    if (!order) throw new ApiError("PERSONALIZED_SERVICE_ORDER_NOT_FOUND", "Order not found", 404);
    if (order.buyerId !== requesterId && order.sellerId !== requesterId) {
      throw new ApiError("PERSONALIZED_SERVICE_ORDER_FORBIDDEN", "You are not part of this order", 403);
    }
    if (!["ACCEPTED", "ACTIVE"].includes(order.status)) {
      throw new ApiError("PERSONALIZED_SERVICE_ORDER_INVALID_STATE", `Cannot complete an order in status ${order.status}`, 409);
    }
    return prisma.personalizedServiceOrder.update({ where: { id: orderId }, data: { status: "COMPLETED" } });
  },

  // Huỷ đơn (§XXXI/§XXXII: UI phải ghi "Huỷ đơn"/"Yêu cầu hoàn tiền"/"Khiếu nại", không bao giờ "Trả hàng"; việc thực thi chính
  // sách nằm ở đây)
  /**
   * P0 cụm C4: trước đây hàm này chỉ đổi trạng thái, không có dòng tiền nào: người mua huỷ trước khi PT bắt đầu không bao giờ
   * được trả lại tiền, vì cách mua ví-sang-ví cũ đã trả seller đủ ngay lúc mua. Nay thanh toán nằm trong escrow (pending) cho đến
   * khi chấp nhận, nên huỷ trước khi bắt đầu làm sẽ hoàn đủ từ pending về cho client; chưa có gì được kiếm nên không nợ seller hay
   * nền tảng khoản nào.
   */
  async cancelOrder(orderId: string, buyerId: string, reason?: string) {
    let order = await this.assertBuyerOwnsOrder(orderId, buyerId);

    // Race FH-5 / R2: đơn chưa trả được huỷ bằng ghi CÓ ĐIỀU KIỆN (status vẫn là PENDING_PAYMENT), không đọc-rồi-ghi-đè.
    // activateAfterPayment chuyển PENDING_PAYMENT -> INTAKE_PENDING với cùng điều kiện, nên đúng một trong hai thắng: nếu kích
    // hoạt thắng thì payment-service đã đưa tiền vào escrow và đơn giờ là đơn ĐÃ TRẢ, huỷ nó phải đi qua đường hoàn tiền huỷ-có-trả
    // bên dưới, không bao giờ ghi CANCELLED mà không hoàn tiền. Nếu huỷ thắng thì activateAfterPayment trả 409 NOT_ACTIVATABLE
    // và payment-service hoàn tiền.
    if (order.status === "PENDING_PAYMENT") {
      const cancelled = await prisma.personalizedServiceOrder.updateMany({
        where: { id: orderId, status: "PENDING_PAYMENT" },
        data: { status: "CANCELLED", cancelledAt: new Date(), cancelReason: reason },
      });
      if (cancelled.count === 1) {
        return prisma.personalizedServiceOrder.findUniqueOrThrow({ where: { id: orderId } });
      }
      // Thua race: đọc lại và xử lý theo trạng thái hiện tại (đã trả -> đường hoàn tiền; còn lại -> 409 bên dưới).
      order = await this.assertBuyerOwnsOrder(orderId, buyerId);
      if (order.status === "PENDING_PAYMENT") {
        throw new ApiError("PERSONALIZED_SERVICE_ORDER_INVALID_STATE", "The order changed while cancelling - please reload and try again", 409);
      }
    }
    // Huỷ tự phục vụ đầy đủ chỉ trước khi PT thực sự bắt đầu làm, khớp quy tắc §XXXII PURCHASED/INTAKE_PENDING/INTAKE_SUBMITTED
    // "PT chưa bắt đầu" (gồm INTAKE_SUBMITTED: PT chưa gọi startReview nên chưa có việc nào bắt đầu). PENDING_PAYMENT (C2: đã mở
    // checkout nhưng cổng chưa xác nhận) cũng nằm trong: chưa bị tính phí nên huỷ chỉ là đổi trạng thái.
    if (!["PENDING_PAYMENT", "PURCHASED", "INTAKE_PENDING", "INTAKE_SUBMITTED"].includes(order.status)) {
      throw new ApiError(
        "PERSONALIZED_SERVICE_ORDER_INVALID_STATE",
        "This order is already in progress — request a refund or open a dispute instead of cancelling directly",
        409,
      );
    }

    // Đơn đã trả: hoàn đủ giá về client qua refundOrder; idempotencyKey theo (đơn, số tiền) nên bấm lặp chỉ phát lại kết quả.
    if (order.paymentTransactionId) {
      await personalizedServiceDeps.refundOrder({
        transactionId: order.paymentTransactionId,
        refundAmount: order.priceAtPurchase,
        platformRate: order.platformRateSnapshot.toFixed(4),
        parties: { ptUserId: order.sellerId, clientUserId: order.buyerId },
        label: `Personalized service order ${order.id} cancelled before work started`,
        idempotencyKey: `PERSONALIZED_REFUND:${order.id}:${order.priceAtPurchase.toFixed(2)}`,
      });
    }

    return prisma.personalizedServiceOrder.update({
      where: { id: orderId },
      data: {
        status: "CANCELLED",
        cancelledAt: new Date(),
        cancelReason: reason,
        cumulativeRefundedAmount: order.priceAtPurchase,
      },
    });
  },

  async requestRefund(orderId: string, buyerId: string, reason: string) {
    const order = await this.assertBuyerOwnsOrder(orderId, buyerId);
    if (["REFUNDED", "CANCELLED"].includes(order.status)) {
      throw new ApiError("PERSONALIZED_SERVICE_ORDER_INVALID_STATE", `Cannot request a refund for an order already ${order.status}`, 409);
    }
    if (order.status === "REFUND_REQUESTED") {
      throw new ApiError("PERSONALIZED_SERVICE_ORDER_INVALID_STATE", "A refund has already been requested for this order", 409);
    }
    // Chỉ ghi nhận là một yêu cầu, không phải hoàn tiền tự động tức thì: §XXXII: từ khi PT đã bắt đầu (PT_REVIEWING trở đi), hoàn
    // tiền là quyết định chính sách/dispute, không phải nút tự phục vụ. Việc hoàn tiền thật là hành động admin tường minh
    // (adminResolveRefund bên dưới, gọi refundOrder của payment-service), vì codebase này không có quy trình phân xử dispute tự
    // động để quyết định SỐ TIỀN hoàn cho công việc đã giao một phần. preRefundStatus ghi trạng thái cần khôi phục nếu admin từ chối.
    return prisma.personalizedServiceOrder.update({
      where: { id: orderId },
      data: {
        status: "REFUND_REQUESTED",
        preRefundStatus: order.status,
        refundRequestedAt: new Date(),
        disputeReason: reason,
      },
    });
  },

  // Chỉ admin (role được kiểm ở controller): mọi đơn đang chờ giải quyết hoàn tiền, của mọi buyer/seller. Chưa phân trang vì
  // yêu cầu hoàn tiền dự kiến là hàng đợi ít, không phải luồng lớn.
  async listRefundRequests() {
    return prisma.personalizedServiceOrder.findMany({
      where: { status: "REFUND_REQUESTED" },
      orderBy: { refundRequestedAt: "asc" },
    });
  },

  // §8/§9 của spec hoàn tiền: các con số admin cần để quyết định có căn cứ và kiểm toán được. Cố ý KHÔNG tính số tiền hoàn đề
  // xuất/tự động: "phần việc của PT đáng tính phí bao nhiêu" là phán đoán mà hệ thống chưa có cơ sở dữ kiện để tự quyết. Phần
  // được hiển thị là số thật: tổng đã trả, đã hoàn (để admin không bao giờ duyệt vượt trần), và các mốc giao hàng đã đạt (đã giao
  // draft? đã chấp nhận?) chỉ làm bối cảnh mô tả. (Comment cũ nói đơn này thanh toán qua wallet-transfer vào bucket AVAILABLE ngay;
  // sai với code hiện tại: thanh toán đi qua checkout + escrow PENDING, và refundOrder lấy từ pending trước.)
  async getRefundCalculation(orderId: string) {
    const order = await prisma.personalizedServiceOrder.findUnique({
      where: { id: orderId },
      include: { planVersions: { orderBy: { version: "desc" }, take: 1 } },
    });
    if (!order) throw new ApiError("PERSONALIZED_SERVICE_ORDER_NOT_FOUND", "Order not found", 404);
    const refundableCeiling = Math.max(0, order.priceAtPurchase - order.cumulativeRefundedAmount);
    return {
      orderId: order.id,
      status: order.status,
      totalPaid: order.priceAtPurchase,
      alreadyRefunded: order.cumulativeRefundedAmount,
      refundableCeiling,
      milestones: {
        intakeSubmitted: !!order.intakeSubmittedAt,
        draftDelivered: order.draftVersion > 0,
        latestVersionStatus: order.planVersions[0]?.status ?? null,
        accepted: !!order.acceptedAt,
      },
      disputeReason: order.disputeReason,
    };
  },

  // Chỉ admin (ép ở controller qua req.context.role) giải quyết một đơn REFUND_REQUESTED. APPROVE thật sự chuyển tiền qua
  // refundOrder của payment-service, không chỉ đổi trạng thái. DENY khôi phục đơn về trạng thái trước yêu cầu hoàn tiền
  // (preRefundStatus) để việc coaching đang dở tiếp tục.
  async adminResolveRefund(
    orderId: string,
    adminUserId: string,
    input: { decision: "APPROVE" | "DENY"; refundAmount?: number; note: string },
  ) {
    const order = await prisma.personalizedServiceOrder.findUnique({ where: { id: orderId } });
    if (!order) throw new ApiError("PERSONALIZED_SERVICE_ORDER_NOT_FOUND", "Order not found", 404);
    if (order.status !== "REFUND_REQUESTED") {
      throw new ApiError("PERSONALIZED_SERVICE_REFUND_INVALID_STATE", `Order is not awaiting refund resolution (status ${order.status})`, 409);
    }

    if (input.decision === "DENY") {
      return prisma.personalizedServiceOrder.update({
        where: { id: orderId },
        data: {
          status: (order.preRefundStatus as any) ?? "ACTIVE",
          refundDecision: "DENIED",
          refundResolvedBy: adminUserId,
          refundResolvedAt: new Date(),
          refundResolutionNote: input.note,
        },
      });
    }

    // APPROVE
    const refundAmount = input.refundAmount;
    if (refundAmount == null || refundAmount <= 0) {
      throw new ApiError("PERSONALIZED_SERVICE_REFUND_INVALID_AMOUNT", "refundAmount must be a positive number", 400);
    }
    const ceiling = order.priceAtPurchase - order.cumulativeRefundedAmount;
    if (refundAmount > ceiling + 0.01) {
      throw new ApiError(
        "PERSONALIZED_SERVICE_REFUND_INVALID_AMOUNT",
        `refundAmount (${refundAmount}) exceeds the refundable ceiling (${ceiling}) — total paid ${order.priceAtPurchase}, already refunded ${order.cumulativeRefundedAmount}`,
        400,
      );
    }
    if (!order.paymentTransactionId) {
      throw new ApiError("PERSONALIZED_SERVICE_REFUND_FAILED", "This order has no payment transaction to refund", 409);
    }

    // Xác định theo (đơn, số tiền): bấm đúp với CÙNG số tiền thì phát lại kết quả đã cache của payment-service thay vì hoàn hai
    // lần; số tiền khác (ví dụ admin sửa nhầm) là lần thử mới, không bị chặn vĩnh viễn.
    const idempotencyKey = `PERSONALIZED_REFUND:${orderId}:${refundAmount.toFixed(2)}`;

    // P0 cụm C5: refundOrder (không phải refundTransaction chung cũ) lấy trước từ phần PT/nền tảng còn giữ ở PENDING, rồi thu hồi từ
    // AVAILABLE, rồi chỉ khi PT đã rút quá phần còn lại mới ghi phần thiếu thành khoản nợ PartnerReceivable lên PT. Client luôn
    // được hoàn đủ bất kể tiền hiện đang nằm đâu.
    let result;
    try {
      result = await personalizedServiceDeps.refundOrder({
        transactionId: order.paymentTransactionId,
        refundAmount,
        platformRate: order.platformRateSnapshot.toFixed(4),
        parties: { ptUserId: order.sellerId, clientUserId: order.buyerId },
        label: `Personalized service order ${order.id} admin refund`,
        idempotencyKey,
      });
    } catch (err) {
      if (err instanceof PaymentClientError) {
        throw new ApiError("PERSONALIZED_SERVICE_REFUND_FAILED", `payment-service refund failed: ${err.message}`, err.httpStatus >= 400 && err.httpStatus < 500 ? 409 : 502);
      }
      throw err;
    }

    const newCumulative = order.cumulativeRefundedAmount + refundAmount;
    const isFullyRefunded = newCumulative >= order.priceAtPurchase - 0.01;

    return prisma.personalizedServiceOrder.update({
      where: { id: orderId },
      data: {
        status: isFullyRefunded ? "REFUNDED" : ((order.preRefundStatus as any) ?? "ACTIVE"),
        cumulativeRefundedAmount: newCumulative,
        refundedAt: isFullyRefunded ? new Date() : order.refundedAt,
        refundDecision: isFullyRefunded ? "APPROVED_FULL" : "APPROVED_PARTIAL",
        refundResolvedBy: adminUserId,
        refundResolvedAt: new Date(),
        refundResolutionNote: `${input.note} (refund ${result.refund}, clawed back pt=${result.clawedBack.pt} platform=${result.clawedBack.platform}${Number(result.shortfall) > 0 ? `, platform shortfall ${result.shortfall} — needs manual attention` : ""})`,
      },
    });
  },

  async openDispute(orderId: string, requesterId: string, reason: string) {
    const order = await prisma.personalizedServiceOrder.findUnique({ where: { id: orderId } });
    if (!order) throw new ApiError("PERSONALIZED_SERVICE_ORDER_NOT_FOUND", "Order not found", 404);
    if (order.buyerId !== requesterId && order.sellerId !== requesterId) {
      throw new ApiError("PERSONALIZED_SERVICE_ORDER_FORBIDDEN", "You are not part of this order", 403);
    }
    // Danh sách trạng thái được phép tường minh. Dispute là việc tạm giữ công việc và tiền đang diễn ra, nên chỉ mở được khi đơn đã
    // trả đang được làm hoặc vừa được chấp nhận. Không bao giờ ghi đè trạng thái không phải giao hàng đang chạy: chưa trả
    // (PENDING_PAYMENT / PURCHASED: thanh toán đến muộn sẽ không còn gì để kích hoạt), CANCELLED / REFUNDED / COMPLETED (đã kết thúc:
    // bản ghi phải giữ nguyên), REFUND_REQUESTED (adminResolveRefund chỉ giải quyết trạng thái đó nên yêu cầu hoàn tiền sẽ mồ côi),
    // DISPUTED (đã mở). Chưa gửi intake (INTAKE_PENDING) thì không có gì để khiếu nại: người mua huỷ đơn.
    // Ghi có điều kiện: trạng thái được kiểm lại ngay trong UPDATE để một chuyển trạng thái đồng thời không bị ghi đè.
    if (!DISPUTABLE_ORDER_STATUSES.includes(order.status as (typeof DISPUTABLE_ORDER_STATUSES)[number])) {
      throw new ApiError("PERSONALIZED_SERVICE_ORDER_INVALID_STATE", `Cannot open a dispute for an order in status ${order.status}`, 409);
    }
    const flipped = await prisma.personalizedServiceOrder.updateMany({
      where: { id: orderId, status: order.status },
      data: { status: "DISPUTED", disputedAt: new Date(), disputeReason: reason },
    });
    if (flipped.count !== 1) {
      throw new ApiError("PERSONALIZED_SERVICE_ORDER_INVALID_STATE", "The order changed while opening the dispute - please reload and try again", 409);
    }
    return prisma.personalizedServiceOrder.findUniqueOrThrow({ where: { id: orderId } });
  },

  // Check-in hằng tuần (§14/§15): chỉ xác định, không chẩn đoán bằng AI. Cờ đau là ngưỡng đơn giản tính phía server để PT tin được
  // mà không phụ thuộc một boolean do client gửi.
  async submitCheckIn(
    orderId: string,
    buyerId: string,
    input: {
      weekNumber?: number; weight?: number; energyLevel?: number; sleepQuality?: number;
      stressLevel?: number; overallRpe?: number; workoutAdherence?: number; nutritionAdherence?: number;
      painOrDiscomfort?: number; notes?: string;
    },
  ) {
    const order = await this.assertBuyerOwnsOrder(orderId, buyerId);
    if (!["ACCEPTED", "ACTIVE"].includes(order.status)) {
      throw new ApiError("PERSONALIZED_SERVICE_CHECKIN_INVALID_STATE", "Check-ins are only available once a plan has been accepted", 409);
    }
    const PAIN_ATTENTION_THRESHOLD = 6; // thang 0-10
    const requiresAttention = (input.painOrDiscomfort ?? 0) >= PAIN_ATTENTION_THRESHOLD;
    return prisma.personalizedServiceCheckIn.create({
      data: { orderId, buyerId, ...input, requiresAttention },
    });
  },

  async listCheckIns(orderId: string, requesterId: string) {
    const order = await prisma.personalizedServiceOrder.findUnique({ where: { id: orderId } });
    if (!order) throw new ApiError("PERSONALIZED_SERVICE_ORDER_NOT_FOUND", "Order not found", 404);
    if (order.buyerId !== requesterId && order.sellerId !== requesterId) {
      throw new ApiError("PERSONALIZED_SERVICE_ORDER_FORBIDDEN", "You are not part of this order", 403);
    }
    return prisma.personalizedServiceCheckIn.findMany({ where: { orderId }, orderBy: { createdAt: "desc" } });
  },

  // Review (§21-23): chỉ buyer, mỗi đơn một review, chỉ khi đơn COMPLETED (điều kiện an toàn và dễ kiểm toán nhất khi chưa có
  // quy tắc sản phẩm mạnh hơn).
  async submitReview(
    orderId: string,
    buyerId: string,
    input: { overallRating: number; communicationRating?: number; personalizationRating?: number; planQualityRating?: number; comment?: string },
  ) {
    const order = await this.assertBuyerOwnsOrder(orderId, buyerId);
    if (order.status !== "COMPLETED") {
      throw new ApiError("PERSONALIZED_SERVICE_REVIEW_NOT_ELIGIBLE", "You can only review a completed service", 409);
    }
    if (input.overallRating < 1 || input.overallRating > 5) {
      throw new ApiError("VALIDATION_ERROR", "overallRating must be between 1 and 5", 400);
    }
    const existing = await prisma.personalizedServiceReview.findUnique({ where: { orderId } });
    if (existing) {
      throw new ApiError("PERSONALIZED_SERVICE_REVIEW_ALREADY_EXISTS", "This order has already been reviewed", 409);
    }
    return prisma.personalizedServiceReview.create({
      data: { orderId, buyerId, sellerId: order.sellerId, ...input },
    });
  },

  async getSellerReviewSummary(sellerId: string) {
    const [agg, recent] = await Promise.all([
      prisma.personalizedServiceReview.aggregate({
        where: { sellerId },
        _avg: { overallRating: true },
        _count: { overallRating: true },
      }),
      prisma.personalizedServiceReview.findMany({
        where: { sellerId },
        orderBy: { createdAt: "desc" },
        take: 10,
      }),
    ]);
    return {
      averageRating: agg._avg.overallRating ?? 0,
      reviewCount: agg._count.overallRating,
      recentReviews: recent,
    };
  },
};
