/**
 * Security review 2026-09-03 (C1/M1) — chỉ dùng `new URL(x)` KHÔNG an toàn để kiểm href: nó vẫn
 * parse `javascript:alert(1)` thành URL hợp lệ (protocol `javascript:`), và trình duyệt chạy script đó
 * ngay khi ai bấm vào `<a href>` tạo ra. Mọi chỗ render chuỗi do người dùng hoặc AI cung cấp thành href
 * của link đều phải đi qua hàm này — link LinkedIn/website trong hồ sơ PT (do chính người nộp đơn độc hại
 * nhập) và URL nguồn do AI trích dẫn (LLM có thể bịa hoặc bị prompt injection ép phát ra) đúng là hai
 * loại chuỗi không tin cậy thành href mà hàm này chặn. Chỉ cho phép http: và https:.
 */
export function isSafeHttpUrl(url: string | null | undefined): url is string {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}
