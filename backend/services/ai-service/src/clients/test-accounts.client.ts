import axios from "axios";
import { testAccountsBlocked } from "@gym-coach/shared";
import { invokeHttpLambda } from "./lambda-http.client";

/**
 * Id của các tài khoản test/seed/eval, lấy từ auth-service (nơi duy nhất biết email): được loại khỏi số liệu thống kê admin trên server đã deploy
 * (2026-11-08, "lọc dữ liệu test khỏi thống kê"). Trả [] khi bộ lọc tắt (stack local, nơi gần như mọi tài khoản đều là tài khoản test) và null khi
 * không đọc được từ auth: người gọi khi đó hiện số chưa lọc và nói rõ, không bao giờ đoán. Cache 5 phút cho mỗi instance còn ấm.
 */
const TTL_MS = 5 * 60 * 1000;
let cache: { at: number; ids: string[] } | null = null;

export async function fetchTestAccountIds(): Promise<string[] | null> {
  if (!testAccountsBlocked()) return [];
  if (cache && Date.now() - cache.at < TTL_MS) return cache.ids;
  const headers = { "x-service-secret": process.env.INTERNAL_SERVICE_SECRET || "" };
  const path = "/auth/internal/test-account-ids";
  try {
    let body: any;
    if (process.env.AUTH_LAMBDA_NAME) {
      const r = await invokeHttpLambda({ functionName: process.env.AUTH_LAMBDA_NAME, method: "GET", path, headers });
      if (r.statusCode >= 400) throw new Error(`auth ${r.statusCode}`);
      body = r.body;
    } else {
      body = (await axios.get(`${process.env.AUTH_SERVICE_URL || "http://localhost:3001"}${path}`, { headers, timeout: 5000 })).data;
    }
    const ids = Array.isArray(body?.ids) ? body.ids.filter((x: unknown): x is string => typeof x === "string") : null;
    if (!ids) return null;
    cache = { at: Date.now(), ids };
    return ids;
  } catch {
    return null;
  }
}

/** Hook cho test. */
export function resetTestAccountIdsCache(): void { cache = null; }
