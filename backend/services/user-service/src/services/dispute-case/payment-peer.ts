/**
 * Chỉ ở chế độ e2e-isolated và dev-shared: user-service không được chạy executor CaseDecision, đối soát late-open hay D65-B trừ khi payment-service (bên kia của mọi bước tiền) đánh giá CÙNG cổng runtime ra CÙNG kết luận.
 * payment-service trả lời GET /internal/dispute-runtime-verdict (secret dịch vụ); module này hỏi lúc khởi động rồi mỗi PEER_REFRESH_MS. "Không biết", "không tới được", "cũ" (quá PEER_MAX_AGE_MS) và "khác" đều nghĩa là TẮT.
 * Ở chế độ test (NODE_ENV=test) không hỏi gì và không đổi gì (chốt chặn lời gọi ra ngoài của test cũng sẽ từ chối).
 */
import axios from "axios";
import { installLambdaAdapter, serviceBaseUrl } from "../../clients/lambda-http.client";
import { evaluateRuntimeGate, verdictSignature, type GateVerdict } from "./runtime-gate";

export const PEER_REFRESH_MS = 30_000;
export const PEER_MAX_AGE_MS = 3 * PEER_REFRESH_MS;

export type PeerState =
  | { status: "unknown" }
  | { status: "unreachable"; checkedAt: number; error: string }
  | { status: "checked"; checkedAt: number; payment: { mode: string; open: boolean; refusedBecause?: string } };

let state: PeerState = { status: "unknown" };
let timer: NodeJS.Timeout | undefined;

export const peerState = (): PeerState => state;

/** For tests only. */
export const __setPeerState = (s: PeerState) => {
  state = s;
};

/** Does payment-service's last answer equal OUR verdict (mode + open), and is it fresh? */
export function peerAgrees(ours: Pick<GateVerdict, "mode" | "open">, now = Date.now(), s: PeerState = state): { agrees: boolean; why?: "PEER_UNCONFIRMED" | "PEER_UNREACHABLE" | "PEER_STALE" | "PEER_MISMATCH" } {
  if (s.status === "unknown") return { agrees: false, why: "PEER_UNCONFIRMED" };
  if (s.status === "unreachable") return { agrees: false, why: "PEER_UNREACHABLE" };
  if (now - s.checkedAt > PEER_MAX_AGE_MS) return { agrees: false, why: "PEER_STALE" };
  return verdictSignature(s.payment as any) === verdictSignature(ours) ? { agrees: true } : { agrees: false, why: "PEER_MISMATCH" };
}

export async function refreshPeerVerdict(env: NodeJS.ProcessEnv = process.env): Promise<PeerState> {
  installLambdaAdapter();
  const base = serviceBaseUrl("PAYMENT", "http://localhost:3007", env);
  const secret = env.INTERNAL_SERVICE_SECRET || "";
  try {
    const { data } = await axios.get(`${base}/internal/dispute-runtime-verdict`, { headers: { "x-service-secret": secret }, timeout: 5_000 });
    const v = data?.data ?? data;
    if (typeof v?.mode !== "string" || typeof v?.open !== "boolean") throw new Error("malformed verdict");
    state = { status: "checked", checkedAt: Date.now(), payment: { mode: v.mode, open: v.open, refusedBecause: v.refusedBecause } };
  } catch (e: any) {
    state = { status: "unreachable", checkedAt: Date.now(), error: String(e?.message ?? e).slice(0, 200) };
  }
  logPeer();
  return state;
}

function logPeer() {
  const ours = evaluateRuntimeGate(process.env, process.env.DB_ISOLATION === "accepted");
  const a = peerAgrees(ours);
  // eslint-disable-next-line no-console
  console.log(`[dispute-runtime-gate] user-service peer(payment)=${state.status === "checked" ? verdictSignature(state.payment as any) : state.status} ours=${verdictSignature(ours)} agrees=${a.agrees}${a.why ? ` (${a.why})` : ""}`);
}

/** Chỉ khởi động monitor ở chế độ e2e-isolated hoặc dev-shared khi cổng đang mở; trả hàm dừng. */
export function startPeerVerdictMonitor(env: NodeJS.ProcessEnv = process.env): () => void {
  const ours = evaluateRuntimeGate(env, env.DB_ISOLATION === "accepted");
  if ((ours.mode !== "e2e-isolated" && ours.mode !== "dev-shared") || !ours.open) return () => undefined;
  void refreshPeerVerdict(env);
  timer = setInterval(() => void refreshPeerVerdict(env), PEER_REFRESH_MS);
  timer.unref();
  return () => {
    if (timer) clearInterval(timer);
    timer = undefined;
  };
}
