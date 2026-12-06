import { Router } from "express";
import { sessionController } from "../controllers/session.controller";
import { validateBody, validateQuery } from "../middleware/validate.middleware";
import {
  RenameSessionRequestSchema,
  GetSessionsQuerySchema,
} from "../schemas/session.schemas";

const router = Router();

// Mount dưới /ai/sessions trong ai.routes.ts, thừa hưởng requireAuth từ đó.
router.get("/", validateQuery(GetSessionsQuerySchema), sessionController.list);
router.get("/:sessionId/messages", sessionController.getMessages);
router.patch(
  "/:sessionId",
  validateBody(RenameSessionRequestSchema),
  sessionController.rename,
);
router.delete("/:sessionId", sessionController.archive);

export default router;
