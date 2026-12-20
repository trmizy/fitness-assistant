// Đọc chỉ số từ ảnh phiếu InBody bằng AI vision. Ảnh được đọc từ file tạm, CHE thông tin định danh trên server của mình (ô ID/số điện thoại, Name, khối liên hệ phòng gym, mã QR: xem inbody-pii-mask.service.ts), rồi mới mã hoá base64 và gửi ra ngoài cho nhà cung cấp AI (Anthropic Claude mặc định, Gemini là dự phòng hoặc lựa chọn qua INBODY_VISION_PROVIDER).
// Ảnh gốc KHÔNG BAO GIỜ rời máy: việc che chạy MỘT lần ngay đầu extractInBodyVision, trước khi chọn nhà cung cấp, nên cả Claude, Gemini lẫn hai chiều dự phòng chỉ nhận được ảnh đã che; che không được (OCR lỗi, không định vị được ô ID...) thì ném InBodyPiiMaskError và không gọi nhà cung cấp nào.
// Chỉ kết quả đã chuẩn hoá (VisionResult) được trả cho bên gọi; file ảnh không được lưu ở đây (controller xoá file tạm sau khi xong). Nhánh Ollama chạy local đang tắt.
import Anthropic from "@anthropic-ai/sdk";
// axios/AxiosError chỉ dùng cho extractWithOllama() đang bị tắt bên dưới; import lại khi bật lại nhánh vision local bằng Ollama.
// import axios, { AxiosError } from "axios";
import fs from "fs";
import { logger } from "@gym-coach/shared";
import { maskInBodyPii, type MaskOptions } from "./inbody-pii-mask.service";

export interface VisionResult {
  measurement_date: string | null; // ISO date string "YYYY-MM-DD" extracted from the report
  weight: number | null;
  height: number | null;
  skeletal_muscle_mass: number | null;
  body_fat_mass: number | null;
  /** InBody "Visceral Fat Level" (unitless, ~1-20) when printed on the report; stored in InBodyEntry.visceralFat. */
  visceral_fat_level?: number | null;
  /** Basal Metabolic Rate (kcal) when printed; stored in InBodyEntry.bmr. */
  bmr?: number | null;
  segmental_lean_analysis: {
    right_arm: number | null;
    left_arm: number | null;
    trunk: number | null;
    right_leg: number | null;
    left_leg: number | null;
  };
  segmental_fat_analysis: {
    right_arm: number | null;
    left_arm: number | null;
    trunk: number | null;
    right_leg: number | null;
    left_leg: number | null;
  };
}

const SEGMENT_KEYS = ["right_arm", "left_arm", "trunk", "right_leg", "left_leg"] as const;

// Dùng chung cho Claude (làm input_schema của tool) và Ollama (làm schema `format` của structured output, hỗ trợ từ Ollama 0.5). Một schema cho hai nhà cung cấp, nên hai bên không thể lặng lẽ lệch nhau về dạng kết quả; Gemini cũng nhận schema này trong prompt.
const INBODY_JSON_SCHEMA = {
  type: "object",
  properties: {
    measurement_date: {
      type: ["string", "null"],
      description:
        'The measurement/test date printed on the InBody report. Format: YYYY-MM-DD. Look for dates like "2024.05.01", "05/01/2024", "01-05-2024", or any printed date near the patient name or header. Return null if not visible.',
    },
    weight: { type: ["number", "null"], description: "Total body weight in kg" },
    height: { type: ["number", "null"], description: "Height in cm" },
    skeletal_muscle_mass: {
      type: ["number", "null"],
      description: "Skeletal muscle mass in kg",
    },
    body_fat_mass: { type: ["number", "null"], description: "Body fat mass in kg" },
    visceral_fat_level: {
      type: ["number", "null"],
      description: "Visceral Fat Level (unitless index, usually 1-20) if printed on the report; null if not shown. NOT the visceral fat area in cm².",
    },
    bmr: { type: ["number", "null"], description: "Basal Metabolic Rate in kcal if printed on the report; null if not shown." },
    segmental_lean_analysis: {
      type: "object",
      description:
        "Lean (muscle) mass per body segment in kg from the silhouette chart",
      properties: {
        right_arm: { type: ["number", "null"], description: "kg, expected 0.5-10" },
        left_arm: { type: ["number", "null"], description: "kg, expected 0.5-10" },
        trunk: { type: ["number", "null"], description: "kg, expected 10-60" },
        right_leg: { type: ["number", "null"], description: "kg, expected 3-20" },
        left_leg: { type: ["number", "null"], description: "kg, expected 3-20" },
      },
      required: [...SEGMENT_KEYS],
    },
    segmental_fat_analysis: {
      type: "object",
      description: "Fat mass per body segment in kg from the silhouette chart",
      properties: {
        right_arm: { type: ["number", "null"], description: "kg, expected 0-10" },
        left_arm: { type: ["number", "null"], description: "kg, expected 0-10" },
        trunk: { type: ["number", "null"], description: "kg, expected 0-50" },
        right_leg: { type: ["number", "null"], description: "kg, expected 0-15" },
        left_leg: { type: ["number", "null"], description: "kg, expected 0-15" },
      },
      required: [...SEGMENT_KEYS],
    },
  },
  required: [
    "measurement_date",
    "weight",
    "height",
    "skeletal_muscle_mass",
    "body_fat_mass",
    "segmental_lean_analysis",
    "segmental_fat_analysis",
  ],
} as const;

const INBODY_TOOL: Anthropic.Tool = {
  name: "extract_inbody_metrics",
  description:
    "Extract all numeric measurements from an InBody body composition report image.",
  // input_schema của Anthropic.Tool cần một object JSON-schema thường; các kiểu tuple `as const` ở trên tương thích về cấu trúc nhưng không trùng danh nghĩa, nên cần ép kiểu tường minh thay vì giữ bản sao schema thứ hai.
  input_schema: INBODY_JSON_SCHEMA as unknown as Anthropic.Tool.InputSchema,
};

const EXTRACTION_PROMPT =
  "Extract all body composition metrics from this InBody report, including the Visceral Fat Level and the BMR (kcal) when they are printed. DATES: InBody reports print the Test Date DAY-FIRST (DD.MM.YYYY) — e.g. \"07. 08. 2026\" is 7 August 2026 = 2026-08-07, and the last date in the Body Composition History row (DD.MM.YY) is the same test date; use it to confirm. SEGMENTS: on the silhouettes the value printed on the side labelled \"Left\" is left_arm / left_leg and the side labelled \"Right\" is right_arm / right_leg. IMPORTANT: Also extract the measurement_date printed on the report (the date when the test was taken) — it may appear near the patient name, header, or footer in formats like YYYY.MM.DD, MM/DD/YYYY, or similar. Convert it to YYYY-MM-DD format. The Segmental Lean Analysis and Segmental Fat Analysis sections show a body silhouette with kg values labeled per body part (right arm, left arm, trunk, right leg, left leg). Use null for any value that is not visible or cannot be read. Respond with ONLY the JSON object matching the schema — no extra commentary.";

// Quyết định sản phẩm (01/09/2026): ban đầu trích xuất InBody mặc định dùng model vision CHẠY LOCAL qua Ollama, không dùng Claude API, nên ảnh và dữ liệu sức khoẻ không rời máy trừ khi bên gọi chủ động chuyển lại INBODY_VISION_PROVIDER=anthropic.
//
// Đã HOÀN LẠI TẠM THỜI (05/09/2026): hiện dùng Claude làm nhà cung cấp chính. Kiến trúc local-first bằng Ollama được CỐ Ý GIỮ (không xoá) để bật lại sau: xem các hằng số và hàm đã comment `extractWithOllama`/`extractJsonPayload` bên dưới
// và nhánh đã comment trong `extractInBodyVision`. Muốn bật lại: đặt INBODY_VISION_PROVIDER=ollama và bỏ comment các đoạn đó. Giá trị mặc định khi chưa đặt biến là anthropic.
const getProvider = () => (process.env.INBODY_VISION_PROVIDER || "anthropic").toLowerCase();

// --- Nhánh vision local bằng Ollama: đang tắt, giữ để bật lại sau ---
// Mặc định qwen2.5vl:3b: chọn để chạy được chỉ bằng CPU trên máy dev khiêm tốn (container `ollama` mặc định không có GPU; đã kiểm bằng `docker exec gymcoach-ollama nvidia-smi` thất bại). Đọc OCR / biểu đồ tài liệu tốt hơn hẳn llava/moondream ở cùng cỡ,
// điều quan trọng ở đây vì phiếu InBody gồm cả bảng số LẪN biểu đồ phân tích từng phần cơ thể (hình người), không phải văn bản thuần. Đổi sang model lớn hơn (qwen2.5vl:7b, llama3.2-vision:11b, minicpm-v) bằng INBODY_VISION_OLLAMA_MODEL
// nếu máy có GPU hoặc chịu chờ: độ chính xác của việc trích dữ liệu sức khoẻ nên được ưu tiên hơn tốc độ khi phần cứng cho phép.
// const OLLAMA_VISION_MODEL = process.env.INBODY_VISION_OLLAMA_MODEL || "qwen2.5vl:3b";
// const OLLAMA_BASE_URL =
//   process.env.INBODY_VISION_OLLAMA_BASE_URL ||
//   process.env.OLLAMA_BASE_URL ||
//   process.env.LLM_BASE_URL ||
//   "http://host.docker.internal:11434";
// const OLLAMA_VISION_TIMEOUT_MS = Number(process.env.INBODY_VISION_OLLAMA_TIMEOUT_MS) || 150_000;

function toFiniteNumberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === "string" ? Number(value.replace(",", ".")) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

function normalizeSegment(value: unknown): VisionResult["segmental_lean_analysis"] {
  const source = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const out = {} as VisionResult["segmental_lean_analysis"];
  for (const key of SEGMENT_KEYS) out[key] = toFiniteNumberOrNull(source[key]);
  return out;
}

// Model local, kể cả loại tốt như qwen2.5vl, dễ làm rơi một khoá, trả số dưới dạng chuỗi hoặc bọc JSON trong markdown hơn nhiều so với tool-use bắt buộc của Claude, dù prompt đã dặn khác. Với Claude thì chưa từng cần bước này vì tool_use.input
// đã được Anthropic kiểm schema phía server; schema `format` của Ollama chỉ là gợi ý mạnh chứ không đảm bảo, nên app tự kiểm lại dữ liệu trước khi dùng thay vì tin mù quáng nhà cung cấp nào (chuẩn hoá: số không hữu hạn thành null, giá trị ngoài khoảng hợp lý thành null).
function inRangeOrNull(v: number | null, min: number, max: number): number | null {
  return v != null && v >= min && v <= max ? v : null;
}

/** Điểm chèn cho unit test, không dùng ở code production. */
export const __testing = { normalizeVisionResult: (raw: unknown) => normalizeVisionResult(raw) };

function normalizeVisionResult(raw: unknown): VisionResult {
  const source = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const date = typeof source.measurement_date === "string" ? source.measurement_date : null;
  return {
    measurement_date: date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : date ?? null,
    weight: toFiniteNumberOrNull(source.weight),
    height: toFiniteNumberOrNull(source.height),
    skeletal_muscle_mass: toFiniteNumberOrNull(source.skeletal_muscle_mass),
    body_fat_mass: toFiniteNumberOrNull(source.body_fat_mass),
    // Bị chặn theo khoảng hợp lý: giá trị ngoài khoảng là đọc sai (vd đọc DIỆN TÍCH mỡ nội tạng thành chỉ số), không phải dữ liệu.
    visceral_fat_level: inRangeOrNull(toFiniteNumberOrNull(source.visceral_fat_level), 1, 30),
    bmr: inRangeOrNull(toFiniteNumberOrNull(source.bmr), 700, 4000),
    segmental_lean_analysis: normalizeSegment(source.segmental_lean_analysis),
    segmental_fat_analysis: normalizeSegment(source.segmental_fat_analysis),
  };
}

// function extractJsonPayload(content: string): unknown {
//   // Ollama's `format` schema keeps this to a bare JSON object in practice,
//   // but strip a markdown code fence defensively — a smaller local model is
//   // more prone to it than a hosted frontier model would be.
//   const fenced = content.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
//   const jsonText = fenced ? fenced[1] : content;
//   return JSON.parse(jsonText);
// }
//
// async function extractWithOllama(base64Data: string): Promise<VisionResult> {
//   let response;
//   try {
//     response = await axios.post(
//       `${OLLAMA_BASE_URL}/api/chat`,
//       {
//         model: OLLAMA_VISION_MODEL,
//         messages: [
//           {
//             role: "user",
//             content: EXTRACTION_PROMPT,
//             images: [base64Data],
//           },
//         ],
//         format: INBODY_JSON_SCHEMA,
//         stream: false,
//         // Ollama unloads a model 5 minutes after its last call by default —
//         // measured on this environment: ~135s cold (weights loading into
//         // RAM) vs ~16s warm for the same request. InBody uploads are
//         // infrequent but a user retrying a bad photo minutes apart
//         // shouldn't eat that cold-start cost twice; 30m keeps it resident
//         // through a realistic retry window without pinning it forever.
//         keep_alive: "30m",
//         options: {
//           temperature: 0, // deterministic reads of printed numbers, not creative writing
//           num_predict: 1024,
//         },
//       },
//       { timeout: OLLAMA_VISION_TIMEOUT_MS },
//     );
//   } catch (err) {
//     const isConnection = err instanceof AxiosError && !err.response;
//     logger.error({ err, provider: "ollama", model: OLLAMA_VISION_MODEL }, "InBody local vision call failed");
//     throw new Error(
//       isConnection
//         ? `Local AI (Ollama) unreachable at ${OLLAMA_BASE_URL}. Is Ollama running with a vision model pulled (ollama pull ${OLLAMA_VISION_MODEL})?`
//         : `Local AI (Ollama) call failed: ${err instanceof Error ? err.message : String(err)}`,
//     );
//   }
//
//   const content = response.data?.message?.content;
//   if (!content || typeof content !== "string") {
//     throw new Error("Local AI (Ollama) did not return InBody data");
//   }
//   let parsed: unknown;
//   try {
//     parsed = extractJsonPayload(content);
//   } catch {
//     logger.error({ content }, "InBody local vision returned non-JSON content");
//     throw new Error("Local AI (Ollama) returned unreadable data — try a clearer photo");
//   }
//   return normalizeVisionResult(parsed);
// }

class VisionValidationError extends Error {}

type MediaType = "image/png" | "image/jpeg";

export interface VisionDeps {
  /** Chỉ để test (vd ép hết giờ OCR); không có cách tắt việc che. */
  maskOptions?: MaskOptions;
  anthropicCreate?: (params: Anthropic.MessageCreateParamsNonStreaming) => Promise<Anthropic.Message>;
  fetchImpl?: typeof fetch;
}

async function extractWithClaude(
  base64Data: string,
  mediaType: MediaType,
  deps: VisionDeps = {},
): Promise<VisionResult> {
  const create =
    deps.anthropicCreate ??
    ((params: Anthropic.MessageCreateParamsNonStreaming) =>
      new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY }).messages.create(params));
  const response = await create({
    model: process.env.INBODY_VISION_MODEL ?? "claude-sonnet-4-6",
    max_tokens: 1024,
    tools: [INBODY_TOOL],
    tool_choice: { type: "any" },
    messages: [
      {
        role: "user",
        content: [
          {
            type: "image",
            source: { type: "base64", media_type: mediaType, data: base64Data },
          },
          { type: "text", text: EXTRACTION_PROMPT },
        ],
      },
    ],
  });

  const toolUse = response.content.find((b) => b.type === "tool_use");
  if (!toolUse || toolUse.type !== "tool_use") {
    throw new VisionValidationError("Claude did not return structured InBody data");
  }
  return normalizeVisionResult(toolUse.input);
}

// ── Gemini dự phòng (gọi REST, không dùng SDK). Danh sách model thử lần lượt qua GEMINI_VISION_MODELS; 503 / 429 / 404 hoặc lỗi mạng thì chuyển sang model kế tiếp ──
const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta/models";
const GEMINI_NEXT_MODEL_STATUSES = new Set([503, 429, 404]);

class GeminiHttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

function geminiModels(): string[] {
  return (process.env.GEMINI_VISION_MODELS || "gemini-3.5-flash,gemini-3-flash-preview")
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean);
}

function parseJsonLoose(content: string): unknown {
  const fenced = content.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  return JSON.parse((fenced ? fenced[1] : content).trim());
}

async function extractWithGemini(
  base64Data: string,
  mediaType: MediaType,
  deps: VisionDeps = {},
): Promise<{ result: VisionResult; model: string }> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error("GEMINI_API_KEY not configured");
  const doFetch = deps.fetchImpl ?? fetch;
  const timeoutMs = Number(process.env.GEMINI_VISION_TIMEOUT_MS) || 60_000;
  const body = JSON.stringify({
    contents: [
      {
        role: "user",
        parts: [
          { inline_data: { mime_type: mediaType, data: base64Data } },
          {
            text: `${EXTRACTION_PROMPT}\n\nJSON schema to follow exactly:\n${JSON.stringify(INBODY_JSON_SCHEMA)}`,
          },
        ],
      },
    ],
    generationConfig: { responseMimeType: "application/json", temperature: 0 },
  });

  let lastErr: unknown = new Error("No Gemini vision model configured");
  for (const model of geminiModels()) {
    try {
      let res: Response;
      try {
        res = await doFetch(`${GEMINI_BASE}/${encodeURIComponent(model)}:generateContent`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        // lỗi mạng / hết giờ: coi như model đang quá tải, thử model kế tiếp
        throw new GeminiHttpError(503, `Gemini network error: ${err instanceof Error ? err.name : "unknown"}`);
      }
      if (!res.ok) throw new GeminiHttpError(res.status, `Gemini HTTP ${res.status}`);
      const data = (await res.json()) as {
        candidates?: { content?: { parts?: { text?: string }[] } }[];
      };
      const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("");
      if (!text) throw new Error("Gemini did not return InBody data");
      let parsed: unknown;
      try {
        parsed = parseJsonLoose(text);
      } catch {
        throw new Error("Gemini returned unreadable data — try a clearer photo");
      }
      return { result: normalizeVisionResult(parsed), model };
    } catch (err) {
      lastErr = err;
      if (err instanceof GeminiHttpError && GEMINI_NEXT_MODEL_STATUSES.has(err.status)) {
        logger.warn({ provider: "gemini", model, status: err.status }, "InBody Gemini model unavailable, trying next");
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

// True khi Anthropic không phục vụ được yêu cầu nào cả (hết tiền/gói, sai xác thực, giới hạn, quá tải, sự cố, lỗi mạng). Lỗi 400/404/413/422 không phải thông báo hết tiền là do chính yêu cầu
// (ảnh) có vấn đề, nên KHÔNG được thử lại trên Gemini.
export function shouldFallbackFromAnthropic(err: unknown): boolean {
  if (err instanceof VisionValidationError) return false;
  const status = (err as { status?: number } | null)?.status;
  const message = err instanceof Error ? err.message : String(err);
  if (typeof status !== "number") return true; // network, timeout, missing key
  if (status === 401 || status === 403 || status === 429 || status === 529 || status >= 500) return true;
  return status === 400 && /credit balance|billing|plan|usage limit/i.test(message);
}

function fallbackReason(err: unknown): string {
  const status = (err as { status?: number } | null)?.status;
  return typeof status === "number" ? `anthropic_http_${status}` : "anthropic_unavailable";
}

export async function extractInBodyVision(
  imagePath: string,
  _uploadMimeType?: string,
  deps: VisionDeps = {},
): Promise<VisionResult> {
  // Che định danh TRƯỚC KHI chọn nhà cung cấp và trước mọi base64: từ đây trở xuống không còn biến nào giữ ảnh gốc, nên không đường dự phòng nào gửi nhầm bản chưa che.
  // Ảnh đầu ra luôn là JPEG đã bỏ metadata, nên media type khai báo là image/jpeg đúng với byte thật (không còn phụ thuộc mimetype do client khai hay đuôi file; tham số `_uploadMimeType` chỉ còn để giữ chữ ký hàm).
  const masked = await maskInBodyPii(fs.readFileSync(imagePath), deps.maskOptions);
  const base64Data = masked.buffer.toString("base64");
  const mediaType: MediaType = masked.mediaType;

  const provider = getProvider();
  const hasGemini = !!process.env.GEMINI_API_KEY;

  if (provider === "gemini" && hasGemini) {
    try {
      const { result, model } = await extractWithGemini(base64Data, mediaType, deps);
      logger.info({ provider: "gemini", model, fallbackReason: null }, "InBody vision served");
      return result;
    } catch (geminiErr) {
      if (!process.env.ANTHROPIC_API_KEY && !deps.anthropicCreate) throw geminiErr;
      logger.warn({ provider: "gemini", reason: "gemini_failed" }, "InBody Gemini failed, trying Anthropic");
      try {
        const r = await extractWithClaude(base64Data, mediaType, deps);
        logger.info({ provider: "anthropic", fallbackReason: "gemini_failed" }, "InBody vision served");
        return r;
      } catch {
        throw geminiErr;
      }
    }
  }

  if (provider !== "anthropic" && provider !== "gemini") {
    logger.warn(
      { provider },
      "Unrecognized INBODY_VISION_PROVIDER (local Ollama path is currently disabled), falling back to anthropic",
    );
  }

  try {
    const r = await extractWithClaude(base64Data, mediaType, deps);
    logger.info(
      { provider: "anthropic", model: process.env.INBODY_VISION_MODEL ?? "claude-sonnet-4-6", fallbackReason: null },
      "InBody vision served",
    );
    return r;
  } catch (anthropicErr) {
    if (!hasGemini || !shouldFallbackFromAnthropic(anthropicErr)) throw anthropicErr;
    const reason = fallbackReason(anthropicErr);
    logger.warn({ provider: "anthropic", fallbackReason: reason }, "InBody Anthropic unavailable, falling back to Gemini");
    try {
      const { result, model } = await extractWithGemini(base64Data, mediaType, deps);
      logger.info({ provider: "gemini", model, fallbackReason: reason }, "InBody vision served");
      return result;
    } catch {
      logger.error({ provider: "gemini", fallbackReason: reason }, "InBody Gemini fallback also failed");
      throw anthropicErr; // same error contract as before the fallback existed
    }
  }
}
