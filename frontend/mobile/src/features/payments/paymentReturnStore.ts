import { Preferences } from "../../services/storage";
import { resumablePaymentReturn, sanitizeReturnTo, type PaymentReturnRecord } from "./paymentReturn";

/** Nửa lưu trữ của paymentReturn.ts: còn nguyên khi app bị kill lúc tab cổng thanh toán đang mở (giống pendingCheckout.ts). */
const KEY = "payments.returnTo";

export async function rememberPaymentReturn(
  transactionId: string | null | undefined,
  userId: string | null | undefined,
  path: unknown,
): Promise<void> {
  const safe = sanitizeReturnTo(path);
  if (!transactionId || !userId || !safe) return;
  const record: PaymentReturnRecord = { transactionId, userId, path: safe, at: Date.now() };
  await Preferences.set({ key: KEY, value: JSON.stringify(record) });
}

export async function peekPaymentReturn(
  transactionId: string | null | undefined,
  userId: string | null | undefined,
): Promise<string | null> {
  const { value } = await Preferences.get({ key: KEY });
  return resumablePaymentReturn(value, transactionId, userId, Date.now());
}

export async function clearPaymentReturn(): Promise<void> {
  await Preferences.remove({ key: KEY });
}
