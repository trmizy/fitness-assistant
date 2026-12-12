/**
 * Direct-identifier redaction for text that leaves this system for a cloud model provider
 * (Amazon Bedrock, Anthropic, Gemini).
 *
 * WHY: the coaching prompt never includes the user's name, email, phone or userId — the profile
 * sent to the model is pseudonymous health context (age, weight, InBody, injuries…). But the
 * user's OWN free text is forwarded verbatim, so "gọi em 0912 345 678" or a pasted email would
 * reach the provider. This module removes those direct identifiers before the request is built.
 *
 * WHAT IS NOT REDACTED, on purpose:
 *   - health / body data (weight, body fat, injuries): the model needs it to personalise advice;
 *     it is sent without any identity attached, which is the protection for that data.
 *   - person names: Vietnamese names cannot be told apart from ordinary words by pattern
 *     ("Lan", "Hùng", "An"), so a name filter would corrupt normal sentences. Documented gap.
 *
 * DESIGN RULES (fitness text is full of numbers — "70kg", "3x12", "1.500 kcal", "2026-11-27"):
 *   - phone: 0 / +84 / 84, then a 10-digit mobile or an 11-digit 02x landline (fixed counts).
 *   - ID card (CCCD): exactly 12 digits standing alone.
 *   - bank card: 13–19 digits AND a valid Luhn checksum.
 *   - every numeric pattern refuses to match inside a longer token (letters, digits, "-", "_"),
 *     so UUIDs, timestamps inside ids, and similar machine strings are left alone.
 *
 * Only VALUES are replaced; no value is ever logged — callers may log the per-type counts.
 */

export type PiiKind = "email" | "phone" | "idCard" | "bankCard";
export type PiiCounts = Record<PiiKind, number>;

export const PII_PLACEHOLDER: Record<PiiKind, string> = {
  email: "[email đã ẩn]",
  phone: "[SĐT đã ẩn]",
  idCard: "[số giấy tờ đã ẩn]",
  bankCard: "[số thẻ đã ẩn]",
};

// No letter/digit/-/_ directly before or after a numeric match.
const NB = String.raw`(?<![\p{L}\p{N}_-])`;
const NA = String.raw`(?![\p{L}\p{N}_-])`;

const EMAIL_RE = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}/gu;
// Vietnamese numbering since 2017-2018: mobile = "0" + non-zero digit + 8 digits (10 total);
// landline = "02" + 9 digits (11 total, e.g. 028 3xxx xxxx). "+84"/"84" replaces the leading 0.
// Each branch has a FIXED digit count (no {m,n} range) so a following number is never swallowed:
// "0912345678 3 lần" keeps " 3 lần". Separators between digits: one space, dot or dash.
const PHONE_RE = new RegExp(
  String.raw`${NB}(?:\+84|84|0)[ .-]?(?:2(?:[ .-]?\p{N}){9}|[1-9](?:[ .-]?\p{N}){8})${NA}`,
  "gu",
);
// Contiguous 13–19 digits, or the printed groupings 4-4-4-4 and 4-6-5 (Amex). Never an open-ended
// separator run, for the same reason as the phone rule.
const BANK_CARD_RE = new RegExp(
  String.raw`${NB}(?:\p{N}{13,19}|\p{N}{4}(?:[ -]\p{N}{4}){3}|\p{N}{4}[ -]\p{N}{6}[ -]\p{N}{5})${NA}`,
  "gu",
);
const ID_CARD_RE = new RegExp(String.raw`${NB}\p{N}{12}${NA}`, "gu");

function digitsOf(s: string): string {
  return s.replace(/\D/g, "");
}

export function passesLuhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let n = digits.charCodeAt(i) - 48;
    if (n < 0 || n > 9) return false;
    if (double) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    double = !double;
  }
  return digits.length > 0 && sum % 10 === 0;
}

export function emptyPiiCounts(): PiiCounts {
  return { email: 0, phone: 0, idCard: 0, bankCard: 0 };
}

export function totalPii(counts: PiiCounts): number {
  return counts.email + counts.phone + counts.idCard + counts.bankCard;
}

/** Redaction is on unless LLM_PII_REDACTION is explicitly "off"/"false"/"0" (e.g. a reproducible offline eval). */
export function piiRedactionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.LLM_PII_REDACTION ?? "").trim().toLowerCase();
  return !(raw === "off" || raw === "false" || raw === "0");
}

/**
 * Returns the text with direct identifiers replaced, plus how many of each kind were replaced.
 * Order matters: email first (it can contain digits), then bank card (longest digit runs),
 * then phone, then 12-digit ID — so a 16-digit card is never half-eaten by the phone rule.
 */
export function redactPii(text: string, counts: PiiCounts = emptyPiiCounts()): { text: string; counts: PiiCounts } {
  if (typeof text !== "string" || text.length === 0) return { text, counts };

  let out = text.replace(EMAIL_RE, () => {
    counts.email += 1;
    return PII_PLACEHOLDER.email;
  });

  out = out.replace(BANK_CARD_RE, (m) => {
    const d = digitsOf(m);
    if (d.length < 13 || d.length > 19 || !passesLuhn(d)) return m;
    counts.bankCard += 1;
    return PII_PLACEHOLDER.bankCard;
  });

  out = out.replace(PHONE_RE, () => {
    counts.phone += 1;
    return PII_PLACEHOLDER.phone;
  });

  out = out.replace(ID_CARD_RE, () => {
    counts.idCard += 1;
    return PII_PLACEHOLDER.idCard;
  });

  return { text: out, counts };
}

/** Convenience: just the redacted text (honours LLM_PII_REDACTION). */
export function redactPiiText(text: string): string {
  if (!piiRedactionEnabled()) return text;
  return redactPii(text).text;
}
