import type { IncomingMessage } from "http";
import zlib from "zlib";
import { logger } from "@gym-coach/shared";
import type { ChatMessagePayload } from "./events";
import { getSocketServer } from "./index";
import { broadcastChatMessage } from "./handlers/chat.handlers";

/**
 * Tin nhắn gửi qua REST (`POST /chat/conversations/:id/messages`) trước đây không ai hay biết: chat-service chỉ
 * báo trên Socket.IO CỦA NÓ, trong khi web và mobile lắng nghe chat ở Socket.IO của gateway. App mobile dùng REST
 * mỗi khi socket rớt, nên người nhận chỉ thấy các tin đó sau khi tải lại (phát hiện trên điện thoại thật).
 * Gateway vốn đã proxy request đó nên tự chuyển tin đã lưu tới room của cuộc trò chuyện.
 */
const SEND_PATH = /^\/chat\/conversations\/([^/?#]+)\/messages\/?(?:[?#].*)?$/;

/** Tin nhắn cần phát cho một response được proxy, hoặc null nếu response này không phải tin nhắn vừa gửi. */
export function chatMessageFromRestResponse(
  method: string | undefined,
  originalUrl: string | undefined,
  statusCode: number | undefined,
  body: unknown,
): ChatMessagePayload | null {
  if (method !== "POST" || !originalUrl) return null;
  if (!statusCode || statusCode < 200 || statusCode >= 300) return null;
  const match = SEND_PATH.exec(originalUrl);
  if (!match) return null;

  const data = body as Record<string, unknown> | null;
  if (!data || typeof data.id !== "string" || typeof data.content !== "string") return null;
  const conversationId = decodeURIComponent(match[1]);
  // Response thuộc cuộc trò chuyện khác với cuộc trong URL thì không phát.
  if (typeof data.conversationId === "string" && data.conversationId !== conversationId) return null;

  return {
    id: data.id,
    conversationId,
    authorId: typeof data.authorId === "string" ? data.authorId : undefined,
    senderId: typeof data.senderId === "string" ? data.senderId : undefined,
    content: data.content,
    createdAt: typeof data.createdAt === "string" ? data.createdAt : new Date().toISOString(),
  };
}

// Giải nén body theo content-encoding của response từ chat-service (gzip / deflate / br)
function decode(buffer: Buffer, encoding: string | undefined): string {
  switch ((encoding || "").toLowerCase()) {
    case "gzip":
      return zlib.gunzipSync(buffer).toString("utf8");
    case "deflate":
      return zlib.inflateSync(buffer).toString("utf8");
    case "br":
      return zlib.brotliDecompressSync(buffer).toString("utf8");
    default:
      return buffer.toString("utf8");
  }
}

/**
 * Hook onProxyRes của proxy REST /chat. Chỉ nghe luồng response, proxy vẫn chuyển nó cho client nguyên vẹn.
 * Chỉ xử lý POST gửi tin có mã 2xx; lỗi khi đọc/parse chỉ ghi warning và bỏ qua, không ảnh hưởng response của người gửi.
 */
export function relayRestChatMessage(proxyRes: IncomingMessage, req: IncomingMessage & { originalUrl?: string }) {
  const originalUrl = req.originalUrl ?? req.url;
  if (req.method !== "POST" || !originalUrl || !SEND_PATH.test(originalUrl)) return;
  if (!proxyRes.statusCode || proxyRes.statusCode < 200 || proxyRes.statusCode >= 300) return;

  const chunks: Buffer[] = [];
  proxyRes.on("data", (chunk: Buffer) => chunks.push(chunk));
  proxyRes.on("end", () => {
    try {
      const raw = decode(Buffer.concat(chunks), proxyRes.headers["content-encoding"] as string | undefined);
      const message = chatMessageFromRestResponse(req.method, originalUrl, proxyRes.statusCode, JSON.parse(raw));
      const io = getSocketServer();
      if (message && io) broadcastChatMessage(io, message);
    } catch (err) {
      logger.warn({ message: err instanceof Error ? err.message : String(err) }, "Chat REST relay skipped");
    }
  });
}
