import { Response } from "express";
import path from "path";
import fs from "fs";
import { AuthRequest } from "../middleware/auth.middleware";
import { ptApplicationService } from "../services/pt_application.service";
import {
  signPtApplicationDocumentUrls,
  verifyDocumentS3Key,
  verifyDocumentUrl,
} from "../utils/ptDocumentUrl.util";
import { logger } from "@gym-coach/shared";
import { ptTermsService } from "../services/pt-terms.service";
import { auditMeta } from "../services/audit.service";
import { profileRepository } from "../repositories/profile.repository";
import { clientErrorMessage } from "../utils/db-error.util";
import { errorCodeBody } from "../utils/error-code.util";
import { PTApplicationStatus } from "../generated/prisma";
import {
  createPresignedGetObject,
  createPtApplicationDocumentUploadUrl,
  isOwnPtApplicationDocumentKey,
  ptApplicationDocumentUrlForKey,
} from "../services/s3-upload.service";

const MAX_PAGE_SIZE = 200;
/** Rows of a list that was asked for with neither `page` nor `limit`. */
const DEFAULT_BARE_PAGE_SIZE = 50;

/**
 * Phân trang tuỳ chọn cho danh sách của admin. Không có `page` lẫn `limit` thì trả null; có một trong hai thì kiểm cả hai
 * (số nguyên dương, limit bị chặn trên), cái thiếu lấy mặc định (page 1, limit 20). Giá trị sai trả "invalid" để controller
 * báo 400, không bỏ qua âm thầm. (Lưu ý: listApplications bên dưới luôn quy về một trang, kể cả khi trả null.)
 */
function parsePaging(query: any): { page: number; limit: number } | null | "invalid" {
  const rawPage = query?.page;
  const rawLimit = query?.limit;
  if (rawPage === undefined && rawLimit === undefined) return null;
  const toInt = (raw: unknown, fallback: number): number | null => {
    if (raw === undefined) return fallback;
    if (typeof raw !== "string" || !/^\d{1,9}$/.test(raw)) return null;
    return Number(raw);
  };
  const page = toInt(rawPage, 1);
  const limit = toInt(rawLimit, 20);
  if (page === null || limit === null || page < 1 || limit < 1 || limit > MAX_PAGE_SIZE) return "invalid";
  return { page, limit };
}

const INVALID_INPUT = "Dữ liệu gửi lên không hợp lệ. Vui lòng kiểm tra lại các trường đã nhập.";

const PT_APPLICATION_STATUSES = Object.values(PTApplicationStatus) as string[];
function isPtApplicationStatus(value: unknown): boolean {
  return typeof value === "string" && PT_APPLICATION_STATUSES.includes(value);
}

// Chỉ nhận tên file thuần (do multer sinh: fieldname-timestamp-random.ext), từ chối thẳng path traversal (`..`, `/`).
const SAFE_FILENAME_RE = /^[a-zA-Z0-9_.-]+$/;
const UPLOADS_DIR = path.join(process.cwd(), "uploads", "pt-applications");

export const ptApplicationController = {
  /** Nội dung điều khoản PT hiện hành + tình trạng của user này (đã đồng ý / phải xác nhận lại). Mọi user đã đăng nhập. */
  async getTerms(req: AuthRequest, res: Response) {
    try {
      const profile = await profileRepository.findByUserId(req.user!.id);
      return res.json(await ptTermsService.getForUser(req.user!.id, profile?.isPT === true));
    } catch (error: any) {
      logger.error(error, "Get PT terms error");
      return res.status(500).json({ error: "Lỗi hệ thống. Vui lòng thử lại sau" });
    }
  },

  /** Xác nhận điều khoản ở phiên bản HIỆN HÀNH (gọi lại không tạo thêm bản ghi). Phiên bản cũ/không biết trả 409 kèm phiên bản hiện hành. */
  async acceptTerms(req: AuthRequest, res: Response) {
    try {
      const version = typeof req.body?.version === "string" ? req.body.version : undefined;
      const profile = await profileRepository.findByUserId(req.user!.id);
      // PT đã được duyệt thì là xác nhận lại; người khác ở đây là ứng viên xác nhận trước khi nộp. IP/user-agent ghi kèm (auditMeta).
      const source = profile?.isPT === true ? "RECONFIRM" : "APPLICATION";
      return res.json(await ptTermsService.accept(req.user!.id, version, source, auditMeta(req)));
    } catch (error: any) {
      logger.error(error, "Accept PT terms error");
      if (error?.status && typeof error.code === "string") {
        return res.status(error.status).json({ error: error.message, code: error.code, termsVersion: error.termsVersion });
      }
      return res.status(500).json({ error: "Lỗi hệ thống. Vui lòng thử lại sau" });
    }
  },

  // Ứng viên chỉ đọc đơn của chính mình (userId từ token); link giấy tờ trong kết quả đã được ký.
  async getMe(req: AuthRequest, res: Response) {
    try {
      const app = await ptApplicationService.getMe(req.user!.id);
      return res.json(app);
    } catch (error: any) {
      logger.error(error, "Get my PT application error");
      return res.status(500).json({ error: "Lỗi hệ thống. Vui lòng thử lại sau" });
    }
  },

  // Lưu nháp: userId từ token; service giới hạn trường được ghi và chuẩn hoá lại link giấy tờ. Lỗi 409 giữ nguyên, lỗi khác trả 400.
  async saveDraft(req: AuthRequest, res: Response) {
    try {
      const app = await ptApplicationService.saveDraft(req.user!.id, req.body);
      return res.json(app);
    } catch (error: any) {
      logger.error(error, "Save PT application draft error");
      return res.status(error?.status === 409 ? 409 : 400).json({ error: clientErrorMessage(error, INVALID_INPUT), ...errorCodeBody(error) });
    }
  },

  // Nộp đơn: kèm termsVersion nếu ứng viên vừa tick đồng ý điều khoản; lỗi PT_TERMS_* trả kèm phiên bản hiện hành.
  async submit(req: AuthRequest, res: Response) {
    try {
      const termsVersion = typeof req.body?.termsVersion === "string" ? req.body.termsVersion : undefined;
      const app = await ptApplicationService.submit(req.user!.id, { termsVersion, meta: auditMeta(req) });
      return res.json(app);
    } catch (error: any) {
      logger.error(error, "Submit PT application error");
      if (typeof error?.code === "string" && error.code.startsWith("PT_TERMS_") && error.status) {
        return res.status(error.status).json({ error: error.message, code: error.code, termsVersion: error.termsVersion });
      }
      return res
        .status(error?.status === 409 ? 409 : 400)
        .json({ error: clientErrorMessage(error, INVALID_INPUT), ...errorCodeBody(error) });
    }
  },

  async upload(req: AuthRequest, res: Response) {
    try {
      if (!req.file) {
        return res.status(400).json({ error: "Chưa chọn tệp để tải lên" });
      }
      // `url` là tham chiếu CHUẨN, ổn định để frontend giữ trong state form và gửi lại qua saveDraft; cố ý không bao giờ là
      // link ký/có hạn (upsertDraft trong pt_application.repository.ts vẫn chuẩn hoá mọi link ký mà client lỡ gửi lại, nên đây
      // chỉ là lớp bảo vệ thứ hai). `previewUrl` là link ký sống ngắn để trình duyệt hiện ảnh ngay sau khi upload bằng <img src>
      // thường (thư mục này không còn được phục vụ tĩnh, xem app.ts).
      const url = `/uploads/pt-applications/${req.file.filename}`;
      return res.json({
        url,
        previewUrl: signPtApplicationDocumentUrls({ portraitPhotoUrl: url })
          .portraitPhotoUrl,
        filename: req.file.originalname,
      });
    } catch (error: any) {
      logger.error(error, "PT application upload error");
      return res.status(500).json({ error: "Lỗi hệ thống. Vui lòng thử lại sau" });
    }
  },

  // Cấp URL PUT S3 cho tài liệu của chính user (key chứa userId lấy từ token). Server chỉ giới hạn contentType khai báo
  // (jpeg/png/pdf); không kiểm byte thật của file sau khi client PUT.
  async presignUpload(req: AuthRequest, res: Response) {
    try {
      const contentType = req.body?.contentType;
      if (typeof contentType !== "string" || !contentType) {
        return res.status(400).json({ error: "Thiếu loại tệp (contentType)" });
      }
      const target = await createPtApplicationDocumentUploadUrl(
        req.user!.id,
        contentType,
      );
      return res.json(target);
    } catch (error: any) {
      if (error?.status) {
        return res.status(error.status).json({ error: error.message, ...errorCodeBody(error) });
      }
      logger.error(error, "PT application presign upload error");
      return res.status(500).json({ error: "Lỗi hệ thống. Vui lòng thử lại sau" });
    }
  },

  // Xác nhận file đã upload lên S3: chỉ kiểm key có thuộc về user trong token không (403 nếu không), không kiểm object có tồn tại.
  async confirmUpload(req: AuthRequest, res: Response) {
    try {
      const key = req.body?.key;
      if (typeof key !== "string" || !key) {
        return res.status(400).json({ error: "Thiếu khoá tệp (key)" });
      }
      if (!isOwnPtApplicationDocumentKey(req.user!.id, key)) {
        return res.status(403).json({ error: "Tệp này không thuộc về bạn" });
      }
      const url = ptApplicationDocumentUrlForKey(key);
      return res.json({
        key,
        url,
        previewUrl: signPtApplicationDocumentUrls({ portraitPhotoUrl: url })
          .portraitPhotoUrl,
      });
    } catch (error: any) {
      if (error?.status) {
        return res.status(error.status).json({ error: error.message });
      }
      logger.error(error, "PT application confirm upload error");
      return res.status(500).json({ error: "Lỗi hệ thống. Vui lòng thử lại sau" });
    }
  },

  /**
   * Trả giấy tờ của hồ sơ PT lưu trên đĩa local. Không cần header Authorization (<img src=...> thường dùng được): quyền được
   * chứng minh bằng query `exp`/`sig`, vốn chỉ được cấp bởi getMe/getById/listApplications/adminReviewAction (tất cả đã nằm sau
   * authMiddleware và các route chỉ cho chủ đơn hoặc ADMIN). Lý do chi tiết xem comment đầu ptDocumentUrl.util.ts.
   */
  async getDocument(req: AuthRequest, res: Response) {
    const { filename } = req.params;
    const { exp, sig } = req.query;

    if (!SAFE_FILENAME_RE.test(filename)) {
      return res.status(400).json({ error: "Tên tệp không hợp lệ" });
    }
    if (!verifyDocumentUrl(filename, exp as string | undefined, sig as string | undefined)) {
      return res.status(403).json({ error: "Liên kết không hợp lệ hoặc đã hết hạn" });
    }

    const filePath = path.join(UPLOADS_DIR, filename);
    // Lớp bảo vệ thứ hai phòng bất ngờ của path.join: đường dẫn sau khi nối vẫn phải nằm trong UPLOADS_DIR.
    if (!filePath.startsWith(UPLOADS_DIR + path.sep) && filePath !== UPLOADS_DIR) {
      return res.status(400).json({ error: "Tên tệp không hợp lệ" });
    }
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ error: "Không tìm thấy" });
    }
    return res.sendFile(filePath);
  },

  // Giấy tờ lưu trên S3: kiểm chữ ký rồi chuyển hướng 302 sang link presigned GET sống ngắn (mặc định 300 giây).
  async getS3Document(req: AuthRequest, res: Response) {
    const key = typeof req.query.key === "string" ? req.query.key : "";
    const exp = req.query.exp as string | undefined;
    const sig = req.query.sig as string | undefined;

    if (!verifyDocumentS3Key(key, exp, sig)) {
      return res.status(403).json({ error: "Liên kết không hợp lệ hoặc đã hết hạn" });
    }

    try {
      const url = await createPresignedGetObject({ key });
      return res.redirect(302, url);
    } catch (error: any) {
      if (error?.status) {
        return res.status(error.status).json({ error: error.message });
      }
      logger.error(error, "PT application S3 document redirect error");
      return res.status(500).json({ error: "Lỗi hệ thống. Vui lòng thử lại sau" });
    }
  },

  // Các endpoint của admin (route đã chặn bằng vai trò ADMIN)
  async listApplications(req: AuthRequest, res: Response) {
    try {
      // ?status lạ từng chạm tới Prisma và bị từ chối bằng 500 (enum sai). Key có mặt mà không phải đúng một status hợp lệ
      // (NEEDS_INFO, chữ thường, rỗng, lặp) là lỗi của caller: trả 400 kèm mã máy đọc được. Không có key nghĩa là không lọc.
      const rawStatus = req.query.status;
      if (rawStatus !== undefined && !isPtApplicationStatus(rawStatus)) {
        return res.status(400).json({
          error: `Trạng thái lọc không hợp lệ. Giá trị hợp lệ: ${PT_APPLICATION_STATUSES.join(", ")}.`,
          code: "INVALID_STATUS_FILTER",
        });
      }
      // `q` là ô tìm theo tên / email ứng viên (một chuỗi, tối đa 100 ký tự).
      const rawQ = req.query.q;
      if (rawQ !== undefined && (typeof rawQ !== "string" || rawQ.length > 100)) {
        return res.status(400).json({ error: "Từ khoá tìm kiếm không hợp lệ (tối đa 100 ký tự).", code: "INVALID_SEARCH" });
      }
      // `order=oldest`: thứ tự hàng đợi duyệt (nộp sớm nhất trước). Giá trị khác là lỗi của caller.
      const rawOrder = req.query.order;
      if (rawOrder !== undefined && rawOrder !== "oldest") {
        return res.status(400).json({ error: "Thứ tự sắp xếp không hợp lệ (chấp nhận: oldest).", code: "INVALID_ORDER" });
      }
      const requested = parsePaging(req.query);
      if (requested === "invalid") {
        return res.status(400).json({
          error: `Phân trang không hợp lệ: page là số nguyên từ 1, limit là số nguyên từ 1 đến ${MAX_PAGE_SIZE}.`,
          code: "INVALID_PAGINATION",
        });
      }
      // Kết quả LUÔN là một trang (10k hồ sơ sẽ thành khoảng 53 MB nếu trả một lần). Caller không gửi page lẫn limit thì nhận
      // trang 1 gồm DEFAULT_BARE_PAGE_SIZE dòng; tổng số đi kèm trong header.
      const paging = requested ?? { page: 1, limit: DEFAULT_BARE_PAGE_SIZE };
      const apps = await ptApplicationService.listApplications(req.query, paging);
      // Body vẫn là mảng thuần; tổng số và thông tin trang nằm trong header.
      res.setHeader("X-Total-Count", String(await ptApplicationService.countApplications(req.query)));
      res.setHeader("X-Page", String(paging.page));
      res.setHeader("X-Limit", String(paging.limit));
      res.setHeader("Access-Control-Expose-Headers", "X-Total-Count, X-Page, X-Limit");
      // Thêm khối `user` (tên, email) cho UI admin; thiếu email thì hiện "N/A".
      const mapped = apps.map((app: any) => ({
        ...app,
        user: {
          firstName: app.userProfile?.firstName,
          lastName: app.userProfile?.lastName,
          email: app.userProfile?.email || "N/A", // Fallback if email not in profile
        },
      }));
      return res.json(mapped);
    } catch (error: any) {
      logger.error(error, "List PT applications error");
      return res.status(500).json({ error: "Lỗi hệ thống. Vui lòng thử lại sau" });
    }
  },

  // Admin xem chi tiết một đơn; không thấy thì 404.
  async getById(req: AuthRequest, res: Response) {
    try {
      const app: any = await ptApplicationService.getById(req.params.id);
      if (!app) return res.status(404).json({ error: "Không tìm thấy đơn ứng tuyển", code: "PT_APPLICATION_NOT_FOUND" });

      const mapped = {
        ...app,
        user: {
          firstName: app.userProfile?.firstName,
          lastName: app.userProfile?.lastName,
          email: app.userProfile?.email || "N/A",
        },
      };
      return res.json(mapped);
    } catch (error: any) {
      logger.error(error, "Get PT application by ID error");
      return res.status(500).json({ error: "Lỗi hệ thống. Vui lòng thử lại sau" });
    }
  },

  // Admin duyệt/từ chối/yêu cầu bổ sung. Id người duyệt lấy từ token (req.user.id), không lấy từ body.
  async reviewAction(req: AuthRequest, res: Response) {
    try {
      const { action } = req.params;
      const app = await ptApplicationService.adminReviewAction(
        req.params.id,
        action as any,
        req.body,
        req.user!.id,
      );
      return res.json(app);
    } catch (error: any) {
      logger.error(error, "Admin review action error");
      // Đơn không tồn tại là 404 (service gắn status), không gộp vào 400 chung.
      // Chuyển trạng thái không hợp lệ là 409 INVALID_APPLICATION_TRANSITION.
      const status = error?.status === 404 ? 404 : error?.status === 409 ? 409 : 400;
      return res.status(status).json({ error: clientErrorMessage(error, INVALID_INPUT), ...errorCodeBody(error) });
    }
  },
};
