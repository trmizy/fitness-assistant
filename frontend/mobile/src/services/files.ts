import { Directory, File, Paths } from "expo-file-system";
import * as Sharing from "expo-sharing";

// Cố ý KHÔNG import `API_URL` từ "./api": api.ts sắp phụ thuộc ngược vào module này, vòng import
// với một binding có thể đổi giá trị như API_URL rất dễ lỗi. config/serverUrl mới là nguồn địa chỉ
// thật, và đọc lại mỗi lần gọi nên đổi địa chỉ server trong app có hiệu lực ngay ở lần tải kế tiếp.
import { apiBaseUrl } from "../config/serverUrl";
import { tokenStore } from "./tokenStore";
import { currentClientHeaders } from "./clientHeader";

/**
 * Thay thế cho hai cách xử lý file chỉ có trên trình duyệt của bản web:
 *
 *  - file riêng tư hiển thị trong UI: web tải về dạng Blob (cần header auth) rồi tạo object URL cho
 *    `<img src>`/`<embed>`. RN không có object URL nên byte phải được ghi ra file thật, và UI trỏ
 *    `<Image>`/viewer vào URI `file://` của file đó.
 *  - tải xuống: web tạo Blob URL rồi click `<a download>` ẩn. Native không có cơ chế tải của trình duyệt;
 *    file được ghi vào bộ nhớ app rồi đưa cho share sheet của hệ điều hành.
 *
 * Xem MOBILE_PLATFORM_ADAPTERS.md §3 (download) và §4 (xem tài liệu).
 *
 * Việc tải đi qua downloader native của expo-file-system chứ không qua axios, nên byte không đi qua JS
 * (quan trọng với tài liệu xác minh, có thể là PDF vài MB). Access token phải gắn tay vì luồng này
 * không đi qua interceptor của axios.
 */

/** Thư mục chứa file đã tải. Dùng cache chứ không dùng documents: file nào ở đây cũng tải lại được
 *  từ server, nên hệ điều hành thu hồi dung lượng lúc thiếu bộ nhớ cũng không sao. */
function downloadDirectory(): Directory {
  const dir = new Directory(Paths.cache, "downloads");
  if (!dir.exists) dir.create({ intermediates: true });
  return dir;
}

/** Thay mọi ký tự không an toàn làm tên file trên đĩa bằng "_". */
function safeFileName(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, "_") || "download";
}

/**
 * Tải một endpoint cần xác thực về bộ nhớ máy và trả về URI `file://` của nó.
 *
 * `path` tính từ gateway, viết giống các service axios (vd "/owner/branch-documents/abc123").
 */
export async function downloadAuthenticatedFile(
  path: string,
  fileName: string,
): Promise<string> {
  const token = tokenStore.get();
  const destination = new File(downloadDirectory(), safeFileName(fileName));

  const downloaded = await File.downloadFileAsync(`${apiBaseUrl()}${path}`, destination, {
    headers: { ...currentClientHeaders(), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    // Tải lại cùng một tài liệu phải ghi đè, không được ném lỗi.
    idempotent: true,
  });

  return downloaded.uri;
}

/**
 * Tải URL pre-signed của storage (file bằng chứng riêng tư) về máy và trả về URI `file://`.
 * Cố ý KHÔNG gửi header Authorization: chữ ký đã nằm trong URL, và S3 từ chối request mang cả hai.
 */
export async function downloadPresignedFile(url: string, fileName: string): Promise<string> {
  const destination = new File(downloadDirectory(), safeFileName(fileName));
  const downloaded = await File.downloadFileAsync(url, destination, { idempotent: true });
  return downloaded.uri;
}

/**
 * Đưa file local cho share sheet của hệ điều hành. Đây là tương đương "tải xuống" của trình duyệt, và là
 * cách duy nhất để chuyển file ra khỏi sandbox của app sang bộ nhớ/app khác của người dùng.
 */
export async function shareLocalFile(uri: string, mimeType?: string): Promise<void> {
  if (!(await Sharing.isAvailableAsync())) {
    throw new Error("Thiết bị không hỗ trợ chia sẻ tệp.");
  }
  await Sharing.shareAsync(uri, mimeType ? { mimeType } : undefined);
}

/** Ghi dữ liệu app đang giữ trong bộ nhớ ra file local và trả về URI. Dùng cho các endpoint export:
 *  chúng cần đọc response header (lấy tên file do server đặt) nên không dùng được downloader native ở trên. */
export function writeLocalFile(fileName: string, contents: string): string {
  const file = new File(downloadDirectory(), safeFileName(fileName));
  if (file.exists) file.delete();
  file.create();
  file.write(contents);
  return file.uri;
}

/** Giống writeLocalFile nhưng cho nội dung nhị phân app giữ dạng base64 (vd SVG vẽ ra PNG bằng
 *  `toDataURL` để đưa cho share sheet in). */
export function writeLocalBase64File(fileName: string, base64: string): string {
  const file = new File(downloadDirectory(), safeFileName(fileName));
  if (file.exists) file.delete();
  file.create();
  file.write(base64, { encoding: "base64" });
  return file.uri;
}
