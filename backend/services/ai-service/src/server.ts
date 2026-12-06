import dotenv from "dotenv";
dotenv.config();

import app, { setQdrantAvailable } from "./app";
import { prisma } from "./repositories/conversation.repository";
import { aiWorker } from "./workers/ai.worker.runtime";
import { closeAiQueue } from "./workers/ai.queue";
import { logger } from "@gym-coach/shared";
import { getVectorStore } from "./vector-store/provider";
import { startPersonalizedServiceAutoAcceptJob } from "./services/personalized-service-autoaccept-sweep.service";

const PORT = process.env.PORT || 3003;

async function startServer() {
  try {
    logger.info("AI Service starting...");

    // Kiểm tra kết nối Qdrant. Service vẫn khởi động khi Qdrant không có; /health và retriever
    // biết trạng thái degraded (câu trả lời AI dùng fallback xác định).
    try {
      const store = getVectorStore();
      await store.healthCheck();
      setQdrantAvailable(true);
      logger.info("Connected to Qdrant — retrieval enabled");
    } catch {
      setQdrantAvailable(false);
      logger.warn(
        "Qdrant not available at startup — retrieval disabled. " +
          "AI answers will use deterministic fallback. " +
          "Check VECTOR_STORE_PROVIDER and provider-specific env vars.",
      );
    }

    app.listen(PORT, () => {
      logger.info(`AI Service running on port ${PORT}`);
    });

    // Job quét tự động chấp nhận (auto-accept) của Personalized Service: buyer không thể để PT
    // không được ghi nhận tiền vô thời hạn bằng cách im lặng không phản hồi bản nháp đã giao; job cũng thử lại
    // các lần release thất bại trước đó. Xem personalized-service-autoaccept-sweep.service.ts.
    startPersonalizedServiceAutoAcceptJob();
  } catch (error) {
    logger.error("Failed to start server:", error);
    process.exit(1);
  }
}

startServer();

// Dừng êm: ngắt Prisma, đóng worker BullMQ và queue trước khi thoát.
process.on("SIGTERM", async () => {
  logger.info("SIGTERM received, shutting down gracefully");
  await prisma.$disconnect();
  await aiWorker.close();
  await closeAiQueue();
  process.exit(0);
});
