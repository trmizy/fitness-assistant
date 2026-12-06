/**
 * Câu mà server đặt trong response lỗi, dù nó dùng dạng nào: `{ error: "…" }` (auth-service),
 * `{ error: { message } }` (gateway / gym-service) hay `{ message }`. Trả "" khi không có, để nơi gọi giữ
 * câu tiếng Việt dự phòng của mình. Không bao giờ trả object: toast nhận `data.error` là object sẽ không hiện được gì hữu ích.
 */
export function serverMessage(error: unknown): string {
  const data = (error as { response?: { data?: any } } | null)?.response?.data;
  const candidates = [data?.error, data?.error?.message, data?.message];
  for (const c of candidates) if (typeof c === "string" && c.trim()) return c.trim();
  return "";
}
