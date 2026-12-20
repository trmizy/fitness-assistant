import express, { Router, type NextFunction, type Request, type Response } from "express";
import { logger } from "@gym-coach/shared";
import { serviceSecretMiddleware } from "../middleware/serviceSecret.middleware";
import { contractController } from "../controllers/contract.controller";
import { profileService } from "../services/profile.service";
import { profileRepository } from "../repositories/profile.repository";
import { inbodyService } from "../services/inbody.service";
import { ptDeactivationService } from "../services/pt-deactivation.service";
import { notificationService } from "../services/notification.service";
import { pushService } from "../services/push.service";
import { contractRepository } from "../repositories/contract.repository";
import { sessionRepository } from "../repositories/session.repository";
import { vietnamDayRange } from "../utils/vi-datetime.util";
import { PtRestrictionError, getActiveRestriction, ptRestrictionService } from "../services/pt-restriction.service";
import { parsePtGymSessionsQuery, ptGymSessionsService } from "../services/pt-gym-sessions.service";
import gymBookedClientsRoutes from "./internal-gym-booked-clients.routes";
import { assertContractRefundNotBypassingCase } from "../services/dispute-case/refund-guard";
import { detectInBodySheet, InBodyImageError, InBodyOcrUnavailableError } from "../services/inbody-pii-mask.service";

const router = Router();

// Mọi route dưới /internal đều đi qua serviceSecretMiddleware (header x-service-secret); gateway không publish ra ngoài.
// Các route này tin vào service gọi tới: userId/clientId lấy từ URL hoặc body của service đó, không phải từ token người dùng.
router.use(serviceSecretMiddleware);

/**
 * ai-service hỏi "ảnh này có phải phiếu InBody không" trước khi chuyển ảnh chat cho AI (phiếu InBody phải đi qua màn quét có che định danh, không được đi thẳng vào chat).
 * Body là byte ảnh thô (image/jpeg | image/png, tối đa 5 MB), parser raw chỉ gắn riêng cho route này nên express.json() toàn app không đụng tới. OCR chạy cục bộ, không gọi AI ngoài, không lưu ảnh.
 * 200 { isInBodySheet } CHỈ khi phát hiện thực sự đã chạy xong; ảnh thiếu/sai loại/quá lớn/không giải mã được là 4xx, OCR lỗi hoặc hết giờ là 5xx: bên gọi coi mọi mã khác 200 là "chưa biết" và chặn ảnh, nên không bao giờ trả `false` thay cho một lần chưa chạy.
 */
const DETECT_SHEET_MAX_BYTES = 5 * 1024 * 1024;
const detectSheetBody = express.raw({ type: ["image/jpeg", "image/png"], limit: DETECT_SHEET_MAX_BYTES });
const isJpeg = (b: Buffer) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
const isPng = (b: Buffer) => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
router.post(
  "/inbody/detect-sheet",
  (req: Request, res: Response, next: NextFunction) =>
    detectSheetBody(req, res, (err?: unknown) => {
      if (err && (err as { type?: string }).type === "entity.too.large") {
        res.status(413).json({ error: "Image too large (max 5 MB)" });
        return;
      }
      if (err) {
        res.status(400).json({ error: "Invalid image body" });
        return;
      }
      next();
    }),
  async (req: Request, res: Response) => {
    const body = req.body as unknown;
    if (!Buffer.isBuffer(body) || body.length === 0) {
      res.status(415).json({ error: "Send the raw image bytes with Content-Type image/jpeg or image/png" });
      return;
    }
    if (!isJpeg(body) && !isPng(body)) {
      res.status(415).json({ error: "Unsupported image format (JPEG or PNG only)" });
      return;
    }
    try {
      const { isInBodySheet } = await detectInBodySheet(body);
      res.json({ isInBodySheet });
    } catch (err) {
      if (err instanceof InBodyImageError) {
        res.status(422).json({ error: "Image could not be decoded" });
        return;
      }
      if (err instanceof InBodyOcrUnavailableError) {
        res.status(503).json({ error: "InBody sheet detection unavailable", reason: err.reason });
        return;
      }
      logger.error({ err: err instanceof Error ? err.message : "unknown" }, "InBody sheet detection crashed");
      res.status(500).json({ error: "InBody sheet detection failed" });
    }
  },
);

// D15: lễ tân xem khách có lịch tập PT tại chi nhánh (chỉ id khách, chỉ đọc) - route nằm ở file riêng.
router.use("/gyms", gymBookedClientsRoutes);

/**
 * Đọc lệnh khoá/mở khoá PT mà auth-service chuyển tiếp. `seq` là số thứ tự bền vững của từng lệnh bên auth-service
 * (PtDeactivationCall.seq): thiếu nó thì bên nhận không xếp được thứ tự lệnh này với một lệnh mở khoá đến sau, nên body không có
 * seq bị từ chối chứ không đoán. `reason` là tuỳ chọn (màn admin chưa gửi), cắt tối đa 500 ký tự, thiếu thì lưu null.
 */
function parseLockCommand(req: { params: { ptUserId: string }; body?: any }) {
  const { adminId, reason, seq } = req.body ?? {};
  if (seq === undefined || seq === null || !/^\d+$/.test(String(seq))) return null;
  return {
    ptUserId: req.params.ptUserId,
    adminId: typeof adminId === "string" && adminId ? adminId : "SYSTEM",
    reason: typeof reason === "string" && reason.trim() ? reason.trim().slice(0, 500) : null,
    seq: BigInt(String(seq)),
  };
}

/**
 * auth-service gọi ngay sau khi admin khoá tài khoản của một PT: khoá chỉ chặn đăng nhập, còn hợp đồng đang chạy, buổi đã đặt và
 * profile tìm thấy được vẫn còn đó. Route này gỡ mọi hợp đồng còn mở kèm hoàn tiền theo tỷ lệ và ẩn PT.
 *
 * 200 nghĩa là "lệnh này không còn gì để làm": mọi hợp đồng đã xong, hoặc lệnh đã bị lệnh sau thay thế (`stale: true`).
 * Mọi trường hợp khác trả mã lỗi để bên relay giữ lệnh ở FAILED và gọi lại; body luôn liệt kê kết quả từng hợp đồng.
 */
router.post("/pt/:ptUserId/deactivate", async (req, res) => {
  try {
    const cmd = parseLockCommand(req);
    if (!cmd) {
      res.status(400).json({ error: "seq (số thứ tự lệnh) là bắt buộc" });
      return;
    }
    const result = await ptDeactivationService.deactivatePT(cmd);
    if (!result.complete) {
      const pending = result.outcomes.filter((o) => o.status === "FAILED").length;
      res.status(500).json({ error: `${pending} hợp đồng chưa xử lý xong — cần thử lại`, ...result });
      return;
    }
    res.json(result);
  } catch (error: any) {
    logger.error(error, "PT deactivation failed");
    res.status(500).json({ error: error.message });
  }
});

/**
 * Mở khoá tài khoản thì gỡ chặn hiển thị/đặt lịch của PT. Các hợp đồng đã gỡ KHÔNG được khôi phục.
 * Lệnh mở khoá lặp lại trả `duplicate: true`; lệnh cũ hơn lệnh đã áp dụng gần nhất trả `stale: true` và không đổi gì.
 */
router.post("/pt/:ptUserId/reactivate", async (req, res) => {
  try {
    const cmd = parseLockCommand(req);
    if (!cmd) {
      res.status(400).json({ error: "seq (số thứ tự lệnh) là bắt buộc" });
      return;
    }
    res.json(await ptDeactivationService.reactivatePT(cmd));
  } catch (error: any) {
    logger.error(error, "PT reactivation failed");
    res.status(500).json({ error: error.message });
  }
});

/**
 * Nơi DUY NHẤT để hỏi "PT này hiện có đang bị hạn chế không, và hạn chế kiểu gì": gym-service (check-in huấn luyện của PT) và
 * mọi service khác phải hỏi route này trước khi cho PT quyền huấn luyện:
 *   { ptUserId, restricted, type: TEMPORARY_SUSPENSION | PERMANENT_BAN | null, since, mayCoach, mayTakeNewBusiness,
 *     restrictedContractIds }
 * Chỉ đọc; câu trả lời lấy từ bản ghi hạn chế (khoá chỉ có cờ mà không có bản ghi thì fail-closed).
 *
 * `restricted` / `mayCoach` ở đây nói về PT như một TỔNG THỂ (hạn chế cấp tài khoản): hạn chế trên MỘT hợp đồng không được chặn PT dạy
 * client khác. Với check-in của một buổi thuộc hợp đồng cụ thể thì truyền `?contractId=`: câu trả lời khi đó có thêm
 * { contractId, contractRestricted, scope } và `mayCoach` là false khi tài khoản bị hạn chế HOẶC hợp đồng đó bị hạn chế.
 * contractId không phải của PT này trả 404 CONTRACT_NOT_FOUND.
 */
router.get("/pt/:ptUserId/restriction", async (req, res) => {
  try {
    const contractId = typeof req.query.contractId === "string" && req.query.contractId ? req.query.contractId : null;
    res.json(await ptRestrictionService.internalStatus(req.params.ptUserId, contractId));
  } catch (error: any) {
    if (error instanceof PtRestrictionError) {
      res.status(error.status).json({ error: error.message, code: error.code });
      return;
    }
    logger.error(error, "PT restriction read failed");
    res.status(500).json({ error: error.message });
  }
});

/**
 * Check-in QR của PT tại phòng gym, CHỈ ĐỌC. Mỗi lần quét, gym-service hỏi những buổi tập trực tiếp nào của PT này tại `gymId`
 * chạm vào khoảng [from, to) (mốc UTC của ngày địa phương, do gym-service tính):
 *   { ptUserId, gymId, ptActive, ptBlockedReason: null | PT_NOT_FOUND | NOT_A_PT | PT_ACCOUNT_RESTRICTED | PT_BANNED,
 *     sessions: [{ sessionId, contractId, status, scheduledStartAt, scheduledEndAt }] }
 * 400 INVALID_QUERY: thiếu gymId, from/to không phải thời điểm ISO-8601 có múi giờ, from >= to, hoặc khoảng dài quá 48 giờ.
 * Không trả danh tính client và không ghi gì; quy tắc chi tiết xem pt-gym-sessions.service.ts.
 */
router.get("/pt/:ptUserId/gym-sessions", async (req, res) => {
  const q = parsePtGymSessionsQuery(req.query);
  if (!q.ok) {
    res.status(400).json({ error: q.error, code: "INVALID_QUERY" });
    return;
  }
  try {
    res.json(await ptGymSessionsService.list(req.params.ptUserId, q.gymId, q.from, q.to));
  } catch (error: any) {
    logger.error(error, "PT gym-sessions read failed");
    res.status(500).json({ error: error.message });
  }
});

/** Các hợp đồng chặn việc cho PT nghỉ/gỡ PT: dùng làm điều kiện trước khi cho PT thôi làm (resign). */
router.get("/pt/:ptUserId/blocking-contracts", async (req, res) => {
  try {
    res.json(
      await ptDeactivationService.findBlockingContracts(req.params.ptUserId),
    );
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// chat-service gọi route này để quyết định một cặp (from, to) có được chat với nhau không.
// Quy tắc đã nới: client được chat khám phá với PT đã APPROVED kể cả khi chưa có hợp đồng.
router.get("/chat-eligibility", contractController.chatEligibility as any);

// ai-service gọi để kiểm tra contractId thuộc về đúng client này và đang ACTIVE.
// Trả { ptUserId, contractId } hoặc { ptUserId: null }.
router.get(
  "/contracts/active-pt",
  contractController.getActivePTForClient as any,
);

// fitness-service gọi trước mọi yêu cầu PT/coach đọc dữ liệu client hoặc gán kế hoạch, để xác nhận giữa PT và client có hợp đồng ACTIVE.
router.get(
  "/contracts/active-relationship",
  contractController.checkActivePtClientRelationship as any,
);

// fitness-service gọi để dựng bảng theo dõi mức tuân thủ toàn bộ học viên của PT: chỉ client có hợp đồng ACTIVE, cùng điều kiện với active-relationship.
router.get(
  "/contracts/active-clients",
  contractController.listActiveClientsForPt as any,
);

// ai-service gọi ngay sau khi một đơn mua dịch vụ PT cá nhân hoá trên Marketplace được thanh toán, để tạo Contract ACTIVE mà toàn bộ
// cơ chế phân quyền PT-client hiện có (coach.service.ts, điều kiện chat) dựa vào (xem ContractSource.MARKETPLACE trong schema).
router.post(
  "/contracts/marketplace",
  contractController.createMarketplaceContract as any,
);

// ai-service hỏi trước khi bắt đầu checkout dịch vụ cá nhân hoá: không cho có hợp đồng thứ hai với cùng một PT khi hợp đồng cũ
// đang được yêu cầu, chờ thanh toán hoặc đang chạy.
router.get(
  "/contracts/pair-conflict",
  contractController.hasStandingPtContract as any,
);

// Worker của ai-service chạy không có Bearer token của người dùng. Các endpoint chỉ đọc này trả cùng dữ liệu của user sau khi
// đã kiểm secret dịch vụ.
// Lấy hồ sơ của user cho ai-service.
router.get("/profile/:userId", async (req, res) => {
  const result = await profileService.getProfile(req.params.userId);
  res.json(result);
});

// Cho ai-service biết PT này có đủ điều kiện nhận khách mới trên Marketplace không.
router.get("/pt-marketplace-eligibility/:userId", async (req, res) => {
  const profile = await profileRepository.findPtMarketplaceEligibilityByUserId(req.params.userId);
  const application = profile?.ptApplication ?? null;
  // PT đang bị hạn chế (tạm đình chỉ hoặc bị cấm), hoặc bị đánh dấu SYNTHETIC, thì KHÔNG được nhận khách mới:
  // ai-service dựa vào cờ này để chặn đăng bán, hiển thị và mua dịch vụ cá nhân hoá.
  const isSyntheticPt = profile?.dataOrigin === "SYNTHETIC";
  const restriction = profile?.isPT === true && !isSyntheticPt ? await getActiveRestriction(req.params.userId) : null;
  const isApprovedPt = !isSyntheticPt && profile?.isPT === true && application?.status === "APPROVED" && restriction === null;

  res.json({
    userId: req.params.userId,
    isApprovedPt,
    isSynthetic: isSyntheticPt,
    ptRestricted: restriction !== null,
    ptRestrictionType: restriction?.type ?? null,
    isPT: profile?.isPT === true,
    ptApplicationStatus: application?.status ?? null,
    approvedAt: application?.approvedAt ?? null,
    displayName: profile ? [profile.firstName, profile.lastName].filter(Boolean).join(" ") || null : null,
    mainSpecialties: application?.mainSpecialties ?? [],
    yearsOfExperience: application?.yearsOfExperience ?? null,
    professionalBio: application?.professionalBio ?? null,
  });
});

// Toàn bộ lịch sử InBody của user (cho ai-service); không có kiểm quan hệ PT-client ở đây vì đã có secret dịch vụ.
router.get("/inbody/:userId", async (req, res) => {
  const history = await inbodyService.getHistory(req.params.userId);
  res.json(history);
});

// Tra cứu đúng một dòng: lần đo InBody gần nhất tại/trước mốc `before`. Đường dẫn dài hơn /inbody/:userId ở trên (thêm một đoạn)
// nên không bao giờ trùng với route đó dù khai báo thứ tự nào. `before` bắt buộc: caller (fetchLatestInBodyOnOrBefore) luôn có
// sẵn một mốc cắt thật.
router.get("/inbody/:userId/latest", async (req, res) => {
  const before = typeof req.query.before === "string" ? new Date(req.query.before) : null;
  if (!before || Number.isNaN(before.getTime())) {
    res.status(400).json({ error: "Query param 'before' must be a valid ISO date" });
    return;
  }
  const entry = await inbodyService.getLatestOnOrBefore(req.params.userId, before);
  res.json(entry ?? null);
});

// gym-service đổi mã giới thiệu client gõ vào thành userId của PT ở đây, lúc mua gói thành viên. Không tìm thấy là 404 bình thường,
// không phải lỗi: mã sai là tình huống nhập liệu thường gặp mà caller phải báo lại cho người dùng.
router.get("/profile/by-referral-code/:code", async (req, res) => {
  const profile = await profileRepository.findByReferralCode(req.params.code);
  if (!profile) {
    res.status(404).json({ error: "REFERRAL_CODE_NOT_FOUND" });
    return;
  }
  res.json({ userId: profile.userId, dataOrigin: profile.dataOrigin });
});

// fitness-service gọi sau mỗi lần ghi vào bảng UserEquipment (đã chuẩn hoá) để giữ UserProfile.availableEquipment của service này
// (trường văn bản cũ mà prompt tư vấn và bộ dựng routine của AI coach chat vẫn đọc) đồng bộ, không phụ thuộc việc frontend nhớ cập nhật
// cả hai. UserEquipment vẫn là nguồn chuẩn duy nhất về thiết bị; đây chỉ là đồng bộ giữa backend cho bản sao tương thích chỉ đọc,
// không bao giờ theo chiều ngược lại.
router.put("/profile/:userId/available-equipment", async (req, res) => {
  const { availableEquipment } = req.body as { availableEquipment?: unknown };
  if (!Array.isArray(availableEquipment) || !availableEquipment.every((v) => typeof v === "string")) {
    res.status(400).json({ error: "availableEquipment must be an array of strings" });
    return;
  }
  const result = await profileService.upsertProfile(req.params.userId, { availableEquipment });
  res.json(result);
});

// payment-service gọi sau khi giao dịch ví đã PAID hoặc sau khi hoàn tiền đảo ngược.
// Cả hai idempotent và đều kiểm lại giao dịch với payment-service trước khi ghi (xem contract.service.ts).
router.post(
  "/contracts/:id/activate-after-payment",
  contractController.activateAfterPayment as any,
);
router.post(
  "/contracts/:id/cancel-after-refund",
  contractController.cancelAfterRefund as any,
);
// payment-service hỏi route này TRƯỚC khi POST /admin/payments/:id/refund ghi bất cứ thứ gì: hoàn tiền không được vượt mặt một hồ sơ dispute
// đang mở hoặc đã có quyết định. CHỈ ĐỌC (dùng POST chỉ để đi chung helper gọi giữa các service):
// 200 {allowed:true}, hoặc 409 CONTRACT_CASE_OPEN / CONTRACT_CASE_DECISION_EXISTS. Lỗi khác là 5xx và payment-service hiểu là "từ chối" (fail-closed).
router.post("/contracts/:id/refund-guard", async (req, res) => {
  try {
    await assertContractRefundNotBypassingCase(String(req.params.id), { openOnly: req.body?.openOnly === true });
    res.json({ success: true, data: { allowed: true } });
  } catch (e: any) {
    if (e?.status === 409 && typeof e?.code === "string") {
      res.status(409).json({ success: false, error: { code: e.code, message: e.message, ...(e.details === undefined ? {} : { details: e.details }) } });
      return;
    }
    logger.error(e, "contract refund-guard error");
    res.status(500).json({ success: false, error: { code: "REFUND_GUARD_FAILED", message: "Không kiểm tra được hồ sơ khiếu nại của hợp đồng" } });
  }
});

// fitness-service gọi để lưu một thông báo thật, liệt kê được (trước đây không có đường ghi nào vào bảng này). Dùng lại
// notificationService.create nguyên vẹn: cùng cơ chế lọc theo tuỳ chọn thông báo và cùng đẩy realtime như mọi nguồn thông báo khác.
// dedupeKey (nếu có) tối đa 200 ký tự để tránh tạo trùng.
router.post("/notifications", async (req, res) => {
  const { userId, text, eventType, entityType, entityId, link, dedupeKey } = req.body ?? {};
  if (!userId || !text || !eventType || !entityType || !entityId) {
    res.status(400).json({ error: "userId, text, eventType, entityType, entityId are required" });
    return;
  }
  if (dedupeKey !== undefined && (typeof dedupeKey !== "string" || dedupeKey.length === 0 || dedupeKey.length > 200)) {
    res.status(400).json({ error: "dedupeKey must be a non-empty string of at most 200 characters" });
    return;
  }
  try {
    const notification = await notificationService.create({ userId, text, eventType, entityType, entityId, link, dedupeKey });
    res.json({ notification });
  } catch (error: any) {
    logger.error(error, "Internal notification create failed");
    res.status(500).json({ error: error.message });
  }
});

// gym-service báo cho các phiên đang mở của admin biết có bản sửa listing chi nhánh vừa được gửi duyệt.
// Chỉ realtime, không lưu gì (giống lúc PT gửi listing). Trả 202; việc gửi là best-effort.
router.post("/admin-broadcast", (req, res) => {
  const { id, text, eventType, entityType, entityId, link } = req.body ?? {};
  const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;
  if (!isStr(id) || !isStr(text) || !isStr(eventType) || !isStr(entityType) || !isStr(entityId) || (link !== undefined && typeof link !== "string")) {
    res.status(400).json({ error: "id, text, eventType, entityType, entityId are required strings" });
    return;
  }
  notificationService.broadcastToAdmins({ id, text: text.slice(0, 240), eventType, entityType, entityId, link });
  res.status(202).json({ accepted: true });
});

// chat-service đẩy thông báo tức thời tới điện thoại (cuộc gọi đến, tin nhắn mới). Chỉ push, không tạo dòng notifications (danh sách
// chuông sẽ bị ngập và cuộc trò chuyện đã lưu cả hai). Trả 202 ngay; việc gửi là best-effort và không bao giờ làm lỗi phía gọi.
router.post("/push", (req, res) => {
  const { userId, title, body, kind, link, data, tag, ttlSeconds } = req.body ?? {};
  const okData =
    data === undefined ||
    (data && typeof data === "object" && !Array.isArray(data) && Object.values(data).every((v) => typeof v === "string"));
  if (
    typeof userId !== "string" || !userId ||
    typeof title !== "string" || !title ||
    typeof body !== "string" || !body ||
    (kind !== "CALL" && kind !== "CHAT") ||
    !okData ||
    (tag !== undefined && typeof tag !== "string") ||
    (ttlSeconds !== undefined && (typeof ttlSeconds !== "number" || ttlSeconds <= 0))
  ) {
    res.status(400).json({ error: "userId, title, body, kind (CALL|CHAT) are required; data values must be strings" });
    return;
  }
  void pushService.sendRaw({
    userId,
    title: title.slice(0, 120),
    body: body.slice(0, 240),
    kind,
    link: typeof link === "string" ? link : null,
    data,
    tag,
    ttlSeconds,
  });
  res.status(202).json({ accepted: true });
});

// gym-service gọi trước khi cho admin xác nhận
// "Chấm dứt hợp tác", để hiện đúng số hợp đồng PT đang chạy tại các chi nhánh sắp bị ảnh
// hưởng (đặc tả: "không được để admin bấm chấm dứt mà không biết mình đang ảnh hưởng tới
// bao nhiêu người").
router.post("/contracts/count-active-by-gyms", async (req, res) => {
  const gymIds = req.body?.gymIds;
  if (!Array.isArray(gymIds)) {
    res.status(400).json({ error: "gymIds phải là một mảng" });
    return;
  }
  try {
    const count = await contractRepository.countActiveByGyms(gymIds);
    res.json({ count });
  } catch (error: any) {
    logger.error(error, "count-active-by-gyms failed");
    res.status(500).json({ error: error.message });
  }
});

/**
 * KPI "số buổi tập hôm nay" của dashboard admin. Chỉ đọc; gateway gọi bằng secret dịch vụ.
 * Đếm các buổi bắt đầu trong ngày hôm nay theo giờ Việt Nam (UTC+7), không tính buổi đã huỷ và buổi chưa được trả lời (REQUESTED).
 * Trả { count, date }, date là ngày Việt Nam dạng YYYY-MM-DD.
 */
router.get("/admin/sessions/today-count", async (_req, res) => {
  try {
    const { start, end } = vietnamDayRange(new Date());
    const count = await sessionRepository.countScheduledBetween(start, end);
    const date = new Date(start.getTime() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
    res.json({ count, date });
  } catch (error: any) {
    logger.error(error, "sessions today-count failed");
    res.status(500).json({ error: "Không đếm được số buổi tập hôm nay" });
  }
});

export default router;
