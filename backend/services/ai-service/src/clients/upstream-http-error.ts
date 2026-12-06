import { AxiosError } from "axios";

/**
 * requestService (service-lambda.client.ts) ném AxiosError qua HTTP (local), nhưng trên AWS (Lambda invoke) nó ném một Error thường có dạng giống thế:
 * `err.response.status/data` (throwForLambdaHttpError của lambda-http.client.ts). Chỉ kiểm `instanceof AxiosError` từng làm mọi 4xx từ service hạ nguồn trên AWS rơi vào
 * next(err) -> lỗi 500 chung "An unexpected error occurred" (2026-12-01: 409 của fitness-service khi lưu AI plan). Với AxiosError thật trả cùng status/data như trước
 * (500 khi không có response), và null với mọi thứ không phải lỗi HTTP từ upstream.
 */
export function upstreamHttpError(err: unknown): { status: number; data: any } | null {
  if (err instanceof AxiosError) return { status: err.response?.status || 500, data: err.response?.data };
  const response = (err as { response?: { status?: unknown; data?: unknown } } | null)?.response;
  if (response && typeof response.status === "number") return { status: response.status, data: response.data };
  return null;
}
