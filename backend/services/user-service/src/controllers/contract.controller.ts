import path from "path";
import fs from "fs";
import { Response } from "express";
import { logger } from "@gym-coach/shared";
import { contractService, CONTRACT_NOT_ACTIVATABLE } from "../services/contract.service";
import {
  settleContractTermination,
} from '../services/contract-payout.service';
import { auditService, auditMeta } from "../services/audit.service";
import { contractRepository } from "../repositories/contract.repository";
import { AuthServiceUnavailableError } from "../clients/auth-service.client";
import { assertPtMayActOnContract } from "../services/pt-restriction.service";
import { previewClientExit, terminateAsClient } from "../services/client-exit.service";
import { errorCodeBody } from "../utils/error-code.util";
import { clientHeaderOf } from "../services/client-compat.service";
import { VENUE_CONSENT_CAPABILITY_HEADER } from "../services/independent-venue-consent";
import {
  MEMBERSHIP_REQUIRED,
  MEMBERSHIP_DOES_NOT_COVER_CONTRACT,
  GYM_CONTRACT_REQUIRES_FIXED_DURATION,
} from "../services/contract-gym-membership.service";
import { AuditEntityType, ContractStatus } from "../generated/prisma";
import { prisma } from "../repositories/profile.repository";
import {
  createPresignedGetObject,
  isS3Ref,
  keyFromS3Ref,
} from "../services/s3-upload.service";

import { redactBreakdownForViewer, redactContractSplit, redactSettlementForViewer, type ContractViewer } from "../services/contract-dto";
import { assertNotSynthetic } from "../services/synthetic-guard.util";

/** Người đang gọi, theo danh tính đã xác minh (header x-user-* do authMiddleware ghi): quyết định hợp đồng trả về có kèm phần chia tiền hay không. */
const viewerOf = (req: any): ContractViewer => ({
  userId: req.headers["x-user-id"] as string | undefined,
  role: req.headers["x-user-role"] as string | undefined,
});

export const contractController = {
  // Client gửi yêu cầu hợp đồng cho một PT. clientUserId lấy từ danh tính đã xác minh, không lấy từ body.
  async requestContract(req: any, res: Response) {
    try {
      const clientUserId = req.headers["x-user-id"] as string;
      const contract = await contractService.requestContract(
        clientUserId,
        req.body,
        undefined,
        { clientHeader: clientHeaderOf(req), venueConsentHeader: req.headers?.[VENUE_CONSENT_CAPABILITY_HEADER] ?? null, ...auditMeta(req) },
      );
      res.status(201).json(redactContractSplit(contract, viewerOf(req)));
    } catch (error: any) {
      logger.error(error, "Request contract error");
      // LOW_AVAILABILITY phải kèm các trường mà hộp cảnh báo bên client cần (availableSlots, packageSessions,
      // nearestAvailableSlot); trước đây chỉ trả { error: message } nên mất cả ba, `code === "LOW_AVAILABILITY"` ở client
      // không bao giờ khớp và hộp thoại không hiện.
      res.status(error.status || 500).json({
        ...errorCodeBody(error),
        error: error.message || "Không gửi được yêu cầu hợp đồng",
        // 409 PACKAGE_CHANGED kèm gói dịch vụ ở trạng thái HIỆN TẠI (có version) để UI hiện điều khoản mới.
        ...(error.code === "PACKAGE_CHANGED" && error.package ? { package: error.package } : {}),
        ...(error.code === "LOW_AVAILABILITY"
          ? {
              code: error.code,
              availableSlots: error.availableSlots,
              packageSessions: error.packageSessions,
              nearestAvailableSlot: error.nearestAvailableSlot,
            }
          : {}),
        // Các từ chối liên quan gói thành viên kèm dữ kiện UI cần (gymId/brandId để dẫn tới mua gói; membershipEndDate/
        // contractEndDate để giải thích khoảng hở), vừa nằm trong `details` vừa trải phẳng để client đọc kiểu nào cũng được.
        ...(((error.status === 422 &&
          (error.code === MEMBERSHIP_REQUIRED || error.code === MEMBERSHIP_DOES_NOT_COVER_CONTRACT)) ||
          (error.status === 409 && error.code === GYM_CONTRACT_REQUIRES_FIXED_DURATION)) &&
        error.details
          ? { details: error.details, ...error.details }
          : {}),
      });
    }
  },

  // PT chấp nhận hợp đồng đang chờ; ptUserId từ danh tính đã xác minh, service kiểm hợp đồng có đúng của PT này
  async acceptContract(req: any, res: Response) {
    try {
      const ptUserId = req.headers["x-user-id"] as string;
      const contract = await contractService.acceptContract(
        req.params.id,
        ptUserId,
      );
      res.json(redactContractSplit(contract, viewerOf(req)));
    } catch (error: any) {
      logger.error(error, "Accept contract error");
      res.status(error.status || 500).json({
        error: error.message || "Không chấp nhận được hợp đồng",
        ...(error.status && typeof error.code === "string" ? { code: error.code } : {}),
        ...(error.code === "PT_TERMS_NOT_ACCEPTED" && error.termsVersion ? { termsVersion: error.termsVersion } : {}),
      });
    }
  },

  // PT từ chối hợp đồng đang chờ
  async rejectContract(req: any, res: Response) {
    try {
      const ptUserId = req.headers["x-user-id"] as string;
      const { reason } = req.body;
      const contract = await contractService.rejectContract(
        req.params.id,
        ptUserId,
        reason,
      );
      res.json(redactContractSplit(contract, viewerOf(req)));
    } catch (error: any) {
      logger.error(error, "Reject contract error");
      res
        .status(error.status || 500)
        .json({ error: error.message || "Không từ chối được hợp đồng", ...errorCodeBody(error) });
    }
  },

  // Một trong hai bên huỷ hợp đồng (service kiểm người gọi là PT hoặc client của hợp đồng)
  async cancelContract(req: any, res: Response) {
    try {
      const userId = req.headers["x-user-id"] as string;
      const { reason } = req.body;
      const contract = await contractService.cancelContract(
        req.params.id,
        userId,
        reason,
      );
      res.json(redactContractSplit(contract, viewerOf(req)));
    } catch (error: any) {
      logger.error(error, "Cancel contract error");
      res
        .status(error.status || 500)
        .json({ error: error.message || "Không huỷ được hợp đồng", ...errorCodeBody(error) });
    }
  },

  // PT tạo hợp đồng cho client (cũ, hiện không route nào gọi)
  async create(req: any, res: Response) {
    try {
      const ptUserId = req.headers["x-user-id"] as string;
      const contract = await contractService.create(ptUserId, req.body);
      res.status(201).json(redactContractSplit(contract, viewerOf(req)));
    } catch (error: any) {
      logger.error(error, "Create contract error");
      res
        .status(error.status || 500)
        .json({ error: error.message || "Không tạo được hợp đồng", ...errorCodeBody(error) });
    }
  },

  // Danh sách hợp đồng của PT; phần chia tiền bị che theo người xem (redactContractSplit)
  async getByPT(req: any, res: Response) {
    try {
      const ptUserId = req.headers["x-user-id"] as string;
      const { status } = req.query;
      const contracts = await contractService.getByPT(
        ptUserId,
        status as string,
      );
      res.json(redactContractSplit(contracts, viewerOf(req)));
    } catch (error: any) {
      logger.error(error, "Get PT contracts error");
      res.status(500).json({ error: "Không tải được danh sách hợp đồng" });
    }
  },

  // Danh sách hợp đồng của client
  async getByClient(req: any, res: Response) {
    try {
      const clientUserId = req.headers["x-user-id"] as string;
      const { status } = req.query;
      const contracts = await contractService.getByClient(
        clientUserId,
        status as string,
      );
      res.json(redactContractSplit(contracts, viewerOf(req)));
    } catch (error: any) {
      logger.error(error, "Get client contracts error");
      res.status(500).json({ error: "Không tải được danh sách hợp đồng" });
    }
  },

  // Lấy một hợp đồng theo id (kèm các buổi tập): chỉ hai bên của hợp đồng hoặc ADMIN đọc được, người khác 403
  // (cùng mẫu với moneyBreakdown/terminate bên dưới).
  async getById(req: any, res: Response) {
    try {
      const userId = req.headers["x-user-id"] as string;
      const role = req.headers["x-user-role"] as string;
      const contract = await contractService.getById(req.params.id);
      if (!contract) {
        res.status(404).json({ error: "Không tìm thấy hợp đồng" });
        return;
      }
      const isParty = contract.clientUserId === userId || contract.ptUserId === userId;
      if (!isParty && role !== "ADMIN") {
        res.status(403).json({ error: "Bạn không có quyền thực hiện thao tác này" });
        return;
      }
      res.json(redactContractSplit(contract, viewerOf(req)));
    } catch (error: any) {
      logger.error(error, "Get contract error");
      res.status(500).json({ error: "Không tải được hợp đồng" });
    }
  },

  // Cập nhật trạng thái hợp đồng (endpoint chung kiểu cũ, route đã bị gỡ)
  async updateStatus(req: any, res: Response) {
    try {
      const userId = req.headers["x-user-id"] as string;
      const userRole = req.headers["x-user-role"] as string;
      const { status } = req.body;
      const contract = await contractService.updateStatus(
        req.params.id,
        userId,
        status,
        userRole,
      );
      res.json(redactContractSplit(contract, viewerOf(req)));
    } catch (error: any) {
      logger.error(error, "Update contract status error");
      res.status(error.status || 500).json({
        error: error.message || "Không cập nhật được trạng thái hợp đồng",
        ...(error.status && typeof error.code === "string" ? { code: error.code } : {}),
        ...(error.code === "PT_TERMS_NOT_ACCEPTED" && error.termsVersion ? { termsVersion: error.termsVersion } : {}),
      });
    }
  },

  // PT sửa chi tiết hợp đồng (cũ, route đã bị gỡ)
  async update(req: any, res: Response) {
    try {
      const ptUserId = req.headers["x-user-id"] as string;
      const contract = await contractService.update(
        req.params.id,
        ptUserId,
        req.body,
      );
      res.json(redactContractSplit(contract, viewerOf(req)));
    } catch (error: any) {
      logger.error(error, "Update contract error");
      res
        .status(error.status || 500)
        .json({ error: error.message || "Không cập nhật được hợp đồng", ...errorCodeBody(error) });
    }
  },

  // PT ghi nhận một buổi đã hoàn thành (cũ, route đã bị gỡ)
  async logSession(req: any, res: Response) {
    try {
      const ptUserId = req.headers["x-user-id"] as string;
      const contract = await contractService.incrementSession(
        req.params.id,
        ptUserId,
      );
      res.json(redactContractSplit(contract, viewerOf(req)));
    } catch (error: any) {
      logger.error(error, "Log session error");
      res
        .status(error.status || 500)
        .json({ error: error.message || "Không ghi nhận được buổi tập", ...errorCodeBody(error) });
    }
  },

  // Kiểm tra quan hệ giữa hai user (để cấp quyền gọi). Không xác minh được trạng thái tài khoản thì 503.
  async checkRelationship(req: any, res: Response) {
    try {
      const { userAId, userBId } = req.query;
      if (!userAId || !userBId) {
        res.status(400).json({ error: "userAId and userBId are required" });
        return;
      }
      const result = await contractService.checkRelationship(
        userAId as string,
        userBId as string,
      );
      res.json(result);
    } catch (error: any) {
      if (error instanceof AuthServiceUnavailableError) {
        res.status(503).json({ error: "Account status cannot be verified right now" });
        return;
      }
      logger.error(error, "Check relationship error");
      res.status(500).json({ error: "Failed to check relationship" });
    }
  },

  // NỘI BỘ: fitness-service gọi trước mọi yêu cầu PT/coach đọc dữ liệu client hoặc gán kế hoạch. Chặt chẽ: chỉ hợp đồng ACTIVE
  // và đúng chiều PT -> client (xem doc comment của checkActivePtClientRelationship trong contract.service.ts).
  async checkActivePtClientRelationship(req: any, res: Response) {
    try {
      const { ptUserId, clientUserId } = req.query;
      if (!ptUserId || !clientUserId || typeof ptUserId !== "string" || typeof clientUserId !== "string") {
        res.status(400).json({ error: "ptUserId and clientUserId are required" });
        return;
      }
      const result = await contractService.checkActivePtClientRelationship(ptUserId, clientUserId);
      res.json(result);
    } catch (error: any) {
      logger.error(error, "checkActivePtClientRelationship error");
      res.status(500).json({ error: "Failed to verify PT-client relationship" });
    }
  },

  // NỘI BỘ: fitness-service lấy danh sách client đang ACTIVE của PT để dựng bảng theo dõi mức tuân thủ.
  async listActiveClientsForPt(req: any, res: Response) {
    try {
      const { ptUserId } = req.query;
      if (!ptUserId || typeof ptUserId !== "string" || ptUserId.trim() === "") {
        res.status(400).json({ error: "ptUserId is required" });
        return;
      }
      res.json(await contractService.listActiveClientIdsForPt(ptUserId.trim()));
    } catch (error: any) {
      logger.error(error, "listActiveClientsForPt error");
      res.status(500).json({ error: "Failed to list active clients" });
    }
  },

  // NỘI BỘ: ai-service gọi để kiểm hợp đồng đang ACTIVE và lấy id của PT.
  // Bảo mật: kiểm clientId đúng là chủ hợp đồng này và hợp đồng đang ACTIVE.
  // Kết quả tối thiểu { ptUserId, contractId }, không trả cả object hợp đồng.
  async getActivePTForClient(req: any, res: Response) {
    try {
      const { clientId, contractId } = req.query;
      if (!clientId || typeof clientId !== "string" || clientId.trim() === "") {
        res.status(400).json({ error: "clientId is required" });
        return;
      }
      if (
        contractId !== undefined &&
        (typeof contractId !== "string" || contractId.trim() === "")
      ) {
        res
          .status(400)
          .json({ error: "contractId must be a non-empty string" });
        return;
      }

      const where: any = {
        clientUserId: clientId.trim(),
        status: ContractStatus.ACTIVE,
      };
      if (contractId) where.id = contractId.trim();

      const contract = await prisma.contract.findFirst({
        where,
        select: { id: true, ptUserId: true },
        orderBy: { startDate: "desc" },
      });

      if (!contract) {
        res.json({ ptUserId: null });
        return;
      }
      res.json({ ptUserId: contract.ptUserId, contractId: contract.id });
    } catch (error: any) {
      logger.error(error, "getActivePTForClient error");
      res.status(500).json({ error: "Failed to verify contract" });
    }
  },

  // NỘI BỘ: ai-service gọi ngay sau khi một đơn mua dịch vụ PT cá nhân hoá trên Marketplace đã thanh toán. Vì sao bỏ qua luồng
  // yêu cầu/chấp nhận thông thường: xem doc comment của contractService.createMarketplaceContract.
  async createMarketplaceContract(req: any, res: Response) {
    try {
      const { ptUserId, clientUserId, packageName, description, price, paymentTransactionId } = req.body ?? {};
      if (!ptUserId || !clientUserId || !packageName || typeof price !== "number") {
        res.status(400).json({ error: "ptUserId, clientUserId, packageName, and price are required" });
        return;
      }
      const contract = await contractService.createMarketplaceContract({
        ptUserId,
        clientUserId,
        packageName,
        description,
        price,
        paymentTransactionId,
      });
      res.status(201).json({ contractId: contract.id });
    } catch (error: any) {
      logger.error(error, "createMarketplaceContract error");
      res.status(500).json({ error: "Failed to create marketplace contract" });
    }
  },

  // NỘI BỘ: ai-service gọi TRƯỚC khi bắt đầu checkout dịch vụ cá nhân hoá: giữa PT này và client này đã có hợp đồng PT còn hiệu lực
  // (chưa ở trạng thái cuối, kể cả PENDING_PAYMENT) chưa? Hợp đồng sinh từ Marketplace không tính. Xem contractService.hasStandingPtContract.
  async hasStandingPtContract(req: any, res: Response) {
    try {
      const { ptUserId, clientUserId } = req.query;
      if (!ptUserId || !clientUserId || typeof ptUserId !== "string" || typeof clientUserId !== "string") {
        res.status(400).json({ error: "ptUserId and clientUserId are required" });
        return;
      }
      res.json({ conflict: await contractService.hasStandingPtContract(ptUserId, clientUserId) });
    } catch (error: any) {
      logger.error(error, "hasStandingPtContract error");
      res.status(500).json({ error: "Failed to check existing PT contract" });
    }
  },

  // NỘI BỘ: chat-service gọi để quyết định hai user có được chat với nhau không.
  // Đã nới: client được chat với PT đã APPROVED để tìm hiểu trước khi có hợp đồng.
  // Được bảo vệ bằng serviceSecretMiddleware (mount dưới /internal).
  async chatEligibility(req: any, res: Response) {
    try {
      const { fromUserId, toUserId } = req.query;
      if (!fromUserId || !toUserId) {
        res.status(400).json({ error: "fromUserId and toUserId are required" });
        return;
      }
      const result = await contractService.computeChatEligibility(
        String(fromUserId),
        String(toUserId),
      );
      res.json(result);
    } catch (error: any) {
      if (error instanceof AuthServiceUnavailableError) {
        res.status(503).json({ error: "Account status cannot be verified right now" });
        return;
      }
      logger.error(error, "Chat-eligibility error");
      res.status(500).json({ error: "Failed to compute chat eligibility" });
    }
  },

  // Tải PDF hợp đồng đã sinh: chỉ client, PT của hợp đồng hoặc ADMIN (nếu không thì 403)
  async getContractPdf(req: any, res: Response) {
    try {
      const userId = req.headers["x-user-id"] as string;
      const userRole = req.headers["x-user-role"] as string;
      const contract = await contractRepository.findById(req.params.id);

      if (!contract) {
        res.status(404).json({ error: "Không tìm thấy hợp đồng" });
        return;
      }

      if (
        userId !== contract.clientUserId &&
        userId !== contract.ptUserId &&
        userRole !== "ADMIN"
      ) {
        res.status(403).json({ error: "Bạn không có quyền thực hiện thao tác này" });
        return;
      }

      if (!contract.contractPdfPath) {
        res.status(404).json({ error: "Chưa có tệp PDF của hợp đồng" });
        return;
      }

      // Chỉ dùng đường dẫn lưu trong DB, không bao giờ lấy từ input của request (chống path traversal).
      // PDF trên S3 thì chuyển hướng 302 sang link presigned GET ngắn hạn; PDF trên đĩa local thì trả file trực tiếp.
      if (isS3Ref(contract.contractPdfPath)) {
        const key = keyFromS3Ref(contract.contractPdfPath);
        const signedUrl = await createPresignedGetObject({ key });
        res.redirect(302, signedUrl);
        return;
      }

      const absPath = path.isAbsolute(contract.contractPdfPath)
        ? contract.contractPdfPath
        : path.join(process.cwd(), contract.contractPdfPath);

      if (!fs.existsSync(absPath)) {
        res.status(404).json({ error: "Không tìm thấy tệp PDF của hợp đồng" });
        return;
      }

      res.sendFile(absPath);
    } catch (error: any) {
      logger.error(error, "Get contract PDF error");
      res.status(500).json({ error: "Không tải được tệp PDF của hợp đồng" });
    }
  },

  // Tóm tắt thu nhập của PT (danh tính lấy từ token)
  async getEarnings(req: any, res: Response) {
    try {
      const ptUserId = req.headers["x-user-id"] as string;
      const earnings = await contractService.getEarnings(ptUserId);
      res.json(earnings);
    } catch (error: any) {
      logger.error(error, "Get earnings error");
      res.status(500).json({ error: "Không tải được thu nhập" });
    }
  },

  // Client bắt đầu thanh toán hợp đồng PENDING_PAYMENT qua cổng đã chọn. Trả URL chuyển hướng; hợp đồng được kích hoạt ở webhook, không phải ở đây.
  async pay(req: any, res: Response) {
    try {
      const clientUserId = req.headers['x-user-id'] as string;
      const provider = typeof req.body?.provider === 'string' ? req.body.provider.toUpperCase() : undefined;
      // Cùng cách nhận biết nền tảng như detectPlatform của ai-service/gym-service: app Expo đặt `Origin: http://localhost` cố định,
      // không có port, trên request checkout (frontend/mobile MOBILE_CHECKOUT); trình duyệt thật không gửi giá trị này (web dev luôn có port).
      const platform: 'web' | 'mobile' = req.headers.origin === 'http://localhost' ? 'mobile' : 'web';
      const returnBaseUrl = typeof req.headers['x-public-base-url'] === 'string' ? req.headers['x-public-base-url'] : undefined;
      const result = await contractService.pay(req.params.id, clientUserId, provider, platform, returnBaseUrl);
      // `result.contract` là dòng thô (phần chia đã chốt, holdback, đã giải ngân cho...): client nhận bản đã bỏ các trường đó.
      res.json(redactContractSplit(result, viewerOf(req)));
    } catch (error: any) {
      if (error.message === 'ALREADY_PAID') {
        res.status(409).json({ error: error.message });
        return;
      }
      if (error.code === 'PROVIDER_NOT_CONFIGURED') {
        res.status(400).json({ error: error.message, code: error.code });
        return;
      }
      logger.error(error, 'Contract pay error');
      res.status(error.status || 500).json({
        error: error.message || 'Không thanh toán được hợp đồng',
        ...(error.status && typeof error.code === 'string' ? { code: error.code } : {}),
      });
    }
  },

  // PT gửi nhận xét cho client trên hợp đồng đang ACTIVE. Dùng req.user (do authMiddleware gắn trực tiếp cho route này) thay vì
  // header `x-user-id` như các hàm khác trong file: header đó chỉ được gateway chèn lúc proxy, nên request đi thẳng vào service
  // (không qua gateway) sẽ đọc ra undefined. req.user đúng trong cả hai trường hợp.
  async sendFeedback(req: any, res: Response) {
    try {
      const ptUserId = req.user!.id as string;
      const result = await contractService.sendFeedback(req.params.id, ptUserId, req.body?.text);
      res.json(result);
    } catch (error: any) {
      if (error.status) {
        res.status(error.status).json({ error: error.message, ...errorCodeBody(error) });
        return;
      }
      logger.error(error, 'Contract sendFeedback error');
      res.status(500).json({ error: 'Không gửi được nhận xét' });
    }
  },

  // Bảng tiền của hợp đồng: chỉ hai bên hoặc ADMIN đọc được.
  async moneyBreakdown(req: any, res: Response) {
    try {
      const userId = req.headers['x-user-id'] as string;
      const role = req.headers['x-user-role'] as string;
      const contract = await contractService.getById(req.params.id);
      if (!contract) {
        res.status(404).json({ error: 'Không tìm thấy hợp đồng' });
        return;
      }
      const isParty = contract.clientUserId === userId || contract.ptUserId === userId;
      if (!isParty && role !== 'ADMIN') {
        res.status(403).json({ error: 'Bạn không có quyền thực hiện thao tác này' });
        return;
      }
      assertNotSynthetic(contract);
      // Bản xem trước được tính với CHÍNH điều khoản mà lúc kết thúc sẽ gửi đi (lý do + số buổi đang giữ), qua một helper chung trong
      // client-exit.service.ts: nên `refundIfCancelledNow` đúng bằng số tiền thực sự hoàn nếu huỷ ngay, `exitReasonIfCancelledNow`
      // cho biết lý do nào sẽ áp dụng, `unresolvedSessions` là số buổi mà giá trị của chúng sẽ vẫn bị giữ, còn `reasonUsed` /
      // `unresolvedAmountHeld` của payment-service được chuyển tiếp nguyên.
      const data = await previewClientExit(req.params.id);
      if (!data) {
        res.status(400).json({ error: 'Hợp đồng chưa có giá hoặc số buổi để thống kê tiền' });
        return;
      }
      res.json(redactBreakdownForViewer(data, viewerOf(req), contract.ptUserId));
    } catch (error: any) {
      logger.error(error, 'Money breakdown error');
      res.status(error.status || 500).json({ error: error.message || 'Không tải được thống kê tiền của hợp đồng', ...errorCodeBody(error) });
    }
  },

  /**
   * Kết thúc hợp đồng và tất toán tiền dứt điểm.
   *
   * Lý do quyết định ai gánh chi phí nên không bao giờ nhận nguyên giá trị người gọi khai: client chỉ được khai huỷ của chính mình,
   * PT chỉ được khai rút lui của chính mình, và chỉ admin mới dùng được các lý do không bị phạt. Nếu cho PT tự khai MUTUAL thì
   * PT có cách né phí huỷ.
   */
  async terminate(req: any, res: Response) {
    try {
      const userId = req.headers['x-user-id'] as string;
      const role = req.headers['x-user-role'] as string;
      const reason = String(req.body?.reason ?? '').toUpperCase();

      const contract = await contractService.getById(req.params.id);
      if (!contract) {
        res.status(404).json({ error: 'Không tìm thấy hợp đồng' });
        return;
      }

      const isClient = contract.clientUserId === userId;
      const isPt = contract.ptUserId === userId;
      const isAdmin = role === 'ADMIN';

      const allowed: Record<string, boolean> = {
        CLIENT_CANCELLED: isClient || isAdmin,
        PT_CANCELLED: isPt || isAdmin,
        PT_BANNED: isAdmin, // đã gỡ cho các lần kết thúc MỚI - bị từ chối bên dưới bằng REASON_RETIRED; giữ trong bảng để không bị coi là lý do "lạ"
        SERVICE_DISCONTINUED_BY_PLATFORM: isAdmin,
        MUTUAL: isAdmin,
        EXPIRED: isAdmin,
        COMPLETED: isAdmin,
        // Đây là QUYỀN client tự thực hiện (không tự động, không chỉ admin) nhưng chỉ khi đã đủ điều kiện. Phép đếm ngay bên dưới mới là
        // thứ chặn client khai lý do này trên hợp đồng bất kỳ; giá trị boolean ở đây chỉ nói "client là loại người gọi được phép chọn lý do này".
        PT_REPEATED_NO_SHOW: isClient || isAdmin,
      };
      if (!(reason in allowed)) {
        res.status(400).json({ error: `Lý do kết thúc hợp đồng không hợp lệ: ${reason}` });
        return;
      }
      if (reason === 'PT_BANNED') {
        // Bị cấm là quyết định của nền tảng, không chứng minh PT này đã làm sai với client. Các lần kết thúc mới dùng SERVICE_DISCONTINUED_BY_PLATFORM.
        res.status(400).json({ error: 'Lý do PT_BANNED không còn dùng nữa, hãy dùng SERVICE_DISCONTINUED_BY_PLATFORM', code: 'REASON_RETIRED' });
        return;
      }
      if (!allowed[reason]) {
        res.status(403).json({ error: `Bạn không có quyền kết thúc hợp đồng này với lý do ${reason}` });
        return;
      }
      assertNotSynthetic(contract);

      // Không tin lời người gọi với lý do DUY NHẤT mà client tự khai để được hoàn tiền đầy đủ: đếm lại ở server các buổi lỗi do PT
      // (ptAtFault) trên CHÍNH hợp đồng này. Admin dùng cùng lý do (vd thay mặt client qua kênh hỗ trợ) được miễn phép đếm, vì admin vốn
      // đã dùng được MUTUAL (và PT_BANNED trước đây) mà không cần điều kiện gì, nên siết riêng lý do này với admin là bất nhất.
      if (reason === "PT_REPEATED_NO_SHOW" && !isAdmin) {
        const { eligible, count, threshold } = await contractService.repeatedNoShowEligibility(req.params.id);
        if (!eligible) {
          res.status(403).json({
            error: `Chưa đủ điều kiện — cần ít nhất ${threshold} lần huấn luyện viên vắng mặt được xác nhận (hiện tại: ${count})`,
          });
          return;
        }
      }

      // Chế độ hạn chế: PT đang bị tạm đình chỉ không được tự kết thúc hợp đồng (PT_CANCELLED có phạt cho PT), nếu không hệ thống sẽ ghi
      // một lần chấm dứt do lỗi PT cho một PT chỉ đang bị tạm dừng. Các lần chấm dứt do admin giữ nguyên lý do và công thức riêng.
      if (isPt && !isAdmin) await assertPtMayActOnContract(userId, req.params.id);

      // Client tự huỷ đi qua bước kiểm tra thoát hợp đồng (client-exit.service.ts): khi PT của hợp đồng đang bị hạn chế, SERVER tự đổi
      // lý do thành CLIENT_EXIT_DUE_TO_PT_RESTRICTION (hoàn 100% giá trị chưa dùng, không phí). Request không bao giờ mang lý do này
      // và cũng không được chấp nhận nếu có (nó không nằm trong bảng `allowed` ở trên). Mọi người gọi và lý do khác đi theo đường cũ bên dưới.
      let result: any;
      // Một lần kết thúc đã được ghi nhận thì giữ lý do đã ghi: gọi lại, hoặc người khác yêu cầu lý do khác, đều hoàn tất CHÍNH lần
      // kết thúc đó và được báo lý do thực sự đã dùng.
      let recordedReason: string = reason;
      let alreadyEnding = false;
      let exit: Awaited<ReturnType<typeof terminateAsClient>> | null = null;
      if (reason === 'CLIENT_CANCELLED' && isClient) {
        const outcome = await terminateAsClient(req.params.id, userId, {
          audit: auditMeta(req),
          // Client đã xác nhận điều khoản không phí mà họ được hiển thị: nếu điều khoản đó không còn đúng thì từ chối
          // (409 PT_RESTRICTION_LIFTED) thay vì lặng lẽ tính phí huỷ thông thường.
          expectNoPenalty: req.body?.expectNoPenalty === true,
        });
        result = outcome.settlement;
        if (outcome.mode !== 'ORDINARY') exit = outcome;
      } else {
        const settled = await settleContractTermination(req.params.id, reason as any);
        result = settled?.result ?? null;
        recordedReason = settled?.reason ?? reason;
        alreadyEnding = !!settled && !settled.statusWritten;
      }

      if (exit) {
        // Service thoát hợp đồng đã tự ghi dòng audit (một lần, bởi lần gọi đã đổi trạng thái).
        res.json({
          contractId: req.params.id,
          reason: exit.reason,
          requestedReason: reason,
          exitWithoutPenalty: exit.reason === 'CLIENT_EXIT_DUE_TO_PT_RESTRICTION',
          alreadyTerminated: exit.mode === 'ALREADY_EXITED' || exit.mode === 'ALREADY_ENDED',
          unresolvedSessions: exit.unresolvedSessions,
          settlement: redactSettlementForViewer(result, viewerOf(req), contract.ptUserId),
        });
        return;
      }

      // Lý do quyết định ai trả tiền nên ghi lại ai đã khai và với tư cách nào. "Admin kết thúc kiểu MUTUAL" và "PT kết thúc kiểu MUTUAL"
      // tất toán khác nhau, và sau này chỉ log mới phân biệt được.
      await auditService.record({
        actorUserId: userId,
        action: "CONTRACT_TERMINATED",
        entityType: AuditEntityType.CONTRACT,
        entityId: req.params.id,
        metadata: {
          reason: recordedReason,
          requestedReason: reason,
          actorRole: isAdmin ? "ADMIN" : isPt ? "PT" : isClient ? "CLIENT" : "UNKNOWN",
          refund: result?.refund ?? null,
          statusBefore: contract.status,
          alreadyEnding,
        },
        ...auditMeta(req),
      });

      res.json({
        contractId: req.params.id,
        reason: recordedReason,
        ...(recordedReason !== reason ? { requestedReason: reason } : {}),
        ...(alreadyEnding ? { alreadyTerminated: true } : {}),
        settlement: redactSettlementForViewer(result, viewerOf(req), contract.ptUserId),
      });
    } catch (error: any) {
      logger.error(error, 'Contract terminate error');
      // 409 PT_RESTRICTION_LIFTED kèm điều khoản đang đúng hiện nay (bảng tiền đầy đủ): client chỉ nhận phần tổng hợp dành cho client.
      let extra = error.status && error.extra ? error.extra : {};
      if (extra.currentTerms) {
        const owner = await contractRepository.findById(req.params.id).catch(() => null);
        extra = { ...extra, currentTerms: owner ? redactBreakdownForViewer(extra.currentTerms, viewerOf(req), owner.ptUserId) : null };
      }
      res.status(error.status || 500).json({ error: error.message || 'Không kết thúc được hợp đồng', ...errorCodeBody(error), ...extra });
    }
  },

  // NỘI BỘ: payment-service gọi sau khi giao dịch chuyển ví đã PAID. Service kiểm lại giao dịch với payment-service trước khi kích hoạt.
  async activateAfterPayment(req: any, res: Response) {
    try {
      const { transactionId } = req.body;
      const contract = await contractService.activateAfterPayment(req.params.id, transactionId);
      res.json({ success: true, data: contract });
    } catch (error: any) {
      // 409 CONTRACT_NOT_ACTIVATABLE là câu trả lời dứt khoát chứ không phải lỗi (payment-service sẽ hoàn tiền cho client khi nhận mã này);
      // service đã log ở mức warn nên ở đây không log như lỗi.
      if (error.code === CONTRACT_NOT_ACTIVATABLE) {
        res.status(409).json({
          success: false,
          error: { code: CONTRACT_NOT_ACTIVATABLE, message: error.message, currentStatus: error.currentStatus },
        });
        return;
      }
      logger.error(error, 'Internal activate-after-payment error');
      res.status(error.status || 500).json({ success: false, error: { message: error.message } });
    }
  },

  // NỘI BỘ: payment-service gọi sau khi hoàn tiền (đảo giao dịch) thành công. Service kiểm cả giao dịch gốc lẫn giao dịch hoàn tiền.
  async cancelAfterRefund(req: any, res: Response) {
    try {
      const { originalTransactionId, refundTransactionId } = req.body;
      const contract = await contractService.cancelAfterRefund(req.params.id, originalTransactionId, refundTransactionId);
      res.json({ success: true, data: contract });
    } catch (error: any) {
      logger.error(error, 'Internal cancel-after-refund error');
      res.status(error.status || 500).json({ success: false, error: { message: error.message } });
    }
  },
};
