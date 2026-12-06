import { z } from "zod";

/** Độ dài tối đa của một tin nhắn, tính bằng ký tự. Ô soạn tin trên web dùng cùng con số này. */
export const CHAT_MESSAGE_MAX_LENGTH = 5000;

export const createDirectConversationSchema = z.object({
  targetUserId: z
    .string({ required_error: "Thiếu người nhận", invalid_type_error: "Người nhận không hợp lệ" })
    .uuid("Người nhận không hợp lệ"),
});

// `.trim()` chạy trước các kiểm tra độ dài: tin chỉ gồm khoảng trắng/xuống dòng coi là rỗng, và nội dung lưu
// không bao giờ có khoảng trắng đầu/cuối (đường socket vốn đã trim, REST thì trước đây chưa).
export const sendMessageSchema = z.object({
  content: z
    .string({
      required_error: "Tin nhắn không được để trống",
      invalid_type_error: "Nội dung tin nhắn không hợp lệ",
    })
    .trim()
    .min(1, "Tin nhắn không được để trống")
    .max(
      CHAT_MESSAGE_MAX_LENGTH,
      `Tin nhắn quá dài (tối đa ${CHAT_MESSAGE_MAX_LENGTH.toLocaleString("vi-VN")} ký tự)`,
    ),
});

// Phân trang tin nhắn. Trang 1 là `limit` tin MỚI NHẤT, trang 2 là `limit` tin trước đó, và cứ thế; mỗi trang
// trả về theo thứ tự cũ nhất trước. `before` (id một tin nhắn) là con trỏ vẫn đúng khi tin mới đến: nó trả `limit`
// tin cũ hơn tin đó và bỏ qua `page`. Mỗi lần lấy tối đa 100 tin (mặc định 20).
export const paginationSchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  before: z.string().uuid().optional(),
});

export type CreateDirectConversationDto = z.infer<
  typeof createDirectConversationSchema
>;
export type SendMessageDto = z.infer<typeof sendMessageSchema>;
export type PaginationQuery = z.infer<typeof paginationSchema>;
