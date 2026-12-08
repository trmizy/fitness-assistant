/**
 * Chỉ ở chế độ e2e-isolated, dev-shared và aws-dev: user-service không được chạy executor CaseDecision, đối soát late-open hay D65-B trừ khi payment-service (bên kia của mọi bước tiền) đánh giá CÙNG cổng runtime ra CÙNG kết luận.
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

const isPeerMode = (mode: string) => mode === "e2e-isolated" || mode === "dev-shared" || mode === "aws-dev";

let inflight: Promise<PeerState> | undefined;

/**
 * Chế độ aws-dev chạy trên Lambda: setInterval của startPeerVerdictMonitor KHÔNG chạy được (môi trường bị đóng băng giữa các lần gọi), nên trạng thái peer sẽ không bao giờ có và mọi cờ tiền khoá vì PEER_UNCONFIRMED / PEER_STALE.
 * Bù lại, handler Lambda gọi hàm này TRƯỚC khi xử lý: nếu cổng aws-dev đang mở và câu trả lời của payment-service cũ hơn PEER_REFRESH_MS (hoặc chưa có) thì hỏi lại một lần (gộp các lời gọi đồng thời).
 * Không bao giờ ném lỗi (refreshPeerVerdict nuốt lỗi và ghi "unreachable" => cờ tiền tắt). Ở mọi chế độ khác là no-op.
 */
export async function ensurePeerVerdictFresh(env: NodeJS.ProcessEnv = process.env, now: number = Date.now()): Promise<void> {
  const ours = evaluateRuntimeGate(env, env.DB_ISOLATION === "accepted");
  if (ours.mode !== "aws-dev" || !ours.open) return;
  if ((state.status === "checked" || state.status === "unreachable") && now - state.checkedAt < PEER_REFRESH_MS) return;
  inflight ??= refreshPeerVerdict(env).finally(() => {
    inflight = undefined;
  });
  await inflight;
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

/** Chỉ khởi động monitor (setInterval, tiến trình chạy lâu) ở chế độ e2e-isolated, dev-shared hoặc aws-dev khi cổng đang mở; trả hàm dừng. Trên Lambda dùng ensurePeerVerdictFresh. */
export function startPeerVerdictMonitor(env: NodeJS.ProcessEnv = process.env): () => void {
  const ours = evaluateRuntimeGate(env, env.DB_ISOLATION === "accepted");
  if (!isPeerMode(ours.mode) || !ours.open) return () => undefined;
  void refreshPeerVerdict(env);
  timer = setInterval(() => void refreshPeerVerdict(env), PEER_REFRESH_MS);
  timer.unref();
  return () => {
    if (timer) clearInterval(timer);
    timer = undefined;
  };
}
