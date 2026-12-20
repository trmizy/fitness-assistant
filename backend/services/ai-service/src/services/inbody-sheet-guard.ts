/**
 * Chặn ảnh phiếu InBody đi ra ngoài qua các đường ảnh của AI Coach (image-chat, goal-image).
 *
 * Vì sao: phiếu InBody in tên và số điện thoại của người dùng. Màn quét InBody (user-service) đã che các định danh đó trước khi gửi cho AI;
 * hai đường ảnh của AI Coach thì gửi ảnh nguyên bản. Nên TRƯỚC khi chọn bất kỳ nhà cung cấp nào (Bedrock, Anthropic, Gemini, Ollama),
 * hỏi OCR cục bộ của user-service xem ảnh có phải phiếu InBody không. Nhờ một model đám mây phân loại thì chính ảnh đã bị lộ rồi, nên không làm vậy.
 *
 * Hợp đồng với user-service: POST /internal/inbody/detect-sheet, header x-service-secret, Content-Type image/jpeg|png,
 * body là byte ảnh thô -> 200 { "isInBodySheet": boolean }. Mọi thứ khác (timeout, lỗi mạng, non-200, JSON sai dạng) là "chưa biết".
 *
 * ĐÓNG KÍN KHI LỖI (fail closed): chưa biết thì KHÔNG gửi ảnh đi, chỉ trả câu "thử lại". Không bao giờ log byte ảnh, chữ OCR hay định danh.
 */
import { logger } from "@gym-coach/shared";
import { requestService } from "../clients/service-lambda.client";

export type GuardedImage = { mediaType: "image/jpeg" | "image/png"; base64: string };

export const INBODY_SHEET_REDIRECT_MESSAGE =
  "Ảnh này có vẻ là phiếu kết quả InBody. Để bảo vệ thông tin cá nhân của bạn (họ tên, số điện thoại), AI Coach không đọc phiếu InBody. " +
  "Bạn hãy dùng màn quét InBody — ở đó các thông tin định danh được che trước khi xử lý — rồi quay lại hỏi mình về chỉ số nhé.";

export const INBODY_UNVERIFIED_MESSAGE =
  "Mình chưa kiểm tra được ảnh này nên chưa gửi đi phân tích. Bạn vui lòng thử lại sau ít phút nhé.";

export type ImageGuardOutcome =
  | { allowed: true }
  | { allowed: false; reason: "INBODY_SHEET" | "UNVERIFIED"; message: string };

// Ném ra từ analyzeGoalImage (kiểu trả về của nó giữ nguyên); route bắt lại và trả `message` thành câu trả lời thường.
export class ImageWithheldError extends Error {
  constructor(public readonly reason: "INBODY_SHEET" | "UNVERIFIED", message: string) {
    super(message);
    this.name = "ImageWithheldError";
  }
}

// OCR cục bộ đo được khoảng 5-6 s với ảnh phiếu thật trên máy dev (chậm hơn khi máy bận); chờ 25 s, bằng hạn OCR nội bộ của user-service, để không chặn nhầm ảnh thường.
const DEFAULT_DETECT_TIMEOUT_MS = 25_000;
function detectTimeoutMs(): number {
  const v = Number(process.env.INBODY_DETECT_TIMEOUT_MS);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_DETECT_TIMEOUT_MS;
}

// Tách thành object để test thay thế được (cùng kiểu với fitnessVisionChatDeps). Ném lỗi nếu không có kết quả hợp lệ.
export const inbodySheetGuardDeps = {
  async detect(image: GuardedImage): Promise<boolean> {
    const timeoutMs = detectTimeoutMs();
    const call = requestService<{ isInBodySheet?: unknown }>({
      service: "user",
      method: "POST",
      path: "/internal/inbody/detect-sheet",
      rawBody: Buffer.from(image.base64, "base64"),
      headers: { "x-service-secret": process.env.INTERNAL_SERVICE_SECRET || "", "content-type": image.mediaType },
      timeoutMs,
    });
    // Đường Lambda invoke không có timeout riêng, nên đua với một đồng hồ để cả hai đường đều đóng kín khi quá hạn.
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("inbody detect timeout")), timeoutMs);
    });
    try {
      const res = await Promise.race([call, deadline]);
      if (res.status !== 200 || typeof res.data?.isInBodySheet !== "boolean") throw new Error("inbody detect malformed reply");
      return res.data.isInBodySheet;
    } finally {
      if (timer) clearTimeout(timer);
      call.catch(() => undefined); // lời gọi thua cuộc đua không được gây unhandled rejection
    }
  },
};

/** Gọi trước mọi lời gọi nhà cung cấp vision. `allowed:false` nghĩa là KHÔNG được gửi ảnh đi đâu cả. */
export async function guardImageBeforeProvider(image: GuardedImage): Promise<ImageGuardOutcome> {
  let isSheet: boolean;
  try {
    isSheet = await inbodySheetGuardDeps.detect(image);
  } catch (err) {
    // Chỉ ghi loại lỗi, không ghi gì về nội dung ảnh.
    logger.warn({ reason: (err as any)?.response?.status ?? (err as any)?.code ?? (err as Error)?.message }, "inbody sheet check unavailable, image withheld");
    return { allowed: false, reason: "UNVERIFIED", message: INBODY_UNVERIFIED_MESSAGE };
  }
  if (isSheet) {
    logger.info({}, "inbody sheet detected, image withheld from AI providers");
    return { allowed: false, reason: "INBODY_SHEET", message: INBODY_SHEET_REDIRECT_MESSAGE };
  }
  return { allowed: true };
}
