import express, { Router, Request, Response } from "express";
import axios from "axios";
import { logger } from "@gym-coach/shared";

type SupportedLanguage = "en" | "vi";
type TranslationProvider = "google" | "deepl" | "libretranslate";

type TranslateRequest = {
  text?: unknown;
  targetLang?: unknown;
  sourceLang?: unknown;
};

const router = Router();
const supportedLanguages = new Set<SupportedLanguage>(["en", "vi"]);

// Cache bản dịch: trước đây là một `new Map` trần, tăng mãi (mỗi tổ hợp text+ngôn ngữ+provider một mục) cho tới khi
// tiến trình hết bộ nhớ. Một LRU nhỏ trong tiến trình là đủ: không thêm thư viện, và mất mục chỉ khiến thỉnh thoảng
// phải dịch lại, không sai kết quả. Giữ tối đa 2000 mục.
const CACHE_MAX_ENTRIES = 2_000;
class BoundedCache {
  private map = new Map<string, string>();

  get(key: string): string | undefined {
    const value = this.map.get(key);
    if (value === undefined) return undefined;
    // Chèn lại để đánh dấu "dùng gần nhất": Map duyệt theo thứ tự chèn, nên khi mọi lần đọc đều làm vậy
    // thì khoá đầu tiên luôn là khoá lâu chưa dùng nhất.
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  set(key: string, value: string): void {
    this.map.delete(key);
    this.map.set(key, value);
    if (this.map.size > CACHE_MAX_ENTRIES) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
  }
}
const cache = new BoundedCache();

// Ba lời gọi provider bên dưới trước đây không thử lại, nên một lỗi mạng thoáng qua hay 5xx của provider rơi thẳng
// xuống nhánh dự phòng (trả nguyên văn chưa dịch cho người dùng). Giờ thử lại có giới hạn (tối đa 3 lần, chờ
// 250ms x lần thử) chỉ với lỗi đáng thử lại: lỗi kết nối và 5xx/429, không bao giờ với 4xx như request sai hay thiếu API key
// vì sẽ lỗi y hệt.
async function withRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const status = axios.isAxiosError(err) ? err.response?.status : undefined;
      const retryable = status === undefined || status === 429 || status >= 500;
      if (!retryable || attempt === attempts) throw err;
      await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
    }
  }
  throw lastErr;
}

function readLanguage(value: unknown, fallback: SupportedLanguage): SupportedLanguage {
  if (typeof value !== "string") return fallback;
  const normalized = value.trim().toLowerCase();
  return supportedLanguages.has(normalized as SupportedLanguage)
    ? (normalized as SupportedLanguage)
    : fallback;
}

function readProvider(): TranslationProvider {
  const provider = (process.env.TRANSLATE_PROVIDER || "libretranslate")
    .trim()
    .toLowerCase();
  if (
    provider === "google" ||
    provider === "deepl" ||
    provider === "libretranslate"
  ) {
    return provider;
  }
  return "libretranslate";
}

// LibreTranslate không có endpoint mặc định: chỉ được gọi khi người vận hành đã cấu hình TRANSLATE_API_URL.
// Không có thì route không gọi ra mạng và trả nguyên văn (cùng dạng với khi provider lỗi: `{ translatedText, fallback: true }`).
function libreTranslateUrl(): string | undefined {
  const url = process.env.TRANSLATE_API_URL?.trim();
  return url ? url : undefined;
}

async function translateWithLibreTranslate(
  text: string,
  sourceLang: SupportedLanguage,
  targetLang: SupportedLanguage,
): Promise<string> {
  const url = libreTranslateUrl();
  if (!url) {
    throw new Error("TRANSLATE_API_URL is required for LibreTranslate.");
  }
  const apiKey = process.env.TRANSLATE_API_KEY;
  const { data } = await axios.post(
    url,
    {
      q: text,
      source: sourceLang,
      target: targetLang,
      format: "text",
      ...(apiKey ? { api_key: apiKey } : {}),
    },
    { timeout: 10_000 },
  );
  return String(data?.translatedText || text);
}

async function translateWithGoogle(
  text: string,
  sourceLang: SupportedLanguage,
  targetLang: SupportedLanguage,
): Promise<string> {
  const apiKey = process.env.TRANSLATE_API_KEY;
  if (!apiKey) {
    throw new Error("TRANSLATE_API_KEY is required for Google Translate.");
  }

  const url =
    process.env.TRANSLATE_API_URL ||
    "https://translation.googleapis.com/language/translate/v2";
  const { data } = await axios.post(
    `${url}?key=${encodeURIComponent(apiKey)}`,
    {
      q: text,
      source: sourceLang,
      target: targetLang,
      format: "text",
    },
    { timeout: 10_000 },
  );
  return String(data?.data?.translations?.[0]?.translatedText || text);
}

async function translateWithDeepL(
  text: string,
  sourceLang: SupportedLanguage,
  targetLang: SupportedLanguage,
): Promise<string> {
  const apiKey = process.env.TRANSLATE_API_KEY;
  if (!apiKey) {
    throw new Error("TRANSLATE_API_KEY is required for DeepL.");
  }

  const url =
    process.env.TRANSLATE_API_URL || "https://api-free.deepl.com/v2/translate";
  const body = new URLSearchParams({
    text,
    source_lang: sourceLang.toUpperCase(),
    target_lang: targetLang.toUpperCase(),
  });
  const { data } = await axios.post(url, body, {
    timeout: 10_000,
    headers: {
      Authorization: `DeepL-Auth-Key ${apiKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
  });
  return String(data?.translations?.[0]?.text || text);
}

// Provider mặc định là libretranslate (đổi bằng TRANSLATE_PROVIDER: google | deepl | libretranslate)
type TranslateOutcome = { translatedText: string; fallback?: true };

async function translateText(
  text: string,
  sourceLang: SupportedLanguage,
  targetLang: SupportedLanguage,
): Promise<TranslateOutcome> {
  if (sourceLang === targetLang) return { translatedText: text };

  const provider = readProvider();
  if (provider === "libretranslate" && !libreTranslateUrl()) {
    // Chưa cấu hình: không gọi ra ngoài, trả nguyên văn (không cache).
    return { translatedText: text, fallback: true };
  }
  const cacheKey = `${provider}:${sourceLang}:${targetLang}:${text}`;
  const cached = cache.get(cacheKey);
  if (cached) return { translatedText: cached };

  const translated = await withRetry(() =>
    provider === "google"
      ? translateWithGoogle(text, sourceLang, targetLang)
      : provider === "deepl"
        ? translateWithDeepL(text, sourceLang, targetLang)
        : translateWithLibreTranslate(text, sourceLang, targetLang),
  );

  cache.set(cacheKey, translated);
  return { translatedText: translated };
}

// "/translate" là đường dẫn chính (mọi route khác của gateway không có tiền tố "/api"; baseURL của web client đã tự thêm).
// "/api/translate" giữ làm bí danh cho các client đã gọi đúng đường dẫn đó (các bản app mobile đang lưu hành).
// Route công khai (không cần đăng nhập); body tối đa 16kb, text tối đa 2000 ký tự. Provider lỗi thì trả nguyên văn kèm fallback: true.
router.post(
  ["/translate", "/api/translate"],
  express.json({ limit: "16kb" }),
  async (req: Request, res: Response) => {
  const body = req.body as TranslateRequest;
  const text = typeof body.text === "string" ? body.text.trim() : "";
  const targetLang = readLanguage(body.targetLang, "vi");
  const sourceLang = readLanguage(body.sourceLang, "en");

  if (!text) {
    return res.status(400).json({
      success: false,
      error: { code: "INVALID_TEXT", message: "text is required." },
    });
  }

  if (text.length > 2_000) {
    return res.status(400).json({
      success: false,
      error: {
        code: "TEXT_TOO_LONG",
        message: "text must be 2000 characters or fewer.",
      },
    });
  }

  try {
    return res.json(await translateText(text, sourceLang, targetLang));
  } catch (err) {
    logger.warn(
      {
        err,
        provider: readProvider(),
        sourceLang,
        targetLang,
      },
      "Translation provider failed; returning source text.",
    );
    return res.json({ translatedText: text, fallback: true });
  }
  },
);

export default router;
