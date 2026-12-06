/**
 * Lỗi của image picker -> một câu tiếng Việt. expo-image-picker mã hoá lại tệp đã chọn (quality < 1) và reject với
 * câu tiếng Anh của riêng nó ("Failed to read a file 'file:///…'") khi Android không giải mã được; câu đó không
 * được tới tay người dùng. Lỗi do pickFile.ts tự ném vốn đã là tiếng Việt ("Ảnh quá lớn…", "Cần quyền truy cập ảnh.") và được giữ nguyên.
 */
export const PICK_FAILED_MESSAGE = "Không đọc được ảnh này. Hãy chọn ảnh khác (JPEG, PNG hoặc WebP).";

const VIETNAMESE_LETTER = /[ăâđêôơưĂÂĐÊÔƠƯà-ỹÀ-Ỹ]/;

export function pickErrorMessage(error: unknown): string {
  const own = typeof (error as { message?: unknown })?.message === "string" ? (error as { message: string }).message.trim() : "";
  if (own && VIETNAMESE_LETTER.test(own) && own.length <= 160) return own;
  return PICK_FAILED_MESSAGE;
}
