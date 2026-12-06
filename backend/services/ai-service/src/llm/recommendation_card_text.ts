/**
 * Hiển thị thẻ gợi ý PT/chương trình của AI Coach ("Lý do và bằng chứng") — các hàm thuần, KHÔNG đổi logic tìm/chấm điểm.
 * Phát hiện 2026-12-06 (đối tác): câu tiếng Anh lọt vào thẻ, dòng "Mức phù hợp" lặp, chứng chỉ lặp.
 */

type CertificateLike = { name: string; issuer: string; verificationStatus: string };
type HistoryLike = { count: number; note: string };

const norm = (s: unknown): string => String(s ?? "").trim().replace(/\s+/g, " ").toLowerCase();

/** Khử trùng chứng chỉ theo (tên + tổ chức), không phân biệt hoa/thường/khoảng trắng. Khi trùng, giữ bản đã VERIFIED (nếu có), giữ thứ tự xuất hiện đầu tiên. */
export function dedupeCertificates<T extends CertificateLike>(certs: readonly T[] | null | undefined): T[] {
  const out: T[] = [];
  const indexByKey = new Map<string, number>();
  for (const cert of certs ?? []) {
    const key = `${norm(cert.name)}|${norm(cert.issuer)}`;
    const at = indexByKey.get(key);
    if (at === undefined) {
      indexByKey.set(key, out.length);
      out.push(cert);
    } else if (out[at].verificationStatus !== "VERIFIED" && cert.verificationStatus === "VERIFIED") {
      out[at] = cert;
    }
  }
  return out;
}

/** Bỏ câu trùng (so khớp sau khi chuẩn hoá khoảng trắng/hoa thường), giữ thứ tự và bỏ chuỗi rỗng. */
export function uniqueStrings(values: ReadonlyArray<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    const key = norm(value);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}

const HISTORY_NOTE_VI: Record<string, string> = {
  "demo synthetic dataset; not evidence of real coaching effectiveness.": "Dữ liệu demo tổng hợp, không phải bằng chứng về hiệu quả huấn luyện thực tế.",
  "observed association among similar clients; not a causal effect or guaranteed result.": "Đây là mối liên hệ quan sát được ở các khách hàng tương tự, không phải quan hệ nhân quả hay kết quả được bảo đảm.",
};

/**
 * `history.note` đến từ lõi chấm điểm dùng chung bằng tiếng Anh. Giao diện đã tự hiện "Chưa đủ bằng chứng lịch sử." khi count = 0, nên ở trường hợp đó
 * ghi chú là thừa (và là câu tiếng Anh lặp ý) → rỗng. Với count > 0, dịch hai câu đã biết; câu lạ chưa dịch được thì bỏ thay vì để tiếng Anh lọt ra thẻ.
 */
export function localizeHistoryNote<T extends HistoryLike>(history: T): T {
  if (!history) return history;
  if (history.count === 0) return { ...history, note: "" };
  const note = HISTORY_NOTE_VI[norm(history.note)] ?? (/[ăâđêôơưáàảãạéèẻẽẹíìỉĩịóòỏõọúùủũụýỳỷỹỵ]/i.test(history.note) ? history.note : "");
  return { ...history, note };
}

type DayCoverageLike = { matched: number; requested: number } | undefined;

/** "Chỉ khớp 2/3 ngày bạn chọn." for a PT that covers only some of the requested days; null when it covers all (or the coverage is unknown). */
export function partialDaysLabel(coverage: DayCoverageLike): string | null {
  if (!coverage || !(coverage.requested > 0) || coverage.matched >= coverage.requested) return null;
  return `Chỉ khớp ${coverage.matched}/${coverage.requested} ngày bạn chọn.`;
}

/** Sentence for the chat answer when NO listed PT covers every requested day (user-service returns partial matches only in that case). */
export function partialDaysAnswerNote(candidates: ReadonlyArray<{ dayCoverage?: DayCoverageLike }> | undefined): string | null {
  const list = candidates ?? [];
  if (!list.length || !list.every(c => partialDaysLabel(c.dayCoverage) !== null)) return null;
  return "Hiện chưa có PT nào có lịch trống đủ tất cả các ngày bạn chọn; các PT dưới đây chỉ khớp một phần số ngày (ghi rõ trên từng thẻ).";
}
