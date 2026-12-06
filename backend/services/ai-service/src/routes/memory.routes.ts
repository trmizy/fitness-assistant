import { Router } from "express";
import { memoryController } from "../controllers/memory.controller";

const router = Router();

// Mount dưới /ai/memories trong ai.routes.ts, thừa hưởng requireAuth từ đó.
router.get("/", memoryController.list);
router.delete("/:memoryId", memoryController.remove);

export default router;
