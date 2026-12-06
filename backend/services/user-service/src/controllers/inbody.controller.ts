import { Response } from "express";
import fs from "fs";
import { logger } from "@gym-coach/shared";
import { inbodyService } from "../services/inbody.service";
import type { AuthRequest } from "../middleware/auth.middleware";

export const inbodyController = {
  // PT xem lịch sử InBody của một client. Id PT lấy từ token; việc kiểm tra quan hệ PT-client nằm trong service.
  async getClientHistory(req: AuthRequest, res: Response) {
    try {
      const ptUserId = req.user?.id;
      if (!ptUserId) return res.status(401).json({ error: "Unauthorized" });
      const { clientUserId } = req.params;
      const history = await inbodyService.getClientHistory(
        ptUserId,
        clientUserId,
      );
      return res.json(history);
    } catch (error: any) {
      if (error.status)
        return res.status(error.status).json({ error: error.message });
      logger.error(error, "Get client InBody history error");
      return res.status(500).json({ error: "Internal server error" });
    }
  },

  async getHistory(req: AuthRequest, res: Response) {
    try {
      const history = await inbodyService.getHistory(req.user!.id);
      return res.json(history);
    } catch (error) {
      logger.error(error, "Get InBody history error");
      return res.status(500).json({ error: "Internal server error" });
    }
  },

  async getLatest(req: AuthRequest, res: Response) {
    try {
      const latest = await inbodyService.getLatest(req.user!.id);
      if (!latest) {
        return res.status(404).json({ error: "No InBody entry found" });
      }
      return res.json(latest);
    } catch (error) {
      logger.error(error, "Get latest InBody error");
      return res.status(500).json({ error: "Internal server error" });
    }
  },

  async create(req: AuthRequest, res: Response) {
    try {
      const entry = await inbodyService.createEntry(req.user!.id, req.body);
      return res.json(entry);
    } catch (error: any) {
      if (error.status)
        return res
          .status(error.status)
          .json({ error: error.message, ...(error.code ? { code: error.code } : {}), ...(error.field ? { field: error.field } : {}) });
      logger.error(error, "Create InBody entry error");
      return res.status(500).json({ error: "Internal server error" });
    }
  },

  // Sửa bản ghi InBody (trạng thái, cân nặng, ...) trước khi xác nhận. Chỉ chủ bản ghi sửa được (userId lấy từ token).
  async update(req: AuthRequest, res: Response) {
    try {
      const entry = await inbodyService.updateEntry(
        req.user!.id,
        req.params.id,
        req.body,
      );
      return res.json(entry);
    } catch (error: any) {
      if (error.status)
        return res
          .status(error.status)
          .json({ error: error.message, ...(error.code ? { code: error.code } : {}), ...(error.field ? { field: error.field } : {}) });
      logger.error(error, "Update InBody entry error");
      return res.status(500).json({ error: "Internal server error" });
    }
  },

  // Chỉ chủ bản ghi được xoá; bản ghi của người khác hay id không tồn tại đều trả 404.
  async remove(req: AuthRequest, res: Response) {
    try {
      const result = await inbodyService.deleteEntry(req.user!.id, req.params.id);
      return res.json(result);
    } catch (error: any) {
      if (error.status)
        return res
          .status(error.status)
          .json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
      logger.error(error, "Delete InBody entry error");
      return res.status(500).json({ error: "Internal server error" });
    }
  },

  async upload(req: AuthRequest, res: Response) {
    // File multer lưu tạm; luôn xoá ở khối finally bên dưới dù OCR thành công hay lỗi.
    const tempPath = req.file?.path;
    try {
      if (!req.file) {
        return res.status(400).json({ error: "No image uploaded" });
      }

      const { result, entryData } = await inbodyService.extractFromImage(
        req.user!.id,
        req.file.path,
        req.file.mimetype,
      );
      return res.json({ result, entryData });
    } catch (error: any) {
      // Lỗi OCR gần như luôn là do ảnh người dùng gửi không đọc được, nên trả 400 chứ không phải 500.
      // Chỉ trả 5xx khi error.status ghi rõ như vậy. Ngoại lệ có chủ đích: ảnh đọc được nhưng không có chỉ số InBody thì trả 422.
      const status = error?.status === 422 ? 422 : error?.status && error.status >= 500 ? error.status : 400;
      logger.error({ err: error?.message }, "InBody upload/OCR error");
      return res.status(status).json({
        error: error.message || "Failed to extract InBody from image",
        ...(error?.code ? { code: error.code } : {}),
      });
    } finally {
      if (tempPath) {
        fs.unlink(tempPath, (err) => {
          if (err) logger.warn({ err }, "Failed to delete InBody temp file");
        });
      }
    }
  },
};
